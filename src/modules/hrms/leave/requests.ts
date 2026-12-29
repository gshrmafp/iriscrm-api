import { z } from 'zod';
import { EmployeeLifecycleStatus, LeaveLedgerKind, LeaveRequest, LeaveRequestStatus, LeaveSession, LeaveType } from '@prisma/client';
import { prisma } from '../../../core/db/prisma';
import { AppError, ForbiddenError, NotFoundError } from '../../../core/errors/AppError';
import { AuthUser } from '../../../core/middleware/types';
import { storage } from '../../../core/storage';
import { eventBus, DOMAIN_EVENTS } from '../../../core/events/eventBus';
import { audit } from '../_shared/audit';
import { resolveHrScope, scopeIncludes } from '../_shared/scope';
import { addDays, isoDate, todayInHrTimezone } from '../_shared/time';
import { Db } from '../attendance/common';
import { recomputeDay } from '../attendance/compute';
import {
  BreakdownDay,
  LIVE_STATUSES,
  PENDING_STATUSES,
  RuleType,
  checkRules,
  countLeaveDays,
  daysByMonth,
  leaveError,
  nextDecision,
  tracksBalance,
  validateSessions,
} from './calc';
import { activeAlternateManagerOf, activeManagerOf, availableFor, hrApproverUserIds, hrApproversFor, isLeaveHrFor, isYearClosed, nonWorkingLookup, num, serializeType } from './data';
import type { LeaveCancelledPayload, LeaveDecidedPayload, LeaveRequestedPayload } from './notifications';

export const dateOnly = z.coerce.date().transform((d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())));

const rangeFields = {
  leaveTypeId: z.string().min(1),
  fromDate: dateOnly,
  toDate: dateOnly,
  fromSession: z.nativeEnum(LeaveSession).default(LeaveSession.FULL),
  toSession: z.nativeEnum(LeaveSession).default(LeaveSession.FULL),
};
export const previewSchema = z.object({ ...rangeFields, hasAttachment: z.coerce.boolean().optional() });
export const applySchema = z.object({ ...rangeFields, reason: z.string().trim().min(3, 'Please add a short reason').max(1000) });
export const decideSchema = z.object({ remark: z.string().trim().max(500).optional() });
export const cancelSchema = z.object({ reason: z.string().trim().max(500).optional() });
export type ApplyInput = z.infer<typeof applySchema>;
export type PreviewInput = z.infer<typeof previewSchema>;

export const ATTACHMENT_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/heic']);

// ── Shared ──────────────────────────────────────────────────────────────────

export async function loadLeaveEmployee(userId: string) {
  const employee = await prisma.employee.findUnique({
    where: { userId },
    select: { id: true, userId: true, gender: true, joiningDate: true, lifecycleStatus: true, user: { select: { name: true, regionId: true, reportingToId: true } } },
  });
  if (!employee) throw new NotFoundError('No employee record for this account');
  if (employee.lifecycleStatus === EmployeeLifecycleStatus.EXITED) throw new ForbiddenError('This employee has exited');
  return employee;
}
type LeaveEmployee = Awaited<ReturnType<typeof loadLeaveEmployee>>;

const fmtDay = (d: Date) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const halfLabel = (s: LeaveSession) => (s === LeaveSession.FIRST_HALF ? ' (1st half)' : s === LeaveSession.SECOND_HALF ? ' (2nd half)' : '');
export function dateLabel(r: Pick<LeaveRequest, 'fromDate' | 'toDate' | 'fromSession' | 'toSession'>) {
  if (r.fromDate.getTime() === r.toDate.getTime()) return `${fmtDay(r.fromDate)} ${r.fromDate.getUTCFullYear()}${halfLabel(r.fromSession)}`;
  return `${fmtDay(r.fromDate)}${halfLabel(r.fromSession)} – ${fmtDay(r.toDate)}${halfLabel(r.toSession)} ${r.toDate.getUTCFullYear()}`;
}

