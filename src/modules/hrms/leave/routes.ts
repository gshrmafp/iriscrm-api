import { Router, Request, Response, NextFunction } from 'express';
import { limits, onlyCsv } from '../../../core/rateLimit/rateLimit';
import multer from 'multer';
import { z } from 'zod';
import { asyncHandler } from '../../../core/http/asyncHandler';
import { ok } from '../../../core/http/response';
import { requireAuth } from '../../../core/middleware/requireAuth';
import { requirePermission } from '../../../core/middleware/requirePermission';
import { validateBody, validateQuery } from '../../../core/middleware/validate';
import { BadRequestError } from '../../../core/errors/AppError';
import { prisma } from '../../../core/db/prisma';
import { PERMISSIONS, CROSS_REGION_ROLES } from '../../../config/permissions';
import { audit } from '../_shared/audit';
import { todayInHrTimezone } from '../_shared/time';
import { actorOf } from '../attendance/common';
import { leaveError } from './calc';
import { canManageLeave } from './data';
import { applySchema, attachmentFile, cancel, cancelSchema, dateOnly, decide, decideSchema, getRequest, myRequests, preview, previewSchema, apply } from './requests';
import { cancelClaim, claim, claimSchema, decideClaim, eligibleDays, myClaims } from './compoff';
import {
  adjustBalance,
  adjustSchema,
  createHoliday,
  createType,
  deleteType,
  createTypeSchema,
  deleteHoliday,
  employeeBalances,
  employeeLedger,
  holidayImportSchema,
  holidaySchema,
  holidayUpdateSchema,
  importHolidays,
  importOpeningBalances,
  listHolidays,
  listTypes,
  openingImportSchema,
  updateHoliday,
  updateType,
  updateTypeSchema,
} from './admin';
import {
  balanceReport,
  openingBalances,
  openingTemplateCsv,
  balanceReportCsv,
  calendarQuery,
  inbox,
  inboxQuery,
  type InboxQuery,
  listQuery,
  listRequests,
  myBalances,
  myLedger,
  reportQuery,
  requestsCsv,
  teamCalendar,
  upcomingHolidays,
  whoIsOff,
  yearQuery,
} from './reads';
import { runMonthlyAccrual } from '../../../jobs/leave';

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const attachmentUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1 } }).single('attachment');
function receiveAttachment(req: Request, res: Response, next: NextFunction) {
  attachmentUpload(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') return next(leaveError(400, 'ATTACHMENT_TOO_LARGE', 'The attachment must be 5 MB or smaller'));
    return next(new BadRequestError(err instanceof Error ? err.message : 'Invalid upload'));
  });
}

const sendCsv = (res: Response, name: string, csv: string) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send(`\uFEFF${csv}`); // BOM so Excel opens UTF-8 names correctly
};

export const leaveRouter = Router();
const self = [requireAuth, requirePermission(PERMISSIONS.HR_LEAVE_APPLY)];
const manage = [requireAuth, requirePermission(PERMISSIONS.HR_LEAVE_MANAGE)];
const holidays = [requireAuth, requirePermission(PERMISSIONS.HR_HOLIDAY_MANAGE)];
const idParam = z.object({ id: z.string().min(1) });
const param = (req: Request) => idParam.parse(req.params).id;

/**
 * @openapi
 * /hrms/leave/types:
 *   get:
 *     summary: Leave types (policies). `includeInactive=true` needs hr.leave.manage.
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: includeInactive, schema: { type: boolean } }]
 *     responses: { 200: { description: OK } }
 *   post:
 *     summary: Create a leave type (hr.leave.manage)
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 201: { description: Created } }
 * /hrms/leave/types/{id}:
 *   patch:
 *     summary: Edit a leave type's rules (hr.leave.manage). Code and kind can't change.
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 *   delete:
 *     summary: Delete a leave type that has never been used (hr.leave.manage). Used types return 409 — mark them inactive instead.
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: Deleted }, 409: { description: Type has leave history } }
 */
