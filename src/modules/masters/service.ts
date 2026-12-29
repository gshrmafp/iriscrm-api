import { Prisma, VehicleType } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../core/db/prisma';
import { AuthUser } from '../../core/middleware/types';
import { BadRequestError, ConflictError, NotFoundError } from '../../core/errors/AppError';
import { text } from '../../core/validation/fields';
import { audit } from '../hrms/_shared/audit';
import { isoDate, todayInHrTimezone } from '../hrms/_shared/time';

// ── Simple name lists: banks, units, brands ─────────────────────────────────
// Deactivate instead of delete once something uses an entry; unused entries
// can be deleted outright.

export const SIMPLE_MASTERS = ['banks', 'units', 'brands'] as const;
export type SimpleMasterKind = (typeof SIMPLE_MASTERS)[number];

const LABEL: Record<SimpleMasterKind, string> = { banks: 'Bank', units: 'Unit', brands: 'Brand' };

export const createSimpleSchema = z.object({ name: text(80, 1) });
export const updateSimpleSchema = z.object({ name: text(80, 1).optional(), active: z.boolean().optional() });
export const listSimpleQuerySchema = z.object({ includeInactive: z.enum(['true', 'false']).optional().transform((v) => v === 'true') });

interface SimpleRow { id: string; name: string; active: boolean; createdAt: Date; updatedAt: Date }

// One small adapter per table keeps the service generic without `any`.
const tables: Record<
  SimpleMasterKind,
  {
    list(where: { active?: boolean }): Promise<(SimpleRow & { usage: number })[]>;
    find(id: string): Promise<(SimpleRow & { usage: number }) | null>;
    findByName(name: string): Promise<SimpleRow | null>;
    create(name: string): Promise<SimpleRow>;
    update(id: string, data: { name?: string; active?: boolean }): Promise<SimpleRow>;
    delete(id: string): Promise<unknown>;
  }
> = {
  banks: {
    list: async (where) => (await prisma.bank.findMany({ where, orderBy: { name: 'asc' }, include: { _count: { select: { statutories: true } } } })).map(({ _count, ...r }) => ({ ...r, usage: _count.statutories })),
    find: async (id) => {
      const r = await prisma.bank.findUnique({ where: { id }, include: { _count: { select: { statutories: true } } } });
      return r ? { ...r, usage: r._count.statutories } : null;
    },
    findByName: (name) => prisma.bank.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } }),
    create: (name) => prisma.bank.create({ data: { name } }),
    update: (id, data) => prisma.bank.update({ where: { id }, data }),
    delete: (id) => prisma.bank.delete({ where: { id } }),
  },
  units: {
    list: async (where) => (await prisma.unit.findMany({ where, orderBy: { name: 'asc' }, include: { _count: { select: { catalogItems: true } } } })).map(({ _count, ...r }) => ({ ...r, usage: _count.catalogItems })),
    find: async (id) => {
      const r = await prisma.unit.findUnique({ where: { id }, include: { _count: { select: { catalogItems: true } } } });
      return r ? { ...r, usage: r._count.catalogItems } : null;
    },
    findByName: (name) => prisma.unit.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } }),
    create: (name) => prisma.unit.create({ data: { name } }),
    update: (id, data) => prisma.unit.update({ where: { id }, data }),
    delete: (id) => prisma.unit.delete({ where: { id } }),
  },
  brands: {
    list: async (where) => (await prisma.brand.findMany({ where, orderBy: { name: 'asc' }, include: { _count: { select: { catalogItems: true } } } })).map(({ _count, ...r }) => ({ ...r, usage: _count.catalogItems })),
    find: async (id) => {
      const r = await prisma.brand.findUnique({ where: { id }, include: { _count: { select: { catalogItems: true } } } });
      return r ? { ...r, usage: r._count.catalogItems } : null;
    },
    findByName: (name) => prisma.brand.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } }),
    create: (name) => prisma.brand.create({ data: { name } }),
    update: (id, data) => prisma.brand.update({ where: { id }, data }),
    delete: (id) => prisma.brand.delete({ where: { id } }),
  },
};

