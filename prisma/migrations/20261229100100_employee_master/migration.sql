-- CreateEnum
CREATE TYPE "MaritalStatus" AS ENUM ('SINGLE', 'MARRIED', 'DIVORCED', 'WIDOWED', 'UNDISCLOSED');

-- CreateEnum
CREATE TYPE "ReviewNoteCategory" AS ENUM ('PERFORMANCE', 'BEHAVIOUR', 'TRAINING', 'ATTENDANCE', 'GENERAL');

-- CreateEnum
CREATE TYPE "ReviewAuthorKind" AS ENUM ('HR', 'MANAGER');

-- CreateEnum
CREATE TYPE "CatalogItemType" AS ENUM ('ITEM', 'TOOL', 'SERVICE');

-- CreateEnum
CREATE TYPE "VehicleType" AS ENUM ('TWO_WHEELER', 'FOUR_WHEELER');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "firstName" TEXT,
ADD COLUMN     "lastName" TEXT;

-- AlterTable
ALTER TABLE "catalog_items" ADD COLUMN     "brandId" TEXT,
ADD COLUMN     "itemType" "CatalogItemType" NOT NULL DEFAULT 'ITEM',
ADD COLUMN     "mrp" DECIMAL(14,2),
ADD COLUMN     "unitId" TEXT;

-- AlterTable
ALTER TABLE "employees" ADD COLUMN     "accountsManagerId" TEXT,
ADD COLUMN     "alternateManagerId" TEXT,
ADD COLUMN     "coordinatorId" TEXT,
ADD COLUMN     "currentCity" TEXT,
ADD COLUMN     "currentPincode" TEXT,
ADD COLUMN     "currentState" TEXT,
ADD COLUMN     "maritalStatus" "MaritalStatus",
ADD COLUMN     "permanentCity" TEXT,
ADD COLUMN     "permanentPincode" TEXT,
ADD COLUMN     "permanentState" TEXT,
ADD COLUMN     "photoMimeType" TEXT,
ADD COLUMN     "technicalExpertise" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "weeklyOffsOverride" INTEGER[] DEFAULT ARRAY[]::INTEGER[];

-- AlterTable
ALTER TABLE "employee_statutory" ADD COLUMN     "accountHolderName" TEXT,
ADD COLUMN     "bankId" TEXT;

-- CreateTable
CREATE TABLE "employee_qualifications" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "degree" TEXT NOT NULL,
    "institute" TEXT,
    "yearOfPassing" INTEGER,
    "grade" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employee_qualifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employee_experiences" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "company" TEXT NOT NULL,
    "designation" TEXT,
    "fromDate" DATE,
    "toDate" DATE,
    "summary" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employee_experiences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employee_references" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "relation" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employee_references_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employee_salary_revisions" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "effectiveFrom" DATE NOT NULL,
    "ctcAnnualEnc" TEXT NOT NULL,
    "componentsEnc" TEXT,
    "note" TEXT,
    "actorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employee_salary_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employee_review_notes" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "period" DATE NOT NULL,
    "category" "ReviewNoteCategory" NOT NULL,
    "rating" INTEGER,
    "note" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "authorKind" "ReviewAuthorKind" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employee_review_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "banks" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "banks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "units" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "units_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "brands" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "brands_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employee_groups" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employee_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employee_group_members" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employee_group_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "travel_rates" (
    "id" TEXT NOT NULL,
    "vehicleType" "VehicleType" NOT NULL,
    "ratePerKm" DECIMAL(8,2) NOT NULL,
    "effectiveFrom" DATE NOT NULL,
    "note" TEXT,
    "actorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "travel_rates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "project_members" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "project_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "amc_members" (
    "id" TEXT NOT NULL,
    "amcContractId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "amc_members_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "employee_qualifications_employeeId_idx" ON "employee_qualifications"("employeeId");

-- CreateIndex
CREATE INDEX "employee_experiences_employeeId_idx" ON "employee_experiences"("employeeId");

-- CreateIndex
CREATE INDEX "employee_references_employeeId_idx" ON "employee_references"("employeeId");

-- CreateIndex
CREATE INDEX "employee_salary_revisions_employeeId_effectiveFrom_idx" ON "employee_salary_revisions"("employeeId", "effectiveFrom");

-- CreateIndex
CREATE INDEX "employee_review_notes_employeeId_period_idx" ON "employee_review_notes"("employeeId", "period");

-- CreateIndex
CREATE INDEX "employee_review_notes_period_idx" ON "employee_review_notes"("period");

-- CreateIndex
CREATE UNIQUE INDEX "banks_name_key" ON "banks"("name");

