/**
 * Contracts, validation primitives, and pure resolution helpers for
 * supplier offers, dated costs, and independent catalog mappings
 * (plan pl-1c2265e9, slice S4, features F010, F011, F012).
 */
import type { MarketplaceEffectiveDateBasis } from './contracts';

export const MARKETPLACE_MAPPING_STATUSES = [
  'mapped',
  'unmapped',
  'ambiguous',
  'archived',
] as const;
export type MarketplaceMappingStatus =
  (typeof MARKETPLACE_MAPPING_STATUSES)[number];

export const MARKETPLACE_COST_SOURCE_KINDS = [
  'provider_api',
  'csv_import',
  'statement',
  'manual',
] as const;
export type MarketplaceCostSourceKind =
  (typeof MARKETPLACE_COST_SOURCE_KINDS)[number];

export const MARKETPLACE_COST_FINALITIES = ['estimated', 'final'] as const;
export type MarketplaceCostFinality =
  (typeof MARKETPLACE_COST_FINALITIES)[number];

export const MARKETPLACE_COST_ENTRY_KINDS = [
  'unit_cost',
  'statement_charge',
] as const;
export type MarketplaceCostEntryKind =
  (typeof MARKETPLACE_COST_ENTRY_KINDS)[number];

export const MARKETPLACE_COST_ENTRY_STATUSES = [
  'active',
  'superseded',
  'void',
] as const;
export type MarketplaceCostEntryStatus =
  (typeof MARKETPLACE_COST_ENTRY_STATUSES)[number];

export const MARKETPLACE_ACCOUNT_SCOPE_KINDS = [
  'client',
  'shared_pool',
  'unassigned',
] as const;
export type MarketplaceAccountScopeKind =
  (typeof MARKETPLACE_ACCOUNT_SCOPE_KINDS)[number];

export const MARKETPLACE_SUBJECT_MAPPING_FAMILIES = [
  'subscription_term',
  'pool',
] as const;
export type MarketplaceSubjectMappingFamily =
  (typeof MARKETPLACE_SUBJECT_MAPPING_FAMILIES)[number];

export const MARKETPLACE_REVIEW_SUBJECT_KINDS = [
  'offer',
  'account',
  'subscription_term',
  'pool',
] as const;
export type MarketplaceReviewSubjectKind =
  (typeof MARKETPLACE_REVIEW_SUBJECT_KINDS)[number];

export const MARKETPLACE_REVIEW_STATUSES = [
  'unmapped',
  'ambiguous',
  'resolved',
  'dismissed',
] as const;
export type MarketplaceReviewStatus =
  (typeof MARKETPLACE_REVIEW_STATUSES)[number];

export const MARKETPLACE_RESOLVED_TARGET_KINDS = [
  'product',
  'supplier_offer',
  'client',
  'shared_pool',
] as const;
export type MarketplaceResolvedTargetKind =
  (typeof MARKETPLACE_RESOLVED_TARGET_KINDS)[number];

export type MarketplaceMappingErrorCode =
  | 'invalid_currency'
  | 'invalid_unit'
  | 'invalid_decimal'
  | 'invalid_interval'
  | 'invalid_timestamp'
  | 'invalid_source_kind'
  | 'invalid_finality'
  | 'invalid_entry_kind'
  | 'invalid_effective_date_basis'
  | 'missing_attribution'
  | 'invalid_mapping_state'
  | 'invalid_entity_family'
  | 'invalid_product'
  | 'invalid_input'
  | 'offer_not_found'
  | 'identity_not_found'
  | 'mapping_not_found'
  | 'review_not_found'
  | 'duplicate_conflict'
  | 'authority_policy_required'
  | 'edition_unavailable';

export class MarketplaceMappingError extends Error {
  public readonly code: MarketplaceMappingErrorCode;

  constructor(code: MarketplaceMappingErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceMappingError';
    this.code = code;
  }
}

export interface MarketplaceMappingCandidate {
  readonly targetId: string;
  readonly targetKind: MarketplaceResolvedTargetKind;
  readonly label: string;
  readonly matchedOn: string;
}

