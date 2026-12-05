import { LeaveKind, LeaveRequestStatus, Prisma, PunchSource, PunchType } from '@prisma/client';
import { prisma } from '../../../core/db/prisma';
import { AuthUser } from '../../../core/middleware/types';
import { BadRequestError, NotFoundError } from '../../../core/errors/AppError';
import { storage } from '../../../core/storage';
import { env } from '../../../config/env';
import { audit } from '../_shared/audit';
import { FenceLike, formatDistance, nearestFence } from '../_shared/geo';
import { addDays, localDateOf } from '../_shared/time';
import { recomputeDay } from './compute';
import { geoService } from '../../geo/service';
import { logger } from '../../../core/logger/logger';
import { Db, attendanceError, isOvernight, resolveShift, shiftBounds, toNumber } from './common';

const HOUR_MS = 3_600_000;
export const MAX_SELFIE_BYTES = 1.5 * 1024 * 1024;

export interface PunchInput {
  type: PunchType;
  source: 'MOBILE' | 'WEB';
  latitude: number;
  longitude: number;
  accuracyM: number;
  isMocked: boolean;
  idempotencyKey: string;
  clientTime?: Date;
  deviceId?: string;
  deviceModel?: string;
  platform?: string;
  appVersion?: string;
}

export interface PunchContext {
  ip?: string;
  userAgent?: string;
}

export type AllowedFence = FenceLike & { address: string | null; regionId: string };

// The employee record for the signed-in user, with what attendance needs.
// True when an approved WFH / on-duty request covers the date.
export async function hasApprovedRemoteDay(employeeId: string, date: Date) {
  const row = await prisma.leaveRequest.findFirst({
    where: { employeeId, status: LeaveRequestStatus.APPROVED, fromDate: { lte: date }, toDate: { gte: date }, leaveType: { kind: LeaveKind.ATTENDANCE } },
    select: { id: true },
  });
  return !!row;
}

export async function loadMyEmployee(actor: AuthUser) {
  const employee = await prisma.employee.findUnique({
    where: { userId: actor.id },
    select: {
      id: true,
      userId: true,
      lifecycleStatus: true,
      attendancePunchAnywhere: true,
      attendanceTracked: true,
      user: { select: { name: true, regionId: true } },
      geofenceAssignments: { select: { geofenceId: true } },
    },
  });
  if (!employee) throw new NotFoundError('No employee record for this account');
  return employee;
}

type MyEmployee = Awaited<ReturnType<typeof loadMyEmployee>>;

// Specific assignments win; otherwise every active fence of the branch.
export async function allowedFences(db: Db, employee: Pick<MyEmployee, 'user' | 'geofenceAssignments'>): Promise<AllowedFence[]> {
  const specific = employee.geofenceAssignments.map((g) => g.geofenceId);
  const rows = await db.geofence.findMany({
    where: specific.length > 0 ? { id: { in: specific }, active: true } : { regionId: employee.user.regionId, active: true },
    orderBy: { name: 'asc' },
  });
  return rows.map((g) => ({
    id: g.id,
    name: g.name,
    address: g.address,
    regionId: g.regionId,
    radiusM: g.radiusM,
    latitude: Number(g.latitude),
    longitude: Number(g.longitude),
  }));
}

// Work date for a punch-IN at `now`: normally today in HR_TIMEZONE, but an IN
// that falls inside yesterday's overnight shift window belongs to yesterday.
export async function workDateForIn(db: Db, employeeId: string, regionId: string, now: Date): Promise<Date> {
  const today = localDateOf(now);
  const yesterday = addDays(today, -1);
  const shift = await resolveShift(db, employeeId, regionId, yesterday);
  if (shift && isOvernight(shift)) {
    const { startAt, endAt } = shiftBounds(shift, yesterday);
    const windowStart = startAt.getTime() - 4 * HOUR_MS;
    const windowEnd = endAt.getTime() + shift.autoCheckoutAfterMinutes * 60_000;
    if (now.getTime() >= windowStart && now.getTime() <= windowEnd) return yesterday;
  }
  return today;
}

