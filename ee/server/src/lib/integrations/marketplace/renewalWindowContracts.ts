/**
 * Pure contracts, deadline precedence & labelled fallback evaluation, business
 * timezone window arithmetic, deterministic term fingerprinting, occurrence
 * keys, authorized record-reference builders/validators, and typed workflow
 * event payload builders for marketplace subscription renewal windows
 * (plan pl-1c2265e9, slice S15, features F030, F031).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 */
import { createHash } from 'node:crypto';
import {
  builtWorkflowPayload,
  marketplaceRenewalRecordReferenceSchema,
  marketplaceRenewalWindowDueEventPayloadSchema,
  type BuiltWorkflowPayload,
  type MarketplaceRenewalRecordReference,
  type MarketplaceRenewalWindowDueEventPayload,
} from '@alga-psa/event-schemas';
import {
  addDays,
  isValidTimeString,
  toLocalDateString,
  toZonedInstant,
} from '@alga-psa/shared/lib/recurrence';
import {
  assertOccurrenceNonEmptyString,
  assertOccurrenceUuid,
  assertOptionalOccurrenceUuid,
} from './workflowOccurrenceContracts';

// ── Constants & Enumerations ─────────────────────────────────────────────────

export const MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE =
  'MARKETPLACE_RENEWAL_WINDOW_DUE' as const;
export const MARKETPLACE_RENEWAL_WINDOW_DUE_SCHEMA_REF =
  'payload.MarketplaceRenewalWindowDue.v1' as const;

export const MARKETPLACE_RENEWAL_RULE_SCOPE_KINDS = [
  'tenant',
  'connection',
  'supplier_offer',
  'service',
  'subject_mapping',
  'subscription',
] as const;
export type MarketplaceRenewalRuleScopeKind =
  (typeof MARKETPLACE_RENEWAL_RULE_SCOPE_KINDS)[number];

export const MARKETPLACE_RENEWAL_RULE_STATUSES = [
  'active',
  'disabled',
  'archived',
] as const;
export type MarketplaceRenewalRuleStatus =
  (typeof MARKETPLACE_RENEWAL_RULE_STATUSES)[number];

export const MARKETPLACE_RENEWAL_DEADLINE_BASIS_VALUES = [
  'cancellation_deadline',
  'renewal_date_fallback',
] as const;
export type MarketplaceRenewalDeadlineBasis =
  (typeof MARKETPLACE_RENEWAL_DEADLINE_BASIS_VALUES)[number];

export const MARKETPLACE_RENEWAL_ATTRIBUTION_SCOPE_VALUES = [
  'client',
  'shared_pool',
  'unattributed',
] as const;
export type MarketplaceRenewalAttributionScope =
  (typeof MARKETPLACE_RENEWAL_ATTRIBUTION_SCOPE_VALUES)[number];

export const MARKETPLACE_RENEWAL_INVALIDATION_REASONS = [
  'term_changed',
  'term_cancelled',
  'subscription_removed',
  'source_inactive',
  'rule_disabled',
  'window_expired',
] as const;
export type MarketplaceRenewalInvalidationReason =
  (typeof MARKETPLACE_RENEWAL_INVALIDATION_REASONS)[number];

export const DEFAULT_RENEWAL_BUSINESS_TIMEZONE = 'UTC' as const;
export const DEFAULT_RENEWAL_LOCAL_TRIGGER_TIME = '00:00' as const;
export const MAX_RENEWAL_LEAD_DAYS = 3650;
export const DEFAULT_RENEWAL_CATCHUP_GRACE_MS = 15 * 60 * 1000;

export type MarketplaceRenewalWindowErrorCode =
  | 'edition_unavailable'
  | 'invalid_input'
  | 'invalid_timezone'
  | 'rule_not_found'
  | 'subscription_not_found'
  | 'cross_tenant_forbidden'
  | 'invalid_record_reference'
  | 'duplicate_conflict';

export class MarketplaceRenewalWindowError extends Error {
  public readonly code: MarketplaceRenewalWindowErrorCode;

  constructor(code: MarketplaceRenewalWindowErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceRenewalWindowError';
    this.code = code;
  }
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_LOCAL_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const RENEWAL_RECORD_URI_PATTERN =
  /^alga:\/\/tenant\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/marketplace\/subscriptions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const CANCELLED_STATUS_VALUES = new Set([
  'cancelled',
  'canceled',
  'terminated',
  'expired',
  'revoked',
  'deleted',
  'deprovisioned',
]);

// ── Strict Validators & Parsing ──────────────────────────────────────────────

export function assertRenewalNonEmptyString(
  value: unknown,
  fieldName: string
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MarketplaceRenewalWindowError(
      'invalid_input',
      `${fieldName} must be a non-empty string.`
    );
  }
  return value.trim();
}

export function assertRenewalUuid(value: unknown, fieldName: string): string {
  const str = assertRenewalNonEmptyString(value, fieldName);
  if (!UUID_PATTERN.test(str)) {
    throw new MarketplaceRenewalWindowError(
      'invalid_input',
      `${fieldName} must be a valid UUID.`
    );
  }
  return str.toLowerCase();
}

