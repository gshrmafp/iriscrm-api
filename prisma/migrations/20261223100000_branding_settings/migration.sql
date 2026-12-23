-- CreateTable
CREATE TABLE "branding_settings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "preset" TEXT,
    "primaryColor" TEXT NOT NULL DEFAULT '#3B4ECC',
    "accentColor" TEXT NOT NULL DEFAULT '#0E9384',
    "sidebarColor" TEXT NOT NULL DEFAULT '#111C40',
    "logoStorageKey" TEXT,
    "logoMimeType" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "branding_settings_pkey" PRIMARY KEY ("id")
);


-- Default (Indigo & Navy) row so GET /branding always has something to return.
INSERT INTO "branding_settings" ("id", "updatedAt") VALUES ('default', NOW())
ON CONFLICT ("id") DO NOTHING;

-- New permission key. Existing deployments are not re-seeded, so the row is
-- created here (mirrors ROLE_DEFAULT_PERMISSIONS: SUPER_ADMIN gets every key).
INSERT INTO "role_permissions" ("id", "role", "permissionKey")
SELECT md5(random()::text || clock_timestamp()::text), 'SUPER_ADMIN', 'settings.branding.manage'
WHERE NOT EXISTS (
  SELECT 1 FROM "role_permissions" WHERE "role" = 'SUPER_ADMIN' AND "permissionKey" = 'settings.branding.manage'
);
