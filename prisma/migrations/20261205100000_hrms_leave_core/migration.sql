-- CreateEnum
CREATE TYPE "LeaveKind" AS ENUM ('PAID', 'UNPAID', 'COMP_OFF', 'PER_EVENT', 'ATTENDANCE');

-- CreateEnum
CREATE TYPE "LeaveSession" AS ENUM ('FULL', 'FIRST_HALF', 'SECOND_HALF');

-- CreateEnum
CREATE TYPE "LeaveRequestStatus" AS ENUM ('PENDING_MANAGER', 'PENDING_HR', 'APPROVED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "LeaveLedgerKind" AS ENUM ('ACCRUAL', 'CARRY_FORWARD', 'LAPSE', 'LEAVE_DEBIT', 'LEAVE_REVERSAL', 'ADJUSTMENT', 'COMP_OFF_CREDIT', 'COMP_OFF_EXPIRY');

-- AlterTable
ALTER TABLE "attendance_days" ADD COLUMN     "holidayId" TEXT,
ADD COLUMN     "leaveRequestId" TEXT;

-- CreateTable
CREATE TABLE "leave_types" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "color" TEXT NOT NULL DEFAULT '#6366F1',
    "kind" "LeaveKind" NOT NULL,
    "accrualPerMonth" DECIMAL(5,2),
    "perRequestDays" DECIMAL(6,2),
    "maxCarryForward" DECIMAL(6,2),
    "maxBalance" DECIMAL(6,2),
    "monthlyCap" DECIMAL(5,2),
    "allowHalfDay" BOOLEAN NOT NULL DEFAULT true,
    "allowNegative" BOOLEAN NOT NULL DEFAULT false,
    "noticeDays" INTEGER NOT NULL DEFAULT 0,
    "maxBackdatedDays" INTEGER NOT NULL DEFAULT 7,
    "maxConsecutiveDays" INTEGER,
    "attachmentAfterDays" DECIMAL(5,2),
    "gender" "Gender",
    "minServiceDays" INTEGER,
    "allowedInProbation" BOOLEAN NOT NULL DEFAULT true,
    "countNonWorkingDays" BOOLEAN NOT NULL DEFAULT false,
    "requiresHrApproval" BOOLEAN NOT NULL DEFAULT true,
    "compOffExpiryDays" INTEGER,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "leave_types_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "leave_ledger_entries" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "leaveTypeId" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "kind" "LeaveLedgerKind" NOT NULL,
    "days" DECIMAL(6,2) NOT NULL,
    "period" TEXT NOT NULL,
    "refId" TEXT,
    "note" TEXT,
    "expiresOn" DATE,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "leave_ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "leave_requests" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "leaveTypeId" TEXT NOT NULL,
    "fromDate" DATE NOT NULL,
    "toDate" DATE NOT NULL,
    "fromSession" "LeaveSession" NOT NULL DEFAULT 'FULL',
    "toSession" "LeaveSession" NOT NULL DEFAULT 'FULL',
    "days" DECIMAL(6,2) NOT NULL,
    "dayBreakdown" JSONB NOT NULL,
    "reason" TEXT NOT NULL,
    "attachmentKey" TEXT,
    "attachmentName" TEXT,
    "attachmentMime" TEXT,
    "status" "LeaveRequestStatus" NOT NULL DEFAULT 'PENDING_MANAGER',
    "managerApproverId" TEXT,
    "managerDecidedById" TEXT,
    "managerDecidedAt" TIMESTAMP(3),
    "managerRemark" TEXT,
    "hrDecidedById" TEXT,
    "hrDecidedAt" TIMESTAMP(3),
    "hrRemark" TEXT,
    "cancelledById" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "leave_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "comp_off_claims" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "workDate" DATE NOT NULL,
    "days" DECIMAL(3,1) NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "LeaveRequestStatus" NOT NULL DEFAULT 'PENDING_MANAGER',
    "managerApproverId" TEXT,
    "managerDecidedById" TEXT,
    "managerDecidedAt" TIMESTAMP(3),
    "managerRemark" TEXT,
    "hrDecidedById" TEXT,
    "hrDecidedAt" TIMESTAMP(3),
    "hrRemark" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "comp_off_claims_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "holidays" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "year" INTEGER NOT NULL,
    "regionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "holidays_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "leave_types_code_key" ON "leave_types"("code");

-- CreateIndex
CREATE INDEX "leave_ledger_entries_employeeId_year_idx" ON "leave_ledger_entries"("employeeId", "year");

-- CreateIndex
CREATE UNIQUE INDEX "leave_ledger_entries_employeeId_leaveTypeId_kind_period_key" ON "leave_ledger_entries"("employeeId", "leaveTypeId", "kind", "period");

-- CreateIndex
CREATE INDEX "leave_requests_employeeId_fromDate_idx" ON "leave_requests"("employeeId", "fromDate");

-- CreateIndex
CREATE INDEX "leave_requests_status_idx" ON "leave_requests"("status");

-- CreateIndex
CREATE INDEX "leave_requests_managerApproverId_status_idx" ON "leave_requests"("managerApproverId", "status");

-- CreateIndex
CREATE INDEX "comp_off_claims_employeeId_workDate_idx" ON "comp_off_claims"("employeeId", "workDate");

-- CreateIndex
CREATE INDEX "comp_off_claims_managerApproverId_status_idx" ON "comp_off_claims"("managerApproverId", "status");

-- CreateIndex
CREATE INDEX "holidays_year_idx" ON "holidays"("year");

-- CreateIndex
CREATE UNIQUE INDEX "holidays_date_regionId_key" ON "holidays"("date", "regionId");

-- AddForeignKey
ALTER TABLE "leave_ledger_entries" ADD CONSTRAINT "leave_ledger_entries_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "leave_ledger_entries" ADD CONSTRAINT "leave_ledger_entries_leaveTypeId_fkey" FOREIGN KEY ("leaveTypeId") REFERENCES "leave_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_leaveTypeId_fkey" FOREIGN KEY ("leaveTypeId") REFERENCES "leave_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "comp_off_claims" ADD CONSTRAINT "comp_off_claims_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "holidays" ADD CONSTRAINT "holidays_regionId_fkey" FOREIGN KEY ("regionId") REFERENCES "regions"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Postgres treats NULLs as distinct, so guard the "every region" holidays separately.
CREATE UNIQUE INDEX "holidays_date_all_regions_key" ON "holidays"("date") WHERE "regionId" IS NULL;

-- One live comp-off claim per employee per worked day.
CREATE UNIQUE INDEX "comp_off_claims_live_key" ON "comp_off_claims"("employeeId", "workDate")
  WHERE "status" IN ('PENDING_MANAGER', 'PENDING_HR', 'APPROVED');

-- Default leave policy (HR can edit everything in Leave settings).
INSERT INTO "leave_types" ("id", "code", "name", "description", "color", "kind", "accrualPerMonth", "perRequestDays", "maxCarryForward", "maxBalance", "monthlyCap", "allowHalfDay", "allowNegative", "noticeDays", "maxBackdatedDays", "maxConsecutiveDays", "attachmentAfterDays", "gender", "minServiceDays", "allowedInProbation", "countNonWorkingDays", "requiresHrApproval", "compOffExpiryDays", "sortOrder", "updatedAt") VALUES
  ('lt_cl',  'CL',  'Casual Leave',     'Short personal time off.',                         '#3B82F6', 'PAID',       1.00, NULL,   0,     NULL,  NULL, true,  false, 0, 3,  3,    NULL, NULL,     NULL, true,  false, true,  NULL, 1, CURRENT_TIMESTAMP),
  ('lt_sl',  'SL',  'Sick Leave',       'Illness or medical appointments.',                 '#EF4444', 'PAID',       1.00, NULL,   6,     NULL,  NULL, true,  false, 0, 7,  NULL, 2,    NULL,     NULL, true,  false, true,  NULL, 2, CURRENT_TIMESTAMP),
  ('lt_el',  'EL',  'Earned Leave',     'Planned vacation. Apply at least 7 days ahead.',   '#10B981', 'PAID',       1.25, NULL,   30,    45,    NULL, true,  false, 7, 0,  NULL, NULL, NULL,     NULL, false, false, true,  NULL, 3, CURRENT_TIMESTAMP),
  ('lt_lop', 'LOP', 'Loss of Pay',      'Unpaid leave when no balance is left.',            '#6B7280', 'UNPAID',     NULL, NULL,   NULL,  NULL,  NULL, true,  true,  0, 30, NULL, NULL, NULL,     NULL, true,  false, true,  NULL, 4, CURRENT_TIMESTAMP),
  ('lt_co',  'CO',  'Comp Off',         'Time off earned by working on an off day.',        '#F59E0B', 'COMP_OFF',   NULL, NULL,   NULL,  NULL,  NULL, true,  false, 0, 7,  NULL, NULL, NULL,     NULL, true,  false, false, 90,   5, CURRENT_TIMESTAMP),
  ('lt_ml',  'ML',  'Maternity Leave',  'Up to 26 weeks under the Maternity Benefit Act.',  '#EC4899', 'PER_EVENT',  NULL, 182,    NULL,  NULL,  NULL, false, false, 0, 0,  NULL, NULL, 'FEMALE', 80,   true,  true,  true,  NULL, 6, CURRENT_TIMESTAMP),
  ('lt_pl',  'PL',  'Paternity Leave',  'Time off for a new father.',                       '#8B5CF6', 'PER_EVENT',  NULL, 5,      NULL,  NULL,  NULL, false, false, 0, 7,  NULL, NULL, 'MALE',   NULL, true,  false, true,  NULL, 7, CURRENT_TIMESTAMP),
  ('lt_wfh', 'WFH', 'Work From Home',   'Working remotely — the day counts as present.',    '#0EA5E9', 'ATTENDANCE', NULL, NULL,   NULL,  NULL,  NULL, true,  true,  0, 7,  NULL, NULL, NULL,     NULL, true,  false, false, NULL, 8, CURRENT_TIMESTAMP),
  ('lt_od',  'OD',  'On Duty',          'Official work away from office (client visit).',   '#14B8A6', 'ATTENDANCE', NULL, NULL,   NULL,  NULL,  NULL, true,  true,  0, 7,  NULL, NULL, NULL,     NULL, true,  false, false, NULL, 9, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;

-- Fixed-date national holidays for every region; HR adds festival holidays per region.
INSERT INTO "holidays" ("id", "name", "date", "year", "regionId", "updatedAt") VALUES
  ('hol_2026_christmas',   'Christmas',        '2026-12-25', 2026, NULL, CURRENT_TIMESTAMP),
  ('hol_2027_republic',    'Republic Day',     '2027-01-26', 2027, NULL, CURRENT_TIMESTAMP),
  ('hol_2027_independence','Independence Day', '2027-08-15', 2027, NULL, CURRENT_TIMESTAMP),
  ('hol_2027_gandhi',      'Gandhi Jayanti',   '2027-10-02', 2027, NULL, CURRENT_TIMESTAMP),
  ('hol_2027_christmas',   'Christmas',        '2027-12-25', 2027, NULL, CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;
