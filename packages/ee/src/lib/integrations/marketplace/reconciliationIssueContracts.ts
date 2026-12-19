/**
 * Community Edition inert stub for marketplace reconciliation issue contracts,
 * fingerprinting, and lifecycle state machine.
 *
 * Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import type {
  MarketplaceContractItemReconciliationResult,
  MarketplaceLastGoodEvidence,
  MarketplaceReconciliationProvenance,
  MarketplaceReconciliationVariance,
} from './contractBindingContracts';

export const MARKETPLACE_RECONCILIATION_ISSUE_CODES = [
  'over_allocated',
  'billed_quantity_variance',
  'conflicting_identity_claim',
  'unallocated_pool_assignment',
  'missing_evidence',
  'stale_evidence',
  'incomplete_coverage',
  'missing_price_evidence',
  'stale_price_evidence',
  'currency_mismatch',
  'ambiguous_cost_basis',
  'unit_mismatch',
  'overlapping_authority',
] as const;
export type MarketplaceReconciliationIssueCode =
  (typeof MARKETPLACE_RECONCILIATION_ISSUE_CODES)[number];

export const MARKETPLACE_RECONCILIATION_ISSUE_SEVERITIES = [
  'warning',
  'blocking',
] as const;
export type MarketplaceReconciliationIssueSeverity =
  (typeof MARKETPLACE_RECONCILIATION_ISSUE_SEVERITIES)[number];

export const MARKETPLACE_RECONCILIATION_ISSUE_SCOPES = [
  'contract_item',
  'pool',
  'pricing',
] as const;
export type MarketplaceReconciliationIssueScope =
  (typeof MARKETPLACE_RECONCILIATION_ISSUE_SCOPES)[number];

export const MARKETPLACE_RECONCILIATION_ISSUE_STATUSES = [
  'open',
  'acknowledged',
  'resolved',
] as const;
export type MarketplaceReconciliationIssueStatus =
  (typeof MARKETPLACE_RECONCILIATION_ISSUE_STATUSES)[number];

export const MARKETPLACE_RECONCILIATION_ISSUE_EVENT_TYPES = [
  'opened',
  'acknowledged',
  'resolved',
  'reopened',
] as const;
export type MarketplaceReconciliationIssueEventType =
  (typeof MARKETPLACE_RECONCILIATION_ISSUE_EVENT_TYPES)[number];

export const MARKETPLACE_RECONCILIATION_RESOLUTION_KINDS = [
  'reconciliation_cleared',
  'mapping_repaired',
  'operator_resolved',
] as const;
export type MarketplaceReconciliationResolutionKind =
  (typeof MARKETPLACE_RECONCILIATION_RESOLUTION_KINDS)[number];

export type MarketplaceReconciliationAutoResolutionKind =
  | 'reconciliation_cleared'
  | 'mapping_repaired';

export type MarketplaceReconciliationIssueErrorCode =
  | 'edition_unavailable'
  | 'invalid_input'
  | 'invalid_status'
  | 'invalid_transition'
  | 'invalid_reason'
  | 'invalid_actor'
  | 'issue_not_found'
  | 'binding_not_found'
  | 'invalid_repair_target'
  | 'duplicate_conflict';

export class MarketplaceReconciliationIssueError extends Error {
  public readonly code: MarketplaceReconciliationIssueErrorCode;

  constructor(code: MarketplaceReconciliationIssueErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceReconciliationIssueError';
    this.code = code;
  }
}

const EDITION_ERROR_MESSAGE =
  'Marketplace reconciliation issues are only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceReconciliationIssueError(
    'edition_unavailable',
    EDITION_ERROR_MESSAGE
  );
}

export interface ValidatedIssueStatusTransition {
  readonly fromStatus: MarketplaceReconciliationIssueStatus | null;
  readonly toStatus: MarketplaceReconciliationIssueStatus;
  readonly eventType: MarketplaceReconciliationIssueEventType;
  readonly transitionedIntoOpen: boolean;
}

export interface ReconciliationIssueFingerprintInput {
  readonly tenant: string;
  readonly bindingId: string;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly issueCode: MarketplaceReconciliationIssueCode;
  readonly dimension?: string | null;
}

export interface ReconciliationIssueDraft {
  readonly issueFingerprint: string;
  readonly issueCode: MarketplaceReconciliationIssueCode;
  readonly dimension: string;
  readonly severity: MarketplaceReconciliationIssueSeverity;
  readonly scope: MarketplaceReconciliationIssueScope;
  readonly summary: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly evidenceRefs: readonly string[];
  readonly provenance: MarketplaceReconciliationProvenance;
  readonly lastGoodEvidence: MarketplaceLastGoodEvidence;
  readonly affectsQuantityMutation: boolean;
  readonly affectsDerivedCharge: boolean;
  readonly blocksBilling: boolean;
}

export interface ExistingReconciliationIssueSnapshot {
  readonly issueId: string;
  readonly issueFingerprint: string;
  readonly issueCode: MarketplaceReconciliationIssueCode;
  readonly status: MarketplaceReconciliationIssueStatus;
  readonly firstOccurredAt: string;
  readonly openedAt: string;
  readonly lastOccurredAt: string;
  readonly occurrenceCount: number;
  readonly reopenCount: number;
  readonly isProtectedPeriodCorrection?: boolean;
}

export interface PlannedIssueOpen {
  readonly draft: ReconciliationIssueDraft;
  readonly transition: ValidatedIssueStatusTransition;
  readonly occurredAt: string;
  readonly reason: string;
}

export interface PlannedIssueReopen {
  readonly existingIssueId: string;
  readonly firstOccurredAt: string;
  readonly nextOccurrenceCount: number;
  readonly nextReopenCount: number;
  readonly draft: ReconciliationIssueDraft;
  readonly transition: ValidatedIssueStatusTransition;
  readonly occurredAt: string;
  readonly reason: string;
}

export interface PlannedIssueRefresh {
  readonly existingIssueId: string;
  readonly preservedStatus: 'open' | 'acknowledged';
  readonly nextOccurrenceCount: number;
  readonly draft: ReconciliationIssueDraft;
  readonly occurredAt: string;
}

export interface PlannedIssueAutoResolve {
  readonly existingIssueId: string;
  readonly issueFingerprint: string;
  readonly issueCode: MarketplaceReconciliationIssueCode;
  readonly transition: ValidatedIssueStatusTransition;
  readonly resolutionKind: MarketplaceReconciliationAutoResolutionKind;
  readonly actor: string | null;
  readonly reason: string;
  readonly occurredAt: string;
}

export interface ReconciliationIssueSyncPlan {
  readonly tenant: string;
  readonly bindingId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly occurredAt: string;
  readonly toOpen: readonly PlannedIssueOpen[];
  readonly toReopen: readonly PlannedIssueReopen[];
  readonly toRefresh: readonly PlannedIssueRefresh[];
  readonly toResolve: readonly PlannedIssueAutoResolve[];
  readonly unchangedResolvedIds: readonly string[];
}

export interface EvaluateReconciliationIssueSyncInput {
  readonly result: MarketplaceContractItemReconciliationResult;
  readonly existingIssues: readonly ExistingReconciliationIssueSnapshot[];
  readonly occurredAt: Date | string;
  readonly resolutionKind?: MarketplaceReconciliationAutoResolutionKind;
  readonly resolutionReason?: string | null;
  readonly actor?: string | null;
}

export interface MarketplaceIssueRecordReferences {
  readonly issueId: string;
  readonly bindingId: string;
  readonly clientId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly subjectMappingId: string | null;
  readonly supplierOfferId: string | null;
  readonly connectionId: string | null;
  readonly sourceId: string | null;
  readonly observationIds: readonly string[];
  readonly shareIds: readonly string[];
  readonly invoiceIds: readonly string[];
  readonly pricingAssignmentId: string | null;
  readonly pricingPolicyId: string | null;
  readonly pricingPolicyVersionId: string | null;
  readonly pricingDecisionId: string | null;
}

export interface MarketplaceIssueOpenedTransition {
  readonly tenant: string;
  readonly issueId: string;
  readonly historyId: string;
  readonly sequenceNumber: number;
  readonly transitionKind: 'opened' | 'reopened';
  readonly issueCode: MarketplaceReconciliationIssueCode;
  readonly severity: MarketplaceReconciliationIssueSeverity;
  readonly scope: MarketplaceReconciliationIssueScope;
  readonly issueFingerprint: string;
  readonly bindingId: string;
  readonly clientId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly subjectMappingId: string | null;
  readonly supplierOfferId: string | null;
  readonly providerKey: string | null;
  readonly connectionId: string | null;
  readonly sourceId: string | null;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly firstOccurredAt: string;
  readonly occurredAt: string;
  readonly summary: string;
  readonly reason: string;
  readonly blocksBilling: boolean;
  readonly affectsQuantityMutation: boolean;
  readonly affectsDerivedCharge: boolean;
  readonly evidenceRefs: readonly string[];
  readonly recordReferences: MarketplaceIssueRecordReferences;
}

export type MarketplaceIssueOpenedTransitionHook = (
  trx: Knex.Transaction,
  transition: MarketplaceIssueOpenedTransition
) => Promise<void>;

export type MappingRepairTarget =
  | { readonly kind: 'subject_mapping'; readonly subjectMappingId: string }
  | {
      readonly kind: 'pool_allocation';
      readonly poolSubjectMappingId: string;
      readonly affectedClientIds?: readonly string[];
    }
  | { readonly kind: 'supplier_offer'; readonly supplierOfferId: string }
  | { readonly kind: 'mapping_review'; readonly reviewId: string }
  | { readonly kind: 'bindings'; readonly bindingIds: readonly string[] };

export function assertIssueNonEmptyString(
  _value: unknown,
  _fieldName: string,
  _errorCode?: MarketplaceReconciliationIssueErrorCode
): string {
  editionUnavailable();
}

export function assertIssueActor(_value: unknown, _fieldName?: string): string {
  editionUnavailable();
}

export function assertIssueReason(_value: unknown, _fieldName?: string): string {
  editionUnavailable();
}

export function isActionableReconciliationIssueCode(
  _value: unknown
): _value is MarketplaceReconciliationIssueCode {
  return false;
}

export function assertReconciliationIssueCode(
  _value: unknown
): MarketplaceReconciliationIssueCode {
  editionUnavailable();
}

export function assertReconciliationIssueSeverity(
  _value: unknown
): MarketplaceReconciliationIssueSeverity {
  editionUnavailable();
}

export function assertReconciliationIssueScope(
  _value: unknown
): MarketplaceReconciliationIssueScope {
  editionUnavailable();
}

export function assertReconciliationIssueStatus(
  _value: unknown
): MarketplaceReconciliationIssueStatus {
  editionUnavailable();
}

export function assertReconciliationIssueEventType(
  _value: unknown
): MarketplaceReconciliationIssueEventType {
  editionUnavailable();
}

export function assertReconciliationResolutionKind(
  _value: unknown
): MarketplaceReconciliationResolutionKind {
  editionUnavailable();
}

export function assertReconciliationAutoResolutionKind(
  _value: unknown
): MarketplaceReconciliationAutoResolutionKind {
  editionUnavailable();
}

export function parseIssueTimestampMs(
  _value: Date | string,
  _fieldName: string
): { iso: string; ms: number } {
  editionUnavailable();
}

export function assertReconciliationIssuePeriod(
  _periodStart: Date | string,
  _periodEnd: Date | string
): { startIso: string; endIso: string; startMs: number; endMs: number } {
  editionUnavailable();
}

export function validateIssueStatusTransitionPure(
  _fromStatus: MarketplaceReconciliationIssueStatus | null,
  _eventType: MarketplaceReconciliationIssueEventType
): ValidatedIssueStatusTransition {
  editionUnavailable();
}

export function deriveReconciliationIssueDimension(
  _variance: Pick<MarketplaceReconciliationVariance, 'code' | 'scope' | 'details'>
): string {
  editionUnavailable();
}

export function computeReconciliationIssueFingerprint(
  _input: ReconciliationIssueFingerprintInput
): string {
  editionUnavailable();
}

export function extractActionableIssueDraftsPure(
  _result: MarketplaceContractItemReconciliationResult
): readonly ReconciliationIssueDraft[] {
  return [];
}

export function evaluateReconciliationIssueSyncPure(
  _input: EvaluateReconciliationIssueSyncInput
): ReconciliationIssueSyncPlan {
  editionUnavailable();
}

export function validateMappingRepairTarget(
  _target: MappingRepairTarget
): MappingRepairTarget {
  editionUnavailable();
}
