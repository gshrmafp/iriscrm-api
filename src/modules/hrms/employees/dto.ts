import { z } from 'zod';
import { EmployeeLifecycleStatus, EmploymentType, Gender, HrDocumentCategory, MaritalStatus } from '@prisma/client';
import { queryBool } from '../../../core/validation/queryBool';
import {
  aadhaar, bankAccount, clearable, dateOfBirth, email, endNotBefore, esic, ifsc, indianState, lastName, mobile, pan,
  personName, pf, pincode, text, uan, weekdays,
} from '../../../core/validation/fields';
import { LIMITS } from '../../../core/validation/patterns';

const optionalDate = z.coerce.date().nullable().optional();
const optionalText = (max = 300) => clearable(text(max));

export const listEmployeesQuerySchema = z.object({
  search: z.string().optional(), // name, email, employee code, phone, or a manager's / coordinator's name
  departmentId: z.string().optional(),
  // Anyone in the person's reporting hierarchy: reporting / alternate manager, coordinator or accounts manager.
  hierarchyUserId: z.string().optional(),
  groupId: z.string().optional(),
  designationId: z.string().optional(),
  regionId: z.string().optional(),
  lifecycleStatus: z.nativeEnum(EmployeeLifecycleStatus).optional(),
  employmentType: z.nativeEnum(EmploymentType).optional(),
  includeExited: queryBool().optional().default(false),
  page: z.coerce.number().int().positive().optional().default(1),
  pageSize: z.coerce.number().int().positive().max(200).optional().default(25),
  sortBy: z.enum(['name', 'joiningDate', 'createdAt']).optional().default('name'),
  sortOrder: z.enum(['asc', 'desc']).optional().default('asc'),
});
export type ListEmployeesQuery = z.infer<typeof listEmployeesQuerySchema>;

// Fields an employee may edit on their own profile.
const selfEditableShape = {
  phone: clearable(mobile()),
  personalEmail: clearable(email()),
  currentAddress: optionalText(LIMITS.address),
  currentCity: optionalText(80),
  currentState: clearable(indianState()),
  currentPincode: clearable(pincode()),
  permanentAddress: optionalText(LIMITS.address),
  permanentCity: optionalText(80),
  permanentState: clearable(indianState()),
  permanentPincode: clearable(pincode()),
  emergencyContactName: clearable(personName()),
  emergencyContactPhone: clearable(mobile()),
  emergencyContactRel: optionalText(60),
};

export const updateMyProfileSchema = z.object(selfEditableShape);
export type UpdateMyEmployeeProfileInput = z.infer<typeof updateMyProfileSchema>;

// HR edit. Department / designation / status / manager changes are recorded
// as lifecycle events with `effectiveDate` (defaults to today).
export const updateEmployeeSchema = z.object({
  ...selfEditableShape,
  // Name parts; the display name becomes "first last".
  firstName: personName().optional(),
  lastName: clearable(lastName()),
  dateOfBirth: clearable(dateOfBirth()),
  gender: z.nativeEnum(Gender).nullable().optional(),
  maritalStatus: z.nativeEnum(MaritalStatus).nullable().optional(),
  designationId: z.string().nullable().optional(),
  departmentId: z.string().nullable().optional(),
  reportingToId: z.string().nullable().optional(),
  alternateManagerId: z.string().nullable().optional(),
  coordinatorId: z.string().nullable().optional(),
  accountsManagerId: z.string().nullable().optional(),
  // Own weekly offs (0 = Sunday … 6 = Saturday); [] = follow the shift.
  weeklyOffsOverride: weekdays().optional(),
  // Branch transfer — Super Admin only (moving someone out of a region-scoped HR's region).
  regionId: z.string().min(1).optional(),
  employmentType: z.nativeEnum(EmploymentType).optional(),
  lifecycleStatus: z.nativeEnum(EmployeeLifecycleStatus).optional(),
  joiningDate: optionalDate,
  probationStartsOn: optionalDate,
  probationEndsOn: optionalDate,
  confirmedOn: optionalDate,
  noticePeriodDays: z.coerce.number().int().min(0).max(365).nullable().optional(),
  exitDate: optionalDate,
  workLocation: optionalText(200),
  effectiveDate: z.coerce.date().optional(),
  note: z.string().trim().max(500).optional(),
})
  .superRefine(endNotBefore('probationStartsOn', 'probationEndsOn'))
  .superRefine(endNotBefore('joiningDate', 'exitDate'));
export type UpdateEmployeeInput = z.infer<typeof updateEmployeeSchema>;

// null clears a field; omitted leaves it unchanged.
export const upsertStatutorySchema = z.object({
  // Pick from Admin > Masters > Banks; bankName is kept as typed text for old records.
  bankId: z.string().min(1).nullable().optional(),
  bankName: optionalText(120),
  accountHolderName: clearable(text(120, 2)),
  bankAccount: clearable(bankAccount()),
  ifsc: clearable(ifsc()),
  pan: clearable(pan()),
  aadhaar: clearable(aadhaar()),
  uan: clearable(uan()),
  pfNumber: clearable(pf()),
  esiNumber: clearable(esic()),
});
export type UpsertStatutoryInput = z.infer<typeof upsertStatutorySchema>;

export const uploadDocumentSchema = z.object({
  category: z.nativeEnum(HrDocumentCategory),
  title: z.string().trim().min(1, 'Title is required').max(150),
});
export type UploadDocumentInput = z.infer<typeof uploadDocumentSchema>;

export const setGroupsSchema = z.object({ groupIds: z.array(z.string().min(1)).max(50) });
export type SetGroupsInput = z.infer<typeof setGroupsSchema>;

export const setAssignmentsSchema = z.object({
  projectIds: z.array(z.string().min(1)).max(200),
  amcContractIds: z.array(z.string().min(1)).max(200),
});
export type SetAssignmentsInput = z.infer<typeof setAssignmentsSchema>;
