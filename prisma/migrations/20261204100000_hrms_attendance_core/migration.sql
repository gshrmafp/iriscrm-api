-- HRMS: attendance (geofences, shifts, punches, computed days, regularization).
-- NOTE: `prisma migrate diff` also proposes dropping legacy `leads` columns
-- (source, notes, address, customerId, productInterest…). Those are kept on
-- purpose to preserve production data and are excluded here.

-- CreateEnum
CREATE TYPE "PunchType" AS ENUM ('IN', 'OUT');

-- CreateEnum
CREATE TYPE "PunchSource" AS ENUM ('MOBILE', 'WEB', 'SYSTEM');

-- CreateEnum
CREATE TYPE "AttendanceStatus" AS ENUM ('PRESENT', 'LATE', 'HALF_DAY', 'ABSENT', 'WEEKLY_OFF', 'MISSED_PUNCH', 'REGULARIZED', 'ON_LEAVE', 'HOLIDAY');

-- CreateEnum
CREATE TYPE "RegularizationStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- AlterTable
ALTER TABLE "employees" ADD COLUMN     "attendancePunchAnywhere" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "attendanceTracked" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "regions" ADD COLUMN     "defaultShiftId" TEXT;

-- CreateTable
CREATE TABLE "geofences" (
    "id" TEXT NOT NULL,
    "regionId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "address" TEXT,
    "latitude" DECIMAL(10,7) NOT NULL,
    "longitude" DECIMAL(10,7) NOT NULL,
    "radiusM" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "geofences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employee_geofences" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "geofenceId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employee_geofences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shifts" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "startMinute" INTEGER NOT NULL,
    "endMinute" INTEGER NOT NULL,
    "graceMinutes" INTEGER NOT NULL DEFAULT 15,
    "halfDayMinutes" INTEGER NOT NULL DEFAULT 240,
    "fullDayMinutes" INTEGER NOT NULL DEFAULT 480,
    "weeklyOffs" INTEGER[] DEFAULT ARRAY[0]::INTEGER[],
    "autoCheckoutAfterMinutes" INTEGER NOT NULL DEFAULT 240,
    "reminderBeforeEndMinutes" INTEGER NOT NULL DEFAULT 0,
    "isOrgDefault" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shifts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shift_assignments" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "effectiveFrom" DATE NOT NULL,
    "effectiveTo" DATE,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shift_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attendance_punches" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "type" "PunchType" NOT NULL,
    "source" "PunchSource" NOT NULL,
    "punchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "clientTime" TIMESTAMP(3),
    "workDate" DATE NOT NULL,
    "latitude" DECIMAL(10,7),
    "longitude" DECIMAL(10,7),
    "accuracyM" DOUBLE PRECISION,
    "nearestGeofenceId" TEXT,
    "distanceM" INTEGER,
    "withinGeofence" BOOLEAN NOT NULL DEFAULT false,
    "bypassAnywhere" BOOLEAN NOT NULL DEFAULT false,
    "isMocked" BOOLEAN NOT NULL DEFAULT false,
    "selfieStorageKey" TEXT,
    "selfieSizeBytes" INTEGER,
    "selfiePurgedAt" TIMESTAMP(3),
    "deviceId" TEXT,
    "deviceModel" TEXT,
    "platform" TEXT,
    "appVersion" TEXT,
    "ip" TEXT,
    "userAgent" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_punches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attendance_days" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "workDate" DATE NOT NULL,
    "shiftId" TEXT,
    "shiftStartAt" TIMESTAMP(3),
    "shiftEndAt" TIMESTAMP(3),
    "firstInAt" TIMESTAMP(3),
    "lastOutAt" TIMESTAMP(3),
    "workedMinutes" INTEGER NOT NULL DEFAULT 0,
    "lateMinutes" INTEGER NOT NULL DEFAULT 0,
    "status" "AttendanceStatus" NOT NULL,
    "hasOpenPunch" BOOLEAN NOT NULL DEFAULT false,
    "autoClosed" BOOLEAN NOT NULL DEFAULT false,
    "reminderSentAt" TIMESTAMP(3),
    "regularizationId" TEXT,
    "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_days_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "regularization_requests" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "workDate" DATE NOT NULL,
    "requestedInAt" TIMESTAMP(3) NOT NULL,
    "requestedOutAt" TIMESTAMP(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "RegularizationStatus" NOT NULL DEFAULT 'PENDING',
    "approverUserId" TEXT,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionRemark" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "regularization_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "geofences_regionId_active_idx" ON "geofences"("regionId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "employee_geofences_employeeId_geofenceId_key" ON "employee_geofences"("employeeId", "geofenceId");

-- CreateIndex
CREATE UNIQUE INDEX "shifts_name_key" ON "shifts"("name");

-- CreateIndex
CREATE INDEX "shift_assignments_employeeId_effectiveFrom_idx" ON "shift_assignments"("employeeId", "effectiveFrom");

-- CreateIndex
CREATE INDEX "attendance_punches_employeeId_workDate_idx" ON "attendance_punches"("employeeId", "workDate");

-- CreateIndex
CREATE INDEX "attendance_punches_workDate_idx" ON "attendance_punches"("workDate");

-- CreateIndex
CREATE INDEX "attendance_punches_createdAt_idx" ON "attendance_punches"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "attendance_punches_employeeId_idempotencyKey_key" ON "attendance_punches"("employeeId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "attendance_days_workDate_status_idx" ON "attendance_days"("workDate", "status");

-- CreateIndex
CREATE INDEX "attendance_days_hasOpenPunch_idx" ON "attendance_days"("hasOpenPunch");

-- CreateIndex
CREATE UNIQUE INDEX "attendance_days_employeeId_workDate_key" ON "attendance_days"("employeeId", "workDate");

-- CreateIndex
CREATE INDEX "regularization_requests_approverUserId_status_idx" ON "regularization_requests"("approverUserId", "status");

-- CreateIndex
CREATE INDEX "regularization_requests_employeeId_workDate_idx" ON "regularization_requests"("employeeId", "workDate");

-- AddForeignKey
ALTER TABLE "regions" ADD CONSTRAINT "regions_defaultShiftId_fkey" FOREIGN KEY ("defaultShiftId") REFERENCES "shifts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "geofences" ADD CONSTRAINT "geofences_regionId_fkey" FOREIGN KEY ("regionId") REFERENCES "regions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_geofences" ADD CONSTRAINT "employee_geofences_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_geofences" ADD CONSTRAINT "employee_geofences_geofenceId_fkey" FOREIGN KEY ("geofenceId") REFERENCES "geofences"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shift_assignments" ADD CONSTRAINT "shift_assignments_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shift_assignments" ADD CONSTRAINT "shift_assignments_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "shifts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_punches" ADD CONSTRAINT "attendance_punches_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_punches" ADD CONSTRAINT "attendance_punches_nearestGeofenceId_fkey" FOREIGN KEY ("nearestGeofenceId") REFERENCES "geofences"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "shifts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "regularization_requests" ADD CONSTRAINT "regularization_requests_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- At most one PENDING regularization per employee per work date.
CREATE UNIQUE INDEX "regularization_requests_one_pending_per_day"
  ON "regularization_requests"("employeeId", "workDate")
  WHERE "status" = 'PENDING';

-- Starter org-wide shift: 09:30–18:30, 15 min grace, half day < 4 h, full day 8 h, Sunday off.
INSERT INTO "shifts" ("id", "name", "startMinute", "endMinute", "graceMinutes", "halfDayMinutes", "fullDayMinutes",
                      "weeklyOffs", "autoCheckoutAfterMinutes", "reminderBeforeEndMinutes", "isOrgDefault", "active",
                      "createdAt", "updatedAt")
VALUES ('shift_general', 'General', 570, 1110, 15, 240, 480, ARRAY[0], 240, 0, true, true, NOW(), NOW())
ON CONFLICT ("name") DO NOTHING;
