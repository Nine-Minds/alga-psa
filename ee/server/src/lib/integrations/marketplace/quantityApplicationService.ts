/**
 * Tenant-scoped, idempotent contract-item quantity application service for
 * marketplace-bound recurring-unit items (plan pl-1c2265e9, slice S10,
 * feature F023).
 *
 * Dark slice: invoked only explicitly for configured bindings; zero HTTP
 * routes, server actions, UI components, or recurring background schedules.
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 *
 * Key invariants:
 *   - Uses assignment-scoped (`client_contract_id`) revisions and adjustments so
 *     two client assignments sharing a contract template/line never mutate
 *     `contract_line_service_configuration` / `contract_line_services` or bleed
 *     revisions/true-ups into sibling clients.
 *   - Respects S8 `quantityMutationHeld` holds and never mutates `cost_only` or
 *     `contracted` bindings or silently lowers quantities on missing/stale/
 *     incomplete/conflicting evidence.
 *   - Keeps quantity writes strictly separate from repricing dates by preserving
 *     the effective boundary price policy and rate.
 *   - Serializes concurrent writes under `lockTenantBilling` and converges
 *     idempotently via `marketplace_quantity_applications.application_fingerprint`
 *     plus optional CAS `expectedRevisionVersion` conflict/retry handling.
 */
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { IContractLineUnitPricingRevision } from '@alga-psa/types';
import { lockTenantBilling } from '@alga-psa/billing/lib/billing/billingMutationLock';
import {
  resolveRecurringUnitDisplayPricing,
  scheduleRecurringUnitRevisionInTransaction,
} from '@alga-psa/billing/lib/billing/seatRevisions';
import { BillingEngine } from '@alga-psa/billing/services';
import {
  resolveRecurringUnitKind,
  type RecurringPricePolicy,
  type RecurringUnitKind,
} from '@alga-psa/shared/billingClients/recurringUnitPricing';
import type {
  RecurringUnitDatedSegmentCalculation,
  RecurringUnitMidPeriodSegmentSpec,
} from '@alga-psa/shared/billingClients/recurringUnitMidPeriodAdjustment';
import { stripCitusShardSuffix } from './catalogMappingContracts';
import {
  marketplaceCatalogTables,
  type MarketplaceSubjectMappingRow,
} from './catalogMappingRepository';
import {
  readAsOfMarketplaceEvidence,
  readMarketplaceObservationHistory,
} from './coverageTemporal';
import {
  readClientPoolAllocationsForPeriod,
  readPoolAllocationForPeriod,
} from './poolAllocationRepository';
import {
  getContractItemBinding,
  resolveEffectiveContractItemBindings,
  type MarketplaceContractItemBindingRow,
} from './contractBindingRepository';
import {
  reconcileContractItemBindingForPeriod,
} from './reconciliationEngine';
import type {
  MarketplaceBillingHoldReason,
  MarketplaceContractItemBillingHold,
  MarketplaceContractItemReconciliationResult,
  MarketplaceQuantityAuthority,
} from './contractBindingContracts';
import {
  MarketplaceQuantityApplicationError,
  assertQuantityAppNonEmptyString,
  normalizeQuantityPeriodBounds,
  planMarketplaceQuantityApplicationPure,
  projectTimestampSegmentsToCalendarDates,
  type MarketplaceQuantityApplicationOutcome,
  type MarketplaceQuantityApplicationPlan,
  type MarketplaceQuantityProrationMode,
  type NormalizedQuantityPeriodBounds,
  type TimestampedQuantitySegmentInput,
} from './quantityApplicationContracts';
import type {
  MarketplaceIssueOpenedTransition,
  MarketplaceIssueOpenedTransitionHook,
} from './reconciliationIssueContracts';
import type { MarketplaceReconciliationIssueRow } from './reconciliationIssueService';
import type { MarketplaceProtectedInvoiceSnapshot } from './invoiceProtectionContracts';
import {
  findProtectedInvoicesForBindingPeriod,
  recordProtectedPeriodCorrectionIssue,
} from './invoiceProtectionService';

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
  preserved_price_policy: RecurringPricePolicy;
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
  conn: Knex | Knex.Transaction,
  tenant: string,
): MarketplaceQuantityApplicationTableAccessors {
  const scoped = tenantDb(conn, tenant);
  return {
    applications: () =>
      scoped.table<MarketplaceQuantityApplicationRow>(
        MARKETPLACE_QUANTITY_APPLICATION_TABLES.applications,
      ),
  };
}

// ── Public Input & Result Types ──────────────────────────────────────────────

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
  /**
   * Optional optimistic-concurrency version expectation on the assignment-scoped
   * canonical boundary revision (`null` = expect creation, number = expect exact
   * version, `undefined` = converge against current version under billing lock).
   */
  readonly expectedRevisionVersion?: number | null;
  /**
   * Optional optimistic-concurrency application fingerprint captured from
   * `previewMarketplaceContractItemQuantity`. A mismatch rejects stale
   * previews cleanly without mutating billing state.
   */
  readonly expectedApplicationFingerprint?: string | null;
  /**
   * Optional number of automatic retries on transient DB race / CAS conflict
   * when running outside an already-open caller transaction. Defaults to `0`.
   */
  readonly maxRetries?: number;
  /**
   * When true (default), recalculates any editable draft invoice whose
   * materialized `contract_change` true-up rows were updated or cancelled,
   * inside the same transaction.
   */
  readonly recalculateSettledDrafts?: boolean;
  /** Optional timestamp recorded on durable protected-period correction issues. */
  readonly occurredAt?: Date | string;
  /** Optional S14 hook invoked inside the transaction if a correction issue opens/reopens. */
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
  readonly preservedPricePolicy: RecurringPricePolicy | null;
  readonly preservedUnitRateCents: number | null;
  readonly segments: readonly RecurringUnitDatedSegmentCalculation[];
  readonly nonZeroAdjustments: readonly RecurringUnitDatedSegmentCalculation[];
  readonly adjustmentIds: readonly string[];
  readonly totalAdjustmentCents: number;
  readonly settledInvoiceIds: readonly string[];
  readonly currentRevisionVersion: number | null;
  readonly revision: IContractLineUnitPricingRevision | null;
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

// ── Repository Reads ─────────────────────────────────────────────────────────

export async function getMarketplaceQuantityApplication(
  conn: Knex | Knex.Transaction,
  tenant: string,
  applicationId: string,
): Promise<MarketplaceQuantityApplicationRow | null> {
  const row = await marketplaceQuantityApplicationTables(conn, tenant)
    .applications()
    .where({ application_id: applicationId })
    .first();
  return row ?? null;
}

export async function findMarketplaceQuantityApplicationByFingerprint(
  conn: Knex | Knex.Transaction,
  tenant: string,
  applicationFingerprint: string,
): Promise<MarketplaceQuantityApplicationRow | null> {
  const row = await marketplaceQuantityApplicationTables(conn, tenant)
    .applications()
    .where({ application_fingerprint: applicationFingerprint })
    .first();
  return row ?? null;
}

