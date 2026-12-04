import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../../core/db/prisma';
import { asyncHandler } from '../../../core/http/asyncHandler';
import { ok } from '../../../core/http/response';
import { requireAuth } from '../../../core/middleware/requireAuth';
import { requirePermission } from '../../../core/middleware/requirePermission';
import { validateBody, validateQuery } from '../../../core/middleware/validate';
import { BadRequestError, ConflictError, NotFoundError } from '../../../core/errors/AppError';
import { PERMISSIONS } from '../../../config/permissions';
import { audit } from '../_shared/audit';
import { addDays } from '../_shared/time';
import { actorOf, adminRegionFilter, assertRegionAllowed } from './common';

const minute = z.coerce.number().int().min(0).max(1439);

const shiftShape = {
  name: z.string().trim().min(1).max(60),
  startMinute: minute,
  endMinute: minute,
  graceMinutes: z.coerce.number().int().min(0).max(240).default(15),
  halfDayMinutes: z.coerce.number().int().min(0).max(1440).default(240),
  fullDayMinutes: z.coerce.number().int().min(1).max(1440).default(480),
  weeklyOffs: z.array(z.coerce.number().int().min(0).max(6)).max(7).default([0]),
  autoCheckoutAfterMinutes: z.coerce.number().int().min(30).max(720).default(240),
  reminderBeforeEndMinutes: z.coerce.number().int().min(0).max(240).default(0),
  isOrgDefault: z.boolean().default(false),
};

const checkShift = (s: { startMinute?: number; endMinute?: number; halfDayMinutes?: number; fullDayMinutes?: number }) =>
  !(s.startMinute !== undefined && s.endMinute !== undefined && s.startMinute === s.endMinute) &&
  !(s.halfDayMinutes !== undefined && s.fullDayMinutes !== undefined && s.halfDayMinutes > s.fullDayMinutes);
const shiftRuleMessage = { message: 'Start and end must differ, and half-day minutes cannot exceed full-day minutes' };

export const createShiftSchema = z.object(shiftShape).refine(checkShift, shiftRuleMessage);
export const updateShiftSchema = z
  .object({
    name: shiftShape.name.optional(),
    startMinute: minute.optional(),
    endMinute: minute.optional(),
    graceMinutes: z.coerce.number().int().min(0).max(240).optional(),
    halfDayMinutes: z.coerce.number().int().min(0).max(1440).optional(),
    fullDayMinutes: z.coerce.number().int().min(1).max(1440).optional(),
    weeklyOffs: z.array(z.coerce.number().int().min(0).max(6)).max(7).optional(),
    autoCheckoutAfterMinutes: z.coerce.number().int().min(30).max(720).optional(),
    reminderBeforeEndMinutes: z.coerce.number().int().min(0).max(240).optional(),
    isOrgDefault: z.boolean().optional(),
    active: z.boolean().optional(),
  })
  .refine(checkShift, shiftRuleMessage);

export const assignShiftSchema = z.object({
  employeeIds: z.array(z.string().min(1)).min(1).max(500), // Employee.id or employee code (User.id)
  shiftId: z.string().min(1),
  effectiveFrom: z.coerce.date(),
});

export const listAssignmentsQuerySchema = z.object({ employeeId: z.string().optional() });
export const regionDefaultSchema = z.object({ shiftId: z.string().min(1).nullable() });

export const shiftRouter = Router();
const manage = [requireAuth, requirePermission(PERMISSIONS.HR_SHIFT_MANAGE)];

/**
 * @openapi
 * /hrms/shifts:
 *   get:
 *     summary: Shifts (times are minutes after local midnight; endMinute <= startMinute means overnight)
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 *   post:
 *     summary: Create a shift
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/ShiftInput' }
 *     responses:
 *       201: { description: Created }
 * /hrms/shifts/{id}:
 *   patch:
 *     summary: Update a shift (active=false to retire it)
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/ShiftInput' }
 *     responses:
 *       200: { description: OK }
 * components:
 *   schemas:
 *     ShiftInput:
 *       type: object
 *       properties:
 *         name: { type: string, example: "General" }
 *         startMinute: { type: integer, example: 570, description: "09:30" }
 *         endMinute: { type: integer, example: 1110, description: "18:30" }
 *         graceMinutes: { type: integer, example: 15 }
 *         halfDayMinutes: { type: integer, example: 240 }
 *         fullDayMinutes: { type: integer, example: 480 }
 *         weeklyOffs: { type: array, items: { type: integer }, example: [0] }
 *         autoCheckoutAfterMinutes: { type: integer, example: 240 }
 *         reminderBeforeEndMinutes: { type: integer, example: 0 }
 *         isOrgDefault: { type: boolean }
 *         active: { type: boolean }
 */
