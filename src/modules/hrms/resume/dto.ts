import { z } from 'zod';
import { amount, clearable, email, mobile, text } from '../../../core/validation/fields';

const year = z.coerce.number().int().min(1950).max(new Date().getUTCFullYear() + 1);
const optionalDate = z.coerce.date().nullable().optional();

export const qualificationSchema = z.object({
  degree: text(120, 1),
  institute: clearable(text(160)),
  yearOfPassing: year.nullable().optional(),
  grade: clearable(text(40)),
});

export const experienceSchema = z
  .object({
    company: text(160, 1),
    designation: clearable(text(120)),
    fromDate: optionalDate,
    toDate: optionalDate,
    summary: clearable(text(1000)),
  })
  .refine((e) => !e.fromDate || !e.toDate || e.toDate >= e.fromDate, { message: 'End date must be after the start date', path: ['toDate'] });

export const referenceSchema = z.object({
  name: text(120, 2),
  relation: clearable(text(160)),
  phone: clearable(mobile()),
  email: clearable(email()),
});

// Replaces the whole resume (lists are saved in the order given).
export const putResumeSchema = z.object({
  technicalExpertise: z.array(text(60, 1)).max(40).transform((skills) => [...new Set(skills)]),
  qualifications: z.array(qualificationSchema).max(20),
  experiences: z.array(experienceSchema).max(30),
  references: z.array(referenceSchema).max(10),
});
export type PutResumeInput = z.infer<typeof putResumeSchema>;

export const salaryComponentSchema = z.object({
  name: text(60, 1),
  kind: z.enum(['EARNING', 'DEDUCTION']),
  monthly: amount({ allowZero: true }),
});
export type SalaryComponent = z.infer<typeof salaryComponentSchema>;

export const addSalaryRevisionSchema = z.object({
  effectiveFrom: z.coerce.date(),
  ctcAnnual: amount(),
  components: z.array(salaryComponentSchema).max(25).default([]),
  note: clearable(text(500)),
});
export type AddSalaryRevisionInput = z.infer<typeof addSalaryRevisionSchema>;
