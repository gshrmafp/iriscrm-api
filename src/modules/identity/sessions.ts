import { Request, Router } from 'express';
import { markSessionsEnded } from '../../core/cache/authCache';
import { z } from 'zod';
import { DevicePlatform, Prisma, SessionEndReason, UserSession } from '@prisma/client';
import { env } from '../../config/env';
import { CROSS_REGION_ROLES, PERMISSIONS } from '../../config/permissions';
import { prisma } from '../../core/db/prisma';
import { AppError, ForbiddenError, NotFoundError, UnauthorizedError } from '../../core/errors/AppError';
import { asyncHandler } from '../../core/http/asyncHandler';
import { ok } from '../../core/http/response';
import { requireAuth } from '../../core/middleware/requireAuth';
import { requirePermission } from '../../core/middleware/requirePermission';
import { AuthUser } from '../../core/middleware/types';
import { validateQuery } from '../../core/middleware/validate';
import { SessionEndedError } from '../../core/errors/SessionEndedError';
import { audit } from '../hrms/_shared/audit';

// ── Device details sent by the apps at login ────────────────────────────────

const opt = (max: number) => z.string().trim().max(max).optional().nullable();
export const deviceSchema = z
  .object({
    id: opt(128),
    name: opt(120),
    platform: z.nativeEnum(DevicePlatform).optional(),
    model: opt(120),
    osVersion: opt(60),
    appVersion: opt(40),
  })
  .optional();
export type DeviceInput = z.infer<typeof deviceSchema>;

export interface RequestContext {
  ip?: string;
  userAgent?: string;
}
export const contextOf = (req: Request): RequestContext => ({ ip: req.ip, userAgent: req.get('user-agent') ?? undefined });

/** Best-effort platform / name / OS from a User-Agent, for logins that send no device details. */
export function describeUserAgent(ua = ''): { platform: DevicePlatform; name: string; os: string | null } {
  const android = /Android ([\d.]+)/.exec(ua);
  const os = android
    ? `Android ${android[1]}`
    : /iPhone|iPad/.test(ua)
      ? 'iOS'
      : /Mac OS X/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux/.test(ua)
            ? 'Linux'
            : null;
  // React Native's HTTP stack identifies as okhttp (Android) or CFNetwork (iOS).
  if (/okhttp/i.test(ua)) return { platform: DevicePlatform.ANDROID, name: 'Android app', os };
  if (/CFNetwork|Darwin/.test(ua) && !/Mozilla/.test(ua)) return { platform: DevicePlatform.IOS, name: 'iOS app', os: 'iOS' };
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : null;
  if (browser) return { platform: DevicePlatform.WEB, name: os ? `${browser} on ${os}` : browser, os };
  return { platform: DevicePlatform.OTHER, name: 'Unknown device', os };
}

// "7d" / "12h" / "15m" / "30s" → milliseconds (the refresh token lifetime).
function ttlMs(ttl: string) {
  const m = /^(\d+)\s*([smhd])?$/.exec(ttl.trim());
  if (!m) return 7 * 86_400_000;
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[(m[2] ?? 's') as 's' | 'm' | 'h' | 'd'];
  return Number(m[1]) * unit;
}
const REFRESH_TTL_MS = ttlMs(env.JWT_REFRESH_TTL);


// ── Lifecycle (used by login / refresh / logout) ────────────────────────────

export async function startSession(userId: string, device: DeviceInput, ctx: RequestContext) {
  const guess = describeUserAgent(ctx.userAgent);
  const deviceId = device?.id || null;
  // Logging in again on the same device closes the earlier session there.
  if (deviceId) {
    await endSessionsWhere({ userId, deviceId }, SessionEndReason.REPLACED);
  }
  return prisma.userSession.create({
    data: {
      userId,
      deviceId,
      deviceName: device?.name || guess.name,
      platform: device?.platform ?? guess.platform,
      model: device?.model || null,
      osVersion: device?.osVersion || guess.os,
      appVersion: device?.appVersion || null,
      ipAddress: ctx.ip?.slice(0, 64) ?? null,
      userAgent: ctx.userAgent?.slice(0, 300) ?? null,
    },
  });
}