shiftRouter.get(
  '/hrms/shifts',
  requireAuth,
  requirePermission(PERMISSIONS.HR_ATTENDANCE_SELF),
  asyncHandler(async (_req: Request, res: Response) => {
    const shifts = await prisma.shift.findMany({
      include: { _count: { select: { assignments: true, regionsDefault: true } } },
      orderBy: [{ active: 'desc' }, { isOrgDefault: 'desc' }, { name: 'asc' }],
    });
    ok(res, shifts.map(({ _count, ...s }) => ({ ...s, assignmentCount: _count.assignments, branchDefaultCount: _count.regionsDefault })));
  }),
);

shiftRouter.post(
  '/hrms/shifts',
  ...manage,
  validateBody(createShiftSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const actor = actorOf(req);
    const input = req.body as z.infer<typeof createShiftSchema>;
    if (await prisma.shift.findUnique({ where: { name: input.name } })) throw new ConflictError('A shift with this name already exists');
    const shift = await prisma.$transaction(async (tx) => {
      if (input.isOrgDefault) await tx.shift.updateMany({ where: { isOrgDefault: true }, data: { isOrgDefault: false } });
      const created = await tx.shift.create({ data: { ...input, weeklyOffs: [...new Set(input.weeklyOffs)].sort() } });
      await audit(tx, { entityType: 'Shift', entityId: created.id, action: 'CREATE', actor, to: input });
      return created;
    });
    ok(res, shift, 201);
  }),
);

shiftRouter.patch(
  '/hrms/shifts/:id',
  ...manage,
  validateBody(updateShiftSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const actor = actorOf(req);
    const input = req.body as z.infer<typeof updateShiftSchema>;
    const current = await prisma.shift.findUnique({ where: { id: req.params.id } });
    if (!current) throw new NotFoundError('Shift not found');
    const merged = { ...current, ...input };
    if (!checkShift(merged)) throw new BadRequestError(shiftRuleMessage.message);
    if (input.name && input.name !== current.name && (await prisma.shift.findUnique({ where: { name: input.name } }))) {
      throw new ConflictError('A shift with this name already exists');
    }
    if (current.isOrgDefault && (input.isOrgDefault === false || input.active === false)) {
      throw new BadRequestError('Make another shift the organisation default first');
    }
    const shift = await prisma.$transaction(async (tx) => {
      if (input.isOrgDefault) await tx.shift.updateMany({ where: { isOrgDefault: true, id: { not: current.id } }, data: { isOrgDefault: false } });
      const data = input.weeklyOffs ? { ...input, weeklyOffs: [...new Set(input.weeklyOffs)].sort() } : input;
      const updated = await tx.shift.update({ where: { id: current.id }, data });
      await audit(tx, { entityType: 'Shift', entityId: current.id, action: 'UPDATE', actor, to: input });
      return updated;
    });
    ok(res, shift);
  }),
);

/**
 * @openapi
 * /hrms/shifts/assignments:
 *   get:
 *     summary: Shift assignments (own branch; Super Admin sees all)
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: employeeId, schema: { type: string } }
 *     responses:
 *       200: { description: OK }
 *   post:
 *     summary: Assign a shift to employees from a date. Each employee's current assignment ends the day before; later-dated ones are replaced.
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [employeeIds, shiftId, effectiveFrom]
 *             properties:
 *               employeeIds: { type: array, items: { type: string } }
 *               shiftId: { type: string }
 *               effectiveFrom: { type: string, format: date }
 *     responses:
 *       200: { description: "{ assigned }" }
 */
