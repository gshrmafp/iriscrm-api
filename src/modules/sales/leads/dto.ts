import { z } from 'zod';
import { FollowUpPriority, LeadStatus, OpportunityStage } from '@prisma/client';
import { queryBool } from '../../../core/validation/queryBool';

// Indian mobile numbers: 10 digits starting 6-9, with an optional +91/91/0 STD-style prefix.
const MOBILE_REGEX = /^(?:\+?91[-\s]?|0)?[6-9]\d{9}$/;

export const addFollowUpSchema = z.object({
  note: z.string().min(1),
  channel: z.enum(['call', 'meeting', 'email']),
  nextActionAt: z.coerce.date().optional(),
  priority: z.nativeEnum(FollowUpPriority).optional(),
});
export type AddFollowUpInput = z.infer<typeof addFollowUpSchema>;

// Physical meeting log — note + silently-captured GPS (client sends whatever
// it already has from the location permission granted post-login; none of
// these are required so a meeting can still be logged if GPS is unavailable).
export const addMeetingSchema = z.object({
  note: z.string().min(1, 'Meeting note is required').max(400, 'Note must be 400 characters or fewer'),
  gpsLatitude: z.coerce.number().min(-90).max(90).optional(),
  gpsLongitude: z.coerce.number().min(-180).max(180).optional(),
  visitLocation: z.string().max(300).optional(),
});
export type AddMeetingInput = z.infer<typeof addMeetingSchema>;

// ---------- Listing with pagination + filters ----------

export const leadStageFilterValues = [
  'NEW_LEAD',
  'CONTACTED',
  'QUALIFIED',
  'QUOTATION',
  'MEETING',
  'PURCHASE_ORDER',
  'LOST',
] as const;
export type LeadStageFilter = (typeof leadStageFilterValues)[number];

export const listLeadsQuerySchema = z.object({
  status: z.nativeEnum(LeadStatus).optional(),
  // Filters by the linked Opportunity's stage instead of the Lead's own
  // status — post-qualification stages (Quotation/Followup/Meeting/Purchase
  // Order) live on Opportunity, not Lead, since a Lead converts into an
  // Opportunity once qualified. Mutually exclusive with `status` in practice
  // (a lead with an opportunity is already QUALIFIED), but both are applied
  // if both are sent.
  opportunityStage: z.nativeEnum(OpportunityStage).optional(),
  // Composite "Lead Journey" stage filter — folds Lead.status/currentStep and
  // Opportunity.stage into the same 6 stages shown on a lead's own journey
  // timeline, so the Leads list can filter the way a single lead is displayed.
  stage: z.enum(leadStageFilterValues).optional(),
  ownerId: z.string().optional(),
  search: z.string().optional(), // matches contactName / companyName / contactPhone / contactEmail
  dateFrom: z.coerce.date().optional(),
  dateTo: z.coerce.date().optional(),
  page: z.coerce.number().int().positive().optional().default(1),
  pageSize: z.coerce.number().int().positive().max(200).optional().default(50),
  sortBy: z.enum(['createdAt', 'updatedAt', 'contactName']).optional().default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).optional().default('desc'),
});
export type ListLeadsQuery = z.infer<typeof listLeadsQuerySchema>;

export const leadStatusSummaryQuerySchema = z.object({
  ownerId: z.string().optional(),
});
export type LeadStatusSummaryQuery = z.infer<typeof leadStatusSummaryQuerySchema>;

// Combined Lead+Opportunity "Lead Journey" breakdown for the Dashboard —
// same 7 stages as leadStageFilterValues, each with a count (and, for the
// Opportunity-backed stages, a value sum) plus a handful of recent leads.
export const journeySummaryQuerySchema = z.object({
  ownerId: z.string().optional(),
  dateFrom: z.coerce.date().optional(),
  dateTo: z.coerce.date().optional(),
});
export type JourneySummaryQuery = z.infer<typeof journeySummaryQuerySchema>;

// Per-owner version of the same 7-stage breakdown, for the Dashboard's Team
// performance table — no ownerId filter (it returns every owner in scope).
export const teamPerformanceQuerySchema = z.object({
  dateFrom: z.coerce.date().optional(),
  dateTo: z.coerce.date().optional(),
});
export type TeamPerformanceQuery = z.infer<typeof teamPerformanceQuerySchema>;

// ---------- Follow-ups aggregate (across leads, for an Activities-style view) ----------

export const listLeadFollowUpsQuerySchema = z.object({
  ownerId: z.string().optional(),
  completed: queryBool().optional(),
  page: z.coerce.number().int().positive().optional().default(1),
  pageSize: z.coerce.number().int().positive().max(200).optional().default(50),
});
export type ListLeadFollowUpsQuery = z.infer<typeof listLeadFollowUpsQuerySchema>;

// ---------- Stepped lead creation (3-step wizard) ----------

export const saveStep1Schema = z
  .object({
    companyName: z.string().min(1, 'Company name is required'),
    remarks: z.string().min(1, 'Remarks are required').max(400, 'Remarks must be 400 characters or fewer'),
    gpsLatitude: z.coerce.number().min(-90).max(90),
    gpsLongitude: z.coerce.number().min(-180).max(180),
    visitLocation: z.string().min(1, 'Location is required').max(300),
  });
export type SaveStep1Input = z.infer<typeof saveStep1Schema>;

export const saveStep2Schema = z.object({
  contactName: z.string().min(1, 'Customer name is required'),
  contactPhone: z.string().regex(MOBILE_REGEX, 'Enter a valid 10-digit mobile number'),
  contactEmail: z.string().email('Enter a valid email').optional().or(z.literal('')),
  discussionNote: z.string().min(1, 'Discussion note is required').max(400, 'Discussion note must be 400 characters or fewer'),
});
export type SaveStep2Input = z.infer<typeof saveStep2Schema>;

export const saveStep3Schema = z.discriminatedUnion('path', [
  z.object({
    path: z.literal('NOT_QUALIFIED'),
    remark: z.string().min(1, 'Remark is required'),
  }),
  z.object({
    path: z.literal('FUTURE_POTENTIAL'),
    followUpDate: z.coerce.date(),
    remarks: z.string().max(1000).optional(),
  }),
  z.object({
    path: z.literal('REQUIREMENT_IDENTIFIED'),
    dealType: z.enum(['INSTALLATION', 'AMC', 'MAINTENANCE']),
    quotationRef: z.string().min(1, 'Quotation number is required'),
    quotationDate: z.coerce.date(),
    quotationAmount: z.coerce.number().positive('Amount must be positive'),
  }),
]);
export type SaveStep3Input = z.infer<typeof saveStep3Schema>;
