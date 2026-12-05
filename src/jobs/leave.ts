import { EmployeeLifecycleStatus, LeaveKind, LeaveLedgerKind, LeaveRequestStatus, NotificationType, Prisma, UserStatus } from '@prisma/client';
import { prisma } from '../core/db/prisma';
import { notificationRepository } from '../modules/notifications/repository';
import { DAY_MS, todayInHrTimezone } from '../modules/hrms/_shared/time';
import { hrApproverUserIds, num } from '../modules/hrms/leave/data';

export interface LeaveJobScope {
  employeeIds?: string[];
  regionId?: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100 + 0; // + 0 turns -0 into 0

function employeeWhere(scope?: LeaveJobScope): Prisma.EmployeeWhereInput {
  return {
    lifecycleStatus: { not: EmployeeLifecycleStatus.EXITED },
    user: { status: UserStatus.ACTIVE, ...(scope?.regionId ? { regionId: scope.regionId } : {}) },
    ...(scope?.employeeIds ? { id: { in: scope.employeeIds } } : {}),
  };
}

async function yearBalance(employeeId: string, leaveTypeId: string, year: number) {
  const agg = await prisma.leaveLedgerEntry.aggregate({ where: { employeeId, leaveTypeId, year }, _sum: { days: true } });
  return num(agg._sum.days);
}

// 1st of every month: credit each paid type's monthly accrual. Someone who
// joins after the 15th starts accruing next month. Never exceeds maxBalance.
// Idempotent: the ledger's (employee, type, kind, period) key stops repeats.
export async function runMonthlyAccrual(now: Date = new Date(), scope?: LeaveJobScope) {
  const today = todayInHrTimezone(now);
  const year = today.getUTCFullYear();
  const month = today.getUTCMonth();
  const period = `${year}-${String(month + 1).padStart(2, '0')}`;
  const monthEnd = new Date(Date.UTC(year, month + 1, 0));
  const types = (await prisma.leaveType.findMany({ where: { active: true, kind: LeaveKind.PAID, accrualPerMonth: { gt: 0 } } })).filter((t) => num(t.accrualPerMonth) > 0);
  if (!types.length) return { credited: 0, period };
  const employees = await prisma.employee.findMany({ where: employeeWhere(scope), select: { id: true, joiningDate: true, gender: true } });
  let credited = 0;
  for (const e of employees) {
    if (e.joiningDate) {
      if (e.joiningDate > monthEnd) continue;
      if (e.joiningDate.getUTCFullYear() === year && e.joiningDate.getUTCMonth() === month && e.joiningDate.getUTCDate() > 15) continue;
    }
    const rows: Prisma.LeaveLedgerEntryCreateManyInput[] = [];
    for (const t of types) {
      if (t.gender && e.gender !== t.gender) continue;
      let days = num(t.accrualPerMonth);
      if (t.maxBalance != null) days = Math.min(days, num(t.maxBalance) - (await yearBalance(e.id, t.id, year)));
      days = round2(days);
      if (days <= 0) continue;
      rows.push({ employeeId: e.id, leaveTypeId: t.id, year, kind: LeaveLedgerKind.ACCRUAL, days, period, note: `Monthly credit ${period}` });
    }
    if (rows.length) credited += (await prisma.leaveLedgerEntry.createMany({ data: rows, skipDuplicates: true })).count;
  }
  return { credited, period };
}

// 1 Jan: close last year. Carry forward up to maxCarryForward (null = all),
// lapse the rest. A negative balance carries over as it is.
export async function runYearEnd(now: Date = new Date(), scope?: LeaveJobScope & { year?: number }) {
  const closing = scope?.year ?? todayInHrTimezone(now).getUTCFullYear() - 1;
  const types = await prisma.leaveType.findMany({ where: { kind: LeaveKind.PAID } });
  const employees = await prisma.employee.findMany({ where: employeeWhere(scope), select: { id: true } });
  let carried = 0;
  let lapsed = 0;
  for (const e of employees) {
    for (const t of types) {
      const closed = await prisma.leaveLedgerEntry.findFirst({ where: { employeeId: e.id, leaveTypeId: t.id, kind: LeaveLedgerKind.CARRY_FORWARD, period: `${closing}-out` } });
      if (closed) continue;
      const balance = await yearBalance(e.id, t.id, closing);
      const cf = balance < 0 ? balance : round2(t.maxCarryForward == null ? balance : Math.min(balance, num(t.maxCarryForward)));
      const lapse = round2(balance - cf);
      const base = { employeeId: e.id, leaveTypeId: t.id };
      const rows: Prisma.LeaveLedgerEntryCreateManyInput[] = [
        { ...base, year: closing, kind: LeaveLedgerKind.CARRY_FORWARD, days: -cf, period: `${closing}-out`, note: `Carried to ${closing + 1}` },
        { ...base, year: closing + 1, kind: LeaveLedgerKind.CARRY_FORWARD, days: cf, period: `${closing}`, note: `Carried from ${closing}` },
      ];
      if (lapse > 0) rows.push({ ...base, year: closing, kind: LeaveLedgerKind.LAPSE, days: -lapse, period: `${closing}`, note: `Lapsed at the end of ${closing}` });
      await prisma.leaveLedgerEntry.createMany({ data: rows, skipDuplicates: true });
      if (cf > 0) carried++;
      if (lapse > 0) lapsed++;
    }
  }
  return { year: closing, carried, lapsed };
}

// Daily: comp-off credits not used by their expiry date lapse. Usage is
// matched to the earliest-expiring credits first.
export async function runCompOffExpiry(now: Date = new Date(), scope?: LeaveJobScope) {
  const today = todayInHrTimezone(now);
  const due = await prisma.leaveLedgerEntry.findMany({
    where: { kind: LeaveLedgerKind.COMP_OFF_CREDIT, expiresOn: { lt: today }, employee: employeeWhere(scope) },
    select: { employeeId: true },
    distinct: ['employeeId'],
  });
  let expired = 0;
  for (const { employeeId } of due) {
    const entries = await prisma.leaveLedgerEntry.findMany({
      where: { employeeId, leaveType: { kind: LeaveKind.COMP_OFF } },
      orderBy: [{ expiresOn: 'asc' }, { createdAt: 'asc' }],
    });
    let used = -entries
      .filter((x) => x.kind === LeaveLedgerKind.LEAVE_DEBIT || x.kind === LeaveLedgerKind.LEAVE_REVERSAL || x.kind === LeaveLedgerKind.ADJUSTMENT)
      .reduce((s, x) => s + num(x.days), 0);
    const expiredFor = new Set(entries.filter((x) => x.kind === LeaveLedgerKind.COMP_OFF_EXPIRY).map((x) => x.period));
    for (const credit of entries.filter((x) => x.kind === LeaveLedgerKind.COMP_OFF_CREDIT)) {
      const covered = Math.max(0, Math.min(num(credit.days), used));
      used -= covered;
      const leftover = round2(num(credit.days) - covered);
      if (!credit.expiresOn || credit.expiresOn >= today || leftover <= 0 || expiredFor.has(credit.id)) continue;
      const result = await prisma.leaveLedgerEntry.createMany({
        data: [{ employeeId, leaveTypeId: credit.leaveTypeId, year: credit.year, kind: LeaveLedgerKind.COMP_OFF_EXPIRY, days: -leftover, period: credit.id, refId: credit.id, note: 'Comp-off expired unused' }],
        skipDuplicates: true,
      });
      expired += result.count;
    }
  }
  return { expired };
}

// Daily 10:00: one nudge per approver with requests waiting over 2 days.
export async function runApprovalReminder(now: Date = new Date(), scope?: LeaveJobScope) {
  const cutoff = new Date(now.getTime() - 2 * DAY_MS);
  const pendingWhere = { status: { in: [LeaveRequestStatus.PENDING_MANAGER, LeaveRequestStatus.PENDING_HR] }, createdAt: { lt: cutoff }, employee: employeeWhere(scope) };
  const select = { status: true, managerApproverId: true, employee: { select: { userId: true, user: { select: { regionId: true } } } } } as const;
  const [leaves, claims] = await Promise.all([
    prisma.leaveRequest.findMany({ where: pendingWhere, select }),
    prisma.compOffClaim.findMany({ where: pendingWhere, select }),
  ]);
  const counts = new Map<string, number>();
  const hrCache = new Map<string, string[]>();
  for (const row of [...leaves, ...claims]) {
    let approvers: string[];
    if (row.status === LeaveRequestStatus.PENDING_MANAGER && row.managerApproverId) approvers = [row.managerApproverId];
    else {
      const region = row.employee.user.regionId;
      if (!hrCache.has(region)) hrCache.set(region, await hrApproverUserIds(region));
      approvers = hrCache.get(region)!.filter((id) => id !== row.employee.userId);
    }
    for (const id of approvers) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  for (const [userId, count] of counts) {
    await notificationRepository.create({
      userId,
      type: NotificationType.LEAVE_APPROVAL_REMINDER,
      entityType: 'LeaveInbox',
      entityId: userId,
      title: `${count} leave request${count === 1 ? ' is' : 's are'} waiting for your approval`,
      body: 'Open Leave → Approvals to review them.',
    });
  }
  return { reminded: counts.size };
}
