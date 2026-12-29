import { z } from 'zod';
import { CatalogItemType, PriceRuleType } from '@prisma/client';
import { queryBool } from '../../../core/validation/queryBool';
import { amount, clearable, endNotBefore, text } from '../../../core/validation/fields';
import { LIMITS } from '../../../core/validation/patterns';

const catalogItemShape = {
  code: text(40, 1),
  name: text(LIMITS.orgName.max, 2),
  category: text(60, 1),
  // Pick unitId from Admin > Masters > Units (the unit text then follows the
  // master's name); a typed unit still works for older clients.
  unit: text(20, 1).optional(),
  unitId: z.string().min(1).nullable().optional(),
  brandId: z.string().min(1).nullable().optional(),
  itemType: z.nativeEnum(CatalogItemType).optional(),
  basePrice: amount(),
  mrp: clearable(amount()),
  taxClass: text(20, 1),
};

export const createCatalogItemSchema = z
  .object(catalogItemShape)
  .refine((v) => !!v.unit || !!v.unitId, { message: 'Choose a unit', path: ['unitId'] });
export type CreateCatalogItemInput = z.infer<typeof createCatalogItemSchema>;

export const updateCatalogItemSchema = z.object(catalogItemShape).partial().extend({
  active: z.boolean().optional(),
});
export type UpdateCatalogItemInput = z.infer<typeof updateCatalogItemSchema>;

// ---------- Listing with pagination + filters ----------

export const listCatalogItemsQuerySchema = z.object({
  category: z.string().optional(),
  taxClass: z.string().optional(),
  brandId: z.string().optional(),
  itemType: z.nativeEnum(CatalogItemType).optional(),
  active: queryBool().optional(),
  search: z.string().optional(), // matches code / name
  page: z.coerce.number().int().positive().optional().default(1),
  // Higher ceiling than other list endpoints: the catalog is a small, fixed
  // reference dataset (hundreds, not thousands) and several pickers
  // (quotation builder, price rules, win dialog) need to fetch it in full.
  pageSize: z.coerce.number().int().positive().max(500).optional().default(50),
  sortBy: z.enum(['name', 'basePrice', 'createdAt', 'category']).optional().default('name'),
  sortOrder: z.enum(['asc', 'desc']).optional().default('asc'),
});
export type ListCatalogItemsQuery = z.infer<typeof listCatalogItemsQuerySchema>;

export const createPriceRuleSchema = z.object({
  catalogItemId: z.string().min(1),
  regionId: z.string().optional(),
  ruleType: z.nativeEnum(PriceRuleType),
  value: z.coerce.number(),
  effectiveFrom: z.coerce.date(),
  effectiveTo: z.coerce.date().optional(),
}).superRefine(endNotBefore('effectiveFrom', 'effectiveTo'));
export type CreatePriceRuleInput = z.infer<typeof createPriceRuleSchema>;
