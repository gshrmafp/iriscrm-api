import { LeaveKind, LeaveLedgerKind, LeaveRequestStatus, LeaveType, Prisma, Role, Shift, UserStatus } from '@prisma/client';
import { prisma } from '../../../core/db/prisma';
import { AuthUser } from '../../../core/middleware/types';
import { CROSS_REGION_ROLES, PERMISSIONS } from '../../../config/permissions';
import { getEffectivePermissions } from '../../../core/rbac/effectivePermissions';
import { addDays, isoDate } from '../_shared/time';
import { Db, isWeeklyOff, toNumber, weeklyOffOverrideOf, withWeeklyOffOverride } from '../attendance/common';
import { LIVE_STATUSES, NonWorkingReason, PENDING_STATUSES, tracksBalance } from './calc';

export const num = (v: Prisma.Decimal | number | null | undefined) => toNumber(v) ?? 0;
const round2 = (n: number) => Math.round(n * 100) / 100 + 0; // + 0 turns -0 into 0

export function serializeType(t: LeaveType) {
  return {
    ...t,
    accrualPerMonth: toNumber(t.accrualPerMonth),
    perRequestDays: toNumber(t.perRequestDays),
    maxCarryForward: toNumber(t.maxCarryForward),
    maxBalance: toNumber(t.maxBalance),
    monthlyCap: toNumber(t.monthlyCap),
    attachmentAfterDays: toNumber(t.attachmentAfterDays),
    tracksBalance: tracksBalance(t.kind),
  };
}
export type SerializedLeaveType = ReturnType<typeof serializeType>;

export const yearRange = (year: number) => ({ start: new Date(Date.UTC(year, 0, 1)), end: new Date(Date.UTC(year, 11, 31)) });

// ── Shifts and holidays for a date range (a handful of queries, not one per day)

export async function shiftResolverFor(db: Db, employeeId: string, regionId: string, from: Date, to: Date) {
  const [assignments, region, orgDefault, override] = await Promise.all([
    db.shiftAssignment.findMany({
      where: { employeeId, effectiveFrom: { lte: to }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: from } }], shift: { active: true } },
      include: { shift: true },
      orderBy: { effectiveFrom: 'desc' },
    }),
    db.region.findUnique({ where: { id: regionId }, include: { defaultShift: true } }),
    db.shift.findFirst({ where: { isOrgDefault: true, active: true } }),
    weeklyOffOverrideOf(db, employeeId),
  ]);
  const fallback = region?.defaultShift?.active ? region.defaultShift : orgDefault;
  return (date: Date): Shift | null =>
    withWeeklyOffOverride(
      assignments.find((a) => a.effectiveFrom <= date && (!a.effectiveTo || a.effectiveTo >= date))?.shift ?? fallback ?? null,
      override,
    );
}

export async function holidaysBetween(db: Db, regionId: string, from: Date, to: Date) {
  return db.holiday.findMany({
    where: { date: { gte: from, lte: to }, OR: [{ regionId: null }, { regionId }] },
    orderBy: { date: 'asc' },
  });
}

export async function nonWorkingLookup(db: Db, employeeId: string, regionId: string, from: Date, to: Date) {
  const [shiftOn, holidays] = await Promise.all([shiftResolverFor(db, employeeId, regionId, from, to), holidaysBetween(db, regionId, from, to)]);
  const holidayByDate = new Map(holidays.map((h) => [isoDate(h.date), h]));
  return (date: Date): { reason: NonWorkingReason; name?: string } | null => {
    const holiday = holidayByDate.get(isoDate(date));
    if (holiday) return { reason: 'HOLIDAY', name: holiday.name };
    return isWeeklyOff(shiftOn(date), date) ? { reason: 'WEEKLY_OFF' } : null;
  };
}

// ── Balances ────────────────────────────────────────────────────────────────

export interface Balance {
  leaveType: SerializedLeaveType;
  tracksBalance: boolean;
  opening: number; // carried in from last year
  accrued: number; // monthly credits + comp-off credits
  adjusted: number; // HR adjustments (incl. opening-balance imports)
  used: number; // approved leave
  lapsed: number; // year-end lapse, carried out, expired comp-off
  pending: number; // waiting for approval
  balance: number; // credited − used
  available: number; // balance − pending
}

