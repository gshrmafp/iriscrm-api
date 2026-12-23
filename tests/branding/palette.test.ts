import { contrast, deriveBrandTokens, ensureContrast, mix, sidebarIsReadable } from '../../src/modules/branding/palette';
import { BRAND_PRESETS } from '../../src/modules/branding/presets';
import { updateBrandingSchema } from '../../src/modules/branding/dto';

const DARK_SURFACE = '#141B2E';
const STATUS_KEYS = ['success', 'warning', 'error', 'info', 'neutral', 'successBg', 'errorBg', 'warningBg', 'infoBg'];

describe('branding palette maths', () => {
  it('computes WCAG contrast', () => {
    expect(contrast('#FFFFFF', '#000000')).toBeCloseTo(21, 0);
    expect(contrast('#FFFFFF', '#FFFFFF')).toBeCloseTo(1, 5);
    expect(contrast('#3B4ECC', '#FFFFFF')).toBeGreaterThan(6.5);
  });

  it('mixes colours linearly', () => {
    expect(mix('#000000', '#FFFFFF', 0)).toBe('#000000');
    expect(mix('#000000', '#FFFFFF', 1)).toBe('#FFFFFF');
    expect(mix('#000000', '#FFFFFF', 0.5)).toBe('#808080');
  });

  it('ensureContrast leaves passing colours alone and fixes failing ones', () => {
    expect(ensureContrast('#3B4ECC', '#FFFFFF', 4.5, 'darker')).toBe('#3B4ECC');
    const fixed = ensureContrast('#FFD166', '#FFFFFF', 4.5, 'darker');
    expect(contrast(fixed, '#FFFFFF')).toBeGreaterThanOrEqual(4.5);
  });
});

describe('deriveBrandTokens', () => {
  it.each(BRAND_PRESETS)('$name meets AA in light and dark', (preset) => {
    const { tokens, adjusted } = deriveBrandTokens(preset);
    expect(adjusted).toBe(false);
    expect(contrast(tokens.light.primary, '#FFFFFF')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens.light.onPrimary, tokens.light.primary)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens.dark.primary, DARK_SURFACE)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens.light.onNavy, tokens.light.navy)).toBeGreaterThanOrEqual(4.5);
  });

  it('never overrides status colours', () => {
    const { tokens } = deriveBrandTokens(BRAND_PRESETS[1]);
    for (const key of STATUS_KEYS) {
      expect(tokens.light).not.toHaveProperty(key);
      expect(tokens.dark).not.toHaveProperty(key);
    }
  });

  it('light and dark override the same keys', () => {
    const { tokens } = deriveBrandTokens(BRAND_PRESETS[2]);
    expect(Object.keys(tokens.dark).sort()).toEqual(Object.keys(tokens.light).sort());
  });

  it('darkens a too-light primary and flags it', () => {
    const { tokens, adjusted } = deriveBrandTokens({ primaryColor: '#9DB4FF', accentColor: '#0E9384', sidebarColor: '#111C40' });
    expect(adjusted).toBe(true);
    expect(contrast(tokens.light.primary, '#FFFFFF')).toBeGreaterThanOrEqual(4.5);
  });
});

describe('updateBrandingSchema', () => {
  const base = { primaryColor: '#3b4ecc', accentColor: '#0E9384', sidebarColor: '#111C40' };

  it('accepts and upper-cases valid colours', () => {
    expect(updateBrandingSchema.parse(base).primaryColor).toBe('#3B4ECC');
  });

  it('rejects malformed hex', () => {
    expect(() => updateBrandingSchema.parse({ ...base, accentColor: 'red' })).toThrow();
  });

  it('rejects a sidebar too light for white text', () => {
    expect(sidebarIsReadable('#E4E7EC')).toBe(false);
    expect(() => updateBrandingSchema.parse({ ...base, sidebarColor: '#E4E7EC' })).toThrow(/too light/);
  });

  it('rejects an unknown preset', () => {
    expect(() => updateBrandingSchema.parse({ ...base, preset: 'neon' })).toThrow();
  });
});
