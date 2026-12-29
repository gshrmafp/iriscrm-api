import { EmployeeLifecycleStatus, Gender, LeaveKind, LeaveRequestStatus, LeaveSession } from '@prisma/client';
import { AppError } from '../../../core/errors/AppError';
import { DAY_MS, addDays, isoDate } from '../_shared/time';

// Pure leave rules: how many days a request takes, whether it is allowed, and
// where it goes next in the approval flow. No database access here.

export const leaveError = (status: number, code: string, message: string, details?: unknown) =>
  new AppError(status, code, message, details);

export type NonWorkingReason = 'WEEKLY_OFF' | 'HOLIDAY';

export interface BreakdownDay {
  date: string; // YYYY-MM-DD
  weight: number; // 0, 0.5 or 1 — how much of the day the leave takes
  session: LeaveSession;
  nonWorking?: NonWorkingReason;
  holidayName?: string;
}

export interface CountInput {
  from: Date;
  to: Date;
  fromSession: LeaveSession;
  toSession: LeaveSession;
  countNonWorkingDays: boolean;
  nonWorking: (date: Date) => { reason: NonWorkingReason; name?: string } | null;
}

export const MAX_RANGE_DAYS = 200;

// Sessions: a one-day request uses `fromSession` (full, first half or second
// half). A longer one may start in the second half and end in the first half.
export function validateSessions(input: Pick<CountInput, 'from' | 'to' | 'fromSession' | 'toSession'>, allowHalfDay: boolean) {
  if (input.to < input.from) throw leaveError(400, 'INVALID_RANGE', 'The end date is before the start date');
  if (input.from.getUTCFullYear() !== input.to.getUTCFullYear()) {
    throw leaveError(400, 'CROSSES_YEAR', 'A leave cannot cross into the next year — apply for each year separately');
  }
  if ((input.to.getTime() - input.from.getTime()) / DAY_MS + 1 > MAX_RANGE_DAYS) {
    throw leaveError(400, 'RANGE_TOO_LONG', `A single request can cover at most ${MAX_RANGE_DAYS} days`);
  }
  const single = input.from.getTime() === input.to.getTime();
  const half = single ? input.fromSession !== LeaveSession.FULL : input.fromSession !== LeaveSession.FULL || input.toSession !== LeaveSession.FULL;
  if (half && !allowHalfDay) throw leaveError(400, 'HALF_DAY_NOT_ALLOWED', 'Half-day is not allowed for this leave type');
  if (!single) {
    if (input.fromSession === LeaveSession.FIRST_HALF) {
      throw leaveError(400, 'INVALID_SESSION', 'A multi-day leave can start with a full day or the second half only');
    }
    if (input.toSession === LeaveSession.SECOND_HALF) {
      throw leaveError(400, 'INVALID_SESSION', 'A multi-day leave can end with a full day or the first half only');
    }
  }
}

// Day-by-day breakdown. Weekly offs and holidays are free unless the type
// counts them (sandwich rule).
export function countLeaveDays(input: CountInput): { days: number; breakdown: BreakdownDay[] } {
  const single = input.from.getTime() === input.to.getTime();
  const breakdown: BreakdownDay[] = [];
  for (let d = input.from; d <= input.to; d = addDays(d, 1)) {
    const first = d.getTime() === input.from.getTime();
    const last = d.getTime() === input.to.getTime();
    let session: LeaveSession = LeaveSession.FULL;
    if (single) session = input.fromSession;
    else if (first && input.fromSession === LeaveSession.SECOND_HALF) session = LeaveSession.SECOND_HALF;
    else if (last && input.toSession === LeaveSession.FIRST_HALF) session = LeaveSession.FIRST_HALF;
    const off = input.nonWorking(d);
    const base = session === LeaveSession.FULL ? 1 : 0.5;
    const weight = off && !input.countNonWorkingDays ? 0 : base;
    breakdown.push({
      date: isoDate(d),
      weight,
      session,
      ...(off ? { nonWorking: off.reason, ...(off.name ? { holidayName: off.name } : {}) } : {}),
    });
  }
  return { days: breakdown.reduce((sum, b) => sum + b.weight, 0), breakdown };
}

