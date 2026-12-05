import { AttendanceStatus, EmployeeLifecycleStatus, Prisma, PunchType, Shift, UserStatus } from '@prisma/client';
import { leaveAndHolidayFor } from './compute';
import { prisma } from '../../../core/db/prisma';
import { AuthUser } from '../../../core/middleware/types';
import { ForbiddenError, NotFoundError } from '../../../core/errors/AppError';
import { PERMISSIONS } from '../../../config/permissions';
import { getEffectivePermissions } from '../../../core/rbac/effectivePermissions';
import { env } from '../../../config/env';
import { employeeWhereForScope, resolveHrScope, scopeIncludes } from '../_shared/scope';
import { todayInHrTimezone } from '../_shared/time';
import { allowedFences, loadMyEmployee, serializePunch, workDateForIn } from './punch';
import { isWeeklyOff, resolveShift, shiftBounds } from './common';

const employeeSummary = {
  id: true,
  userId: true,
  user: { select: { name: true, regionId: true, region: { select: { id: true, name: true } } } },
  designation: { select: { id: true, name: true } },
  department: { select: { id: true, name: true } },
} as const;

export function shiftSummary(shift: Shift | null, workDate: Date) {
  if (!shift) return null;
  const { startAt, endAt } = shiftBounds(shift, workDate);
  return {
    id: shift.id,
    name: shift.name,
    startMinute: shift.startMinute,
    endMinute: shift.endMinute,
    graceMinutes: shift.graceMinutes,
    halfDayMinutes: shift.halfDayMinutes,
    fullDayMinutes: shift.fullDayMinutes,
    weeklyOffs: shift.weeklyOffs,
    startAt,
    endAt,
    isWeeklyOff: isWeeklyOff(shift, workDate),
  };
}

export function monthRange(month: string) {
  const [y, m] = month.split('-').map(Number);
  return { from: new Date(Date.UTC(y, m - 1, 1)), to: new Date(Date.UTC(y, m, 0)) };
}

export async function myToday(actor: AuthUser) {
  const employee = await loadMyEmployee(actor);
  const now = new Date();
  const latest = await prisma.attendancePunch.findFirst({ where: { employeeId: employee.id }, orderBy: { punchedAt: 'desc' } });
  const open = latest?.type === PunchType.IN ? latest : null;
  const workDate = open ? open.workDate : await workDateForIn(prisma, employee.id, employee.user.regionId, now);
  const [shift, day, punches, fences, context] = await Promise.all([
    resolveShift(prisma, employee.id, employee.user.regionId, workDate),
    prisma.attendanceDay.findUnique({ where: { employeeId_workDate: { employeeId: employee.id, workDate } } }),
    prisma.attendancePunch.findMany({ where: { employeeId: employee.id, workDate }, orderBy: { punchedAt: 'asc' }, include: { nearestGeofence: { select: { name: true } } } }),
    allowedFences(prisma, employee),
    leaveAndHolidayFor(prisma, employee.id, employee.user.regionId, workDate),
  ]);
  // Today's approved leave / holiday, so the clock card can say "On leave today".
  const leaveRow = context.leave
    ? await prisma.leaveRequest.findUnique({ where: { id: context.leave.id }, select: { id: true, leaveType: { select: { code: true, name: true, color: true } } } })
    : null;
  const holidayRow = context.holiday ? await prisma.holiday.findUnique({ where: { id: context.holiday.id }, select: { id: true, name: true } }) : null;
  const remoteToday = context.leave ? context.leave.kind !== 'LEAVE' : false;
  return {
    employee: { id: employee.id, userId: employee.userId, name: employee.user.name, punchAnywhere: employee.attendancePunchAnywhere || remoteToday },
    leaveToday: leaveRow && context.leave ? { requestId: leaveRow.id, ...leaveRow.leaveType, weight: context.leave.weight, kind: context.leave.kind } : null,
    holidayToday: holidayRow,
    serverTime: now,
    workDate,
    shift: shiftSummary(shift, workDate),
    day,
    punches: punches.map(serializePunch),
    nextAction: open ? PunchType.OUT : PunchType.IN,
    openSince: open?.punchedAt ?? null,
    fences,
    maxAccuracyM: env.ATTENDANCE_MAX_ACCURACY_M,
  };
}

// The caller's own punches in a date range (Logs / Day screens on mobile).
export async function myPunches(actor: AuthUser, from: Date, to: Date) {
  const employee = await loadMyEmployee(actor);
  const punches = await prisma.attendancePunch.findMany({
    where: { employeeId: employee.id, workDate: { gte: from, lte: to } },
    include: { nearestGeofence: { select: { id: true, name: true, radiusM: true } } },
    orderBy: { punchedAt: 'asc' },
  });
  return punches.map(serializePunch);
}

