import { z } from 'zod';
import { amount, percent, text } from '../../../core/validation/fields';

export const quotationLineInputSchema = z.object({
  catalogItemId: z.string().optional(),
  description: text(300, 1),
  qty: z.coerce.number().positive('Quantity must be more than 0').max(99_999_999),
  unitPrice: amount({ allowZero: true }),
  discount: amount({ allowZero: true }).default(0), // amount, not %
  taxRatePct: percent().default(0),
});
export type QuotationLineInput = z.infer<typeof quotationLineInputSchema>;

export const createQuotationSchema = z.object({
  opportunityId: z.string().min(1),
  validTill: z.coerce.date().optional(),
  lines: z.array(quotationLineInputSchema).min(1),
});
export type CreateQuotationInput = z.infer<typeof createQuotationSchema>;

export const reviseQuotationSchema = createQuotationSchema.omit({ opportunityId: true });
export type ReviseQuotationInput = z.infer<typeof reviseQuotationSchema>;
