import type { BrandingSettings } from '@prisma/client';
import { BadRequestError, NotFoundError } from '../../core/errors/AppError';
import { storage } from '../../core/storage';
import { deriveBrandTokens } from './palette';
import { BRAND_PRESETS, DEFAULT_BRAND, DEFAULT_PRESET_ID } from './presets';
import { brandingRepository } from './repository';
import type { UpdateBrandingInput } from './dto';

export const MAX_LOGO_BYTES = 512 * 1024;
const LOGO_TYPES: Record<string, (b: Buffer) => boolean> = {
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/webp': (b) => b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP',
};

function isDefaultColors(s: Pick<BrandingSettings, 'primaryColor' | 'accentColor' | 'sidebarColor'>) {
  return (
    s.primaryColor.toUpperCase() === DEFAULT_BRAND.primaryColor &&
    s.accentColor.toUpperCase() === DEFAULT_BRAND.accentColor &&
    s.sidebarColor.toUpperCase() === DEFAULT_BRAND.sidebarColor
  );
}

/**
 * Public shape. `tokens` are partial overrides keyed like tokens.json; they are
 * empty for the default brand so clients keep their hand-tuned static values.
 * `logoPath` is relative to the API base (…/api/v1) and carries `?v=` for
 * cache-busting.
 */
function present(s: BrandingSettings) {
  const derived = deriveBrandTokens(s);
  const isDefault = isDefaultColors(s);
  return {
    preset: s.preset,
    primaryColor: s.primaryColor,
    accentColor: s.accentColor,
    sidebarColor: s.sidebarColor,
    version: s.version,
    updatedAt: s.updatedAt,
    logoPath: s.logoStorageKey ? `/branding/logo?v=${s.version}` : null,
    adjusted: derived.adjusted,
    tokens: isDefault ? { light: {}, dark: {} } : derived.tokens,
    chart: isDefault ? null : derived.chart,
  };
}

export type BrandingDto = ReturnType<typeof present>;

export const brandingService = {
  async get() {
    return present(await brandingRepository.get());
  },

  presets() {
    return BRAND_PRESETS.map((p) => ({ ...p, ...deriveBrandTokens(p) }));
  },

  async update(input: UpdateBrandingInput, actorId: string) {
    return present(
      await brandingRepository.update({
        preset: input.preset ?? null,
        primaryColor: input.primaryColor,
        accentColor: input.accentColor,
        sidebarColor: input.sidebarColor,
        updatedById: actorId,
      }),
    );
  },

  /** Back to Indigo & Navy. The logo is kept — remove it separately. */
  async reset(actorId: string) {
    return present(await brandingRepository.update({ preset: DEFAULT_PRESET_ID, ...DEFAULT_BRAND, updatedById: actorId }));
  },

  async uploadLogo(file: Express.Multer.File | undefined, actorId: string) {
    if (!file) throw new BadRequestError('Choose an image to upload');
    const sniff = LOGO_TYPES[file.mimetype];
    if (!sniff || !sniff(file.buffer)) throw new BadRequestError('Logo must be a PNG, JPG or WebP image');

    const current = await brandingRepository.get();
    const stored = await storage.upload({ buffer: file.buffer, fileName: file.originalname, mimeType: file.mimetype, scope: 'branding' });
    const updated = await brandingRepository.update({ logoStorageKey: stored.storageKey, logoMimeType: file.mimetype, updatedById: actorId });
    if (current.logoStorageKey) await storage.delete(current.logoStorageKey);
    return present(updated);
  },

  async removeLogo(actorId: string) {
    const current = await brandingRepository.get();
    if (!current.logoStorageKey) return present(current);
    const updated = await brandingRepository.update({ logoStorageKey: null, logoMimeType: null, updatedById: actorId });
    await storage.delete(current.logoStorageKey);
    return present(updated);
  },

  async logoFile() {
    const s = await brandingRepository.get();
    if (!s.logoStorageKey || !s.logoMimeType) throw new NotFoundError('No logo uploaded');
    return { path: storage.getFilePath(s.logoStorageKey), mimeType: s.logoMimeType };
  },
};
