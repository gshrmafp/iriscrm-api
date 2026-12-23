import { z } from 'zod';
import { HEX_RE, sidebarIsReadable } from './palette';
import { BRAND_PRESETS } from './presets';

const hex = z
  .string()
  .regex(HEX_RE, 'Use a hex colour like #3B4ECC')
  .transform((v) => v.toUpperCase());

export const updateBrandingSchema = z.object({
  preset: z
    .string()
    .refine((id) => BRAND_PRESETS.some((p) => p.id === id), 'Unknown preset')
    .nullish(),
  primaryColor: hex,
  accentColor: hex,
  sidebarColor: hex.refine(sidebarIsReadable, 'Sidebar colour is too light for white text — pick a darker colour'),
});
export type UpdateBrandingInput = z.infer<typeof updateBrandingSchema>;