export interface RuleType {
  name: string;
  kind: LeaveKind;
  perRequestDays: number | null;
  monthlyCap: number | null;
  allowNegative: boolean;
  noticeDays: number;
  maxBackdatedDays: number;
  maxConsecutiveDays: number | null;
  attachmentAfterDays: number | null;
  gender: Gender | null;
  minServiceDays: number | null;
  allowedInProbation: boolean;
}

export interface RuleContext {
  type: RuleType;
  employee: { gender: Gender | null; joiningDate: Date | null; lifecycleStatus: EmployeeLifecycleStatus };
  today: Date;
  from: Date;
  to: Date;
  days: number;
  hasAttachment: boolean;
  /** Available balance (after pending requests) for balance-based types; null = no balance. */
  available: number | null;
  /** Days already taken or pending in each calendar month the request touches (for monthlyCap). */
  monthUsage?: Record<string, number>;
  /** Days per month in this request (for monthlyCap). */
  monthDays?: Record<string, number>;
  /** The current leave year has closed for the request's year. */
  yearClosed?: boolean;
}

export const tracksBalance = (kind: LeaveKind) => kind === LeaveKind.PAID || kind === LeaveKind.COMP_OFF;

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, ''));
export const daysLabel = (n: number) => `${fmt(n)} day${n === 1 ? '' : 's'}`;

// Throws the first rule the request breaks. Balance comes last so the
// "use Loss of Pay" hint only shows when everything else is fine.
export function checkRules(ctx: RuleContext) {
  const { type, employee } = ctx;
  if (ctx.days <= 0) throw leaveError(400, 'NO_WORKING_DAYS', 'The selected dates are all weekly offs or holidays');
  if (type.gender && employee.gender !== type.gender) {
    throw leaveError(403, 'NOT_ELIGIBLE', `${type.name} is not available for you`);
  }
  if (!type.allowedInProbation && (employee.lifecycleStatus === EmployeeLifecycleStatus.PROBATION || employee.lifecycleStatus === EmployeeLifecycleStatus.ONBOARDING)) {
    throw leaveError(403, 'NOT_ELIGIBLE', `${type.name} can be used after your probation ends`);
  }
  if (type.minServiceDays && employee.joiningDate) {
    const served = Math.floor((ctx.today.getTime() - employee.joiningDate.getTime()) / DAY_MS);
    if (served < type.minServiceDays) {
      throw leaveError(403, 'NOT_ELIGIBLE', `${type.name} needs ${type.minServiceDays} days of service (you have ${Math.max(0, served)})`);
    }
  }
  if (ctx.yearClosed) {
    throw leaveError(400, 'YEAR_CLOSED', `Leave for ${ctx.from.getUTCFullYear()} is closed. Ask HR to record it.`);
  }
  const backdated = Math.round((ctx.today.getTime() - ctx.from.getTime()) / DAY_MS);
  if (backdated > type.maxBackdatedDays) {
    throw leaveError(
      400,
      'TOO_LATE',
      type.maxBackdatedDays === 0 ? `${type.name} cannot be applied for past dates` : `${type.name} can be applied at most ${daysLabel(type.maxBackdatedDays)} after the date`,
    );
  }
  const notice = Math.round((ctx.from.getTime() - ctx.today.getTime()) / DAY_MS);
  if (type.noticeDays > 0 && notice < type.noticeDays) {
    throw leaveError(400, 'NOTICE_REQUIRED', `${type.name} must be applied at least ${daysLabel(type.noticeDays)} in advance`);
  }
  if (type.maxConsecutiveDays && ctx.days > type.maxConsecutiveDays) {
    throw leaveError(400, 'TOO_MANY_DAYS', `${type.name} can be taken for at most ${daysLabel(type.maxConsecutiveDays)} at a time`);
  }
  if (type.perRequestDays != null && ctx.days > type.perRequestDays) {
    throw leaveError(400, 'TOO_MANY_DAYS', `${type.name} allows up to ${daysLabel(type.perRequestDays)} per request`);
  }
  if (type.attachmentAfterDays != null && ctx.days > type.attachmentAfterDays && !ctx.hasAttachment) {
    throw leaveError(400, 'ATTACHMENT_REQUIRED', `Attach a supporting document (e.g. medical certificate) for ${type.name} longer than ${daysLabel(type.attachmentAfterDays)}`);
  }
  if (type.monthlyCap != null && ctx.monthDays) {
    for (const [month, days] of Object.entries(ctx.monthDays)) {
      const used = ctx.monthUsage?.[month] ?? 0;
      if (used + days > type.monthlyCap) {
        throw leaveError(400, 'MONTHLY_CAP', `${type.name} is limited to ${daysLabel(type.monthlyCap)} a month (${fmt(used)} already used in ${month})`);
      }
    }
  }
  if (tracksBalance(type.kind) && ctx.available != null && !type.allowNegative && ctx.days > ctx.available) {
    const short = ctx.days - Math.max(0, ctx.available);
    throw leaveError(422, 'INSUFFICIENT_BALANCE', `You have ${daysLabel(Math.max(0, ctx.available))} of ${type.name} left. Apply the remaining ${daysLabel(short)} as Loss of Pay.`, {
      available: Math.max(0, ctx.available),
      requested: ctx.days,
      shortBy: short,
    });
  }
}

