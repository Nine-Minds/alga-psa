/**
 * Community Edition inert stub for marketplace reconciliation issue lifecycle
 * persistence, targeted mapping-repair re-evaluation, and inspection queries.
 *
 * Reconciliation issue tables exist only in Enterprise Edition migrations;
 * writes fail fast with `edition_unavailable`, while read helpers return inert
 * null/empty values. Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import type {
  MarketplaceContractItemReconciliationResult,
  MarketplaceLastGoodEvidence,
  MarketplaceReconciliationProvenance,
} from './contractBindingContracts';
import type { MarketplaceContractItemBindingWithClientRow } from './contractBindingRepository';
import {
  MarketplaceReconciliationIssueError,
  type MappingRepairTarget,
  type MarketplaceIssueOpenedTransition,
  type MarketplaceIssueOpenedTransitionHook,
  type MarketplaceReconciliationAutoResolutionKind,
  type MarketplaceReconciliationIssueCode,
  type MarketplaceReconciliationIssueEventType,
  type MarketplaceReconciliationIssueScope,
  type MarketplaceReconciliationIssueSeverity,
  type MarketplaceReconciliationIssueStatus,
  type MarketplaceReconciliationResolutionKind,
} from './reconciliationIssueContracts';
import type { MarketplaceWorkflowOccurrenceRow } from './workflowOccurrenceService';

const EDITION_ERROR_MESSAGE =
  'Marketplace reconciliation issues are only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceReconciliationIssueError(
    'edition_unavailable',
    EDITION_ERROR_MESSAGE
  );
}

export const MARKETPLACE_RECONCILIATION_ISSUE_TABLES = {
  issues: 'marketplace_reconciliation_issues',
  history: 'marketplace_reconciliation_issue_history',
} as const;

export interface MarketplaceReconciliationIssueRow {
  tenant: string;
  issue_id: string;
  issue_fingerprint: string;
  binding_id: string;
  client_id: string;
  client_contract_id: string;
  contract_line_id: string;
  service_id: string;
  config_id: string | null;
  subject_mapping_id: string | null;
  supplier_offer_id: string | null;
  provider_key: string | null;
  connection_id: string | null;
  source_id: string | null;
  period_start: Date | string;
  period_end: Date | string;
  measure: string;
  unit_of_measure: string;
  issue_code: MarketplaceReconciliationIssueCode;
  severity: MarketplaceReconciliationIssueSeverity;
  scope: MarketplaceReconciliationIssueScope;
  summary: string;
  details: Record<string, unknown>;
  evidence_refs: string[];
  provenance: MarketplaceReconciliationProvenance | Record<string, unknown>;
  last_good_evidence: MarketplaceLastGoodEvidence | Record<string, unknown>;
  affects_quantity_mutation: boolean;
  affects_derived_charge: boolean;
  blocks_billing: boolean;
  status: MarketplaceReconciliationIssueStatus;
  first_occurred_at: Date | string;
  opened_at: Date | string;
  last_occurred_at: Date | string;
  occurrence_count: number;
  reopen_count: number;
  acknowledged_at: Date | string | null;
  acknowledged_by: string | null;
  acknowledged_reason: string | null;
  resolved_at: Date | string | null;
  resolved_by: string | null;
  resolution_kind: MarketplaceReconciliationResolutionKind | null;
  resolution_reason: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceReconciliationIssueHistoryRow {
  tenant: string;
  history_id: string;
  issue_id: string;
  sequence_number: number;
  event_type: MarketplaceReconciliationIssueEventType;
  from_status: MarketplaceReconciliationIssueStatus | null;
  to_status: MarketplaceReconciliationIssueStatus;
  transitioned_into_open: boolean;
  actor: string | null;
  reason: string;
  resolution_kind: MarketplaceReconciliationResolutionKind | null;
  evidence_refs: string[];
  details: Record<string, unknown>;
  occurred_at: Date | string;
  created_at: Date | string;
}

export interface MarketplaceReconciliationIssueWithHistory {
  readonly issue: MarketplaceReconciliationIssueRow;
  readonly history: readonly MarketplaceReconciliationIssueHistoryRow[];
}

export interface MarketplaceReconciliationIssueTableAccessors {
  issues: () => Knex.QueryBuilder<
    MarketplaceReconciliationIssueRow,
    MarketplaceReconciliationIssueRow[]
  >;
  history: () => Knex.QueryBuilder<
    MarketplaceReconciliationIssueHistoryRow,
    MarketplaceReconciliationIssueHistoryRow[]
  >;
}

export function marketplaceReconciliationIssueTables(
  _conn: Knex | Knex.Transaction,
  _tenant: string
): MarketplaceReconciliationIssueTableAccessors {
  editionUnavailable();
}

export interface SyncReconciliationIssuesForResultInput {
  readonly result: MarketplaceContractItemReconciliationResult;
  readonly occurredAt?: Date | string;
  readonly resolutionKind?: MarketplaceReconciliationAutoResolutionKind;
  readonly resolutionReason?: string | null;
  readonly actor?: string | null;
  readonly onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
}

export interface SyncReconciliationIssuesResult {
  readonly tenant: string;
  readonly bindingId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly reconciliationResult: MarketplaceContractItemReconciliationResult;
  readonly openedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly reopenedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly refreshedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly resolvedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly activeIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly openedTransitions: readonly MarketplaceIssueOpenedTransition[];
  readonly committedOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
}

export async function syncReconciliationIssuesForResult(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: SyncReconciliationIssuesForResultInput
): Promise<SyncReconciliationIssuesResult> {
  editionUnavailable();
}

export interface SyncReconciliationIssuesForBindingInput {
  readonly bindingId: string;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly asOf?: Date | string;
  readonly asOfNow?: Date | string;
  readonly occurredAt?: Date | string;
  readonly fundingMeasures?: readonly string[];
  readonly targetCurrencyCode?: string;
  readonly resolutionKind?: MarketplaceReconciliationAutoResolutionKind;
  readonly resolutionReason?: string | null;
  readonly actor?: string | null;
  readonly onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
}

export async function syncReconciliationIssuesForBinding(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: SyncReconciliationIssuesForBindingInput
): Promise<SyncReconciliationIssuesResult> {
  editionUnavailable();
}

export interface SyncReconciliationIssuesForClientPeriodInput {
  readonly clientId: string;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly clientContractId?: string;
  readonly contractLineId?: string;
  readonly serviceId?: string;
  readonly asOf?: Date | string;
  readonly asOfNow?: Date | string;
  readonly occurredAt?: Date | string;
  readonly fundingMeasures?: readonly string[];
  readonly targetCurrencyCode?: string;
  readonly resolutionKind?: MarketplaceReconciliationAutoResolutionKind;
  readonly resolutionReason?: string | null;
  readonly actor?: string | null;
  readonly onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
}

export interface SyncClientReconciliationIssuesResult {
  readonly tenant: string;
  readonly clientId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly bindingCount: number;
  readonly bindingResults: readonly SyncReconciliationIssuesResult[];
  readonly openedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly reopenedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly refreshedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly resolvedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly openedTransitions: readonly MarketplaceIssueOpenedTransition[];
  readonly committedOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
}

export async function syncReconciliationIssuesForClientPeriod(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: SyncReconciliationIssuesForClientPeriodInput
): Promise<SyncClientReconciliationIssuesResult> {
  editionUnavailable();
}

export interface AcknowledgeReconciliationIssueInput {
  readonly issueId: string;
  readonly actor: string;
  readonly reason: string;
  readonly occurredAt?: Date | string;
}

export interface OperatorIssueTransitionResult {
  readonly issue: MarketplaceReconciliationIssueRow;
  readonly historyEntry: MarketplaceReconciliationIssueHistoryRow;
}

export async function acknowledgeReconciliationIssue(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: AcknowledgeReconciliationIssueInput
): Promise<OperatorIssueTransitionResult> {
  editionUnavailable();
}

export interface ResolveReconciliationIssueInput {
  readonly issueId: string;
  readonly actor: string;
  readonly reason: string;
  readonly occurredAt?: Date | string;
}

export async function resolveReconciliationIssue(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ResolveReconciliationIssueInput
): Promise<OperatorIssueTransitionResult> {
  editionUnavailable();
}

export interface ReopenReconciliationIssueInput {
  readonly issueId: string;
  readonly actor?: string | null;
  readonly reason: string;
  readonly occurredAt?: Date | string;
  readonly onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
}

export interface ReopenReconciliationIssueResult
  extends OperatorIssueTransitionResult {
  readonly openedTransition: MarketplaceIssueOpenedTransition;
  readonly committedOccurrence: MarketplaceWorkflowOccurrenceRow;
}

export async function reopenReconciliationIssue(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ReopenReconciliationIssueInput
): Promise<ReopenReconciliationIssueResult> {
  editionUnavailable();
}

export interface FindAffectedBindingsForMappingRepairInput {
  readonly target: MappingRepairTarget;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly asOf?: Date | string;
}

export async function findAffectedBindingsForMappingRepair(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: FindAffectedBindingsForMappingRepairInput
): Promise<MarketplaceContractItemBindingWithClientRow[]> {
  return [];
}

export interface ReEvaluateAffectedBindingsAfterMappingRepairInput {
  readonly target: MappingRepairTarget;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly asOf?: Date | string;
  readonly asOfNow?: Date | string;
  readonly occurredAt?: Date | string;
  readonly actor?: string | null;
  readonly reason?: string | null;
  readonly fundingMeasures?: readonly string[];
  readonly targetCurrencyCode?: string;
  readonly onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
}

export interface MappingRepairReEvaluationResult {
  readonly tenant: string;
  readonly target: MappingRepairTarget;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly evaluatedBindingIds: readonly string[];
  readonly bindingResults: readonly SyncReconciliationIssuesResult[];
  readonly openedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly reopenedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly refreshedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly resolvedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly openedTransitions: readonly MarketplaceIssueOpenedTransition[];
  readonly committedOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
}

export async function reEvaluateAffectedBindingsAfterMappingRepair(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ReEvaluateAffectedBindingsAfterMappingRepairInput
): Promise<MappingRepairReEvaluationResult> {
  editionUnavailable();
}

export async function getReconciliationIssue(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _issueId: string
): Promise<MarketplaceReconciliationIssueRow | null> {
  return null;
}

export async function listReconciliationIssueHistory(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _issueId: string
): Promise<MarketplaceReconciliationIssueHistoryRow[]> {
  return [];
}

export async function getReconciliationIssueWithHistory(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _issueId: string
): Promise<MarketplaceReconciliationIssueWithHistory | null> {
  return null;
}

export interface ListReconciliationIssuesFilter {
  readonly status?: MarketplaceReconciliationIssueStatus;
  readonly statuses?: readonly MarketplaceReconciliationIssueStatus[];
  readonly issueCode?: MarketplaceReconciliationIssueCode;
  readonly issueCodes?: readonly MarketplaceReconciliationIssueCode[];
  readonly severity?: MarketplaceReconciliationIssueSeverity;
  readonly scope?: MarketplaceReconciliationIssueScope;
  readonly bindingId?: string;
  readonly clientId?: string;
  readonly clientContractId?: string;
  readonly contractLineId?: string;
  readonly serviceId?: string;
  readonly subjectMappingId?: string;
  readonly supplierOfferId?: string;
  readonly periodStart?: Date | string;
  readonly periodEnd?: Date | string;
  readonly blocksBilling?: boolean;
}

export async function listReconciliationIssues(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter?: ListReconciliationIssuesFilter
): Promise<MarketplaceReconciliationIssueRow[]> {
  return [];
}
