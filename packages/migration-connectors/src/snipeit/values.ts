import { isSupportedCurrency } from '@alga-psa/core/formatters';
import {
  normalizeDateOnly,
  normalizeTimestamp,
  parseMoneyToMinorUnits,
  toRfc3339Seconds,
} from '../csv/values';
import type { SnipeItDateLike } from './types';

const HTML_ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#039': "'",
  '#39': "'",
  nbsp: ' ',
};

/**
 * Snipe-IT's REST API HTML-encodes several string fields (`name`, `notes`,
 * `address`, custom field values). Decode standard named and numeric entities
 * without interpreting HTML tags.
 */
export function decodeSnipeItText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const raw = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const decoded = trimmed.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    const key = entity.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(HTML_ENTITY_MAP, key)) {
      return HTML_ENTITY_MAP[key];
    }
    if (key.startsWith('#x')) {
      const code = Number.parseInt(key.slice(2), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
    } else if (key.startsWith('#')) {
      const code = Number.parseInt(key.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
    }
    return full;
  });
  const final = decoded.trim();
  return final.length > 0 ? final : null;
}

/** Extract the raw date/datetime string from a Snipe-IT date object or plain string. */
export function unwrapSnipeItDateString(value: SnipeItDateLike): string | null {
  if (!value) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'object') {
    const candidate = value.datetime ?? value.date ?? value.formatted;
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

/** Normalize a Snipe-IT date/datetime object or string to canonical `YYYY-MM-DD`. */
export function normalizeSnipeItDateOnly(value: SnipeItDateLike): string | null {
  const raw = unwrapSnipeItDateString(value);
  if (!raw) return null;
  const exact = normalizeDateOnly(raw);
  if (exact) return exact;
  const prefixMatch = /^(\d{4}-\d{2}-\d{2})(?:[T\s].*)?$/.exec(raw);
  if (prefixMatch) {
    return normalizeDateOnly(prefixMatch[1]) ?? null;
  }
  return null;
}

/**
 * Normalize a Snipe-IT timestamp or date-only value to RFC 3339 UTC.
 * Date-only values (such as `expected_checkin: { date: "2026-12-31" }`) map to
 * midnight UTC (`2026-12-31T00:00:00Z`).
 */
export function normalizeSnipeItTimestamp(value: SnipeItDateLike): string | null {
  const raw = unwrapSnipeItDateString(value);
  if (!raw) return null;
  const ts = normalizeTimestamp(raw);
  if (ts) return ts;
  const dateOnly = normalizeDateOnly(raw);
  if (dateOnly) return `${dateOnly}T00:00:00Z`;
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) {
    return toRfc3339Seconds(new Date(parsed));
  }
  return null;
}

/**
 * Compute warranty end date from `warranty_expires` if present, otherwise add
 * `warranty_months` calendar months to `purchase_date`.
 */