export async function listMarketplaceQuantityApplications(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: ListMarketplaceQuantityApplicationsFilter = {},
): Promise<MarketplaceQuantityApplicationRow[]> {
  const query = marketplaceQuantityApplicationTables(conn, tenant).applications();
  if (filter.bindingId) query.andWhere({ binding_id: filter.bindingId });
  if (filter.clientContractId) {
    query.andWhere({ client_contract_id: filter.clientContractId });
  }
  if (filter.contractLineId) query.andWhere({ contract_line_id: filter.contractLineId });
  if (filter.serviceId) query.andWhere({ service_id: filter.serviceId });
  if (filter.periodStart) query.andWhere({ period_start: filter.periodStart });
  if (filter.status) query.andWhere({ status: filter.status });
  return query.orderBy('applied_at', 'desc').orderBy('application_id', 'asc');
}

// ── Internal Target, Evidence & Concurrency Helpers ──────────────────────────

async function runInTransaction<T>(
  conn: Knex | Knex.Transaction,
  work: (trx: Knex.Transaction) => Promise<T>,
): Promise<T> {
  if ((conn as { isTransaction?: boolean }).isTransaction) {
    return work(conn as Knex.Transaction);
  }
  return withTransaction(conn as Knex, work);
}

interface ResolvedBindingTarget {
  readonly binding: MarketplaceContractItemBindingRow;
  readonly clientId: string;
  readonly contractId: string;
  readonly enableProration: boolean;
  readonly configId: string;
  readonly recurringUnitKind: RecurringUnitKind;
}

async function resolveBindingTarget(
  conn: Knex | Knex.Transaction,
  tenant: string,
  binding: MarketplaceContractItemBindingRow,
): Promise<
  | { ok: true; target: ResolvedBindingTarget }
  | {
      ok: false;
      clientId: string;
      enableProration: boolean;
      configId: string | null;
      reason: string;
    }
> {
  const scoped = tenantDb(conn, tenant);
  const clientContract = await scoped
    .table('client_contracts')
    .where({ client_contract_id: binding.client_contract_id })
    .select('client_contract_id', 'client_id', 'contract_id')
    .first<{ client_contract_id: string; client_id: string; contract_id: string } | undefined>();

  if (!clientContract) {
    throw new MarketplaceQuantityApplicationError(
      'invalid_contract_item',
      `Client contract "${binding.client_contract_id}" for binding "${binding.binding_id}" was not found in tenant.`,
    );
  }

  const contractLine = await scoped
    .table('contract_lines')
    .where({ contract_line_id: binding.contract_line_id })
    .select('contract_line_id', 'contract_id', 'contract_line_type', 'enable_proration')
    .first<{
      contract_line_id: string;
      contract_id: string | null;
      contract_line_type: string | null;
      enable_proration: boolean | null;
    } | undefined>();

  if (!contractLine) {
    throw new MarketplaceQuantityApplicationError(
      'invalid_contract_item',
      `Contract line "${binding.contract_line_id}" for binding "${binding.binding_id}" was not found in tenant.`,
    );
  }

  const enableProration = contractLine.enable_proration === true;
  if (contractLine.contract_line_type !== 'Fixed') {
    return {
      ok: false,
      clientId: clientContract.client_id,
      enableProration,
      configId: binding.config_id,
      reason: `Contract line "${binding.contract_line_id}" has type "${contractLine.contract_line_type ?? 'unknown'}"; automated v1 quantity mutations target Fixed recurring-unit lines only.`,
    };
  }

  const configQuery = scoped
    .table('contract_line_service_configuration as clsc')
    .where({
      'clsc.contract_line_id': binding.contract_line_id,
      'clsc.service_id': binding.service_id,
    });
  scoped.tenantJoin(
    configQuery,
    'contract_line_service_fixed_config as fc',
    'fc.config_id',
    'clsc.config_id',
    { type: 'left' },
  );
  scoped.tenantJoin(
    configQuery,
    'service_catalog as sc',
    'sc.service_id',
    'clsc.service_id',
  );
  if (binding.config_id !== null) {
    configQuery.where('clsc.config_id', binding.config_id);
  }

  const configs = (await configQuery.select(
    'clsc.config_id',
    'clsc.configuration_type',
    'fc.pricing_basis',
    'sc.item_kind',
    'sc.is_license',
  )) as Array<{
    config_id: string;
    configuration_type: string | null;
    pricing_basis: string | null;
    item_kind: string | null;
    is_license: boolean | null;
  }>;

  if (configs.length === 0) {
    return {
      ok: false,
      clientId: clientContract.client_id,
      enableProration,
      configId: binding.config_id,
      reason: `No service configuration found for line "${binding.contract_line_id}" and service "${binding.service_id}".`,
    };
  }
  if (configs.length > 1) {
    return {
      ok: false,
      clientId: clientContract.client_id,
      enableProration,
      configId: binding.config_id,
      reason: `Multiple configurations exist for line "${binding.contract_line_id}" and service "${binding.service_id}"; specify an explicit configId on the binding.`,
    };
  }

  const cfg = configs[0];
  const recurringUnitKind = resolveRecurringUnitKind({
    configurationType: cfg.configuration_type,
    pricingBasis: cfg.pricing_basis,
    itemKind: cfg.item_kind,
    isLicense: cfg.is_license,
  });
  if (!recurringUnitKind) {
    return {
      ok: false,
      clientId: clientContract.client_id,
      enableProration,
      configId: cfg.config_id,
      reason: `Configuration "${cfg.config_id}" is not a recurring-unit product or explicitly unit-priced Fixed service.`,
    };
  }

  return {
    ok: true,
    target: {
      binding,
      clientId: clientContract.client_id,
      contractId: clientContract.contract_id,
      enableProration,
      configId: cfg.config_id,
      recurringUnitKind,
    },
  };
}

