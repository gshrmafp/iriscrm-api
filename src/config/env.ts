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
  S3_ENDPOINT: z.string().optional().default(''),
  S3_REGION: z.string().optional().default('auto'),
  S3_BUCKET: z.string().optional().default(''),
  S3_ACCESS_KEY_ID: z.string().optional().default(''),
  S3_SECRET_ACCESS_KEY: z.string().optional().default(''),
  UPLOADS_DIR: z.string().default('./uploads'),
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

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  throw new Error('Invalid environment configuration');
}

export const env = parsed.data;
