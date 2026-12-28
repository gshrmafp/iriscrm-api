import { env } from '../../config/env';
import { redis } from '../redis/client';

/**
 * Short-lived Redis cache for the checks every authenticated request makes
 * (user status, region active flag, session ended?, permissions).
 *
 * Correctness rule: every write path that changes one of these calls the
 * matching invalidate*() — so sign-outs, deactivations and permission changes
 * still apply on the very next request. The TTL only bounds staleness for
 * changes made outside the API (direct SQL, seed scripts).
 *
 * Redis only: when Redis is off or down nothing is cached and callers go to the
 * DB as before. All errors are swallowed — the cache can never fail a request.
 */
export interface CachedUser {
  status: string;
  regionId: string;
}
export interface CachedOverride {
  permissionKey: string;
  effect: 'GRANT' | 'DENY';
  expiresAt: string | null;
}

const PERM_TTL_S = 60;
const ttl = () => env.AUTH_CACHE_TTL_SECONDS;
const enabled = () => ttl() > 0;

const k = {
  user: (id: string) => `auth:u:${id}`,
  region: (id: string) => `auth:r:${id}`,
  session: (sid: string) => `auth:s:${sid}`,
  role: (role: string) => `perm:role:${role}`,
  overrides: (userId: string) => `perm:ovr:${userId}`,
};

async function get<T>(key: string): Promise<T | null> {
  if (!enabled()) return null;
  const c = redis();
  if (!c) return null;
  try {
    const v = await c.get(key);
    return v === null ? null : (JSON.parse(v) as T);
  } catch {
    return null;
  }
}

async function set(key: string, value: unknown, seconds: number): Promise<void> {
  if (!enabled()) return;
  const c = redis();
  if (!c) return;
  try {
    await c.set(key, JSON.stringify(value), 'EX', seconds);
  } catch {
    // best effort
  }
}

async function del(...keys: string[]): Promise<void> {
  if (!enabled()) return;
  const c = redis();
  if (!c || keys.length === 0) return;
  try {
    await c.del(...keys);
  } catch {
    // best effort — the TTL still bounds staleness
  }
}

export const authCache = {
  getUser: (id: string) => get<CachedUser>(k.user(id)),
  setUser: (id: string, u: CachedUser) => set(k.user(id), u, ttl()),
  getRegionActive: (id: string) => get<boolean>(k.region(id)),
  setRegionActive: (id: string, active: boolean) => set(k.region(id), active, ttl()),
  getSessionEnded: (sid: string) => get<boolean>(k.session(sid)),
  setSessionEnded: (sid: string, ended: boolean) => set(k.session(sid), ended, ttl()),
  getRolePermissions: (role: string) => get<string[]>(k.role(role)),
  setRolePermissions: (role: string, keys: string[]) => set(k.role(role), keys, PERM_TTL_S),
  getOverrides: (userId: string) => get<CachedOverride[]>(k.overrides(userId)),
  setOverrides: (userId: string, o: CachedOverride[]) => set(k.overrides(userId), o, PERM_TTL_S),
};

/** Status, region or password changed (or user deleted). */
export const invalidateUser = (id: string) => del(k.user(id), k.overrides(id));
/** Region activated/deactivated — one key covers every user in it. */
export const invalidateRegion = (id: string) => del(k.region(id));
/** Per-user permission overrides changed. */
export const invalidateOverrides = (userId: string) => del(k.overrides(userId));
/** Role defaults changed (seed / future matrix editing). */
export const invalidateRole = (role: string) => del(k.role(role));
/**
 * Sessions ended: record "ended" rather than deleting, so even a request racing
 * the DB write is refused. Kept a little longer than the normal TTL.
 */
export async function markSessionsEnded(sids: string[]): Promise<void> {
  if (sids.length === 0 || !enabled()) return;
  const c = redis();
  if (!c) return;
  try {
    const m = c.multi();
    for (const sid of sids) m.set(k.session(sid), 'true', 'EX', Math.max(ttl(), 60));
    await m.exec();
  } catch {
    // best effort
  }
}