export interface MarketplaceOfferCostCandidate {
  readonly cost_entry_id: string;
  readonly supplier_offer_id: string;
  readonly source_kind: MarketplaceCostSourceKind;
  readonly finality: MarketplaceCostFinality;
  readonly entry_kind: MarketplaceCostEntryKind;
  readonly unit: string;
  readonly currency_code: string;
  readonly unit_cost: string | null;
  readonly quantity: string | null;
  readonly total_amount: string | null;
  readonly effective_start: Date | string;
  readonly effective_end: Date | string | null;
  readonly effective_date_basis: MarketplaceEffectiveDateBasis;
  readonly observed_at: Date | string;
  readonly statement_period_start: Date | string | null;
  readonly statement_period_end: Date | string | null;
  readonly obligation_key: string | null;
  readonly source_evidence_ref: string;
  readonly source_revision: string | null;
  readonly content_fingerprint: string;
  readonly attributed_by: string | null;
  readonly attribution_note: string | null;
  readonly status: MarketplaceCostEntryStatus;
  readonly created_at: Date | string;
}

export type EffectiveCostResolutionStatus =
  | 'resolved'
  | 'missing'
  | 'authority_conflict'
  | 'currency_conflict';

export interface EffectiveOfferCostResolution<
  TEntry extends MarketplaceOfferCostCandidate = MarketplaceOfferCostCandidate,
> {
  readonly status: EffectiveCostResolutionStatus;
  readonly effectiveCost: TEntry | null;
  readonly governingSource: MarketplaceCostSourceKind | null;
  readonly authorityPolicy: MarketplaceCostSourceKind | null;
  readonly candidates: readonly TEntry[];
  readonly alternateEntries: readonly TEntry[];
  readonly coveredEstimatedEntries: readonly TEntry[];
  readonly competingSources: readonly MarketplaceCostSourceKind[];
  readonly competingCurrencies: readonly string[];
  readonly reason: string | null;
}

export interface ResolveCostCandidatesOptions {
  readonly asOf: Date | string;
  readonly costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  readonly currencyCode?: string;
  readonly unit?: string;
  readonly entryKind?: MarketplaceCostEntryKind | 'any';
  readonly finality?: MarketplaceCostFinality | 'any';
  /**
   * When true (default), a finalized statement covering the effective date
   * takes precedence over estimated offer costs without double-counting,
   * returning the covered estimates in `coveredEstimatedEntries`.
   */
  readonly preferFinalOverEstimated?: boolean;
}

export interface AutoMatchEvaluation {
  readonly outcome: 'mapped' | 'unmapped' | 'ambiguous';
  readonly matchedTargetId: string | null;
  readonly candidates: readonly MarketplaceMappingCandidate[];
}

const ISO_4217_PATTERN = /^[A-Z]{3}$/;
const DECIMAL_STRING_PATTERN = /^([+-]?)(\d+)(?:\.(\d+))?$/;
const MAX_INTEGER_DIGITS = 14;
const SCALE_DIGITS = 6;

const VALID_SOURCE_KINDS = new Set<string>(MARKETPLACE_COST_SOURCE_KINDS);
const VALID_FINALITIES = new Set<string>(MARKETPLACE_COST_FINALITIES);
const VALID_ENTRY_KINDS = new Set<string>(MARKETPLACE_COST_ENTRY_KINDS);
const VALID_EFFECTIVE_BASES = new Set<string>(['source_effective', 'first_observed']);

/**
 * Strip Citus shard-ID suffix (e.g. `constraint_name_107581` -> `constraint_name`)
 * before matching PostgreSQL constraint names.
 */
export function stripCitusShardSuffix(constraintName: string | undefined | null): string {
  if (!constraintName) return '';
  return constraintName.replace(/_\d+$/, '');
}

export function assertNonEmptyString(
  value: unknown,
  fieldName: string,
  errorCode: MarketplaceMappingErrorCode = 'invalid_input'
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MarketplaceMappingError(
      errorCode,
      `${fieldName} must be a non-empty string.`
    );
  }
  return value.trim();
}

