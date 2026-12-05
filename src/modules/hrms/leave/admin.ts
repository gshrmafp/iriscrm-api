import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { EmployeeLifecycleStatus, Gender, LeaveKind, LeaveLedgerKind, Prisma, UserStatus } from '@prisma/client';
import { prisma } from '../../../core/db/prisma';
import { ConflictError, ForbiddenError, NotFoundError } from '../../../core/errors/AppError';
import { AuthUser } from '../../../core/middleware/types';
import { logger } from '../../../core/logger/logger';
import { CROSS_REGION_ROLES } from '../../../config/permissions';
import { audit } from '../_shared/audit';
import { resolveHrScope, scopeIncludes } from '../_shared/scope';
import { isoDate, todayInHrTimezone } from '../_shared/time';
import { assertRegionAllowed } from '../attendance/common';
import { recomputeDay } from '../attendance/compute';
import { leaveError, tracksBalance } from './calc';
import { balancesFor, isLeaveHrFor, num, serializeType } from './data';
import { dateOnly } from './requests';

const isCross = (actor: AuthUser) => CROSS_REGION_ROLES.includes(actor.role);
const decimal = (max: number) => z.coerce.number().min(0).max(max).nullable();

// ── Leave types ─────────────────────────────────────────────────────────────

const typeFields = {
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(300).nullable().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a hex colour like #3B82F6'),
  accrualPerMonth: decimal(31).optional(),
  perRequestDays: decimal(366).optional(),
  maxCarryForward: decimal(366).optional(),
  maxBalance: decimal(366).optional(),
  monthlyCap: decimal(31).optional(),
  allowHalfDay: z.boolean().optional(),
  allowNegative: z.boolean().optional(),
  noticeDays: z.coerce.number().int().min(0).max(365).optional(),
  maxBackdatedDays: z.coerce.number().int().min(0).max(365).optional(),
  maxConsecutiveDays: z.coerce.number().int().min(1).max(366).nullable().optional(),
  attachmentAfterDays: decimal(366).optional(),
  gender: z.nativeEnum(Gender).nullable().optional(),
  minServiceDays: z.coerce.number().int().min(0).max(3650).nullable().optional(),
  allowedInProbation: z.boolean().optional(),
  countNonWorkingDays: z.boolean().optional(),
  requiresHrApproval: z.boolean().optional(),
  compOffExpiryDays: z.coerce.number().int().min(1).max(365).nullable().optional(),
  active: z.boolean().optional(),
  sortOrder: z.coerce.number().int().min(0).max(999).optional(),
};
export const createTypeSchema = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{2,10}$/, '2–10 letters, digits or _'),
  kind: z.nativeEnum(LeaveKind),
  ...typeFields,
});
export const updateTypeSchema = z.object(typeFields).partial();

export async function listTypes(includeInactive: boolean) {
  const rows = await prisma.leaveType.findMany({ where: includeInactive ? {} : { active: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] });
  return rows.map(serializeType);
}

export async function createType(actor: AuthUser, input: z.infer<typeof createTypeSchema>) {
  try {
    const row = await prisma.leaveType.create({ data: input });
    await audit(prisma, { entityType: 'LeaveType', entityId: row.id, action: 'CREATE', actor, to: { code: row.code } });
    return serializeType(row);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new ConflictError(`A leave type with code ${input.code} already exists`);
    throw error;
  }
}

export async function updateType(actor: AuthUser, id: string, input: z.infer<typeof updateTypeSchema>) {
  const existing = await prisma.leaveType.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError('Leave type not found');
  const row = await prisma.leaveType.update({ where: { id }, data: input });
  await audit(prisma, { entityType: 'LeaveType', entityId: id, action: 'UPDATE', actor, to: Object.keys(input) });
  return serializeType(row);
}

// ── Holidays ────────────────────────────────────────────────────────────────

export const holidaySchema = z.object({
  name: z.string().trim().min(2).max(80),
  date: dateOnly,
  regionId: z.string().nullable().default(null),
});
export const holidayUpdateSchema = holidaySchema.partial();
export const holidayImportSchema = z.object({
  regionId: z.string().nullable().default(null),
  rows: z.array(z.object({ date: dateOnly, name: z.string().trim().min(2).max(80) })).min(1).max(100),
});

export async function listHolidays(actor: AuthUser, year: number, regionId?: string) {
  const regionFilter = isCross(actor) ? (regionId ? { OR: [{ regionId: null }, { regionId }] } : {}) : { OR: [{ regionId: null }, { regionId: actor.regionId }] };
  const rows = await prisma.holiday.findMany({
    where: { year, ...regionFilter },
    include: { region: { select: { id: true, name: true } } },
    orderBy: { date: 'asc' },
  });
  return rows;
}