export async function myDays(actor: AuthUser, month: string) {
  const employee = await loadMyEmployee(actor);
  return employeeMonth(employee.id, month);
}

async function employeeMonth(employeeId: string, month: string) {
  const { from, to } = monthRange(month);
  const days = await prisma.attendanceDay.findMany({
    where: { employeeId, workDate: { gte: from, lte: to } },
    orderBy: { workDate: 'asc' },
    include: { shift: { select: { id: true, name: true } } },
  });
  const summary: Record<string, number> = {};
  let workedMinutes = 0;
  for (const d of days) {
    summary[d.status] = (summary[d.status] ?? 0) + 1;
    workedMinutes += d.workedMinutes;
  }
  return { month, days, summary, workedMinutes };
}

// ── Team / HR (scoped) ──────────────────────────────────────────────────────

async function scopedEmployeeWhere(actor: AuthUser): Promise<Prisma.EmployeeWhereInput> {
  return employeeWhereForScope(await resolveHrScope(actor));
}

async function loadScopedEmployee(actor: AuthUser, idOrCode: string) {
  const employee = await prisma.employee.findFirst({ where: { OR: [{ id: idOrCode }, { userId: idOrCode }] }, select: employeeSummary });
  if (!employee) throw new NotFoundError('Employee not found');
  const scope = await resolveHrScope(actor);
  if (!scopeIncludes(scope, { userId: employee.userId, regionId: employee.user.regionId })) throw new NotFoundError('Employee not found');
  return employee;
}

export async function employeeDays(actor: AuthUser, idOrCode: string, month: string) {
  const employee = await loadScopedEmployee(actor, idOrCode);
  return { employee, ...(await employeeMonth(employee.id, month)) };
}

export type BoardState = 'IN' | 'OUT' | 'NOT_IN' | 'ABSENT' | 'WEEKLY_OFF' | 'MISSED_PUNCH';

export async function board(actor: AuthUser, date?: Date) {
  const workDate = date ?? todayInHrTimezone();
  const isToday = workDate.getTime() === todayInHrTimezone().getTime();
  const employees = await prisma.employee.findMany({
    where: {
      AND: [
        await scopedEmployeeWhere(actor),
        { attendanceTracked: true, lifecycleStatus: { not: EmployeeLifecycleStatus.EXITED }, user: { status: UserStatus.ACTIVE } },
      ],
    },
    select: { ...employeeSummary, attendanceDays: { where: { workDate }, take: 1 } },
    orderBy: { user: { name: 'asc' } },
  });

  const rows = [];
  const counts: Record<BoardState | 'LATE' | 'TOTAL', number> = { TOTAL: 0, IN: 0, OUT: 0, NOT_IN: 0, ABSENT: 0, WEEKLY_OFF: 0, MISSED_PUNCH: 0, LATE: 0 };
  for (const { attendanceDays, ...employee } of employees) {
    const day = attendanceDays[0] ?? null;
    let state: BoardState;
    if (day?.hasOpenPunch) state = 'IN';
    else if (day?.status === AttendanceStatus.MISSED_PUNCH) state = 'MISSED_PUNCH';
    else if (day?.firstInAt) state = 'OUT';
    else if (day?.status === AttendanceStatus.WEEKLY_OFF) state = 'WEEKLY_OFF';
    else {
      const shift = await resolveShift(prisma, employee.id, employee.user.regionId, workDate);
      state = isWeeklyOff(shift, workDate) ? 'WEEKLY_OFF' : isToday ? 'NOT_IN' : 'ABSENT';
    }
    counts.TOTAL += 1;
    counts[state] += 1;
    if (day && day.lateMinutes > 0) counts.LATE += 1;
    rows.push({ employee, day, state });
  }
  return { workDate, counts, rows };
}

export interface DaysFilter {
  from: Date;
  to: Date;
  employeeId?: string;
  status?: AttendanceStatus;
  regionId?: string;
  page: number;
  pageSize: number;
}