export function ruleTypeOf(t: LeaveType): RuleType {
  return {
    name: t.name,
    kind: t.kind,
    perRequestDays: t.perRequestDays == null ? null : num(t.perRequestDays),
    monthlyCap: t.monthlyCap == null ? null : num(t.monthlyCap),
    allowNegative: t.allowNegative,
    noticeDays: t.noticeDays,
    maxBackdatedDays: t.maxBackdatedDays,
    maxConsecutiveDays: t.maxConsecutiveDays,
    attachmentAfterDays: t.attachmentAfterDays == null ? null : num(t.attachmentAfterDays),
    gender: t.gender,
    minServiceDays: t.minServiceDays,
    allowedInProbation: t.allowedInProbation,
  };
}

const breakdownOf = (r: { dayBreakdown: unknown }) => (Array.isArray(r.dayBreakdown) ? (r.dayBreakdown as BreakdownDay[]) : []);

// Two requests clash on a date unless one is the first half and the other the second.
function sessionsClash(a: LeaveSession, b: LeaveSession) {
  if (a === LeaveSession.FULL || b === LeaveSession.FULL) return true;
  return a === b;
}

async function assertNoOverlap(db: Db, employeeId: string, from: Date, to: Date, breakdown: BreakdownDay[], excludeId?: string) {
  const others = await db.leaveRequest.findMany({
    where: { employeeId, status: { in: LIVE_STATUSES }, fromDate: { lte: to }, toDate: { gte: from }, ...(excludeId ? { id: { not: excludeId } } : {}) },
    include: { leaveType: { select: { name: true } } },
  });
  const mine = new Map(breakdown.map((b) => [b.date, b]));
  for (const other of others) {
    for (const day of breakdownOf(other)) {
      const own = mine.get(day.date);
      if (!own || own.weight === 0 || day.weight === 0) continue;
      if (sessionsClash(own.session, day.session)) {
        throw leaveError(409, 'OVERLAP', `You already have ${other.leaveType.name} on ${fmtDay(new Date(`${day.date}T00:00:00Z`))} (${other.status === LeaveRequestStatus.APPROVED ? 'approved' : 'pending'})`, {
          requestId: other.id,
        });
      }
    }
  }
}

async function monthUsageFor(db: Db, employeeId: string, leaveTypeId: string, months: string[], excludeId?: string) {
  if (!months.length) return {};
  const first = new Date(`${months[0]}-01T00:00:00Z`);
  const lastMonth = new Date(`${months[months.length - 1]}-01T00:00:00Z`);
  const last = new Date(Date.UTC(lastMonth.getUTCFullYear(), lastMonth.getUTCMonth() + 1, 0));
  const rows = await db.leaveRequest.findMany({
    where: { employeeId, leaveTypeId, status: { in: LIVE_STATUSES }, fromDate: { lte: last }, toDate: { gte: first }, ...(excludeId ? { id: { not: excludeId } } : {}) },
    select: { dayBreakdown: true },
  });
  const usage: Record<string, number> = {};
  for (const r of rows) for (const [m, d] of Object.entries(daysByMonth(breakdownOf(r)))) usage[m] = (usage[m] ?? 0) + d;
  return usage;
}

// Counts the days and checks every rule. Throws the first broken rule.
async function evaluate(db: Db, employee: LeaveEmployee, type: LeaveType, input: PreviewInput, hasAttachment: boolean) {
  validateSessions({ from: input.fromDate, to: input.toDate, fromSession: input.fromSession, toSession: input.toSession }, type.allowHalfDay);
  const nonWorking = await nonWorkingLookup(db, employee.id, employee.user.regionId, input.fromDate, input.toDate);
  const { days, breakdown } = countLeaveDays({
    from: input.fromDate,
    to: input.toDate,
    fromSession: input.fromSession,
    toSession: input.toSession,
    countNonWorkingDays: type.countNonWorkingDays,
    nonWorking,
  });
  const today = todayInHrTimezone();
  const year = input.fromDate.getUTCFullYear();
  const tracks = tracksBalance(type.kind);
  const balance = tracks ? await availableFor(db, employee.id, type.id, year) : null;
  const monthDays = type.monthlyCap != null ? daysByMonth(breakdown) : undefined;
  const monthUsage = monthDays ? await monthUsageFor(db, employee.id, type.id, Object.keys(monthDays).sort()) : undefined;
  const yearClosed = tracks && year < today.getUTCFullYear() ? await isYearClosed(db, employee.id, type.id, year) : false;
  const result = { days, breakdown, available: balance?.available ?? null, balanceAfter: balance ? Math.round((balance.available - days) * 100) / 100 : null };
  checkRules({
    type: ruleTypeOf(type),
    employee,
    today,
    from: input.fromDate,
    to: input.toDate,
    days,
    hasAttachment,
    available: balance?.available ?? null,
    monthDays,
    monthUsage,
    yearClosed,
  });
  await assertNoOverlap(db, employee.id, input.fromDate, input.toDate, breakdown);
  return result;
}

