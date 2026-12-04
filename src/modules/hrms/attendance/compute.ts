import { AttendanceStatus, PunchSource, PunchType, RegularizationStatus, Shift } from '@prisma/client';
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
}

// Pure: turns a day's punches (or an approved regularization) into totals and
// a status. Rules:
//  - worked = sum of closed IN→OUT pairs; a pair closed by the system
//    (forgotten punch-out) counts 0 minutes and marks the day MISSED_PUNCH;
//  - an approved regularization replaces the punches entirely (REGULARIZED);
//  - otherwise: below half-day minutes → ABSENT, below full-day → HALF_DAY,
//    first IN after start + grace → LATE, else PRESENT;
//  - a weekly off with punches counts as PRESENT (extra day), never late;
//  - while a pair is still open the status is provisional (PRESENT/LATE).
export function computeDay({ workDate, shift, punches, regularization }: ComputeInput): ComputedDay {
  const bounds = shift ? shiftBounds(shift, workDate) : null;
  const offDay = isWeeklyOff(shift, workDate);
  const base = {
    shiftId: shift?.id ?? null,
    shiftStartAt: bounds?.startAt ?? null,
    shiftEndAt: bounds?.endAt ?? null,
    regularizationId: regularization?.id ?? null,
  };
  const lateBy = (firstIn: Date) =>
    bounds && !offDay ? Math.max(0, Math.round((firstIn.getTime() - bounds.startAt.getTime()) / MINUTE_MS)) : 0;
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

  if (!firstInAt) return { ...common, status: offDay ? AttendanceStatus.WEEKLY_OFF : AttendanceStatus.ABSENT };
  if (autoClosed) return { ...common, status: AttendanceStatus.MISSED_PUNCH };
  if (offDay) return { ...common, lateMinutes: 0, status: AttendanceStatus.PRESENT };
  if (open) return { ...common, status: lateMinutes > 0 ? AttendanceStatus.LATE : AttendanceStatus.PRESENT };
  if (shift) {
    if (worked < shift.halfDayMinutes) return { ...common, status: AttendanceStatus.ABSENT };
    if (worked < shift.fullDayMinutes) return { ...common, status: AttendanceStatus.HALF_DAY };
  }
  return { ...common, status: lateMinutes > 0 ? AttendanceStatus.LATE : AttendanceStatus.PRESENT };
}

// Rebuilds and saves the AttendanceDay row for one employee/date.
export async function recomputeDay(db: Db, employeeId: string, workDate: Date) {
  const employee = await db.employee.findUniqueOrThrow({ where: { id: employeeId }, select: { id: true, user: { select: { regionId: true } } } });
  const [shift, punches, regularization] = await Promise.all([
    resolveShift(db, employee.id, employee.user.regionId, workDate),
    db.attendancePunch.findMany({ where: { employeeId, workDate }, select: { type: true, source: true, punchedAt: true } }),
    db.regularizationRequest.findFirst({
      where: { employeeId, workDate, status: RegularizationStatus.APPROVED },
      orderBy: { decidedAt: 'desc' },
      select: { id: true, requestedInAt: true, requestedOutAt: true },
    }),
  ]);
  const computed = computeDay({ workDate, shift, punches, regularization });
  return db.attendanceDay.upsert({
    where: { employeeId_workDate: { employeeId, workDate } },
    create: { employeeId, workDate, ...computed, computedAt: new Date() },
    update: { ...computed, computedAt: new Date() },
  });
}