function assertHolidayRegion(actor: AuthUser, regionId: string | null) {
  if (regionId === null) {
    if (!isCross(actor)) throw new ForbiddenError('Only a Super Admin can add a holiday for every branch');
    return;
  }
  assertRegionAllowed(actor, regionId);
}

// Attendance already computed for a past date picks up the holiday change.
function recomputeHolidayDate(date: Date, regionId: string | null) {
  if (date > todayInHrTimezone()) return;
  void (async () => {
    const days = await prisma.attendanceDay.findMany({
      where: { workDate: date, ...(regionId ? { employee: { user: { regionId } } } : {}) },
      select: { employeeId: true },
    });
    for (const d of days) await recomputeDay(prisma, d.employeeId, date);
  })().catch((err) => logger.error({ err, date: isoDate(date) }, 'holiday recompute failed'));
}

const holidayConflict = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' ? new ConflictError('There is already a holiday on that date') : error;

export async function createHoliday(actor: AuthUser, input: z.infer<typeof holidaySchema>) {
  assertHolidayRegion(actor, input.regionId);
  try {
    const row = await prisma.holiday.create({ data: { ...input, year: input.date.getUTCFullYear() }, include: { region: { select: { id: true, name: true } } } });
    await audit(prisma, { entityType: 'Holiday', entityId: row.id, action: 'CREATE', actor, to: { date: isoDate(row.date), name: row.name } });
    recomputeHolidayDate(row.date, row.regionId);
    return row;
  } catch (error) {
    throw holidayConflict(error);
  }
}

export async function updateHoliday(actor: AuthUser, id: string, input: z.infer<typeof holidayUpdateSchema>) {
  const existing = await prisma.holiday.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError('Holiday not found');
  assertHolidayRegion(actor, existing.regionId);
  if (input.regionId !== undefined) assertHolidayRegion(actor, input.regionId);
  try {
    const row = await prisma.holiday.update({
      where: { id },
      data: { ...input, ...(input.date ? { year: input.date.getUTCFullYear() } : {}) },
      include: { region: { select: { id: true, name: true } } },
    });
    await audit(prisma, { entityType: 'Holiday', entityId: id, action: 'UPDATE', actor, to: { date: isoDate(row.date), name: row.name } });
    recomputeHolidayDate(existing.date, existing.regionId);
    if (row.date.getTime() !== existing.date.getTime() || row.regionId !== existing.regionId) recomputeHolidayDate(row.date, row.regionId);
    return row;
  } catch (error) {
    throw holidayConflict(error);
  }
}

export async function deleteHoliday(actor: AuthUser, id: string) {
  const existing = await prisma.holiday.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError('Holiday not found');
  assertHolidayRegion(actor, existing.regionId);
  await prisma.holiday.delete({ where: { id } });
  await audit(prisma, { entityType: 'Holiday', entityId: id, action: 'DELETE', actor, from: { date: isoDate(existing.date), name: existing.name } });
  recomputeHolidayDate(existing.date, existing.regionId);
  return { id };
}

export async function importHolidays(actor: AuthUser, input: z.infer<typeof holidayImportSchema>) {
  assertHolidayRegion(actor, input.regionId);
  let created = 0;
  const skipped: string[] = [];
  for (const row of input.rows) {
    try {
      await prisma.holiday.create({ data: { name: row.name, date: row.date, year: row.date.getUTCFullYear(), regionId: input.regionId } });
      created++;
      recomputeHolidayDate(row.date, input.regionId);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') skipped.push(isoDate(row.date));
      else throw error;
    }
  }
  await audit(prisma, { entityType: 'Holiday', entityId: input.regionId ?? 'ALL', action: 'IMPORT', actor, to: { created, skipped: skipped.length } });
  return { created, skipped };
}

// ── Balances (per employee) ─────────────────────────────────────────────────

export const adjustSchema = z.object({
  leaveTypeId: z.string().min(1),
  year: z.coerce.number().int().min(2000).max(2100),
  days: z.coerce.number().min(-366).max(366).refine((n) => n !== 0, 'Enter a non-zero number of days'),
  note: z.string().trim().min(3, 'Add a note explaining the adjustment').max(300),
});
export const openingImportSchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
  rows: z.array(z.object({ email: z.string().trim().toLowerCase().email(), code: z.string().trim().toUpperCase(), days: z.coerce.number().min(0).max(366) })).min(1).max(2000),
});

async function employeeByUserId(userId: string) {
  const employee = await prisma.employee.findUnique({ where: { userId }, select: { id: true, userId: true, user: { select: { name: true, regionId: true } } } });
  if (!employee) throw new NotFoundError('Employee not found');
  return employee;
}

