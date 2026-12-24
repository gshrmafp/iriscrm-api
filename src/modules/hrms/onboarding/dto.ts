import { z } from 'zod';
import { EmployeeLifecycleStatus, EmploymentType, Gender, OnboardingTaskOwner, Role } from '@prisma/client';

import { clearable, dateOfBirth, email, endNotBefore, mobile, newPassword, personName, text } from '../../../core/validation/fields';

const optionalId = z.string().min(1).nullable().optional();
const optionalDate = z.coerce.date().nullable().optional();

// One request creates the login (User), the HR record (Employee) and the
// onboarding checklist, atomically.
export const onboardEmployeeSchema = z.object({
  // Account
  name: personName(),
  email: email(),
  password: newPassword(),
  role: z.nativeEnum(Role),
  regionId: z.string().min(1),
  reportingToId: optionalId,
  // Employment
  designationId: optionalId,
  departmentId: optionalId,
  employmentType: z.nativeEnum(EmploymentType).optional().default(EmploymentType.FULL_TIME),
  lifecycleStatus: z
    .enum([EmployeeLifecycleStatus.ONBOARDING, EmployeeLifecycleStatus.PROBATION, EmployeeLifecycleStatus.CONFIRMED])
    .optional()
    .default(EmployeeLifecycleStatus.ONBOARDING),
  joiningDate: z.coerce.date(),
  probationEndsOn: optionalDate,
  noticePeriodDays: z.coerce.number().int().min(0).max(365).nullable().optional(),
  workLocation: clearable(text(200)),
  // Personal
  phone: clearable(mobile()),
  personalEmail: clearable(email()),
  dateOfBirth: clearable(dateOfBirth()),
  gender: z.nativeEnum(Gender).nullable().optional(),
  // Checklist template to copy; null/omitted = no checklist.
  templateId: optionalId,
}).superRefine(endNotBefore('joiningDate', 'probationEndsOn'));
export type OnboardEmployeeInput = z.infer<typeof onboardEmployeeSchema>;

export const updateOnboardingTaskSchema = z.object({ done: z.boolean() });
export type UpdateOnboardingTaskInput = z.infer<typeof updateOnboardingTaskSchema>;

export const addOnboardingTaskSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(500).nullable().optional(),
  owner: z.nativeEnum(OnboardingTaskOwner).optional().default(OnboardingTaskOwner.HR),
  dueDate: optionalDate,
});
export type AddOnboardingTaskInput = z.infer<typeof addOnboardingTaskSchema>;

const templateTaskSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(500).nullable().optional(),
  owner: z.nativeEnum(OnboardingTaskOwner).optional().default(OnboardingTaskOwner.HR),
  dueOffsetDays: z.coerce.number().int().min(-60).max(365).optional().default(0),
});

export const upsertTemplateSchema = z.object({
  name: z.string().trim().min(1).max(100),
  active: z.boolean().optional().default(true),
  tasks: z.array(templateTaskSchema).max(50),
});
export type UpsertTemplateInput = z.infer<typeof upsertTemplateSchema>;
