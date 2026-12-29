import { Prisma } from '@prisma/client';
import { prisma } from '../../../core/db/prisma';
import { AuthUser } from '../../../core/middleware/types';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../../core/errors/AppError';
import { audit } from '../_shared/audit';
import { decryptField, encryptField } from '../_shared/crypto';
import { resolveHrScope, scopeIncludes } from '../_shared/scope';
import { isoDate, todayInHrTimezone } from '../_shared/time';
import { employeeRepository } from '../employees/repository';
import { AddSalaryRevisionInput, PutResumeInput, SalaryComponent } from './dto';

// Resume and salary are HR-only (hr.employee.resume.view / .manage, checked on
// the routes). Here: the person must be in the actor's HR scope, and nobody
// changes their own resume or salary.
async function loadForResume(actor: AuthUser, idOrCode: string, intent: 'view' | 'manage') {
  const employee = await employeeRepository.findByIdOrCode(idOrCode);
  if (!employee) throw new NotFoundError('Employee not found');
  const scope = await resolveHrScope(actor);
  if (!scopeIncludes(scope, { userId: employee.userId, regionId: employee.user.regionId })) throw new NotFoundError('Employee not found');
  if (intent === 'manage' && employee.userId === actor.id) throw new ForbiddenError('You cannot change your own resume or salary');
  return employee;
}

const months = (from: Date, to: Date) =>
  Math.max(0, (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + (to.getUTCMonth() - from.getUTCMonth()));

type RevisionRow = Prisma.EmployeeSalaryRevisionGetPayload<object>;

function presentRevision(row: RevisionRow, names: Map<string, string>) {
  const components: SalaryComponent[] = row.componentsEnc ? JSON.parse(decryptField(row.componentsEnc)) : [];
  const sum = (kind: SalaryComponent['kind']) => components.filter((c) => c.kind === kind).reduce((total, c) => total + c.monthly, 0);
  const gross = sum('EARNING');
  const deductions = sum('DEDUCTION');
  return {
    id: row.id,
    effectiveFrom: isoDate(row.effectiveFrom),
    ctcAnnual: Number(decryptField(row.ctcAnnualEnc)),
    components,
    monthlyGross: gross,
    monthlyDeductions: deductions,
    monthlyNet: gross - deductions,
    note: row.note,
    actorName: names.get(row.actorId) ?? null,
    createdAt: row.createdAt,
  };
}

export const resumeService = {
  async get(actor: AuthUser, idOrCode: string) {
    const employee = await loadForResume(actor, idOrCode, 'view');
    const [qualifications, experiences, references, revisions] = await Promise.all([
      prisma.employeeQualification.findMany({ where: { employeeId: employee.id }, orderBy: { sortOrder: 'asc' } }),
      prisma.employeeExperience.findMany({ where: { employeeId: employee.id }, orderBy: { sortOrder: 'asc' } }),
      prisma.employeeReference.findMany({ where: { employeeId: employee.id }, orderBy: { sortOrder: 'asc' } }),
      prisma.employeeSalaryRevision.findMany({ where: { employeeId: employee.id }, orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }] }),
    ]);
    const actorIds = [...new Set(revisions.map((r) => r.actorId))];
    const names = new Map((await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
    const today = todayInHrTimezone();
    const history = revisions.map((r) => presentRevision(r, names));
    // Current = latest revision already in effect (future-dated ones are scheduled).
    const current = revisions.findIndex((r) => r.effectiveFrom <= today);

    const now = new Date();
    const previousMonths = experiences.reduce((total, e) => (e.fromDate ? total + months(e.fromDate, e.toDate ?? now) : total), 0);
    return {
      employeeId: employee.id,
      // Shown on the resume as well (they live on the employee record).
      dateOfBirth: employee.dateOfBirth,
      maritalStatus: employee.maritalStatus,
      joiningDate: employee.joiningDate,
      technicalExpertise: employee.technicalExpertise,
      qualifications,
      experiences,
      references,
      experience: {
        previousMonths,
        withUsMonths: employee.joiningDate ? months(employee.joiningDate, now) : 0,
      },
      salary: {
        current: current >= 0 ? history[current] : null,
        revisions: history,
      },
    };
  },

  async put(actor: AuthUser, idOrCode: string, input: PutResumeInput) {
    const employee = await loadForResume(actor, idOrCode, 'manage');
    await prisma.$transaction(async (tx) => {
      await tx.employee.update({ where: { id: employee.id }, data: { technicalExpertise: input.technicalExpertise } });
      await tx.employeeQualification.deleteMany({ where: { employeeId: employee.id } });
      await tx.employeeExperience.deleteMany({ where: { employeeId: employee.id } });
      await tx.employeeReference.deleteMany({ where: { employeeId: employee.id } });
      await tx.employeeQualification.createMany({ data: input.qualifications.map((q, i) => ({ ...q, employeeId: employee.id, sortOrder: i })) });
      await tx.employeeExperience.createMany({ data: input.experiences.map((e, i) => ({ ...e, employeeId: employee.id, sortOrder: i })) });
      await tx.employeeReference.createMany({ data: input.references.map((r, i) => ({ ...r, employeeId: employee.id, sortOrder: i })) });
      await audit(tx, {
        entityType: 'Employee',
        entityId: employee.id,
        action: 'RESUME_UPDATE',
        actor,
        to: { qualifications: input.qualifications.length, experiences: input.experiences.length, references: input.references.length },
      });
    });
    return this.get(actor, employee.id);
  },

  // Append-only: a change in pay is a new revision, never an edit.
  async addSalaryRevision(actor: AuthUser, idOrCode: string, input: AddSalaryRevisionInput) {
    const employee = await loadForResume(actor, idOrCode, 'manage');
    if (employee.joiningDate && input.effectiveFrom < employee.joiningDate) {
      throw new BadRequestError('A salary cannot start before the joining date');
    }
    const earnings = input.components.filter((c) => c.kind === 'EARNING').reduce((t, c) => t + c.monthly, 0);
    if (earnings * 12 > input.ctcAnnual * 1.0001) {
      throw new BadRequestError('Monthly earnings add up to more than the annual CTC');
    }
    await prisma.$transaction(async (tx) => {
      const row = await tx.employeeSalaryRevision.create({
        data: {
          employeeId: employee.id,
          effectiveFrom: input.effectiveFrom,
          ctcAnnualEnc: encryptField(String(input.ctcAnnual)),
          componentsEnc: input.components.length ? encryptField(JSON.stringify(input.components)) : null,
          note: input.note ?? null,
          actorId: actor.id,
        },
      });
      // Never the amounts — only that a revision was added and from when.
      await audit(tx, { entityType: 'EmployeeSalaryRevision', entityId: row.id, action: 'CREATE', actor, to: { employeeId: employee.id, effectiveFrom: isoDate(input.effectiveFrom) } });
    });
    return this.get(actor, employee.id);
  },
};
