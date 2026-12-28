import { PermissionEffect, Prisma, Role, UserStatus } from '@prisma/client';
import { prisma } from '../../core/db/prisma';
import { invalidateOverrides, invalidateRegion, invalidateUser } from '../../core/cache/authCache';
import { CreateUserInput, ListUsersQuery, UpdateUserInput } from './dto';

export const identityRepository = {
  /** Role-default permission keys as stored in RolePermission (all roles, or one). */
  listRolePermissions(role?: Role) {
    return prisma.rolePermission.findMany({
      where: role ? { role } : undefined,
      select: { role: true, permissionKey: true },
    });
  },

  findUserByEmail(email: string) {
    return prisma.user.findUnique({ where: { email } });
  },

  findUserById(id: string) {
    return prisma.user.findUnique({ where: { id } });
  },

  findUserWithRegion(id: string) {
    return prisma.user.findUnique({
      where: { id },
      include: { region: { select: { code: true, name: true } } },
    });
  },

  createUser(input: CreateUserInput & { id: string, passwordHash: string }) {
    return prisma.user.create({
      data: {
        id: input.id,
        name: input.name,
        email: input.email,
        passwordHash: input.passwordHash,
        role: input.role,
        regionId: input.regionId,
        reportingToId: input.reportingToId,
        // Every user is also an employee (HRMS links them 1:1).
        employee: { create: { joiningDate: new Date() } },
      },
    });
  },

  // Unpaginated — backs the /users/directory teammate-lookup endpoint
  // (mentions, assignment pickers), which only ever wants active users.
  listUsers(where: { regionId?: string; status?: 'ACTIVE' | 'INACTIVE' }) {
    return prisma.user.findMany({
      where: { ...where, status: 'ACTIVE' },
      select: { id: true, name: true, email: true, role: true, regionId: true, status: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
  },

  async listUsersPaginated(scopeWhere: { regionId?: string }, filters: ListUsersQuery) {
    const { page, pageSize, sortBy, sortOrder, role, regionId, status, search } = filters;

    const where: Prisma.UserWhereInput = { ...scopeWhere };
    if (role) where.role = role;
    // scopeWhere.regionId means the caller is restricted to their own region —
    // the regionId filter must not be able to widen that back out.
    if (regionId && !scopeWhere.regionId) where.regionId = regionId;
    if (status) where.status = status;
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
      ];
    }

    const skip = (page - 1) * pageSize;
    const [items, total] = await Promise.all([
      prisma.user.findMany({
        where,
        select: { id: true, name: true, email: true, role: true, regionId: true, status: true, createdAt: true },
        // A secondary tiebreaker keeps pagination deterministic: bulk-seeded
        // rows can share the exact same createdAt, and without a unique
        // secondary key, row order across identical requests isn't guaranteed.
        orderBy: [{ [sortBy]: sortOrder }, { id: 'asc' }],
        skip,
        take: pageSize,
      }),
      prisma.user.count({ where }),
    ]);

    return { items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
  },

  async listDirectReportIds(managerId: string) {
    const rows = await prisma.user.findMany({ where: { reportingToId: managerId }, select: { id: true } });
    return rows.map((r) => r.id);
  },

  listOverridesForUser(userId: string) {
    return prisma.userPermissionOverride.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });
  },

  // Writes below clear the auth cache (core/cache/authCache.ts) so requireAuth and
  // permission checks see the change on the very next request.
  async upsertOverride(params: {
    userId: string;
    permissionKey: string;
    effect: PermissionEffect;
    grantedById: string;
    reason?: string;
    expiresAt?: Date;
  }) {
    const row = await prisma.userPermissionOverride.upsert({
      where: { userId_permissionKey: { userId: params.userId, permissionKey: params.permissionKey } },
      create: params,
      update: {
        effect: params.effect,
        grantedById: params.grantedById,
        reason: params.reason,
        expiresAt: params.expiresAt,
      },
    });
    await invalidateOverrides(params.userId);
    return row;
  },

  async deleteOverride(userId: string, permissionKey: string) {
    const row = await prisma.userPermissionOverride.delete({
      where: { userId_permissionKey: { userId, permissionKey } },
    });
    await invalidateOverrides(userId);
    return row;
  },

  findRegionById(id: string) {
    return prisma.region.findUnique({ where: { id } });
  },

  listRegions() {
    return prisma.region.findMany({ orderBy: { code: 'asc' } });
  },

  createRegion(input: { code: string; name: string }) {
    return prisma.region.create({ data: input });
  },

  async updateRegion(id: string, data: { active: boolean }) {
    const region = await prisma.region.update({ where: { id }, data });
    await invalidateRegion(id);
    return region;
  },

  async updateUserStatus(id: string, status: UserStatus) {
    const user = await prisma.user.update({ where: { id }, data: { status } });
    await invalidateUser(id);
    return user;
  },

  async updateUser(id: string, data: UpdateUserInput) {
    const user = await prisma.user.update({ where: { id }, data });
    await invalidateUser(id);
    return user;
  },

  async updateUserPassword(id: string, passwordHash: string) {
    const user = await prisma.user.update({ where: { id }, data: { passwordHash } });
    await invalidateUser(id);
    return user;
  },
};

export type IdentityRole = Role;