/** Refresh: rejects an ended session, otherwise records activity (at most once a minute). */
export async function touchSession(sid: string, userId: string, ctx: RequestContext) {
  const session = await prisma.userSession.findUnique({ where: { id: sid } });
  if (!session || session.userId !== userId || session.endedAt) throw new SessionEndedError();
  if (Date.now() - session.lastSeenAt.getTime() > 60_000) {
    await prisma.userSession.update({
      where: { id: sid },
      data: { lastSeenAt: new Date(), ...(ctx.ip ? { ipAddress: ctx.ip.slice(0, 64) } : {}) },
    });
  }
}

/**
 * Tokens issued before sessions existed carry no `sid`, so they can't be
 * matched to a device. Once anyone explicitly signs devices out for this
 * user after such a token was issued, refuse it — the safe reading of
 * "sign out".
 */
export async function assertLegacyTokenAllowed(userId: string, issuedAtSec: number | undefined) {
  if (!issuedAtSec) return;
  const signedOut = await prisma.userSession.findFirst({
    where: {
      userId,
      endReason: { in: [SessionEndReason.SIGNED_OUT_BY_ADMIN, SessionEndReason.SIGNED_OUT_BY_USER] },
      endedAt: { gte: new Date(issuedAtSec * 1000) },
    },
    select: { id: true },
  });
  if (signedOut) throw new SessionEndedError();
}

export async function endSession(sid: string, reason: SessionEndReason, endedById?: string) {
  const res = await prisma.userSession.updateMany({ where: { id: sid, endedAt: null }, data: { endedAt: new Date(), endReason: reason, endedById: endedById ?? null } });
  await markSessionsEnded([sid]);
  return res.count > 0;
}

/** Ends every open session matching `where`, and marks each one ended in the auth cache. */
async function endSessionsWhere(where: Prisma.UserSessionWhereInput, reason: SessionEndReason, endedById?: string) {
  const open = await prisma.userSession.findMany({ where: { ...where, endedAt: null }, select: { id: true } });
  if (open.length === 0) return 0;
  const ids = open.map((s) => s.id);
  const res = await prisma.userSession.updateMany({
    where: { id: { in: ids }, endedAt: null },
    data: { endedAt: new Date(), endReason: reason, endedById: endedById ?? null },
  });
  await markSessionsEnded(ids);
  return res.count;
}

// ── Reading ─────────────────────────────────────────────────────────────────

type SessionStatus = 'ACTIVE' | 'ENDED' | 'EXPIRED';
const statusOf = (s: Pick<UserSession, 'endedAt' | 'lastSeenAt'>): SessionStatus =>
  s.endedAt ? 'ENDED' : Date.now() - s.lastSeenAt.getTime() > REFRESH_TTL_MS ? 'EXPIRED' : 'ACTIVE';
const activeCutoff = () => new Date(Date.now() - REFRESH_TTL_MS);

async function namesFor(ids: (string | null)[]) {
  const unique = [...new Set(ids.filter((v): v is string => !!v))];
  if (!unique.length) return new Map<string, string>();
  const users = await prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } });
  return new Map(users.map((u) => [u.id, u.name]));
}

function serialize(s: UserSession, opts: { currentSid?: string; names: Map<string, string>; withUserAgent?: boolean }) {
  return {
    id: s.id,
    deviceId: s.deviceId,
    deviceName: s.deviceName,
    platform: s.platform,
    model: s.model,
    osVersion: s.osVersion,
    appVersion: s.appVersion,
    ipAddress: s.ipAddress,
    ...(opts.withUserAgent ? { userAgent: s.userAgent } : {}),
    loginAt: s.loginAt,
    lastSeenAt: s.lastSeenAt,
    endedAt: s.endedAt,
    endReason: s.endReason,
    endedByName: s.endedById ? (opts.names.get(s.endedById) ?? null) : null,
    status: statusOf(s),
    current: !!opts.currentSid && s.id === opts.currentSid,
  };
}