leaveRouter.get(
  '/hrms/leave/types',
  ...self,
  asyncHandler(async (req, res) => {
    const includeInactive = req.query.includeInactive === 'true' && (await canManageLeave(actorOf(req)));
    ok(res, await listTypes(includeInactive));
  }),
);
leaveRouter.post('/hrms/leave/types', ...manage, validateBody(createTypeSchema), asyncHandler(async (req, res) => ok(res, await createType(actorOf(req), req.body), 201)));
leaveRouter.patch('/hrms/leave/types/:id', ...manage, validateBody(updateTypeSchema), asyncHandler(async (req, res) => ok(res, await updateType(actorOf(req), param(req), req.body))));
leaveRouter.delete('/hrms/leave/types/:id', ...manage, asyncHandler(async (req, res) => ok(res, await deleteType(actorOf(req), param(req)))));

/**
 * @openapi
 * /hrms/leave/me/balances:
 *   get:
 *     summary: Your balance per leave type for a year (opening, accrued, used, pending, available)
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: year, schema: { type: integer } }]
 *     responses: { 200: { description: OK } }
 * /hrms/leave/me/ledger:
 *   get:
 *     summary: Every credit and debit on your leave balances for a year
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 * /hrms/leave/me/requests:
 *   get:
 *     summary: Your leave requests touching a year, newest first
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 */
leaveRouter.get('/hrms/leave/me/balances', ...self, validateQuery(yearQuery), asyncHandler(async (req, res) => ok(res, await myBalances(actorOf(req), Number((req.query as unknown as { year: number }).year)))));
leaveRouter.get('/hrms/leave/me/ledger', ...self, validateQuery(yearQuery), asyncHandler(async (req, res) => ok(res, await myLedger(actorOf(req), Number((req.query as unknown as { year: number }).year)))));
leaveRouter.get('/hrms/leave/me/requests', ...self, validateQuery(yearQuery), asyncHandler(async (req, res) => ok(res, await myRequests(actorOf(req), Number((req.query as unknown as { year: number }).year)))));

/**
 * @openapi
 * /hrms/leave/preview:
 *   post:
 *     summary: Count the days a leave would take and check the rules without saving. A broken rule comes back as `issue` (e.g. INSUFFICIENT_BALANCE with a Loss-of-Pay hint).
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [leaveTypeId, fromDate, toDate]
 *             properties:
 *               leaveTypeId: { type: string }
 *               fromDate: { type: string, format: date }
 *               toDate: { type: string, format: date }
 *               fromSession: { type: string, enum: [FULL, FIRST_HALF, SECOND_HALF] }
 *               toSession: { type: string, enum: [FULL, FIRST_HALF] }
 *               hasAttachment: { type: boolean }
 *     responses: { 200: { description: OK } }
 * /hrms/leave/requests:
 *   post:
 *     summary: Apply for leave (JSON, or multipart with an optional `attachment` file ≤ 5 MB). Goes to your manager, then HR.
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 201: { description: Created }, 409: { description: Overlaps another leave }, 422: { description: Not enough balance } }
 *   get:
 *     summary: All leave requests in your branch with filters (hr.leave.manage). `format=csv` downloads them.
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 */
leaveRouter.post('/hrms/leave/preview', ...self, validateBody(previewSchema), asyncHandler(async (req, res) => ok(res, await preview(actorOf(req), req.body))));
leaveRouter.post(
  '/hrms/leave/requests',
  ...self,
  limits.heavy,
  receiveAttachment,
  validateBody(applySchema),
  asyncHandler(async (req, res) => ok(res, await apply(actorOf(req), req.body, req.file), 201)),
);
leaveRouter.get(
  '/hrms/leave/requests',
  ...manage,
  onlyCsv(limits.heavy),
  validateQuery(listQuery),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof listQuery>;
    if (req.query.format === 'csv') return sendCsv(res, 'leave-requests.csv', await requestsCsv(actorOf(req), q));
    ok(res, await listRequests(actorOf(req), q));
  }),
);