export const simpleMasterService = {
  list(kind: SimpleMasterKind, includeInactive: boolean) {
    return tables[kind].list(includeInactive ? {} : { active: true });
  },

  async create(actor: AuthUser, kind: SimpleMasterKind, name: string) {
    if (await tables[kind].findByName(name)) throw new ConflictError(`${LABEL[kind]} "${name}" already exists`);
    const row = await tables[kind].create(name);
    await audit(prisma, { entityType: LABEL[kind], entityId: row.id, action: 'CREATE', actor, to: { name } });
    return { ...row, usage: 0 };
  },

  async update(actor: AuthUser, kind: SimpleMasterKind, id: string, input: { name?: string; active?: boolean }) {
    const existing = await tables[kind].find(id);
    if (!existing) throw new NotFoundError(`${LABEL[kind]} not found`);
    if (input.name && input.name.toLowerCase() !== existing.name.toLowerCase()) {
      const clash = await tables[kind].findByName(input.name);
      if (clash && clash.id !== id) throw new ConflictError(`${LABEL[kind]} "${input.name}" already exists`);
    }
    const row = await tables[kind].update(id, input);
    await audit(prisma, { entityType: LABEL[kind], entityId: id, action: 'UPDATE', actor, from: { name: existing.name, active: existing.active }, to: input });
    return { ...row, usage: existing.usage };
  },

  async remove(actor: AuthUser, kind: SimpleMasterKind, id: string) {
    const existing = await tables[kind].find(id);
    if (!existing) throw new NotFoundError(`${LABEL[kind]} not found`);
    const inUse = (n: number) =>
      new ConflictError(`${existing.name} is used by ${n} record${n === 1 ? '' : 's'}, so it can't be deleted. Mark it inactive instead.`, {
        code: 'MASTER_IN_USE',
        usage: n,
      });
    if (existing.usage > 0) throw inUse(existing.usage);
    try {
      await tables[kind].delete(id);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') throw inUse(1);
      throw error;
    }
    await audit(prisma, { entityType: LABEL[kind], entityId: id, action: 'DELETE', actor, from: { name: existing.name } });
    return { id };
  },
};

// ── Employee groups ─────────────────────────────────────────────────────────

export const createGroupSchema = z.object({ name: text(80, 2), description: text(300).nullable().optional() });
export const updateGroupSchema = z.object({ name: text(80, 2).optional(), description: text(300).nullable().optional(), active: z.boolean().optional() });
export const setMembersSchema = z.object({ employeeIds: z.array(z.string().min(1)).max(1000) });

const memberSelect = {
  employee: {
    select: {
      id: true,
      userId: true,
      lifecycleStatus: true,
      user: { select: { name: true, email: true } },
      designation: { select: { name: true } },
      department: { select: { name: true } },
    },
  },
} as const;

