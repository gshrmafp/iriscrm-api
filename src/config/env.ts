import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_ACCESS_SECRET: z.string().min(1, 'JWT_ACCESS_SECRET is required'),
  JWT_REFRESH_SECRET: z.string().min(1, 'JWT_REFRESH_SECRET is required'),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL: z.string().default('7d'),
  // File storage. "local" keeps files under UPLOADS_DIR (dev, tests); "s3" puts
  // them in S3_BUCKET. On EC2 leave the access keys empty: the SDK then uses the
  // instance's IAM role. S3_ENDPOINT is only for S3-compatible services.
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  S3_ENDPOINT: z.string().optional().default(''),
  S3_REGION: z.string().optional().default('auto'),
  S3_BUCKET: z.string().optional().default(''),
  S3_ACCESS_KEY_ID: z.string().optional().default(''),
  S3_SECRET_ACCESS_KEY: z.string().optional().default(''),
  UPLOADS_DIR: z.string().default('./uploads'),
  // While moving to S3: when an object is missing in S3, serve the old copy from
  // UPLOADS_DIR (and delete both). Turn off once every file has been copied.
  S3_LOCAL_FALLBACK: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  // Short-lived signed download links (e.g. opening a PDF on mobile).
  FILE_LINK_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
  // Encrypts HR statutory fields (bank account, PAN, Aadhaar, UAN...). Required
  // in production; dev/test fall back to a fixed local key (see hrms/_shared/crypto.ts).
  HR_ENCRYPTION_KEY: z.string().min(32).optional(),
  // Timezone that defines an attendance "work date".
  HR_TIMEZONE: z.string().default('Asia/Kolkata'),
  // Attendance: worst GPS accuracy (metres) accepted for a punch, how long
  // punch selfies are kept, and how far back regularization is allowed.
  ATTENDANCE_MAX_ACCURACY_M: z.coerce.number().int().positive().default(100),
  ATTENDANCE_SELFIE_RETENTION_DAYS: z.coerce.number().int().positive().default(90),
  ATTENDANCE_REGULARIZE_WINDOW_DAYS: z.coerce.number().int().positive().default(30),
  // Background jobs (attendance close-out, reminders, selfie purge). Never run in tests.
  JOBS_ENABLED: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  // Redis (self-hosted Valkey/Redis). Unset = no Redis: rate limits fall back to
  // per-process memory and the auth cache is off. The app never needs Redis to run.
  REDIS_URL: z.string().optional(),
  REDIS_KEY_PREFIX: z.string().default('iris:'),
  // API rate limiting and login lockout. Tests turn it off (tests/setupEnv.ts).
  RATE_LIMIT_ENABLED: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  // How long requireAuth may trust a cached user/session check. Sign-outs and
  // account changes clear the cache immediately, so this only bounds staleness
  // for changes made outside the API (e.g. direct SQL).
  AUTH_CACHE_TTL_SECONDS: z.coerce.number().int().min(0).default(30),
});

const parsed = envSchema
  .refine((e) => e.STORAGE_DRIVER !== 's3' || e.S3_BUCKET.length > 0, { message: 'S3_BUCKET is required', path: ['S3_BUCKET'] })
  .refine((e) => e.STORAGE_DRIVER !== 's3' || e.S3_ENDPOINT.length > 0 || e.S3_REGION !== 'auto', {
    message: 'Set S3_REGION (e.g. ap-southeast-2) when STORAGE_DRIVER=s3',
    path: ['S3_REGION'],
  })
  .safeParse(process.env);

if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  throw new Error('Invalid environment configuration');
}

export const env = parsed.data;