async function activeType(leaveTypeId: string) {
  const type = await prisma.leaveType.findUnique({ where: { id: leaveTypeId } });
  if (!type || !type.active) throw leaveError(400, 'INVALID_TYPE', 'This leave type is not available');
  return type;
}

// Names for the people on a request (approver, deciders, canceller).
// Names for the people on a request (approver, deciders, canceller), plus the
// HR approvers for the second step — the branch's HR admins, minus the applicant.
export async function withPeople<
  T extends Pick<LeaveRequest, 'managerApproverId' | 'managerDecidedById' | 'hrDecidedById' | 'cancelledById'> & { employee: { userId: string; user: { regionId: string } } },
>(rows: T[]) {
  const ids = [...new Set(rows.flatMap((r) => [r.managerApproverId, r.managerDecidedById, r.hrDecidedById, r.cancelledById]).filter((v): v is string => !!v))];
  const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : [];
  const name = (id: string | null) => (id ? users.find((u) => u.id === id)?.name ?? null : null);
  const hrByRegion = new Map<string, { id: string; name: string }[]>();
  for (const regionId of new Set(rows.map((r) => r.employee.user.regionId))) hrByRegion.set(regionId, await hrApproversFor(regionId));
  return rows.map((r) => ({
    ...r,
    managerApproverName: name(r.managerApproverId),
    managerDecidedByName: name(r.managerDecidedById),
    hrDecidedByName: name(r.hrDecidedById),
    cancelledByName: name(r.cancelledById),
    hrApprovers: (hrByRegion.get(r.employee.user.regionId) ?? []).filter((u) => u.id !== r.employee.userId),
  }));
}

export const requestInclude = {
  leaveType: true,
  employee: {
    select: {
      id: true,
      userId: true,
      alternateManagerId: true,
      department: { select: { id: true, name: true } },
      designation: { select: { id: true, name: true } },
      user: { select: { name: true, regionId: true, reportingToId: true, region: { select: { id: true, name: true } } } },
    },
  },
} as const;

type RequestRow = LeaveRequest & {
  leaveType: LeaveType;
  employee: {
    id: string;
    userId: string;
    alternateManagerId: string | null;
    department: { id: string; name: string } | null;
    designation: { id: string; name: string } | null;
    user: { name: string; regionId: string; reportingToId: string | null; region: { id: string; name: string } };
  };
};

export function serializeRequest(
  r: RequestRow & Partial<Record<'managerApproverName' | 'managerDecidedByName' | 'hrDecidedByName' | 'cancelledByName', string | null>> & { hrApprovers?: { id: string; name: string }[] },
) {
  const { attachmentKey, employee, ...rest } = r;
  return {
    ...rest,
    days: num(r.days),
    dayBreakdown: breakdownOf(r),
    leaveType: serializeType(r.leaveType),
    hasAttachment: !!attachmentKey,
    dateLabel: dateLabel(r),
    employee: {
      employeeId: employee.id,
      userId: employee.userId,
      name: employee.user.name,
      department: employee.department,
      designation: employee.designation,
      region: employee.user.region,
    },
  };
}

async function recomputeRange(db: Db, employeeId: string, from: Date, to: Date) {
  const today = todayInHrTimezone();
  const last = to < today ? to : today;
  for (let d = from; d <= last; d = addDays(d, 1)) await recomputeDay(db, employeeId, d);
}

// ── Preview / apply ─────────────────────────────────────────────────────────