shiftRouter.get(
  '/hrms/shifts/assignments',
  ...manage,
  validateQuery(listAssignmentsQuerySchema),
  asyncHandler(async (req: Request, res: Response) => {
    const actor = actorOf(req);
    const { employeeId } = req.query as z.infer<typeof listAssignmentsQuerySchema>;
    const scope = adminRegionFilter(actor);
    const rows = await prisma.shiftAssignment.findMany({
      where: {
        employee: {
          ...(scope.regionId ? { user: { regionId: scope.regionId } } : {}),
          ...(employeeId ? { OR: [{ id: employeeId }, { userId: employeeId }] } : {}),
        },
      },
      include: { shift: { select: { id: true, name: true } }, employee: { select: { id: true, userId: true, user: { select: { name: true } } } } },
      orderBy: [{ effectiveFrom: 'desc' }],
      take: 500,
    });
    ok(res, rows);
  }),
);

shiftRouter.post(
  '/hrms/shifts/assignments',
  ...manage,
  validateBody(assignShiftSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const actor = actorOf(req);
    const { employeeIds, shiftId, effectiveFrom } = req.body as z.infer<typeof assignShiftSchema>;
    const shift = await prisma.shift.findUnique({ where: { id: shiftId } });
    if (!shift || !shift.active) throw new BadRequestError('Shift not found');
    const employees = await prisma.employee.findMany({
      where: { OR: [{ id: { in: employeeIds } }, { userId: { in: employeeIds } }] },
      select: { id: true, user: { select: { regionId: true } } },
    });
    if (employees.length === 0) throw new BadRequestError('No matching employees');
    for (const e of employees) assertRegionAllowed(actor, e.user.regionId);
    const from = new Date(Date.UTC(effectiveFrom.getUTCFullYear(), effectiveFrom.getUTCMonth(), effectiveFrom.getUTCDate()));

    await prisma.$transaction(async (tx) => {
      for (const e of employees) {
        // Assignments starting on/after the new date are superseded.
        await tx.shiftAssignment.deleteMany({ where: { employeeId: e.id, effectiveFrom: { gte: from } } });
        // The one running at that date ends the day before.
        await tx.shiftAssignment.updateMany({
          where: { employeeId: e.id, effectiveFrom: { lt: from }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: from } }] },
          data: { effectiveTo: addDays(from, -1) },
        });
        await tx.shiftAssignment.create({ data: { employeeId: e.id, shiftId, effectiveFrom: from, createdById: actor.id } });
      }
      await audit(tx, {
        entityType: 'Shift',
        entityId: shiftId,
        action: 'ASSIGN',
        actor,
        to: { employees: employees.map((e) => e.id), effectiveFrom: from.toISOString().slice(0, 10) },
      });
    });
    ok(res, { assigned: employees.length });
  }),
);

/**
 * @openapi
 * /hrms/shifts/region-default/{regionId}:
 *   put:
 *     summary: Set (or clear with null) a branch's default shift
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: regionId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [shiftId]
 *             properties:
 *               shiftId: { type: string, nullable: true }
 *     responses:
 *       200: { description: OK }
 */
shiftRouter.put(
  '/hrms/shifts/region-default/:regionId',
  ...manage,
  validateBody(regionDefaultSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const actor = actorOf(req);
    const { shiftId } = req.body as z.infer<typeof regionDefaultSchema>;
    const region = await prisma.region.findUnique({ where: { id: req.params.regionId } });
    if (!region) throw new NotFoundError('Branch not found');
    assertRegionAllowed(actor, region.id);
    if (shiftId) {
      const shift = await prisma.shift.findUnique({ where: { id: shiftId } });
      if (!shift || !shift.active) throw new BadRequestError('Shift not found');
    }
    const updated = await prisma.region.update({ where: { id: region.id }, data: { defaultShiftId: shiftId } });
    await audit(prisma, { entityType: 'Region', entityId: region.id, action: 'DEFAULT_SHIFT', actor, from: region.defaultShiftId, to: shiftId });
    ok(res, { regionId: updated.id, defaultShiftId: updated.defaultShiftId });
  }),
);

// Branches with their default shift — for the settings page.
shiftRouter.get(
  '/hrms/shifts/region-defaults',
  ...manage,
  asyncHandler(async (req: Request, res: Response) => {
    const actor = actorOf(req);
    const scope = adminRegionFilter(actor);
    const regions = await prisma.region.findMany({
      where: { active: true, ...(scope.regionId ? { id: scope.regionId } : {}) },
      select: { id: true, code: true, name: true, defaultShift: { select: { id: true, name: true } } },
      orderBy: { name: 'asc' },
    });
    ok(res, regions);
  }),
);

