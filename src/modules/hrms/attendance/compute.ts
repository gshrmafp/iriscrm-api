import { AttendanceStatus, LeaveKind, LeaveRequestStatus, PunchSource, PunchType, RegularizationStatus, Shift } from '@prisma/client';
import { isoDate } from '../_shared/time';
import { Db, isWeeklyOff, resolveShift, shiftBounds } from './common';

const MINUTE_MS = 60_000;

export interface ComputePunch {
  type: PunchType;
  source: PunchSource;
  punchedAt: Date;
}

export interface ComputeInput {
  workDate: Date;
  shift: Shift | null;
  punches: ComputePunch[]; // any order
  regularization?: { requestedInAt: Date; requestedOutAt: Date; id: string } | null;
  /** Approved leave covering this date (weight 1 = full day, 0.5 = half day). */
  leave?: ComputeLeave | null;
  holiday?: { id: string } | null;
}

export interface ComputeLeave {
  id: string;
  weight: number;
  kind: 'LEAVE' | 'WFH' | 'ON_DUTY';
}

export interface ComputedDay {
  shiftId: string | null;
  shiftStartAt: Date | null;
  shiftEndAt: Date | null;
  firstInAt: Date | null;
  lastOutAt: Date | null;
  workedMinutes: number;
  lateMinutes: number;
  status: AttendanceStatus;
  hasOpenPunch: boolean;
  autoClosed: boolean;
  regularizationId: string | null;
  leaveRequestId: string | null;
  holidayId: string | null;
}

// Pure: turns a day's punches (or an approved regularization) into totals and
// a status. Rules:
//  - worked = sum of closed IN→OUT pairs; a pair closed by the system
//    (forgotten punch-out) counts 0 minutes and marks the day MISSED_PUNCH;
//  - an approved regularization replaces the punches entirely (REGULARIZED);
//  - otherwise: below half-day minutes → ABSENT, below full-day → HALF_DAY,
//    first IN after start + grace → LATE, else PRESENT;
//  - a weekly off with punches counts as PRESENT (extra day), never late;
//  - while a pair is still open the status is provisional (PRESENT/LATE);
//  - an approved full-day leave wins over punches (ON_LEAVE / WFH / ON_DUTY);
//  - a holiday without punches is HOLIDAY; punches on it count as PRESENT;
//  - on a half-day leave, half a day's work is enough for PRESENT and
//    lateness is ignored; no punches at all gives HALF_DAY.
const LEAVE_STATUS = { LEAVE: AttendanceStatus.ON_LEAVE, WFH: AttendanceStatus.WFH, ON_DUTY: AttendanceStatus.ON_DUTY } as const;

export function computeDay({ workDate, shift, punches, regularization, leave, holiday }: ComputeInput): ComputedDay {
  const bounds = shift ? shiftBounds(shift, workDate) : null;
  const offDay = isWeeklyOff(shift, workDate);
  const restDay = offDay || !!holiday;
  const activeLeave = leave && leave.weight > 0 ? leave : null;
  const base = {
    shiftId: shift?.id ?? null,
    shiftStartAt: bounds?.startAt ?? null,
    shiftEndAt: bounds?.endAt ?? null,
    regularizationId: regularization?.id ?? null,
    leaveRequestId: activeLeave?.id ?? null,
    holidayId: holiday?.id ?? null,
  };
  const lateBy = (firstIn: Date) =>
    bounds && !restDay ? Math.max(0, Math.round((firstIn.getTime() - bounds.startAt.getTime()) / MINUTE_MS)) : 0;
  const isLate = (minutes: number) => !!shift && minutes > shift.graceMinutes;

  if (regularization) {
    const worked = Math.max(0, Math.round((regularization.requestedOutAt.getTime() - regularization.requestedInAt.getTime()) / MINUTE_MS));
    const late = lateBy(regularization.requestedInAt);
    return {
      ...base,
      firstInAt: regularization.requestedInAt,
      lastOutAt: regularization.requestedOutAt,
      workedMinutes: worked,
      lateMinutes: isLate(late) ? late : 0,
      status: AttendanceStatus.REGULARIZED,
      hasOpenPunch: false,
      autoClosed: false,
    };
  }

  const sorted = [...punches].sort((a, b) => a.punchedAt.getTime() - b.punchedAt.getTime());
  let open: ComputePunch | null = null;
  let worked = 0;
  let firstInAt: Date | null = null;
  let lastOutAt: Date | null = null;
  let autoClosed = false;
  for (const punch of sorted) {
    if (punch.type === PunchType.IN) {
      if (!open) open = punch;
      if (!firstInAt) firstInAt = punch.punchedAt;
    } else if (open) {
      if (punch.source === PunchSource.SYSTEM) autoClosed = true;
      else {
        worked += Math.max(0, Math.round((punch.punchedAt.getTime() - open.punchedAt.getTime()) / MINUTE_MS));
        lastOutAt = punch.punchedAt;
      }
      open = null;
    }
  }

  const late = firstInAt ? lateBy(firstInAt) : 0;
  const lateMinutes = isLate(late) ? late : 0;
  const common = { ...base, firstInAt, lastOutAt, workedMinutes: worked, lateMinutes, hasOpenPunch: !!open, autoClosed };

  if (activeLeave && activeLeave.weight >= 1) return { ...common, lateMinutes: 0, status: LEAVE_STATUS[activeLeave.kind] };
  if (!firstInAt) {
    if (activeLeave) return { ...common, status: AttendanceStatus.HALF_DAY };
    return { ...common, status: holiday ? AttendanceStatus.HOLIDAY : offDay ? AttendanceStatus.WEEKLY_OFF : AttendanceStatus.ABSENT };
  }
  if (autoClosed) return { ...common, status: AttendanceStatus.MISSED_PUNCH };
  if (restDay) return { ...common, lateMinutes: 0, status: AttendanceStatus.PRESENT };
  if (activeLeave) {
    const enough = !shift || open || worked >= shift.halfDayMinutes;
    return { ...common, lateMinutes: 0, status: enough ? AttendanceStatus.PRESENT : AttendanceStatus.HALF_DAY };
  }
  if (open) return { ...common, status: lateMinutes > 0 ? AttendanceStatus.LATE : AttendanceStatus.PRESENT };
  if (shift) {
    if (worked < shift.halfDayMinutes) return { ...common, status: AttendanceStatus.ABSENT };
    if (worked < shift.fullDayMinutes) return { ...common, status: AttendanceStatus.HALF_DAY };
  }
  return { ...common, status: lateMinutes > 0 ? AttendanceStatus.LATE : AttendanceStatus.PRESENT };
}

