import argon2 from 'argon2';
import jwt from 'jsonwebtoken';
import { Role } from '@prisma/client';
import { env } from '../../config/env';
import { UnauthorizedError, ConflictError, NotFoundError, ForbiddenError } from '../../core/errors/AppError';
import { getEffectivePermissions } from '../../core/rbac/effectivePermissions';
import { AuthUser } from '../../core/middleware/types';
import { generateId } from '../../core/utils/idGenerator';
import { ROLE_DEFAULT_PERMISSIONS, CROSS_REGION_ROLES, PERMISSIONS } from '../../config/permissions';
import { identityRepository } from './repository';
import { loginGuard } from './loginGuard';
import { RequestContext, assertLegacyTokenAllowed, endSession, startSession, touchSession } from './sessions';
import {
  ChangePasswordInput,
  CreateRegionInput,
  CreateUserInput,
  ListUsersQuery,
  LoginInput,
  PermissionOverrideInput,
  ResetUserPasswordInput,
  UpdateMyProfileInput,
  UpdateRegionInput,
  UpdateUserInput,
  UpdateUserStatusInput,
} from './dto';

/**
 * Role defaults per role, read the same way getEffectivePermissions() does:
 * RolePermission rows from the DB, or the in-code defaults for a role with no rows.
 */
async function roleDefaultsByRole(): Promise<Record<Role, string[]>> {
  const rows = await identityRepository.listRolePermissions();
  const out = {} as Record<Role, string[]>;
  for (const role of Object.values(Role)) {
    const stored = rows.filter((r) => r.role === role).map((r) => r.permissionKey);
    out[role] = stored.length ? stored : [...(ROLE_DEFAULT_PERMISSIONS[role] ?? [])];
  }
  return out;
}

// Both tokens carry the login session id (`sid`) so a device can be signed out.
function signAccessToken(user: { id: string; role: Role; regionId: string }, sid: string) {
  const options: jwt.SignOptions = { expiresIn: env.JWT_ACCESS_TTL as jwt.SignOptions['expiresIn'] };
  return jwt.sign({ sub: user.id, role: user.role, regionId: user.regionId, sid }, env.JWT_ACCESS_SECRET, options);
}

function signRefreshToken(user: { id: string }, sid: string) {
  const options: jwt.SignOptions = { expiresIn: env.JWT_REFRESH_TTL as jwt.SignOptions['expiresIn'] };
  return jwt.sign({ sub: user.id, sid }, env.JWT_REFRESH_SECRET, options);
}

interface RefreshPayload {
  sub: string;
  sid?: string;
  iat?: number;
}

