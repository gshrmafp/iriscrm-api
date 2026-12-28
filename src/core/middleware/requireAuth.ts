import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { Role } from '@prisma/client';
import { env } from '../../config/env';
import { prisma } from '../db/prisma';
import { AccountInactiveError, RegionInactiveError, UnauthorizedError } from '../errors/AppError';
import { CROSS_REGION_ROLES } from '../../config/permissions';
import { SessionEndedError } from '../errors/SessionEndedError';
import { authCache, CachedUser } from '../cache/authCache';
import { asyncHandler } from '../http/asyncHandler';
import './types';

export interface AccessTokenPayload {
  sub: string;
  role: Role;
  regionId: string;
  sid?: string;
}

async function loadUser(id: string): Promise<CachedUser | null> {
  const cached = await authCache.getUser(id);
  if (cached) return cached;
  const u = await prisma.user.findUnique({ where: { id }, select: { status: true, regionId: true } });
  if (u) await authCache.setUser(id, u);
  return u;
}

async function regionActive(regionId: string): Promise<boolean> {
  const cached = await authCache.getRegionActive(regionId);
  if (cached !== null) return cached;
  const r = await prisma.region.findUnique({ where: { id: regionId }, select: { active: true } });
  const active = !!r?.active;
  await authCache.setRegionActive(regionId, active);
  return active;
}

async function sessionEnded(sid: string, userId: string): Promise<boolean> {
  const cached = await authCache.getSessionEnded(sid);
  if (cached !== null) return cached;
  const s = await prisma.userSession.findUnique({ where: { id: sid }, select: { endedAt: true, userId: true } });
  const ended = !s || !!s.endedAt || s.userId !== userId;
  await authCache.setSessionEnded(sid, ended);
  return ended;
}

// Re-checks the user's live status and their region's active flag against
// the DB on every request (not just at login/refresh) — a JWT alone can't
// reflect an account or region being deactivated mid-session, and this app
// has no push/session-revocation channel, so a per-request DB check is what
// makes deactivation take effect on the very next call instead of only once
// the (short-lived) access token naturally expires. Super Admins are exempt
// from the region check — otherwise deactivating the region a Super Admin
// happens to belong to could lock out the only role able to reactivate it.
export const requireAuth = asyncHandler(async (req: Request, _res: Response, next: NextFunction) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw new UnauthorizedError('Missing bearer token');
  }

  const token = header.slice('Bearer '.length);

  let payload: AccessTokenPayload;
  try {
    payload = jwt.verify(token, env.JWT_ACCESS_SECRET) as AccessTokenPayload;
  } catch {
    throw new UnauthorizedError('Invalid or expired token');
  }

  // Cached in Redis for a few seconds when available (core/cache/authCache.ts);
  // every sign-out / status / region change clears its entry, so this stays a
  // live check — just without 1 DB query per request.
  const user = await loadUser(payload.sub);
  if (!user || user.status !== 'ACTIVE') {
    throw new AccountInactiveError();
  }
  if (!CROSS_REGION_ROLES.includes(payload.role) && !(await regionActive(user.regionId))) {
    throw new RegionInactiveError();
  }

  // A device signed out by an admin (or the user) stops on its next request.
  if (payload.sid && (await sessionEnded(payload.sid, payload.sub))) {
    throw new SessionEndedError();
  }

  req.user = { id: payload.sub, role: payload.role, regionId: payload.regionId, sid: payload.sid };
  next();
});
