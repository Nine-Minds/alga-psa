/**
 * A form's own colors.
 *
 * Every value is optional and nothing is defaulted: a form with no appearance
 * set must emit no color styling at all, so the host's theming — including the
 * client portal's dark mode — keeps deciding how the form looks. Only where a
 * form owns the whole page (the survey respond page) does `pageBackground`
 * mean anything; a host that does not own the page simply never offers that
 * control.
 *
 * Pure: no React, no DOM. The renderer turns these into inline styles, the
 * builder's inspector into color inputs.
 */

export const FORM_APPEARANCE_KEYS = ['accent', 'pageBackground', 'cardBackground', 'text'] as const;

export type FormAppearanceKey = (typeof FORM_APPEARANCE_KEYS)[number];

export interface FormAppearanceSettings {
  /** Primary action color: the submit button, and the focus accent around it. */
  accent?: string;
  /** Behind the whole page. Honoured only by a host where the form owns the page. */
  pageBackground?: string;
  /** Behind the form itself and behind each section card. */
  cardBackground?: string;
  /** Body text inside the form. */
  text?: string;
}

const HEX_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** A `#rgb` or `#rrggbb` string, lowercased; null for anything else. */
export function normalizeHexColor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return HEX_PATTERN.test(trimmed) ? trimmed : null;
}

/** The stored appearance, with every unusable value dropped. `undefined` when nothing survives. */
export function normalizeFormAppearance(raw: unknown): FormAppearanceSettings | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const appearance: FormAppearanceSettings = {};
  for (const key of FORM_APPEARANCE_KEYS) {
    const color = normalizeHexColor(source[key]);
    if (color) appearance[key] = color;
  }
  return Object.keys(appearance).length > 0 ? appearance : undefined;
}

function expandHex(hex: string): [number, number, number] {
  const body = hex.slice(1);
  const full =
    body.length === 3
      ? body
          .split('')
          .map((char) => char + char)
          .join('')
      : body;
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
}

function channelLuminance(channel: number): number {
  const ratio = channel / 255;
  return ratio <= 0.03928 ? ratio / 12.92 : ((ratio + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance, 0 (black) to 1 (white). */
export function relativeLuminance(hex: string): number {
  const [red, green, blue] = expandHex(hex);
  return (
    0.2126 * channelLuminance(red) + 0.7152 * channelLuminance(green) + 0.0722 * channelLuminance(blue)
  );
}

/** WCAG contrast ratio between two colors, 1 to 21. */
export function contrastRatio(first: string, second: string): number {
  const a = relativeLuminance(first);
  const b = relativeLuminance(second);
  const [lighter, darker] = a >= b ? [a, b] : [b, a];
  return (lighter + 0.05) / (darker + 0.05);
}

/** WCAG AA for body text. */
export const READABLE_CONTRAST_RATIO = 4.5;

/** True when `foreground` on `background` clears WCAG AA. */
export function hasReadableContrast(foreground: string, background: string): boolean {
  return contrastRatio(foreground, background) >= READABLE_CONTRAST_RATIO;
}

/**
 * Black or white, whichever reads on `background`. Used for the label of a
 * button painted in the author's accent, so a pale accent never gets white text.
 */
export function readableTextColor(background: string): '#000000' | '#ffffff' {
  return relativeLuminance(background) > 0.45 ? '#000000' : '#ffffff';
}

/** The submit button's colors, or `undefined` when the author chose no accent. */
export function formAccentButtonStyle(
  appearance: FormAppearanceSettings | undefined,
): { backgroundColor: string; color: string; borderColor: string } | undefined {
  const accent = appearance?.accent;
  if (!accent) return undefined;
  return { backgroundColor: accent, color: readableTextColor(accent), borderColor: accent };
}

/**
 * The form container's colors. Absent values stay absent so the host's classes
 * keep deciding — React drops an `undefined` style property entirely.
 */
export function formSurfaceStyle(
  appearance: FormAppearanceSettings | undefined,
): { backgroundColor?: string; color?: string } | undefined {
  if (!appearance?.cardBackground && !appearance?.text) return undefined;
  return {
    ...(appearance.cardBackground ? { backgroundColor: appearance.cardBackground } : {}),
    ...(appearance.text ? { color: appearance.text } : {}),
  };
}

/** The page background, for a host where the form owns the page. */
export function formPageStyle(
  appearance: FormAppearanceSettings | undefined,
): { backgroundColor: string } | undefined {
  return appearance?.pageBackground ? { backgroundColor: appearance.pageBackground } : undefined;
}

export interface FormAppearanceWarning {
  key: FormAppearanceKey;
  against: FormAppearanceKey;
  ratio: number;
}

/**
 * Pairs the author has made unreadable, for the builder to warn about. Only
 * pairs where both colors are set are judged: against the host's own theme we
 * cannot know the other side.
 */
export function collectFormAppearanceWarnings(
  appearance: FormAppearanceSettings | undefined,
): FormAppearanceWarning[] {
  if (!appearance) return [];
  const warnings: FormAppearanceWarning[] = [];
  const pairs: Array<[FormAppearanceKey, FormAppearanceKey]> = [
    ['text', 'cardBackground'],
    ['accent', 'cardBackground'],
    ['cardBackground', 'pageBackground'],
  ];
  for (const [key, against] of pairs) {
    const foreground = appearance[key];
    const background = appearance[against];
    if (!foreground || !background) continue;
    const ratio = contrastRatio(foreground, background);
    // A card against a page is a surface, not text: it only has to be visible.
    const minimum = key === 'cardBackground' ? 1.2 : READABLE_CONTRAST_RATIO;
    if (ratio < minimum) warnings.push({ key, against, ratio });
  }
  return warnings;
}
