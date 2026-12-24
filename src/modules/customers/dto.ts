import { z } from 'zod';
import { queryBool } from '../../core/validation/queryBool';
import { amount, email, mobile, opt, orgName, personName, pincode, text } from '../../core/validation/fields';

const contactSchema = z.object({
  name: personName(),
  phone: opt(mobile()),
  email: opt(email()),
});

const addressSchema = z.object({
  line1: text(200, 1),
  city: opt(text(80)),
  state: opt(text(80)),
  pincode: opt(pincode()),
});

export const createCustomerSchema = z.object({
  name: orgName(),
  type: z.string().min(1, 'Type is required'), // e.g. Individual, Business
  revenue: opt(amount()), // annual revenue, sales-entered estimate
  contacts: z.array(contactSchema).optional(),
  addresses: z.array(addressSchema).optional(),
  regionId: z.string().optional(), // Admin may override; defaults to creator's region
});
export type CreateCustomerInput = z.infer<typeof createCustomerSchema>;

export const listCustomersQuerySchema = z.object({
  search: z.string().optional(), // matches name
  active: queryBool().optional(),
  page: z.coerce.number().int().positive().optional().default(1),
  pageSize: z.coerce.number().int().positive().max(200).optional().default(50),
  sortBy: z.enum(['createdAt', 'updatedAt', 'name']).optional().default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).optional().default('desc'),
});
export type ListCustomersQuery = z.infer<typeof listCustomersQuerySchema>;
