import { Router, Request, Response, NextFunction } from 'express';
import { limits } from '../../../core/rateLimit/rateLimit';
import multer from 'multer';
import { z } from 'zod';
import { AttendanceStatus, PunchType } from '@prisma/client';
import { prisma } from '../../../core/db/prisma';
import { asyncHandler } from '../../../core/http/asyncHandler';
import { ok } from '../../../core/http/response';
import { requireAuth } from '../../../core/middleware/requireAuth';
import { requirePermission } from '../../../core/middleware/requirePermission';
import { validateBody, validateQuery } from '../../../core/middleware/validate';
import { BadRequestError, NotFoundError } from '../../../core/errors/AppError';
import { PERMISSIONS } from '../../../config/permissions';
import { sendStoredFile } from '../../../core/storage';
import { audit } from '../_shared/audit';
import { addDays, todayInHrTimezone } from '../_shared/time';
import { recomputeDay } from './compute';
import { MAX_SELFIE_BYTES, allowedFences, punch } from './punch';
import { board, employeeDays, exportCsv, listDays, listPunches, myDays, myPunches, myToday, selfieFor } from './reads';
import { actorOf, assertRegionAllowed, attendanceError } from './common';

const dateOnly = z.coerce.date().transform((d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())));
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM');
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

export const punchSchema = z.object({
  type: z.nativeEnum(PunchType),
  source: z.enum(['MOBILE', 'WEB']).default('MOBILE'),
  latitude: z.coerce.number().min(-90).max(90),
  longitude: z.coerce.number().min(-180).max(180),
  accuracyM: z.coerce.number().min(0).max(100000),
  isMocked: bool.default('false'),
  idempotencyKey: z.string().trim().min(8).max(100),
  clientTime: z.coerce.date().optional(),
  deviceId: z.string().max(200).optional(),
  deviceModel: z.string().max(200).optional(),
  platform: z.string().max(50).optional(),
  appVersion: z.string().max(50).optional(),
});

const monthQuery = z.object({ month: month.optional() });
const myPunchesQuery = z.object({ from: dateOnly, to: dateOnly });
const boardQuery = z.object({ date: dateOnly.optional() });
const rangeQuery = {
  from: dateOnly,
  to: dateOnly,
  employeeId: z.string().optional(),
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(200).default(50),
};
const daysQuery = z.object({ ...rangeQuery, status: z.nativeEnum(AttendanceStatus).optional(), regionId: z.string().optional() });
const punchesQuery = z.object({ ...rangeQuery, outsideOnly: bool.optional() });
const exportQuery = z.object({ from: dateOnly, to: dateOnly, regionId: z.string().optional() });

export const employeeSettingsSchema = z.object({
  punchAnywhere: z.boolean().optional(),
  tracked: z.boolean().optional(),
  geofenceIds: z.array(z.string().min(1)).max(50).optional(), // [] = use every fence of the branch
});

const currentMonth = () => todayInHrTimezone().toISOString().slice(0, 7);

// multer with a clear 400 instead of a 500 when the selfie is too big.
const selfieUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_SELFIE_BYTES, files: 1 } }).single('selfie');
function receiveSelfie(req: Request, res: Response, next: NextFunction) {
  selfieUpload(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') return next(attendanceError(400, 'SELFIE_TOO_LARGE', 'Selfie must be 1.5 MB or smaller'));
    return next(new BadRequestError(err instanceof Error ? err.message : 'Invalid upload'));
  });
}

export const attendanceRouter = Router();
const self = [requireAuth, requirePermission(PERMISSIONS.HR_ATTENDANCE_SELF)];
const team = [requireAuth, requirePermission(PERMISSIONS.HR_ATTENDANCE_TEAM)];
const manage = [requireAuth, requirePermission(PERMISSIONS.HR_ATTENDANCE_MANAGE)];