/**
 * @openapi
 * /hrms/leave/requests/{id}:
 *   get:
 *     summary: One leave request (owner, approver, HR or someone above in the reporting line)
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 * /hrms/leave/requests/{id}/attachment:
 *   get:
 *     summary: Download the request's supporting document
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: File } }
 * /hrms/leave/requests/{id}/approve:
 *   post:
 *     summary: Approve — the manager's approval moves it to HR (unless the type skips HR); HR's approval is final and debits the balance.
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 * /hrms/leave/requests/{id}/reject:
 *   post:
 *     summary: Reject at the current step
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 * /hrms/leave/requests/{id}/cancel:
 *   post:
 *     summary: Cancel. The employee can cancel a pending leave, or an approved one before it starts; HR can revoke any time. The balance is restored.
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 */
leaveRouter.get('/hrms/leave/requests/:id', ...self, asyncHandler(async (req, res) => ok(res, await getRequest(actorOf(req), param(req)))));
leaveRouter.get(
  '/hrms/leave/requests/:id/attachment',
  ...self,
  asyncHandler(async (req, res) => {
    const file = await attachmentFile(actorOf(req), param(req));
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(file.fileName)}"`);
    res.sendFile(file.filePath);
  }),
);
leaveRouter.post('/hrms/leave/requests/:id/approve', ...self, validateBody(decideSchema), asyncHandler(async (req, res) => ok(res, await decide(actorOf(req), param(req), true, req.body.remark))));
leaveRouter.post('/hrms/leave/requests/:id/reject', ...self, validateBody(decideSchema), asyncHandler(async (req, res) => ok(res, await decide(actorOf(req), param(req), false, req.body.remark))));
leaveRouter.post('/hrms/leave/requests/:id/cancel', ...self, validateBody(cancelSchema), asyncHandler(async (req, res) => ok(res, await cancel(actorOf(req), param(req), req.body.reason))));

/**
 * @openapi
 * /hrms/leave/inbox:
 *   get:
 *     summary: Leave and comp-off requests waiting for you (as manager, or as HR for your branch), with balance and teammate overlap
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: status, schema: { type: string, enum: [PENDING, ALL] } }, { in: query, name: page, schema: { type: integer } }, { in: query, name: pageSize, schema: { type: integer } }, { in: query, name: coPage, schema: { type: integer } }]
 *     responses: { 200: { description: OK } }
 * /hrms/leave/calendar:
 *   get:
 *     summary: Team leave calendar for a month — your HR scope in full, plus teammates and manager as "On leave"
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: month, schema: { type: string, example: '2027-01' } }, { in: query, name: departmentId, schema: { type: string } }, { in: query, name: q, schema: { type: string } }, { in: query, name: onLeaveOnly, schema: { type: boolean } }, { in: query, name: page, schema: { type: integer } }, { in: query, name: pageSize, schema: { type: integer } }]
 *     responses: { 200: { description: OK } }
 * /hrms/leave/who-is-off:
 *   get:
 *     summary: People you can see who are on approved leave on a date (default today)
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 */
leaveRouter.get('/hrms/leave/inbox', ...self, validateQuery(inboxQuery), asyncHandler(async (req, res) => ok(res, await inbox(actorOf(req), req.query as unknown as InboxQuery))));
leaveRouter.get(
  '/hrms/leave/calendar',
  ...self,
  validateQuery(calendarQuery),
  asyncHandler(async (req, res) => {
    ok(res, await teamCalendar(actorOf(req), req.query as unknown as z.infer<typeof calendarQuery>));
  }),
);
leaveRouter.get(
  '/hrms/leave/who-is-off',
  ...self,
  validateQuery(z.object({ date: dateOnly.optional() })),
  asyncHandler(async (req, res) => ok(res, await whoIsOff(actorOf(req), (req.query as { date?: Date }).date ?? todayInHrTimezone()))),
);