// Approved leave and holiday for one employee/date, as computeDay inputs.
export async function leaveAndHolidayFor(db: Db, employeeId: string, regionId: string, workDate: Date) {
  const [holiday, leaves] = await Promise.all([
    db.holiday.findFirst({ where: { date: workDate, OR: [{ regionId: null }, { regionId }] }, select: { id: true } }),
    db.leaveRequest.findMany({
      where: { employeeId, status: LeaveRequestStatus.APPROVED, fromDate: { lte: workDate }, toDate: { gte: workDate } },
      select: { id: true, dayBreakdown: true, leaveType: { select: { kind: true, code: true } } },
      orderBy: { createdAt: 'asc' },
    }),
  ]);
  const key = isoDate(workDate);
  let leave: ComputeLeave | null = null;
  for (const l of leaves) {
    const day = (Array.isArray(l.dayBreakdown) ? (l.dayBreakdown as { date: string; weight: number }[]) : []).find((d) => d.date === key);
    if (!day || day.weight <= 0) continue;
    const kind: ComputeLeave['kind'] = l.leaveType.kind !== LeaveKind.ATTENDANCE ? 'LEAVE' : l.leaveType.code === 'OD' ? 'ON_DUTY' : 'WFH';
    // Two half days (e.g. CL + SL) make a full day; real leave wins over WFH/OD.
    leave = leave
      ? { id: kind === 'LEAVE' ? l.id : leave.id, weight: Math.min(1, leave.weight + day.weight), kind: leave.kind === 'LEAVE' || kind === 'LEAVE' ? 'LEAVE' : leave.kind }
      : { id: l.id, weight: day.weight, kind };
  }
  return { holiday, leave };
}

// Rebuilds and saves the AttendanceDay row for one employee/date.
export async function recomputeDay(db: Db, employeeId: string, workDate: Date) {
  const employee = await db.employee.findUniqueOrThrow({ where: { id: employeeId }, select: { id: true, user: { select: { regionId: true } } } });
  const [shift, punches, regularization, context] = await Promise.all([
    resolveShift(db, employee.id, employee.user.regionId, workDate),
    db.attendancePunch.findMany({ where: { employeeId, workDate }, select: { type: true, source: true, punchedAt: true } }),
    db.regularizationRequest.findFirst({
      where: { employeeId, workDate, status: RegularizationStatus.APPROVED },
      orderBy: { decidedAt: 'desc' },
      select: { id: true, requestedInAt: true, requestedOutAt: true },
    }),
    leaveAndHolidayFor(db, employee.id, employee.user.regionId, workDate),
  ]);
  const computed = computeDay({ workDate, shift, punches, regularization, ...context });
  return db.attendanceDay.upsert({
    where: { employeeId_workDate: { employeeId, workDate } },
    create: { employeeId, workDate, ...computed, computedAt: new Date() },
    update: { ...computed, computedAt: new Date() },
  });
}