export function assertOptionalRenewalUuid(
  value: unknown,
  fieldName: string
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return assertRenewalUuid(value, fieldName);
}

export function assertRenewalLeadDays(value: unknown, fieldName = 'leadDays'): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_RENEWAL_LEAD_DAYS
  ) {
    throw new MarketplaceRenewalWindowError(
      'invalid_input',
      `${fieldName} must be an integer between 0 and ${MAX_RENEWAL_LEAD_DAYS}.`
    );
  }
  return value;
}

export function assertRenewalLocalTriggerTime(
  value: unknown,
  fieldName = 'localTriggerTime'
): string {
  const str = assertRenewalNonEmptyString(value, fieldName);
  if (!isValidTimeString(str)) {
    throw new MarketplaceRenewalWindowError(
      'invalid_input',
      `${fieldName} must be a 24-hour HH:MM string (e.g. "00:00" or "08:30").`
    );
  }
  return str;
}

export function assertRenewalRuleScopeKind(
  value: unknown
): MarketplaceRenewalRuleScopeKind {
  if (
    typeof value !== 'string' ||
    !(MARKETPLACE_RENEWAL_RULE_SCOPE_KINDS as readonly string[]).includes(value)
  ) {
    throw new MarketplaceRenewalWindowError(
      'invalid_input',
      `Invalid renewal window rule scopeKind "${String(value)}".`
    );
  }
  return value as MarketplaceRenewalRuleScopeKind;
}

export function assertRenewalRuleStatus(
  value: unknown
): MarketplaceRenewalRuleStatus {
  if (
    typeof value !== 'string' ||
    !(MARKETPLACE_RENEWAL_RULE_STATUSES as readonly string[]).includes(value)
  ) {
    throw new MarketplaceRenewalWindowError(
      'invalid_input',
      `Invalid renewal window rule status "${String(value)}".`
    );
  }
  return value as MarketplaceRenewalRuleStatus;
}

export function parseRenewalTimestamp(
  value: Date | string,
  fieldName: string
): { readonly date: Date; readonly ms: number; readonly iso: string } {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) {
    throw new MarketplaceRenewalWindowError(
      'invalid_input',
      `${fieldName} must be a valid ISO 8601 timestamp or Date.`
    );
  }
  return { date, ms, iso: date.toISOString() };
}

export function parseOptionalRenewalTimestamp(
  value: Date | string | null | undefined,
  fieldName: string
): { readonly date: Date; readonly ms: number; readonly iso: string } | null {
  if (value === null || value === undefined) {
    return null;
  }
  return parseRenewalTimestamp(value, fieldName);
}

/**
 * Strictly validate an IANA timezone identifier (e.g. "America/New_York",
 * "Pacific/Auckland", "Asia/Kolkata", "UTC"). Fails fast with `invalid_timezone`
 * on unrecognized or malformed timezone names.
 */
export function assertValidIanaTimeZone(
  value: unknown,
  fieldName = 'businessTimezone'
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MarketplaceRenewalWindowError(
      'invalid_timezone',
      `${fieldName} must be a non-empty IANA timezone identifier.`
    );
  }
  const trimmed = value.trim();
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
  } catch {
    throw new MarketplaceRenewalWindowError(
      'invalid_timezone',
      `Invalid IANA timezone "${trimmed}" for ${fieldName}.`
    );
  }
  return trimmed;
}

/**
 * Resolve the effective business timezone with strict validation:
 *   1. Rule override (`ruleTimeZone`) if non-null/non-empty
 *   2. Tenant configured timezone (`tenantTimeZone`, from `tenant_settings.settings.timezone`)
 *   3. `'UTC'` default
 */
export function resolveBusinessTimeZone(
  ruleTimeZone: string | null | undefined,
  tenantTimeZone: string | null | undefined
): string {
  if (ruleTimeZone !== null && ruleTimeZone !== undefined && ruleTimeZone.trim().length > 0) {
    return assertValidIanaTimeZone(ruleTimeZone, 'rule.businessTimezone');
  }
  if (tenantTimeZone !== null && tenantTimeZone !== undefined && tenantTimeZone.trim().length > 0) {
    return assertValidIanaTimeZone(tenantTimeZone, 'tenant.timezone');
  }
  return DEFAULT_RENEWAL_BUSINESS_TIMEZONE;
}

// ── Deadline Precedence, Cancellation Detection & Term Fingerprinting ────────

export interface ResolveSubscriptionTermDeadlineInput {
  readonly connectionStatus: string;
  readonly sourceStatus: string | null;
  readonly identityStatus: string;
  readonly observationValueStatus: string | null;
  readonly cancellationDeadlineAt: Date | string | null | undefined;
  readonly renewalAt: Date | string | null | undefined;
  readonly termMetadata?: Record<string, unknown> | null;
  readonly payloadMetadata?: Record<string, unknown> | null;
}

export type ResolvedSubscriptionTermDeadline =
  | {
      readonly actionable: false;
      readonly invalidationReason: MarketplaceRenewalInvalidationReason;
      readonly detail: string;
    }
  | {
      readonly actionable: true;
      readonly deadlineBasis: MarketplaceRenewalDeadlineBasis;
      readonly effectiveDeadlineAt: string;
      readonly cancellationDeadlineAt: string | null;
      readonly renewalAt: string | null;
      readonly reason: string;
    };

