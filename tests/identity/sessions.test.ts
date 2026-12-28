import request from 'supertest';
import jwt from 'jsonwebtoken';
import { Role } from '@prisma/client';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { prisma } from '../../src/core/db/prisma';
import { createTestRegion, createTestUser, ensureRolePermissionsSeeded } from '../helpers';

const app = createApp();
const api = (path: string) => `/api/v1${path}`;
const phone = { id: 'test-android-id-1', name: 'Test Redmi', platform: 'ANDROID', model: 'Xiaomi 23129RN51X', osVersion: 'Android 15', appVersion: '1.0 (1)' };

// Uses only its own regions/users — the suite shares the dev database.
describe('Device & login sessions', () => {
  let regionA: string;
  let regionB: string;
  const users: Record<string, { id: string; email: string; password: string }> = {};
  const tokens: Record<string, string> = {};

  const login = async (who: string, device?: object, ua?: string) => {
    const req = request(app).post(api('/auth/login'));
    if (ua) req.set('User-Agent', ua);
    const res = await req.send({ email: users[who].email, password: users[who].password, ...(device ? { device } : {}) });
    expect(res.status).toBe(200);
    return res.body.data as { accessToken: string; refreshToken: string };
  };
  const sidOf = (token: string) => (jwt.decode(token) as { sid: string }).sid;
  const as = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    await ensureRolePermissionsSeeded();
    regionA = (await createTestRegion('SSA')).id;
    regionB = (await createTestRegion('SSB')).id;
    const make = async (key: string, role: Role, regionId: string) => {
      const { user, password } = await createTestUser(role, regionId, `ss-${key}`);
      users[key] = { id: user.id, email: user.email, password };
    };
    await make('admin', Role.SUPER_ADMIN, regionA);
    await make('regionalB', Role.REGIONAL_ADMIN, regionB);
    await make('exec', Role.SALES_EXECUTIVE, regionA);
    tokens.admin = (await login('admin')).accessToken;
    tokens.regionalB = (await login('regionalB')).accessToken;
  });

  afterAll(async () => {
    const ids = Object.values(users).map((u) => u.id);
    await prisma.activityLog.deleteMany({ where: { actorId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } }); // sessions cascade
    await prisma.region.deleteMany({ where: { id: { in: [regionA, regionB] } } });
    await prisma.$disconnect();
  });

  it('records the device on login; a second login on the same device replaces the first', async () => {
    const first = await login('exec', phone);
    const s1 = await prisma.userSession.findUniqueOrThrow({ where: { id: sidOf(first.refreshToken) } });
    expect(s1).toMatchObject({ userId: users.exec.id, deviceId: phone.id, deviceName: 'Test Redmi', platform: 'ANDROID', model: phone.model, osVersion: 'Android 15', appVersion: '1.0 (1)', endedAt: null });

    const second = await login('exec', phone);
    expect(await prisma.userSession.findUniqueOrThrow({ where: { id: s1.id } })).toMatchObject({ endReason: 'REPLACED' });
    // The replaced session's tokens stop working.
    expect((await request(app).get(api('/auth/me')).set(as(first.accessToken))).body.error.code).toBe('SESSION_ENDED');
    expect((await request(app).get(api('/auth/me')).set(as(second.accessToken))).status).toBe(200);
  });

  it('falls back to the User-Agent when no device details are sent', async () => {
    const t = await login('exec', undefined, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36');
    expect(await prisma.userSession.findUniqueOrThrow({ where: { id: sidOf(t.refreshToken) } })).toMatchObject({ platform: 'WEB', deviceName: 'Chrome on macOS', osVersion: 'macOS' });
  });

  it('refresh keeps the session and records activity; logout ends it', async () => {
    const t = await login('exec', { ...phone, id: 'test-android-id-2' });
    const sid = sidOf(t.refreshToken);
    await prisma.userSession.update({ where: { id: sid }, data: { lastSeenAt: new Date(Date.now() - 10 * 60_000) } });
    const r = await request(app).post(api('/auth/refresh')).send({ refreshToken: t.refreshToken });
    expect(r.status).toBe(200);
    expect(sidOf(r.body.data.accessToken)).toBe(sid);
    expect(Date.now() - (await prisma.userSession.findUniqueOrThrow({ where: { id: sid } })).lastSeenAt.getTime()).toBeLessThan(30_000);

    expect((await request(app).post(api('/auth/logout')).send({ refreshToken: t.refreshToken })).status).toBe(200);
    expect(await prisma.userSession.findUniqueOrThrow({ where: { id: sid } })).toMatchObject({ endReason: 'LOGOUT' });
    expect((await request(app).post(api('/auth/logout')).send({ refreshToken: t.refreshToken })).status).toBe(200); // repeatable
    expect((await request(app).post(api('/auth/logout')).send({ refreshToken: 'garbage' })).status).toBe(200);
    const after = await request(app).post(api('/auth/refresh')).send({ refreshToken: t.refreshToken });
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('SESSION_ENDED');
  });

  it('admin sees the devices and can sign one out; the device is refused at once', async () => {
    const t = await login('exec', { ...phone, id: 'test-android-id-3', name: 'Exec phone' });
    const sid = sidOf(t.refreshToken);
    const list = await request(app).get(api(`/users/${users.exec.id}/sessions`)).set(as(tokens.admin));
    expect(list.status).toBe(200);
    expect(list.body.data.active.map((s: { id: string }) => s.id)).toContain(sid);
    expect(list.body.data.history.some((s: { endReason: string }) => s.endReason === 'REPLACED')).toBe(true);

    expect((await request(app).get(api(`/users/${users.exec.id}/sessions`)).set(as(tokens.regionalB))).status).toBe(403);
    expect((await request(app).post(api(`/users/${users.exec.id}/sessions/${sid}/sign-out`)).set(as(t.accessToken))).status).toBe(403);

    expect((await request(app).post(api(`/users/${users.exec.id}/sessions/${sid}/sign-out`)).set(as(tokens.admin))).status).toBe(200);
    expect(await prisma.userSession.findUniqueOrThrow({ where: { id: sid } })).toMatchObject({ endReason: 'SIGNED_OUT_BY_ADMIN', endedById: users.admin.id });
    expect((await request(app).get(api('/auth/me')).set(as(t.accessToken))).body.error.code).toBe('SESSION_ENDED');
    expect((await request(app).post(api('/auth/refresh')).send({ refreshToken: t.refreshToken })).body.error.code).toBe('SESSION_ENDED');

    const activity = await request(app).get(api(`/sessions?userId=${users.exec.id}&platform=ANDROID`)).set(as(tokens.admin));
    expect(activity.status).toBe(200);
    expect(activity.body.data.items[0]).toMatchObject({ user: { id: users.exec.id } });
    const scoped = await request(app).get(api(`/sessions?userId=${users.exec.id}`)).set(as(tokens.regionalB));
    expect(scoped.body.data.total).toBe(0); // other branch
  });

  it('employee sees own devices and signs out the others, keeping this one', async () => {
    const here = await login('exec', { ...phone, id: 'test-here' });
    const other = await login('exec', { ...phone, id: 'test-other' });
    const mine = await request(app).get(api('/auth/me/sessions')).set(as(here.accessToken));
    expect(mine.body.data.active.find((s: { current: boolean }) => s.current).id).toBe(sidOf(here.refreshToken));
    expect((await request(app).post(api(`/auth/me/sessions/${sidOf(here.refreshToken)}/sign-out`)).set(as(here.accessToken))).status).toBe(400);

    const res = await request(app).post(api('/auth/me/sessions/sign-out-others')).set(as(here.accessToken));
    expect(res.body.data.signedOut).toBeGreaterThanOrEqual(1);
    expect((await request(app).get(api('/auth/me')).set(as(other.accessToken))).body.error.code).toBe('SESSION_ENDED');
    expect((await request(app).get(api('/auth/me')).set(as(here.accessToken))).status).toBe(200);
  });

  it('a token from before session tracking gets a session on refresh, unless devices were signed out since', async () => {
    // Issue exec's legacy token strictly after the sign-outs in earlier tests (iat has 1 s resolution).
    await new Promise((r) => setTimeout(r, 1100));
    const legacy = jwt.sign({ sub: users.exec.id }, env.JWT_REFRESH_SECRET, { expiresIn: '1h' });
    const { user, password } = await createTestUser(Role.SALES_EXECUTIVE, regionA, 'ss-legacy');
    users.legacy = { id: user.id, email: user.email, password };
    const fresh = jwt.sign({ sub: user.id }, env.JWT_REFRESH_SECRET, { expiresIn: '1h' });
    const r = await request(app).post(api('/auth/refresh')).set('User-Agent', 'okhttp/4.12.0').send({ refreshToken: fresh });
    expect(r.status).toBe(200);
    expect(r.body.data.refreshToken).toBeTruthy();
    expect(await prisma.userSession.findUniqueOrThrow({ where: { id: sidOf(r.body.data.refreshToken) } })).toMatchObject({ userId: user.id, platform: 'ANDROID', deviceName: 'Android app' });

    // Earlier sign-outs happened before this token was issued, so it still works…
    expect((await request(app).post(api('/auth/refresh')).send({ refreshToken: legacy })).status).toBe(200);
    // …until an admin signs exec out of every device.
    await request(app).post(api(`/users/${users.exec.id}/sessions/sign-out-all`)).set(as(tokens.admin));
    const refused = await request(app).post(api('/auth/refresh')).send({ refreshToken: legacy });
    expect(refused.body.error.code).toBe('SESSION_ENDED');
  });
});