export function computeWarrantyEndsOn(
  warrantyExpires: SnipeItDateLike,
  purchaseDate: string | null,
  warrantyMonths: string | number | null | undefined,
): string | null {
  const explicit = normalizeSnipeItDateOnly(warrantyExpires);
  if (explicit) return explicit;
  if (!purchaseDate || warrantyMonths === null || warrantyMonths === undefined) return null;
  const rawMonths = typeof warrantyMonths === 'number'
    ? warrantyMonths
    : Number.parseInt(String(warrantyMonths).replace(/[^\d-]/g, ''), 10);
  if (!Number.isFinite(rawMonths) || rawMonths <= 0 || rawMonths > 1200) return null;
  const [yearStr, monthStr, dayStr] = purchaseDate.split('-');
  const year = Number(yearStr);
  const monthIndex = Number(monthStr) - 1;
  const day = Number(dayStr);
  const date = new Date(Date.UTC(year, monthIndex + rawMonths, day));
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

/** Map Snipe-IT status label type / meta onto Alga's `asset_statuses.kind`. */
export function normalizeSnipeItStatusKind(
  type: string | null | undefined,
  statusMeta?: string | null,
): 'deployable' | 'pending' | 'undeployable' | 'archived' | null {
  const raw = (type ?? statusMeta ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'deployable' || raw === 'deployed') return 'deployable';
  if (raw === 'pending') return 'pending';
  if (raw === 'undeployable') return 'undeployable';
  if (raw === 'archived') return 'archived';
  return null;
}

const COUNTRY_NAME_TO_ISO2: Record<string, string> = {
  'united states': 'US',
  'united states of america': 'US',
  usa: 'US',
  'u.s.a.': 'US',
  'u.s.': 'US',
  'united kingdom': 'GB',
  uk: 'GB',
  gbr: 'GB',
  'great britain': 'GB',
  england: 'GB',
  canada: 'CA',
  can: 'CA',
  australia: 'AU',
  aus: 'AU',
  germany: 'DE',
  deutschland: 'DE',
  deu: 'DE',
  france: 'FR',
  fra: 'FR',
  netherlands: 'NL',
  'the netherlands': 'NL',
  nld: 'NL',
  spain: 'ES',
  esp: 'ES',
  italy: 'IT',
  ita: 'IT',
  sweden: 'SE',
  swe: 'SE',
  poland: 'PL',
  pol: 'PL',
  portugal: 'PT',
  prt: 'PT',
  ireland: 'IE',
  irl: 'IE',
  'new zealand': 'NZ',
  nzl: 'NZ',
  brazil: 'BR',
  bra: 'BR',
  mexico: 'MX',
  mex: 'MX',
  japan: 'JP',
  jpn: 'JP',
  switzerland: 'CH',
  che: 'CH',
  austria: 'AT',
  aut: 'AT',
  belgium: 'BE',
  bel: 'BE',
  denmark: 'DK',
  dnk: 'DK',
  norway: 'NO',
  nor: 'NO',
  finland: 'FI',
  fin: 'FI',
  singapore: 'SG',
  sgp: 'SG',
  india: 'IN',
  ind: 'IN',
  'south africa': 'ZA',
  zaf: 'ZA',
};

/** Normalize a Snipe-IT country string into an ISO 3166-1 alpha-2 code when unambiguous. */
export function normalizeSnipeItCountryCode(raw: unknown): string | null {
  const decoded = decodeSnipeItText(raw);
  if (!decoded) return null;
  if (/^[A-Za-z]{2}$/.test(decoded)) {
    const upper = decoded.toUpperCase();
    return upper === 'UK' ? 'GB' : upper;
  }
  const key = decoded.toLowerCase().replace(/\s+/g, ' ');
  return COUNTRY_NAME_TO_ISO2[key] ?? null;
}

export interface ParsedSnipeItMoney {
  minor: number;
  currency: string | null;
  assumedCurrency: string | null;
}

/**
 * Parse a Snipe-IT `purchase_cost` into integer minor units using Alga's shared
 * money parser (`decimalTextToMinorUnits`). Never guesses a currency code from
 * a symbol or hardcodes USD: explicit ISO 4217 codes come from Snipe-IT's
 * currency field, and otherwise the caller-provided tenant `defaultCurrency`
 * is recorded as `assumedCurrency` so the applier verifies scale parity.
 */
export function parseSnipeItPurchaseCost(
  rawCost: string | number | null | undefined,
  explicitCurrency: string | null | undefined,
  defaultCurrency: string | undefined,
): { ok: true; value: ParsedSnipeItMoney | null } | { ok: false; reason: string } {
  if (rawCost === null || rawCost === undefined) {
    return { ok: true, value: null };
  }
  let text = typeof rawCost === 'number' ? String(rawCost) : rawCost.trim();
  if (!text) return { ok: true, value: null };

  // Snipe-IT frequently formats purchase_cost with leading/trailing currency symbols
  // or spaces (e.g. "$1,299.50" or "€ 850.00"). Strip non-numeric currency glyphs
  // while keeping signs, digits, dots, and commas so invalid strings still fail.
  text = text.replace(/^[^\d\-+.,]+/, '').replace(/[^\d.,]+$/, '').trim();
  if (!text) return { ok: true, value: null };

  const normalizedExplicit = explicitCurrency?.trim().toUpperCase() || null;
  if (normalizedExplicit && !isSupportedCurrency(normalizedExplicit)) {
    return { ok: false, reason: `unsupported currency "${normalizedExplicit}"` };
  }

  const normalizedDefault = defaultCurrency?.trim().toUpperCase() || null;
  const scaleCurrency = normalizedExplicit ?? (normalizedDefault && isSupportedCurrency(normalizedDefault) ? normalizedDefault : null);
  if (!scaleCurrency) {
    return { ok: false, reason: 'no explicit or tenant currency available to scale purchase_cost' };
  }

  const parsed = parseMoneyToMinorUnits(text, scaleCurrency);
  if ('reason' in parsed) {
    return { ok: false, reason: parsed.reason };
  }

  return {
    ok: true,
    value: {
      minor: parsed.minor,
      currency: normalizedExplicit,
      assumedCurrency: normalizedExplicit ? null : scaleCurrency,
    },
  };
}
