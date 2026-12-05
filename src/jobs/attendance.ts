import { EmployeeLifecycleStatus, PunchType, UserStatus } from '@prisma/client';
import { prisma } from '../core/db/prisma';
import { storage } from '../core/storage';
import { env } from '../config/env';
import { eventBus, DOMAIN_EVENTS } from '../core/events/eventBus';
import { addDays, isoDate, localDateTimeToUtc, todayInHrTimezone } from '../modules/hrms/_shared/time';
import { computeDay, leaveAndHolidayFor } from '../modules/hrms/attendance/compute';
import { formatMinute, resolveShift } from '../modules/hrms/attendance/common';
import { systemCloseOpenPunch } from '../modules/hrms/attendance/punch';
import type { MissedPunchPayload, PunchOutReminderPayload } from '../modules/hrms/attendance/notifications';

const MINUTE_MS = 60_000;

// Every job is safe to run twice and to run alongside live punches: punches
// for one employee are serialised with the same advisory lock the punch API
// uses, the auto punch-out has a fixed idempotency key, and reminders are
// claimed with a conditional update so each is sent once.

// Closes punch-ins nobody closed: after shift end + auto-checkout window (or
// 4 h after the day's end when no shift applies) a SYSTEM punch-out is added
// and the day becomes MISSED_PUNCH.
// `employeeIds` limits a run to some people (used by tests).
export interface JobScope {
  employeeIds?: string[];
}
const scoped = (scope?: JobScope) => (scope?.employeeIds ? { employeeId: { in: scope.employeeIds } } : {});

export async function closeOutOpenDays(now: Date = new Date(), scope?: JobScope) {
  const openDays = await prisma.attendanceDay.findMany({
    where: { hasOpenPunch: true, ...scoped(scope) },
    select: { id: true, employeeId: true, workDate: true, shiftEndAt: true, shift: { select: { autoCheckoutAfterMinutes: true } }, employee: { select: { userId: true } } },
  });
  let closed = 0;
  for (const day of openDays) {
    const deadline = day.shiftEndAt
      ? new Date(day.shiftEndAt.getTime() + (day.shift?.autoCheckoutAfterMinutes ?? 240) * MINUTE_MS)
      : new Date(localDateTimeToUtc(day.workDate, 1440).getTime() + 240 * MINUTE_MS);
    if (now <= deadline) continue;
    const didClose = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${day.employeeId}))`;
      const latest = await tx.attendancePunch.findFirst({ where: { employeeId: day.employeeId }, orderBy: { punchedAt: 'desc' } });
      if (!latest || latest.type !== PunchType.IN || latest.workDate.getTime() !== day.workDate.getTime()) {
        // Already closed by the employee; just make sure the day reflects it.
        await tx.attendanceDay.update({ where: { id: day.id }, data: { hasOpenPunch: false } });
        return false;
      }
      await systemCloseOpenPunch(tx, latest, deadline);
      return true;
    });
    if (didClose) {
      closed += 1;
      eventBus.publish<MissedPunchPayload>(DOMAIN_EVENTS.ATTENDANCE_MISSED_PUNCH, { userId: day.employee.userId, dayId: day.id, workDate: isoDate(day.workDate) });
    }
  }
  return { closed };
}

// Fills in days nobody punched: ABSENT, or WEEKLY_OFF on the shift's off days.
// Looks back a few days so a missed run catches up. Never marks dates before
// attendance started being used (the first punch anywhere) or before joining.
export async function finalizeDays(now: Date = new Date(), lookbackDays = 3, scope?: JobScope) {
  const first = await prisma.attendancePunch.aggregate({ _min: { workDate: true } });
  const startedOn = first._min.workDate;
  if (!startedOn) return { created: 0 };
  const today = todayInHrTimezone(now);
  const employees = await prisma.employee.findMany({
    where: {
      attendanceTracked: true,
      lifecycleStatus: { not: EmployeeLifecycleStatus.EXITED },
      user: { status: UserStatus.ACTIVE },
      ...(scope?.employeeIds ? { id: { in: scope.employeeIds } } : {}),
    },
    select: { id: true, joiningDate: true, user: { select: { regionId: true } } },
  });
  let created = 0;
  for (let back = 1; back <= lookbackDays; back++) {
    const workDate = addDays(today, -back);
    if (workDate < startedOn) continue;
    const existing = new Set(
      (await prisma.attendanceDay.findMany({ where: { workDate }, select: { employeeId: true } })).map((d) => d.employeeId),
    );
    for (const e of employees) {
      if (existing.has(e.id) || (e.joiningDate && e.joiningDate > workDate)) continue;
      const shift = await resolveShift(prisma, e.id, e.user.regionId, workDate);
      const computed = computeDay({ workDate, shift, punches: [], ...(await leaveAndHolidayFor(prisma, e.id, e.user.regionId, workDate)) });
      const result = await prisma.attendanceDay.createMany({ data: [{ employeeId: e.id, workDate, ...computed }], skipDuplicates: true });
      created += result.count;
    }
  }
  return { created };
}

// Reminds people still punched in when their shift ends (or `reminderBefore`
// minutes earlier), once per day, within a 30-minute window.
export async function sendPunchOutReminders(now: Date = new Date(), scope?: JobScope) {
  const days = await prisma.attendanceDay.findMany({
    where: { hasOpenPunch: true, reminderSentAt: null, shiftEndAt: { not: null }, ...scoped(scope) },
    select: { id: true, shiftEndAt: true, shift: { select: { endMinute: true, reminderBeforeEndMinutes: true } }, employee: { select: { userId: true } } },
  });
  let sent = 0;
  for (const day of days) {
    const end = day.shiftEndAt!.getTime();
    const remindAt = end - (day.shift?.reminderBeforeEndMinutes ?? 0) * MINUTE_MS;
    if (now.getTime() < remindAt || now.getTime() > end + 30 * MINUTE_MS) continue;
    const claimed = await prisma.attendanceDay.updateMany({ where: { id: day.id, reminderSentAt: null }, data: { reminderSentAt: now } });
    if (claimed.count !== 1) continue;
    sent += 1;
    eventBus.publish<PunchOutReminderPayload>(DOMAIN_EVENTS.ATTENDANCE_PUNCH_OUT_REMINDER, {
      userId: day.employee.userId,
      dayId: day.id,
      shiftEndLabel: formatMinute(day.shift?.endMinute ?? 0),
    });
  }
  return { sent };
}

// Deletes selfie files older than the retention period; the punch rows stay.
export async function purgeOldSelfies(now: Date = new Date(), batchSize = 500, scope?: JobScope) {
  const cutoff = new Date(now.getTime() - env.ATTENDANCE_SELFIE_RETENTION_DAYS * 24 * 60 * MINUTE_MS);
  let purged = 0;
  for (;;) {
    const batch = await prisma.attendancePunch.findMany({
      where: { selfieStorageKey: { not: null }, createdAt: { lt: cutoff }, ...scoped(scope) },
      select: { id: true, selfieStorageKey: true },
      take: batchSize,
    });
    if (batch.length === 0) break;
    for (const punch of batch) {
      await storage.delete(punch.selfieStorageKey!).catch(() => undefined);
      await prisma.attendancePunch.update({ where: { id: punch.id }, data: { selfieStorageKey: null, selfiePurgedAt: now } });
      purged += 1;
    }
    if (batch.length < batchSize) break;
  }
  return { purged };
}
