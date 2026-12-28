import { createHash } from 'crypto';
import { env } from '../../config/env';
import { RateLimitedError } from '../../core/errors/RateLimitedError';
import { logger } from '../../core/logger/logger';
import { counters } from '../../core/rateLimit/store';

/**
 * Failed-password lockout (Redis-backed, memory fallback).
 *
 *  - 5 failed sign-ins for one email within 15 min → that email is locked for 15 min.
 *  - 20 failed sign-ins from one IP within 15 min → that IP is locked for 15 min.
 *  - 5 wrong "current password" tries on change-password → locked for 15 min.
 *
 * Locks are checked before the user lookup and argon2, so a locked attempt costs
 * no CPU. Unknown emails count exactly like wrong passwords (no account probing).
 * A successful sign-in clears the email's count; a Super Admin password reset
 * clears the lock — the way back for someone locked out by another person.
 */
const WINDOW_MS = 15 * 60_000;
const LOCK_MS = 15 * 60_000;
const EMAIL_MAX = 5;
const IP_MAX = 20;
const CHANGE_PASSWORD_MAX = 5;

const emailKey = (email: string) => createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 32);

const lockedError = (msLeft: number) => {
  const s = Math.max(1, Math.ceil(msLeft / 1000));
  const mins = Math.ceil(s / 60);
  return new RateLimitedError(
    s,
    `Too many failed sign-in attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`,
    'LOGIN_LOCKED',
  );
};

async function lockedFor(key: string): Promise<number> {
  const lock = await counters.peek(key);
  return lock ? lock.msLeft : 0;
}

/** Count one failure; returns true when this failure triggered a lock. */
async function fail(counterKey: string, lockKey: string, max: number): Promise<boolean> {
  const { count } = await counters.hit(counterKey, WINDOW_MS);
  if (count < max) return false;
  await counters.hit(lockKey, LOCK_MS);
  await counters.reset(counterKey);
  return true;
}

export const loginGuard = {
  async assertNotLocked(email: string, ip?: string) {
    if (!env.RATE_LIMIT_ENABLED) return;
    const e = emailKey(email);
    const ms = Math.max(await lockedFor(`lock:email:${e}`), ip ? await lockedFor(`lock:ip:${ip}`) : 0);
    if (ms > 0) throw lockedError(ms);
  },

  async recordFailure(email: string, ip?: string) {
    if (!env.RATE_LIMIT_ENABLED) return;
    const e = emailKey(email);
    if (await fail(`lf:email:${e}`, `lock:email:${e}`, EMAIL_MAX)) {
      logger.warn({ emailHash: e, ip }, 'Sign-in locked for email after repeated failures');
    }
    if (ip && (await fail(`lf:ip:${ip}`, `lock:ip:${ip}`, IP_MAX))) {
      logger.warn({ ip }, 'Sign-in locked for IP after repeated failures');
    }
  },

  async recordSuccess(email: string) {
    if (!env.RATE_LIMIT_ENABLED) return;
    await counters.reset(`lf:email:${emailKey(email)}`);
  },

  /** Admin unlock (used by the Super Admin password reset). */
  async clear(email: string) {
    const e = emailKey(email);
    await Promise.all([counters.reset(`lf:email:${e}`), counters.reset(`lock:email:${e}`)]);
  },

  async assertChangePasswordAllowed(userId: string) {
    if (!env.RATE_LIMIT_ENABLED) return;
    const ms = await lockedFor(`lock:cpw:${userId}`);
    if (ms > 0) {
      const s = Math.ceil(ms / 1000);
      throw new RateLimitedError(s, `Too many wrong passwords. Try again in ${Math.ceil(s / 60)} minutes.`, 'LOGIN_LOCKED');
    }
  },

  async recordChangePasswordFailure(userId: string) {
    if (!env.RATE_LIMIT_ENABLED) return;
    await fail(`lf:cpw:${userId}`, `lock:cpw:${userId}`, CHANGE_PASSWORD_MAX);
  },
};