/**
 * @openapi
 * /hrms/leave/comp-off:
 *   get:
 *     summary: Your comp-off claims, plus the off days you worked that you can still claim (`eligible`)
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 *   post:
 *     summary: Claim comp-off for a weekly off or holiday you worked (last 30 days)
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 201: { description: Created } }
 * /hrms/leave/comp-off/{id}/approve:
 *   post: { summary: Approve a comp-off claim, tags: [HRMS Leave], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /hrms/leave/comp-off/{id}/reject:
 *   post: { summary: Reject a comp-off claim, tags: [HRMS Leave], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /hrms/leave/comp-off/{id}/cancel:
 *   post: { summary: Withdraw your pending comp-off claim, tags: [HRMS Leave], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 */
leaveRouter.get(
  '/hrms/leave/comp-off',
  ...self,
  asyncHandler(async (req, res) => {
    const actor = actorOf(req);
    const [claims, eligible] = await Promise.all([myClaims(actor), eligibleDays(actor)]);
    ok(res, { claims, eligible });
  }),
);
leaveRouter.post('/hrms/leave/comp-off', ...self, validateBody(claimSchema), asyncHandler(async (req, res) => ok(res, await claim(actorOf(req), req.body), 201)));
leaveRouter.post('/hrms/leave/comp-off/:id/approve', ...self, validateBody(decideSchema), asyncHandler(async (req, res) => ok(res, await decideClaim(actorOf(req), param(req), true, req.body.remark))));
leaveRouter.post('/hrms/leave/comp-off/:id/reject', ...self, validateBody(decideSchema), asyncHandler(async (req, res) => ok(res, await decideClaim(actorOf(req), param(req), false, req.body.remark))));
leaveRouter.post('/hrms/leave/comp-off/:id/cancel', ...self, asyncHandler(async (req, res) => ok(res, await cancelClaim(actorOf(req), param(req)))));

/**
 * @openapi
 * /hrms/leave/holidays:
 *   get:
 *     summary: Holidays for a year — your branch plus every-branch holidays (Super Admin may pass regionId)
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: year, schema: { type: integer } }, { in: query, name: regionId, schema: { type: string } }]
 *     responses: { 200: { description: OK } }
 *   post:
 *     summary: Add a holiday (hr.holiday.manage). regionId null = every branch (Super Admin only).
 *     tags: [HRMS Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 201: { description: Created }, 409: { description: Date already a holiday } }
 * /hrms/leave/holidays/upcoming:
 *   get: { summary: Your next holidays, tags: [HRMS Leave], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /hrms/leave/holidays/import:
 *   post: { summary: 'Bulk add holidays: { regionId, rows: [{ date, name }] } — duplicates are skipped', tags: [HRMS Leave], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /hrms/leave/holidays/{id}:
 *   patch: { summary: Edit a holiday, tags: [HRMS Leave], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 *   delete: { summary: Delete a holiday, tags: [HRMS Leave], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 */
leaveRouter.get(
  '/hrms/leave/holidays',
  ...self,
  validateQuery(yearQuery.extend({ regionId: z.string().optional() })),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as { year: number; regionId?: string };
    ok(res, await listHolidays(actorOf(req), Number(q.year), q.regionId));
  }),
);
leaveRouter.get('/hrms/leave/holidays/upcoming', ...self, asyncHandler(async (req, res) => ok(res, await upcomingHolidays(actorOf(req)))));
leaveRouter.post('/hrms/leave/holidays', ...holidays, validateBody(holidaySchema), asyncHandler(async (req, res) => ok(res, await createHoliday(actorOf(req), req.body), 201)));
leaveRouter.post('/hrms/leave/holidays/import', ...holidays, limits.heavy, validateBody(holidayImportSchema), asyncHandler(async (req, res) => ok(res, await importHolidays(actorOf(req), req.body))));
leaveRouter.patch('/hrms/leave/holidays/:id', ...holidays, validateBody(holidayUpdateSchema), asyncHandler(async (req, res) => ok(res, await updateHoliday(actorOf(req), param(req), req.body))));
leaveRouter.delete('/hrms/leave/holidays/:id', ...holidays, asyncHandler(async (req, res) => ok(res, await deleteHoliday(actorOf(req), param(req)))));