// Never throws for a broken rule — returns it as `issue` so the form can show it.
export async function preview(actor: AuthUser, input: PreviewInput) {
  const employee = await loadLeaveEmployee(actor.id);
  const type = await activeType(input.leaveTypeId);
  try {
    const result = await evaluate(prisma, employee, type, input, !!input.hasAttachment);
    return { ...result, issue: null };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    // Re-count without rules so the form still shows the day total.
    let counted: { days: number; breakdown: BreakdownDay[] } = { days: 0, breakdown: [] };
    if (input.toDate >= input.fromDate && error.code !== 'RANGE_TOO_LONG') {
      const nonWorking = await nonWorkingLookup(prisma, employee.id, employee.user.regionId, input.fromDate, input.toDate);
      counted = countLeaveDays({ from: input.fromDate, to: input.toDate, fromSession: input.fromSession, toSession: input.toSession, countNonWorkingDays: type.countNonWorkingDays, nonWorking });
    }
    const balance = tracksBalance(type.kind) ? await availableFor(prisma, employee.id, type.id, input.fromDate.getUTCFullYear()) : null;
    return {
      ...counted,
      available: balance?.available ?? null,
      balanceAfter: balance ? Math.round((balance.available - counted.days) * 100) / 100 : null,
      issue: { code: error.code, message: error.message, details: error.details ?? null },
    };
  }
}

export async function apply(actor: AuthUser, input: ApplyInput, file?: Express.Multer.File) {
  const employee = await loadLeaveEmployee(actor.id);
  const type = await activeType(input.leaveTypeId);
  if (file && !ATTACHMENT_TYPES.has(file.mimetype)) throw leaveError(400, 'INVALID_ATTACHMENT', 'Attach a PDF or an image (JPG, PNG, WEBP)');
  const managerId = await activeManagerOf(actor.id);
  const alternateId = managerId ? await activeAlternateManagerOf(actor.id) : null;
  const stored = file ? await storage.upload({ buffer: file.buffer, fileName: file.originalname, mimeType: file.mimetype, scope: `hr-leave/${employee.id}` }) : null;

  let created: RequestRow;
  try {
    created = await prisma.$transaction(async (tx) => {
      // One leave change at a time per employee so two requests can't overdraw.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`leave:${employee.id}`}))`;
      const { days, breakdown } = await evaluate(tx, employee, type, input, !!file);
      const row = await tx.leaveRequest.create({
        data: {
          employeeId: employee.id,
          leaveTypeId: type.id,
          fromDate: input.fromDate,
          toDate: input.toDate,
          fromSession: input.fromSession,
          toSession: input.fromDate.getTime() === input.toDate.getTime() ? input.fromSession : input.toSession,
          days,
          dayBreakdown: breakdown as unknown as object,
          reason: input.reason,
          attachmentKey: stored?.storageKey ?? null,
          attachmentName: file?.originalname ?? null,
          attachmentMime: file?.mimetype ?? null,
          status: managerId ? LeaveRequestStatus.PENDING_MANAGER : LeaveRequestStatus.PENDING_HR,
          managerApproverId: managerId,
        },
        include: requestInclude,
      });
      await audit(tx, { entityType: 'LeaveRequest', entityId: row.id, action: 'CREATE', actor, to: { type: type.code, from: isoDate(input.fromDate), to: isoDate(input.toDate), days } });
      return row;
    });
  } catch (error) {
    if (stored) await storage.delete(stored.storageKey).catch(() => undefined);
    throw error;
  }

  const step = created.status === LeaveRequestStatus.PENDING_MANAGER ? 'MANAGER' : 'HR';
  eventBus.publish<LeaveRequestedPayload>(DOMAIN_EVENTS.LEAVE_REQUESTED, {
    requestId: created.id,
    notifyUserIds: step === 'MANAGER' ? [managerId!, ...(alternateId && alternateId !== managerId ? [alternateId] : [])] : await hrApproverUserIds(employee.user.regionId, actor.id),
    employeeName: employee.user.name,
    typeName: type.name,
    dateLabel: dateLabel(created),
    days: num(created.days),
    step,
  });
  const [withNames] = await withPeople([created]);
  return serializeRequest(withNames);
}

