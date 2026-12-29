import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { Prisma, RegularizationStatus, UserStatus } from '@prisma/client';
import { prisma } from '../../../core/db/prisma';
import { asyncHandler } from '../../../core/http/asyncHandler';
import { ok } from '../../../core/http/response';
import { requireAuth } from '../../../core/middleware/requireAuth';
import { requirePermission } from '../../../core/middleware/requirePermission';
import { validateBody, validateQuery } from '../../../core/middleware/validate';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../../core/errors/AppError';
import { AuthUser } from '../../../core/middleware/types';
import { PERMISSIONS } from '../../../config/permissions';
import { getEffectivePermissions } from '../../../core/rbac/effectivePermissions';
import { eventBus, DOMAIN_EVENTS } from '../../../core/events/eventBus';
import { env } from '../../../config/env';
import { audit } from '../_shared/audit';
import { addDays, isoDate, localDateTimeToUtc, todayInHrTimezone } from '../_shared/time';
import { recomputeDay } from './compute';
import { loadMyEmployee } from './punch';
import { actorOf, adminRegionFilter, assertRegionAllowed, resolveShift, shiftBounds } from './common';
import type { RegularizationDecidedPayload, RegularizationRequestedPayload } from './notifications';

const HOUR_MS = 3_600_000;
const dateOnly = z.coerce.date().transform((d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())));

export const createRegularizationSchema = z.object({
  workDate: dateOnly,
  requestedInAt: z.coerce.date(),
  requestedOutAt: z.coerce.date(),
  reason: z.string().trim().min(5, 'Please give a short reason').max(500),
});
export const decideSchema = z.object({ remark: z.string().trim().max(500).optional() });
export const inboxQuerySchema = z.object({ status: z.enum(['PENDING', 'ALL']).default('PENDING') });

const include = {
  employee: { select: { id: true, userId: true, alternateManagerId: true, user: { select: { name: true, regionId: true } } } },
} as const;

async function withPeople<T extends { approverUserId: string | null; decidedById: string | null }>(rows: T[]) {
  const ids = [...new Set(rows.flatMap((r) => [r.approverUserId, r.decidedById]).filter((v): v is string => !!v))];
  const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : [];
  const name = new Map(users.map((u) => [u.id, u.name]));
  return rows.map((r) => ({
    ...r,
    approverName: r.approverUserId ? name.get(r.approverUserId) ?? null : null,
    decidedByName: r.decidedById ? name.get(r.decidedById) ?? null : null,
  }));
}

async function canManage(actor: AuthUser) {
  return (await getEffectivePermissions(actor.id, actor.role)).has(PERMISSIONS.HR_ATTENDANCE_MANAGE);
}

export async function createRegularization(actor: AuthUser, input: z.infer<typeof createRegularizationSchema>) {
  const employee = await loadMyEmployee(actor);
  const today = todayInHrTimezone();
  if (input.workDate > today) throw new BadRequestError('You can only correct today or past days');
  if (input.workDate < addDays(today, -env.ATTENDANCE_REGULARIZE_WINDOW_DAYS)) {
    throw new BadRequestError(`Corrections are allowed for the last ${env.ATTENDANCE_REGULARIZE_WINDOW_DAYS} days only`);
  }
  if (input.requestedOutAt <= input.requestedInAt) throw new BadRequestError('Punch-out time must be after punch-in time');
  if (input.requestedOutAt.getTime() - input.requestedInAt.getTime() > 20 * HOUR_MS) throw new BadRequestError('A day cannot be longer than 20 hours');
  if (input.requestedOutAt > new Date()) throw new BadRequestError('Punch-out time cannot be in the future');

  // Times must sit around that day's shift (or the calendar day if no shift).
  const shift = await resolveShift(prisma, employee.id, employee.user.regionId, input.workDate);
  const window = shift ? shiftBounds(shift, input.workDate) : { startAt: localDateTimeToUtc(input.workDate, 0), endAt: localDateTimeToUtc(input.workDate, 1440) };
  if (input.requestedInAt.getTime() < window.startAt.getTime() - 12 * HOUR_MS || input.requestedOutAt.getTime() > window.endAt.getTime() + 12 * HOUR_MS) {
    throw new BadRequestError("The times don't match that work day");
  }

  const user = await prisma.user.findUnique({ where: { id: actor.id }, select: { reportingTo: { select: { id: true, status: true } } } });
  const approverUserId = user?.reportingTo?.status === UserStatus.ACTIVE ? user.reportingTo.id : null;

  try {
    const request = await prisma.$transaction(async (tx) => {
      const created = await tx.regularizationRequest.create({ data: { ...input, employeeId: employee.id, approverUserId } });
      await audit(tx, { entityType: 'RegularizationRequest', entityId: created.id, action: 'CREATE', actor, to: { workDate: isoDate(input.workDate), approverUserId } });
      return created;
    });
    eventBus.publish<RegularizationRequestedPayload>(DOMAIN_EVENTS.REGULARIZATION_REQUESTED, {
      requestId: request.id,
      approverUserId,
      employeeName: employee.user.name,
      workDate: isoDate(input.workDate),
    });
    return request;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictError('You already have a pending request for this day');
    }
    throw error;
  }
}

