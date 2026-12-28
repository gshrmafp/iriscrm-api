import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env';
import { RateLimitedError } from '../errors/RateLimitedError';
import { counters, CounterStore } from './store';

export type LimitKey = 'user' | 'ip' | ((req: Request) => string);

export interface RateLimitOptions {
  /** Short, stable name — part of the counter key (e.g. 'api', 'export'). */
  name: string;
  windowMs: number;
  max: number;
  /** 'user' = signed-in user id from the bearer token, falling back to the IP. */
  key?: LimitKey;
  /** Anonymous callers (no valid token) get this limit instead of `max` when keyed by 'user'. */
  anonymousMax?: number;
  message?: string;
  store?: CounterStore;
}

export const clientIp = (req: Request) => req.ip || req.socket.remoteAddress || 'unknown';

/**
 * User id from a valid access token, without touching the DB. Expired or bad
 * tokens count as anonymous — requireAuth will reject them anyway.
 */
function tokenUserId(req: Request): string | null {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ')) return null;
  try {
    const p = jwt.verify(h.slice(7), env.JWT_ACCESS_SECRET) as { sub?: string };
    return p.sub ?? null;
  } catch {
    return null;
  }
}

/**
 * Fixed-window rate limit. Sets RateLimit-Limit / -Remaining / -Reset on every
 * response it handles and Retry-After + 429 RATE_LIMITED when over. Keyed per
 * user where possible, so a whole office behind one IP isn't one bucket.
 */
export function rateLimit(opts: RateLimitOptions) {
  const { name, windowMs, max, key = 'user', anonymousMax, message } = opts;
  const store = opts.store ?? counters;

  return async (req: Request, res: Response, next: NextFunction) => {
    if (!env.RATE_LIMIT_ENABLED) return next();
    try {
      let id: string;
      let limit = max;
      if (key === 'user') {
        const uid = tokenUserId(req);
        id = uid ? `u:${uid}` : `ip:${clientIp(req)}`;
        if (!uid && anonymousMax !== undefined) limit = anonymousMax;
      } else if (key === 'ip') {
        id = `ip:${clientIp(req)}`;
      } else {
        id = key(req);
      }

      const { count, msLeft } = await store.hit(`rl:${name}:${id}`, windowMs);
      const resetS = Math.max(1, Math.ceil(msLeft / 1000));
      res.setHeader('RateLimit-Limit', limit);
      res.setHeader('RateLimit-Remaining', Math.max(0, limit - count));
      res.setHeader('RateLimit-Reset', resetS);
      if (count > limit) {
        res.setHeader('Retry-After', resetS);
        return next(new RateLimitedError(resetS, message));
      }
      next();
    } catch {
      // Counting must never break the request.
      next();
    }
  };
}

/** Apply a limiter only to CSV downloads on routes that also serve JSON (`?format=csv`). */
export function onlyCsv(limiter: ReturnType<typeof rateLimit>) {
  return (req: Request, res: Response, next: NextFunction) => (req.query.format === 'csv' ? limiter(req, res, next) : next());
}

const MIN = 60_000;

/** The limits in use (Balanced). One place to tune them. */
export const limits = {
  /** Every /api/v1 call: 300/min per signed-in user, 120/min per anonymous IP. */
  api: rateLimit({ name: 'api', windowMs: MIN, max: 300, anonymousMax: 120 }),
  login: rateLimit({ name: 'login', windowMs: MIN, max: 10, key: 'ip', message: 'Too many sign-in attempts. Please wait a minute and try again.' }),
  refresh: rateLimit({ name: 'refresh', windowMs: MIN, max: 60, key: 'ip' }),
  /** Uploads, imports and CSV exports. */
  heavy: rateLimit({ name: 'heavy', windowMs: MIN, max: 30, message: 'Too many uploads or exports in a short time. Please wait a moment.' }),
  geo: rateLimit({ name: 'geo', windowMs: MIN, max: 30, message: 'Too many location lookups. Please wait a moment.' }),
};
