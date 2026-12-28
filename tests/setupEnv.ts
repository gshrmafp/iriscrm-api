import 'dotenv/config';

process.env.NODE_ENV = 'test';
process.env.UPLOADS_DIR = './uploads-test';
// Tests run without Redis, rate limits or the auth cache unless a test opts in:
// the dev DB is shared and many tests log in repeatedly or edit users directly.
process.env.REDIS_URL = process.env.TEST_REDIS_URL ?? '';
// Own key space per run, so tests never touch (or trip over) dev-server counters.
process.env.REDIS_KEY_PREFIX = `iris-test:${Date.now()}:`;
process.env.RATE_LIMIT_ENABLED = 'false';
process.env.AUTH_CACHE_TTL_SECONDS = '0';
