import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../../core/http/asyncHandler';
import { ok } from '../../../core/http/response';
import { requireAuth } from '../../../core/middleware/requireAuth';
import { requirePermission } from '../../../core/middleware/requirePermission';
import { validateQuery } from '../../../core/middleware/validate';
import { PERMISSIONS } from '../../../config/permissions';
import { actorOf } from '../attendance/common';
import { getPerson, homeFeed, myTeam, searchPeople, searchQuery } from './service';
import { activityQuery, recentActivity } from './activity';

export const peopleRouter = Router();
const anyEmployee = [requireAuth, requirePermission(PERMISSIONS.HR_EMPLOYEE_VIEW)];

/**
 * @openapi
 * /hrms/people:
 *   get:
 *     summary: Search colleagues company-wide (work profile only — name, designation, department, branch, work email)
 *     tags: [HRMS People]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: q, schema: { type: string } }
 *       - { in: query, name: departmentId, schema: { type: string } }
 *       - { in: query, name: regionId, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: pageSize, schema: { type: integer } }
 *     responses: { 200: { description: OK } }
 * /hrms/people/{userId}:
 *   get:
 *     summary: One colleague's work profile and manager
 *     tags: [HRMS People]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK }, 404: { description: Not found or not active } }
 * /hrms/people/me/team:
 *   get:
 *     summary: 'My Team: departments with headcount, manager, peers, direct reports with today''s attendance (late / on time / remote / on leave), and who is off this week'
 *     tags: [HRMS People]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 * /hrms/home:
 *   get:
 *     summary: 'Home feed: birthdays and work anniversaries in the next 7 days (day and month only), your team circle off this week, upcoming holidays'
 *     tags: [HRMS People]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 * /hrms/home/activity:
 *   get:
 *     summary: 'Your recent activity (last 30 days, newest first): clock in/out, leave applied/decided, approvals you gave, leads, follow-ups, meetings, opportunities'
 *     tags: [HRMS People]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: limit, schema: { type: integer, maximum: 50 } }]
 *     responses: { 200: { description: OK } }
 */
peopleRouter.get('/hrms/people', ...anyEmployee, validateQuery(searchQuery), asyncHandler(async (req, res) => ok(res, await searchPeople(req.query as unknown as z.infer<typeof searchQuery>))));
peopleRouter.get('/hrms/people/me/team', ...anyEmployee, asyncHandler(async (req, res) => ok(res, await myTeam(actorOf(req)))));
peopleRouter.get('/hrms/people/:userId', ...anyEmployee, asyncHandler(async (req, res) => ok(res, await getPerson(String(req.params.userId)))));
peopleRouter.get('/hrms/home', ...anyEmployee, asyncHandler(async (req, res) => ok(res, await homeFeed(actorOf(req)))));
peopleRouter.get('/hrms/home/activity', ...anyEmployee, validateQuery(activityQuery), asyncHandler(async (req, res) => ok(res, await recentActivity(actorOf(req), Number((req.query as unknown as { limit: number }).limit)))));
