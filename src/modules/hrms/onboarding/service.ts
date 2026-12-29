import argon2 from 'argon2';
import { EmployeeLifecycleStatus, OnboardingTaskOwner, Role, UserStatus } from '@prisma/client';
import { prisma } from '../../../core/db/prisma';
import { AuthUser } from '../../../core/middleware/types';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../../core/errors/AppError';
import { generateId } from '../../../core/utils/idGenerator';
import { audit } from '../_shared/audit';
import { reportingTreeUserIds, resolveHrManageScope, scopeIncludes } from '../_shared/scope';
import { employeeInclude } from '../employees/repository';
import { displayName, employeeService } from '../employees/service';
import { encryptField } from '../_shared/crypto';
import {
  AddOnboardingTaskInput,
  OnboardEmployeeInput,
  UpdateOnboardingTaskInput,
  UpsertTemplateInput,
} from './dto';

// Roles only a Super Admin may hand out — HR onboarding regular staff must
// not be a path to escalate privileges.
const PRIVILEGED_ROLES: Role[] = [Role.SUPER_ADMIN, Role.REGIONAL_ADMIN, Role.HR_ADMIN];

const DAY_MS = 24 * 60 * 60 * 1000;
const addDays = (date: Date, days: number) => new Date(date.getTime() + days * DAY_MS);

const templateInclude = { tasks: { orderBy: { sortOrder: 'asc' as const } } };

function withProgress<T extends { doneAt: Date | null }>(tasks: T[]) {
  const done = tasks.filter((t) => t.doneAt).length;
  return { tasks, total: tasks.length, done };
}

