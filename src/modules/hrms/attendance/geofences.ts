import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../../core/db/prisma';
import { asyncHandler } from '../../../core/http/asyncHandler';
import { ok } from '../../../core/http/response';
import { requireAuth } from '../../../core/middleware/requireAuth';
import { requirePermission } from '../../../core/middleware/requirePermission';
import { validateBody, validateQuery } from '../../../core/middleware/validate';
import { BadRequestError, NotFoundError } from '../../../core/errors/AppError';
import { PERMISSIONS } from '../../../config/permissions';
import { audit } from '../_shared/audit';
import { actorOf, adminRegionFilter, assertRegionAllowed, toNumber } from './common';

const coords = {
  latitude: z.coerce.number().min(-90).max(90),
  longitude: z.coerce.number().min(-180).max(180),
};

export const createGeofenceSchema = z.object({
  regionId: z.string().min(1),
  name: z.string().trim().min(1).max(100),
  address: z.string().trim().max(300).nullable().optional(),
  ...coords,
  radiusM: z.coerce.number().int().min(50, 'Radius must be at least 50 m').max(2000, 'Radius can be at most 2000 m'),
});

export const updateGeofenceSchema = createGeofenceSchema.partial().extend({ active: z.boolean().optional() });

export const listGeofencesQuerySchema = z.object({
  regionId: z.string().optional(),
  includeInactive: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
});

const include = {
  region: { select: { id: true, code: true, name: true } },
  _count: { select: { employees: true } },
} as const;

type GeofenceRow = Awaited<ReturnType<typeof prisma.geofence.findFirstOrThrow<{ include: typeof include }>>>;

export function serializeGeofence(g: GeofenceRow) {
  const { _count, latitude, longitude, ...rest } = g;
  return { ...rest, latitude: toNumber(latitude), longitude: toNumber(longitude), assignedEmployees: _count.employees };
}

export const geofenceRouter = Router();
const manage = [requireAuth, requirePermission(PERMISSIONS.HR_SHIFT_MANAGE)];

/**
 * @openapi
 * /hrms/geofences:
 *   get:
 *     summary: Office geofences (own branch; Super Admin sees all)
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: regionId, schema: { type: string } }
 *       - { in: query, name: includeInactive, schema: { type: string, enum: ['true', 'false'] } }
 *     responses:
 *       200: { description: OK }
 *   post:
 *     summary: Create an office geofence
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [regionId, name, latitude, longitude, radiusM]
 *             properties:
 *               regionId: { type: string }
 *               name: { type: string, example: "Gurugram Office" }
 *               address: { type: string, nullable: true }
 *               latitude: { type: number }
 *               longitude: { type: number }
 *               radiusM: { type: integer, minimum: 50, maximum: 2000 }
 *     responses:
 *       201: { description: Created }
 * /hrms/geofences/{id}:
 *   patch:
 *     summary: Update a geofence (set active=false to retire it; geofences are never deleted)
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
 *               regionId: { type: string }
 *               name: { type: string }
 *               address: { type: string, nullable: true }
 *               latitude: { type: number }
 *               longitude: { type: number }
 *               radiusM: { type: integer }
 *               active: { type: boolean }
 *     responses:
 *       200: { description: OK }
 */
geofenceRouter.get(
  '/hrms/geofences',
  ...manage,
  validateQuery(listGeofencesQuerySchema),
  asyncHandler(async (req: Request, res: Response) => {
    const actor = actorOf(req);
    const { regionId, includeInactive } = req.query as unknown as z.infer<typeof listGeofencesQuerySchema>;
    const scope = adminRegionFilter(actor);
    const rows = await prisma.geofence.findMany({
      where: { ...scope, ...(regionId && !scope.regionId ? { regionId } : {}), ...(includeInactive ? {} : { active: true }) },
      include,
      orderBy: [{ active: 'desc' }, { name: 'asc' }],
    });
    ok(res, rows.map(serializeGeofence));
  }),
);

geofenceRouter.post(
  '/hrms/geofences',
  ...manage,
  validateBody(createGeofenceSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const actor = actorOf(req);
    const input = req.body as z.infer<typeof createGeofenceSchema>;
    assertRegionAllowed(actor, input.regionId);
    const region = await prisma.region.findUnique({ where: { id: input.regionId } });
    if (!region) throw new BadRequestError('Branch (region) not found');
    const geofence = await prisma.geofence.create({ data: { ...input, createdById: actor.id }, include });
    await audit(prisma, { entityType: 'Geofence', entityId: geofence.id, action: 'CREATE', actor, to: input });
    ok(res, serializeGeofence(geofence), 201);
  }),
);

geofenceRouter.patch(
  '/hrms/geofences/:id',
  ...manage,
  validateBody(updateGeofenceSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const actor = actorOf(req);
    const input = req.body as z.infer<typeof updateGeofenceSchema>;
    const current = await prisma.geofence.findUnique({ where: { id: req.params.id } });
    if (!current) throw new NotFoundError('Geofence not found');
    assertRegionAllowed(actor, current.regionId);
    if (input.regionId && input.regionId !== current.regionId) {
      assertRegionAllowed(actor, input.regionId);
      if (!(await prisma.region.findUnique({ where: { id: input.regionId } }))) throw new BadRequestError('Branch (region) not found');
    }
    const geofence = await prisma.geofence.update({ where: { id: current.id }, data: input, include });
    await audit(prisma, {
      entityType: 'Geofence',
      entityId: geofence.id,
      action: 'UPDATE',
      actor,
      from: { latitude: Number(current.latitude), longitude: Number(current.longitude), radiusM: current.radiusM, active: current.active },
      to: input,
    });
    ok(res, serializeGeofence(geofence));
  }),
);
