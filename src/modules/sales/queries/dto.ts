import { z } from 'zod';
import { MeetingType, QueryPriority, SalesQueryStatus, FollowUpStatus } from '@prisma/client';
import { REMARK_REQUIRED_STATUSES } from './pipeline';
import { queryBool } from '../../../core/validation/queryBool';
import { amount, clearable, email, gstin, mobile, opt, orgName, text } from '../../../core/validation/fields';
import { LIMITS } from '../../../core/validation/patterns';

// ---------- Sales Query CRUD ----------

export const createSalesQuerySchema = z.object({
  customerId: z.string().optional(),
  customerName: orgName(),
  companyName: opt(orgName()),
  contactPhone: opt(mobile()),
  contactEmail: opt(email()),
  address: opt(text(LIMITS.address)),
  gstNumber: opt(gstin()),
  city: opt(text(80)),
  meetingType: z.nativeEnum(MeetingType),
  visitDate: z.coerce.date().optional(),
  visitLocation: opt(text(300)),
  gpsLatitude: z.coerce.number().optional(),
  gpsLongitude: z.coerce.number().optional(),
  subject: opt(text(200)),
  requirement: text(2000, 1),
  priority: z.nativeEnum(QueryPriority).optional().default(QueryPriority.MEDIUM),
  productInterest: opt(text(200)),
  quantity: z.coerce.number().int().positive().optional(),
  budget: opt(amount()),
  estimatedValue: opt(amount()),
  expectedDeliveryDate: z.coerce.date().optional(),
  dueDate: z.coerce.date().optional(),
  slaDeadline: z.coerce.date().optional(),
  tags: z.array(z.string()).optional(),
  labels: z.record(z.unknown()).optional(),
  regionId: z.string().optional(),
  ownerId: z.string().optional(),
  assignedToId: z.string().optional(),
});
export type CreateSalesQueryInput = z.infer<typeof createSalesQuerySchema>;

export const updateSalesQuerySchema = z.object({
  customerName: orgName().optional(),
  companyName: clearable(orgName()),
  contactPhone: clearable(mobile()),
  contactEmail: clearable(email()),
  address: clearable(text(LIMITS.address)),
  gstNumber: clearable(gstin()),
  city: clearable(text(80)),
  meetingType: z.nativeEnum(MeetingType).optional(),
  visitDate: z.coerce.date().optional(),
  visitLocation: clearable(text(300)),
  gpsLatitude: z.coerce.number().optional(),
  gpsLongitude: z.coerce.number().optional(),
  subject: clearable(text(200)),
  requirement: text(2000, 1).optional(),
  priority: z.nativeEnum(QueryPriority).optional(),
  productInterest: clearable(text(200)),
  quantity: z.coerce.number().int().positive().optional(),
  budget: clearable(amount()),
  estimatedValue: clearable(amount()),
  expectedDeliveryDate: z.coerce.date().optional(),
  dueDate: z.coerce.date().optional(),
  slaDeadline: z.coerce.date().optional(),
  tags: z.array(z.string()).optional(),
  labels: z.record(z.unknown()).optional(),
});
export type UpdateSalesQueryInput = z.infer<typeof updateSalesQuerySchema>;

export const assignDepartmentSchema = z.object({
  departmentId: z.string().min(1),
  remark: opt(text(LIMITS.reason.max)),
});
export type AssignDepartmentInput = z.infer<typeof assignDepartmentSchema>;

export const reassignOwnerSchema = z.object({
  ownerId: z.string().min(1),
  assignedToId: z.string().optional(),
  remark: opt(text(LIMITS.reason.max)),
});
export type ReassignOwnerInput = z.infer<typeof reassignOwnerSchema>;

export const transitionStatusSchema = z
  .object({
    toStatus: z.nativeEnum(SalesQueryStatus),
    remark: opt(text(LIMITS.reason.max)),
  })
  .refine((data) => !REMARK_REQUIRED_STATUSES.includes(data.toStatus) || !!data.remark, {
    message: 'A remark is required for this status change',
    path: ['remark'],
  });
export type TransitionStatusInput = z.infer<typeof transitionStatusSchema>;

// ---------- Listing with pagination + advanced filters ----------