export const groupService = {
  async list(includeInactive: boolean) {
    const rows = await prisma.employeeGroup.findMany({
      where: includeInactive ? {} : { active: true },
      orderBy: { name: 'asc' },
      include: { _count: { select: { members: true } } },
    });
    return rows.map(({ _count, ...g }) => ({ ...g, memberCount: _count.members }));
  },

  async get(id: string) {
    const group = await prisma.employeeGroup.findUnique({
      where: { id },
      include: { members: { select: memberSelect, orderBy: { employee: { user: { name: 'asc' } } } } },
    });
    if (!group) throw new NotFoundError('Group not found');
    return { ...group, members: group.members.map((m) => m.employee) };
  },

  async create(actor: AuthUser, input: z.infer<typeof createGroupSchema>) {
    if (await prisma.employeeGroup.findFirst({ where: { name: { equals: input.name, mode: 'insensitive' } } })) {
      throw new ConflictError(`A group called "${input.name}" already exists`);
    }
    const group = await prisma.employeeGroup.create({ data: { name: input.name, description: input.description ?? null, createdById: actor.id } });
    await audit(prisma, { entityType: 'EmployeeGroup', entityId: group.id, action: 'CREATE', actor, to: { name: input.name } });
    return { ...group, memberCount: 0 };
  },

  async update(actor: AuthUser, id: string, input: z.infer<typeof updateGroupSchema>) {
    const existing = await prisma.employeeGroup.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Group not found');
    if (input.name && input.name.toLowerCase() !== existing.name.toLowerCase()) {
      const clash = await prisma.employeeGroup.findFirst({ where: { name: { equals: input.name, mode: 'insensitive' }, id: { not: id } } });
      if (clash) throw new ConflictError(`A group called "${input.name}" already exists`);
    }
    const group = await prisma.employeeGroup.update({ where: { id }, data: input, include: { _count: { select: { members: true } } } });
    await audit(prisma, { entityType: 'EmployeeGroup', entityId: id, action: 'UPDATE', actor, to: input });
    const { _count, ...rest } = group;
    return { ...rest, memberCount: _count.members };
  },

  async setMembers(actor: AuthUser, id: string, employeeIds: string[]) {
    const group = await prisma.employeeGroup.findUnique({ where: { id } });
    if (!group) throw new NotFoundError('Group not found');
    const ids = [...new Set(employeeIds)];
    const found = await prisma.employee.count({ where: { id: { in: ids } } });
    if (found !== ids.length) throw new BadRequestError('One of the employees was not found');
    await prisma.$transaction(async (tx) => {
      await tx.employeeGroupMember.deleteMany({ where: { groupId: id, employeeId: { notIn: ids } } });
      await tx.employeeGroupMember.createMany({ data: ids.map((employeeId) => ({ groupId: id, employeeId })), skipDuplicates: true });
      await audit(tx, { entityType: 'EmployeeGroup', entityId: id, action: 'MEMBERS_UPDATE', actor, to: { count: ids.length } });
    });
    return this.get(id);
  },

  // Only empty groups can be deleted; otherwise deactivate.
  async remove(actor: AuthUser, id: string) {
    const group = await prisma.employeeGroup.findUnique({ where: { id }, include: { _count: { select: { members: true } } } });
    if (!group) throw new NotFoundError('Group not found');
    if (group._count.members > 0) {
      throw new ConflictError(`${group.name} still has ${group._count.members} member${group._count.members === 1 ? '' : 's'}. Remove them first, or mark the group inactive.`, {
        code: 'MASTER_IN_USE',
        usage: group._count.members,
      });
    }
    await prisma.employeeGroup.delete({ where: { id } });
    await audit(prisma, { entityType: 'EmployeeGroup', entityId: id, action: 'DELETE', actor, from: { name: group.name } });
    return { id };
  },
};

// ── Travel rates (append-only) ──────────────────────────────────────────────

export const addTravelRateSchema = z.object({
  vehicleType: z.nativeEnum(VehicleType),
  ratePerKm: z.coerce.number().positive('Enter a rate above 0').max(1000, 'That rate looks too high').multipleOf(0.01, 'Use at most 2 decimals'),
  effectiveFrom: z.coerce.date(),
  note: text(300).nullable().optional(),
});

export const travelRateService = {
  async list() {
    const rows = await prisma.travelRate.findMany({ orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }] });
    const names = new Map(
      (await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.actorId))] } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]),
    );
    const today = todayInHrTimezone();
    const present = (r: (typeof rows)[number]) => ({
      id: r.id,
      vehicleType: r.vehicleType,
      ratePerKm: Number(r.ratePerKm),
      effectiveFrom: isoDate(r.effectiveFrom),
      note: r.note,
      actorName: r.actorId === 'SYSTEM' ? 'System' : names.get(r.actorId) ?? null,
      createdAt: r.createdAt,
      scheduled: r.effectiveFrom > today,
    });
    // Current per vehicle = latest rate already in effect.
    const current = Object.fromEntries(
      Object.values(VehicleType).map((t) => {
        const row = rows.find((r) => r.vehicleType === t && r.effectiveFrom <= today);
        return [t, row ? present(row) : null];
      }),
    ) as Record<VehicleType, ReturnType<typeof present> | null>;
    return { current, history: rows.map(present) };
  },

  async add(actor: AuthUser, input: z.infer<typeof addTravelRateSchema>) {
    const row = await prisma.travelRate.create({
      data: { vehicleType: input.vehicleType, ratePerKm: input.ratePerKm, effectiveFrom: input.effectiveFrom, note: input.note ?? null, actorId: actor.id },
    });
    await audit(prisma, { entityType: 'TravelRate', entityId: row.id, action: 'CREATE', actor, to: { vehicleType: input.vehicleType, ratePerKm: input.ratePerKm, effectiveFrom: isoDate(input.effectiveFrom) } });
    return this.list();
  },
};