async function loadDatedSegmentsForBinding(
  conn: Knex | Knex.Transaction,
  tenant: string,
  target: ResolvedBindingTarget,
  bounds: NormalizedQuantityPeriodBounds,
  baselineQuantity: number,
  options: {
    asOfIso: string;
    asOfNowIso: string;
    fundingMeasures?: readonly string[];
  },
): Promise<{
  datedSegments: RecurringUnitMidPeriodSegmentSpec[];
  evidenceSummary: Record<string, unknown>;
}> {
  const { binding } = target;
  if (!binding.subject_mapping_id) {
    return {
      datedSegments: [],
      evidenceSummary: { source: 'missing_subject_mapping' },
    };
  }

  const subject =
    ((await marketplaceCatalogTables(conn, tenant)
      .subjectMappings()
      .where({ subject_mapping_id: binding.subject_mapping_id })
      .first()) as MarketplaceSubjectMappingRow | undefined) ?? null;

  if (!subject || subject.mapping_status !== 'mapped') {
    return {
      datedSegments: [],
      evidenceSummary: { source: 'unmapped_subject' },
    };
  }

  if (binding.quantity_authority === 'assigned' && subject.subject_family === 'pool') {
    const clientViews = await readClientPoolAllocationsForPeriod(conn, tenant, {
      clientId: target.clientId,
      poolSubjectMappingId: subject.subject_mapping_id,
      periodStart: bounds.periodStartIso,
      periodEnd: bounds.periodEndIso,
      fundingMeasures: options.fundingMeasures,
    });
    const clientView = clientViews[0] ?? null;
    const timestampSegments: TimestampedQuantitySegmentInput[] = (
      clientView?.segments ?? []
    ).map((seg) => ({
      segmentStart: seg.segmentStart,
      segmentEnd: seg.segmentEnd,
      quantity: seg.allocation.allocatedQuantity,
      unit: seg.allocation.unit ?? clientView?.unit ?? binding.unit_of_measure,
    }));
    const datedSegments = projectTimestampSegmentsToCalendarDates({
      periodStartDate: bounds.periodStartDate,
      periodEndDate: bounds.periodEndDate,
      baselineQuantity,
      expectedUnit: binding.unit_of_measure,
      timestampSegments,
    });
    const shareIds = Array.from(
      new Set(
        (clientView?.segments ?? []).flatMap((seg) =>
          seg.allocation.shares.map((s) => s.allocationShareId),
        ),
      ),
    ).sort();
    return {
      datedSegments,
      evidenceSummary: {
        source: 'pool_client_allocations',
        poolSubjectMappingId: subject.subject_mapping_id,
        shareIds,
        rawSegmentCount: timestampSegments.length,
        calendarSegmentCount: datedSegments.length,
      },
    };
  }

  if (binding.quantity_authority === 'procured' && subject.subject_family === 'pool') {
    const poolView = await readPoolAllocationForPeriod(conn, tenant, {
      poolSubjectMappingId: subject.subject_mapping_id,
      periodStart: bounds.periodStartIso,
      periodEnd: bounds.periodEndIso,
      fundingMeasures: options.fundingMeasures,
    });
    const timestampSegments: TimestampedQuantitySegmentInput[] = [];
    for (const seg of poolView.segments) {
      if (
        (seg.snapshot.fundingStatus !== 'available' &&
          seg.snapshot.fundingStatus !== 'explicit_zero') ||
        seg.snapshot.totalFundedQuantity === null
      ) {
        throw new MarketplaceQuantityApplicationError(
          'ineligible_target',
          `Pool funding segment [${seg.segmentStart}, ${seg.segmentEnd}) has non-authoritative status "${seg.snapshot.fundingStatus}".`,
        );
      }
      timestampSegments.push({
        segmentStart: seg.segmentStart,
        segmentEnd: seg.segmentEnd,
        quantity: seg.snapshot.totalFundedQuantity,
        unit: seg.snapshot.unit ?? poolView.unit ?? binding.unit_of_measure,
      });
    }
    const datedSegments = projectTimestampSegmentsToCalendarDates({
      periodStartDate: bounds.periodStartDate,
      periodEndDate: bounds.periodEndDate,
      baselineQuantity,
      expectedUnit: binding.unit_of_measure,
      timestampSegments,
    });
    return {
      datedSegments,
      evidenceSummary: {
        source: 'pool_funded_subscriptions',
        poolSubjectMappingId: subject.subject_mapping_id,
        rawSegmentCount: timestampSegments.length,
        calendarSegmentCount: datedSegments.length,
      },
    };
  }

  if (
    binding.quantity_authority === 'procured' &&
    subject.subject_family === 'subscription_term'
  ) {
    const opening = await readAsOfMarketplaceEvidence(conn, tenant, {
      connectionId: subject.connection_id,
      identityId: subject.external_identity_id,
      measure: binding.measure,
      asOfEffectiveAt: bounds.periodStartIso,
      asOfNow: options.asOfNowIso,
    });
    const history = await readMarketplaceObservationHistory(conn, tenant, {
      connectionId: subject.connection_id,
      identityId: subject.external_identity_id,
      measure: binding.measure,
    });

    const changePoints: Array<{ atMs: number; atIso: string; quantity: string; unit: string | null }> = [];
    if (
      opening.observation &&
      (opening.effectiveStatus === 'present' || opening.effectiveStatus === 'explicit_zero')
    ) {
      const openingQty =
        opening.effectiveStatus === 'explicit_zero'
          ? '0.000000'
          : opening.observation.quantity_value != null
            ? String(opening.observation.quantity_value)
            : null;
      if (openingQty !== null) {
        changePoints.push({
          atMs: Date.parse(bounds.periodStartIso),
          atIso: bounds.periodStartIso,
          quantity: openingQty,
          unit: opening.observation.unit,
        });
      }
    }

    const startMs = Date.parse(bounds.periodStartIso);
    const endMs = Date.parse(bounds.periodEndIso);
    const asOfNowMs = options.asOfNowIso ? Date.parse(options.asOfNowIso) : null;
    const obsIds = new Set<string>();
    for (const entry of history) {
      if (entry.isSuperseded) continue;
      if (asOfNowMs !== null && Date.parse(entry.observedAtIso) > asOfNowMs) continue;
      const obs = entry.observation;
      if (obs.value_status !== 'present' && obs.value_status !== 'explicit_zero') continue;
      const effIso = entry.bounds.anchorIso;
      const effMs = entry.bounds.anchorMs;
      if (effMs <= startMs || effMs >= endMs) continue;
      const qty =
        obs.value_status === 'explicit_zero'
          ? '0.000000'
          : obs.quantity_value != null
            ? String(obs.quantity_value)
            : null;
      if (qty === null) continue;
      obsIds.add(obs.observation_id);
      changePoints.push({
        atMs: effMs,
        atIso: effIso,
        quantity: qty,
        unit: obs.unit,
      });
    }

    changePoints.sort((a, b) => a.atMs - b.atMs);
    const timestampSegments: TimestampedQuantitySegmentInput[] = [];
    for (let i = 0; i < changePoints.length; i += 1) {
      const current = changePoints[i];
      const nextIso =
        i + 1 < changePoints.length ? changePoints[i + 1].atIso : bounds.periodEndIso;
      if (nextIso > current.atIso) {
        timestampSegments.push({
          segmentStart: current.atIso,
          segmentEnd: nextIso,
          quantity: current.quantity,
          unit: current.unit,
        });
      }
    }

    const datedSegments = projectTimestampSegmentsToCalendarDates({
      periodStartDate: bounds.periodStartDate,
      periodEndDate: bounds.periodEndDate,
      baselineQuantity,
      expectedUnit: binding.unit_of_measure,
      timestampSegments,
    });
    return {
      datedSegments,
      evidenceSummary: {
        source: 'subscription_observations',
        subjectMappingId: subject.subject_mapping_id,
        observationIds: Array.from(obsIds).sort(),
        rawSegmentCount: timestampSegments.length,
        calendarSegmentCount: datedSegments.length,
      },
    };
  }

  return {
    datedSegments: [],
    evidenceSummary: { source: 'unsupported_subject_family' },
  };
}

interface PreparedApplicationState {
  readonly target: ResolvedBindingTarget;
  readonly bounds: NormalizedQuantityPeriodBounds;
  readonly reconciliation: MarketplaceContractItemReconciliationResult;
  readonly plan: MarketplaceQuantityApplicationPlan;
  readonly existingBoundaryRevision: {
    revision_id: string;
    version: number;
    quantity: number;
    price_policy: RecurringPricePolicy;
    unit_rate_cents: number | null;
  } | null;
  readonly evidenceSummary: Record<string, unknown>;
}

