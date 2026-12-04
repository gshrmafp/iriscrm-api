-- HRMS attendance notification types. Kept in its own migration: a new enum
-- value can't be used in the same transaction that adds it.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'ATTENDANCE_PUNCH_OUT_REMINDER';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'ATTENDANCE_MISSED_PUNCH';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'REGULARIZATION_REQUESTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'REGULARIZATION_DECIDED';