-- CreateIndex
CREATE UNIQUE INDEX "units_name_key" ON "units"("name");

-- CreateIndex
CREATE UNIQUE INDEX "brands_name_key" ON "brands"("name");

-- CreateIndex
CREATE UNIQUE INDEX "employee_groups_name_key" ON "employee_groups"("name");

-- CreateIndex
CREATE INDEX "employee_group_members_employeeId_idx" ON "employee_group_members"("employeeId");

-- CreateIndex
CREATE UNIQUE INDEX "employee_group_members_groupId_employeeId_key" ON "employee_group_members"("groupId", "employeeId");

-- CreateIndex
CREATE INDEX "travel_rates_vehicleType_effectiveFrom_idx" ON "travel_rates"("vehicleType", "effectiveFrom");

-- CreateIndex
CREATE INDEX "project_members_employeeId_idx" ON "project_members"("employeeId");

-- CreateIndex
CREATE UNIQUE INDEX "project_members_projectId_employeeId_key" ON "project_members"("projectId", "employeeId");

-- CreateIndex
CREATE INDEX "amc_members_employeeId_idx" ON "amc_members"("employeeId");

-- CreateIndex
CREATE UNIQUE INDEX "amc_members_amcContractId_employeeId_key" ON "amc_members"("amcContractId", "employeeId");

-- CreateIndex
CREATE INDEX "employees_alternateManagerId_idx" ON "employees"("alternateManagerId");

-- CreateIndex
CREATE INDEX "employees_coordinatorId_idx" ON "employees"("coordinatorId");

-- CreateIndex
CREATE INDEX "employees_accountsManagerId_idx" ON "employees"("accountsManagerId");

-- AddForeignKey
ALTER TABLE "catalog_items" ADD CONSTRAINT "catalog_items_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "catalog_items" ADD CONSTRAINT "catalog_items_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "units"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employees" ADD CONSTRAINT "employees_alternateManagerId_fkey" FOREIGN KEY ("alternateManagerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employees" ADD CONSTRAINT "employees_coordinatorId_fkey" FOREIGN KEY ("coordinatorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employees" ADD CONSTRAINT "employees_accountsManagerId_fkey" FOREIGN KEY ("accountsManagerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_statutory" ADD CONSTRAINT "employee_statutory_bankId_fkey" FOREIGN KEY ("bankId") REFERENCES "banks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_qualifications" ADD CONSTRAINT "employee_qualifications_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_experiences" ADD CONSTRAINT "employee_experiences_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_references" ADD CONSTRAINT "employee_references_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_salary_revisions" ADD CONSTRAINT "employee_salary_revisions_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_review_notes" ADD CONSTRAINT "employee_review_notes_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_group_members" ADD CONSTRAINT "employee_group_members_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "employee_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_group_members" ADD CONSTRAINT "employee_group_members_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "amc_members" ADD CONSTRAINT "amc_members_amcContractId_fkey" FOREIGN KEY ("amcContractId") REFERENCES "amc_contracts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "amc_members" ADD CONSTRAINT "amc_members_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── Backfills ───────────────────────────────────────────────────────────────

-- First / last name from the existing display name (split at the last space).
UPDATE "users"
SET "firstName" = CASE WHEN btrim("name") ~ '\s' THEN regexp_replace(btrim("name"), '\s+\S+$', '') ELSE btrim("name") END,
    "lastName"  = CASE WHEN btrim("name") ~ '\s' THEN substring(btrim("name") from '\S+$') ELSE NULL END
WHERE "firstName" IS NULL;