/**
 * @openapi
 * /hrms/attendance/me/today:
 *   get:
 *     summary: My attendance right now — shift, today's punches, next action (IN/OUT), allowed geofences and the accuracy limit
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 * /hrms/attendance/punch:
 *   post:
 *     summary: Punch in or out. Requires a selfie and a GPS fix inside an allowed geofence (unless the employee may punch from anywhere). Server time is authoritative; retries with the same idempotencyKey return the original punch.
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [type, latitude, longitude, accuracyM, idempotencyKey, selfie]
 *             properties:
 *               type: { type: string, enum: [IN, OUT] }
 *               source: { type: string, enum: [MOBILE, WEB] }
 *               latitude: { type: number }
 *               longitude: { type: number }
 *               accuracyM: { type: number }
 *               isMocked: { type: string, enum: ['true', 'false'] }
 *               idempotencyKey: { type: string }
 *               clientTime: { type: string, format: date-time }
 *               deviceId: { type: string }
 *               deviceModel: { type: string }
 *               platform: { type: string }
 *               appVersion: { type: string }
 *               selfie: { type: string, format: binary }
 *     responses:
 *       201: { description: Punch recorded }
 *       200: { description: Retry of an earlier punch (same idempotencyKey) }
 *       403: { description: OUTSIDE_GEOFENCE or NO_GEOFENCE_CONFIGURED }
 *       409: { description: ALREADY_PUNCHED_IN or NOT_PUNCHED_IN }
 *       422: { description: LOCATION_TOO_INACCURATE or MOCK_LOCATION_DETECTED }
 * /hrms/attendance/me/days:
 *   get:
 *     summary: My attendance days for a month
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: month, schema: { type: string, example: "2026-12" } }
 *     responses:
 *       200: { description: OK }
 */
attendanceRouter.get('/hrms/attendance/me/today', ...self, asyncHandler(async (req: Request, res: Response) => ok(res, await myToday(actorOf(req)))));

attendanceRouter.post(
  '/hrms/attendance/punch',
  ...self,
  receiveSelfie,
  asyncHandler(async (req: Request, res: Response) => {
    const input = punchSchema.parse(req.body);
    const result = await punch(actorOf(req), input, req.file, { ip: req.ip, userAgent: req.get('user-agent') });
    ok(res, result, result.replayed ? 200 : 201);
  }),
);

attendanceRouter.get(
  '/hrms/attendance/me/days',
  ...self,
  validateQuery(monthQuery),
  asyncHandler(async (req: Request, res: Response) => {
    const { month: m } = req.query as z.infer<typeof monthQuery>;
    ok(res, await myDays(actorOf(req), m ?? currentMonth()));
  }),
);

/**
 * @openapi
 * /hrms/attendance/me/punches:
 *   get:
 *     summary: My own punches in a date range (max 62 days), with office and address
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: from, required: true, schema: { type: string, format: date } }
 *       - { in: query, name: to, required: true, schema: { type: string, format: date } }
 *     responses:
 *       200: { description: OK }
 */
attendanceRouter.get(
  '/hrms/attendance/me/punches',
  ...self,
  validateQuery(myPunchesQuery),
  asyncHandler(async (req: Request, res: Response) => {
    const { from, to } = req.query as unknown as z.infer<typeof myPunchesQuery>;
    checkRange(from, to, 62);
    ok(res, await myPunches(actorOf(req), from, to));
  }),
);

/**
 * @openapi
 * /hrms/attendance/punches/{id}/selfie:
 *   get:
 *     summary: The selfie taken with a punch (own, or team/HR within scope)
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Image }
 */
attendanceRouter.get(
  '/hrms/attendance/punches/:id/selfie',
  ...self,
  asyncHandler(async (req: Request, res: Response) => {
    const key = await selfieFor(actorOf(req), req.params.id);
    await sendStoredFile(res, key, { mimeType: key.endsWith('.webp') ? 'image/webp' : 'image/jpeg', cacheControl: 'private, max-age=3600' });
  }),
);