// ── Approval flow ───────────────────────────────────────────────────────────

export interface DecisionInput {
  status: LeaveRequestStatus;
  managerApproverId: string | null;
  // The employee's alternate reporting manager, who may also act on the manager step.
  alternateManagerId?: string | null;
  actorId: string;
  actorIsHr: boolean; // holds hr.leave.manage for the employee's branch
  requiresHr: boolean;
  approve: boolean;
}

export interface DecisionResult {
  status: LeaveRequestStatus;
  asManager: boolean; // record the manager's decision fields
  asHr: boolean; // record the HR decision fields
}

// Manager first, then HR. HR may act at any step; a manager who is also HR
// finishes both steps at once; types that skip HR finish at the manager.
export function nextDecision(input: DecisionInput): DecisionResult {
  const isManager =
    (!!input.managerApproverId && input.managerApproverId === input.actorId) ||
    (!!input.managerApproverId && !!input.alternateManagerId && input.alternateManagerId === input.actorId);
  if (input.status === LeaveRequestStatus.PENDING_MANAGER) {
    if (!isManager && !input.actorIsHr) throw leaveError(403, 'NOT_APPROVER', 'You are not the approver for this request');
    if (!input.approve) return { status: LeaveRequestStatus.REJECTED, asManager: isManager, asHr: !isManager };
    if (input.actorIsHr) return { status: LeaveRequestStatus.APPROVED, asManager: isManager, asHr: true };
    return { status: input.requiresHr ? LeaveRequestStatus.PENDING_HR : LeaveRequestStatus.APPROVED, asManager: true, asHr: false };
  }
  if (input.status === LeaveRequestStatus.PENDING_HR) {
    if (!input.actorIsHr) throw leaveError(403, 'NOT_APPROVER', 'This request is waiting for HR approval');
    return { status: input.approve ? LeaveRequestStatus.APPROVED : LeaveRequestStatus.REJECTED, asManager: false, asHr: true };
  }
  throw leaveError(409, 'ALREADY_DECIDED', `This request is already ${input.status.toLowerCase()}`);
}

export const PENDING_STATUSES: LeaveRequestStatus[] = [LeaveRequestStatus.PENDING_MANAGER, LeaveRequestStatus.PENDING_HR];
export const LIVE_STATUSES: LeaveRequestStatus[] = [...PENDING_STATUSES, LeaveRequestStatus.APPROVED];

// Comp-off earned for a day worked on an off day: a full day's work earns 1,
// half a day's work earns 0.5.
export function compOffDaysFor(workedMinutes: number, shift: { fullDayMinutes: number; halfDayMinutes: number } | null) {
  const full = shift?.fullDayMinutes ?? 8 * 60;
  const half = shift?.halfDayMinutes ?? 4 * 60;
  if (workedMinutes >= full) return 1;
  if (workedMinutes >= half) return 0.5;
  return 0;
}

// Per-month totals of a breakdown, keyed "YYYY-MM".
export function daysByMonth(breakdown: BreakdownDay[]) {
  const out: Record<string, number> = {};
  for (const b of breakdown) if (b.weight > 0) out[b.date.slice(0, 7)] = (out[b.date.slice(0, 7)] ?? 0) + b.weight;
  return out;
}
