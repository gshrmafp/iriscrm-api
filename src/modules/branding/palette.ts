// Brand palette derivation — pure functions, no dependencies.
//
// An admin picks three brand colours (primary, accent, sidebar). From those we
// derive every brand-related *semantic token* the clients use (hover/active
// shades, tints, dark-mode variants), keyed exactly like
// IrisFrontend/design-tokens/tokens.json so web and mobile can merge the result
// straight over their static defaults. Status colours (success/warning/error/
// info) are deliberately never derived — their meaning must not change.

export type Hex = string; // #RRGGBB

const WHITE = '#FFFFFF';
const BLACK = '#000000';
/** Dark-mode surfaces from tokens.json (bg / surface). */
const DARK_BG = '#0C1222';
const DARK_SURFACE = '#141B2E';

export const HEX_RE = /^#[0-9A-Fa-f]{6}$/;

function toRgb(hex: Hex): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toHex([r, g, b]: [number, number, number]): Hex {
  return `#${[r, g, b].map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
}

/** Linear blend: t = 0 → a, t = 1 → b. */
export function mix(a: Hex, b: Hex, t: number): Hex {
  const ca = toRgb(a);
  const cb = toRgb(b);
  return toHex([0, 1, 2].map((i) => ca[i] + (cb[i] - ca[i]) * t) as [number, number, number]);
}

function luminance(hex: Hex): number {
  const [r, g, b] = toRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.x contrast ratio (1–21). */
export function contrast(a: Hex, b: Hex): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Nudge `color` towards black (or white) in small steps until it reaches
 * `ratio` against `against`. Returns the colour unchanged if it already passes.
 */
export function ensureContrast(color: Hex, against: Hex, ratio: number, towards: 'darker' | 'lighter'): Hex {
  const target = towards === 'darker' ? BLACK : WHITE;
  for (let t = 0; t <= 1.0001; t += 0.02) {
    const c = mix(color, target, t);
    if (contrast(c, against) >= ratio) return c;
  }
  return target;
}

export interface BrandColors {
  primaryColor: Hex;
  accentColor: Hex;
  sidebarColor: Hex;
}

export type TokenOverrides = Record<string, string>;

export interface DerivedBrand {
  tokens: { light: TokenOverrides; dark: TokenOverrides };
  /** First two chart series follow the brand (primary, accent). */
  chart: { light: [Hex, Hex]; dark: [Hex, Hex] };
  /** True when the chosen primary was too light for white text and was darkened. */
  adjusted: boolean;
}

/** Minimum contrast between white sidebar text and the sidebar colour. */
export const SIDEBAR_MIN_CONTRAST = 4.5;

export function sidebarIsReadable(sidebar: Hex): boolean {
  return contrast(WHITE, sidebar) >= SIDEBAR_MIN_CONTRAST;
}

export function deriveBrandTokens({ primaryColor, accentColor, sidebarColor }: BrandColors): DerivedBrand {
  // ── Light ──
  const p = ensureContrast(primaryColor.toUpperCase(), WHITE, 4.5, 'darker');
  const navy = sidebarColor.toUpperCase();
  const light: TokenOverrides = {
    primary: p,
    primaryHover: mix(p, BLACK, 0.12),
    primaryActive: mix(p, BLACK, 0.24),
    primarySubtle: mix(p, WHITE, 0.92),
    primaryBorder: mix(p, WHITE, 0.7),
    onPrimary: WHITE,
    focusRing: `${p}66`,
    accent: accentColor.toUpperCase(),
    accentSubtle: mix(accentColor, WHITE, 0.9),
    navy,
    navyHover: mix(navy, WHITE, 0.08),
    navyActive: mix(navy, WHITE, 0.14),
    onNavy: WHITE,
    onNavyMuted: mix(WHITE, navy, 0.3),
  };

  // ── Dark ──
  const pd = ensureContrast(mix(primaryColor, WHITE, 0.3), DARK_SURFACE, 4.5, 'lighter');
  const ad = ensureContrast(mix(accentColor, WHITE, 0.2), DARK_SURFACE, 4.5, 'lighter');
  const navyD = mix(navy, BLACK, 0.4);
  const dark: TokenOverrides = {
    primary: pd,
    primaryHover: mix(pd, WHITE, 0.15),
    primaryActive: mix(pd, BLACK, 0.15),
    primarySubtle: mix(primaryColor, DARK_BG, 0.78),
    primaryBorder: mix(primaryColor, DARK_BG, 0.55),
    onPrimary: DARK_BG,
    focusRing: `${pd}66`,
    accent: ad,
    accentSubtle: mix(accentColor, DARK_BG, 0.8),
    navy: navyD,
    navyHover: mix(navyD, WHITE, 0.07),
    navyActive: mix(navyD, WHITE, 0.13),
    onNavy: WHITE,
    onNavyMuted: mix(WHITE, navyD, 0.32),
  };

  return {
    tokens: { light, dark },
    chart: { light: [p, light.accent], dark: [pd, ad] },
    adjusted: p !== primaryColor.toUpperCase(),
  };
}
