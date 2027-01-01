/**
 * Canonical content fingerprinting and secret scrubbing utilities for the
 * marketplace reader runner (plan pl-1c2265e9, slice S2, features F005, F006).
 */
import { createHash } from 'node:crypto';
import type { MarketplaceNormalizedRecord } from './contracts';

const DECIMAL_PATTERN = /^[+-]?\d+(?:\.\d+)?$/;
const MAX_DECIMAL_SCALE = 6;
const MAX_DECIMAL_INTEGER_DIGITS = 14; // numeric(20, 6) supports up to 14 integer digits + 6 fractional

/**
 * Validate and normalize an exact decimal string for `numeric(20, 6)` storage
 * and canonical fingerprinting. Returns null for null/undefined inputs.
 * Throws RangeError on invalid syntax, excess scale, or overflow.
 */
export function normalizeExactDecimal(
  value: string | null | undefined,
  options: { allowNegative?: boolean; requireInteger?: boolean } = {}
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new RangeError('Decimal value must be a string.');
  }
  const trimmed = value.trim();
  if (!DECIMAL_PATTERN.test(trimmed)) {
    throw new RangeError(`Invalid decimal value "${trimmed}".`);
  }
  const negative = trimmed.startsWith('-');
  const unsigned = trimmed.replace(/^[+-]/, '');
  const [rawInt, rawFrac = ''] = unsigned.split('.');
  const intPart = rawInt.replace(/^0+(?=\d)/, '');
  const trimmedFrac = rawFrac.replace(/0+$/, '');

  if (intPart.length > MAX_DECIMAL_INTEGER_DIGITS) {
    throw new RangeError(`Decimal value "${trimmed}" exceeds numeric(20, 6) integer precision.`);
  }
  if (trimmedFrac.length > MAX_DECIMAL_SCALE) {
    throw new RangeError(
      `Decimal value "${trimmed}" exceeds maximum supported fractional scale (${MAX_DECIMAL_SCALE}).`
    );
  }
  if (options.requireInteger && trimmedFrac.length > 0) {
    throw new RangeError(`Expected an integer value, got "${trimmed}".`);
  }

  const isZero = intPart === '0' && trimmedFrac.length === 0;
  if (negative && !isZero && !options.allowNegative) {
    throw new RangeError(`Expected a non-negative value, got "${trimmed}".`);
  }

  const paddedFrac = trimmedFrac.padEnd(MAX_DECIMAL_SCALE, '0');
  const sign = negative && !isZero ? '-' : '';
  return `${sign}${intPart}.${paddedFrac}`;
}

/**
 * Deterministic JSON serialization with lexicographically sorted object keys
 * and omitted `undefined` fields.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonStringify(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(String(value));
}

function normalizeOptionalTimestamp(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    return value;
  }
  return new Date(ms).toISOString();
}

export type MarketplaceFingerprintInput = Omit<
  MarketplaceNormalizedRecord,
  'contentFingerprint' | 'observedAt'
> & {
  readonly contentFingerprint?: string;
  readonly observedAt?: string;
};

/**
 * Compute a deterministic canonical SHA-256 content fingerprint for a normalized
 * marketplace observation. Excludes `observedAt` so replaying the exact same
 * source observation on a later poll yields the identical fingerprint.
 */
export function computeMarketplaceContentFingerprint(
  record: MarketplaceFingerprintInput
): string {
  const payload = {
    entityFamily: record.entityFamily,
    subject: {
      accountScope: record.subject.accountScope,
      providerNamespace: record.subject.providerNamespace,
      entityFamily: record.subject.entityFamily,
      externalId: record.subject.externalId,
      externalParentId: record.subject.externalParentId ?? null,
    },
    measure: record.measure,
    unit: record.unit,
    quantityValue: normalizeExactDecimal(record.quantityValue, { allowNegative: true }),
    unitAmount: normalizeExactDecimal(record.unitAmount, { allowNegative: true }),
    totalAmount: normalizeExactDecimal(record.totalAmount, { allowNegative: true }),
    currencyCode: record.currencyCode ?? null,
    effective: {
      effectiveAt: normalizeOptionalTimestamp(record.effective.effectiveAt),
      effectiveStart: normalizeOptionalTimestamp(record.effective.effectiveStart),
      effectiveEnd: normalizeOptionalTimestamp(record.effective.effectiveEnd),
      effectiveDateBasis: record.effective.effectiveDateBasis,
    },
    term: {
      billingTerm: record.term?.billingTerm ?? null,
      commitmentTerm: record.term?.commitmentTerm ?? null,
      renewalAt: normalizeOptionalTimestamp(record.term?.renewalAt),
      cancellationDeadlineAt: normalizeOptionalTimestamp(record.term?.cancellationDeadlineAt),
    },
    sourceEvidenceRef: record.sourceEvidenceRef,
    sourceRevision: record.sourceRevision ?? null,
    valueStatus: record.valueStatus,
  };

  const digest = createHash('sha256')
    .update(canonicalJsonStringify(payload))
    .digest('hex');
  return `sha256:${digest}`;
}

/**
 * Scrub any resolved tenant secret values (plus common auth header tokens) from
 * diagnostic strings before persisting run history, row rejections, or logs.
 */
export function scrubMarketplaceSecrets(
  text: string,
  secretValues: Iterable<string>
): string {
  let scrubbed = text;
  for (const raw of secretValues) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    scrubbed = scrubbed.split(trimmed).join('[REDACTED]');
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) {
      scrubbed = scrubbed.split(encoded).join('[REDACTED]');
    }
  }
  scrubbed = scrubbed.replace(
    /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
    '$1 [REDACTED]'
  );
  return scrubbed;
}

/**
 * Recursively scrub resolved secret values from an arbitrary JSON-safe record.
 */
export function scrubMarketplaceRecord(
  value: unknown,
  secretValues: Iterable<string>
): unknown {
  if (typeof value === 'string') {
    return scrubMarketplaceSecrets(value, secretValues);
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubMarketplaceRecord(item, secretValues));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubMarketplaceRecord(v, secretValues);
    }
    return out;
  }
  return value;
}
