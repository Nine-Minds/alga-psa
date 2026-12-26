/**
 * Community Edition inert stub for marketplace subscription renewal-window
 * scheduling, invalidation, delivery, and tenant discovery.
 *
 * Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import type { TenantDb } from '@alga-psa/db';
import type { MarketplaceRenewalRecordReference } from '@alga-psa/event-schemas';
import type { MarketplaceWorkflowOccurrenceRow } from './workflowOccurrenceService';
import {
  MarketplaceRenewalWindowError,
  type MarketplaceRenewalAttributionScope,
  type MarketplaceRenewalDeadlineBasis,
  type MarketplaceRenewalInvalidationReason,
  type MarketplaceRenewalRuleScopeKind,
  type MarketplaceRenewalRuleStatus,
} from './renewalWindowContracts';

const EDITION_ERROR_MESSAGE =
  'Marketplace subscription renewal-window scheduling is only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceRenewalWindowError(
    'edition_unavailable',
    EDITION_ERROR_MESSAGE
  );
}

export const MARKETPLACE_RENEWAL_WINDOW_TABLES = {
  rules: 'marketplace_renewal_window_rules',
} as const;

export interface MarketplaceRenewalWindowRuleRow {
  tenant: string;
  rule_id: string;
  scope_kind: MarketplaceRenewalRuleScopeKind;
  connection_id: string | null;
  supplier_offer_id: string | null;
  service_id: string | null;
  subject_mapping_id: string | null;
  external_identity_id: string | null;
  lead_days: number;
  business_timezone: string | null;
  local_trigger_time: string;
  status: MarketplaceRenewalRuleStatus;
  name: string | null;
  description: string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceRenewalWindowTableAccessors {
  rules: () => Knex.QueryBuilder<
    MarketplaceRenewalWindowRuleRow,
    MarketplaceRenewalWindowRuleRow[]
  >;
}

export function marketplaceRenewalWindowTables(
  _conn: Knex | Knex.Transaction,
  _tenant: string
): MarketplaceRenewalWindowTableAccessors {
  editionUnavailable();
}

export async function loadTenantBusinessTimeZone(
  _conn: Knex | Knex.Transaction,
  _tenant: string
): Promise<string> {
  return 'UTC';
}

export interface CreateMarketplaceRenewalWindowRuleInput {
  readonly scopeKind: MarketplaceRenewalRuleScopeKind;
  readonly connectionId?: string | null;
  readonly supplierOfferId?: string | null;
  readonly serviceId?: string | null;
  readonly subjectMappingId?: string | null;
  readonly externalIdentityId?: string | null;
  readonly leadDays: number;
  readonly businessTimezone?: string | null;
  readonly localTriggerTime?: string;
  readonly status?: MarketplaceRenewalRuleStatus;
  readonly name?: string | null;
  readonly description?: string | null;
  readonly metadata?: Record<string, unknown>;
}

export async function createMarketplaceRenewalWindowRule(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CreateMarketplaceRenewalWindowRuleInput
): Promise<MarketplaceRenewalWindowRuleRow> {
  editionUnavailable();
}

export async function updateMarketplaceRenewalWindowRuleStatus(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _ruleId: string,
  _status: MarketplaceRenewalRuleStatus
): Promise<MarketplaceRenewalWindowRuleRow> {
  editionUnavailable();
}

export async function getMarketplaceRenewalWindowRule(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _ruleId: string
): Promise<MarketplaceRenewalWindowRuleRow | null> {
  return null;
}

export interface ListMarketplaceRenewalWindowRulesFilter {
  readonly status?: MarketplaceRenewalRuleStatus;
  readonly scopeKind?: MarketplaceRenewalRuleScopeKind;
  readonly connectionId?: string;
  readonly externalIdentityId?: string;
}

export async function listMarketplaceRenewalWindowRules(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter?: ListMarketplaceRenewalWindowRulesFilter
): Promise<MarketplaceRenewalWindowRuleRow[]> {
  return [];
}

export interface InvalidatePendingRenewalWindowsResult {
  readonly invalidatedOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
}

export async function invalidatePendingRenewalWindowOccurrencesForSubscription(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: {
    readonly externalIdentityId: string;
    readonly reason: MarketplaceRenewalInvalidationReason;
    readonly now?: Date | string;
    readonly keepTermFingerprint?: string;
    readonly keepRuleIds?: readonly string[];
  }
): Promise<InvalidatePendingRenewalWindowsResult> {
  editionUnavailable();
}

export interface SyncSubscriptionRenewalWindowsInput {
  readonly now?: Date | string;
  readonly externalIdentityIds?: readonly string[];
  readonly stageUpcoming?: boolean;
  readonly catchUpGraceMs?: number;
}

export interface SyncSubscriptionRenewalWindowsResult {
  readonly evaluatedSubscriptions: number;
  readonly createdOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly stagedPending: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly dueOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly invalidatedOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly skippedExpired: number;
}

export async function syncSubscriptionRenewalWindowsForTenant(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input?: SyncSubscriptionRenewalWindowsInput
): Promise<SyncSubscriptionRenewalWindowsResult> {
  editionUnavailable();
}

export interface EvaluateAndDeliverRenewalWindowsInput
  extends SyncSubscriptionRenewalWindowsInput {
  readonly deliver?: boolean;
  readonly deliveryLimit?: number;
}

export interface EvaluateAndDeliverRenewalWindowsResult {
  readonly evaluatedSubscriptions: number;
  readonly createdOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly stagedPending: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly invalidatedOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly dueOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly deliveredOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly skippedExpired: number;
  readonly failedDeliveries: readonly {
    readonly occurrenceId: string;
    readonly error: string;
  }[];
}

export async function evaluateAndDeliverRenewalWindowsForTenant(
  _conn: Knex,
  _tenant: string,
  _input?: EvaluateAndDeliverRenewalWindowsInput
): Promise<EvaluateAndDeliverRenewalWindowsResult> {
  editionUnavailable();
}

export interface ResolvedAuthorizedMarketplaceRenewalReference {
  readonly externalIdentity: Record<string, unknown>;
  readonly latestObservation: Record<string, unknown> | null;
  readonly deadlineBasis: MarketplaceRenewalDeadlineBasis | null;
  readonly effectiveDeadlineAt: string | null;
  readonly attributionScope: MarketplaceRenewalAttributionScope;
  readonly recordReference: MarketplaceRenewalRecordReference;
}

export async function resolveAuthorizedMarketplaceRenewalReference(
  _conn: Knex | Knex.Transaction,
  _authorizedTenantId: string,
  _referenceOrUri: MarketplaceRenewalRecordReference | string
): Promise<ResolvedAuthorizedMarketplaceRenewalReference> {
  editionUnavailable();
}

export async function listMarketplaceRenewalScanTenants(
  _db: TenantDb
): Promise<Array<{ tenant: string }>> {
  return [];
}
