-- Human-readable place for each punch, filled in by a best-effort reverse
-- geocode right after the punch is saved.
ALTER TABLE "attendance_punches" ADD COLUMN "address" TEXT;