/**
 * Strictly validate an explicit ISO-4217 currency code (`^[A-Z]{3}$`).
 * Never defaults currency or infers FX rates.
 */
export function assertIsoCurrencyCode(value: unknown, fieldName = 'currencyCode'): string {
  if (typeof value !== 'string' || !ISO_4217_PATTERN.test(value)) {
    throw new MarketplaceMappingError(
      'invalid_currency',
      `${fieldName} must be an explicit 3-letter uppercase ISO-4217 currency code (got ${JSON.stringify(value)}).`
    );
  }
  return value;
}

/**
 * Validate and normalize an exact decimal string to `numeric(20, 6)` fixed
 * precision without converting through IEEE-754 floating-point numbers.
 */
export function normalizeNumeric20_6(
  value: string,
  fieldName: string,
  options: { allowNegative?: boolean } = {}
): string {
  if (typeof value !== 'string') {
    throw new MarketplaceMappingError(
      'invalid_decimal',
      `${fieldName} must be a decimal string.`
    );
  }
  const trimmed = value.trim();
  const match = DECIMAL_STRING_PATTERN.exec(trimmed);
  if (!match) {
    throw new MarketplaceMappingError(
      'invalid_decimal',
      `${fieldName} must be a plain decimal string (got "${value}").`
    );
  }
  const sign = match[1] === '-' ? '-' : '';
  const rawInt = match[2].replace(/^0+(?=\d)/, '');
  const rawFrac = match[3] ?? '';

  if (rawInt.length > MAX_INTEGER_DIGITS) {
    throw new MarketplaceMappingError(
      'invalid_decimal',
      `${fieldName} exceeds numeric(20, 6) integer precision (${MAX_INTEGER_DIGITS} digits max).`
    );
  }
  if (rawFrac.length > SCALE_DIGITS) {
    throw new MarketplaceMappingError(
      'invalid_decimal',
      `${fieldName} exceeds numeric(20, 6) fractional precision (${SCALE_DIGITS} digits max; refusing to round "${value}").`
    );
  }

  const paddedFrac = rawFrac.padEnd(SCALE_DIGITS, '0');
  const isZero = rawInt === '0' && /^0+$/.test(paddedFrac);

  if (sign === '-' && !isZero && !options.allowNegative) {
    throw new MarketplaceMappingError(
      'invalid_decimal',
      `${fieldName} must be non-negative (got "${value}").`
    );
  }

  return `${isZero ? '' : sign}${rawInt}.${paddedFrac}`;
}

/**
 * Exact scaled integer representation (micro-units, 10^-6) for lossless
 * summation of `numeric(20, 6)` values in TypeScript.
 */
export function decimal6ToScaledBigInt(decimalValue: string): bigint {
  const normalized = normalizeNumeric20_6(decimalValue, 'decimalValue', {
    allowNegative: true,
  });
  const negative = normalized.startsWith('-');
  const unsigned = negative ? normalized.slice(1) : normalized;
  const [intPart, fracPart] = unsigned.split('.');
  const scaled = BigInt(intPart) * 1_000_000n + BigInt(fracPart);
  return negative ? -scaled : scaled;
}

export function scaledBigIntToDecimal6(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const intPart = abs / 1_000_000n;
  const fracPart = (abs % 1_000_000n).toString().padStart(SCALE_DIGITS, '0');
  return `${negative ? '-' : ''}${intPart.toString()}.${fracPart}`;
}

export function parseIsoTimestampMs(
  value: Date | string,
  fieldName: string
): { iso: string; ms: number } {
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  if (Number.isNaN(ms)) {
    throw new MarketplaceMappingError(
      'invalid_timestamp',
      `${fieldName} must be a valid ISO-8601 timestamp (got ${JSON.stringify(value)}).`
    );
  }
  return { iso: date.toISOString(), ms };
}