export function hasExplicitCancellationFlag(
  metadata: Record<string, unknown> | null | undefined
): boolean {
  if (!metadata || typeof metadata !== 'object') {
    return false;
  }
  if (
    metadata.cancelled === true ||
    metadata.canceled === true ||
    metadata.isCancelled === true ||
    metadata.isCanceled === true ||
    metadata.is_cancelled === true ||
    metadata.is_canceled === true
  ) {
    return true;
  }
  for (const key of ['status', 'termStatus', 'term_status', 'subscriptionStatus', 'subscription_status', 'lifecycleStatus', 'lifecycle_status']) {
    const val = metadata[key];
    if (typeof val === 'string' && CANCELLED_STATUS_VALUES.has(val.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Determine whether a subscription term is actionable and resolve its effective
 * deadline using PRD §5 precedence:
 *   - Prefer `cancellationDeadlineAt` when present (`deadlineBasis: 'cancellation_deadline'`)
 *   - Fall back to `renewalAt` when no cancellation deadline is present,
 *     explicitly labelled (`deadlineBasis: 'renewal_date_fallback'`)
 *   - Mark non-actionable with an explicit invalidation reason when the
 *     connection/source is inactive, the identity is removed/archived, the
 *     observation is removed/missing/unsupported, metadata flags cancellation,
 *     or neither deadline date is present.
 */
export function resolveSubscriptionTermDeadline(
  input: ResolveSubscriptionTermDeadlineInput
): ResolvedSubscriptionTermDeadline {
  if (input.connectionStatus !== 'active') {
    return {
      actionable: false,
      invalidationReason: 'source_inactive',
      detail: `Marketplace connection is "${input.connectionStatus}" (not active).`,
    };
  }
  if (input.sourceStatus !== null && input.sourceStatus !== 'active') {
    return {
      actionable: false,
      invalidationReason: 'source_inactive',
      detail: `Marketplace source is "${input.sourceStatus}" (not active).`,
    };
  }
  if (input.identityStatus !== 'active') {
    return {
      actionable: false,
      invalidationReason: 'subscription_removed',
      detail: `Subscription external identity is "${input.identityStatus}" (not active).`,
    };
  }
  if (input.observationValueStatus === 'removed') {
    return {
      actionable: false,
      invalidationReason: 'subscription_removed',
      detail: 'Latest subscription term observation has value_status "removed".',
    };
  }
  if (
    input.observationValueStatus === 'missing' ||
    input.observationValueStatus === 'unsupported'
  ) {
    return {
      actionable: false,
      invalidationReason: 'term_cancelled',
      detail: `Latest subscription term observation has non-actionable value_status "${input.observationValueStatus}".`,
    };
  }
  if (
    hasExplicitCancellationFlag(input.termMetadata) ||
    hasExplicitCancellationFlag(input.payloadMetadata)
  ) {
    return {
      actionable: false,
      invalidationReason: 'term_cancelled',
      detail: 'Subscription term metadata marks this term as cancelled or terminated.',
    };
  }

  const cancellation = parseOptionalRenewalTimestamp(
    input.cancellationDeadlineAt,
    'cancellationDeadlineAt'
  );
  const renewal = parseOptionalRenewalTimestamp(input.renewalAt, 'renewalAt');

  if (cancellation) {
    return {
      actionable: true,
      deadlineBasis: 'cancellation_deadline',
      effectiveDeadlineAt: cancellation.iso,
      cancellationDeadlineAt: cancellation.iso,
      renewalAt: renewal?.iso ?? null,
      reason:
        'Renewal window scheduled from the subscription cancellation deadline (preferred over renewal date).',
    };
  }

  if (renewal) {
    return {
      actionable: true,
      deadlineBasis: 'renewal_date_fallback',
      effectiveDeadlineAt: renewal.iso,
      cancellationDeadlineAt: null,
      renewalAt: renewal.iso,
      reason:
        'Renewal window scheduled using the renewal date as a labelled fallback because no cancellation deadline was provided.',
    };
  }

  return {
    actionable: false,
    invalidationReason: 'term_cancelled',
    detail: 'Subscription term has neither cancellationDeadlineAt nor renewalAt.',
  };
}

export interface ComputeSubscriptionTermFingerprintInput {
  readonly externalIdentityId: string;
  readonly deadlineBasis: MarketplaceRenewalDeadlineBasis;
  readonly effectiveDeadlineAt: Date | string;
  readonly cancellationDeadlineAt?: Date | string | null;
  readonly renewalAt?: Date | string | null;
  readonly billingTerm?: string | null;
  readonly commitmentTerm?: string | null;
}

/**
 * Deterministic canonical fingerprint of a subscription term's schedule-relevant
 * state. Any change to the deadline basis, cancellation deadline, renewal date,
 * billing term, or commitment term yields a new fingerprint, invalidating any
 * pending/failed occurrences for the superseded term.
 */
export function computeSubscriptionTermFingerprint(
  input: ComputeSubscriptionTermFingerprintInput
): string {
  const externalIdentityId = assertRenewalUuid(
    input.externalIdentityId,
    'externalIdentityId'
  );
  const effectiveDeadlineAt = parseRenewalTimestamp(
    input.effectiveDeadlineAt,
    'effectiveDeadlineAt'
  ).iso;
  const cancellationDeadlineAt =
    parseOptionalRenewalTimestamp(
      input.cancellationDeadlineAt,
      'cancellationDeadlineAt'
    )?.iso ?? null;
  const renewalAt =
    parseOptionalRenewalTimestamp(input.renewalAt, 'renewalAt')?.iso ?? null;
  const billingTerm =
    typeof input.billingTerm === 'string' && input.billingTerm.trim().length > 0
      ? input.billingTerm.trim()
      : null;
  const commitmentTerm =
    typeof input.commitmentTerm === 'string' && input.commitmentTerm.trim().length > 0
      ? input.commitmentTerm.trim()
      : null;

  const canonical = JSON.stringify({
    v: 1,
    externalIdentityId,
    deadlineBasis: input.deadlineBasis,
    effectiveDeadlineAt,
    cancellationDeadlineAt,
    renewalAt,
    billingTerm,
    commitmentTerm,
  });

  const hex = createHash('sha256').update(canonical).digest('hex');
  return `sha256:${hex}`;
}

// ── Business Timezone Lead-Window & Catch-Up Schedule Math ───────────────────

export interface EvaluateRenewalWindowScheduleInput {
  readonly effectiveDeadlineAt: Date | string;
  readonly leadDays: number;
  readonly businessTimezone: string;
  readonly localTriggerTime?: string;
  readonly now: Date | string;
  readonly catchUpGraceMs?: number;
}

export type RenewalWindowScheduleState = 'upcoming' | 'due' | 'expired';

export interface EvaluatedRenewalWindowSchedule {
  readonly state: RenewalWindowScheduleState;
  readonly isDue: boolean;
  readonly isActionable: boolean;
  readonly isCatchUp: boolean;
  readonly businessTimezone: string;
  readonly localTriggerTime: string;
  readonly effectiveDeadlineAt: string;
  readonly effectiveDeadlineLocalDate: string;
  readonly windowDate: string;
  readonly scheduledFor: string;
}

/**
 * Evaluate the renewal lead window for a subscription term in the configured
 * business timezone (never host-local time).
 *
 * Semantics:
 * - `effectiveDeadlineLocalDate`: local calendar date (`YYYY-MM-DD`) of
 *   `effectiveDeadlineAt` in `businessTimezone`.
 * - `windowDate`: `effectiveDeadlineLocalDate - leadDays` (calendar days).
 * - `scheduledFor`: wall-clock `(windowDate, localTriggerTime)` in
 *   `businessTimezone` (DST-safe via `toZonedInstant`). When `leadDays === 0`
 *   and `localTriggerTime` falls after `effectiveDeadlineAt`, clamps to local
 *   midnight (`00:00`) or `effectiveDeadlineAt` so the window never opens after
 *   the deadline.
 * - `now < scheduledFor` -> `'upcoming'` (`isDue: false`, `isActionable: true`).
 * - `scheduledFor <= now <= effectiveDeadlineAt` -> `'due'` (`isDue: true`,
 *   `isActionable: true`). `isCatchUp` is `true` when `now` is past the
 *   scheduled instant by at least `catchUpGraceMs` (default 15m) or has crossed
 *   onto a later local calendar date in `businessTimezone`.
 * - `now > effectiveDeadlineAt` -> `'expired'` (`isDue: false`,
 *   `isActionable: false`).
 */
export function evaluateRenewalWindowSchedule(
  input: EvaluateRenewalWindowScheduleInput
): EvaluatedRenewalWindowSchedule {
  const deadline = parseRenewalTimestamp(
    input.effectiveDeadlineAt,
    'effectiveDeadlineAt'
  );
  const now = parseRenewalTimestamp(input.now, 'now');
  const leadDays = assertRenewalLeadDays(input.leadDays, 'leadDays');
  const businessTimezone = assertValidIanaTimeZone(
    input.businessTimezone,
    'businessTimezone'
  );
  const localTriggerTime = assertRenewalLocalTriggerTime(
    input.localTriggerTime ?? DEFAULT_RENEWAL_LOCAL_TRIGGER_TIME,
    'localTriggerTime'
  );
  const catchUpGraceMs =
    input.catchUpGraceMs !== undefined
      ? Math.max(0, Math.floor(input.catchUpGraceMs))
      : DEFAULT_RENEWAL_CATCHUP_GRACE_MS;

  const effectiveDeadlineLocalDate = toLocalDateString(
    deadline.date,
    businessTimezone
  );
  const windowDate = addDays(effectiveDeadlineLocalDate, -leadDays);

  let scheduledDate = toZonedInstant(
    windowDate,
    localTriggerTime,
    businessTimezone
  );
  if (scheduledDate.getTime() > deadline.ms) {
    const startOfWindowDay = toZonedInstant(
      windowDate,
      DEFAULT_RENEWAL_LOCAL_TRIGGER_TIME,
      businessTimezone
    );
    scheduledDate =
      startOfWindowDay.getTime() <= deadline.ms
        ? startOfWindowDay
        : new Date(deadline.ms);
  }

  const scheduledForMs = scheduledDate.getTime();
  const scheduledFor = scheduledDate.toISOString();

  if (now.ms > deadline.ms) {
    return {
      state: 'expired',
      isDue: false,
      isActionable: false,
      isCatchUp: false,
      businessTimezone,
      localTriggerTime,
      effectiveDeadlineAt: deadline.iso,
      effectiveDeadlineLocalDate,
      windowDate,
      scheduledFor,
    };
  }

  if (now.ms < scheduledForMs) {
    return {
      state: 'upcoming',
      isDue: false,
      isActionable: true,
      isCatchUp: false,
      businessTimezone,
      localTriggerTime,
      effectiveDeadlineAt: deadline.iso,
      effectiveDeadlineLocalDate,
      windowDate,
      scheduledFor,
    };
  }

  const nowLocalDate = toLocalDateString(now.date, businessTimezone);
  const isCatchUp =
    now.ms - scheduledForMs >= catchUpGraceMs || nowLocalDate > windowDate;

  return {
    state: 'due',
    isDue: true,
    isActionable: true,
    isCatchUp,
    businessTimezone,
    localTriggerTime,
    effectiveDeadlineAt: deadline.iso,
    effectiveDeadlineLocalDate,
    windowDate,
    scheduledFor,
  };
}

// ── Deterministic Renewal-Window Occurrence Key ──────────────────────────────

export interface RenewalWindowOccurrenceKeyInput {
  readonly externalIdentityId: string;
  readonly ruleId: string;
  readonly termFingerprint: string;
  readonly leadDays: number;
  readonly deadlineBasis: MarketplaceRenewalDeadlineBasis;
  readonly effectiveDeadlineLocalDate: string;
}

/**
 * Deterministic occurrence key scoped to `(externalIdentityId, ruleId,
 * termFingerprint, leadDays, deadlineBasis, effectiveDeadlineLocalDate)`.
 *
 * Repeated evaluation ticks, retries, and concurrent sweeps for the same term
 * and lead window converge on the exact same `(tenant, occurrence_key)`,
 * `occurrence_id`, and `event_id`.
 */
export function computeRenewalWindowOccurrenceKey(
  input: RenewalWindowOccurrenceKeyInput
): string {
  const externalIdentityId = assertRenewalUuid(
    input.externalIdentityId,
    'externalIdentityId'
  );
  const ruleId = assertRenewalUuid(input.ruleId, 'ruleId');
  const termFingerprint = assertRenewalNonEmptyString(
    input.termFingerprint,
    'termFingerprint'
  );
  const leadDays = assertRenewalLeadDays(input.leadDays, 'leadDays');
  if (
    input.deadlineBasis !== 'cancellation_deadline' &&
    input.deadlineBasis !== 'renewal_date_fallback'
  ) {
    throw new MarketplaceRenewalWindowError(
      'invalid_input',
      `Invalid deadlineBasis "${String(input.deadlineBasis)}".`
    );
  }
  if (!ISO_LOCAL_DATE_PATTERN.test(input.effectiveDeadlineLocalDate)) {
    throw new MarketplaceRenewalWindowError(
      'invalid_input',
      `effectiveDeadlineLocalDate must be YYYY-MM-DD (got "${input.effectiveDeadlineLocalDate}").`
    );
  }
  return `renewal_window:${externalIdentityId}:${ruleId}:${termFingerprint}:${leadDays}:${input.deadlineBasis}:${input.effectiveDeadlineLocalDate}`;
}

// ── Authorized Record Reference Helpers ──────────────────────────────────────

export interface BuildMarketplaceRenewalRecordReferenceInput {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly sourceId?: string | null;
  readonly externalIdentityId: string;
  readonly externalSubscriptionId: string;
  readonly subjectMappingId?: string | null;
  readonly supplierOfferId?: string | null;
  readonly serviceId?: string | null;
  readonly clientId?: string | null;
  readonly clientContractId?: string | null;
  readonly contractLineId?: string | null;
  readonly bindingId?: string | null;
}

export function buildMarketplaceRenewalRecordUri(
  tenantId: string,
  externalIdentityId: string
): string {
  const normalizedTenant = assertRenewalUuid(tenantId, 'tenantId');
  const normalizedIdentityId = assertRenewalUuid(
    externalIdentityId,
    'externalIdentityId'
  );
  return `alga://tenant/${normalizedTenant}/marketplace/subscriptions/${normalizedIdentityId}`;
}

export function buildMarketplaceRenewalAppPath(
  externalIdentityId: string
): string {
  const normalizedIdentityId = assertRenewalUuid(
    externalIdentityId,
    'externalIdentityId'
  );
  return `/msp/billing/marketplace/subscriptions/${normalizedIdentityId}`;
}

export function parseMarketplaceRenewalRecordUri(
  recordUri: string
): { readonly tenantId: string; readonly externalIdentityId: string } {
  if (typeof recordUri !== 'string') {
    throw new MarketplaceRenewalWindowError(
      'invalid_record_reference',
      'recordUri must be a string.'
    );
  }
  const match = RENEWAL_RECORD_URI_PATTERN.exec(recordUri.trim());
  if (!match) {
    throw new MarketplaceRenewalWindowError(
      'invalid_record_reference',
      `Malformed marketplace subscription record URI "${recordUri}".`
    );
  }
  return {
    tenantId: match[1]!.toLowerCase(),
    externalIdentityId: match[2]!.toLowerCase(),
  };
}

export function buildMarketplaceRenewalRecordReference(
  input: BuildMarketplaceRenewalRecordReferenceInput
): MarketplaceRenewalRecordReference {
  const tenantId = assertRenewalUuid(input.tenantId, 'tenantId');
  const connectionId = assertRenewalUuid(input.connectionId, 'connectionId');
  const sourceId = assertOptionalRenewalUuid(input.sourceId, 'sourceId');
  const externalIdentityId = assertRenewalUuid(
    input.externalIdentityId,
    'externalIdentityId'
  );
  const externalSubscriptionId = assertRenewalNonEmptyString(
    input.externalSubscriptionId,
    'externalSubscriptionId'
  );
  const subjectMappingId = assertOptionalRenewalUuid(
    input.subjectMappingId,
    'subjectMappingId'
  );
  const supplierOfferId = assertOptionalRenewalUuid(
    input.supplierOfferId,
    'supplierOfferId'
  );
  const serviceId = assertOptionalRenewalUuid(input.serviceId, 'serviceId');
  const clientId = assertOptionalRenewalUuid(input.clientId, 'clientId');
  const clientContractId = assertOptionalRenewalUuid(
    input.clientContractId,
    'clientContractId'
  );
  const contractLineId = assertOptionalRenewalUuid(
    input.contractLineId,
    'contractLineId'
  );
  const bindingId = assertOptionalRenewalUuid(input.bindingId, 'bindingId');

  return marketplaceRenewalRecordReferenceSchema.parse({
    kind: 'marketplace_subscription_term',
    tenantId,
    connectionId,
    sourceId,
    externalIdentityId,
    externalSubscriptionId,
    subjectMappingId,
    supplierOfferId,
    serviceId,
    clientId,
    clientContractId,
    contractLineId,
    bindingId,
    appPath: buildMarketplaceRenewalAppPath(externalIdentityId),
    recordUri: buildMarketplaceRenewalRecordUri(tenantId, externalIdentityId),
  });
}

export function assertAuthorizedMarketplaceRenewalReference(
  authorizedTenantId: string,
  referenceOrUri: MarketplaceRenewalRecordReference | string
): { readonly tenantId: string; readonly externalIdentityId: string } {
  const normalizedCallerTenant = assertRenewalUuid(
    authorizedTenantId,
    'authorizedTenantId'
  );

  if (typeof referenceOrUri === 'string') {
    const parsed = parseMarketplaceRenewalRecordUri(referenceOrUri);
    if (parsed.tenantId !== normalizedCallerTenant) {
      throw new MarketplaceRenewalWindowError(
        'cross_tenant_forbidden',
        `Marketplace subscription record URI belongs to tenant "${parsed.tenantId}", not authorized tenant "${normalizedCallerTenant}".`
      );
    }
    return parsed;
  }

  const parsed = marketplaceRenewalRecordReferenceSchema.safeParse(referenceOrUri);
  if (!parsed.success) {
    throw new MarketplaceRenewalWindowError(
      'invalid_record_reference',
      `Invalid marketplace subscription record reference: ${parsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`
    );
  }

  const ref = parsed.data;
  const uriParts = parseMarketplaceRenewalRecordUri(ref.recordUri);
  if (
    uriParts.tenantId !== ref.tenantId.toLowerCase() ||
    uriParts.externalIdentityId !== ref.externalIdentityId.toLowerCase()
  ) {
    throw new MarketplaceRenewalWindowError(
      'invalid_record_reference',
      'Marketplace subscription record reference URI does not match its tenantId/externalIdentityId.'
    );
  }
  if (ref.appPath !== buildMarketplaceRenewalAppPath(ref.externalIdentityId)) {
    throw new MarketplaceRenewalWindowError(
      'invalid_record_reference',
      'Marketplace subscription record reference appPath does not match its externalIdentityId.'
    );
  }
  if (ref.tenantId.toLowerCase() !== normalizedCallerTenant) {
    throw new MarketplaceRenewalWindowError(
      'cross_tenant_forbidden',
      `Marketplace subscription record reference belongs to tenant "${ref.tenantId}", not authorized tenant "${normalizedCallerTenant}".`
    );
  }

  return {
    tenantId: normalizedCallerTenant,
    externalIdentityId: ref.externalIdentityId.toLowerCase(),
  };
}

// ── Typed Workflow Event Payload Builder ─────────────────────────────────────

export interface BuildMarketplaceRenewalWindowDuePayloadInput {
  readonly tenantId: string;
  readonly occurredAt: Date | string;
  readonly occurrenceId: string;
  readonly ruleId: string;
  readonly leadWindowDays: number;
  readonly businessTimezone: string;
  readonly scheduledFor: Date | string;
  readonly windowDate: string;
  readonly isCatchUp: boolean;
  readonly externalIdentityId: string;
  readonly externalSubscriptionId: string;
  readonly subscriptionDisplayName?: string | null;
  readonly accountScope: string;
  readonly providerNamespace: string;
  readonly providerKey: string;
  readonly connectionId: string;
  readonly sourceId?: string | null;
  readonly termFingerprint: string;
  readonly billingTerm?: string | null;
  readonly commitmentTerm?: string | null;
  readonly observationId: string;
  readonly sourceEvidenceRef: string;
  readonly clientId?: string | null;
  readonly subjectMappingId?: string | null;
  readonly supplierOfferId?: string | null;
  readonly serviceId?: string | null;
  readonly bindingId?: string | null;
  readonly clientContractId?: string | null;
  readonly contractLineId?: string | null;
  readonly attributionScope: MarketplaceRenewalAttributionScope;
  readonly deadlineBasis: MarketplaceRenewalDeadlineBasis;
  readonly effectiveDeadlineAt: Date | string;
  readonly effectiveDeadlineLocalDate: string;
  readonly cancellationDeadlineAt?: Date | string | null;
  readonly renewalAt?: Date | string | null;
  readonly summary: string;
  readonly reason: string;
  readonly actorType?: 'USER' | 'CONTACT' | 'SYSTEM' | 'COLLABORATOR';
  readonly actorUserId?: string;
}

/**
 * Registered typed payload builder for `MARKETPLACE_RENEWAL_WINDOW_DUE`
 * (`payload.MarketplaceRenewalWindowDue.v1`).
 */
export function buildMarketplaceRenewalWindowDuePayload(
  input: BuildMarketplaceRenewalWindowDuePayloadInput
): MarketplaceRenewalWindowDueEventPayload &
  BuiltWorkflowPayload<'MARKETPLACE_RENEWAL_WINDOW_DUE'> {
  const tenantId = assertOccurrenceUuid(input.tenantId, 'tenantId');
  const occurredAt = parseRenewalTimestamp(input.occurredAt, 'occurredAt').iso;
  const occurrenceId = assertOccurrenceUuid(input.occurrenceId, 'occurrenceId');
  const ruleId = assertOccurrenceUuid(input.ruleId, 'ruleId');
  const leadWindowDays = assertRenewalLeadDays(
    input.leadWindowDays,
    'leadWindowDays'
  );
  const businessTimezone = assertValidIanaTimeZone(
    input.businessTimezone,
    'businessTimezone'
  );
  const scheduledFor = parseRenewalTimestamp(
    input.scheduledFor,
    'scheduledFor'
  ).iso;
  if (!ISO_LOCAL_DATE_PATTERN.test(input.windowDate)) {
    throw new MarketplaceRenewalWindowError(
      'invalid_input',
      `windowDate must be YYYY-MM-DD (got "${input.windowDate}").`
    );
  }
  const externalIdentityId = assertOccurrenceUuid(
    input.externalIdentityId,
    'externalIdentityId'
  );
  const externalSubscriptionId = assertOccurrenceNonEmptyString(
    input.externalSubscriptionId,
    'externalSubscriptionId'
  );
  const subscriptionDisplayName =
    typeof input.subscriptionDisplayName === 'string' &&
    input.subscriptionDisplayName.trim().length > 0
      ? input.subscriptionDisplayName.trim()
      : null;
  const accountScope = assertOccurrenceNonEmptyString(
    input.accountScope,
    'accountScope'
  );
  const providerNamespace = assertOccurrenceNonEmptyString(
    input.providerNamespace,
    'providerNamespace'
  );
  const providerKey = assertOccurrenceNonEmptyString(
    input.providerKey,
    'providerKey'
  );
  const connectionId = assertOccurrenceUuid(input.connectionId, 'connectionId');
  const sourceId = assertOptionalOccurrenceUuid(input.sourceId, 'sourceId');
  const termFingerprint = assertOccurrenceNonEmptyString(
    input.termFingerprint,
    'termFingerprint'
  );
  const billingTerm =
    typeof input.billingTerm === 'string' && input.billingTerm.trim().length > 0
      ? input.billingTerm.trim()
      : null;
  const commitmentTerm =
    typeof input.commitmentTerm === 'string' &&
    input.commitmentTerm.trim().length > 0
      ? input.commitmentTerm.trim()
      : null;
  const observationId = assertOccurrenceUuid(
    input.observationId,
    'observationId'
  );
  const sourceEvidenceRef = assertOccurrenceNonEmptyString(
    input.sourceEvidenceRef,
    'sourceEvidenceRef'
  );
  const clientId = assertOptionalOccurrenceUuid(input.clientId, 'clientId');
  const subjectMappingId = assertOptionalOccurrenceUuid(
    input.subjectMappingId,
    'subjectMappingId'
  );
  const supplierOfferId = assertOptionalOccurrenceUuid(
    input.supplierOfferId,
    'supplierOfferId'
  );
  const serviceId = assertOptionalOccurrenceUuid(input.serviceId, 'serviceId');
  const bindingId = assertOptionalOccurrenceUuid(input.bindingId, 'bindingId');
  const clientContractId = assertOptionalOccurrenceUuid(
    input.clientContractId,
    'clientContractId'
  );
  const contractLineId = assertOptionalOccurrenceUuid(
    input.contractLineId,
    'contractLineId'
  );

  const effectiveDeadlineAt = parseRenewalTimestamp(
    input.effectiveDeadlineAt,
    'effectiveDeadlineAt'
  ).iso;
  if (!ISO_LOCAL_DATE_PATTERN.test(input.effectiveDeadlineLocalDate)) {
    throw new MarketplaceRenewalWindowError(
      'invalid_input',
      `effectiveDeadlineLocalDate must be YYYY-MM-DD (got "${input.effectiveDeadlineLocalDate}").`
    );
  }
  const cancellationDeadlineAt =
    parseOptionalRenewalTimestamp(
      input.cancellationDeadlineAt,
      'cancellationDeadlineAt'
    )?.iso ?? null;
  const renewalAt =
    parseOptionalRenewalTimestamp(input.renewalAt, 'renewalAt')?.iso ?? null;
  const summary = assertOccurrenceNonEmptyString(input.summary, 'summary');
  const reason = assertOccurrenceNonEmptyString(input.reason, 'reason');

  const recordReference = buildMarketplaceRenewalRecordReference({
    tenantId,
    connectionId,
    sourceId,
    externalIdentityId,
    externalSubscriptionId,
    subjectMappingId,
    supplierOfferId,
    serviceId,
    clientId,
    clientContractId,
    contractLineId,
    bindingId,
  });

  const payload = marketplaceRenewalWindowDueEventPayloadSchema.parse({
    tenantId,
    occurredAt,
    actorType: input.actorType ?? 'SYSTEM',
    ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
    occurrenceId,
    ruleId,
    leadWindowDays,
    businessTimezone,
    scheduledFor,
    windowDate: input.windowDate,
    isCatchUp: Boolean(input.isCatchUp),
    externalIdentityId,
    externalSubscriptionId,
    subscriptionDisplayName,
    accountScope,
    providerNamespace,
    providerKey,
    connectionId,
    sourceId,
    termFingerprint,
    billingTerm,
    commitmentTerm,
    observationId,
    sourceEvidenceRef,
    clientId,
    subjectMappingId,
    supplierOfferId,
    serviceId,
    bindingId,
    clientContractId,
    contractLineId,
    attributionScope: input.attributionScope,
    deadlineBasis: input.deadlineBasis,
    effectiveDeadlineAt,
    effectiveDeadlineLocalDate: input.effectiveDeadlineLocalDate,
    cancellationDeadlineAt,
    renewalAt,
    summary,
    reason,
    recordReference,
  });

  return builtWorkflowPayload(
    MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
    payload
  );
}

/**
 * Re-validate and rebuild a branded `MARKETPLACE_RENEWAL_WINDOW_DUE` payload
 * from a stored JSONB snapshot on `marketplace_workflow_occurrences`.
 */
export function buildMarketplaceRenewalWindowDuePayloadFromSnapshot(
  snapshot: unknown
): MarketplaceRenewalWindowDueEventPayload &
  BuiltWorkflowPayload<'MARKETPLACE_RENEWAL_WINDOW_DUE'> {
  const parsed =
    marketplaceRenewalWindowDueEventPayloadSchema.safeParse(snapshot);
  if (!parsed.success) {
    throw new MarketplaceRenewalWindowError(
      'invalid_input',
      `Stored marketplace renewal window payload snapshot failed validation: ${parsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`
    );
  }
  const data = parsed.data;
  return buildMarketplaceRenewalWindowDuePayload({
    tenantId: data.tenantId,
    occurredAt: data.occurredAt,
    occurrenceId: data.occurrenceId,
    ruleId: data.ruleId,
    leadWindowDays: data.leadWindowDays,
    businessTimezone: data.businessTimezone,
    scheduledFor: data.scheduledFor,
    windowDate: data.windowDate,
    isCatchUp: data.isCatchUp,
    externalIdentityId: data.externalIdentityId,
    externalSubscriptionId: data.externalSubscriptionId,
    subscriptionDisplayName: data.subscriptionDisplayName ?? null,
    accountScope: data.accountScope,
    providerNamespace: data.providerNamespace,
    providerKey: data.providerKey,
    connectionId: data.connectionId,
    sourceId: data.sourceId ?? null,
    termFingerprint: data.termFingerprint,
    billingTerm: data.billingTerm ?? null,
    commitmentTerm: data.commitmentTerm ?? null,
    observationId: data.observationId,
    sourceEvidenceRef: data.sourceEvidenceRef,
    clientId: data.clientId ?? null,
    subjectMappingId: data.subjectMappingId ?? null,
    supplierOfferId: data.supplierOfferId ?? null,
    serviceId: data.serviceId ?? null,
    bindingId: data.bindingId ?? null,
    clientContractId: data.clientContractId ?? null,
    contractLineId: data.contractLineId ?? null,
    attributionScope: data.attributionScope,
    deadlineBasis: data.deadlineBasis,
    effectiveDeadlineAt: data.effectiveDeadlineAt,
    effectiveDeadlineLocalDate: data.effectiveDeadlineLocalDate,
    cancellationDeadlineAt: data.cancellationDeadlineAt,
    renewalAt: data.renewalAt,
    summary: data.summary,
    reason: data.reason,
    actorType: data.actorType,
    actorUserId: data.actorUserId,
  });
}
