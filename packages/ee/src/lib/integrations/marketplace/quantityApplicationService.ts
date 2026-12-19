/**
 * Community Edition inert stub for marketplace contract-item quantity
 * application services and application ledger reads.
 *
 * Marketplace quantity application tables exist only in Enterprise Edition
 * migrations; mutating/preview/apply entry points fail fast with
 * `edition_unavailable`, while read entry points return inert empty/null values.
 * Imports nothing from `ee/` or `@alga-psa/billing`.
 */
import type { Knex } from 'knex';
import type {
  MarketplaceBillingHoldReason,
  MarketplaceContractItemBillingHold,
  MarketplaceContractItemReconciliationResult,
  MarketplaceQuantityAuthority,
} from './contractBindingContracts';
import {
  MarketplaceQuantityApplicationError,
  type MarketplaceDatedSegmentCalculation,
  type MarketplaceQuantityApplicationOutcome,
  type MarketplaceQuantityApplicationPlan,
  type MarketplaceQuantityProrationMode,
} from './quantityApplicationContracts';
import type {
  MarketplaceIssueOpenedTransition,
  MarketplaceIssueOpenedTransitionHook,
} from './reconciliationIssueContracts';
import type { MarketplaceReconciliationIssueRow } from './reconciliationIssueService';
import type { MarketplaceProtectedInvoiceSnapshot } from './invoiceProtectionContracts';

const EDITION_ERROR_MESSAGE =
  'Marketplace contract quantity application is only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceQuantityApplicationError('edition_unavailable', EDITION_ERROR_MESSAGE);
}

export const MARKETPLACE_QUANTITY_APPLICATION_TABLES = {
  applications: 'marketplace_quantity_applications',
} as const;