export function assertHalfOpenInterval(
  start: Date | string,
  end: Date | string | null | undefined,
  startField = 'effectiveStart',
  endField = 'effectiveEnd'
): { startIso: string; endIso: string | null; startMs: number; endMs: number | null } {
  const parsedStart = parseIsoTimestampMs(start, startField);
  if (end == null) {
    return {
      startIso: parsedStart.iso,
      endIso: null,
      startMs: parsedStart.ms,
      endMs: null,
    };
  }
  const parsedEnd = parseIsoTimestampMs(end, endField);
  if (parsedEnd.ms <= parsedStart.ms) {
    throw new MarketplaceMappingError(
      'invalid_interval',
      `${endField} (${parsedEnd.iso}) must be strictly after ${startField} (${parsedStart.iso}).`
    );
  }
  return {
    startIso: parsedStart.iso,
    endIso: parsedEnd.iso,
    startMs: parsedStart.ms,
    endMs: parsedEnd.ms,
  };
}

export function assertCostSourceKind(value: unknown): MarketplaceCostSourceKind {
  if (typeof value !== 'string' || !VALID_SOURCE_KINDS.has(value)) {
    throw new MarketplaceMappingError(
      'invalid_source_kind',
      `Invalid cost sourceKind "${String(value)}". Expected one of: ${MARKETPLACE_COST_SOURCE_KINDS.join(', ')}.`
    );
  }
  return value as MarketplaceCostSourceKind;
}

export function assertCostFinality(value: unknown): MarketplaceCostFinality {
  if (typeof value !== 'string' || !VALID_FINALITIES.has(value)) {
    throw new MarketplaceMappingError(
      'invalid_finality',
      `Invalid cost finality "${String(value)}". Expected one of: ${MARKETPLACE_COST_FINALITIES.join(', ')}.`
    );
  }
  return value as MarketplaceCostFinality;
}

export function assertCostEntryKind(value: unknown): MarketplaceCostEntryKind {
  if (typeof value !== 'string' || !VALID_ENTRY_KINDS.has(value)) {
    throw new MarketplaceMappingError(
      'invalid_entry_kind',
      `Invalid cost entryKind "${String(value)}". Expected one of: ${MARKETPLACE_COST_ENTRY_KINDS.join(', ')}.`
    );
  }
  return value as MarketplaceCostEntryKind;
}

export function assertEffectiveDateBasis(value: unknown): MarketplaceEffectiveDateBasis {
  if (typeof value !== 'string' || !VALID_EFFECTIVE_BASES.has(value)) {
    throw new MarketplaceMappingError(
      'invalid_effective_date_basis',
      `Invalid effectiveDateBasis "${String(value)}". Expected "source_effective" or "first_observed".`
    );
  }
  return value as MarketplaceEffectiveDateBasis;
}

function compareEntriesMostRecentFirst<T extends MarketplaceOfferCostCandidate>(
  a: T,
  b: T
): number {
  const startDiff =
    new Date(b.effective_start).getTime() - new Date(a.effective_start).getTime();
  if (startDiff !== 0) return startDiff;
  const observedDiff =
    new Date(b.observed_at).getTime() - new Date(a.observed_at).getTime();
  if (observedDiff !== 0) return observedDiff;
  const createdDiff =
    new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  if (createdDiff !== 0) return createdDiff;
  return b.cost_entry_id.localeCompare(a.cost_entry_id);
}

/**
 * Pure deterministic effective-cost resolver for a single supplier offer.
 *
 * Rules:
 *   1. Considers only `status === 'active'` entries covering `asOf` via
 *      half-open interval `effective_start <= asOf < effective_end` (or open end).
 *   2. Rejects mixed currencies with `currency_conflict` rather than inferring FX.
 *   3. When `preferFinalOverEstimated` is true (default) and a finalized
 *      statement/final cost covers `asOf`, the final entry supersedes estimated
 *      entries for the same period without double-counting (`coveredEstimatedEntries`).
 *   4. When multiple competing source kinds remain (e.g. `provider_api` and
 *      `csv_import`), requires an explicit `costAuthorityPolicy`; without one,
 *      returns `authority_conflict` instead of silently clobbering either source.
 */
