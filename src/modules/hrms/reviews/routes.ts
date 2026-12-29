import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler';
import { ok } from '../../../core/http/response';
import { requireAuth } from '../../../core/middleware/requireAuth';
import { requirePermission } from '../../../core/middleware/requirePermission';
import { validateBody, validateQuery } from '../../../core/middleware/validate';
import { PERMISSIONS } from '../../../config/permissions';
import { actorOf } from '../attendance/common';
import { addReviewNoteSchema, missingQuerySchema, reviewService } from './service';

export const reviewRouter = Router();

const review = [requireAuth, requirePermission(PERMISSIONS.HR_EMPLOYEE_REVIEW)];

/**
 * @openapi
 * /hrms/employees/{id}/review-notes:
 *   get:
 *     summary: HR / manager inputs for a person, newest month first. HR in scope and the person's reporting or alternate manager only — never the person themself.
 *     tags: [HRMS HR Inputs]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ employeeId, canAddAs, notes }" }
 *   post:
 *     summary: Add an input for a month. Inputs can never be edited or deleted.
 *     tags: [HRMS HR Inputs]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [period, category, note]
 *             properties:
 *               period: { type: string, example: "2026-12" }
 *               category: { type: string, enum: [PERFORMANCE, BEHAVIOUR, TRAINING, ATTENDANCE, GENERAL] }
 *               rating: { type: integer, minimum: 1, maximum: 5, nullable: true }
 *               note: { type: string }
 *     responses:
 *       201: { description: The new input }
 */
reviewRouter.get('/hrms/employees/:id/review-notes', ...review, asyncHandler(async (req, res) => ok(res, await reviewService.list(actorOf(req), req.params.id))));
reviewRouter.post(
  '/hrms/employees/:id/review-notes',
  ...review,
  validateBody(addReviewNoteSchema),
  asyncHandler(async (req, res) => ok(res, await reviewService.add(actorOf(req), req.params.id, req.body), 201)),
);

/**
 * @openapi
 * /hrms/review-notes/missing:
 *   get:
 *     summary: People in HR's scope with no input for a month (default last month)
 *     tags: [HRMS HR Inputs]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: period, schema: { type: string, example: "2026-11" } }
 *     responses:
 *       200: { description: "{ period, people }" }
 */
reviewRouter.get(
  '/hrms/review-notes/missing',
  ...review,
  validateQuery(missingQuerySchema),
  asyncHandler(async (req, res) => ok(res, await reviewService.missing(actorOf(req), (req.query as { period?: Date }).period))),
);