/**
 * @openapi
 * /hrms/attendance/board:
 *   get:
 *     summary: Who-is-in board for a date (default today), scoped to the people you can see
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: date, schema: { type: string, format: date } }
 *     responses:
 *       200: { description: OK }
 * /hrms/attendance/days:
 *   get:
 *     summary: Attendance days in a date range (scoped, paginated)
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: from, required: true, schema: { type: string, format: date } }
 *       - { in: query, name: to, required: true, schema: { type: string, format: date } }
 *       - { in: query, name: employeeId, schema: { type: string } }
 *       - { in: query, name: status, schema: { type: string, enum: [PRESENT, LATE, HALF_DAY, ABSENT, WEEKLY_OFF, MISSED_PUNCH, REGULARIZED, ON_LEAVE, HOLIDAY] } }
 *       - { in: query, name: regionId, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: pageSize, schema: { type: integer } }
 *     responses:
 *       200: { description: OK }
 * /hrms/attendance/punches:
 *   get:
 *     summary: Punch log with location and selfie flag (scoped, paginated)
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: from, required: true, schema: { type: string, format: date } }
 *       - { in: query, name: to, required: true, schema: { type: string, format: date } }
 *       - { in: query, name: employeeId, schema: { type: string } }
 *       - { in: query, name: outsideOnly, schema: { type: string, enum: ['true', 'false'] } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: pageSize, schema: { type: integer } }
 *     responses:
 *       200: { description: OK }
 * /hrms/attendance/export.csv:
 *   get:
 *     summary: CSV of attendance days (max 92 days, scoped)
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: from, required: true, schema: { type: string, format: date } }
 *       - { in: query, name: to, required: true, schema: { type: string, format: date } }
 *       - { in: query, name: regionId, schema: { type: string } }
 *     responses:
 *       200: { description: text/csv }
 * /hrms/attendance/employees/{id}/days:
 *   get:
 *     summary: One employee's attendance for a month (scoped)
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: month, schema: { type: string } }
 *     responses:
 *       200: { description: OK }
 */
attendanceRouter.get(
  '/hrms/attendance/board',
  ...team,
  validateQuery(boardQuery),
  asyncHandler(async (req: Request, res: Response) => {
    const { date } = req.query as unknown as z.infer<typeof boardQuery>;
    ok(res, await board(actorOf(req), date));
  }),
);

const checkRange = (from: Date, to: Date, maxDays: number) => {
  if (to < from) throw new BadRequestError('"to" must be on or after "from"');
  if (to.getTime() - from.getTime() > maxDays * 86_400_000) throw new BadRequestError(`Choose a range of at most ${maxDays} days`);
};

attendanceRouter.get(
  '/hrms/attendance/days',
  ...team,
  validateQuery(daysQuery),
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as unknown as z.infer<typeof daysQuery>;
    checkRange(q.from, q.to, 366);
    ok(res, await listDays(actorOf(req), q));
  }),
);

attendanceRouter.get(
  '/hrms/attendance/punches',
  ...team,
  validateQuery(punchesQuery),
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as unknown as z.infer<typeof punchesQuery>;
    checkRange(q.from, q.to, 366);
    ok(res, await listPunches(actorOf(req), q));
  }),
);