async function prepareApplicationState(
  trx: Knex.Transaction,
  tenant: string,
  target: ResolvedBindingTarget,
  bounds: NormalizedQuantityPeriodBounds,
  input: PreviewMarketplaceContractItemQuantityInput,
): Promise<PreparedApplicationState> {
  const { binding } = target;
  const asOfIso =
    input.asOf != null
      ? new Date(input.asOf).toISOString()
      : new Date(Date.parse(bounds.periodEndIso) - 1).toISOString();
  const asOfNowIso =
    input.asOfNow != null ? new Date(input.asOfNow).toISOString() : asOfIso;

  const reconciliation = await reconcileContractItemBindingForPeriod(trx, tenant, {
    bindingId: binding.binding_id,
    periodStart: bounds.periodStartIso,
    periodEnd: bounds.periodEndIso,
    asOf: asOfIso,
    asOfNow: asOfNowIso,
    fundingMeasures: input.fundingMeasures,
    targetCurrencyCode: input.targetCurrencyCode,
  });

  // Resolve baseline standing quantity & effective unit rate at periodStartDate
  // strictly scoped to this client_contract_id.
  const currentPeriodDisplay = await resolveRecurringUnitDisplayPricing({
    trx,
    tenant,
    contractLineId: binding.contract_line_id,
    serviceId: binding.service_id,
    configId: target.configId,
    kind: target.recurringUnitKind,
    boundary: bounds.periodStartDate,
    clientContractId: binding.client_contract_id,
  });

  const nextBoundaryEffective = await resolveRecurringUnitDisplayPricing({
    trx,
    tenant,
    contractLineId: binding.contract_line_id,
    serviceId: binding.service_id,
    configId: target.configId,
    kind: target.recurringUnitKind,
    boundary: bounds.periodEndDate,
    clientContractId: binding.client_contract_id,
  });

  // Check if an assignment-scoped revision already exists at canonicalBoundary (`periodEndDate`).
  const existingRevRow = await tenantDb(trx, tenant)
    .table('contract_assignment_unit_pricing_revisions')
    .where({
      contract_line_id: binding.contract_line_id,
      service_id: binding.service_id,
      config_id: target.configId,
      client_contract_id: binding.client_contract_id,
      effective_period_start: bounds.periodEndDate,
    })
    .first<{
      revision_id: string;
      version: number | string;
      quantity: number | string;
      price_policy: string | null;
      unit_rate_cents: number | string | null;
    } | undefined>('revision_id', 'version', 'quantity', 'price_policy', 'unit_rate_cents');

  const existingBoundaryRevision = existingRevRow
    ? {
        revision_id: String(existingRevRow.revision_id),
        version: Number(existingRevRow.version ?? 1),
        quantity: Number(existingRevRow.quantity),
        price_policy: (existingRevRow.price_policy === 'catalog'
          ? 'catalog'
          : 'override') as RecurringPricePolicy,
        unit_rate_cents:
          existingRevRow.unit_rate_cents === null || existingRevRow.unit_rate_cents === undefined
            ? null
            : Number(existingRevRow.unit_rate_cents),
      }
    : null;

  let hasExistingPendingAdjustmentsOnBoundaryRevision = false;
  if (existingBoundaryRevision) {
    const activeSegmentAdj = await tenantDb(trx, tenant)
      .table('contract_recurring_unit_adjustment_segments')
      .where({ revision_id: existingBoundaryRevision.revision_id })
      .whereIn('status', ['pending', 'settled'])
      .first('adjustment_id');
    const activeLegacyAdj = !activeSegmentAdj
      ? await tenantDb(trx, tenant)
          .table('contract_recurring_unit_adjustments')
          .where({ revision_id: existingBoundaryRevision.revision_id })
          .whereIn('status', ['pending', 'settled'])
          .first('adjustment_id')
      : undefined;
    hasExistingPendingAdjustmentsOnBoundaryRevision = Boolean(activeSegmentAdj || activeLegacyAdj);
  }

  // Keep quantity changes strictly separate from repricing dates:
  // If a revision already exists at `periodEndDate` (e.g., an S7 repricing or
  // manual boundary price override), preserve THAT revision's price_policy and
  // unit_rate_cents; otherwise preserve the effective price policy in force at
  // `periodEndDate` (which falls back to `periodStartDate` / baseline).
  const preservedBoundaryPricePolicy: RecurringPricePolicy =
    existingBoundaryRevision?.price_policy ?? nextBoundaryEffective.pricePolicy;
  const preservedBoundaryUnitRateCents: number | null =
    preservedBoundaryPricePolicy === 'override'
      ? existingBoundaryRevision?.unit_rate_cents ?? nextBoundaryEffective.unitRateCents
      : null;

  // Preserve null when no effective unit price covers `periodStartDate` (never
  // coerce a missing catalog price to 0; planner surfaces a consistent hold).
  const currentPeriodUnitRateCents: number | null =
    currentPeriodDisplay.resolvedUnitRateCents;
  const nextBoundaryCatalogUnitRateCents: number | null =
    nextBoundaryEffective.catalogUnitRateCents;
  const currencyCode =
    currentPeriodDisplay.currencyCode || nextBoundaryEffective.currencyCode || 'USD';

  let datedSegments: RecurringUnitMidPeriodSegmentSpec[] | undefined;
  let evidenceSummary: Record<string, unknown> = {
    observationIds: reconciliation.provenance.observationIds,
    shareIds: reconciliation.provenance.shareIds,
    evidenceRefs: reconciliation.provenance.evidenceRefs,
  };

  if (
    binding.status === 'active' &&
    (binding.quantity_authority === 'procured' || binding.quantity_authority === 'assigned') &&
    !reconciliation.holdDecision.quantityMutationHeld &&
    target.enableProration
  ) {
    const loaded = await loadDatedSegmentsForBinding(
      trx,
      tenant,
      target,
      bounds,
      currentPeriodDisplay.quantity,
      {
        asOfIso,
        asOfNowIso,
        fundingMeasures: input.fundingMeasures,
      },
    );
    datedSegments = loaded.datedSegments;
    evidenceSummary = {
      ...evidenceSummary,
      ...loaded.evidenceSummary,
    };
  }

  const plan = planMarketplaceQuantityApplicationPure({
    tenant,
    bindingId: binding.binding_id,
    clientContractId: binding.client_contract_id,
    contractLineId: binding.contract_line_id,
    serviceId: binding.service_id,
    configId: target.configId,
    quantityAuthority: binding.quantity_authority,
    bindingStatus: binding.status,
    enableProration: target.enableProration,
    periodStartDate: bounds.periodStartDate,
    periodEndDate: bounds.periodEndDate,
    baselineQuantity: currentPeriodDisplay.quantity,
    currentBoundaryQuantity: nextBoundaryEffective.quantity,
    currentPeriodUnitRateCents,
    preservedBoundaryPricePolicy,
    preservedBoundaryUnitRateCents,
    nextBoundaryCatalogUnitRateCents,
    recurringUnitKind: target.recurringUnitKind,
    currencyCode,
    holdDecision: reconciliation.holdDecision,
    authoritativeQuantityStatus: reconciliation.authoritativeQuantityStatus,
    proposedQuantity: reconciliation.proposedQuantity,
    datedSegments,
    hasExistingPendingAdjustmentsOnBoundaryRevision,
  });

  return {
    target,
    bounds,
    reconciliation,
    plan,
    existingBoundaryRevision,
    evidenceSummary,
  };
}

