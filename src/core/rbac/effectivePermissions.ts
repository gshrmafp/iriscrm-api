import { PermissionEffect, Role } from '@prisma/client';
import { prisma } from '../db/prisma';
import { ROLE_DEFAULT_PERMISSIONS } from '../../config/permissions';
import { authCache, CachedOverride } from '../cache/authCache';

// Both cached briefly in Redis (when available); override writes clear their entry.
async function rolePermissionKeys(role: Role): Promise<string[]> {
  const cached = await authCache.getRolePermissions(role);
  if (cached) return cached;
  const rows = await prisma.rolePermission.findMany({ where: { role }, select: { permissionKey: true } });
  const keys = rows.map((r) => r.permissionKey);
  await authCache.setRolePermissions(role, keys);
  return keys;
}

async function userOverrides(userId: string): Promise<CachedOverride[]> {
  const cached = await authCache.getOverrides(userId);
  if (cached) return cached;
  const rows = await prisma.userPermissionOverride.findMany({
    where: { userId, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    select: { permissionKey: true, effect: true, expiresAt: true },
  });
  const list = rows.map((r) => ({ permissionKey: r.permissionKey, effect: r.effect, expiresAt: r.expiresAt?.toISOString() ?? null }));
  await authCache.setOverrides(userId, list);
  return list;
}

/**
 * Resolves the effective permission set for a user:
 *   effective = roleDefaults(role)  →  minus DENY overrides  →  plus GRANT overrides
 *
 * DENY always beats a role default (admin can revoke one permission from one user
 * without touching their role). GRANT always beats absence (admin can hand a single
 * user an extra capability their role doesn't normally have). Expired overrides are
 * ignored. Role defaults come from RolePermission (DB, seeded from ROLE_DEFAULT_PERMISSIONS)
 * so they can be tuned per-deployment without a code change.
 */
export async function getEffectivePermissions(userId: string, role: Role): Promise<Set<string>> {
  const [roleKeys, overrides] = await Promise.all([rolePermissionKeys(role), userOverrides(userId)]);
  const now = Date.now();

  const effective = new Set(roleKeys);

  // Fall back to the in-code defaults if RolePermission hasn't been seeded yet.
  if (effective.size === 0) {
    for (const key of ROLE_DEFAULT_PERMISSIONS[role] ?? []) effective.add(key);
  }

  // Expiry is checked here, not in the query, so a cached list stays exact.
  for (const override of overrides) {
    if (override.expiresAt && new Date(override.expiresAt).getTime() <= now) continue;
    if (override.effect === PermissionEffect.DENY) effective.delete(override.permissionKey);
    else effective.add(override.permissionKey);
  }

  return effective;
}

export async function hasPermission(userId: string, role: Role, permissionKey: string): Promise<boolean> {
  const effective = await getEffectivePermissions(userId, role);
  return effective.has(permissionKey);
}