export const onboardingService = {
  async onboard(actor: AuthUser, input: OnboardEmployeeInput) {
    const manageScope = await resolveHrManageScope(actor);
    if (!manageScope) throw new ForbiddenError('You cannot onboard employees');
    if (manageScope.kind === 'region' && manageScope.regionId !== input.regionId) {
      throw new ForbiddenError('You can only onboard employees into your own region');
    }
    if (PRIVILEGED_ROLES.includes(input.role) && manageScope.kind !== 'all') {
      throw new ForbiddenError('Only a Super Admin can assign this role');
    }

    const firstName = (input.firstName ?? input.name)!.trim();
    const lastName = input.firstName ? input.lastName ?? null : null;
    const fullName = input.firstName ? displayName(firstName, lastName) : input.name!.trim();

    // Extra hierarchy lines, shift, bank, groups and work must all exist (and be usable).
    for (const [field, label] of [
      ['alternateManagerId', 'Alternate manager'],
      ['coordinatorId', 'Coordinator'],
      ['accountsManagerId', 'Accounts manager'],
    ] as const) {
      const id = input[field];
      if (!id) continue;
      const person = await prisma.user.findUnique({ where: { id }, select: { status: true } });
      if (!person || person.status !== UserStatus.ACTIVE) throw new BadRequestError(`${label} not found or inactive`);
    }
    if (input.shiftId) {
      const shift = await prisma.shift.findUnique({ where: { id: input.shiftId } });
      if (!shift || !shift.active) throw new BadRequestError('Shift not found');
    }
    if (input.bankId) {
      const bank = await prisma.bank.findUnique({ where: { id: input.bankId } });
      if (!bank || !bank.active) throw new BadRequestError('Bank not found');
    }
    const groupIds = [...new Set(input.groupIds)];
    if (groupIds.length && (await prisma.employeeGroup.count({ where: { id: { in: groupIds }, active: true } })) !== groupIds.length) {
      throw new BadRequestError('One of the groups was not found');
    }
    const projectIds = [...new Set(input.projectIds)];
    const amcIds = [...new Set(input.amcContractIds)];
    if (projectIds.length && (await prisma.project.count({ where: { id: { in: projectIds }, regionId: input.regionId } })) !== projectIds.length) {
      throw new BadRequestError('One of the projects was not found in this branch');
    }
    if (amcIds.length && (await prisma.amcContract.count({ where: { id: { in: amcIds }, regionId: input.regionId } })) !== amcIds.length) {
      throw new BadRequestError('One of the AMC contracts was not found in this branch');
    }

    const [region, existing, manager, designation, department, template] = await Promise.all([
      prisma.region.findUnique({ where: { id: input.regionId } }),
      prisma.user.findUnique({ where: { email: input.email } }),
      input.reportingToId ? prisma.user.findUnique({ where: { id: input.reportingToId } }) : null,
      input.designationId ? prisma.designation.findUnique({ where: { id: input.designationId } }) : null,
      input.departmentId ? prisma.department.findUnique({ where: { id: input.departmentId } }) : null,
      input.templateId ? prisma.onboardingTemplate.findUnique({ where: { id: input.templateId }, include: templateInclude }) : null,
    ]);
    if (!region) throw new BadRequestError('Branch (region) not found');
    if (existing) throw new ConflictError('A user with this email already exists');
    if (input.reportingToId && (!manager || manager.status !== UserStatus.ACTIVE)) {
      throw new BadRequestError('Reporting manager not found or inactive');
    }
    if (input.designationId && (!designation || !designation.active)) throw new BadRequestError('Designation not found');
    if (input.departmentId && (!department || department.deletedAt || !department.active)) {
      throw new BadRequestError('Department not found');
    }
    if (input.templateId && (!template || !template.active)) throw new BadRequestError('Onboarding template not found');
    if (input.probationEndsOn && input.probationEndsOn < input.joiningDate) {
      throw new BadRequestError('Probation cannot end before the joining date');
    }

    // generateId uses its own client, so it runs before the transaction.
    const userId = await generateId('USER');
    const passwordHash = await argon2.hash(input.password);
    const onProbation = input.lifecycleStatus === EmployeeLifecycleStatus.PROBATION || !!input.probationEndsOn;

    const employee = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          id: userId,
          name: fullName,
          firstName,
          lastName,
          email: input.email,
          passwordHash,
          role: input.role,
          regionId: input.regionId,
          reportingToId: input.reportingToId ?? null,
          status: input.accountStatus,
          employee: {
            create: {
              phone: input.phone ?? null,
              personalEmail: input.personalEmail ?? null,
              dateOfBirth: input.dateOfBirth ?? null,
              gender: input.gender ?? null,
              maritalStatus: input.maritalStatus ?? null,
              currentAddress: input.currentAddress ?? null,
              currentCity: input.currentCity ?? null,
              currentState: input.currentState ?? null,
              currentPincode: input.currentPincode ?? null,
              permanentAddress: input.permanentAddress ?? null,
              permanentCity: input.permanentCity ?? null,
              permanentState: input.permanentState ?? null,
              permanentPincode: input.permanentPincode ?? null,
              alternateManagerId: input.alternateManagerId ?? null,
              coordinatorId: input.coordinatorId ?? null,
              accountsManagerId: input.accountsManagerId ?? null,
              weeklyOffsOverride: input.weeklyOffsOverride ?? [],
              designationId: input.designationId ?? null,
              departmentId: input.departmentId ?? null,
              employmentType: input.employmentType,
              lifecycleStatus: input.lifecycleStatus,
              joiningDate: input.joiningDate,
              probationStartsOn: onProbation ? input.joiningDate : null,
              probationEndsOn: input.probationEndsOn ?? null,
              confirmedOn: input.lifecycleStatus === EmployeeLifecycleStatus.CONFIRMED ? input.joiningDate : null,
              noticePeriodDays: input.noticePeriodDays ?? null,
              workLocation: input.workLocation ?? null,
              onboardingTasks: template
                ? {
                    create: template.tasks.map((t) => ({
                      title: t.title,
                      description: t.description,
                      owner: t.owner,
                      dueDate: addDays(input.joiningDate, t.dueOffsetDays),
                      sortOrder: t.sortOrder,
                    })),
                  }
                : undefined,
            },
          },
        },
        include: { employee: true },
      });
      const employeeId = user.employee!.id;

      if (input.shiftId) {
        await tx.shiftAssignment.create({ data: { employeeId, shiftId: input.shiftId, effectiveFrom: input.joiningDate, createdById: actor.id } });
      }
      if (groupIds.length) await tx.employeeGroupMember.createMany({ data: groupIds.map((groupId) => ({ groupId, employeeId })) });
      if (projectIds.length) await tx.projectMember.createMany({ data: projectIds.map((projectId) => ({ projectId, employeeId, createdById: actor.id })) });
      if (amcIds.length) await tx.amcMember.createMany({ data: amcIds.map((amcContractId) => ({ amcContractId, employeeId, createdById: actor.id })) });

      const bank = input.bankId ? await tx.bank.findUnique({ where: { id: input.bankId } }) : null;
      const hasStatutory = !!(bank || input.accountHolderName || input.bankAccount || input.ifsc || input.pan || input.aadhaar);
      if (hasStatutory) {
        await tx.employeeStatutory.create({
          data: {
            employeeId,
            bankId: bank?.id ?? null,
            bankName: bank?.name ?? null,
            accountHolderName: input.accountHolderName ?? null,
            ifsc: input.ifsc ?? null,
            bankAccountEnc: input.bankAccount ? encryptField(input.bankAccount) : null,
            panEnc: input.pan ? encryptField(input.pan) : null,
            aadhaarEnc: input.aadhaar ? encryptField(input.aadhaar) : null,
            updatedById: actor.id,
          },
        });
      }
      await tx.employeeLifecycleEvent.create({
        data: {
          employeeId,
          eventType: 'JOINED',
          fromValue: null,
          toValue: input.lifecycleStatus,
          effectiveDate: input.joiningDate,
          note: template ? `Onboarded with "${template.name}" checklist` : null,
          actorId: actor.id,
        },
      });
      await audit(tx, {
        entityType: 'Employee',
        entityId: employeeId,
        action: 'ONBOARD',
        actor,
        // Never log the password; record what was set up instead.
        to: {
          userId,
          role: input.role,
          regionId: input.regionId,
          templateId: input.templateId ?? null,
          shiftId: input.shiftId ?? null,
          groups: groupIds.length,
          statutory: hasStatutory, // never the values
        },
      });
      return tx.employee.findUniqueOrThrow({ where: { id: employeeId }, include: employeeInclude });
    });

    return employee;
  },

  async listTasks(actor: AuthUser, idOrCode: string) {
    const employee = await employeeService.get(actor, idOrCode);
    const tasks = await prisma.onboardingTask.findMany({
      where: { employeeId: employee.id },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    return withProgress(tasks);
  },

  async addTask(actor: AuthUser, idOrCode: string, input: AddOnboardingTaskInput) {
    const employee = await employeeService.get(actor, idOrCode);
    const manageScope = await resolveHrManageScope(actor);
    if (!manageScope || !scopeIncludes(manageScope, { userId: employee.userId, regionId: employee.user.regionId })) {
      throw new ForbiddenError('Only HR can add onboarding tasks');
    }
    const last = await prisma.onboardingTask.aggregate({ where: { employeeId: employee.id }, _max: { sortOrder: true } });
    const task = await prisma.onboardingTask.create({
      data: { ...input, employeeId: employee.id, sortOrder: (last._max.sortOrder ?? 0) + 1 },
    });
    await audit(prisma, { entityType: 'OnboardingTask', entityId: task.id, action: 'CREATE', actor, to: { title: task.title } });
    return task;
  },

  // HR can tick anything; the manager can tick MANAGER tasks for their team;
  // the employee can tick their own EMPLOYEE tasks.
  async updateTask(actor: AuthUser, idOrCode: string, taskId: string, input: UpdateOnboardingTaskInput) {
    const employee = await employeeService.get(actor, idOrCode);
    const task = await prisma.onboardingTask.findFirst({ where: { id: taskId, employeeId: employee.id } });
    if (!task) throw new NotFoundError('Onboarding task not found');

    const manageScope = await resolveHrManageScope(actor);
    const isHr = !!manageScope && scopeIncludes(manageScope, { userId: employee.userId, regionId: employee.user.regionId });
    const isSelf = employee.userId === actor.id;
    const isManager =
      !isSelf && task.owner === OnboardingTaskOwner.MANAGER && (await reportingTreeUserIds(actor.id)).includes(employee.userId);
    const allowed = isHr || isManager || (isSelf && task.owner === OnboardingTaskOwner.EMPLOYEE);
    if (!allowed) throw new ForbiddenError('You cannot update this task');

    const updated = await prisma.onboardingTask.update({
      where: { id: task.id },
      data: input.done ? { doneAt: task.doneAt ?? new Date(), doneById: task.doneById ?? actor.id } : { doneAt: null, doneById: null },
    });
    await audit(prisma, {
      entityType: 'OnboardingTask',
      entityId: task.id,
      action: input.done ? 'COMPLETE' : 'REOPEN',
      actor,
      remark: task.title,
    });
    return updated;
  },

  listTemplates() {
    return prisma.onboardingTemplate.findMany({ include: templateInclude, orderBy: [{ active: 'desc' }, { name: 'asc' }] });
  },

  async createTemplate(actor: AuthUser, input: UpsertTemplateInput) {
    const clash = await prisma.onboardingTemplate.findUnique({ where: { name: input.name } });
    if (clash) throw new ConflictError('A template with this name already exists');
    const template = await prisma.onboardingTemplate.create({
      data: {
        name: input.name,
        active: input.active,
        tasks: { create: input.tasks.map((t, i) => ({ ...t, sortOrder: i + 1 })) },
      },
      include: templateInclude,
    });
    await audit(prisma, { entityType: 'OnboardingTemplate', entityId: template.id, action: 'CREATE', actor, to: { name: input.name, tasks: input.tasks.length } });
    return template;
  },

  // Replaces the task list. Checklists already copied onto employees are untouched.
  async updateTemplate(actor: AuthUser, id: string, input: UpsertTemplateInput) {
    const template = await prisma.onboardingTemplate.findUnique({ where: { id } });
    if (!template) throw new NotFoundError('Template not found');
    if (input.name !== template.name) {
      const clash = await prisma.onboardingTemplate.findUnique({ where: { name: input.name } });
      if (clash) throw new ConflictError('A template with this name already exists');
    }
    return prisma.$transaction(async (tx) => {
      await tx.onboardingTemplateTask.deleteMany({ where: { templateId: id } });
      const updated = await tx.onboardingTemplate.update({
        where: { id },
        data: {
          name: input.name,
          active: input.active,
          tasks: { create: input.tasks.map((t, i) => ({ ...t, sortOrder: i + 1 })) },
        },
        include: templateInclude,
      });
      await audit(tx, { entityType: 'OnboardingTemplate', entityId: id, action: 'UPDATE', actor, to: { name: input.name, tasks: input.tasks.length } });
      return updated;
    });
  },
};