/**
 * @openapi
 * /hrms/leave/employees/{userId}/balances:
 *   get: { summary: An employee's balances (self, their managers above, or HR), tags: [HRMS Leave], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /hrms/leave/employees/{userId}/ledger:
 *   get: { summary: An employee's balance history, tags: [HRMS Leave], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /hrms/leave/employees/{userId}/adjust:
 *   post: { summary: 'HR: add or remove days with a note (audited)', tags: [HRMS Leave], security: [{ bearerAuth: [] }], responses: { 201: { description: Created } } }
 * /hrms/leave/balances:
 *   get: { summary: 'HR: everyone''s balances for a year (`format=csv` downloads)', tags: [HRMS Leave], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /hrms/leave/balances/opening:
 *   get: { summary: 'HR: everyone''s opening figure per paid leave type for a year, with last year''s carry forward (`format=csv` downloads a filled-in template)', tags: [HRMS Leave], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /hrms/leave/balances/import:
 *   post: { summary: 'HR: load opening balances { year, rows: [{ email, code, days }] }; re-importing replaces the opening figure', tags: [HRMS Leave], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 * /hrms/leave/accrual/run:
 *   post: { summary: 'HR: credit this month''s accrual now for your branch (safe to repeat — never double-credits)', tags: [HRMS Leave], security: [{ bearerAuth: [] }], responses: { 200: { description: OK } } }
 */
const userParam = (req: Request) => z.object({ userId: z.string().min(1) }).parse(req.params).userId;
leaveRouter.get('/hrms/leave/employees/:userId/balances', ...self, validateQuery(yearQuery), asyncHandler(async (req, res) => ok(res, await employeeBalances(actorOf(req), userParam(req), Number((req.query as unknown as { year: number }).year)))));
leaveRouter.get('/hrms/leave/employees/:userId/ledger', ...self, validateQuery(yearQuery), asyncHandler(async (req, res) => ok(res, await employeeLedger(actorOf(req), userParam(req), Number((req.query as unknown as { year: number }).year)))));
leaveRouter.post('/hrms/leave/employees/:userId/adjust', ...manage, validateBody(adjustSchema), asyncHandler(async (req, res) => ok(res, await adjustBalance(actorOf(req), userParam(req), req.body), 201)));
leaveRouter.get(
  '/hrms/leave/balances',
  ...manage,
  onlyCsv(limits.heavy),
  validateQuery(reportQuery),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof reportQuery>;
    if (req.query.format === 'csv') return sendCsv(res, `leave-balances-${q.year}.csv`, await balanceReportCsv(actorOf(req), q));
    ok(res, await balanceReport(actorOf(req), q));
  }),
);
leaveRouter.get(
  '/hrms/leave/balances/opening',
  ...manage,
  onlyCsv(limits.heavy),
  validateQuery(reportQuery),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof reportQuery>;
    if (req.query.format === 'csv') return sendCsv(res, `opening-balances-${q.year}.csv`, await openingTemplateCsv(actorOf(req), q));
    ok(res, await openingBalances(actorOf(req), q));
  }),
);
leaveRouter.post('/hrms/leave/balances/import', ...manage, limits.heavy, validateBody(openingImportSchema), asyncHandler(async (req, res) => ok(res, await importOpeningBalances(actorOf(req), req.body))));
leaveRouter.post(
  '/hrms/leave/accrual/run',
  ...manage,
  asyncHandler(async (req, res) => {
    const actor = actorOf(req);
    const result = await runMonthlyAccrual(new Date(), CROSS_REGION_ROLES.includes(actor.role) ? undefined : { regionId: actor.regionId });
    await audit(prisma, { entityType: 'LeaveAccrual', entityId: result.period, action: 'RUN', actor, to: result });
    ok(res, result);
  }),
);
