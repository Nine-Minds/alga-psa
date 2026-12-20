/**
 * Community Edition inert stub for marketplace subscription renewal-window
 * contracts.
 *
 * Imports nothing from `ee/`.
 */
import type {
  BuiltWorkflowPayload,
  MarketplaceRenewalRecordReference,
  MarketplaceRenewalWindowDueEventPayload,
} from '@alga-psa/event-schemas';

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

const EDITION_ERROR_MESSAGE =
  'Marketplace subscription renewal-window scheduling is only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceRenewalWindowError(
    'edition_unavailable',
    EDITION_ERROR_MESSAGE
  );
}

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

export interface ComputeSubscriptionTermFingerprintInput {
  readonly externalIdentityId: string;
  readonly deadlineBasis: MarketplaceRenewalDeadlineBasis;
  readonly effectiveDeadlineAt: Date | string;
  readonly cancellationDeadlineAt?: Date | string | null;
  readonly renewalAt?: Date | string | null;
  readonly billingTerm?: string | null;
  readonly commitmentTerm?: string | null;
}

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

export interface RenewalWindowOccurrenceKeyInput {
  readonly externalIdentityId: string;
  readonly ruleId: string;
  readonly termFingerprint: string;
  readonly leadDays: number;
  readonly deadlineBasis: MarketplaceRenewalDeadlineBasis;
  readonly effectiveDeadlineLocalDate: string;
}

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

export function assertRenewalNonEmptyString(
  _value: unknown,
  _fieldName: string
): string {
  editionUnavailable();
}

export function assertRenewalUuid(_value: unknown, _fieldName: string): string {
  editionUnavailable();
}

export function assertOptionalRenewalUuid(
  _value: unknown,
  _fieldName: string
): string | null {
  editionUnavailable();
}

export function assertRenewalLeadDays(
  _value: unknown,
  _fieldName?: string
): number {
  editionUnavailable();
}

export function assertRenewalLocalTriggerTime(
  _value: unknown,
  _fieldName?: string
): string {
  editionUnavailable();
}

export function assertRenewalRuleScopeKind(
  _value: unknown
): MarketplaceRenewalRuleScopeKind {
  editionUnavailable();
}

export function assertRenewalRuleStatus(
  _value: unknown
): MarketplaceRenewalRuleStatus {
  editionUnavailable();
}

export function parseRenewalTimestamp(
  _value: Date | string,
  _fieldName: string
): { readonly date: Date; readonly ms: number; readonly iso: string } {
  editionUnavailable();
}

export function parseOptionalRenewalTimestamp(
  _value: Date | string | null | undefined,
  _fieldName: string
): { readonly date: Date; readonly ms: number; readonly iso: string } | null {
  editionUnavailable();
}

export function assertValidIanaTimeZone(
  _value: unknown,
  _fieldName?: string
): string {
  editionUnavailable();
}

export function resolveBusinessTimeZone(
  _ruleTimeZone: string | null | undefined,
  _tenantTimeZone: string | null | undefined
): string {
  editionUnavailable();
}

export function hasExplicitCancellationFlag(
  _metadata: Record<string, unknown> | null | undefined
): boolean {
  editionUnavailable();
}

export function resolveSubscriptionTermDeadline(
  _input: ResolveSubscriptionTermDeadlineInput
): ResolvedSubscriptionTermDeadline {
  editionUnavailable();
}

export function computeSubscriptionTermFingerprint(
  _input: ComputeSubscriptionTermFingerprintInput
): string {
  editionUnavailable();
}

export function evaluateRenewalWindowSchedule(
  _input: EvaluateRenewalWindowScheduleInput
): EvaluatedRenewalWindowSchedule {
  editionUnavailable();
}

export function computeRenewalWindowOccurrenceKey(
  _input: RenewalWindowOccurrenceKeyInput
): string {
  editionUnavailable();
}

export function buildMarketplaceRenewalRecordUri(
  _tenantId: string,
  _externalIdentityId: string
): string {
  editionUnavailable();
}

export function buildMarketplaceRenewalAppPath(
  _externalIdentityId: string
): string {
  editionUnavailable();
}

export function parseMarketplaceRenewalRecordUri(
  _recordUri: string
): { readonly tenantId: string; readonly externalIdentityId: string } {
  editionUnavailable();
}

export function buildMarketplaceRenewalRecordReference(
  _input: BuildMarketplaceRenewalRecordReferenceInput
): MarketplaceRenewalRecordReference {
  editionUnavailable();
}

export function assertAuthorizedMarketplaceRenewalReference(
  _authorizedTenantId: string,
  _referenceOrUri: MarketplaceRenewalRecordReference | string
): { readonly tenantId: string; readonly externalIdentityId: string } {
  editionUnavailable();
}

export function buildMarketplaceRenewalWindowDuePayload(
  _input: BuildMarketplaceRenewalWindowDuePayloadInput
): MarketplaceRenewalWindowDueEventPayload &
  BuiltWorkflowPayload<'MARKETPLACE_RENEWAL_WINDOW_DUE'> {
  editionUnavailable();
}

export function buildMarketplaceRenewalWindowDuePayloadFromSnapshot(
  _snapshot: unknown
): MarketplaceRenewalWindowDueEventPayload &
  BuiltWorkflowPayload<'MARKETPLACE_RENEWAL_WINDOW_DUE'> {
  editionUnavailable();
}