export async function listDays(actor: AuthUser, f: DaysFilter) {
  const where: Prisma.AttendanceDayWhereInput = {
    workDate: { gte: f.from, lte: f.to },
    ...(f.status ? { status: f.status } : {}),
    employee: {
      AND: [
        await scopedEmployeeWhere(actor),
        f.employeeId ? { OR: [{ id: f.employeeId }, { userId: f.employeeId }] } : {},
        f.regionId ? { user: { regionId: f.regionId } } : {},
      ],
    },
  };
  const [items, total] = await Promise.all([
    prisma.attendanceDay.findMany({
      where,
      include: { employee: { select: employeeSummary }, shift: { select: { id: true, name: true } } },
      orderBy: [{ workDate: 'desc' }, { employee: { user: { name: 'asc' } } }],
      skip: (f.page - 1) * f.pageSize,
      take: f.pageSize,
    }),
    prisma.attendanceDay.count({ where }),
  ]);
  return { items, total, page: f.page, pageSize: f.pageSize, totalPages: Math.max(1, Math.ceil(total / f.pageSize)) };
}

export interface PunchFilter {
  from: Date;
  to: Date;
  employeeId?: string;
  outsideOnly?: boolean;
  page: number;
  pageSize: number;
}

export async function listPunches(actor: AuthUser, f: PunchFilter) {
  const where: Prisma.AttendancePunchWhereInput = {
    workDate: { gte: f.from, lte: f.to },
    ...(f.outsideOnly ? { withinGeofence: false, source: { not: 'SYSTEM' } } : {}),
    employee: {
      AND: [await scopedEmployeeWhere(actor), f.employeeId ? { OR: [{ id: f.employeeId }, { userId: f.employeeId }] } : {}],
    },
  };
  const [items, total] = await Promise.all([
    prisma.attendancePunch.findMany({
      where,
      include: { employee: { select: employeeSummary }, nearestGeofence: { select: { id: true, name: true, radiusM: true } } },
      orderBy: { punchedAt: 'desc' },
      skip: (f.page - 1) * f.pageSize,
      take: f.pageSize,
    }),
    prisma.attendancePunch.count({ where }),
  ]);
  return { items: items.map(serializePunch), total, page: f.page, pageSize: f.pageSize, totalPages: Math.max(1, Math.ceil(total / f.pageSize)) };
}

// Selfie of a punch: the employee themselves, or someone with team/HR
// attendance access whose scope includes them.
export async function selfieFor(actor: AuthUser, punchId: string) {
  const punch = await prisma.attendancePunch.findUnique({
    where: { id: punchId },
    select: { selfieStorageKey: true, employee: { select: { userId: true, user: { select: { regionId: true } } } } },
  });
  if (!punch) throw new NotFoundError('Punch not found');
  if (punch.employee.userId !== actor.id) {
    const permissions = await getEffectivePermissions(actor.id, actor.role);
    if (!permissions.has(PERMISSIONS.HR_ATTENDANCE_TEAM) && !permissions.has(PERMISSIONS.HR_ATTENDANCE_MANAGE)) {
      throw new ForbiddenError('You cannot view this selfie');
    }
    const scope = await resolveHrScope(actor);
    if (!scopeIncludes(scope, { userId: punch.employee.userId, regionId: punch.employee.user.regionId })) throw new NotFoundError('Punch not found');
  }
  if (!punch.selfieStorageKey) throw new NotFoundError('This selfie is no longer stored');
  return punch.selfieStorageKey;
}

// ── CSV export ──────────────────────────────────────────────────────────────

const timeFmt = () => new Intl.DateTimeFormat('en-GB', { timeZone: env.HR_TIMEZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const csvCell = (value: unknown) => {
  const s = value == null ? '' : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const hm = (minutes: number) => `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;

export async function exportCsv(actor: AuthUser, from: Date, to: Date, regionId?: string) {
  const days = await prisma.attendanceDay.findMany({
    where: {
      workDate: { gte: from, lte: to },
      employee: { AND: [await scopedEmployeeWhere(actor), regionId ? { user: { regionId } } : {}] },
    },
    include: { employee: { select: employeeSummary }, shift: { select: { name: true } } },
    orderBy: [{ employee: { user: { name: 'asc' } } }, { workDate: 'asc' }],
  });
  const fmt = timeFmt();
  const header = ['Employee code', 'Name', 'Branch', 'Department', 'Date', 'Status', 'First in', 'Last out', 'Worked (h:mm)', 'Late (min)', 'Shift'];
  const lines = [header.join(',')];
  for (const d of days) {
    lines.push(
      [
        d.employee.userId,
        d.employee.user.name,
        d.employee.user.region?.name,
        d.employee.department?.name,
        d.workDate.toISOString().slice(0, 10),
        d.status,
        d.firstInAt ? fmt.format(d.firstInAt) : '',
        d.lastOutAt ? fmt.format(d.lastOutAt) : '',
        hm(d.workedMinutes),
        d.lateMinutes,
        d.shift?.name,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return lines.join('\n') + '\n';
}