attendanceRouter.get(
  '/hrms/attendance/export.csv',
  ...team,
  limits.heavy,
  validateQuery(exportQuery),
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as unknown as z.infer<typeof exportQuery>;
    checkRange(q.from, q.to, 92);
    const csv = await exportCsv(actorOf(req), q.from, q.to, q.regionId);
    const name = `attendance_${q.from.toISOString().slice(0, 10)}_${q.to.toISOString().slice(0, 10)}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(csv);
  }),
);

attendanceRouter.get(
  '/hrms/attendance/employees/:id/days',
  ...team,
  validateQuery(monthQuery),
  asyncHandler(async (req: Request, res: Response) => {
    const { month: m } = req.query as z.infer<typeof monthQuery>;
    ok(res, await employeeDays(actorOf(req), req.params.id, m ?? currentMonth()));
  }),
);

/**
 * @openapi
 * /hrms/attendance/employees/{id}/settings:
 *   get:
 *     summary: An employee's attendance settings (punch from anywhere, tracked, specific geofences)
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: OK }
 *   patch:
 *     summary: Update attendance settings. geofenceIds=[] means every geofence of the employee's branch.
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               punchAnywhere: { type: boolean }
 *               tracked: { type: boolean }
 *               geofenceIds: { type: array, items: { type: string } }
 *     responses:
 *       200: { description: OK }
 * /hrms/attendance/days/{employeeId}/{workDate}/recompute:
 *   post:
 *     summary: Recompute one attendance day (HR)
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: employeeId, required: true, schema: { type: string } }
 *       - { in: path, name: workDate, required: true, schema: { type: string, format: date } }
 *     responses:
 *       200: { description: OK }
 */
async function loadManagedEmployee(req: Request, idOrCode: string) {
  const employee = await prisma.employee.findFirst({
    where: { OR: [{ id: idOrCode }, { userId: idOrCode }] },
    select: { id: true, userId: true, attendancePunchAnywhere: true, attendanceTracked: true, user: { select: { name: true, regionId: true } }, geofenceAssignments: { select: { geofenceId: true } } },
  });
  if (!employee) throw new NotFoundError('Employee not found');
  assertRegionAllowed(actorOf(req), employee.user.regionId);
  return employee;
}

async function settingsView(employee: Awaited<ReturnType<typeof loadManagedEmployee>>) {
  return {
    employeeId: employee.id,
    userId: employee.userId,
    punchAnywhere: employee.attendancePunchAnywhere,
    tracked: employee.attendanceTracked,
    geofenceIds: employee.geofenceAssignments.map((g) => g.geofenceId),
    effectiveGeofences: await allowedFences(prisma, employee),
  };
}

attendanceRouter.get(
  '/hrms/attendance/employees/:id/settings',
  ...manage,
  asyncHandler(async (req: Request, res: Response) => ok(res, await settingsView(await loadManagedEmployee(req, req.params.id)))),
);

attendanceRouter.patch(
  '/hrms/attendance/employees/:id/settings',
  ...manage,
  validateBody(employeeSettingsSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const actor = actorOf(req);
    const input = req.body as z.infer<typeof employeeSettingsSchema>;
    const employee = await loadManagedEmployee(req, req.params.id);
    if (input.geofenceIds?.length) {
      const fences = await prisma.geofence.findMany({ where: { id: { in: input.geofenceIds }, active: true } });
      if (fences.length !== new Set(input.geofenceIds).size) throw new BadRequestError('One or more geofences were not found or are inactive');
      fences.forEach((f) => assertRegionAllowed(actor, f.regionId));
    }
    await prisma.$transaction(async (tx) => {
      await tx.employee.update({
        where: { id: employee.id },
        data: {
          ...(input.punchAnywhere !== undefined ? { attendancePunchAnywhere: input.punchAnywhere } : {}),
          ...(input.tracked !== undefined ? { attendanceTracked: input.tracked } : {}),
        },
      });
      if (input.geofenceIds) {
        await tx.employeeGeofence.deleteMany({ where: { employeeId: employee.id } });
        if (input.geofenceIds.length) {
          await tx.employeeGeofence.createMany({ data: [...new Set(input.geofenceIds)].map((geofenceId) => ({ employeeId: employee.id, geofenceId })) });
        }
      }
      await audit(tx, { entityType: 'Employee', entityId: employee.id, action: 'ATTENDANCE_SETTINGS', actor, to: input });
    });
    ok(res, await settingsView(await loadManagedEmployee(req, employee.id)));
  }),
);

attendanceRouter.post(
  '/hrms/attendance/days/:employeeId/:workDate/recompute',
  ...manage,
  asyncHandler(async (req: Request, res: Response) => {
    const employee = await loadManagedEmployee(req, req.params.employeeId);
    const workDate = dateOnly.parse(req.params.workDate);
    if (workDate > addDays(todayInHrTimezone(), 1)) throw new BadRequestError('Cannot recompute a future date');
    ok(res, await recomputeDay(prisma, employee.id, workDate));
  }),
);
