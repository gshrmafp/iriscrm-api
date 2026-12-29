import { Prisma, Shift } from '@prisma/client';
import { prisma } from '../../../core/db/prisma';
import { AppError, ForbiddenError, UnauthorizedError } from '../../../core/errors/AppError';
import { AuthUser } from '../../../core/middleware/types';
import { CROSS_REGION_ROLES } from '../../../config/permissions';
import { Request } from 'express';
import { localDateTimeToUtc } from '../_shared/time';

export type Db = Prisma.TransactionClient | typeof prisma;

export function actorOf(req: Request): AuthUser {
  if (!req.user) throw new UnauthorizedError();
  return req.user;
}

// Attendance-specific failures carry their own code so clients can show the
// right guidance (move outside, wait for GPS, turn off mock location…).
export const attendanceError = (status: number, code: string, message: string, details?: unknown) =>
  new AppError(status, code, message, details);

// Admin settings (geofences, shift defaults, assignments): Super Admin works
// across branches; everyone else only in their own.
export function adminRegionFilter(actor: AuthUser): { regionId?: string } {
  return CROSS_REGION_ROLES.includes(actor.role) ? {} : { regionId: actor.regionId };
}

export function assertRegionAllowed(actor: AuthUser, regionId: string) {
  if (!CROSS_REGION_ROLES.includes(actor.role) && actor.regionId !== regionId) {
    throw new ForbiddenError('You can only manage your own branch');
  }
}

export const toNumber = (value: Prisma.Decimal | number | null | undefined) => (value == null ? null : Number(value));

// ── Shifts ──────────────────────────────────────────────────────────────────

export function isOvernight(shift: Pick<Shift, 'startMinute' | 'endMinute'>) {
  return shift.endMinute <= shift.startMinute;
}

// UTC start/end of the shift instance that belongs to `workDate`.
export function shiftBounds(shift: Pick<Shift, 'startMinute' | 'endMinute'>, workDate: Date) {
  const endMinute = isOvernight(shift) ? shift.endMinute + 24 * 60 : shift.endMinute;
  return { startAt: localDateTimeToUtc(workDate, shift.startMinute), endAt: localDateTimeToUtc(workDate, endMinute) };
}

export function isWeeklyOff(shift: Pick<Shift, 'weeklyOffs'> | null, workDate: Date) {
  return !!shift && shift.weeklyOffs.includes(workDate.getUTCDay());
}

// A person's own weekly offs (Employee.weeklyOffsOverride) replace their shift's.
export function withWeeklyOffOverride<T extends Pick<Shift, 'weeklyOffs'>>(shift: T | null, override: number[] | null | undefined): T | null {
  if (!shift || !override || override.length === 0) return shift;
  return { ...shift, weeklyOffs: override };
}

export async function weeklyOffOverrideOf(db: Db, employeeId: string) {
  const row = await db.employee.findUnique({ where: { id: employeeId }, select: { weeklyOffsOverride: true } });
  return row?.weeklyOffsOverride ?? [];
}

// Which shift applies to an employee on a date: an assignment covering the
// date, else their branch default, else the organisation default — with the
// person's own weekly offs, when set, in place of the shift's.
export async function resolveShift(db: Db, employeeId: string, regionId: string, workDate: Date): Promise<Shift | null> {
  const [shift, override] = await Promise.all([resolveBaseShift(db, employeeId, regionId, workDate), weeklyOffOverrideOf(db, employeeId)]);
  return withWeeklyOffOverride(shift, override);
}

async function resolveBaseShift(db: Db, employeeId: string, regionId: string, workDate: Date): Promise<Shift | null> {
  const assignment = await db.shiftAssignment.findFirst({
    where: {
      employeeId,
      effectiveFrom: { lte: workDate },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: workDate } }],
      shift: { active: true },
    },
    include: { shift: true },
    orderBy: { effectiveFrom: 'desc' },
  });
  if (assignment) return assignment.shift;
  const region = await db.region.findUnique({ where: { id: regionId }, include: { defaultShift: true } });
  if (region?.defaultShift?.active) return region.defaultShift;
  return db.shift.findFirst({ where: { isOrgDefault: true, active: true } });
}

export function formatMinute(minute: number) {
  const m = ((minute % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
