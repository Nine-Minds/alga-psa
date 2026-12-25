/**
 * Community Edition inert stub for durable marketplace workflow occurrence
 * persistence, delivery, and authorized record reference resolution.
 *
 * Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import type {
  MarketplaceIssueOpenedEventPayload,
  MarketplaceIssueRecordReference,
  MarketplaceRenewalRecordReference,
  MarketplaceRenewalWindowDueEventPayload,
} from '@alga-psa/event-schemas';
import type { MarketplaceIssueOpenedTransition } from './reconciliationIssueContracts';
import {
  MarketplaceWorkflowOccurrenceError,
  type MarketplaceWorkflowDeliveryStatus,
  type MarketplaceWorkflowOccurrenceKind,
} from './workflowOccurrenceContracts';

const EDITION_ERROR_MESSAGE =
  'Marketplace workflow occurrences are only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceWorkflowOccurrenceError(
    'edition_unavailable',
    EDITION_ERROR_MESSAGE
  );
}

export const MARKETPLACE_WORKFLOW_OCCURRENCE_TABLES = {
  occurrences: 'marketplace_workflow_occurrences',
} as const;

export interface MarketplaceWorkflowOccurrenceRow {
  tenant: string;
  occurrence_id: string;
  occurrence_kind: MarketplaceWorkflowOccurrenceKind;
  event_type: string;
  occurrence_key: string;
  event_id: string;
  issue_id: string | null;
  history_id: string | null;
  issue_sequence_number: number | null;
  transition_kind: 'opened' | 'reopened' | null;
  provider_key: string | null;
  connection_id: string | null;
  source_id: string | null;
  client_id: string | null;
  binding_id: string | null;
  client_contract_id: string | null;
  contract_line_id: string | null;
  service_id: string | null;
  subject_mapping_id: string | null;
  supplier_offer_id: string | null;
  external_identity_id?: string | null;
  renewal_window_rule_id?: string | null;
  term_fingerprint?: string | null;
  scheduled_for: Date | string | null;
  invalidated_at: Date | string | null;
  invalidation_reason: string | null;
  occurred_at: Date | string;
  payload_schema_ref: string;
  payload_snapshot:
    | MarketplaceIssueOpenedEventPayload
    | MarketplaceRenewalWindowDueEventPayload
    | Record<string, unknown>;
  record_reference:
    | MarketplaceIssueRecordReference
    | MarketplaceRenewalRecordReference
    | Record<string, unknown>;
  delivery_status: MarketplaceWorkflowDeliveryStatus;
  delivery_attempts: number;
  last_attempt_at: Date | string | null;
  delivered_at: Date | string | null;
  last_error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceWorkflowOccurrenceTableAccessors {
  occurrences: () => Knex.QueryBuilder<
    MarketplaceWorkflowOccurrenceRow,
    MarketplaceWorkflowOccurrenceRow[]
  >;
}

export function marketplaceWorkflowOccurrenceTables(
  _conn: Knex | Knex.Transaction,
  _tenant: string
): MarketplaceWorkflowOccurrenceTableAccessors {
  editionUnavailable();
}

export interface RecordIssueOpenedOccurrenceResult {
  readonly occurrence: MarketplaceWorkflowOccurrenceRow;
  readonly created: boolean;
}

export async function recordIssueOpenedOccurrenceInTransaction(
  _trx: Knex.Transaction,
  _transition: MarketplaceIssueOpenedTransition
): Promise<RecordIssueOpenedOccurrenceResult> {
  editionUnavailable();
}

export interface DeliverMarketplaceWorkflowOccurrenceOptions {
  readonly forceRedeliver?: boolean;
  readonly now?: Date | string;
}

export interface DeliverMarketplaceWorkflowOccurrenceResult {
  readonly status: 'delivered' | 'already_delivered' | 'invalidated' | 'not_yet_due';
  readonly occurrence: MarketplaceWorkflowOccurrenceRow;
  readonly published: boolean;
}

export async function deliverMarketplaceWorkflowOccurrence(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _occurrenceId: string,
  _options?: DeliverMarketplaceWorkflowOccurrenceOptions
): Promise<DeliverMarketplaceWorkflowOccurrenceResult> {
  editionUnavailable();
}

export interface DeliverPendingMarketplaceWorkflowOccurrencesInput {
  readonly occurrenceIds?: readonly string[];
  readonly occurrenceKind?: MarketplaceWorkflowOccurrenceKind;
  readonly limit?: number;
  readonly forceRedeliver?: boolean;
  readonly now?: Date | string;
}

export interface DeliverPendingMarketplaceWorkflowOccurrencesResult {
  readonly delivered: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly alreadyDelivered: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly invalidated: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly notYetDue: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly failed: readonly {
    readonly occurrenceId: string;
    readonly error: string;
  }[];
}

export async function deliverPendingMarketplaceWorkflowOccurrences(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input?: DeliverPendingMarketplaceWorkflowOccurrencesInput
): Promise<DeliverPendingMarketplaceWorkflowOccurrencesResult> {
  editionUnavailable();
}

export async function getMarketplaceWorkflowOccurrence(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _occurrenceId: string
): Promise<MarketplaceWorkflowOccurrenceRow | null> {
  return null;
}

export interface ListMarketplaceWorkflowOccurrencesFilter {
  readonly occurrenceKind?: MarketplaceWorkflowOccurrenceKind;
  readonly deliveryStatus?: MarketplaceWorkflowDeliveryStatus;
  readonly issueId?: string;
  readonly bindingId?: string;
  readonly clientId?: string;
  readonly externalIdentityId?: string;
  readonly renewalWindowRuleId?: string;
  readonly limit?: number;
}

export async function listMarketplaceWorkflowOccurrences(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter?: ListMarketplaceWorkflowOccurrencesFilter
): Promise<MarketplaceWorkflowOccurrenceRow[]> {
  return [];
}

export interface ResolvedAuthorizedMarketplaceIssueReference {
  readonly issue: Record<string, unknown>;
  readonly history: readonly Record<string, unknown>[];
  readonly recordReference: MarketplaceIssueRecordReference;
}

export async function resolveAuthorizedMarketplaceIssueReference(
  _conn: Knex | Knex.Transaction,
  _authorizedTenantId: string,
  _referenceOrUri: MarketplaceIssueRecordReference | string
): Promise<ResolvedAuthorizedMarketplaceIssueReference> {
  editionUnavailable();
}
