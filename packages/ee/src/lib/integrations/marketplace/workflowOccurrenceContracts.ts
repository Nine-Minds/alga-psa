/**
 * Community Edition inert stub for marketplace workflow occurrence contracts.
 *
 * Imports nothing from `ee/`.
 */
import type {
  BuiltWorkflowPayload,
  MarketplaceIssueOpenedEventPayload,
  MarketplaceIssueRecordReference,
} from '@alga-psa/event-schemas';
import type {
  MarketplaceIssueOpenedTransition,
  MarketplaceReconciliationIssueCode,
  MarketplaceReconciliationIssueScope,
  MarketplaceReconciliationIssueSeverity,
} from './reconciliationIssueContracts';

export const MARKETPLACE_WORKFLOW_OCCURRENCE_KINDS = [
  'issue_opened',
  'renewal_window',
] as const;
export type MarketplaceWorkflowOccurrenceKind =
  (typeof MARKETPLACE_WORKFLOW_OCCURRENCE_KINDS)[number];

export const MARKETPLACE_WORKFLOW_DELIVERY_STATUSES = [
  'pending',
  'delivered',
  'failed',
  'invalidated',
] as const;
export type MarketplaceWorkflowDeliveryStatus =
  (typeof MARKETPLACE_WORKFLOW_DELIVERY_STATUSES)[number];

export const MARKETPLACE_ISSUE_OPENED_EVENT_TYPE = 'MARKETPLACE_ISSUE_OPENED' as const;
export const MARKETPLACE_ISSUE_OPENED_SCHEMA_REF =
  'payload.MarketplaceIssueOpened.v1' as const;

export type MarketplaceWorkflowOccurrenceErrorCode =
  | 'edition_unavailable'
  | 'invalid_input'
  | 'occurrence_not_found'
  | 'issue_not_found'
  | 'cross_tenant_forbidden'
  | 'invalid_record_reference'
  | 'delivery_failed'
  | 'duplicate_conflict';

export class MarketplaceWorkflowOccurrenceError extends Error {
  public readonly code: MarketplaceWorkflowOccurrenceErrorCode;

  constructor(code: MarketplaceWorkflowOccurrenceErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceWorkflowOccurrenceError';
    this.code = code;
  }
}

const EDITION_ERROR_MESSAGE =
  'Marketplace workflow occurrences are only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceWorkflowOccurrenceError(
    'edition_unavailable',
    EDITION_ERROR_MESSAGE
  );
}

export interface IssueOpenedOccurrenceKeyInput {
  readonly issueId: string;
  readonly historyId: string;
  readonly sequenceNumber: number;
}

export interface BuildMarketplaceIssueRecordReferenceInput {
  readonly tenantId: string;
  readonly issueId: string;
  readonly bindingId: string;
  readonly clientId?: string | null;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId?: string | null;
  readonly subjectMappingId?: string | null;
  readonly supplierOfferId?: string | null;
  readonly connectionId?: string | null;
  readonly sourceId?: string | null;
}

export interface BuildMarketplaceIssueOpenedPayloadInput {
  readonly tenantId: string;
  readonly occurrenceId: string;
  readonly issueId: string;
  readonly historyId: string;
  readonly sequenceNumber: number;
  readonly transitionKind: 'opened' | 'reopened';
  readonly issueCode: MarketplaceReconciliationIssueCode;
  readonly severity: MarketplaceReconciliationIssueSeverity;
  readonly scope: MarketplaceReconciliationIssueScope;
  readonly issueFingerprint: string;
  readonly providerKey?: string | null;
  readonly connectionId?: string | null;
  readonly sourceId?: string | null;
  readonly clientId?: string | null;
  readonly bindingId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId?: string | null;
  readonly subjectMappingId?: string | null;
  readonly supplierOfferId?: string | null;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly firstOccurredAt: Date | string;
  readonly occurredAt: Date | string;
  readonly summary: string;
  readonly reason: string;
  readonly blocksBilling: boolean;
  readonly affectsQuantityMutation: boolean;
  readonly affectsDerivedCharge: boolean;
  readonly evidenceRefs: readonly string[];
  readonly actorType?: 'USER' | 'CONTACT' | 'SYSTEM' | 'COLLABORATOR';
  readonly actorUserId?: string;
}

export function assertOccurrenceNonEmptyString(
  _value: unknown,
  _fieldName: string
): string {
  editionUnavailable();
}

export function assertOccurrenceUuid(_value: unknown, _fieldName: string): string {
  editionUnavailable();
}

export function assertOptionalOccurrenceUuid(
  _value: unknown,
  _fieldName: string
): string | null {
  editionUnavailable();
}

export function computeIssueOpenedOccurrenceKey(
  _input: IssueOpenedOccurrenceKeyInput
): string {
  editionUnavailable();
}

export function computeMarketplaceOccurrenceId(
  _tenant: string,
  _occurrenceKey: string
): string {
  editionUnavailable();
}

export function computeMarketplaceOccurrenceEventId(
  _tenant: string,
  _occurrenceKey: string
): string {
  editionUnavailable();
}

export function buildMarketplaceIssueRecordUri(
  _tenantId: string,
  _issueId: string
): string {
  editionUnavailable();
}

export function buildMarketplaceIssueAppPath(_issueId: string): string {
  editionUnavailable();
}

export function parseMarketplaceIssueRecordUri(
  _recordUri: string
): { readonly tenantId: string; readonly issueId: string } {
  editionUnavailable();
}

export function buildMarketplaceIssueRecordReference(
  _input: BuildMarketplaceIssueRecordReferenceInput
): MarketplaceIssueRecordReference {
  editionUnavailable();
}

export function assertAuthorizedMarketplaceIssueReference(
  _authorizedTenantId: string,
  _referenceOrUri: MarketplaceIssueRecordReference | string
): { readonly tenantId: string; readonly issueId: string } {
  editionUnavailable();
}

export function buildMarketplaceIssueOpenedPayload(
  _input: BuildMarketplaceIssueOpenedPayloadInput
): MarketplaceIssueOpenedEventPayload &
  BuiltWorkflowPayload<'MARKETPLACE_ISSUE_OPENED'> {
  editionUnavailable();
}

export function buildMarketplaceIssueOpenedPayloadFromTransition(_input: {
  readonly occurrenceId: string;
  readonly transition: MarketplaceIssueOpenedTransition;
  readonly actorType?: 'USER' | 'CONTACT' | 'SYSTEM' | 'COLLABORATOR';
  readonly actorUserId?: string;
}): MarketplaceIssueOpenedEventPayload &
  BuiltWorkflowPayload<'MARKETPLACE_ISSUE_OPENED'> {
  editionUnavailable();
}

export function buildMarketplaceIssueOpenedPayloadFromSnapshot(
  _snapshot: unknown
): MarketplaceIssueOpenedEventPayload &
  BuiltWorkflowPayload<'MARKETPLACE_ISSUE_OPENED'> {
  editionUnavailable();
}

export function scrubOccurrenceErrorMessage(_error: unknown): string {
  editionUnavailable();
}