-- ── Append-only history tables ──────────────────────────────────────────────
-- Salary revisions, HR/manager inputs and travel rates can never be edited or
-- deleted, even with direct SQL. The only way round is a deliberate purge inside
-- one transaction: SET LOCAL iris.allow_history_purge = 'on' (test clean-up).
CREATE OR REPLACE FUNCTION iris_append_only() RETURNS trigger AS $$
BEGIN
  IF current_setting('iris.allow_history_purge', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% is append-only: rows cannot be changed or deleted', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER employee_salary_revisions_append_only BEFORE UPDATE OR DELETE ON "employee_salary_revisions"
  FOR EACH ROW EXECUTE FUNCTION iris_append_only();
CREATE TRIGGER employee_review_notes_append_only BEFORE UPDATE OR DELETE ON "employee_review_notes"
  FOR EACH ROW EXECUTE FUNCTION iris_append_only();
CREATE TRIGGER travel_rates_append_only BEFORE UPDATE OR DELETE ON "travel_rates"
  FOR EACH ROW EXECUTE FUNCTION iris_append_only();

-- ── Master data ─────────────────────────────────────────────────────────────

INSERT INTO "banks" ("id", "name", "updatedAt")
SELECT md5('bank:' || b.name), b.name, NOW()
FROM (VALUES
  ('State Bank of India'), ('HDFC Bank'), ('ICICI Bank'), ('Axis Bank'), ('Kotak Mahindra Bank'),
  ('Punjab National Bank'), ('Bank of Baroda'), ('Canara Bank'), ('Union Bank of India'), ('Bank of India'),
  ('Indian Bank'), ('Central Bank of India'), ('Indian Overseas Bank'), ('UCO Bank'), ('Bank of Maharashtra'),
  ('Punjab & Sind Bank'), ('IndusInd Bank'), ('Yes Bank'), ('IDFC FIRST Bank'), ('Federal Bank'),
  ('IDBI Bank'), ('RBL Bank'), ('Bandhan Bank'), ('AU Small Finance Bank'), ('South Indian Bank'),
  ('Karur Vysya Bank'), ('City Union Bank'), ('Karnataka Bank'), ('DCB Bank'), ('Jammu & Kashmir Bank'),
  ('Airtel Payments Bank'), ('India Post Payments Bank')
) AS b(name)
ON CONFLICT ("name") DO NOTHING;

-- Link existing bank details to the master where the name matches exactly
-- (ignoring case); anything else keeps its typed name.
UPDATE "employee_statutory" s
SET "bankId" = b."id"
FROM "banks" b
WHERE s."bankId" IS NULL AND s."bankName" IS NOT NULL AND lower(btrim(s."bankName")) = lower(b."name");

-- Units from the units already typed on catalog items.
INSERT INTO "units" ("id", "name", "updatedAt")
SELECT md5('unit:' || u.name), u.name, NOW()
FROM (SELECT DISTINCT ON (lower(btrim("unit"))) btrim("unit") AS name FROM "catalog_items" WHERE btrim(coalesce("unit", '')) <> '' ORDER BY lower(btrim("unit")), btrim("unit")) u
ON CONFLICT ("name") DO NOTHING;

UPDATE "catalog_items" c
SET "unitId" = u."id"
FROM "units" u
WHERE c."unitId" IS NULL AND lower(btrim(c."unit")) = lower(u."name");

INSERT INTO "brands" ("id", "name", "updatedAt") VALUES (md5('brand:Others'), 'Others', NOW())
ON CONFLICT ("name") DO NOTHING;

-- Rates carried over from the previous system (₹ per km).
INSERT INTO "travel_rates" ("id", "vehicleType", "ratePerKm", "effectiveFrom", "note", "actorId")
SELECT md5('travel:' || v.t), v.t::"VehicleType", v.rate, DATE '2026-01-01', 'Carried over from the previous system', 'SYSTEM'
FROM (VALUES ('TWO_WHEELER', 4.00), ('FOUR_WHEELER', 7.00)) AS v(t, rate)
WHERE NOT EXISTS (SELECT 1 FROM "travel_rates");

-- ── Permissions ─────────────────────────────────────────────────────────────
-- Existing deployments are not re-seeded, so new keys are added here (mirrors
-- ROLE_DEFAULT_PERMISSIONS). Only roles that already have stored rows get them:
-- a role with no rows uses the in-code defaults, and one inserted row would
-- replace all of those.
INSERT INTO "role_permissions" ("id", "role", "permissionKey")
SELECT md5(random()::text || clock_timestamp()::text || g.role || g.key), g.role::"Role", g.key
FROM (VALUES
  ('SUPER_ADMIN', 'hr.employee.resume.view'),
  ('SUPER_ADMIN', 'hr.employee.resume.manage'),
  ('SUPER_ADMIN', 'hr.employee.review'),
  ('SUPER_ADMIN', 'admin.master.manage'),
  ('SUPER_ADMIN', 'finance.travel_rate.manage'),
  ('HR_ADMIN', 'hr.employee.resume.view'),
  ('HR_ADMIN', 'hr.employee.resume.manage'),
  ('HR_ADMIN', 'hr.employee.review'),
  ('HR_ADMIN', 'admin.master.manage'),
  ('REGIONAL_ADMIN', 'hr.employee.review'),
  ('SALES_MANAGER', 'hr.employee.review')
) AS g(role, key)
WHERE EXISTS (SELECT 1 FROM "role_permissions" r WHERE r."role"::text = g.role)
  AND NOT EXISTS (SELECT 1 FROM "role_permissions" r WHERE r."role"::text = g.role AND r."permissionKey" = g.key);