function isRetryablePgError(error: unknown): boolean {
  const pgErr = error as { code?: string; constraint?: string } | null | undefined;
  if (!pgErr?.code) return false;
  if (pgErr.code === '40001' || pgErr.code === '40P01') return true;
  if (pgErr.code === '23505') {
    const base = stripCitusShardSuffix(pgErr.constraint);
    return (
      base === 'marketplace_quantity_applications_fingerprint_ux' ||
      base === 'contract_assignment_unit_pricing_revisions_effective_unique' ||
      base === 'contract_recurring_unit_adjustment_segments_revision_segment_ux'
    );
  }
  return false;
}

// ── Public Preview & Apply Services ──────────────────────────────────────────

/**
 * Read-only preview of what marketplace quantity application would write for a
 * single binding over `[periodStart, periodEnd)`. Never mutates any table.
 */
export async function previewMarketplaceContractItemQuantity(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: PreviewMarketplaceContractItemQuantityInput,
): Promise<MarketplaceQuantityPreviewResult> {
  const bindingId = assertQuantityAppNonEmptyString(input.bindingId, 'bindingId');
  const bounds = normalizeQuantityPeriodBounds(input.periodStart, input.periodEnd);

  const binding = await getContractItemBinding(conn, tenant, bindingId);
  if (!binding) {
    throw new MarketplaceQuantityApplicationError(
      'binding_not_found',
      `Contract-item binding "${bindingId}" was not found in tenant.`,
    );
  }

  const resolvedTarget = await resolveBindingTarget(conn, tenant, binding);
  if ('reason' in resolvedTarget) {
    throw new MarketplaceQuantityApplicationError(
      'ineligible_target',
      resolvedTarget.reason,
    );
  }

  const prepared = await prepareApplicationState(
    conn as Knex.Transaction,
    tenant,
    resolvedTarget.target,
    bounds,
    input,
  );

  return {
    tenant,
    bindingId: binding.binding_id,
    clientId: prepared.target.clientId,
    clientContractId: binding.client_contract_id,
    contractLineId: binding.contract_line_id,
    serviceId: binding.service_id,
    configId: prepared.target.configId,
    quantityAuthority: binding.quantity_authority,
    prorationMode: prepared.plan.prorationMode,
    periodStart: bounds.periodStartDate,
    periodEnd: bounds.periodEndDate,
    canonicalBoundary: prepared.plan.canonicalBoundary,
    currentRevisionVersion: prepared.existingBoundaryRevision?.version ?? null,
    plan: prepared.plan,
    reconciliation: prepared.reconciliation,
  };
}