// Comp-off credits don't follow the leave year; everything else is per year.
export async function balancesFor(db: Db, employeeId: string, year: number, opts: { includeInactive?: boolean } = {}): Promise<Balance[]> {
  const types = await db.leaveType.findMany({ where: opts.includeInactive ? {} : { active: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] });
  const { start, end } = yearRange(year);
  const [entries, requests] = await Promise.all([
    db.leaveLedgerEntry.findMany({
      where: { employeeId, OR: [{ year }, { leaveType: { kind: LeaveKind.COMP_OFF } }] },
      select: { leaveTypeId: true, kind: true, days: true, year: true },
    }),
    db.leaveRequest.findMany({
      where: { employeeId, status: { in: LIVE_STATUSES }, fromDate: { lte: end }, toDate: { gte: start } },
      select: { leaveTypeId: true, status: true, days: true },
    }),
  ]);
  return types.map((t) => {
    const mine = entries.filter((e) => e.leaveTypeId === t.id);
    const sum = (pred: (e: (typeof mine)[number]) => boolean) => round2(mine.filter(pred).reduce((s, e) => s + num(e.days), 0));
    const pending = round2(
      requests.filter((r) => r.leaveTypeId === t.id && PENDING_STATUSES.includes(r.status)).reduce((s, r) => s + num(r.days), 0),
    );
    const approvedDays = round2(requests.filter((r) => r.leaveTypeId === t.id && r.status === LeaveRequestStatus.APPROVED).reduce((s, r) => s + num(r.days), 0));
    const tracks = tracksBalance(t.kind);
    const opening = sum((e) => e.kind === LeaveLedgerKind.CARRY_FORWARD && num(e.days) > 0);
    const accrued = sum((e) => e.kind === LeaveLedgerKind.ACCRUAL || e.kind === LeaveLedgerKind.COMP_OFF_CREDIT);
    const adjusted = sum((e) => e.kind === LeaveLedgerKind.ADJUSTMENT);
    const used = tracks ? -sum((e) => e.kind === LeaveLedgerKind.LEAVE_DEBIT || e.kind === LeaveLedgerKind.LEAVE_REVERSAL) : approvedDays;
    const lapsed = -sum(
      (e) => e.kind === LeaveLedgerKind.LAPSE || e.kind === LeaveLedgerKind.COMP_OFF_EXPIRY || (e.kind === LeaveLedgerKind.CARRY_FORWARD && num(e.days) < 0),
    );
    const balance = tracks ? sum(() => true) : 0;
    return {
      leaveType: serializeType(t),
      tracksBalance: tracks,
      opening,
      accrued,
      adjusted,
      used: round2(used),
      lapsed: round2(lapsed),
      pending,
      balance,
      available: round2(balance - pending),
    };
  });
}

export async function availableFor(db: Db, employeeId: string, leaveTypeId: string, year: number) {
  const balances = await balancesFor(db, employeeId, year, { includeInactive: true });
  return balances.find((b) => b.leaveType.id === leaveTypeId) ?? null;
}

// The year-end job closes a year by writing a negative carry-forward; after
// that, paid leave for that year can no longer be applied.
export async function isYearClosed(db: Db, employeeId: string, leaveTypeId: string, year: number) {
  const row = await db.leaveLedgerEntry.findFirst({ where: { employeeId, leaveTypeId, kind: LeaveLedgerKind.CARRY_FORWARD, period: `${year}-out` } });
  return !!row;
}

// ── People ──────────────────────────────────────────────────────────────────

export async function canManageLeave(actor: AuthUser) {
  return (await getEffectivePermissions(actor.id, actor.role)).has(PERMISSIONS.HR_LEAVE_MANAGE);
}

// HR for an employee = holds hr.leave.manage and covers their branch.
export async function isLeaveHrFor(actor: AuthUser, regionId: string) {
  if (!(await canManageLeave(actor))) return false;
  return CROSS_REGION_ROLES.includes(actor.role) || actor.regionId === regionId;
}

// Who gets the "waiting for HR" notification: the branch's HR admins, or the
// super admins when a branch has none.
export async function hrApproverUserIds(regionId: string, excludeUserId?: string) {
  const hr = await prisma.user.findMany({ where: { role: Role.HR_ADMIN, regionId, status: UserStatus.ACTIVE }, select: { id: true } });
  const ids = hr.length
    ? hr.map((u) => u.id)
    : (await prisma.user.findMany({ where: { role: Role.SUPER_ADMIN, status: UserStatus.ACTIVE }, select: { id: true } })).map((u) => u.id);
  return ids.filter((id) => id !== excludeUserId);
}

// The same people as names, for "waiting for HR (Meera)" on a request.
export async function hrApproversFor(regionId: string) {
  const ids = await hrApproverUserIds(regionId);
  if (!ids.length) return [];
  return prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true }, orderBy: { name: 'asc' } });
}

export async function activeManagerOf(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { reportingTo: { select: { id: true, status: true } } } });
  return user?.reportingTo?.status === UserStatus.ACTIVE ? user.reportingTo.id : null;
}

// The alternate reporting manager can act on the manager step too (e.g. while
// the reporting manager is away). Null when unset, inactive, or the person themself.
export async function activeAlternateManagerOf(userId: string) {
  const employee = await prisma.employee.findUnique({
    where: { userId },
    select: { alternateManager: { select: { id: true, status: true } } },
  });
  const alt = employee?.alternateManager;
  return alt && alt.status === UserStatus.ACTIVE && alt.id !== userId ? alt.id : null;
}

export const dateList = (from: Date, to: Date) => {
  const out: Date[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
};
