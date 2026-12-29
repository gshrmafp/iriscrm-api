import { EmployeeLifecycleStatus, ReviewAuthorKind, ReviewNoteCategory } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../../core/db/prisma';
import { AuthUser } from '../../../core/middleware/types';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../../core/errors/AppError';
import { text } from '../../../core/validation/fields';
import { audit } from '../_shared/audit';
import { employeeWhereForScope, resolveHrManageScope, scopeIncludes } from '../_shared/scope';
import { todayInHrTimezone } from '../_shared/time';
import { employeeRepository } from '../employees/repository';

// HR / manager inputs: notes added month by month, which can never be edited
// or deleted (enforced by a database trigger, not just by having no endpoint).
// Who: HR with manage scope over the person (author kind HR), or the person's
// reporting / alternate manager (author kind MANAGER). Never the person themself.

const period = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-12')
  .transform((v) => new Date(`${v}-01T00:00:00Z`));

export const addReviewNoteSchema = z.object({
  period,
  category: z.nativeEnum(ReviewNoteCategory),
  rating: z.coerce.number().int().min(1).max(5).nullable().optional(),
  note: text(2000, 3),
});
export type AddReviewNoteInput = z.infer<typeof addReviewNoteSchema>;

export const missingQuerySchema = z.object({ period: period.optional() });

const monthStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const monthKey = (d: Date) => d.toISOString().slice(0, 7);

async function accessFor(actor: AuthUser, idOrCode: string) {
  const employee = await employeeRepository.findByIdOrCode(idOrCode);
  if (!employee) throw new NotFoundError('Employee not found');
  // Hidden from the person: answer as if there were nothing here.
  if (employee.userId === actor.id) throw new NotFoundError('Employee not found');
  const manageScope = await resolveHrManageScope(actor);
  if (manageScope && scopeIncludes(manageScope, { userId: employee.userId, regionId: employee.user.regionId })) {
    return { employee, kind: ReviewAuthorKind.HR };
  }
  if (employee.user.reportingTo?.id === actor.id || employee.alternateManagerId === actor.id) {
    return { employee, kind: ReviewAuthorKind.MANAGER };
  }
  throw new ForbiddenError("Only HR and this person's managers can see their HR inputs");
}

export const reviewService = {
  async list(actor: AuthUser, idOrCode: string) {
    const { employee, kind } = await accessFor(actor, idOrCode);
    const notes = await prisma.employeeReviewNote.findMany({
      where: { employeeId: employee.id },
      orderBy: [{ period: 'desc' }, { createdAt: 'desc' }],
    });
    const authors = new Map(
      (await prisma.user.findMany({ where: { id: { in: [...new Set(notes.map((n) => n.authorId))] } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]),
    );
    return {
      employeeId: employee.id,
      canAddAs: kind,
      notes: notes.map((n) => ({ ...n, period: monthKey(n.period), authorName: authors.get(n.authorId) ?? null })),
    };
  },

  async add(actor: AuthUser, idOrCode: string, input: AddReviewNoteInput) {
    const { employee, kind } = await accessFor(actor, idOrCode);
    const thisMonth = monthStart(todayInHrTimezone());
    if (input.period > thisMonth) throw new BadRequestError('You cannot add inputs for a future month');
    if (employee.joiningDate && input.period < monthStart(employee.joiningDate)) {
      throw new BadRequestError('That month is before they joined');
    }
    const note = await prisma.$transaction(async (tx) => {
      const row = await tx.employeeReviewNote.create({
        data: {
          employeeId: employee.id,
          period: input.period,
          category: input.category,
          rating: input.rating ?? null,
          note: input.note,
          authorId: actor.id,
          authorKind: kind,
        },
      });
      await audit(tx, { entityType: 'EmployeeReviewNote', entityId: row.id, action: 'CREATE', actor, to: { employeeId: employee.id, period: monthKey(input.period), category: input.category } });
      return row;
    });
    const author = await prisma.user.findUnique({ where: { id: actor.id }, select: { name: true } });
    return { ...note, period: monthKey(note.period), authorName: author?.name ?? null };
  },

  // HR's to-do list: people in their scope with no input for the month
  // (default: last month), with their manager so HR can chase.
  async missing(actor: AuthUser, periodArg?: Date) {
    const manageScope = await resolveHrManageScope(actor);
    if (!manageScope) throw new ForbiddenError('Only HR can see missing inputs');
    const thisMonth = monthStart(todayInHrTimezone());
    const target = periodArg ?? new Date(Date.UTC(thisMonth.getUTCFullYear(), thisMonth.getUTCMonth() - 1, 1));
    const monthEnd = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0));
    const rows = await prisma.employee.findMany({
      where: {
        AND: [
          employeeWhereForScope(manageScope),
          { lifecycleStatus: { not: EmployeeLifecycleStatus.EXITED } },
          { OR: [{ joiningDate: null }, { joiningDate: { lte: monthEnd } }] },
          { reviewNotes: { none: { period: target } } },
          { userId: { not: actor.id } },
        ],
      },
      select: {
        id: true,
        userId: true,
        user: { select: { name: true, reportingTo: { select: { id: true, name: true } } } },
        department: { select: { name: true } },
        designation: { select: { name: true } },
      },
      orderBy: { user: { name: 'asc' } },
      take: 500,
    });
    return {
      period: monthKey(target),
      people: rows.map((r) => ({
        employeeId: r.id,
        userId: r.userId,
        name: r.user.name,
        department: r.department?.name ?? null,
        designation: r.designation?.name ?? null,
        manager: r.user.reportingTo,
      })),
    };
  },
};