export const identityService = {
  async login(input: LoginInput, ctx: RequestContext = {}) {
    await loginGuard.assertNotLocked(input.email, ctx.ip);

    const user = await identityRepository.findUserByEmail(input.email);
    const passwordOk = !!user && user.status === 'ACTIVE' && (await argon2.verify(user.passwordHash, input.password));
    if (!user || !passwordOk) {
      await loginGuard.recordFailure(input.email, ctx.ip);
      throw new UnauthorizedError('Invalid credentials');
    }
    await loginGuard.recordSuccess(input.email);

    const session = await startSession(user.id, input.device, ctx);
    return {
      accessToken: signAccessToken(user, session.id),
      refreshToken: signRefreshToken(user, session.id),
      user: { id: user.id, name: user.name, email: user.email, role: user.role, regionId: user.regionId },
    };
  },

  // Ends this device's session. Always succeeds: logging out twice, or with an
  // expired token, still leaves the device logged out.
  async logout(refreshToken: string) {
    try {
      const payload = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET, { ignoreExpiration: true }) as RefreshPayload;
      if (payload.sid) await endSession(payload.sid, 'LOGOUT');
    } catch {
      // A malformed token has no session to end.
    }
    return { loggedOut: true };
  },

  async getMe(actorId: string) {
    const user = await identityRepository.findUserWithRegion(actorId);
    if (!user) throw new NotFoundError('User not found');
    const { passwordHash: _omit, ...safeUser } = user;
    return safeUser;
  },

  async updateMe(actorId: string, input: UpdateMyProfileInput) {
    const user = await identityRepository.findUserById(actorId);
    if (!user) throw new NotFoundError('User not found');

    if (input.email && input.email !== user.email) {
      const existing = await identityRepository.findUserByEmail(input.email);
      if (existing && existing.id !== actorId) throw new ConflictError('Email already in use');
    }

    const updated = await identityRepository.updateUser(actorId, input);
    const { passwordHash: _omit, ...safeUser } = updated;
    return safeUser;
  },

  async changePassword(actorId: string, input: ChangePasswordInput) {
    const user = await identityRepository.findUserById(actorId);
    if (!user) throw new NotFoundError('User not found');

    await loginGuard.assertChangePasswordAllowed(actorId);
    const passwordOk = await argon2.verify(user.passwordHash, input.currentPassword);
    if (!passwordOk) {
      await loginGuard.recordChangePasswordFailure(actorId);
      throw new UnauthorizedError('Current password is incorrect');
    }

    const newHash = await argon2.hash(input.newPassword);
    await identityRepository.updateUserPassword(actorId, newHash);
    return { message: 'Password changed successfully' };
  },

  async refresh(refreshToken: string, ctx: RequestContext = {}) {
    let payload: RefreshPayload;
    try {
      payload = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET) as RefreshPayload;
    } catch {
      throw new UnauthorizedError('Invalid or expired refresh token');
    }

    const user = await identityRepository.findUserById(payload.sub);
    if (!user || user.status !== 'ACTIVE') throw new UnauthorizedError('User no longer active');

    if (payload.sid) {
      await touchSession(payload.sid, user.id, ctx);
      return { accessToken: signAccessToken(user, payload.sid) };
    }
    // A token from before session tracking: start tracking this device now and
    // hand back a refresh token that carries the new session id.
    await assertLegacyTokenAllowed(user.id, payload.iat);
    const session = await startSession(user.id, undefined, ctx);
    return { accessToken: signAccessToken(user, session.id), refreshToken: signRefreshToken(user, session.id) };
  },

  // Admin (Super Admin, or Regional Admin within own region) creates a user.
  async createUser(actor: AuthUser, input: CreateUserInput) {
    const region = await identityRepository.findRegionById(input.regionId);
    if (!region) throw new NotFoundError('Region not found');

    if (!CROSS_REGION_ROLES.includes(actor.role) && actor.regionId !== input.regionId) {
      throw new ForbiddenError('Cannot create a user outside your own region');
    }

    const existing = await identityRepository.findUserByEmail(input.email);
    if (existing) throw new ConflictError('Email already in use');

    const passwordHash = await argon2.hash(input.password);
    const id = await generateId('USER');
    const user = await identityRepository.createUser({ ...input, id, passwordHash });
    const { passwordHash: _omit, ...safeUser } = user;
    return safeUser;
  },

  async listRegions() {
    return identityRepository.listRegions();
  },

  async createRegion(input: CreateRegionInput) {
    const existing = await identityRepository.listRegions();
    if (existing.some((r) => r.code === input.code)) throw new ConflictError('Region code already exists');
    return identityRepository.createRegion(input);
  },

  async updateRegion(id: string, input: UpdateRegionInput) {
    const region = await identityRepository.findRegionById(id);
    if (!region) throw new NotFoundError('Region not found');
    return identityRepository.updateRegion(id, input);
  },

  async listUsers(actor: AuthUser, filters: ListUsersQuery) {
    const where = CROSS_REGION_ROLES.includes(actor.role) ? {} : { regionId: actor.regionId };
    return identityRepository.listUsersPaginated(where, filters);
  },

  // Minimal read-only directory (id/name/email/role, region-scoped) for
  // teammate lookup — @mentions, assignment pickers, timeline name display.
  // Unlike listUsers() above, this needs no IDENTITY_USER_MANAGE permission:
  // every authenticated user may look up their own region's people, they just
  // can't manage them.
  async listUserDirectory(actor: AuthUser) {
    const where = CROSS_REGION_ROLES.includes(actor.role) ? {} : { regionId: actor.regionId };
    return identityRepository.listUsers(where);
  },

  async getEffectivePermissions(userId: string) {
    const user = await identityRepository.findUserById(userId);
    if (!user) throw new NotFoundError('User not found');
    const effective = await getEffectivePermissions(user.id, user.role);
    const overrides = await identityRepository.listOverridesForUser(user.id);
    // Same source as the effective set (DB first, code fallback), so "back to role
    // default" decisions on the client always match what the server computes.
    const roleDefaults = (await roleDefaultsByRole())[user.role];
    return { role: user.role, roleDefaults, effectivePermissions: [...effective], overrides };
  },

  // Read-only reference for Super Admin: every permission key and which roles
  // hold it by default.
  async getPermissionMatrix() {
    const byRole = await roleDefaultsByRole();
    const roles = Object.values(Role);
    const known = new Set<string>(Object.values(PERMISSIONS));
    // Include any key stored for a role that the code no longer declares, so drift is visible.
    for (const keys of Object.values(byRole)) for (const k of keys) known.add(k);
    const keys = [...known].sort().map((key) => ({
      key,
      roles: roles.filter((role) => byRole[role].includes(key)),
    }));
    return { roles, keys };
  },

  // Feature-level permission override: admin grants or revokes ONE permission for
  // ONE user, independent of their role defaults. Regional Admin may only manage
  // users within their own region; Super Admin may manage anyone.
  async setPermissionOverride(actor: AuthUser, targetUserId: string, input: PermissionOverrideInput) {
    const target = await identityRepository.findUserById(targetUserId);
    if (!target) throw new NotFoundError('User not found');

    if (!CROSS_REGION_ROLES.includes(actor.role) && actor.regionId !== target.regionId) {
      throw new ForbiddenError('Cannot manage permissions for a user outside your own region');
    }

    return identityRepository.upsertOverride({
      userId: targetUserId,
      permissionKey: input.permissionKey,
      effect: input.effect,
      grantedById: actor.id,
      reason: input.reason,
      expiresAt: input.expiresAt,
    });
  },

  async removePermissionOverride(actor: AuthUser, targetUserId: string, permissionKey: string) {
    const target = await identityRepository.findUserById(targetUserId);
    if (!target) throw new NotFoundError('User not found');

    if (!CROSS_REGION_ROLES.includes(actor.role) && actor.regionId !== target.regionId) {
      throw new ForbiddenError('Cannot manage permissions for a user outside your own region');
    }

    await identityRepository.deleteOverride(targetUserId, permissionKey);
  },

  // Activate/deactivate a user. Regional Admin may only manage users within
  // their own region; Super Admin may manage anyone. A user may never
  // deactivate themselves — that would lock them out with no way back in.
  async updateUserStatus(actor: AuthUser, targetUserId: string, input: UpdateUserStatusInput) {
    const target = await identityRepository.findUserById(targetUserId);
    if (!target) throw new NotFoundError('User not found');

    if (!CROSS_REGION_ROLES.includes(actor.role) && actor.regionId !== target.regionId) {
      throw new ForbiddenError('Cannot manage a user outside your own region');
    }
    if (target.id === actor.id) {
      throw new ForbiddenError('You cannot change your own account status');
    }

    const updated = await identityRepository.updateUserStatus(targetUserId, input.status);
    const { passwordHash: _omit, ...safeUser } = updated;
    return safeUser;
  },

  // Super Admin sets a new password for another user. Passwords are argon2
  // hashed, so the existing one can never be read back — this only overwrites
  // it. Self is excluded so changing your own password still goes through
  // /auth/change-password and its current-password check.
  async resetUserPassword(actor: AuthUser, targetUserId: string, input: ResetUserPasswordInput) {
    if (actor.role !== Role.SUPER_ADMIN) {
      throw new ForbiddenError('Only a Super Admin can reset another user\'s password');
    }
    if (targetUserId === actor.id) {
      throw new ForbiddenError('Use change password to update your own password');
    }
    const target = await identityRepository.findUserById(targetUserId);
    if (!target) throw new NotFoundError('User not found');

    const newHash = await argon2.hash(input.newPassword);
    await identityRepository.updateUserPassword(targetUserId, newHash);
    // The admin reset is also the way to lift a failed-sign-in lockout.
    await loginGuard.clear(target.email);
    return { message: 'Password updated successfully' };
  },

  // Regional Admin may only view users within their own region; Super Admin
  // may view anyone.
  async getUser(actor: AuthUser, targetUserId: string) {
    const target = await identityRepository.findUserById(targetUserId);
    if (!target) throw new NotFoundError('User not found');
    if (!CROSS_REGION_ROLES.includes(actor.role) && actor.regionId !== target.regionId) {
      throw new ForbiddenError('Cannot view a user outside your own region');
    }
    const { passwordHash: _omit, ...safeUser } = target;
    return safeUser;
  },

  // Edit a user's profile fields. Same region-scoping as updateUserStatus;
  // moving a user to a *different* region additionally requires a
  // cross-region role (mirrors createUser's region restriction). Status is
  // deliberately not editable here — see updateUserStatus.
  async updateUser(actor: AuthUser, targetUserId: string, input: UpdateUserInput) {
    const target = await identityRepository.findUserById(targetUserId);
    if (!target) throw new NotFoundError('User not found');

    if (!CROSS_REGION_ROLES.includes(actor.role) && actor.regionId !== target.regionId) {
      throw new ForbiddenError('Cannot manage a user outside your own region');
    }

    if (input.regionId && input.regionId !== target.regionId) {
      if (!CROSS_REGION_ROLES.includes(actor.role)) {
        throw new ForbiddenError('Only an Admin can move a user to another region');
      }
      const region = await identityRepository.findRegionById(input.regionId);
      if (!region) throw new NotFoundError('Region not found');
    }

    if (input.email && input.email !== target.email) {
      const existing = await identityRepository.findUserByEmail(input.email);
      if (existing && existing.id !== targetUserId) throw new ConflictError('Email already in use');
    }

    const updated = await identityRepository.updateUser(targetUserId, input);
    const { passwordHash: _omit, ...safeUser } = updated;
    return safeUser;
  },
};
