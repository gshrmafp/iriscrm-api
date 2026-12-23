import type { BrandColors } from './palette';

export interface BrandPreset extends BrandColors {
  id: string;
  name: string;
}

export const DEFAULT_PRESET_ID = 'indigo-navy';

// Professionally tuned starting points. The admin can pick one or set custom
// colours; either way the shades are derived in palette.ts.
export const BRAND_PRESETS: BrandPreset[] = [
  { id: 'indigo-navy', name: 'Indigo & Navy', primaryColor: '#3B4ECC', accentColor: '#0E9384', sidebarColor: '#111C40' },
  { id: 'royal-violet', name: 'Royal Violet', primaryColor: '#6941C6', accentColor: '#F79009', sidebarColor: '#1F1A3D' },
  { id: 'ocean-teal', name: 'Ocean Teal', primaryColor: '#0E7490', accentColor: '#EA580C', sidebarColor: '#0B2540' },
  { id: 'sapphire', name: 'Sapphire', primaryColor: '#175CD3', accentColor: '#0E9384', sidebarColor: '#101828' },
  { id: 'plum', name: 'Plum', primaryColor: '#9C2A74', accentColor: '#0E9384', sidebarColor: '#2A1030' },
];

const { primaryColor, accentColor, sidebarColor } = BRAND_PRESETS[0];
/** Colours only — safe to spread into a Prisma write. */
export const DEFAULT_BRAND: BrandColors = { primaryColor, accentColor, sidebarColor };
