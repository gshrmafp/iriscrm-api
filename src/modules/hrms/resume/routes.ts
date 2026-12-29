import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler';
import { ok } from '../../../core/http/response';
import { requireAuth } from '../../../core/middleware/requireAuth';
import { requirePermission } from '../../../core/middleware/requirePermission';
import { validateBody } from '../../../core/middleware/validate';
import { PERMISSIONS } from '../../../config/permissions';
import { actorOf } from '../attendance/common';
import { addSalaryRevisionSchema, putResumeSchema } from './dto';
import { resumeService } from './service';

export const resumeRouter = Router();

const view = [requireAuth, requirePermission(PERMISSIONS.HR_EMPLOYEE_RESUME_VIEW)];
const manage = [requireAuth, requirePermission(PERMISSIONS.HR_EMPLOYEE_RESUME_MANAGE)];

/**
 * @openapi
 * /hrms/employees/{id}/resume:
 *   get:
 *     summary: Resume — qualifications, experience, skills, references and salary history (HR / Super Admin only)
 *     tags: [HRMS Resume]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: OK }
 *   put:
 *     summary: Replace the resume lists and skills (HR). Salary is added separately and never edited.
 *     tags: [HRMS Resume]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [technicalExpertise, qualifications, experiences, references]
 *             properties:
 *               technicalExpertise: { type: array, items: { type: string } }
 *               qualifications: { type: array, items: { type: object, properties: { degree: { type: string }, institute: { type: string, nullable: true }, yearOfPassing: { type: integer, nullable: true }, grade: { type: string, nullable: true } } } }
 *               experiences: { type: array, items: { type: object, properties: { company: { type: string }, designation: { type: string, nullable: true }, fromDate: { type: string, format: date, nullable: true }, toDate: { type: string, format: date, nullable: true }, summary: { type: string, nullable: true } } } }
 *               references: { type: array, items: { type: object, properties: { name: { type: string }, relation: { type: string, nullable: true }, phone: { type: string, nullable: true }, email: { type: string, nullable: true } } } }
 *     responses:
 *       200: { description: The updated resume }
 */
resumeRouter.get('/hrms/employees/:id/resume', ...view, asyncHandler(async (req, res) => ok(res, await resumeService.get(actorOf(req), req.params.id))));
resumeRouter.put(
  '/hrms/employees/:id/resume',
  ...manage,
  validateBody(putResumeSchema),
  asyncHandler(async (req, res) => ok(res, await resumeService.put(actorOf(req), req.params.id, req.body))),
);

/**
 * @openapi
 * /hrms/employees/{id}/salary-revisions:
 *   post:
 *     summary: Add a salary revision (HR). Append-only — the latest revision in effect is the current salary structure. Amounts are stored encrypted.
 *     tags: [HRMS Resume]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [effectiveFrom, ctcAnnual]
 *             properties:
 *               effectiveFrom: { type: string, format: date }
 *               ctcAnnual: { type: number, example: 480000 }
 *               components: { type: array, items: { type: object, properties: { name: { type: string, example: Basic }, kind: { type: string, enum: [EARNING, DEDUCTION] }, monthly: { type: number, example: 20000 } } } }
 *               note: { type: string, nullable: true }
 *     responses:
 *       201: { description: The updated resume }
 */
resumeRouter.post(
  '/hrms/employees/:id/salary-revisions',
  ...manage,
  validateBody(addSalaryRevisionSchema),
  asyncHandler(async (req, res) => ok(res, await resumeService.addSalaryRevision(actorOf(req), req.params.id, req.body), 201)),
);
