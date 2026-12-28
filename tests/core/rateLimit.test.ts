import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { env } from '../../src/config/env';
import { errorMiddleware } from '../../src/core/http/errorMiddleware';
import { rateLimit, onlyCsv } from '../../src/core/rateLimit/rateLimit';
import { CounterStore, FallbackStore, MemoryStore, RedisStore } from '../../src/core/rateLimit/store';
import { createRedisClient } from '../../src/core/redis/client';

// No DB rows touched. Each app gets its own MemoryStore, so tests can't bleed into each other.
function appWith(limiter: express.RequestHandler) {
  const app = express();
  app.set('trust proxy', 'loopback');
  app.get('/x', limiter, (_req, res) => res.json({ ok: true }));
  app.use(errorMiddleware);
  return app;
}
const tokenFor = (sub: string) => jwt.sign({ sub, role: 'SALES_EXECUTIVE', regionId: 'r' }, env.JWT_ACCESS_SECRET);

describe('rate limiting', () => {
  const was = env.RATE_LIMIT_ENABLED;
  beforeAll(() => {
    env.RATE_LIMIT_ENABLED = true;
  });
  afterAll(() => {
    env.RATE_LIMIT_ENABLED = was;
  });

  it('allows up to max, then 429 with Retry-After and the standard envelope', async () => {
    const app = appWith(rateLimit({ name: 't1', windowMs: 60_000, max: 3, key: 'ip', store: new MemoryStore() }));
    for (let i = 0; i < 3; i++) {
      const ok = await request(app).get('/x');
      expect(ok.status).toBe(200);
      expect(ok.headers['ratelimit-limit']).toBe('3');
      expect(ok.headers['ratelimit-remaining']).toBe(String(2 - i));
    }
    const res = await request(app).get('/x');
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(res.body).toMatchObject({ success: false, error: { code: 'RATE_LIMITED', details: { retryAfter: expect.any(Number) } } });
  });

  it('counts signed-in users separately (one office IP is not one bucket); anonymous use the IP + anonymousMax', async () => {
    const app = appWith(rateLimit({ name: 't2', windowMs: 60_000, max: 2, anonymousMax: 1, store: new MemoryStore() }));
    const a = { Authorization: `Bearer ${tokenFor('user-a')}` };
    const b = { Authorization: `Bearer ${tokenFor('user-b')}` };
    expect((await request(app).get('/x').set(a)).status).toBe(200);
    expect((await request(app).get('/x').set(a)).status).toBe(200);
    expect((await request(app).get('/x').set(a)).status).toBe(429);
    expect((await request(app).get('/x').set(b)).status).toBe(200); // same IP, other user

    expect((await request(app).get('/x')).status).toBe(200);
    expect((await request(app).get('/x')).status).toBe(429); // anonymous: 1
    // A different client IP (via the trusted proxy header) has its own bucket.
    expect((await request(app).get('/x').set('X-Forwarded-For', '203.0.113.9')).status).toBe(200);
    // A bad token is treated as anonymous, not as a user.
    expect((await request(app).get('/x').set('Authorization', 'Bearer nope')).status).toBe(429);
  });

  it('onlyCsv limits downloads but not the JSON list on the same route', async () => {
    const app = appWith(onlyCsv(rateLimit({ name: 't3', windowMs: 60_000, max: 1, key: 'ip', store: new MemoryStore() })));
    expect((await request(app).get('/x?format=csv')).status).toBe(200);
    expect((await request(app).get('/x?format=csv')).status).toBe(429);
    expect((await request(app).get('/x')).status).toBe(200);
  });

  it('does nothing when RATE_LIMIT_ENABLED is false', async () => {
    const app = appWith(rateLimit({ name: 't4', windowMs: 60_000, max: 1, key: 'ip', store: new MemoryStore() }));
    env.RATE_LIMIT_ENABLED = false;
    try {
      for (let i = 0; i < 3; i++) expect((await request(app).get('/x')).status).toBe(200);
    } finally {
      env.RATE_LIMIT_ENABLED = true;
    }
  });

  it('memory store: window resets', async () => {
    const s = new MemoryStore();
    expect((await s.hit('k', 50)).count).toBe(1);
    expect((await s.hit('k', 50)).count).toBe(2);
    await new Promise((r) => setTimeout(r, 70));
    expect((await s.hit('k', 50)).count).toBe(1);
    await s.reset('k');
    expect(await s.peek('k')).toBeNull();
  });

  it('falls back to memory when Redis fails, so requests are never blocked or unlimited', async () => {
    const broken: CounterStore = {
      hit: () => Promise.reject(new Error('down')),
      peek: () => Promise.reject(new Error('down')),
      reset: () => Promise.reject(new Error('down')),
    };
    const s = new FallbackStore(broken, new MemoryStore());
    expect((await s.hit('k', 60_000)).count).toBe(1);
    expect((await s.hit('k', 60_000)).count).toBe(2);
    await expect(s.reset('k')).resolves.toBeUndefined();
  });
});

// Runs only with a Redis to talk to: TEST_REDIS_URL=redis://127.0.0.1:6379 npm test
const redisUrl = process.env.TEST_REDIS_URL;
(redisUrl ? describe : describe.skip)('RedisStore (needs TEST_REDIS_URL)', () => {
  const client = redisUrl ? createRedisClient(redisUrl, `iris-test:${Date.now()}:`) : null;
  const store = new RedisStore(() => (client?.status === 'ready' ? client : null));
  beforeAll(async () => {
    for (let i = 0; i < 40 && client?.status !== 'ready'; i++) await new Promise((r) => setTimeout(r, 50));
  });
  afterAll(async () => {
    await client?.quit();
  });

  it('counts atomically with an expiry, and resets', async () => {
    const hits = await Promise.all(Array.from({ length: 10 }, () => store.hit('rl:k', 60_000)));
    expect(hits.map((h) => h.count).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(hits[0].msLeft).toBeGreaterThan(55_000);
    expect((await store.peek('rl:k'))?.count).toBe(10);
    await store.reset('rl:k');
    expect(await store.peek('rl:k')).toBeNull();
  });
});
