import { z } from 'zod';
import { LeaveKind, LeaveLedgerKind, LeaveRequestStatus, Prisma } from '@prisma/client';
import { prisma } from '../../../core/db/prisma';
import { ForbiddenError, NotFoundError } from '../../../core/errors/AppError';
import { AuthUser } from '../../../core/middleware/types';
import { eventBus, DOMAIN_EVENTS } from '../../../core/events/eventBus';
import { audit } from '../_shared/audit';
import { addDays, isoDate, todayInHrTimezone } from '../_shared/time';
import { isWeeklyOff } from '../attendance/common';
import { compOffDaysFor, leaveError, nextDecision } from './calc';
import { activeManagerOf, hrApproverUserIds, holidaysBetween, isLeaveHrFor, num, shiftResolverFor } from './data';
import { dateOnly, loadLeaveEmployee } from './requests';
import type { CompOffDecidedPayload, CompOffRequestedPayload } from './notifications';

export const CLAIM_WINDOW_DAYS = 30;
export const claimSchema = z.object({ workDate: dateOnly, reason: z.string().trim().min(3, 'Please say what you worked on').max(500) });

const fmt = (d: Date) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

export async function compOffType() {
  const type = await prisma.leaveType.findFirst({ where: { kind: LeaveKind.COMP_OFF, active: true }, orderBy: { sortOrder: 'asc' } });
  if (!type) throw leaveError(400, 'COMP_OFF_DISABLED', 'Comp-off is not enabled');
  return type;
}

export const claimInclude = {
  employee: { select: { id: true, userId: true, alternateManagerId: true, user: { select: { name: true, regionId: true } }, department: { select: { name: true } } } },
} as const;
type ClaimRow = Prisma.CompOffClaimGetPayload<{ include: typeof claimInclude }>;

export function serializeClaim(c: ClaimRow) {
  return {
    ...c,
    days: num(c.days),
    employee: { employeeId: c.employee.id, userId: c.employee.userId, name: c.employee.user.name, department: c.employee.department?.name ?? null },
  };
}

// Off days (weekly off or holiday) in the last 30 days where the caller
// worked and hasn't claimed yet — what the claim form offers.
export async function eligibleDays(actor: AuthUser) {
  const employee = await loadLeaveEmployee(actor.id);
  const today = todayInHrTimezone();
  const from = addDays(today, -CLAIM_WINDOW_DAYS);
  const [days, holidays, shiftOn, claims] = await Promise.all([
    prisma.attendanceDay.findMany({
      where: { employeeId: employee.id, workDate: { gte: from, lte: today }, firstInAt: { not: null } },
      orderBy: { workDate: 'desc' },
      select: { workDate: true, workedMinutes: true },
    }),
    holidaysBetween(prisma, employee.user.regionId, from, today),
    shiftResolverFor(prisma, employee.id, employee.user.regionId, from, today),
    prisma.compOffClaim.findMany({ where: { employeeId: employee.id, workDate: { gte: from }, status: { in: [LeaveRequestStatus.PENDING_MANAGER, LeaveRequestStatus.PENDING_HR, LeaveRequestStatus.APPROVED] } }, select: { workDate: true } }),
  ]);
  const claimed = new Set(claims.map((c) => isoDate(c.workDate)));
  const holidayOn = new Map(holidays.map((h) => [isoDate(h.date), h.name]));
  return days
    .map((d) => {
      const key = isoDate(d.workDate);
      const shift = shiftOn(d.workDate);
      const holidayName = holidayOn.get(key);
      const reason = holidayName ? 'HOLIDAY' : isWeeklyOff(shift, d.workDate) ? 'WEEKLY_OFF' : null;
      return { date: key, workedMinutes: d.workedMinutes, days: compOffDaysFor(d.workedMinutes, shift), reason, holidayName: holidayName ?? null };
    })
    .filter((d) => d.reason && d.days > 0 && !claimed.has(d.date));
}