// ── Decide / cancel ─────────────────────────────────────────────────────────

async function loadRequest(id: string) {
  const request = await prisma.leaveRequest.findUnique({ where: { id }, include: requestInclude });
  if (!request) throw new NotFoundError('Leave request not found');
  return request;
}

export async function decide(actor: AuthUser, id: string, approve: boolean, remark?: string) {
  const request = await loadRequest(id);
  if (request.employee.userId === actor.id) throw new ForbiddenError('You cannot decide your own request');
  const actorIsHr = await isLeaveHrFor(actor, request.employee.user.regionId);
  const next = nextDecision({
    status: request.status,
    managerApproverId: request.managerApproverId,
    alternateManagerId: request.employee.alternateManagerId,
    actorId: actor.id,
    actorIsHr,
    requiresHr: request.leaveType.requiresHrApproval,
    approve,
  });
  const now = new Date();

  const updated = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`leave:${request.employeeId}`}))`;
    const claimed = await tx.leaveRequest.updateMany({
      where: { id, status: request.status },
      data: {
        status: next.status,
        ...(next.asManager ? { managerDecidedById: actor.id, managerDecidedAt: now, managerRemark: remark ?? null } : {}),
        ...(next.asHr ? { hrDecidedById: actor.id, hrDecidedAt: now, hrRemark: remark ?? null } : {}),
      },
    });
    if (claimed.count !== 1) throw leaveError(409, 'ALREADY_DECIDED', 'Someone else just acted on this request');
    if (next.status === LeaveRequestStatus.APPROVED) {
      if (tracksBalance(request.leaveType.kind)) {
        await tx.leaveLedgerEntry.create({
          data: {
            employeeId: request.employeeId,
            leaveTypeId: request.leaveTypeId,
            year: request.fromDate.getUTCFullYear(),
            kind: LeaveLedgerKind.LEAVE_DEBIT,
            days: -num(request.days),
            period: request.id,
            refId: request.id,
            createdById: actor.id,
          },
        });
      }
      await recomputeRange(tx, request.employeeId, request.fromDate, request.toDate);
    }
    await audit(tx, { entityType: 'LeaveRequest', entityId: id, action: approve ? (next.status === LeaveRequestStatus.APPROVED ? 'APPROVE' : 'APPROVE_STEP') : 'REJECT', actor, remark });
    return tx.leaveRequest.findUniqueOrThrow({ where: { id }, include: requestInclude });
  });

  const label = dateLabel(request);
  eventBus.publish<LeaveDecidedPayload>(DOMAIN_EVENTS.LEAVE_DECIDED, {
    requestId: id,
    employeeUserId: request.employee.userId,
    outcome: next.status === LeaveRequestStatus.PENDING_HR ? 'MANAGER_APPROVED' : next.status === LeaveRequestStatus.APPROVED ? 'APPROVED' : 'REJECTED',
    typeName: request.leaveType.name,
    dateLabel: label,
    remark,
  });
  if (next.status === LeaveRequestStatus.PENDING_HR) {
    eventBus.publish<LeaveRequestedPayload>(DOMAIN_EVENTS.LEAVE_REQUESTED, {
      requestId: id,
      notifyUserIds: await hrApproverUserIds(request.employee.user.regionId, request.employee.userId),
      employeeName: request.employee.user.name,
      typeName: request.leaveType.name,
      dateLabel: label,
      days: num(request.days),
      step: 'HR',
    });
  }
  const [withNames] = await withPeople([updated]);
  return serializeRequest(withNames);
}

export async function cancel(actor: AuthUser, id: string, reason?: string) {
  const request = await loadRequest(id);
  const isOwner = request.employee.userId === actor.id;
  const actorIsHr = await isLeaveHrFor(actor, request.employee.user.regionId);
  if (!isOwner && !actorIsHr) throw new ForbiddenError('Only the employee or HR can cancel this leave');
  if (request.status === LeaveRequestStatus.CANCELLED || request.status === LeaveRequestStatus.REJECTED) {
    throw leaveError(409, 'ALREADY_CLOSED', `This request is already ${request.status.toLowerCase()}`);
  }
  const wasApproved = request.status === LeaveRequestStatus.APPROVED;
  const started = request.fromDate <= todayInHrTimezone();
  if (wasApproved && started && !actorIsHr) throw leaveError(403, 'ALREADY_STARTED', 'This leave has already started. Ask HR to revoke it.');

  const updated = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`leave:${request.employeeId}`}))`;
    const claimed = await tx.leaveRequest.updateMany({
      where: { id, status: request.status },
      data: { status: LeaveRequestStatus.CANCELLED, cancelledById: actor.id, cancelledAt: new Date(), cancelReason: reason ?? null },
    });
    if (claimed.count !== 1) throw leaveError(409, 'ALREADY_DECIDED', 'This request just changed — refresh and try again');
    if (wasApproved) {
      if (tracksBalance(request.leaveType.kind)) {
        await tx.leaveLedgerEntry.create({
          data: {
            employeeId: request.employeeId,
            leaveTypeId: request.leaveTypeId,
            year: request.fromDate.getUTCFullYear(),
            kind: LeaveLedgerKind.LEAVE_REVERSAL,
            days: num(request.days),
            period: request.id,
            refId: request.id,
            createdById: actor.id,
          },
        });
      }
      await recomputeRange(tx, request.employeeId, request.fromDate, request.toDate);
    }
    await audit(tx, { entityType: 'LeaveRequest', entityId: id, action: isOwner ? 'CANCEL' : 'REVOKE', actor, remark: reason });
    return tx.leaveRequest.findUniqueOrThrow({ where: { id }, include: requestInclude });
  });

  // Tell the manager if they had approved it or still have it in their inbox.
  const notify = request.managerApproverId && request.managerApproverId !== actor.id && (wasApproved || request.status === LeaveRequestStatus.PENDING_MANAGER) ? [request.managerApproverId] : [];
  eventBus.publish<LeaveCancelledPayload>(DOMAIN_EVENTS.LEAVE_CANCELLED, {
    requestId: id,
    notifyUserIds: notify,
    employeeName: request.employee.user.name,
    typeName: request.leaveType.name,
    dateLabel: dateLabel(request),
    byHr: !isOwner,
    employeeUserId: request.employee.userId,
  });
  const [withNames] = await withPeople([updated]);
  return serializeRequest(withNames);
}

