import { NotificationType } from '@prisma/client';
import { eventBus, DOMAIN_EVENTS } from '../../../core/events/eventBus';
import { logger } from '../../../core/logger/logger';
import { notificationRepository } from '../../notifications/repository';

export interface LeaveRequestedPayload {
  requestId: string;
  notifyUserIds: string[]; // manager, or HR when it reaches the HR step
  employeeName: string;
  typeName: string;
  dateLabel: string;
  days: number;
  step: 'MANAGER' | 'HR';
}
export interface LeaveDecidedPayload {
  requestId: string;
  employeeUserId: string;
  outcome: 'APPROVED' | 'REJECTED' | 'MANAGER_APPROVED';
  typeName: string;
  dateLabel: string;
  remark?: string | null;
}
export interface LeaveCancelledPayload {
  requestId: string;
  notifyUserIds: string[];
  employeeName: string;
  typeName: string;
  dateLabel: string;
  byHr: boolean;
  employeeUserId: string;
}
export interface CompOffRequestedPayload {
  claimId: string;
  notifyUserIds: string[];
  employeeName: string;
  dateLabel: string;
  days: number;
}
export interface CompOffDecidedPayload {
  claimId: string;
  employeeUserId: string;
  outcome: 'APPROVED' | 'REJECTED' | 'MANAGER_APPROVED';
  dateLabel: string;
  remark?: string | null;
}

const safely =
  <T>(name: string, handler: (payload: T) => Promise<unknown>) =>
  (payload: T) => {
    handler(payload).catch((err) => logger.error({ err, event: name }, 'leave notification failed'));
  };

const dayWord = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

async function notifyMany(userIds: string[], data: { type: NotificationType; entityType: string; entityId: string; title: string; body?: string }) {
  for (const userId of new Set(userIds)) await notificationRepository.create({ userId, ...data });
}

export function registerLeaveNotifications() {
  eventBus.on(
    DOMAIN_EVENTS.LEAVE_REQUESTED,
    safely<LeaveRequestedPayload>('leave-requested', (p) =>
      notifyMany(p.notifyUserIds, {
        type: NotificationType.LEAVE_REQUESTED,
        entityType: 'LeaveRequest',
        entityId: p.requestId,
        title: p.step === 'HR' ? `${p.employeeName}'s ${p.typeName} needs HR approval` : `${p.employeeName} applied for ${p.typeName}`,
        body: `${p.dateLabel} · ${dayWord(p.days)}`,
      }),
    ),
  );
  eventBus.on(
    DOMAIN_EVENTS.LEAVE_DECIDED,
    safely<LeaveDecidedPayload>('leave-decided', (p) =>
      notificationRepository.create({
        userId: p.employeeUserId,
        type: NotificationType.LEAVE_DECIDED,
        entityType: 'LeaveRequest',
        entityId: p.requestId,
        title:
          p.outcome === 'APPROVED'
            ? `Your ${p.typeName} was approved`
            : p.outcome === 'REJECTED'
              ? `Your ${p.typeName} was rejected`
              : `Your manager approved your ${p.typeName} — waiting for HR`,
        body: [p.dateLabel, p.remark].filter(Boolean).join(' · '),
      }),
    ),
  );
  eventBus.on(
    DOMAIN_EVENTS.LEAVE_CANCELLED,
    safely<LeaveCancelledPayload>('leave-cancelled', async (p) => {
      await notifyMany(p.notifyUserIds, {
        type: NotificationType.LEAVE_CANCELLED,
        entityType: 'LeaveRequest',
        entityId: p.requestId,
        title: `${p.employeeName} cancelled ${p.typeName}`,
        body: p.dateLabel,
      });
      if (p.byHr) {
        await notificationRepository.create({
          userId: p.employeeUserId,
          type: NotificationType.LEAVE_CANCELLED,
          entityType: 'LeaveRequest',
          entityId: p.requestId,
          title: `HR revoked your ${p.typeName}`,
          body: p.dateLabel,
        });
      }
    }),
  );
  eventBus.on(
    DOMAIN_EVENTS.COMP_OFF_REQUESTED,
    safely<CompOffRequestedPayload>('comp-off-requested', (p) =>
      notifyMany(p.notifyUserIds, {
        type: NotificationType.COMP_OFF_REQUESTED,
        entityType: 'CompOffClaim',
        entityId: p.claimId,
        title: `${p.employeeName} claimed comp-off`,
        body: `Worked on ${p.dateLabel} · ${dayWord(p.days)}`,
      }),
    ),
  );
  eventBus.on(
    DOMAIN_EVENTS.COMP_OFF_DECIDED,
    safely<CompOffDecidedPayload>('comp-off-decided', (p) =>
      notificationRepository.create({
        userId: p.employeeUserId,
        type: NotificationType.COMP_OFF_DECIDED,
        entityType: 'CompOffClaim',
        entityId: p.claimId,
        title:
          p.outcome === 'APPROVED'
            ? 'Your comp-off was approved'
            : p.outcome === 'REJECTED'
              ? 'Your comp-off claim was rejected'
              : 'Your manager approved your comp-off — waiting for HR',
        body: [p.dateLabel, p.remark].filter(Boolean).join(' · '),
      }),
    ),
  );
}
