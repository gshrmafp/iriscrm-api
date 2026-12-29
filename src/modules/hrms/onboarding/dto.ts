import { z } from 'zod';
import { EmployeeLifecycleStatus, EmploymentType, Gender, MaritalStatus, OnboardingTaskOwner, Role, UserStatus } from '@prisma/client';

import {
  aadhaar, bankAccount, clearable, dateOfBirth, email, endNotBefore, ifsc, indianState, lastName, mobile, newPassword, pan,
  personName, pincode, text, weekdays,
} from '../../../core/validation/fields';
import { LIMITS } from '../../../core/validation/patterns';

const optionalId = z.string().min(1).nullable().optional();
const optionalDate = z.coerce.date().nullable().optional();

// One request creates the login (User), the HR record (Employee) and the
// onboarding checklist, atomically.
export const onboardEmployeeSchema = z.object({
  // Account. Send firstName (+ lastName); `name` alone still works for older clients.
  name: personName().optional(),
  firstName: personName().optional(),
  lastName: clearable(lastName()),
  email: email(),
  password: newPassword(),
  role: z.nativeEnum(Role),
  regionId: z.string().min(1),
  reportingToId: optionalId,
  alternateManagerId: optionalId,
  coordinatorId: optionalId,
  accountsManagerId: optionalId,
  // Login on/off from day one (the old system's "Status" switch).
  accountStatus: z.nativeEnum(UserStatus).optional().default(UserStatus.ACTIVE),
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
  shiftId: optionalId,
  weeklyOffsOverride: weekdays().optional(),
  groupIds: z.array(z.string().min(1)).max(50).optional().default([]),
  projectIds: z.array(z.string().min(1)).max(200).optional().default([]),
  amcContractIds: z.array(z.string().min(1)).max(200).optional().default([]),
  // Personal
  phone: clearable(mobile()),
  personalEmail: clearable(email()),
  dateOfBirth: clearable(dateOfBirth()),
  gender: z.nativeEnum(Gender).nullable().optional(),
  maritalStatus: z.nativeEnum(MaritalStatus).nullable().optional(),
  // Address
  currentAddress: clearable(text(LIMITS.address)),
  currentCity: clearable(text(80)),
  currentState: clearable(indianState()),
  currentPincode: clearable(pincode()),
  permanentAddress: clearable(text(LIMITS.address)),
  permanentCity: clearable(text(80)),
  permanentState: clearable(indianState()),
  permanentPincode: clearable(pincode()),
  // Bank & IDs (stored encrypted)
  bankId: optionalId,
  accountHolderName: clearable(text(120, 2)),
  bankAccount: clearable(bankAccount()),
  ifsc: clearable(ifsc()),
  pan: clearable(pan()),
  aadhaar: clearable(aadhaar()),
  // Checklist template to copy; null/omitted = no checklist.
  templateId: optionalId,
})
  .superRefine(endNotBefore('joiningDate', 'probationEndsOn'))
  .superRefine((v, ctx) => {
    if (!v.firstName && !v.name) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'First name is required', path: ['firstName'] });
    // A bank account needs its IFSC (and the other way round).
    if (!!v.bankAccount !== !!v.ifsc) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter both the account number and the IFSC', path: [v.bankAccount ? 'ifsc' : 'bankAccount'] });
    }
  });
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
