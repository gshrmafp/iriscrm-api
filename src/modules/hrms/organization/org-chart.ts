import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { EmployeeLifecycleStatus, Prisma, UserStatus } from '@prisma/client';
import { prisma } from '../../../core/db/prisma';
import { asyncHandler } from '../../../core/http/asyncHandler';
import { ok } from '../../../core/http/response';
import { requireAuth } from '../../../core/middleware/requireAuth';
import { requirePermission } from '../../../core/middleware/requirePermission';
import { validateQuery } from '../../../core/middleware/validate';
import { UnauthorizedError } from '../../../core/errors/AppError';
import { PERMISSIONS } from '../../../config/permissions';
import { employeeWhereForScope, inDepartment, resolveHrScope } from '../_shared/scope';

export const orgChartQuerySchema = z.object({
  regionId: z.string().optional(),
  departmentId: z.string().optional(),
});

export const orgChartRouter = Router();

const MAX_CHAIN_DEPTH = 20;

// The caller's managers, nearest first. Stops at the top, at an inactive or
// exited manager, or on a reporting loop.
async function managementChain(userId: string): Promise<string[]> {
  const chain: string[] = [];
  const seen = new Set([userId]);
  let current = await prisma.user.findUnique({ where: { id: userId }, select: { reportingToId: true } });
  while (current?.reportingToId && !seen.has(current.reportingToId) && chain.length < MAX_CHAIN_DEPTH) {
    const manager = await prisma.user.findUnique({
      where: { id: current.reportingToId },
      select: { id: true, status: true, reportingToId: true, employee: { select: { lifecycleStatus: true } } },
    });
    if (!manager || manager.status !== UserStatus.ACTIVE || manager.employee?.lifecycleStatus === EmployeeLifecycleStatus.EXITED) break;
    chain.push(manager.id);
    seen.add(manager.id);
    current = manager;
  }
  return chain;
}

/**
 * @openapi
 * /hrms/org-chart:
 *   get:
 *     summary: Reporting structure as a flat node list (build the tree from reportingToId). Scoped like the directory; exited and inactive people are left out. A node whose manager is outside the result is a root.
 *     description: >-
 *       Without filters the caller's own management chain (manager, their manager, … up to the top) is always
 *       included so everyone can see who they report to. Chain people outside the caller's directory scope come
 *       back with `context: true` (name, designation, department and region only — their profile stays private).
 *       The caller's own node has `isSelf: true`.
 *     tags: [HRMS Organization]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: regionId, schema: { type: string } }
 *       - { in: query, name: departmentId, schema: { type: string } }
 *     responses:
 *       200: { description: OK }
 */
orgChartRouter.get(
  '/hrms/org-chart',
  requireAuth,
  requirePermission(PERMISSIONS.HR_EMPLOYEE_VIEW),
  validateQuery(orgChartQuerySchema),
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user) throw new UnauthorizedError();
    const { regionId, departmentId } = req.query as z.infer<typeof orgChartQuerySchema>;
    const scope = await resolveHrScope(req.user);
    const where: Prisma.EmployeeWhereInput = {
      AND: [
        employeeWhereForScope(scope),
        { lifecycleStatus: { not: EmployeeLifecycleStatus.EXITED } },
        { user: { status: UserStatus.ACTIVE, ...(regionId ? { regionId } : {}) } },
        departmentId ? inDepartment(departmentId) : {},
      ],
    };
    const rows = await prisma.employee.findMany({
      where,
      select: {
        id: true,
        userId: true,
        lifecycleStatus: true,
        designation: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        user: { select: { name: true, role: true, reportingToId: true, region: { select: { id: true, name: true } } } },
      },
      orderBy: { user: { name: 'asc' } },
    });
    const actorId = req.user.id;
    const nodes = rows.map((r) => ({
      employeeId: r.id as string | null,
      userId: r.userId,
      name: r.user.name,
      role: r.user.role,
      reportingToId: r.user.reportingToId,
      lifecycleStatus: r.lifecycleStatus,
      designation: r.designation,
      department: r.department,
      region: r.user.region,
      isSelf: r.userId === actorId,
      context: false,
    }));

    // Add the managers above the caller that their scope doesn't already cover.
    if (!regionId && !departmentId) {
      const present = new Set(nodes.map((n) => n.userId));
      const missing = (await managementChain(actorId)).filter((id) => !present.has(id));
      if (missing.length) {
        const managers = await prisma.user.findMany({
          where: { id: { in: missing } },
          select: {
            id: true,
            name: true,
            role: true,
            reportingToId: true,
            region: { select: { id: true, name: true } },
            employee: {
              select: {
                id: true,
                lifecycleStatus: true,
                designation: { select: { id: true, name: true } },
                department: { select: { id: true, name: true } },
              },
            },
          },
        });
        for (const m of managers) {
          nodes.push({
            employeeId: m.employee?.id ?? null,
            userId: m.id,
            name: m.name,
            role: m.role,
            reportingToId: m.reportingToId,
            lifecycleStatus: m.employee?.lifecycleStatus ?? EmployeeLifecycleStatus.CONFIRMED,
            designation: m.employee?.designation ?? null,
            department: m.employee?.department ?? null,
            region: m.region,
            isSelf: false,
            context: true,
          });
        }
      }
    }
    ok(res, nodes);
  }),
);