async function executeSingleQuantityApplyAttempt(
  trx: Knex.Transaction,
  tenant: string,
  bindingId: string,
  bounds: NormalizedQuantityPeriodBounds,
  input: ApplyMarketplaceContractItemQuantityInput,
  attempt: number,
  effectiveExpectedVersion: number | null | undefined,
): Promise<MarketplaceQuantityApplicationResult> {
  // Serialize concurrent quantity/billing writes per tenant cleanly.
  await lockTenantBilling(trx, tenant);

  const binding = await getContractItemBinding(trx, tenant, bindingId);
  if (!binding) {
    throw new MarketplaceQuantityApplicationError(
      'binding_not_found',
      `Contract-item binding "${bindingId}" was not found in tenant.`,
    );
  }

  const resolvedTarget = await resolveBindingTarget(trx, tenant, binding);
  if ('reason' in resolvedTarget) {
    const prorationMode: MarketplaceQuantityProrationMode = resolvedTarget.enableProration
      ? 'prorated_mid_period'
      : 'boundary_only';
    return {
      status: 'ineligible',
      mutated: false,
      alreadyApplied: false,
      reusedExisting: false,
      retryable: false,
      attempts: attempt,
      tenant,
      bindingId: binding.binding_id,
      clientId: resolvedTarget.clientId,
      clientContractId: binding.client_contract_id,
      contractLineId: binding.contract_line_id,
      serviceId: binding.service_id,
      configId: resolvedTarget.configId,
      quantityAuthority: binding.quantity_authority,
      prorationMode,
      periodStart: bounds.periodStartDate,
      periodEnd: bounds.periodEndDate,
      canonicalBoundary: bounds.periodEndDate,
      baselineQuantity: null,
      standingQuantity: null,
      preservedPricePolicy: null,
      preservedUnitRateCents: null,
      segments: [],
      nonZeroAdjustments: [],
      adjustmentIds: [],
      totalAdjustmentCents: 0,
      settledInvoiceIds: [],
      currentRevisionVersion: null,
      revision: null,
      application: null,
      holdDecision: null,
      holdReasons: [],
      reconciliation: null,
      reason: resolvedTarget.reason,
    };
  }

  // Fast-path non-mutating authorities and inactive bindings with zero writes.
  if (
    binding.status !== 'active' ||
    binding.quantity_authority === 'cost_only' ||
    binding.quantity_authority === 'contracted'
  ) {
    const prorationMode: MarketplaceQuantityProrationMode = resolvedTarget.target.enableProration
      ? 'prorated_mid_period'
      : 'boundary_only';
    const isInactive = binding.status !== 'active';
    return {
      status: isInactive ? 'skipped_inactive' : 'noop_authority',
      mutated: false,
      alreadyApplied: false,
      reusedExisting: false,
      retryable: false,
      attempts: attempt,
      tenant,
      bindingId: binding.binding_id,
      clientId: resolvedTarget.target.clientId,
      clientContractId: binding.client_contract_id,
      contractLineId: binding.contract_line_id,
      serviceId: binding.service_id,
      configId: resolvedTarget.target.configId,
      quantityAuthority: binding.quantity_authority,
      prorationMode,
      periodStart: bounds.periodStartDate,
      periodEnd: bounds.periodEndDate,
      canonicalBoundary: bounds.periodEndDate,
      baselineQuantity: null,
      standingQuantity: null,
      preservedPricePolicy: null,
      preservedUnitRateCents: null,
      segments: [],
      nonZeroAdjustments: [],
      adjustmentIds: [],
      totalAdjustmentCents: 0,
      settledInvoiceIds: [],
      currentRevisionVersion: null,
      revision: null,
      application: null,
      holdDecision: null,
      holdReasons: [],
      reconciliation: null,
      reason: isInactive
        ? `Binding "${binding.binding_id}" has status "${binding.status}" and will not mutate contract quantities.`
        : `Binding "${binding.binding_id}" uses quantityAuthority "${binding.quantity_authority}", which never mutates contract quantities.`,
    };
  }

  const prepared = await prepareApplicationState(
    trx,
    tenant,
    resolvedTarget.target,
    bounds,
    input,
  );
  const { plan, reconciliation, existingBoundaryRevision, target } = prepared;

  const baseResult = {
    attempts: attempt,
    tenant,
    bindingId: binding.binding_id,
    clientId: target.clientId,
    clientContractId: binding.client_contract_id,
    contractLineId: binding.contract_line_id,
    serviceId: binding.service_id,
    configId: target.configId,
    quantityAuthority: binding.quantity_authority,
    prorationMode: plan.prorationMode,
    periodStart: bounds.periodStartDate,
    periodEnd: bounds.periodEndDate,
    canonicalBoundary: plan.canonicalBoundary,
    baselineQuantity: plan.baselineQuantity,
    standingQuantity: plan.standingQuantity,
    preservedPricePolicy: plan.preservedPricePolicy,
    preservedUnitRateCents: plan.preservedUnitRateCents,
    segments: plan.segments,
    nonZeroAdjustments: plan.nonZeroAdjustments,
    currentRevisionVersion: existingBoundaryRevision?.version ?? null,
    holdDecision: reconciliation.holdDecision,
    holdReasons: plan.holdReasons,
    reconciliation,
  };

  if (plan.decision === 'held' || plan.decision === 'skipped_inactive' || plan.decision === 'noop_authority') {
    return {
      ...baseResult,
      status: plan.decision,
      mutated: false,
      alreadyApplied: false,
      reusedExisting: false,
      retryable: false,
      adjustmentIds: [],
      totalAdjustmentCents: 0,
      settledInvoiceIds: [],
      revision: null,
      application: null,
      reason: plan.reason,
    };
  }

  // Idempotent replay check: if an identical application fingerprint is already
  // recorded AND the live revision version still matches what that application
  // produced, converge cleanly with zero writes.
  const existingApp = plan.applicationFingerprint
    ? await findMarketplaceQuantityApplicationByFingerprint(
        trx,
        tenant,
        plan.applicationFingerprint,
      )
    : null;

  const liveRevMatchesApp =
    existingApp != null &&
    (existingApp.revision_id === null
      ? existingBoundaryRevision === null
      : existingBoundaryRevision !== null &&
        existingBoundaryRevision.revision_id === existingApp.revision_id &&
        existingBoundaryRevision.version === Number(existingApp.revision_version));

  // Protected-period immutability guard (slice S11, feature F025):
  // Any issued, paid, or exported invoice covering [periodStartDate, periodEndDate)
  // is immutable. Late evidence or a stale preview targeting that period must NEVER
  // mutate the protected invoice, its charges, or its settled adjustments; instead
  // it persists/refreshes an explicit durable correction issue with original-charge
  // references.
  const protectedMatches = await findProtectedInvoicesForBindingPeriod(trx, tenant, {
    clientId: target.clientId,
    clientContractId: binding.client_contract_id,
    contractLineId: binding.contract_line_id,
    serviceId: binding.service_id,
    configId: target.configId,
    periodStartDate: bounds.periodStartDate,
    periodEndDate: bounds.periodEndDate,
  });

  if (protectedMatches.length > 0) {
    const protectedSnapshots = protectedMatches.map((m) => m.invoice);
    const isStaleFingerprint =
      input.expectedApplicationFingerprint != null &&
      input.expectedApplicationFingerprint !== plan.applicationFingerprint;
    const currentVersion = existingBoundaryRevision?.version ?? null;
    const isStaleVersion =
      effectiveExpectedVersion !== undefined &&
      (effectiveExpectedVersion === null
        ? currentVersion !== null
        : currentVersion === null || Number(effectiveExpectedVersion) !== currentVersion);
    const isStalePreview = isStaleFingerprint || isStaleVersion;

    // Pure idempotent replay of an already-applied change that matches the
    // finalized state with zero drift and no stale preview expectations.
    if (existingApp && liveRevMatchesApp && !isStalePreview) {
      const liveRevision = existingApp.revision_id
        ? ((await tenantDb(trx, tenant)
            .table('contract_assignment_unit_pricing_revisions')
            .where({ revision_id: existingApp.revision_id })
            .first()) as IContractLineUnitPricingRevision | undefined) ?? null
        : null;

      return {
        ...baseResult,
        status: 'already_applied',
        mutated: false,
        alreadyApplied: true,
        reusedExisting: true,
        retryable: false,
        adjustmentIds: Array.isArray(existingApp.adjustment_ids)
          ? existingApp.adjustment_ids.map(String)
          : [],
        totalAdjustmentCents: Number(existingApp.total_adjustment_cents ?? 0),
        settledInvoiceIds: [],
        revision: liveRevision,
        application: existingApp,
        protectedInvoices: protectedSnapshots,
        correctionIssue: null,
        correctionIssueTransitions: [],
        reason: `Identical quantity application (${existingApp.application_id}) is already converged on protected period.`,
      };
    }

    const primaryProtected = protectedMatches[0];
    const proposedQty = plan.standingQuantity;
    const billedQty = primaryProtected.totalBilledQuantity;
    const differsFromBilled =
      plan.decision === 'apply' ||
      isStalePreview ||
      (proposedQty !== null && billedQty !== null && proposedQty !== billedQty);

    if (!differsFromBilled && plan.decision === 'noop_unchanged') {
      return {
        ...baseResult,
        status: 'noop_unchanged',
        mutated: false,
        alreadyApplied: false,
        reusedExisting: false,
        retryable: false,
        adjustmentIds: [],
        totalAdjustmentCents: 0,
        settledInvoiceIds: [],
        revision: null,
        application: existingApp,
        protectedInvoices: protectedSnapshots,
        correctionIssue: null,
        correctionIssueTransitions: [],
        reason: plan.reason,
      };
    }

    const correctionKind = isStalePreview
      ? ('stale_preview_apply' as const)
      : ('late_quantity_change' as const);

    const correctionTransitions: MarketplaceIssueOpenedTransition[] = [];
    let primaryCorrectionIssue: MarketplaceReconciliationIssueRow | null = null;

    for (const match of protectedMatches) {
      const originalQty = match.totalBilledQuantity ?? plan.baselineQuantity;
      const qtyDelta =
        proposedQty !== null && originalQty !== null ? proposedQty - originalQty : null;
      const originalRate = match.effectiveBilledUnitRateMinorUnits;
      const estimatedDelta =
        plan.totalAdjustmentCents !== 0
          ? plan.totalAdjustmentCents
          : qtyDelta !== null && originalRate !== null
            ? qtyDelta * originalRate
            : null;

      const recorded = await recordProtectedPeriodCorrectionIssue(trx, tenant, {
        binding,
        clientId: target.clientId,
        configId: target.configId,
        periodStart: bounds.periodStartIso,
        periodEnd: bounds.periodEndIso,
        correctionKind,
        protectedMatch: match,
        delta: {
          originalBilledQuantity: originalQty,
          proposedQuantity: proposedQty,
          quantityDelta: qtyDelta,
          originalUnitRateMinorUnits: originalRate,
          proposedUnitRateMinorUnits: originalRate,
          unitRateDeltaMinorUnits: 0,
          estimatedAmountDeltaMinorUnits: estimatedDelta,
          currencyCode: match.invoice.currencyCode,
        },
        sourceEvidence: {
          observationIds: reconciliation.provenance.observationIds,
          shareIds: reconciliation.provenance.shareIds,
          costEntryId: null,
          supplierOfferId: reconciliation.provenance.supplierOfferId,
          policyId: reconciliation.provenance.pricingPolicyId,
          policyVersionId: reconciliation.provenance.pricingPolicyVersionId,
          decisionId: reconciliation.provenance.pricingDecisionId,
          evidenceRefs: reconciliation.provenance.evidenceRefs,
        },
        occurredAt: input.occurredAt,
        actor: input.actorUserId ?? 'marketplace-quantity-sync',
        onIssueOpenedTransition: input.onIssueOpenedTransition,
      });

      if (!primaryCorrectionIssue) primaryCorrectionIssue = recorded.issue;
      if (recorded.openedTransition) {
        correctionTransitions.push(recorded.openedTransition);
      }
    }

    const protectedLabels = protectedSnapshots
      .map((inv) => `${inv.invoiceNumber ?? inv.invoiceId} (${inv.protectionReason})`)
      .join(', ');
    return {
      ...baseResult,
      status: 'protected_period',
      mutated: false,
      alreadyApplied: false,
      reusedExisting: false,
      retryable: false,
      adjustmentIds: [],
      totalAdjustmentCents: 0,
      settledInvoiceIds: [],
      revision: null,
      application: null,
      protectedInvoices: protectedSnapshots,
      correctionIssue: primaryCorrectionIssue,
      correctionIssueTransitions: correctionTransitions,
      reason: `Period [${bounds.periodStartDate}, ${bounds.periodEndDate}) is protected by ${protectedLabels}. Protected invoice history was preserved and an explicit correction issue (${primaryCorrectionIssue?.issue_id ?? 'recorded'}) was opened/updated.`,
    };
  }

  if (existingApp && liveRevMatchesApp) {
    const liveRevision = existingApp.revision_id
      ? ((await tenantDb(trx, tenant)
          .table('contract_assignment_unit_pricing_revisions')
          .where({ revision_id: existingApp.revision_id })
          .first()) as IContractLineUnitPricingRevision | undefined) ?? null
      : null;

    return {
      ...baseResult,
      status: 'already_applied',
      mutated: false,
      alreadyApplied: true,
      reusedExisting: true,
      retryable: false,
      adjustmentIds: Array.isArray(existingApp.adjustment_ids)
        ? existingApp.adjustment_ids.map(String)
        : [],
      totalAdjustmentCents: Number(existingApp.total_adjustment_cents ?? 0),
      settledInvoiceIds: [],
      revision: liveRevision,
      application: existingApp,
      reason: `Identical quantity application (${existingApp.application_id}) is already converged at revision version ${existingApp.revision_version ?? 'none'}.`,
    };
  }

  // Reject stale preview fingerprints against an editable draft before mutating.
  if (
    input.expectedApplicationFingerprint != null &&
    input.expectedApplicationFingerprint !== plan.applicationFingerprint
  ) {
    return {
      ...baseResult,
      status: 'conflict',
      mutated: false,
      alreadyApplied: false,
      reusedExisting: false,
      retryable: true,
      adjustmentIds: [],
      totalAdjustmentCents: 0,
      settledInvoiceIds: [],
      revision: null,
      application: null,
      reason: `Preview application fingerprint (${input.expectedApplicationFingerprint}) is stale; live plan fingerprint is ${String(plan.applicationFingerprint)}. Re-preview before applying.`,
    };
  }

  if (plan.decision === 'noop_unchanged') {
    return {
      ...baseResult,
      status: 'noop_unchanged',
      mutated: false,
      alreadyApplied: false,
      reusedExisting: false,
      retryable: false,
      adjustmentIds: [],
      totalAdjustmentCents: 0,
      settledInvoiceIds: [],
      revision: null,
      application: existingApp,
      reason: plan.reason,
    };
  }

  // Enforce caller-supplied CAS version expectation before writing.
  const currentVersion = existingBoundaryRevision?.version ?? null;
  if (effectiveExpectedVersion !== undefined) {
    const versionMatches =
      effectiveExpectedVersion === null
        ? currentVersion === null
        : currentVersion !== null && Number(effectiveExpectedVersion) === currentVersion;
    if (!versionMatches) {
      return {
        ...baseResult,
        status: 'conflict',
        mutated: false,
        alreadyApplied: false,
        reusedExisting: false,
        retryable: true,
        adjustmentIds: [],
        totalAdjustmentCents: 0,
        settledInvoiceIds: [],
        revision: null,
        application: null,
        reason: `Expected assignment revision version ${String(effectiveExpectedVersion)} at ${plan.canonicalBoundary}, but current version is ${String(currentVersion)}.`,
      };
    }
  }

  const isProrated = plan.prorationMode === 'prorated_mid_period';
  const scheduleResult = await scheduleRecurringUnitRevisionInTransaction({
    trx,
    tenant,
    userId: input.actorUserId?.trim() || 'marketplace-quantity-sync',
    contractLineId: binding.contract_line_id,
    serviceId: binding.service_id,
    configId: target.configId,
    clientContractId: binding.client_contract_id,
    kind: target.recurringUnitKind,
    quantity: plan.standingQuantity!,
    pricePolicy: plan.preservedPricePolicy,
    unitRateCents:
      plan.preservedPricePolicy === 'override' ? plan.preservedUnitRateCents : null,
    effectivePeriodStart: plan.canonicalBoundary,
    allowMidPeriod: isProrated,
    midPeriodSegments: isProrated
      ? plan.segments.map((s) => ({
          segmentStart: s.segmentStart,
          segmentEnd: s.segmentEnd,
          quantity: s.quantity,
        }))
      : undefined,
    midPeriodPeriodStart: isProrated ? bounds.periodStartDate : null,
    midPeriodPeriodEnd: isProrated ? bounds.periodEndDate : null,
    preserveBoundaryPricePolicy: true,
    expectedVersion: currentVersion,
  });

  if (scheduleResult.ok === false) {
    const lowerErr = scheduleResult.error.toLowerCase();
    const isConflict =
      lowerErr.includes('someone else') ||
      lowerErr.includes('another change') ||
      lowerErr.includes('no longer exists');
    return {
      ...baseResult,
      status: isConflict ? 'conflict' : 'ineligible',
      mutated: false,
      alreadyApplied: false,
      reusedExisting: false,
      retryable: isConflict,
      adjustmentIds: [],
      totalAdjustmentCents: 0,
      settledInvoiceIds: [],
      revision: null,
      application: null,
      reason: scheduleResult.error,
    };
  }

  const revision = scheduleResult.revision;
  const settledInvoiceIds = scheduleResult.settledInvoiceIds ?? [];
  const adjustmentIds = scheduleResult.adjustmentIds ?? [];
  const totalAdjustmentCents = scheduleResult.totalAdjustmentCents ?? plan.totalAdjustmentCents;

  // Recalculate any editable draft invoices whose settled mid-period adjustments changed.
  if (input.recalculateSettledDrafts !== false && settledInvoiceIds.length > 0) {
    const engine = BillingEngine.forTransaction(trx, tenant);
    for (const invoiceId of settledInvoiceIds) {
      await engine.recalculateInvoice(invoiceId, trx, tenant);
    }
  }

  const nowIso = new Date().toISOString();
  const appFields = {
    binding_id: binding.binding_id,
    client_contract_id: binding.client_contract_id,
    contract_line_id: binding.contract_line_id,
    service_id: binding.service_id,
    config_id: target.configId,
    quantity_authority: binding.quantity_authority as 'procured' | 'assigned',
    proration_mode: plan.prorationMode,
    period_start: bounds.periodStartDate,
    period_end: bounds.periodEndDate,
    effective_period_start: plan.canonicalBoundary,
    baseline_quantity: plan.baselineQuantity,
    standing_quantity: plan.standingQuantity!,
    preserved_price_policy: plan.preservedPricePolicy,
    preserved_unit_rate_cents: plan.preservedUnitRateCents,
    revision_id: String(revision.revision_id),
    revision_version: Number(revision.version ?? 1),
    segment_count: plan.nonZeroAdjustments.length,
    adjustment_ids: JSON.stringify(adjustmentIds) as unknown as string[],
    total_adjustment_cents: totalAdjustmentCents,
    evidence_summary: JSON.stringify({
      ...prepared.evidenceSummary,
      segments: plan.segments.map((s) => ({
        segmentKey: s.segmentKey,
        segmentStart: s.segmentStart,
        segmentEnd: s.segmentEnd,
        quantity: s.quantity,
        quantityDelta: s.quantityDelta,
        coveredDays: s.coveredDays,
        fullPeriodDays: s.fullPeriodDays,
        amountCents: s.amountCents,
      })),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    }) as unknown as Record<string, unknown>,
    status: 'applied' as const,
    applied_by: input.actorUserId?.trim() || 'marketplace-quantity-sync',
    applied_at: nowIso,
    updated_at: nowIso,
  };

  const tables = marketplaceQuantityApplicationTables(trx, tenant);
  const [application] = existingApp
    ? await tables
        .applications()
        .where({ application_id: existingApp.application_id })
        .update(appFields)
        .returning('*')
    : await tables
        .applications()
        .insert({
          tenant,
          application_fingerprint: plan.applicationFingerprint!,
          created_at: nowIso,
          ...appFields,
        })
        .returning('*');

  return {
    ...baseResult,
    status: 'applied',
    mutated: true,
    alreadyApplied: false,
    reusedExisting: false,
    retryable: false,
    adjustmentIds,
    totalAdjustmentCents,
    settledInvoiceIds,
    currentRevisionVersion: Number(revision.version ?? 1),
    revision,
    application,
    reason: plan.reason,
  };
}