export const listSalesQueriesQuerySchema = z.object({
  status: z.nativeEnum(SalesQueryStatus).optional(),
  priority: z.nativeEnum(QueryPriority).optional(),
  departmentId: z.string().optional(),
  ownerId: z.string().optional(),
  assignedToId: z.string().optional(),
  productInterest: z.string().optional(),
  customerName: z.string().optional(),
  companyName: z.string().optional(),
  city: z.string().optional(),
  queryId: z.string().optional(),
  refNo: z.string().optional(),
  createdBy: z.string().optional(),
  dateFrom: z.coerce.date().optional(),
  dateTo: z.coerce.date().optional(),
  dueDateFrom: z.coerce.date().optional(),
  dueDateTo: z.coerce.date().optional(),
  tags: z.string().optional(), // comma-separated
  page: z.coerce.number().int().positive().optional().default(1),
  pageSize: z.coerce.number().int().positive().max(200).optional().default(50),
  sortBy: z.enum(['createdAt', 'updatedAt', 'dueDate', 'priority', 'estimatedValue']).optional().default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).optional().default('desc'),
});
export type ListSalesQueriesQuery = z.infer<typeof listSalesQueriesQuerySchema>;

// ---------- Comments ----------

export const createCommentSchema = z.object({
  body: text(LIMITS.comment, 1),
  parentId: z.string().optional(),
  isInternalNote: z.boolean().optional().default(false),
  mentionedUserIds: z.array(z.string()).optional().default([]),
  isPinned: z.boolean().optional().default(false),
});
export type CreateCommentInput = z.infer<typeof createCommentSchema>;

export const updateCommentSchema = z.object({
  body: text(LIMITS.comment, 1),
});
export type UpdateCommentInput = z.infer<typeof updateCommentSchema>;

export const pinCommentSchema = z.object({
  isPinned: z.boolean(),
});
export type PinCommentInput = z.infer<typeof pinCommentSchema>;

// ---------- Follow-ups ----------

export const createFollowUpSchema = z.object({
  title: text(200, 1),
  note: opt(text(LIMITS.longNote)),
  scheduledAt: z.coerce.date(),
  reminderMinutes: z.coerce.number().int().positive().optional(),
  channel: z.enum(['call', 'meeting', 'email', 'whatsapp', 'on_site', 'other']).optional(),
  assignedToId: z.string().optional(),
});
export type CreateFollowUpInput = z.infer<typeof createFollowUpSchema>;

export const updateFollowUpSchema = z.object({
  title: text(200, 1).optional(),
  note: clearable(text(LIMITS.longNote)),
  scheduledAt: z.coerce.date().optional(),
  reminderMinutes: z.coerce.number().int().positive().optional(),
  channel: z.enum(['call', 'meeting', 'email', 'whatsapp', 'on_site', 'other']).optional(),
  assignedToId: z.string().optional(),
});
export type UpdateFollowUpInput = z.infer<typeof updateFollowUpSchema>;

export const completeFollowUpSchema = z.object({
  customerResponse: opt(text(LIMITS.longNote)),
  outcome: opt(text(LIMITS.longNote)),
});
export type CompleteFollowUpInput = z.infer<typeof completeFollowUpSchema>;

export const rescheduleFollowUpSchema = z.object({
  scheduledAt: z.coerce.date(),
  note: opt(text(LIMITS.longNote)),
  reminderMinutes: z.coerce.number().int().positive().optional(),
});
export type RescheduleFollowUpInput = z.infer<typeof rescheduleFollowUpSchema>;

export const listFollowUpsQuerySchema = z.object({
  status: z.nativeEnum(FollowUpStatus).optional(),
  assignedToId: z.string().optional(),
  fromDate: z.coerce.date().optional(),
  toDate: z.coerce.date().optional(),
  includeOverdue: queryBool().optional().default(false),
});
export type ListFollowUpsQuery = z.infer<typeof listFollowUpsQuerySchema>;

// ---------- Dashboard ----------

export const dashboardStatsQuerySchema = z.object({
  fromDate: z.coerce.date().optional(),
  toDate: z.coerce.date().optional(),
});
export type DashboardStatsQuery = z.infer<typeof dashboardStatsQuerySchema>;

// ---------- Reports ----------

export const reportQuerySchema = z.object({
  reportType: z.enum([
    'sales_conversion',
    'pending_queries',
    'follow_ups',
    'employee_performance',
    'department_performance',
    'resolution_time',
    'lost_opportunity',
    'monthly_sales',
  ]),
  fromDate: z.coerce.date().optional(),
  toDate: z.coerce.date().optional(),
  departmentId: z.string().optional(),
  userId: z.string().optional(),
  regionId: z.string().optional(),
  format: z.enum(['json', 'csv']).optional().default('json'),
});
export type ReportQuery = z.infer<typeof reportQuerySchema>;