// ── Reads on a single request ───────────────────────────────────────────────

async function assertCanView(actor: AuthUser, request: RequestRow) {
  if (request.employee.userId === actor.id || request.managerApproverId === actor.id) return;
  if (request.employee.alternateManagerId === actor.id) return;
  if (await isLeaveHrFor(actor, request.employee.user.regionId)) return;
  const scope = await resolveHrScope(actor);
  if (scopeIncludes(scope, { userId: request.employee.userId, regionId: request.employee.user.regionId })) return;
  throw new NotFoundError('Leave request not found');
}

export async function getRequest(actor: AuthUser, id: string) {
  const request = await loadRequest(id);
  await assertCanView(actor, request);
  const [withNames] = await withPeople([request]);
  return serializeRequest(withNames);
}

export async function attachmentFile(actor: AuthUser, id: string) {
  const request = await loadRequest(id);
  await assertCanView(actor, request);
  if (!request.attachmentKey) throw new NotFoundError('No attachment on this request');
  return { storageKey: request.attachmentKey, fileName: request.attachmentName ?? 'attachment', mimeType: request.attachmentMime ?? 'application/octet-stream' };
}

export async function myRequests(actor: AuthUser, year: number) {
  const employee = await loadLeaveEmployee(actor.id);
  const rows = await prisma.leaveRequest.findMany({
    where: { employeeId: employee.id, fromDate: { lte: new Date(Date.UTC(year, 11, 31)) }, toDate: { gte: new Date(Date.UTC(year, 0, 1)) } },
    include: requestInclude,
    orderBy: [{ fromDate: 'desc' }, { createdAt: 'desc' }],
  });
  return (await withPeople(rows)).map(serializeRequest);
}

export { PENDING_STATUSES };