/**
 * Idempotently apply marketplace quantity evidence to a client contract item
 * for one unbilled service period `[periodStart, periodEnd)`.
 *
 * - Prorating contracts (`enable_proration = true`): writes dated mid-period
 *   adjustment segments + next-boundary standing quantity revision.
 * - Boundary-only contracts (`enable_proration = false`): updates only the
 *   standing quantity at the next canonical boundary with zero mid-period
 *   adjustments.
 * - Safe under replay and concurrent workers: converges deterministically
 *   without duplicate revisions, adjustments, or invoice charges.
 */
export async function applyMarketplaceContractItemQuantity(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ApplyMarketplaceContractItemQuantityInput,
): Promise<MarketplaceQuantityApplicationResult> {
  const bindingId = assertQuantityAppNonEmptyString(input.bindingId, 'bindingId');
  const bounds = normalizeQuantityPeriodBounds(input.periodStart, input.periodEnd);
  const isOuterTrx = Boolean((conn as { isTransaction?: boolean }).isTransaction);
  const maxRetries =
    !isOuterTrx && Number.isInteger(input.maxRetries) && (input.maxRetries ?? 0) > 0
      ? Number(input.maxRetries)
      : 0;

  let expectedVersionForAttempt = input.expectedRevisionVersion;
  let lastResult: MarketplaceQuantityApplicationResult | null = null;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
    try {
      const result = await runInTransaction(conn, (trx) =>
        executeSingleQuantityApplyAttempt(
          trx,
          tenant,
          bindingId,
          bounds,
          input,
          attempt,
          expectedVersionForAttempt,
        ),
      );
      lastResult = result;
      if (result.status === 'conflict' && result.retryable && attempt <= maxRetries) {
        // Retry with the freshly observed revision version so a transient race converges.
        expectedVersionForAttempt = result.currentRevisionVersion;
        continue;
      }
      return result;
    } catch (error) {
      if (attempt <= maxRetries && isRetryablePgError(error)) {
        expectedVersionForAttempt = undefined;
        continue;
      }
      throw error;
    }
  }

  return lastResult!;
}

