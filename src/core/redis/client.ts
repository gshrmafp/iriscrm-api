import Redis from 'ioredis';
import { env } from '../../config/env';
import { logger } from '../logger/logger';

/**
 * One shared Redis (Valkey) connection, created on first use.
 *
 * Redis is an optimisation, never a dependency: `redis()` returns null when it is
 * not configured or not connected, and every caller has a non-Redis path
 * (in-memory rate limits, uncached auth checks). Commands never queue while
 * disconnected, so a Redis outage can't stall API requests.
 */
let client: Redis | null = null;
let lastErrorLog = 0;

export function createRedisClient(url: string, keyPrefix = env.REDIS_KEY_PREFIX): Redis {
  const c = new Redis(url, {
    keyPrefix,
    lazyConnect: false,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2_000,
    commandTimeout: 500,
    // Keep retrying in the background, backing off to every 10 s.
    retryStrategy: (times) => Math.min(times * 500, 10_000),
  });
  c.on('error', (err) => {
    if (Date.now() - lastErrorLog > 60_000) {
      lastErrorLog = Date.now();
      logger.warn({ err: err.message }, 'Redis unavailable — using in-memory fallback');
    }
  });
  c.on('ready', () => logger.info('Redis connected'));
  return c;
}

/** The connected client, or null (not configured / connecting / down). */
export function redis(): Redis | null {
  if (!env.REDIS_URL) return null;
  if (!client) client = createRedisClient(env.REDIS_URL);
  return client.status === 'ready' ? client : null;
}

export function redisStatus(): 'up' | 'down' | 'disabled' {
  if (!env.REDIS_URL) return 'disabled';
  return redis() ? 'up' : 'down';
}

export async function closeRedis(): Promise<void> {
  if (!client) return;
  const c = client;
  client = null;
  await c.quit().catch(() => c.disconnect());
}
