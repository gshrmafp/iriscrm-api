import { Request, Router } from 'express';
import { asyncHandler } from '../../core/http/asyncHandler';
import { ok } from '../../core/http/response';
import { requireAuth } from '../../core/middleware/requireAuth';
import { requireAnyPermission, requirePermission } from '../../core/middleware/requirePermission';
import { validateBody, validateQuery } from '../../core/middleware/validate';
import { UnauthorizedError } from '../../core/errors/AppError';
import { PERMISSIONS } from '../../config/permissions';
import {
  SIMPLE_MASTERS,
  SimpleMasterKind,
  addTravelRateSchema,
  createGroupSchema,
  createSimpleSchema,
  groupService,
  listSimpleQuerySchema,
  setMembersSchema,
  simpleMasterService,
  travelRateService,
  updateGroupSchema,
  updateSimpleSchema,
} from './service';

export const mastersRouter = Router();

const actor = (req: Request) => {
  if (!req.user) throw new UnauthorizedError();
  return req.user;
};

const masterManage = requirePermission(PERMISSIONS.ADMIN_MASTER_MANAGE);
// Units and brands belong to the catalog too.
const catalogMasterManage = requireAnyPermission(PERMISSIONS.ADMIN_MASTER_MANAGE, PERMISSIONS.SALES_CATALOG_MANAGE);
const writeGuard = (kind: SimpleMasterKind) => (kind === 'banks' ? masterManage : catalogMasterManage);

/**
 * @openapi
 * /masters/{kind}:
 *   get:
 *     summary: A master list — banks, units or brands. Any signed-in user (dropdowns); active entries only unless includeInactive=true. Each entry has `usage` (how many records use it).
 *     tags: [Masters]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: kind, required: true, schema: { type: string, enum: [banks, units, brands] } }
 *       - { in: query, name: includeInactive, schema: { type: boolean } }
 *     responses:
 *       200: { description: OK }
 *   post:
 *     summary: Add an entry (banks — admin.master.manage; units / brands — admin.master.manage or sales.catalog.manage)
 *     tags: [Masters]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: kind, required: true, schema: { type: string, enum: [banks, units, brands] } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [name], properties: { name: { type: string } } }
 *     responses:
 *       201: { description: Created }
 *       409: { description: Name already exists }
 * /masters/{kind}/{id}:
 *   patch:
 *     summary: Rename or (de)activate an entry
 *     tags: [Masters]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: kind, required: true, schema: { type: string, enum: [banks, units, brands] } }
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { name: { type: string }, active: { type: boolean } } }
 *     responses:
 *       200: { description: OK }
 *   delete:
 *     summary: Delete an unused entry. 409 MASTER_IN_USE when something uses it — deactivate instead.
 *     tags: [Masters]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: kind, required: true, schema: { type: string, enum: [banks, units, brands] } }
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Deleted }
 *       409: { description: In use }
 */
for (const kind of SIMPLE_MASTERS) {
  mastersRouter.get(
    `/masters/${kind}`,
    requireAuth,
    validateQuery(listSimpleQuerySchema),
    asyncHandler(async (req, res) => ok(res, await simpleMasterService.list(kind, (req.query as unknown as { includeInactive: boolean }).includeInactive))),
  );
  mastersRouter.post(
    `/masters/${kind}`,
    requireAuth,
    writeGuard(kind),
    validateBody(createSimpleSchema),
    asyncHandler(async (req, res) => ok(res, await simpleMasterService.create(actor(req), kind, req.body.name), 201)),
  );
  mastersRouter.patch(
    `/masters/${kind}/:id`,
    requireAuth,
    writeGuard(kind),
    validateBody(updateSimpleSchema),
    asyncHandler(async (req, res) => ok(res, await simpleMasterService.update(actor(req), kind, req.params.id, req.body))),
  );
  mastersRouter.delete(
    `/masters/${kind}/:id`,
    requireAuth,
    writeGuard(kind),
    asyncHandler(async (req, res) => ok(res, await simpleMasterService.remove(actor(req), kind, req.params.id))),
  );
}

