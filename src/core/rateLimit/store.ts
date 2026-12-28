import type Redis from 'ioredis';
import { redis } from '../redis/client';

export interface Hit {
  /** Hits in the current window, including this one. */
  count: number;
  /** Milliseconds until the window resets. */
  msLeft: number;
}

/**
 * Fixed-window counters. Redis when it's up (shared by every API process),
 * otherwise this process's memory — so limits keep working, just per-process,
 * during a Redis outage instead of either blocking everyone or nobody.
 */
export interface CounterStore {
  hit(key: string, windowMs: number): Promise<Hit>;
  peek(key: string): Promise<Hit | null>;
  reset(key: string): Promise<void>;
}

// INCR and set the expiry on the first hit, atomically; return [count, pttl].
const HIT_SCRIPT = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local t = redis.call('PTTL', KEYS[1])
if t < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); t = tonumber(ARGV[1]) end
return {c, t}`;

export class RedisStore implements CounterStore {
  constructor(private readonly client: () => Redis | null) {}

  private get c(): Redis {
    const c = this.client();
    if (!c) throw new Error('redis unavailable');
    return c;
  }

  async hit(key: string, windowMs: number): Promise<Hit> {
    const [count, msLeft] = (await this.c.eval(HIT_SCRIPT, 1, key, String(windowMs))) as [number, number];
    return { count, msLeft };
  }

  async peek(key: string): Promise<Hit | null> {
    const c = this.c;
    const [v, t] = await Promise.all([c.get(key), c.pttl(key)]);
    return v === null ? null : { count: Number(v), msLeft: Math.max(t, 0) };
  }

  async reset(key: string): Promise<void> {
    await this.c.del(key);
  }
}

export class MemoryStore implements CounterStore {
  private readonly map = new Map<string, { count: number; resetAt: number }>();
  private lastSweep = Date.now();

  private sweep(now: number) {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [k, v] of this.map) if (v.resetAt <= now) this.map.delete(k);
  }

  async hit(key: string, windowMs: number): Promise<Hit> {
    const now = Date.now();
    this.sweep(now);
    let e = this.map.get(key);
    if (!e || e.resetAt <= now) {
      e = { count: 0, resetAt: now + windowMs };
      this.map.set(key, e);
    }
    e.count += 1;
    return { count: e.count, msLeft: e.resetAt - now };
  }

  async peek(key: string): Promise<Hit | null> {
    const e = this.map.get(key);
    const now = Date.now();
    return e && e.resetAt > now ? { count: e.count, msLeft: e.resetAt - now } : null;
  }

  async reset(key: string): Promise<void> {
    this.map.delete(key);
  }
}

/** Redis first; on any Redis error (or when it's off) use the memory store. */
export class FallbackStore implements CounterStore {
  constructor(private readonly primary: CounterStore | null, private readonly fallback: CounterStore) {}

  private async run<T>(fn: (s: CounterStore) => Promise<T>): Promise<T> {
    if (this.primary) {
      try {
        return await fn(this.primary);
      } catch {
        // fall through to memory
      }
    }
    return fn(this.fallback);
  }

  hit(key: string, windowMs: number) {
    return this.run((s) => s.hit(key, windowMs));
  }
  peek(key: string) {
    return this.run((s) => s.peek(key));
  }
  async reset(key: string) {
    // Clear both, so a key counted in memory during an outage is cleared too.
    await Promise.all([this.primary?.reset(key).catch(() => undefined), this.fallback.reset(key)]);
  }
}

export const counters: CounterStore = new FallbackStore(new RedisStore(redis), new MemoryStore());
