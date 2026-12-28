import request from 'supertest';
import { Role } from '@prisma/client';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { prisma } from '../../src/core/db/prisma';
import { closeRedis, redis } from '../../src/core/redis/client';
import { createTestRegion, createTestUser, ensureRolePermissionsSeeded } from '../helpers';

// Needs Redis: TEST_REDIS_URL=redis://127.0.0.1:6379 npm test
// Proves the cache is really used AND that every change through the API still
// applies on the very next request. Own region/users only (shared dev DB).
const redisUrl = process.env.TEST_REDIS_URL;
(redisUrl ? describe : describe.skip)('Auth cache (Redis)', () => {
  const ttlWas = env.AUTH_CACHE_TTL_SECONDS;
  const prefixWas = env.REDIS_KEY_PREFIX;
  const app = createApp();
  const api = (path: string) => `/api/v1${path}`;
  let regionId: string;
  const users: Record<string, { id: string; email: string; password: string }> = {};
  const login = async (who: string) => {
    const res = await request(app).post(api('/auth/login')).send({ email: users[who].email, password: users[who].password });
    expect(res.status).toBe(200);
    return res.body.data.accessToken as string;
  };
  const me = (token: string) => request(app).get(api('/auth/me')).set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    // The Redis client is created lazily on first use, so configure it first.
    env.REDIS_URL = redisUrl;
    env.REDIS_KEY_PREFIX = `iris-test:${Date.now()}:`;
    env.AUTH_CACHE_TTL_SECONDS = 30;
    redis();
    for (let i = 0; i < 40 && !redis(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(redis()).not.toBeNull();
    await ensureRolePermissionsSeeded();
    regionId = (await createTestRegion('ACH')).id;
    for (const [key, role] of [['admin', Role.SUPER_ADMIN], ['a', Role.SALES_EXECUTIVE], ['b', Role.SALES_EXECUTIVE]] as const) {
      const { user, password } = await createTestUser(role, regionId, `ac-${key}`);
      users[key] = { id: user.id, email: user.email, password };
    }
  });

  afterAll(async () => {
    await closeRedis();
    env.AUTH_CACHE_TTL_SECONDS = ttlWas;
    env.REDIS_KEY_PREFIX = prefixWas;
    env.REDIS_URL = '';
    const ids = Object.values(users).map((u) => u.id);
    await prisma.activityLog.deleteMany({ where: { actorId: { in: ids } } });
    await prisma.userPermissionOverride.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.region.delete({ where: { id: regionId } });
    await prisma.$disconnect();
  });

  it('serves the auth check from cache (a direct DB edit is not seen until the TTL)', async () => {
    const t = await login('b');
    expect((await me(t)).status).toBe(200); // warms the cache
    await prisma.user.update({ where: { id: users.b.id }, data: { status: 'INACTIVE' } }); // bypasses the API
    expect((await me(t)).status).toBe(200); // still cached
    await prisma.user.update({ where: { id: users.b.id }, data: { status: 'ACTIVE' } });
  });

  it('admin sign-out applies on the very next request despite the cache', async () => {
    const admin = await login('admin');
    const t = await login('a');
    expect((await me(t)).status).toBe(200);
    expect((await me(t)).status).toBe(200);
    const out = await request(app).post(api(`/users/${users.a.id}/sessions/sign-out-all`)).set('Authorization', `Bearer ${admin}`);
    expect(out.status).toBe(200);
    const res = await me(t);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('SESSION_ENDED');
  });

  it('deactivation and a permission grant apply on the very next request', async () => {
    const admin = await login('admin');
    const t = await login('a');
    // exec can't list users…
    expect((await request(app).get(api('/users')).set('Authorization', `Bearer ${t}`)).status).toBe(403);
    // …until granted, immediately.
    const grant = await request(app)
      .post(api(`/users/${users.a.id}/permission-overrides`))
      .set('Authorization', `Bearer ${admin}`)
      .send({ permissionKey: 'identity.user.manage', effect: 'GRANT' });
    expect(grant.status).toBeLessThan(300);
    expect((await request(app).get(api('/users')).set('Authorization', `Bearer ${t}`)).status).toBe(200);

    const off = await request(app).patch(api(`/users/${users.a.id}/status`)).set('Authorization', `Bearer ${admin}`).send({ status: 'INACTIVE' });
    expect(off.status).toBe(200);
    const res = await me(t);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('ACCOUNT_INACTIVE');
  });
});
