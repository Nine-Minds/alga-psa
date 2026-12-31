/**
 * Community Edition counterpart for marketplace catalog mapping contracts,
 * validation helpers, and pure resolution types. Imports nothing from `ee/`.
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
  readonly preferFinalOverEstimated?: boolean;
}

export interface AutoMatchEvaluation {
  readonly outcome: 'mapped' | 'unmapped' | 'ambiguous';
  readonly matchedTargetId: string | null;
  readonly candidates: readonly MarketplaceMappingCandidate[];
}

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
    throw new MarketplaceMappingError(errorCode, `${fieldName} must be a non-empty string.`);
  }
  return value.trim();
}

export function assertIsoCurrencyCode(value: unknown, fieldName = 'currencyCode'): string {
  if (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value)) {
    throw new MarketplaceMappingError(
      'invalid_currency',
      `${fieldName} must be an explicit 3-letter uppercase ISO-4217 currency code (got ${JSON.stringify(value)}).`
    );
  }
  return value;
}

export function normalizeNumeric20_6(
  value: string,
  fieldName: string,
  options: { allowNegative?: boolean } = {}
): string {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(typeof value === 'string' ? value.trim() : '');
  if (!match) {
    throw new MarketplaceMappingError(
      'invalid_decimal',
      `${fieldName} must be a plain decimal string (got "${value}").`
    );
  }
  const sign = match[1] === '-' ? '-' : '';
  const rawInt = match[2].replace(/^0+(?=\d)/, '');
  const rawFrac = match[3] ?? '';
  if (rawInt.length > 14 || rawFrac.length > 6) {
    throw new MarketplaceMappingError(
      'invalid_decimal',
      `${fieldName} exceeds numeric(20, 6) precision.`
    );
  }
  const paddedFrac = rawFrac.padEnd(6, '0');
  const isZero = rawInt === '0' && /^0+$/.test(paddedFrac);
  if (sign === '-' && !isZero && !options.allowNegative) {
    throw new MarketplaceMappingError('invalid_decimal', `${fieldName} must be non-negative.`);
  }
  return `${isZero ? '' : sign}${rawInt}.${paddedFrac}`;
}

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
  const fracPart = (abs % 1_000_000n).toString().padStart(6, '0');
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
      `${fieldName} must be a valid ISO-8601 timestamp.`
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
    return { startIso: parsedStart.iso, endIso: null, startMs: parsedStart.ms, endMs: null };
  }
  const parsedEnd = parseIsoTimestampMs(end, endField);
  if (parsedEnd.ms <= parsedStart.ms) {
    throw new MarketplaceMappingError(
      'invalid_interval',
      `${endField} must be strictly after ${startField}.`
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
  if (
    typeof value !== 'string' ||
    !(MARKETPLACE_COST_SOURCE_KINDS as readonly string[]).includes(value)
  ) {
    throw new MarketplaceMappingError('invalid_source_kind', `Invalid cost sourceKind "${String(value)}".`);
  }
  return value as MarketplaceCostSourceKind;
}

export function assertCostFinality(value: unknown): MarketplaceCostFinality {
  if (
    typeof value !== 'string' ||
    !(MARKETPLACE_COST_FINALITIES as readonly string[]).includes(value)
  ) {
    throw new MarketplaceMappingError('invalid_finality', `Invalid cost finality "${String(value)}".`);
  }
  return value as MarketplaceCostFinality;
}

export function assertCostEntryKind(value: unknown): MarketplaceCostEntryKind {
  if (
    typeof value !== 'string' ||
    !(MARKETPLACE_COST_ENTRY_KINDS as readonly string[]).includes(value)
  ) {
    throw new MarketplaceMappingError('invalid_entry_kind', `Invalid cost entryKind "${String(value)}".`);
  }
  return value as MarketplaceCostEntryKind;
}

export function assertEffectiveDateBasis(value: unknown): MarketplaceEffectiveDateBasis {
  if (value !== 'source_effective' && value !== 'first_observed') {
    throw new MarketplaceMappingError(
      'invalid_effective_date_basis',
      `Invalid effectiveDateBasis "${String(value)}".`
    );
  }
  return value;
}

export function resolveCostCandidatesPure<
  TEntry extends MarketplaceOfferCostCandidate,
>(
  _entries: readonly TEntry[],
  options: ResolveCostCandidatesOptions
): EffectiveOfferCostResolution<TEntry> {
  return {
    status: 'missing',
    effectiveCost: null,
    governingSource: null,
    authorityPolicy: options.costAuthorityPolicy ?? null,
    candidates: [],
    alternateEntries: [],
    coveredEstimatedEntries: [],
    competingSources: [],
    competingCurrencies: [],
    reason: 'Marketplace cost resolution is only available in Alga PSA Enterprise Edition.',
  };
}

export function evaluateCandidateMatchesPure(
  candidates: readonly MarketplaceMappingCandidate[]
): AutoMatchEvaluation {
  if (candidates.length === 0) {
    return { outcome: 'unmapped', matchedTargetId: null, candidates: [] };
  }
  if (candidates.length === 1) {
    return { outcome: 'mapped', matchedTargetId: candidates[0].targetId, candidates: [...candidates] };
  }
  return { outcome: 'ambiguous', matchedTargetId: null, candidates: [...candidates] };
}