async function decide(actor: AuthUser, id: string, approve: boolean, remark?: string) {
  const request = await prisma.regularizationRequest.findUnique({ where: { id }, include });
  if (!request) throw new NotFoundError('Request not found');
  if (request.employee.userId === actor.id) throw new ForbiddenError('You cannot decide your own request');
  // The alternate reporting manager may act wherever the reporting manager could.
  const isApprover =
    request.approverUserId === actor.id || (!!request.approverUserId && request.employee.alternateManagerId === actor.id);
  if (!isApprover) {
    if (!(await canManage(actor))) throw new ForbiddenError('You are not the approver for this request');
    assertRegionAllowed(actor, request.employee.user.regionId);
  }
  if (request.status !== RegularizationStatus.PENDING) throw new ConflictError(`This request is already ${request.status.toLowerCase()}`);

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.regularizationRequest.update({
      where: { id },
      data: {
        status: approve ? RegularizationStatus.APPROVED : RegularizationStatus.REJECTED,
        decidedById: actor.id,
        decidedAt: new Date(),
        decisionRemark: remark ?? null,
      },
    });
    if (approve) await recomputeDay(tx, request.employeeId, request.workDate);
    await audit(tx, { entityType: 'RegularizationRequest', entityId: id, action: approve ? 'APPROVE' : 'REJECT', actor, remark });
    return row;
  });
  eventBus.publish<RegularizationDecidedPayload>(DOMAIN_EVENTS.REGULARIZATION_DECIDED, {
    requestId: id,
    employeeUserId: request.employee.userId,
    approved: approve,
    workDate: isoDate(request.workDate),
    remark,
  });
  return updated;
}

export const regularizationRouter = Router();
const self = [requireAuth, requirePermission(PERMISSIONS.HR_ATTENDANCE_SELF)];

/**
 * @openapi
 * /hrms/regularizations:
 *   post:
 *     summary: Ask to correct a day's attendance (missed or wrong punch). Goes to your reporting manager, or HR if you have none.
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [workDate, requestedInAt, requestedOutAt, reason]
 *             properties:
 *               workDate: { type: string, format: date }
 *               requestedInAt: { type: string, format: date-time }
 *               requestedOutAt: { type: string, format: date-time }
 *               reason: { type: string }
 *     responses:
 *       201: { description: Created }
 *       409: { description: A pending request already exists for that day }
 * /hrms/regularizations/mine:
 *   get:
 *     summary: My regularization requests (latest 100)
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 * /hrms/regularizations/inbox:
 *   get:
 *     summary: Requests waiting for me — assigned to me as manager, plus (for HR) every request in my branch
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [PENDING, ALL] } }
 *     responses:
 *       200: { description: OK }
 * /hrms/regularizations/{id}/cancel:
 *   post:
 *     summary: Cancel my pending request
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: OK }
 * /hrms/regularizations/{id}/approve:
 *   post:
 *     summary: Approve — the day is recomputed from the requested times (status REGULARIZED)
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               remark: { type: string }
 *     responses:
 *       200: { description: OK }
 * /hrms/regularizations/{id}/reject:
 *   post:
 *     summary: Reject a request
 *     tags: [HRMS Attendance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               remark: { type: string }
 *     responses:
 *       200: { description: OK }
 */
regularizationRouter.post(
  '/hrms/regularizations',
  ...self,
  validateBody(createRegularizationSchema),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await createRegularization(actorOf(req), req.body), 201);
  }),
);

regularizationRouter.get(
  '/hrms/regularizations/mine',
  ...self,
  asyncHandler(async (req: Request, res: Response) => {
    const employee = await loadMyEmployee(actorOf(req));
    const rows = await prisma.regularizationRequest.findMany({ where: { employeeId: employee.id }, orderBy: { createdAt: 'desc' }, take: 100 });
    ok(res, await withPeople(rows));
  }),
);

regularizationRouter.get(
  '/hrms/regularizations/inbox',
  ...self,
  validateQuery(inboxQuerySchema),
  asyncHandler(async (req: Request, res: Response) => {
    const actor = actorOf(req);
    const { status } = req.query as z.infer<typeof inboxQuerySchema>;
    const scope = adminRegionFilter(actor);
    const mine: Prisma.RegularizationRequestWhereInput = {
      OR: [{ approverUserId: actor.id }, { approverUserId: { not: null }, employee: { alternateManagerId: actor.id } }],
    };
    const where: Prisma.RegularizationRequestWhereInput = {
      ...(status === 'PENDING' ? { status: RegularizationStatus.PENDING } : {}),
      employee: { userId: { not: actor.id } },
      OR: (await canManage(actor)) ? [mine, { employee: scope.regionId ? { user: { regionId: scope.regionId } } : {} }] : [mine],
    };
    const rows = await prisma.regularizationRequest.findMany({ where, include, orderBy: [{ status: 'asc' }, { createdAt: 'desc' }], take: 200 });
    ok(res, await withPeople(rows));
  }),
);

regularizationRouter.post(
  '/hrms/regularizations/:id/cancel',
  ...self,
  asyncHandler(async (req: Request, res: Response) => {
    const actor = actorOf(req);
    const request = await prisma.regularizationRequest.findUnique({ where: { id: req.params.id }, include });
    if (!request || request.employee.userId !== actor.id) throw new NotFoundError('Request not found');
    if (request.status !== RegularizationStatus.PENDING) throw new ConflictError('Only pending requests can be cancelled');
    const updated = await prisma.regularizationRequest.update({ where: { id: request.id }, data: { status: RegularizationStatus.CANCELLED } });
    await audit(prisma, { entityType: 'RegularizationRequest', entityId: request.id, action: 'CANCEL', actor });
    ok(res, updated);
  }),
);

regularizationRouter.post(
  '/hrms/regularizations/:id/approve',
  ...self,
  validateBody(decideSchema),
  asyncHandler(async (req: Request, res: Response) => ok(res, await decide(actorOf(req), req.params.id, true, req.body.remark))),
);

regularizationRouter.post(
  '/hrms/regularizations/:id/reject',
  ...self,
  validateBody(decideSchema),
  asyncHandler(async (req: Request, res: Response) => ok(res, await decide(actorOf(req), req.params.id, false, req.body.remark))),
);