export function resolveCostCandidatesPure<
  TEntry extends MarketplaceOfferCostCandidate,
>(
  entries: readonly TEntry[],
  options: ResolveCostCandidatesOptions
): EffectiveOfferCostResolution<TEntry> {
  const asOfMs = parseIsoTimestampMs(options.asOf, 'asOf').ms;
  const authorityPolicy = options.costAuthorityPolicy ?? null;
  const preferFinalOverEstimated = options.preferFinalOverEstimated ?? true;
  const entryKindFilter = options.entryKind ?? 'any';
  const finalityFilter = options.finality ?? 'any';

  if (options.currencyCode !== undefined) {
    assertIsoCurrencyCode(options.currencyCode, 'currencyCode');
  }
  if (authorityPolicy !== null) {
    assertCostSourceKind(authorityPolicy);
  }

  const covering = entries.filter((entry) => {
    if (entry.status !== 'active') return false;
    if (options.currencyCode && entry.currency_code !== options.currencyCode) return false;
    if (options.unit && entry.unit !== options.unit) return false;
    if (entryKindFilter !== 'any' && entry.entry_kind !== entryKindFilter) return false;
    if (finalityFilter !== 'any' && entry.finality !== finalityFilter) return false;

    const startMs = new Date(entry.effective_start).getTime();
    if (asOfMs < startMs) return false;
    if (entry.effective_end !== null) {
      const endMs = new Date(entry.effective_end).getTime();
      if (asOfMs >= endMs) return false;
    }
    return true;
  });

  if (covering.length === 0) {
    return {
      status: 'missing',
      effectiveCost: null,
      governingSource: null,
      authorityPolicy,
      candidates: [],
      alternateEntries: [],
      coveredEstimatedEntries: [],
      competingSources: [],
      competingCurrencies: [],
      reason: 'No active supplier cost covers the requested effective date.',
    };
  }

  const distinctCurrencies = Array.from(
    new Set(covering.map((entry) => entry.currency_code))
  ).sort();
  if (distinctCurrencies.length > 1) {
    return {
      status: 'currency_conflict',
      effectiveCost: null,
      governingSource: null,
      authorityPolicy,
      candidates: covering,
      alternateEntries: [],
      coveredEstimatedEntries: [],
      competingSources: Array.from(
        new Set(covering.map((entry) => entry.source_kind))
      ).sort() as MarketplaceCostSourceKind[],
      competingCurrencies: distinctCurrencies,
      reason: `Multiple currencies (${distinctCurrencies.join(', ')}) cover the requested date; specify currencyCode explicitly (FX is never inferred).`,
    };
  }

  let pool = covering;
  let coveredEstimatedEntries: TEntry[] = [];

  if (preferFinalOverEstimated) {
    const finalEntries = covering.filter((entry) => entry.finality === 'final');
    const estimatedEntries = covering.filter((entry) => entry.finality === 'estimated');
    if (finalEntries.length > 0) {
      pool = finalEntries;
      coveredEstimatedEntries = estimatedEntries;
    }
  }

  const distinctSources = Array.from(
    new Set(pool.map((entry) => entry.source_kind))
  ).sort() as MarketplaceCostSourceKind[];

  if (distinctSources.length === 1) {
    const chosenSource = distinctSources[0];
    // If an explicit policy is configured and differs from the only remaining source:
    // - If preferFinalOverEstimated is enabled and the remaining pool consists of
    //   finalized statement entries, allow the final statement to govern whether or
    //   not an estimated entry was also present for the period (monotonicity).
    // - Otherwise enforce the explicit policy so non-authoritative sources never silently win.
    const finalPromoted =
      preferFinalOverEstimated &&
      chosenSource === 'statement' &&
      pool.every((entry) => entry.finality === 'final');

    if (authorityPolicy !== null && authorityPolicy !== chosenSource && !finalPromoted) {
      return {
        status: 'missing',
        effectiveCost: null,
        governingSource: null,
        authorityPolicy,
        candidates: covering,
        alternateEntries: covering,
        coveredEstimatedEntries: [],
        competingSources: distinctSources,
        competingCurrencies: distinctCurrencies,
        reason: `Configured cost authority policy "${authorityPolicy}" has no active cost covering the requested date (available: ${chosenSource}).`,
      };
    }

    const sorted = [...pool].sort(compareEntriesMostRecentFirst);
    const winner = sorted[0];
    const alternateEntries = covering.filter(
      (entry) =>
        entry.cost_entry_id !== winner.cost_entry_id &&
        !coveredEstimatedEntries.some((c) => c.cost_entry_id === entry.cost_entry_id)
    );
    return {
      status: 'resolved',
      effectiveCost: winner,
      governingSource: winner.source_kind,
      authorityPolicy,
      candidates: covering,
      alternateEntries,
      coveredEstimatedEntries,
      competingSources: [],
      competingCurrencies: distinctCurrencies,
      reason: null,
    };
  }

  // Multiple competing sources in `pool` -> explicit authority policy required.
  if (authorityPolicy === null) {
    return {
      status: 'authority_conflict',
      effectiveCost: null,
      governingSource: null,
      authorityPolicy: null,
      candidates: covering,
      alternateEntries: [],
      coveredEstimatedEntries,
      competingSources: distinctSources,
      competingCurrencies: distinctCurrencies,
      reason: `Multiple cost sources (${distinctSources.join(', ')}) exist for this offer without an explicit source-of-authority policy.`,
    };
  }

  const governed = pool.filter((entry) => entry.source_kind === authorityPolicy);
  if (governed.length === 0) {
    return {
      status: 'missing',
      effectiveCost: null,
      governingSource: null,
      authorityPolicy,
      candidates: covering,
      alternateEntries: covering,
      coveredEstimatedEntries,
      competingSources: distinctSources,
      competingCurrencies: distinctCurrencies,
      reason: `Configured cost authority policy "${authorityPolicy}" has no active cost covering the requested date (available: ${distinctSources.join(', ')}).`,
    };
  }

  const sorted = [...governed].sort(compareEntriesMostRecentFirst);
  const winner = sorted[0];
  const alternateEntries = covering.filter(
    (entry) =>
      entry.cost_entry_id !== winner.cost_entry_id &&
      !coveredEstimatedEntries.some((c) => c.cost_entry_id === entry.cost_entry_id)
  );
  return {
    status: 'resolved',
    effectiveCost: winner,
    governingSource: winner.source_kind,
    authorityPolicy,
    candidates: covering,
    alternateEntries,
    coveredEstimatedEntries,
    competingSources: [],
    competingCurrencies: distinctCurrencies,
    reason: null,
  };
}

/**
 * Pure auto-match classifier:
 *   - 0 matches -> `unmapped` (never drop or silently create a target)
 *   - 1 match   -> `mapped`
 *   - >1 matches -> `ambiguous` (requires explicit operator decision)
 */
export function evaluateCandidateMatchesPure(
  candidates: readonly MarketplaceMappingCandidate[]
): AutoMatchEvaluation {
  const deduped = new Map<string, MarketplaceMappingCandidate>();
  for (const candidate of candidates) {
    const key = `${candidate.targetKind}:${candidate.targetId}`;
    if (!deduped.has(key)) {
      deduped.set(key, candidate);
    }
  }
  const uniqueCandidates = Array.from(deduped.values()).sort((a, b) =>
    a.targetId.localeCompare(b.targetId)
  );
  if (uniqueCandidates.length === 0) {
    return { outcome: 'unmapped', matchedTargetId: null, candidates: [] };
  }
  if (uniqueCandidates.length === 1) {
    return {
      outcome: 'mapped',
      matchedTargetId: uniqueCandidates[0].targetId,
      candidates: uniqueCandidates,
    };
  }
  return {
    outcome: 'ambiguous',
    matchedTargetId: null,
    candidates: uniqueCandidates,
  };
}
