import { prisma } from '../../core/db/prisma';
import { DEFAULT_BRAND, DEFAULT_PRESET_ID } from './presets';

const ID = 'default';

export const brandingRepository = {
  // The migration seeds the row; upsert keeps fresh/test databases working too.
  get() {
    return prisma.brandingSettings.upsert({
      where: { id: ID },
      update: {},
      create: { id: ID, preset: DEFAULT_PRESET_ID, ...DEFAULT_BRAND },
    });
  },

  update(data: {
    preset?: string | null;
    primaryColor?: string;
    accentColor?: string;
    sidebarColor?: string;
    logoStorageKey?: string | null;
    logoMimeType?: string | null;
    updatedById: string;
  }) {
    return prisma.brandingSettings.upsert({
      where: { id: ID },
      update: { ...data, version: { increment: 1 } },
      create: { id: ID, preset: DEFAULT_PRESET_ID, ...DEFAULT_BRAND, ...data, version: 2 },
    });
  },
};