/**
 * @openapi
 * /masters/employee-groups:
 *   get:
 *     summary: Employee groups with member counts (any signed-in user)
 *     tags: [Masters]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: includeInactive, schema: { type: boolean } }
 *     responses:
 *       200: { description: OK }
 *   post:
 *     summary: Create a group (admin.master.manage)
 *     tags: [Masters]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [name], properties: { name: { type: string }, description: { type: string, nullable: true } } }
 *     responses:
 *       201: { description: Created }
 * /masters/employee-groups/{id}:
 *   get:
 *     summary: A group with its members (admin.master.manage)
 *     tags: [Masters]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: OK }
 *   patch:
 *     summary: Rename, describe or (de)activate a group
 *     tags: [Masters]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { name: { type: string }, description: { type: string, nullable: true }, active: { type: boolean } } }
 *     responses:
 *       200: { description: OK }
 *   delete:
 *     summary: Delete an empty group. 409 MASTER_IN_USE when it has members.
 *     tags: [Masters]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Deleted }
 * /masters/employee-groups/{id}/members:
 *   put:
 *     summary: Replace the group's members
 *     tags: [Masters]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [employeeIds], properties: { employeeIds: { type: array, items: { type: string } } } }
 *     responses:
 *       200: { description: The group with members }
 */
mastersRouter.get(
  '/masters/employee-groups',
  requireAuth,
  validateQuery(listSimpleQuerySchema),
  asyncHandler(async (req, res) => ok(res, await groupService.list((req.query as unknown as { includeInactive: boolean }).includeInactive))),
);
mastersRouter.post('/masters/employee-groups', requireAuth, masterManage, validateBody(createGroupSchema), asyncHandler(async (req, res) => ok(res, await groupService.create(actor(req), req.body), 201)));
mastersRouter.get('/masters/employee-groups/:id', requireAuth, masterManage, asyncHandler(async (req, res) => ok(res, await groupService.get(req.params.id))));
mastersRouter.patch('/masters/employee-groups/:id', requireAuth, masterManage, validateBody(updateGroupSchema), asyncHandler(async (req, res) => ok(res, await groupService.update(actor(req), req.params.id, req.body))));
mastersRouter.delete('/masters/employee-groups/:id', requireAuth, masterManage, asyncHandler(async (req, res) => ok(res, await groupService.remove(actor(req), req.params.id))));
mastersRouter.put(
  '/masters/employee-groups/:id/members',
  requireAuth,
  masterManage,
  validateBody(setMembersSchema),
  asyncHandler(async (req, res) => ok(res, await groupService.setMembers(actor(req), req.params.id, req.body.employeeIds))),
);

/**
 * @openapi
 * /masters/travel-rates:
 *   get:
 *     summary: Per-km travel rates — current rate per vehicle type and the full history (any signed-in user)
 *     tags: [Masters]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ current: { TWO_WHEELER, FOUR_WHEELER }, history }" }
 *   post:
 *     summary: Add a new rate from a date (finance.travel_rate.manage). Rates are never edited — a change is a new entry.
 *     tags: [Masters]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [vehicleType, ratePerKm, effectiveFrom]
 *             properties:
 *               vehicleType: { type: string, enum: [TWO_WHEELER, FOUR_WHEELER] }
 *               ratePerKm: { type: number, example: 4.5 }
 *               effectiveFrom: { type: string, format: date }
 *               note: { type: string, nullable: true }
 *     responses:
 *       201: { description: Updated rates }
 */
mastersRouter.get('/masters/travel-rates', requireAuth, asyncHandler(async (_req, res) => ok(res, await travelRateService.list())));
mastersRouter.post(
  '/masters/travel-rates',
  requireAuth,
  requirePermission(PERMISSIONS.FINANCE_TRAVEL_RATE_MANAGE),
  validateBody(addTravelRateSchema),
  asyncHandler(async (req, res) => ok(res, await travelRateService.add(actor(req), req.body), 201)),
);