export async function claim(actor: AuthUser, input: z.infer<typeof claimSchema>) {
  const employee = await loadLeaveEmployee(actor.id);
  await compOffType();
  const eligible = (await eligibleDays(actor)).find((d) => d.date === isoDate(input.workDate));
  if (!eligible) {
    throw leaveError(400, 'NOT_ELIGIBLE', `Comp-off can be claimed for a weekly off or holiday you worked in the last ${CLAIM_WINDOW_DAYS} days`);
  }
  const managerId = await activeManagerOf(actor.id);
  let created;
  try {
    created = await prisma.$transaction(async (tx) => {
      const row = await tx.compOffClaim.create({
        data: {
          employeeId: employee.id,
          workDate: input.workDate,
          days: eligible.days,
          reason: input.reason,
          status: managerId ? LeaveRequestStatus.PENDING_MANAGER : LeaveRequestStatus.PENDING_HR,
          managerApproverId: managerId,
        },
        include: claimInclude,
      });
      await audit(tx, { entityType: 'CompOffClaim', entityId: row.id, action: 'CREATE', actor, to: { workDate: isoDate(input.workDate), days: eligible.days } });
      return row;
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw leaveError(409, 'ALREADY_CLAIMED', 'You already claimed comp-off for this day');
    throw error;
  }
  eventBus.publish<CompOffRequestedPayload>(DOMAIN_EVENTS.COMP_OFF_REQUESTED, {
    claimId: created.id,
    notifyUserIds: managerId ? [managerId] : await hrApproverUserIds(employee.user.regionId, actor.id),
    employeeName: employee.user.name,
    dateLabel: fmt(input.workDate),
    days: eligible.days,
  });
  return serializeClaim(created);
}

export async function myClaims(actor: AuthUser) {
  const employee = await loadLeaveEmployee(actor.id);
  const rows = await prisma.compOffClaim.findMany({ where: { employeeId: employee.id }, include: claimInclude, orderBy: { workDate: 'desc' }, take: 100 });
  return rows.map(serializeClaim);
}

export async function decideClaim(actor: AuthUser, id: string, approve: boolean, remark?: string) {
  const claimRow = await prisma.compOffClaim.findUnique({ where: { id }, include: claimInclude });
  if (!claimRow) throw new NotFoundError('Comp-off claim not found');
  if (claimRow.employee.userId === actor.id) throw new ForbiddenError('You cannot decide your own claim');
  const type = await compOffType();
  const next = nextDecision({
    status: claimRow.status,
    managerApproverId: claimRow.managerApproverId,
    alternateManagerId: claimRow.employee.alternateManagerId,
    actorId: actor.id,
    actorIsHr: await isLeaveHrFor(actor, claimRow.employee.user.regionId),
    requiresHr: type.requiresHrApproval,
    approve,
  });
  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    const done = await tx.compOffClaim.updateMany({
      where: { id, status: claimRow.status },
      data: {
        status: next.status,
        ...(next.asManager ? { managerDecidedById: actor.id, managerDecidedAt: now, managerRemark: remark ?? null } : {}),
        ...(next.asHr ? { hrDecidedById: actor.id, hrDecidedAt: now, hrRemark: remark ?? null } : {}),
      },
    });
    if (done.count !== 1) throw leaveError(409, 'ALREADY_DECIDED', 'Someone else just acted on this claim');
    if (next.status === LeaveRequestStatus.APPROVED) {
      await tx.leaveLedgerEntry.create({
        data: {
          employeeId: claimRow.employeeId,
          leaveTypeId: type.id,
          year: claimRow.workDate.getUTCFullYear(),
          kind: LeaveLedgerKind.COMP_OFF_CREDIT,
          days: num(claimRow.days),
          period: claimRow.id,
          refId: claimRow.id,
          expiresOn: addDays(claimRow.workDate, type.compOffExpiryDays ?? 90),
          createdById: actor.id,
          note: `Worked on ${isoDate(claimRow.workDate)}`,
        },
      });
    }
    await audit(tx, { entityType: 'CompOffClaim', entityId: id, action: approve ? 'APPROVE' : 'REJECT', actor, remark });
    return tx.compOffClaim.findUniqueOrThrow({ where: { id }, include: claimInclude });
  });
  eventBus.publish<CompOffDecidedPayload>(DOMAIN_EVENTS.COMP_OFF_DECIDED, {
    claimId: id,
    employeeUserId: claimRow.employee.userId,
    outcome: next.status === LeaveRequestStatus.PENDING_HR ? 'MANAGER_APPROVED' : next.status === LeaveRequestStatus.APPROVED ? 'APPROVED' : 'REJECTED',
    dateLabel: fmt(claimRow.workDate),
    remark,
  });
  if (next.status === LeaveRequestStatus.PENDING_HR) {
    eventBus.publish<CompOffRequestedPayload>(DOMAIN_EVENTS.COMP_OFF_REQUESTED, {
      claimId: id,
      notifyUserIds: await hrApproverUserIds(claimRow.employee.user.regionId, claimRow.employee.userId),
      employeeName: claimRow.employee.user.name,
      dateLabel: fmt(claimRow.workDate),
      days: num(claimRow.days),
    });
  }
  return serializeClaim(updated);
}

export async function cancelClaim(actor: AuthUser, id: string) {
  const claimRow = await prisma.compOffClaim.findUnique({ where: { id }, include: claimInclude });
  if (!claimRow || claimRow.employee.userId !== actor.id) throw new NotFoundError('Comp-off claim not found');
  const done = await prisma.compOffClaim.updateMany({
    where: { id, status: { in: [LeaveRequestStatus.PENDING_MANAGER, LeaveRequestStatus.PENDING_HR] } },
    data: { status: LeaveRequestStatus.CANCELLED, cancelledAt: new Date() },
  });
  if (done.count !== 1) throw leaveError(409, 'ALREADY_DECIDED', 'Only a pending claim can be cancelled');
  return serializeClaim(await prisma.compOffClaim.findUniqueOrThrow({ where: { id }, include: claimInclude }));
}