function isAcceptedImage(buffer: Buffer): 'image/jpeg' | 'image/webp' | null {
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// Closes an IN left open from an earlier work date with a SYSTEM punch-out
// (counts 0 minutes → MISSED_PUNCH). Used by the close-out job and before a
// new punch-in, so a forgotten punch-out never locks someone out.
export async function systemCloseOpenPunch(db: Db, openIn: { id: string; employeeId: string; workDate: Date }, at: Date) {
  await db.attendancePunch.upsert({
    where: { employeeId_idempotencyKey: { employeeId: openIn.employeeId, idempotencyKey: `auto:${openIn.id}` } },
    create: {
      employeeId: openIn.employeeId,
      type: PunchType.OUT,
      source: PunchSource.SYSTEM,
      punchedAt: at,
      workDate: openIn.workDate,
      idempotencyKey: `auto:${openIn.id}`,
    },
    update: {},
  });
  return recomputeDay(db, openIn.employeeId, openIn.workDate);
}

// Looks up a readable place for the punch (e.g. "Sector 44, Gurugram, …")
// and stores it. Failures are logged and ignored.
export async function fillPunchAddress(punchId: string, latitude: number, longitude: number) {
  try {
    const { address } = await geoService.reverseGeocode(latitude, longitude);
    if (address) await prisma.attendancePunch.update({ where: { id: punchId }, data: { address: address.slice(0, 300) } });
  } catch (err) {
    logger.warn({ err, punchId }, 'punch address lookup failed');
  }
}

export function serializePunch<T extends { latitude: Prisma.Decimal | null; longitude: Prisma.Decimal | null; selfieStorageKey?: string | null }>(punch: T) {
  const { selfieStorageKey, ...rest } = punch;
  return { ...rest, latitude: toNumber(punch.latitude), longitude: toNumber(punch.longitude), hasSelfie: !!selfieStorageKey };
}

export async function punch(actor: AuthUser, input: PunchInput, selfie: Express.Multer.File | undefined, ctx: PunchContext) {
  const employee = await loadMyEmployee(actor);
  if (employee.lifecycleStatus === 'EXITED') throw attendanceError(403, 'EMPLOYEE_EXITED', 'Exited employees cannot punch');

  // A retry of a punch that already went through returns the original.
  const replay = await prisma.attendancePunch.findUnique({
    where: { employeeId_idempotencyKey: { employeeId: employee.id, idempotencyKey: input.idempotencyKey } },
  });
  if (replay) {
    const day = await prisma.attendanceDay.findUnique({ where: { employeeId_workDate: { employeeId: employee.id, workDate: replay.workDate } } });
    return { punch: serializePunch(replay), day, replayed: true };
  }

  if (input.isMocked) {
    await audit(prisma, { entityType: 'AttendancePunch', entityId: employee.id, action: 'MOCK_LOCATION_BLOCKED', actor, to: { latitude: input.latitude, longitude: input.longitude } });
    throw attendanceError(422, 'MOCK_LOCATION_DETECTED', 'A mock/fake location app is active. Turn it off to punch.');
  }
  if (!(input.accuracyM <= env.ATTENDANCE_MAX_ACCURACY_M)) {
    throw attendanceError(422, 'LOCATION_TOO_INACCURATE', `Location accuracy is ±${Math.round(input.accuracyM)} m — it must be within ±${env.ATTENDANCE_MAX_ACCURACY_M} m. Move near a window or outdoors and try again.`, {
      accuracyM: input.accuracyM,
      maxAccuracyM: env.ATTENDANCE_MAX_ACCURACY_M,
    });
  }

  const fences = await allowedFences(prisma, employee);
  const match = nearestFence({ latitude: input.latitude, longitude: input.longitude }, fences);
  // An approved work-from-home / on-duty day lifts the geofence for that day.
  const remoteToday = !employee.attendancePunchAnywhere && !match?.inside ? await hasApprovedRemoteDay(employee.id, localDateOf(new Date())) : false;
  const anywhere = employee.attendancePunchAnywhere || remoteToday;
  if (!anywhere) {
    if (!match) throw attendanceError(403, 'NO_GEOFENCE_CONFIGURED', 'No office location is set up for you yet. Ask HR to add your office geofence.');
    if (!match.inside) {
      throw attendanceError(403, 'OUTSIDE_GEOFENCE', `You are ${formatDistance(match.distanceM, true)} from ${match.fence.name}. Punching is allowed within ${formatDistance(match.fence.radiusM)}.`, {
        distanceM: Math.round(match.distanceM),
        geofenceId: match.fence.id,
        geofenceName: match.fence.name,
        radiusM: match.fence.radiusM,
      });
    }
  }

  if (!selfie) throw new BadRequestError('A selfie is required to punch');
  if (selfie.size > MAX_SELFIE_BYTES) throw attendanceError(400, 'SELFIE_TOO_LARGE', 'Selfie must be 1.5 MB or smaller');
  const mimeType = isAcceptedImage(selfie.buffer);
  if (!mimeType) throw new BadRequestError('Selfie must be a JPEG or WebP photo');

  const now = new Date();
  const month = now.toISOString().slice(0, 7);
  const stored = await storage.upload({
    buffer: selfie.buffer,
    fileName: `${input.type.toLowerCase()}-${now.getTime()}.${mimeType === 'image/jpeg' ? 'jpg' : 'webp'}`,
    mimeType,
    scope: `hr-attendance/${employee.id}/${month}`,
  });

  try {
    const result = await prisma.$transaction(async (tx) => {
      // One punch at a time per employee, even before today's day row exists.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${employee.id}))`;
      const latest = await tx.attendancePunch.findFirst({ where: { employeeId: employee.id }, orderBy: { punchedAt: 'desc' } });
      let open = latest?.type === PunchType.IN ? latest : null;

      let workDate: Date;
      if (input.type === PunchType.IN) {
        workDate = await workDateForIn(tx, employee.id, employee.user.regionId, now);
        if (open && open.workDate.getTime() < workDate.getTime()) {
          // Forgotten punch-out from an earlier day: close it so today can start.
          await systemCloseOpenPunch(tx, open, now);
          open = null;
        }
        if (open) throw attendanceError(409, 'ALREADY_PUNCHED_IN', 'You are already punched in. Punch out first.');
      } else {
        if (!open) throw attendanceError(409, 'NOT_PUNCHED_IN', 'You are not punched in.');
        workDate = open.workDate;
      }

      const created = await tx.attendancePunch.create({
        data: {
          employeeId: employee.id,
          type: input.type,
          source: input.source,
          punchedAt: now,
          clientTime: input.clientTime,
          workDate,
          latitude: input.latitude,
          longitude: input.longitude,
          accuracyM: input.accuracyM,
          nearestGeofenceId: match?.fence.id ?? null,
          distanceM: match ? Math.round(match.distanceM) : null,
          withinGeofence: !!match?.inside,
          bypassAnywhere: anywhere && !match?.inside,
          isMocked: false,
          selfieStorageKey: stored.storageKey,
          selfieSizeBytes: stored.sizeBytes,
          deviceId: input.deviceId,
          deviceModel: input.deviceModel,
          platform: input.platform,
          appVersion: input.appVersion,
          ip: ctx.ip,
          userAgent: ctx.userAgent?.slice(0, 300),
          idempotencyKey: input.idempotencyKey,
        },
      });
      const day = await recomputeDay(tx, employee.id, workDate);
      return { punch: serializePunch(created), day, replayed: false };
    });
    // Best effort, after the punch is safely stored: never delays or fails it.
    void fillPunchAddress(result.punch.id, input.latitude, input.longitude);
    return result;
  } catch (error) {
    await storage.delete(stored.storageKey).catch(() => undefined);
    // Two retries racing with the same key: the second one returns the first.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const existing = await prisma.attendancePunch.findUnique({
        where: { employeeId_idempotencyKey: { employeeId: employee.id, idempotencyKey: input.idempotencyKey } },
      });
      if (existing) {
        const day = await prisma.attendanceDay.findUnique({ where: { employeeId_workDate: { employeeId: employee.id, workDate: existing.workDate } } });
        return { punch: serializePunch(existing), day, replayed: true };
      }
    }
    throw error;
  }
}