/** Active sessions first, then recent history. */
async function sessionsForUser(userId: string, opts: { currentSid?: string; withUserAgent?: boolean; historyLimit: number }) {
  const [active, history] = await Promise.all([
    prisma.userSession.findMany({ where: { userId, endedAt: null, lastSeenAt: { gte: activeCutoff() } }, orderBy: { lastSeenAt: 'desc' } }),
    prisma.userSession.findMany({
      where: { userId, OR: [{ endedAt: { not: null } }, { lastSeenAt: { lt: activeCutoff() } }] },
      orderBy: { loginAt: 'desc' },
      take: opts.historyLimit,
    }),
  ]);
  const names = await namesFor([...active, ...history].map((s) => s.endedById));
  return {
    active: active.map((s) => serialize(s, { ...opts, names })),
    history: history.map((s) => serialize(s, { ...opts, names })),
  };
}

// ── Self ────────────────────────────────────────────────────────────────────

async function mySessions(actor: AuthUser) {
  return sessionsForUser(actor.id, { currentSid: actor.sid, historyLimit: 20 });
}

async function signOutMine(actor: AuthUser, sid: string) {
  if (sid === actor.sid) throw new AppError(400, 'CURRENT_SESSION', 'Use Log out to sign out of this device');
  const s = await prisma.userSession.findUnique({ where: { id: sid } });
  if (!s || s.userId !== actor.id) throw new NotFoundError('Session not found');
  await endSession(sid, SessionEndReason.SIGNED_OUT_BY_USER, actor.id);
  return { id: sid };
}

async function signOutMyOthers(actor: AuthUser) {
  const signedOut = await endSessionsWhere(
    { userId: actor.id, ...(actor.sid ? { id: { not: actor.sid } } : {}) },
    SessionEndReason.SIGNED_OUT_BY_USER,
    actor.id,
  );
  return { signedOut };
}

// ── Admin ───────────────────────────────────────────────────────────────────

const isCross = (actor: AuthUser) => CROSS_REGION_ROLES.includes(actor.role);

async function targetUser(actor: AuthUser, userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, regionId: true } });
  if (!user) throw new NotFoundError('User not found');
  if (!isCross(actor) && actor.regionId !== user.regionId) throw new ForbiddenError('Cannot view a user outside your own region');
  return user;
}

async function userSessions(actor: AuthUser, userId: string) {
  await targetUser(actor, userId);
  return sessionsForUser(userId, { withUserAgent: true, historyLimit: 50 });
}

async function adminSignOut(actor: AuthUser, userId: string, sid: string) {
  const user = await targetUser(actor, userId);
  const s = await prisma.userSession.findUnique({ where: { id: sid } });
  if (!s || s.userId !== userId) throw new NotFoundError('Session not found');
  if (await endSession(sid, SessionEndReason.SIGNED_OUT_BY_ADMIN, actor.id)) {
    await audit(prisma, { entityType: 'UserSession', entityId: sid, action: 'SIGN_OUT', actor, to: { userId: user.id, device: s.deviceName } });
  }
  return { id: sid };
}

async function adminSignOutAll(actor: AuthUser, userId: string) {
  const user = await targetUser(actor, userId);
  const count = await endSessionsWhere({ userId }, SessionEndReason.SIGNED_OUT_BY_ADMIN, actor.id);
  await audit(prisma, { entityType: 'UserSession', entityId: user.id, action: 'SIGN_OUT_ALL', actor, to: { userId: user.id, count } });
  return { signedOut: count };
}

