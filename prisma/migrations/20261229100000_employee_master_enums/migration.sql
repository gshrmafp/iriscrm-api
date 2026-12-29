-- New enum values on their own: Postgres cannot use a value added in the same
-- transaction, and the next migration's backfills and seeds may.
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'SITE_TEAM';
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'COORDINATOR';
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'ACCOUNTS';

ALTER TYPE "HrDocumentCategory" ADD VALUE IF NOT EXISTS 'AADHAAR';
ALTER TYPE "HrDocumentCategory" ADD VALUE IF NOT EXISTS 'PAN';
ALTER TYPE "HrDocumentCategory" ADD VALUE IF NOT EXISTS 'BANK_PROOF';
