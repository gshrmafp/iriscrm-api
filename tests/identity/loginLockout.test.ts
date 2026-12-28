import request from 'supertest';
import { Role } from '@prisma/client';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { prisma } from '../../src/core/db/prisma';
import { closeRedis } from '../../src/core/redis/client';
import { createTestRegion, createTestUser, ensureRolePermissionsSeeded } from '../helpers';

const app = createApp();
const run = Math.floor(Math.random() * 200) + 20;
const ip = (n: number) => `198.51.${run}.${n}`;
const api = (path: string) => `/api/v1${path}`;

// Own region and users only — the suite shares the dev database. Each test uses
// its own client IP (trusted X-Forwarded-For) so the per-IP limits stay apart.
describe('Failed sign-in lockout', () => {
  const was = env.RATE_LIMIT_ENABLED;
  let regionId: string;
  const users: Record<string, { id: string; email: string; password: string }> = {};

  const login = (who: string | { email: string }, password: string, ip: string) =>
    request(app)
      .post(api('/auth/login'))
      .set('X-Forwarded-For', ip)
      .send({ email: typeof who === 'string' ? users[who].email : who.email, password });

  beforeAll(async () => {
    env.RATE_LIMIT_ENABLED = true;
    await ensureRolePermissionsSeeded();
    regionId = (await createTestRegion('LKO')).id;
    for (const [key, role] of [['admin', Role.SUPER_ADMIN], ['a', Role.SALES_EXECUTIVE], ['b', Role.SALES_EXECUTIVE], ['c', Role.SALES_EXECUTIVE]] as const) {
      const { user, password } = await createTestUser(role, regionId, `lk-${key}`);
      users[key] = { id: user.id, email: user.email, password };
    }
  });

  afterAll(async () => {
    env.RATE_LIMIT_ENABLED = was;
    await closeRedis(); // counters use Redis when TEST_REDIS_URL is set
    const ids = Object.values(users).map((u) => u.id);
    await prisma.activityLog.deleteMany({ where: { actorId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.region.delete({ where: { id: regionId } });
    await prisma.$disconnect();
  });

  it('locks an email after 5 wrong passwords — even the right password is refused — until an admin resets it', async () => {
    for (let i = 0; i < 5; i++) expect((await login('a', 'Wrong-pass-1', ip(1))).status).toBe(401);
    const locked = await login('a', users.a.password, ip(1));
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('LOGIN_LOCKED');
    expect(locked.body.error.message).toMatch(/Try again in 15 minutes/);
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(800);
    // Locked from any IP: it's the account that's protected.
    expect((await login('a', users.a.password, ip(2))).status).toBe(429);

    const admin = await login('admin', users.admin.password, ip(3));
    expect(admin.status).toBe(200);
    const reset = await request(app)
      .post(api(`/users/${users.a.id}/password`))
      .set('Authorization', `Bearer ${admin.body.data.accessToken}`)
      .send({ newPassword: 'NewPass1234' });
    expect(reset.status).toBe(200);
    expect((await login('a', 'NewPass1234', ip(4))).status).toBe(200);
  });

  it('a successful sign-in clears the failure count', async () => {
    for (let i = 0; i < 4; i++) expect((await login('b', 'Wrong-pass-1', ip(10))).status).toBe(401);
    expect((await login('b', users.b.password, ip(10))).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await login('b', 'Wrong-pass-1', ip(11))).status).toBe(401);
    expect((await login('b', users.b.password, ip(11))).status).toBe(200);
  });

  it('unknown emails are counted the same way (no hint whether an account exists)', async () => {
    const ghost = { email: `nobody-${Date.now()}@test.local` };
    for (let i = 0; i < 5; i++) {
      const res = await login(ghost, 'Wrong-pass-1', ip(20));
      expect(res.status).toBe(401);
      expect(res.body.error.message).toBe('Invalid credentials');
    }
    expect((await login(ghost, 'Wrong-pass-1', ip(20))).body.error.code).toBe('LOGIN_LOCKED');
  });

  it('limits sign-in attempts per IP to 10 a minute', async () => {
    const addr = ip(30);
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await login({ email: `rate-${i}-${Date.now()}@test.local` }, 'x', addr)).status);
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes[10]).toBe(429);
  });

  it('locks change-password after 5 wrong current passwords', async () => {
    const { accessToken } = (await login('c', users.c.password, ip(40))).body.data;
    const change = (currentPassword: string) =>
      request(app).post(api('/auth/change-password')).set('Authorization', `Bearer ${accessToken}`).send({ currentPassword, newPassword: 'Another1234' });
    for (let i = 0; i < 5; i++) expect((await change('Wrong-pass-1')).status).toBe(401);
    const res = await change(users.c.password);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('LOGIN_LOCKED');
  });
});