export const activityQuery = z.object({
  userId: z.string().optional(),
  platform: z.nativeEnum(DevicePlatform).optional(),
  status: z.enum(['active', 'ended']).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

/** Company-wide login activity, newest first (region-scoped for Regional Admins). */
async function loginActivity(actor: AuthUser, q: z.infer<typeof activityQuery>) {
  const where: Prisma.UserSessionWhereInput = {
    AND: [
      isCross(actor) ? {} : { user: { regionId: actor.regionId } },
      q.userId ? { userId: q.userId } : {},
      q.platform ? { platform: q.platform } : {},
      q.status === 'active' ? { endedAt: null, lastSeenAt: { gte: activeCutoff() } } : {},
      q.status === 'ended' ? { OR: [{ endedAt: { not: null } }, { lastSeenAt: { lt: activeCutoff() } }] } : {},
      q.from ? { loginAt: { gte: new Date(`${q.from}T00:00:00+05:30`) } } : {},
      q.to ? { loginAt: { lt: new Date(new Date(`${q.to}T00:00:00+05:30`).getTime() + 86_400_000) } } : {},
      q.q
        ? {
            OR: [
              { user: { name: { contains: q.q, mode: 'insensitive' } } },
              { user: { email: { contains: q.q, mode: 'insensitive' } } },
              { deviceName: { contains: q.q, mode: 'insensitive' } },
              { deviceId: { contains: q.q, mode: 'insensitive' } },
            ],
          }
        : {},
    ],
  };
  const [rows, total] = await Promise.all([
    prisma.userSession.findMany({
      where,
      include: { user: { select: { id: true, name: true, email: true, role: true, region: { select: { name: true } } } } },
      orderBy: { loginAt: 'desc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.userSession.count({ where }),
  ]);
  const names = await namesFor(rows.map((r) => r.endedById));
  return {
    items: rows.map((r) => ({
      ...serialize(r, { names, withUserAgent: true }),
      user: { id: r.user.id, name: r.user.name, email: r.user.email, role: r.user.role, region: r.user.region.name },
    })),
    total,
    page: q.page,
    pageSize: q.pageSize,
    totalPages: Math.max(1, Math.ceil(total / q.pageSize)),
  };
}

// ── Routes ──────────────────────────────────────────────────────────────────

const actorOf = (req: Request) => {
  if (!req.user) throw new UnauthorizedError();
  return req.user;
};
const param = (req: Request, key: string) => z.string().min(1).parse(req.params[key]);
const manage = [requireAuth, requirePermission(PERMISSIONS.IDENTITY_USER_MANAGE)];

export const sessionRouter = Router();

/**
 * @openapi
 * /auth/me/sessions:
 *   get: { summary: 'Devices you are signed in on (active) and recent sign-ins (history)', tags: [Identity], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /auth/me/sessions/{id}/sign-out:
 *   post: { summary: 'Sign one of your other devices out', tags: [Identity], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /auth/me/sessions/sign-out-others:
 *   post: { summary: 'Sign out every device except this one', tags: [Identity], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /users/{id}/sessions:
 *   get: { summary: 'Admin: a user''s devices and sign-in history (identity.user.manage, region-scoped)', tags: [Identity], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /users/{id}/sessions/{sid}/sign-out:
 *   post: { summary: 'Admin: sign a user out of one device (applies on its next request)', tags: [Identity], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /users/{id}/sessions/sign-out-all:
 *   post: { summary: 'Admin: sign a user out of every device', tags: [Identity], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /sessions:
 *   get: { summary: 'Admin: company-wide login activity (filters userId, platform, status, from, to, q)', tags: [Identity], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 */
sessionRouter.get('/auth/me/sessions', requireAuth, asyncHandler(async (req, res) => ok(res, await mySessions(actorOf(req)))));
sessionRouter.post('/auth/me/sessions/sign-out-others', requireAuth, asyncHandler(async (req, res) => ok(res, await signOutMyOthers(actorOf(req)))));
sessionRouter.post('/auth/me/sessions/:id/sign-out', requireAuth, asyncHandler(async (req, res) => ok(res, await signOutMine(actorOf(req), param(req, 'id')))));
sessionRouter.get('/users/:id/sessions', ...manage, asyncHandler(async (req, res) => ok(res, await userSessions(actorOf(req), param(req, 'id')))));
sessionRouter.post('/users/:id/sessions/sign-out-all', ...manage, asyncHandler(async (req, res) => ok(res, await adminSignOutAll(actorOf(req), param(req, 'id')))));
sessionRouter.post('/users/:id/sessions/:sid/sign-out', ...manage, asyncHandler(async (req, res) => ok(res, await adminSignOut(actorOf(req), param(req, 'id'), param(req, 'sid')))));
sessionRouter.get(
  '/sessions',
  ...manage,
  validateQuery(activityQuery),
  asyncHandler(async (req, res) => ok(res, await loginActivity(actorOf(req), req.query as unknown as z.infer<typeof activityQuery>))),
);