/**
 * Apply marketplace quantity evidence across all active bindings for a client
 * over `[periodStart, periodEnd)`. Held or non-mutating bindings are skipped
 * cleanly without blocking unrelated eligible items.
 */
export async function applyMarketplaceClientQuantitiesForPeriod(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ApplyMarketplaceClientQuantitiesInput,
): Promise<ApplyMarketplaceClientQuantitiesResult> {
  const clientId = assertQuantityAppNonEmptyString(input.clientId, 'clientId');
  const bounds = normalizeQuantityPeriodBounds(input.periodStart, input.periodEnd);

  const resolved = await resolveEffectiveContractItemBindings(conn, tenant, {
    clientId,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    serviceId: input.serviceId,
    periodStart: bounds.periodStartIso,
    periodEnd: bounds.periodEndIso,
  });

  const results: MarketplaceQuantityApplicationResult[] = [];
  for (const binding of resolved.bindings) {
    results.push(
      await applyMarketplaceContractItemQuantity(conn, tenant, {
        bindingId: binding.binding_id,
        periodStart: bounds.periodStartDate,
        periodEnd: bounds.periodEndDate,
        asOf: input.asOf,
        asOfNow: input.asOfNow,
        fundingMeasures: input.fundingMeasures,
        targetCurrencyCode: input.targetCurrencyCode,
        actorUserId: input.actorUserId,
        maxRetries: input.maxRetries,
        recalculateSettledDrafts: input.recalculateSettledDrafts,
        occurredAt: input.occurredAt,
        onIssueOpenedTransition: input.onIssueOpenedTransition,
        metadata: input.metadata,
      }),
    );
  }

  return {
    tenant,
    clientId,
    periodStart: bounds.periodStartDate,
    periodEnd: bounds.periodEndDate,
    bindingCount: results.length,
    appliedCount: results.filter((r) => r.status === 'applied').length,
    alreadyAppliedCount: results.filter((r) => r.status === 'already_applied').length,
    heldCount: results.filter((r) => r.status === 'held').length,
    protectedCount: results.filter((r) => r.status === 'protected_period').length,
    noopCount: results.filter(
      (r) =>
        r.status === 'noop_unchanged' ||
        r.status === 'noop_authority' ||
        r.status === 'skipped_inactive',
    ).length,
    results,
  };
}
