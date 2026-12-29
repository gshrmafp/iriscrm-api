/**
 * zod field builders for request DTOs, built on the shared rules in
 * ./patterns.ts (same rules and messages as the web and mobile forms).
 *
 * Optional fields: `opt(field)` turns '' / whitespace into undefined;
 * `clearable(field)` turns it into null (for PATCH bodies where null clears).
 */
import { z } from 'zod';
import {
  LIMITS, MESSAGES, PATTERNS,
  amountProblem, digitsOnly, isAadhaar, isValidDob, normalizeMobile, normalizePf,
  isIndianState, passwordProblem, upperNoSpace,
} from './patterns';

const isBlank = (v: unknown) => v === undefined || (typeof v === 'string' && v.trim() === '');

/** Optional field: blank → undefined. */
export const opt = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (isBlank(v) ? undefined : v), schema.optional());

/** Clearable field for updates: blank → null (clears), omitted → unchanged. */
export const clearable = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v !== undefined && isBlank(v) ? null : v), schema.nullable().optional());

export const mobile = () =>
  z.string({ required_error: MESSAGES.mobile })
    .transform(normalizeMobile)
    .refine((v) => PATTERNS.mobile.test(v), MESSAGES.mobile);

export const email = () =>
  z.string({ required_error: MESSAGES.email })
    .trim()
    .toLowerCase()
    .max(LIMITS.email, MESSAGES.email)
    .email(MESSAGES.email);

export const personName = () =>
  z.string({ required_error: MESSAGES.required })
    .trim()
    .min(LIMITS.personName.min, MESSAGES.personName)
    .max(LIMITS.personName.max, MESSAGES.personName)
    .regex(PATTERNS.personName, MESSAGES.personName);

export const orgName = () =>
  z.string({ required_error: MESSAGES.required })
    .trim()
    .min(LIMITS.orgName.min, MESSAGES.orgName)
    .max(LIMITS.orgName.max, MESSAGES.orgName);

/** Free text: trimmed, at most `max` characters, at least `min` (default 0). */
export const text = (max: number, min = 0) => {
  let s = z.string().trim().max(max, MESSAGES.maxChars(max));
  if (min > 0) s = s.min(min, min === 1 ? MESSAGES.required : MESSAGES.minChars(min));
  return s;
};

/** Reason / remark that must say something: 3–500 by default. */
export const reason = (min: number = LIMITS.reason.min, max: number = LIMITS.reason.max) => text(max, min);

export const pincode = () => z.string().trim().regex(PATTERNS.pincode, MESSAGES.pincode);
export const pan = () => z.string().transform(upperNoSpace).refine((v) => PATTERNS.pan.test(v), MESSAGES.pan);
export const ifsc = () => z.string().transform(upperNoSpace).refine((v) => PATTERNS.ifsc.test(v), MESSAGES.ifsc);
export const gstin = () => z.string().transform(upperNoSpace).refine((v) => PATTERNS.gstin.test(v), MESSAGES.gstin);
export const aadhaar = () => z.string().transform(digitsOnly).refine(isAadhaar, MESSAGES.aadhaar);
export const bankAccount = () =>
  z.string().transform((v) => v.replace(/\s/g, '')).refine((v) => PATTERNS.bankAccount.test(v), MESSAGES.bankAccount);
export const uan = () =>
  z.string().transform((v) => v.replace(/\s/g, '')).refine((v) => PATTERNS.uan.test(v), MESSAGES.uan);
export const esic = () =>
  z.string().transform((v) => v.replace(/\s/g, '')).refine((v) => PATTERNS.esic.test(v), MESSAGES.esic);
export const pf = () => z.string().transform(normalizePf).refine((v) => PATTERNS.pf.test(v), MESSAGES.pf);

/** Money in ₹: > 0 (or ≥ 0 with allowZero), ≤ Decimal(14,2), 2 decimals. */
export const amount = (opts: { allowZero?: boolean } = {}) =>
  z.coerce.number({ invalid_type_error: MESSAGES.amount }).superRefine((n, ctx) => {
    const problem = amountProblem(n, opts);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });

export const percent = () =>
  z.coerce.number({ invalid_type_error: MESSAGES.percent }).min(0, MESSAGES.percent).max(100, MESSAGES.percent);

/** Password being set or changed (never used for login). */
export const newPassword = () =>
  z.string({ required_error: MESSAGES.password }).superRefine((v, ctx) => {
    const problem = passwordProblem(v);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });

export const dateOfBirth = () => z.coerce.date().refine((d) => isValidDob(d), MESSAGES.dob);

/**
 * Object-level check that `end` is not before `start` (both optional).
 * Use with `.superRefine(endNotBefore('amcStartDate', 'amcEndDate'))`.
 */
export const endNotBefore =
  <K extends string>(startKey: K, endKey: K) =>
  (obj: Partial<Record<K, unknown>>, ctx: z.RefinementCtx) => {
    const start = obj[startKey];
    const end = obj[endKey];
    if (start instanceof Date && end instanceof Date && end < start) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: MESSAGES.dateRange, path: [endKey] });
    }
  };

/** Surname: like personName but a single initial ("Ravi K") is fine. */
export const lastName = () =>
  z.string({ required_error: MESSAGES.required })
    .trim()
    .min(1, MESSAGES.personName)
    .max(LIMITS.personName.max, MESSAGES.personName)
    .regex(PATTERNS.personName, MESSAGES.personName);

/** One of INDIAN_STATES (exact spelling, as offered in the dropdowns). */
export const indianState = () => z.string().trim().refine(isIndianState, 'Choose a state from the list');

/** Days of the week, 0 = Sunday … 6 = Saturday, no repeats. */
export const weekdays = () =>
  z.array(z.coerce.number().int().min(0).max(6))
    .max(7)
    .transform((days) => [...new Set(days)].sort((a, b) => a - b));