export interface MarketplaceQuantityApplicationRow {
  tenant: string;
  application_id: string;
  application_fingerprint: string;
  binding_id: string;
  client_contract_id: string;
  contract_line_id: string;
  service_id: string;
  config_id: string;
  quantity_authority: 'procured' | 'assigned';
  proration_mode: MarketplaceQuantityProrationMode;
  period_start: Date | string;
  period_end: Date | string;
  effective_period_start: Date | string;
  baseline_quantity: number;
  standing_quantity: number;
  preserved_price_policy: 'override' | 'catalog';
  preserved_unit_rate_cents: string | number | null;
  revision_id: string | null;
  revision_version: number | null;
  segment_count: number;
  adjustment_ids: string[];
  total_adjustment_cents: string | number;
  evidence_summary: Record<string, unknown>;
  status: 'applied' | 'noop';
  applied_by: string | null;
  applied_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceQuantityApplicationTableAccessors {
  applications: () => Knex.QueryBuilder<
    MarketplaceQuantityApplicationRow,
    MarketplaceQuantityApplicationRow[]
  >;
}

export function marketplaceQuantityApplicationTables(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
): MarketplaceQuantityApplicationTableAccessors {
  return editionUnavailable();
}

export interface PreviewMarketplaceContractItemQuantityInput {
  readonly bindingId: string;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly asOf?: Date | string;
  readonly asOfNow?: Date | string;
  readonly fundingMeasures?: readonly string[];
  readonly targetCurrencyCode?: string;
}

export interface ApplyMarketplaceContractItemQuantityInput
  extends PreviewMarketplaceContractItemQuantityInput {
  readonly actorUserId?: string | null;
  readonly expectedRevisionVersion?: number | null;
  readonly expectedApplicationFingerprint?: string | null;
  readonly maxRetries?: number;
  readonly recalculateSettledDrafts?: boolean;
  readonly occurredAt?: Date | string;
  readonly onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
  readonly metadata?: Record<string, unknown>;
}

export interface MarketplaceQuantityPreviewResult {
  readonly tenant: string;
  readonly bindingId: string;
  readonly clientId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly quantityAuthority: MarketplaceQuantityAuthority;
  readonly prorationMode: MarketplaceQuantityProrationMode;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly canonicalBoundary: string;
  readonly currentRevisionVersion: number | null;
  readonly plan: MarketplaceQuantityApplicationPlan;
  readonly reconciliation: MarketplaceContractItemReconciliationResult | null;
}

export interface MarketplaceQuantityApplicationResult {
  readonly status: MarketplaceQuantityApplicationOutcome;
  readonly mutated: boolean;
  readonly alreadyApplied: boolean;
  readonly reusedExisting: boolean;
  readonly retryable: boolean;
  readonly attempts: number;
  readonly tenant: string;
  readonly bindingId: string;
  readonly clientId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly quantityAuthority: MarketplaceQuantityAuthority;
  readonly prorationMode: MarketplaceQuantityProrationMode;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly canonicalBoundary: string;
  readonly baselineQuantity: number | null;
  readonly standingQuantity: number | null;
  readonly preservedPricePolicy: 'override' | 'catalog' | null;
  readonly preservedUnitRateCents: number | null;
  readonly segments: readonly MarketplaceDatedSegmentCalculation[];
  readonly nonZeroAdjustments: readonly MarketplaceDatedSegmentCalculation[];
  readonly adjustmentIds: readonly string[];
  readonly totalAdjustmentCents: number;
  readonly settledInvoiceIds: readonly string[];
  readonly currentRevisionVersion: number | null;
  readonly revision: unknown;
  readonly application: MarketplaceQuantityApplicationRow | null;
  readonly holdDecision: MarketplaceContractItemBillingHold | null;
  readonly holdReasons: readonly MarketplaceBillingHoldReason[];
  readonly reconciliation: MarketplaceContractItemReconciliationResult | null;
  readonly protectedInvoices?: readonly MarketplaceProtectedInvoiceSnapshot[];
  readonly correctionIssue?: MarketplaceReconciliationIssueRow | null;
  readonly correctionIssueTransitions?: readonly MarketplaceIssueOpenedTransition[];
  readonly reason: string;
}

export interface ApplyMarketplaceClientQuantitiesInput {
  readonly clientId: string;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly clientContractId?: string;
  readonly contractLineId?: string;
  readonly serviceId?: string;
  readonly asOf?: Date | string;
  readonly asOfNow?: Date | string;
  readonly fundingMeasures?: readonly string[];
  readonly targetCurrencyCode?: string;
  readonly actorUserId?: string | null;
  readonly maxRetries?: number;
  readonly recalculateSettledDrafts?: boolean;
  readonly occurredAt?: Date | string;
  readonly onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
  readonly metadata?: Record<string, unknown>;
}

export interface ApplyMarketplaceClientQuantitiesResult {
  readonly tenant: string;
  readonly clientId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly bindingCount: number;
  readonly appliedCount: number;
  readonly alreadyAppliedCount: number;
  readonly heldCount: number;
  readonly protectedCount: number;
  readonly noopCount: number;
  readonly results: readonly MarketplaceQuantityApplicationResult[];
}

export interface ListMarketplaceQuantityApplicationsFilter {
  readonly bindingId?: string;
  readonly clientContractId?: string;
  readonly contractLineId?: string;
  readonly serviceId?: string;
  readonly periodStart?: string;
  readonly status?: 'applied' | 'noop';
}

export async function getMarketplaceQuantityApplication(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _applicationId: string,
): Promise<MarketplaceQuantityApplicationRow | null> {
  return null;
}

export async function findMarketplaceQuantityApplicationByFingerprint(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _applicationFingerprint: string,
): Promise<MarketplaceQuantityApplicationRow | null> {
  return null;
}

export async function listMarketplaceQuantityApplications(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter?: ListMarketplaceQuantityApplicationsFilter,
): Promise<MarketplaceQuantityApplicationRow[]> {
  return [];
}

export async function previewMarketplaceContractItemQuantity(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: PreviewMarketplaceContractItemQuantityInput,
): Promise<MarketplaceQuantityPreviewResult> {
  return editionUnavailable();
}

export async function applyMarketplaceContractItemQuantity(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ApplyMarketplaceContractItemQuantityInput,
): Promise<MarketplaceQuantityApplicationResult> {
  return editionUnavailable();
}

export async function applyMarketplaceClientQuantitiesForPeriod(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ApplyMarketplaceClientQuantitiesInput,
): Promise<ApplyMarketplaceClientQuantitiesResult> {
  return editionUnavailable();
}
