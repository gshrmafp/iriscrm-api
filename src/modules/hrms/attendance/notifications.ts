import { NotificationType } from '@prisma/client';
import { eventBus, DOMAIN_EVENTS } from '../../../core/events/eventBus';
import { logger } from '../../../core/logger/logger';
import { notificationRepository } from '../../notifications/repository';

export interface PunchOutReminderPayload {
  userId: string;
  dayId: string;
  shiftEndLabel: string;
}
export interface MissedPunchPayload {
  userId: string;
  dayId: string;
  workDate: string;
}
export interface RegularizationRequestedPayload {
  requestId: string;
  approverUserId: string | null;
  employeeName: string;
  workDate: string;
}
export interface RegularizationDecidedPayload {
  requestId: string;
  employeeUserId: string;
  approved: boolean;
  workDate: string;
  remark?: string | null;
}

// A failed notification must never break the job or request that raised it.
const safely =
  <T>(name: string, handler: (payload: T) => Promise<unknown>) =>
  (payload: T) => {
    handler(payload).catch((err) => logger.error({ err, event: name }, 'attendance notification failed'));
  };

export function registerAttendanceNotifications() {
  eventBus.on(
    DOMAIN_EVENTS.ATTENDANCE_PUNCH_OUT_REMINDER,
    safely<PunchOutReminderPayload>('reminder', (p) =>
      notificationRepository.create({
        userId: p.userId,
        type: NotificationType.ATTENDANCE_PUNCH_OUT_REMINDER,
        entityType: 'AttendanceDay',
        entityId: p.dayId,
        title: "Don't forget to punch out",
        body: `Your shift ends at ${p.shiftEndLabel}. Punch out when you leave so your hours are counted.`,
      }),
    ),
  );

  eventBus.on(
    DOMAIN_EVENTS.ATTENDANCE_MISSED_PUNCH,
    safely<MissedPunchPayload>('missed', (p) =>
      notificationRepository.create({
        userId: p.userId,
        type: NotificationType.ATTENDANCE_MISSED_PUNCH,
        entityType: 'AttendanceDay',
        entityId: p.dayId,
        title: 'Missed punch-out',
        body: `You didn't punch out on ${p.workDate}, so the day is marked Missed punch. Raise a regularization request to correct it.`,
      }),
    ),
  );

  eventBus.on(
    DOMAIN_EVENTS.REGULARIZATION_REQUESTED,
    safely<RegularizationRequestedPayload>('requested', async (p) => {
      if (!p.approverUserId) return; // HR pool sees it in the inbox
      await notificationRepository.create({
        userId: p.approverUserId,
        type: NotificationType.REGULARIZATION_REQUESTED,
        entityType: 'RegularizationRequest',
        entityId: p.requestId,
        title: 'Attendance correction to review',
        body: `${p.employeeName} asked to correct attendance for ${p.workDate}.`,
      });
    }),
  );

  eventBus.on(
    DOMAIN_EVENTS.REGULARIZATION_DECIDED,
    safely<RegularizationDecidedPayload>('decided', (p) =>
      notificationRepository.create({
        userId: p.employeeUserId,
        type: NotificationType.REGULARIZATION_DECIDED,
        entityType: 'RegularizationRequest',
        entityId: p.requestId,
        title: p.approved ? 'Attendance correction approved' : 'Attendance correction rejected',
        body: `Your request for ${p.workDate} was ${p.approved ? 'approved' : 'rejected'}${p.remark ? `: ${p.remark}` : '.'}`,
      }),
    ),
  );
}