// Self, anyone above in the reporting line / HR scope, or leave HR.
async function assertCanSeeBalances(actor: AuthUser, employee: { userId: string; user: { regionId: string } }) {
  if (employee.userId === actor.id) return;
  if (await isLeaveHrFor(actor, employee.user.regionId)) return;
  const scope = await resolveHrScope(actor);
  if (scopeIncludes(scope, { userId: employee.userId, regionId: employee.user.regionId })) return;
  throw new NotFoundError('Employee not found');
}

export async function employeeBalances(actor: AuthUser, userId: string, year: number) {
  const employee = await employeeByUserId(userId);
  await assertCanSeeBalances(actor, employee);
  return balancesFor(prisma, employee.id, year);
}

export async function employeeLedger(actor: AuthUser, userId: string, year: number) {
  const employee = await employeeByUserId(userId);
  await assertCanSeeBalances(actor, employee);
  return ledgerRows(employee.id, year);
}

export async function ledgerRows(employeeId: string, year: number) {
  const rows = await prisma.leaveLedgerEntry.findMany({
    where: { employeeId, OR: [{ year }, { leaveType: { kind: LeaveKind.COMP_OFF }, createdAt: { gte: new Date(Date.UTC(year, 0, 1)) } }] },
    include: { leaveType: { select: { id: true, code: true, name: true, color: true } } },
    orderBy: { createdAt: 'desc' },
    take: 500,
  });
  const creators = [...new Set(rows.map((r) => r.createdById).filter((v): v is string => !!v))];
  const users = creators.length ? await prisma.user.findMany({ where: { id: { in: creators } }, select: { id: true, name: true } }) : [];
  return rows.map((r) => ({ ...r, days: num(r.days), createdByName: users.find((u) => u.id === r.createdById)?.name ?? null }));
}

export async function adjustBalance(actor: AuthUser, userId: string, input: z.infer<typeof adjustSchema>) {
  const employee = await employeeByUserId(userId);
  if (!(await isLeaveHrFor(actor, employee.user.regionId))) throw new ForbiddenError('Only HR can adjust leave balances');
  if (employee.userId === actor.id) throw new ForbiddenError('You cannot adjust your own balance');
  const type = await prisma.leaveType.findUnique({ where: { id: input.leaveTypeId } });
  if (!type || !tracksBalance(type.kind)) throw leaveError(400, 'NO_BALANCE', 'This leave type has no balance to adjust');
  const entry = await prisma.$transaction(async (tx) => {
    const row = await tx.leaveLedgerEntry.create({
      data: {
        employeeId: employee.id,
        leaveTypeId: type.id,
        year: input.year,
        kind: LeaveLedgerKind.ADJUSTMENT,
        days: input.days,
        period: `adj-${randomUUID()}`,
        note: input.note,
        createdById: actor.id,
      },
    });
    await audit(tx, { entityType: 'LeaveBalance', entityId: employee.id, action: 'ADJUST', actor, to: { type: type.code, year: input.year, days: input.days }, remark: input.note });
    return row;
  });
  return { ...entry, days: num(entry.days) };
}

// Go-live: HR loads everyone's current balances. Re-importing replaces the
// earlier opening figure for that person/type/year.
export async function importOpeningBalances(actor: AuthUser, input: z.infer<typeof openingImportSchema>) {
  const types = await prisma.leaveType.findMany();
  const errors: { row: number; message: string }[] = [];
  let applied = 0;
  for (const [i, row] of input.rows.entries()) {
    const type = types.find((t) => t.code === row.code);
    if (!type || !tracksBalance(type.kind)) {
      errors.push({ row: i + 1, message: `Unknown or non-balance leave type ${row.code}` });
      continue;
    }
    const user = await prisma.user.findUnique({ where: { email: row.email }, select: { id: true, regionId: true, status: true, employee: { select: { id: true, lifecycleStatus: true } } } });
    if (!user?.employee || user.status !== UserStatus.ACTIVE || user.employee.lifecycleStatus === EmployeeLifecycleStatus.EXITED) {
      errors.push({ row: i + 1, message: `No active employee with email ${row.email}` });
      continue;
    }
    if (!isCross(actor) && user.regionId !== actor.regionId) {
      errors.push({ row: i + 1, message: `${row.email} is in another branch` });
      continue;
    }
    const key = { employeeId_leaveTypeId_kind_period: { employeeId: user.employee.id, leaveTypeId: type.id, kind: LeaveLedgerKind.ADJUSTMENT, period: `opening-${input.year}` } };
    await prisma.leaveLedgerEntry.upsert({
      where: key,
      create: { ...key.employeeId_leaveTypeId_kind_period, year: input.year, days: row.days, note: 'Opening balance', createdById: actor.id },
      update: { days: row.days, createdById: actor.id },
    });
    applied++;
  }
  await audit(prisma, { entityType: 'LeaveBalance', entityId: 'IMPORT', action: 'OPENING_IMPORT', actor, to: { year: input.year, applied, errors: errors.length } });
  return { applied, errors };
}
