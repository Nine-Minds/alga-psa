/**
 * Read-only period reconciliation engine and dependent-only billing hold gate
 * for marketplace contract-item bindings
 * (plan pl-1c2265e9, slice S8, features F021, F024).
 *
 * Dark slice: strictly read-only. NEVER mutates `client_contracts`,
 * `contract_lines`, `contract_line_service_configuration`,
 * `contract_line_unit_pricing_revisions`, `service_prices`, `invoices`,
 * `invoice_charges`, `invoice_charge_details`, or `marketplace_pricing_decisions`.
 *
 * All database queries flow through `tenantDb(conn, tenant)`.
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 */
import type { Knex } from 'knex';
import { Temporal } from '@js-temporal/polyfill';
import { tenantDb } from '@alga-psa/db';
import {
  decimal6ToScaledBigInt,
  normalizeNumeric20_6,
  scaledBigIntToDecimal6,
} from './catalogMappingContracts';
import {
  listOfferCostEntries,
  marketplaceCatalogTables,
  resolveEffectiveOfferCost,
  type MarketplaceOfferCostRow,
  type MarketplaceSubjectMappingRow,
} from './catalogMappingRepository';
import {
  getMarketplaceConnection,
  marketplaceTables,
  type MarketplaceObservationRow,
} from './evidenceRepository';
import {
  readAsOfMarketplaceEvidence,
  type MarketplaceResolvedEvidence,
  type MarketplaceScopeHealth,
} from './coverageTemporal';
import {
  readClientPoolAllocationsForPeriod,
  readPoolAllocationForPeriod,
} from './poolAllocationRepository';
import { MarketplacePricingError } from './pricingPolicyContracts';
import {
  evaluateMarketplacePricing,
  listPricingDecisions,
  resolveEffectivePricingAssignment,
} from './pricingPolicyRepository';
import {
  MarketplaceContractBindingError,
  aggregatePoolLastGoodQuantitiesPure,
  assertContractBindingInterval,
  assertContractBindingNonEmptyString,
  evaluateContractItemReconciliationPure,
  parseContractBindingTimestampMs,
  pickPreferredLastGoodQuantityPure,
  type AssignmentEvidenceInput,
  type BilledQuantityEvidenceInput,
  type ContractedQuantityEvidenceInput,
  type MarketplaceContractItemBillingHold,
  type MarketplaceContractItemReconciliationResult,
  type MarketplaceLastGoodPriceEvidence,
  type MarketplaceLastGoodQuantityEvidence,
  type MarketplacePriceEvidenceStatus,
  type MarketplaceQuantityEvidenceStatus,
  type PricingEvidenceInput,
  type ProcurementEvidenceInput,
} from './contractBindingContracts';
import {
  getContractItemBinding,
  resolveEffectiveContractItemBindings,
  type MarketplaceContractItemBindingWithClientRow,
} from './contractBindingRepository';

// ── Public Input & Output Interfaces ─────────────────────────────────────────

export interface ReconcileContractItemBindingInput {
  readonly bindingId: string;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  /** Evaluation instant for as-of evidence/pricing reads; defaults to `periodEnd - 1ms`. */
  readonly asOf?: Date | string;
  /** Wall-clock reference for staleness window checks; defaults to `asOf` or `new Date()`. */
  readonly asOfNow?: Date | string;
  /** Optional funding measures passed to S5 pool funding aggregation. */
  readonly fundingMeasures?: readonly string[];
  /** Optional target ISO-4217 billing currency code for S6 pricing checks. */
  readonly targetCurrencyCode?: string;
}

export interface ReconcileClientBindingsInput {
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
}

export interface ClientPeriodReconciliationSummary {
  readonly tenant: string;
  readonly clientId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly bindingCount: number;
  readonly heldCount: number;
  readonly actionableCount: number;
  readonly expectedUnusedCapacityCount: number;
  readonly inSyncCount: number;
  readonly results: readonly MarketplaceContractItemReconciliationResult[];
  readonly holds: readonly MarketplaceContractItemBillingHold[];
}

export interface EvaluateClientBillingHoldsInput {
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
}

export interface ClientBillingHoldsResult {
  readonly tenant: string;
  readonly clientId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly bindingCount: number;
  readonly heldCount: number;
  readonly holds: readonly MarketplaceContractItemBillingHold[];
  readonly heldBindings: readonly MarketplaceContractItemBillingHold[];
}

// ── Internal Helpers ─────────────────────────────────────────────────────────

function toOptionalIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function toPlainDateString(value: Date | string): string {
  const iso = parseContractBindingTimestampMs(value, 'date').iso;
  return iso.slice(0, 10);
}

/**
 * Evaluate whether an S3 scope's latest run is incomplete or failed, regardless
 * of whether an earlier run succeeded (`lastCompleteAt !== null`). Because S3
 * intentionally preserves `lastCompleteAt` across subsequent partial or failed
 * runs, dependent billing must still hold while surfacing `lastGoodObservation`.
 */
function collectScopeIncompleteReasons(
  scopeHealth: MarketplaceScopeHealth | null
): string[] {
  if (!scopeHealth) return [];
  const reasons: string[] = [];
  if (
    scopeHealth.latestCompleteness !== null &&
    scopeHealth.latestCompleteness !== 'complete'
  ) {
    reasons.push(`latest_completeness:${scopeHealth.latestCompleteness}`);
  }
  if (
    scopeHealth.latestRunStatus !== null &&
    scopeHealth.latestRunStatus !== 'completed' &&
    scopeHealth.latestRunStatus !== 'running'
  ) {
    reasons.push(`latest_run_status:${scopeHealth.latestRunStatus}`);
    if (scopeHealth.latestFailureCode) {
      reasons.push(`latest_failure_code:${scopeHealth.latestFailureCode}`);
    }
  }
  return reasons;
}

/**
 * Build eligible `servicePeriodBoundaries` for S6 read-only pricing checks,
 * ensuring a boundary strictly after `periodStartDate` exists even for intra-day
 * reconciliation windows where `periodStartDate === periodEndDate`.
 */
function buildPricingServicePeriodBoundaries(
  periodStartDate: string,
  periodEndDate: string,
  asOfDate: string
): string[] {
  const candidates = new Set<string>([periodStartDate, periodEndDate]);
  if (periodEndDate <= periodStartDate || periodEndDate < asOfDate) {
    const anchor =
      asOfDate > periodEndDate
        ? asOfDate
        : periodEndDate > periodStartDate
          ? periodEndDate
          : periodStartDate;
    candidates.add(Temporal.PlainDate.from(anchor).add({ days: 1 }).toString());
  }
  return Array.from(candidates).sort();
}

function parseStaleAfterMs(value: string | number | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const num = typeof value === 'string' ? Number(value) : value;
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

function mapObservationToLastGoodQuantity(
  obs: MarketplaceObservationRow | null | undefined,
  sourceScope?: string | null
): MarketplaceLastGoodQuantityEvidence | null {
  if (!obs) return null;
  return {
    observationId: obs.observation_id,
    sourceEvidenceRef: obs.source_evidence_ref,
    quantity: obs.quantity_value != null ? String(obs.quantity_value) : null,
    unit: obs.unit,
    effectiveAt: toOptionalIso(obs.effective_at),
    effectiveStart: toOptionalIso(obs.effective_start),
    effectiveEnd: toOptionalIso(obs.effective_end),
    observedAt: toOptionalIso(obs.observed_at) ?? new Date(0).toISOString(),
    effectiveDateBasis: obs.effective_date_basis,
    valueStatus: obs.value_status,
    sourceScope: sourceScope ?? null,
  };
}

function mapCostRowToLastGoodPrice(
  cost: MarketplaceOfferCostRow | null | undefined
): MarketplaceLastGoodPriceEvidence | null {
  if (!cost) return null;
  return {
    decisionId: null,
    costEntryId: cost.cost_entry_id,
    supplierOfferId: cost.supplier_offer_id,
    unitCost: cost.unit_cost != null ? String(cost.unit_cost) : null,
    computedUnitPrice: null,
    sellUnitRateMinorUnits: null,
    currencyCode: cost.currency_code,
    unit: cost.unit,
    effectiveStart: toOptionalIso(cost.effective_start),
    observedAt: toOptionalIso(cost.observed_at),
    evidenceRef: cost.source_evidence_ref ?? null,
    sourceKind: cost.source_kind,
    finality: cost.finality,
  };
}

function emptyProcurementEvidence(
  status: MarketplaceQuantityEvidenceStatus = 'not_applicable'
): ProcurementEvidenceInput {
  return {
    status,
    quantity: null,
    unit: null,
    knownPartialQuantity: null,
    observationIds: [],
    evidenceRefs: [],
    stalenessReasons: [],
    incompleteCoverageReasons: [],
    lastGoodQuantity: null,
  };
}

function emptyAssignmentEvidence(
  status: MarketplaceQuantityEvidenceStatus = 'not_applicable'
): AssignmentEvidenceInput {
  return {
    status,
    clientAllocatedQuantity: null,
    poolTotalAssignedQuantity: null,
    poolResidualQuantity: null,
    poolOverAllocatedQuantity: null,
    poolUnallocatedQuantity: null,
    poolConflictingQuantity: null,
    clientHeldConflictQuantity: null,
    clientHeldConflictSubjectKeys: [],
    poolConflictingSubjectKeys: [],
    conflictingCandidateClientIds: [],
    isOverAllocated: false,
    hasClientHeldConflicts: false,
    hasPoolConflicts: false,
    hasPoolUnallocated: false,
    unit: null,
    shareIds: [],
    observationIds: [],
    evidenceRefs: [],
    stalenessReasons: [],
    incompleteCoverageReasons: [],
    lastGoodQuantity: null,
  };
}

// ── Read-Only Contracted & Billed Quantity Readers ───────────────────────────

async function readContractedQuantityForPeriod(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    clientContractId?: string | null;
    contractLineId: string;
    serviceId: string;
    configId: string | null;
    periodStartDate: string;
  }
): Promise<ContractedQuantityEvidenceInput> {
  const scoped = tenantDb(conn, tenant);

  const configQuery = scoped
    .table('contract_line_service_configuration')
    .where({
      contract_line_id: input.contractLineId,
      service_id: input.serviceId,
    })
    .select('config_id', 'quantity');

  if (input.configId !== null) {
    configQuery.andWhere({ config_id: input.configId });
  }

  const configRows = (await configQuery.orderBy('created_at', 'asc')) as Array<{
    config_id: string;
    quantity: number | string | null;
  }>;

  if (configRows.length === 0) {
    return {
      quantity: null,
      source: 'none',
      revisionId: null,
      configId: input.configId,
      effectivePeriodStart: null,
    };
  }

  const configIds = configRows.map((c) => c.config_id);
  const templateRevisionRows = (await scoped
    .table('contract_line_unit_pricing_revisions')
    .where({
      contract_line_id: input.contractLineId,
      service_id: input.serviceId,
    })
    .whereIn('config_id', configIds)
    .where('effective_period_start', '<=', input.periodStartDate)
    .orderBy('effective_period_start', 'desc')
    .orderBy('version', 'desc')
    .orderBy('created_at', 'desc')
    .select('revision_id', 'config_id', 'quantity', 'effective_period_start', 'version', 'created_at')) as Array<{
    revision_id: string;
    config_id: string;
    quantity: number | string;
    effective_period_start: Date | string;
    version: number | string | null;
    created_at: Date | string | null;
  }>;

  const assignmentRevisionRows =
    input.clientContractId &&
    typeof conn.schema?.hasTable === 'function' &&
    (await conn.schema.hasTable('contract_assignment_unit_pricing_revisions'))
      ? ((await scoped
          .table('contract_assignment_unit_pricing_revisions')
          .where({
            client_contract_id: input.clientContractId,
            contract_line_id: input.contractLineId,
            service_id: input.serviceId,
          })
          .whereIn('config_id', configIds)
          .where('effective_period_start', '<=', input.periodStartDate)
          .orderBy('effective_period_start', 'desc')
          .orderBy('version', 'desc')
          .orderBy('created_at', 'desc')
          .select(
            'revision_id',
            'client_contract_id',
            'config_id',
            'quantity',
            'effective_period_start',
            'version',
            'created_at',
          )) as Array<{
          revision_id: string;
          client_contract_id: string;
          config_id: string;
          quantity: number | string;
          effective_period_start: Date | string;
          version: number | string | null;
          created_at: Date | string | null;
        }>)
      : [];

  const toDay = (val: Date | string): string =>
    val instanceof Date ? val.toISOString().slice(0, 10) : String(val).slice(0, 10);
  const toTs = (val: Date | string | null): number => {
    if (val instanceof Date) return val.getTime();
    if (typeof val === 'string' && val.length > 0) {
      const parsed = Date.parse(val);
      return Number.isNaN(parsed) ? 0 : parsed;
    }
    return 0;
  };

  const revisionRows = [
    ...templateRevisionRows.map((row) => ({ ...row, client_contract_id: null as string | null })),
    ...assignmentRevisionRows,
  ].sort((a, b) => {
    const startA = toDay(a.effective_period_start);
    const startB = toDay(b.effective_period_start);
    if (startA !== startB) return startA > startB ? -1 : 1;
    const scopeA = a.client_contract_id ? 0 : 1;
    const scopeB = b.client_contract_id ? 0 : 1;
    if (scopeA !== scopeB) return scopeA - scopeB;
    const verA = Number(a.version ?? 1);
    const verB = Number(b.version ?? 1);
    if (verA !== verB) return verB - verA;
    return toTs(b.created_at) - toTs(a.created_at);
  });

  const latestRevisionByConfig = new Map<string, (typeof revisionRows)[number]>();
  for (const rev of revisionRows) {
    if (!latestRevisionByConfig.has(rev.config_id)) {
      latestRevisionByConfig.set(rev.config_id, rev);
    }
  }

  let totalScaled = 0n;
  let hasAnyQuantity = false;
  let primaryRevisionId: string | null = null;
  let primaryEffectiveStart: string | null = null;
  let usedRevision = false;

  for (const cfg of configRows) {
    const rev = latestRevisionByConfig.get(cfg.config_id);
    if (rev) {
      usedRevision = true;
      hasAnyQuantity = true;
      if (primaryRevisionId === null) {
        primaryRevisionId = rev.revision_id;
        primaryEffectiveStart =
          rev.effective_period_start instanceof Date
            ? rev.effective_period_start.toISOString().slice(0, 10)
            : String(rev.effective_period_start).slice(0, 10);
      }
      totalScaled += decimal6ToScaledBigInt(String(rev.quantity));
    } else if (cfg.quantity !== null && cfg.quantity !== undefined) {
      hasAnyQuantity = true;
      totalScaled += decimal6ToScaledBigInt(String(cfg.quantity));
    }
  }

  if (!hasAnyQuantity) {
    return {
      quantity: null,
      source: 'none',
      revisionId: null,
      configId: configRows[0]?.config_id ?? input.configId,
      effectivePeriodStart: null,
    };
  }

  return {
    quantity: scaledBigIntToDecimal6(totalScaled),
    source: usedRevision ? 'revision' : 'configuration',
    revisionId: primaryRevisionId,
    configId: configRows.length === 1 ? configRows[0].config_id : input.configId,
    effectivePeriodStart: primaryEffectiveStart,
  };
}

async function readBilledQuantityForPeriod(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    clientId: string;
    clientContractId: string;
    contractLineId: string;
    serviceId: string;
    configId: string | null;
    periodStartDate: string;
    periodEndDate: string;
  }
): Promise<BilledQuantityEvidenceInput> {
  const scoped = tenantDb(conn, tenant);

  let targetConfigIds: string[];
  if (input.configId !== null) {
    targetConfigIds = [input.configId];
  } else {
    const cfgRows = (await scoped
      .table('contract_line_service_configuration')
      .where({
        contract_line_id: input.contractLineId,
        service_id: input.serviceId,
      })
      .select('config_id')) as Array<{ config_id: string }>;
    targetConfigIds = cfgRows.map((r) => r.config_id);
  }

  if (targetConfigIds.length === 0) {
    return {
      quantity: null,
      hasBilledRecords: false,
      invoiceIds: [],
      invoiceItemDetailIds: [],
    };
  }

  const query = scoped.table('invoice_charge_details as icd');
  scoped.tenantJoin(query, 'invoice_charges as ic', 'icd.item_id', 'ic.item_id');
  scoped.tenantJoin(query, 'invoices as inv', 'ic.invoice_id', 'inv.invoice_id');

  query
    .where('inv.client_id', input.clientId)
    .where('icd.service_id', input.serviceId)
    .whereIn('icd.config_id', targetConfigIds)
    .whereNotIn('inv.status', ['void', 'voided', 'cancelled', 'canceled'])
    .andWhere((qb) => {
      qb.whereNull('ic.client_contract_id').orWhere(
        'ic.client_contract_id',
        input.clientContractId
      );
    })
    .andWhere((qb) => {
      // Match invoice charge details whose service period (or fallback invoice billing period)
      // intersects [periodStartDate, periodEndDate) without bleeding adjacent periods.
      qb.where((sub) => {
        sub
          .whereNotNull('icd.service_period_start')
          .where('icd.service_period_start', '<', input.periodEndDate)
          .andWhere((endQb) => {
            endQb
              .whereNull('icd.service_period_end')
              .orWhere('icd.service_period_end', '>', input.periodStartDate)
              .orWhere((sameDayQb) => {
                sameDayQb
                  .where('icd.service_period_end', '=', input.periodStartDate)
                  .where('icd.service_period_start', '=', input.periodStartDate);
              });
          });
      }).orWhere((sub) => {
        sub
          .whereNull('icd.service_period_start')
          .whereNotNull('inv.billing_period_start')
          .where('inv.billing_period_start', '<', input.periodEndDate)
          .andWhere((endQb) => {
            endQb
              .whereNull('inv.billing_period_end')
              .orWhere('inv.billing_period_end', '>', input.periodStartDate);
          });
      });
    });

  const rows = (await query.select(
    'icd.item_detail_id',
    'icd.quantity',
    'inv.invoice_id'
  )) as Array<{
    item_detail_id: string;
    quantity: string | number;
    invoice_id: string;
  }>;

  if (rows.length === 0) {
    return {
      quantity: null,
      hasBilledRecords: false,
      invoiceIds: [],
      invoiceItemDetailIds: [],
    };
  }

  let totalScaled = 0n;
  const invoiceIds = new Set<string>();
  const detailIds: string[] = [];

  for (const row of rows) {
    totalScaled += decimal6ToScaledBigInt(String(row.quantity));
    invoiceIds.add(row.invoice_id);
    detailIds.push(row.item_detail_id);
  }

  return {
    quantity: scaledBigIntToDecimal6(totalScaled),
    hasBilledRecords: true,
    invoiceIds: Array.from(invoiceIds).sort(),
    invoiceItemDetailIds: detailIds.sort(),
  };
}

// ── Read-Only S3 / S5 Procurement & Assignment Evidence Readers ──────────────

async function readSubscriptionEvidence(
  conn: Knex | Knex.Transaction,
  tenant: string,
  subject: MarketplaceSubjectMappingRow,
  binding: MarketplaceContractItemBindingWithClientRow,
  asOfIso: string,
  asOfNowIso: string
): Promise<ProcurementEvidenceInput> {
  const staleAfterMs = parseStaleAfterMs(binding.stale_after_ms);
  const resolved: MarketplaceResolvedEvidence = await readAsOfMarketplaceEvidence(
    conn,
    tenant,
    {
      connectionId: subject.connection_id,
      identityId: subject.external_identity_id,
      measure: binding.measure,
      asOfEffectiveAt: asOfIso,
      asOfNow: asOfNowIso,
      staleAfterMs,
    }
  );

  const obsIds: string[] = [];
  const evidenceRefs: string[] = [];
  if (resolved.observation) {
    obsIds.push(resolved.observation.observation_id);
    evidenceRefs.push(resolved.observation.source_evidence_ref);
  }
  const lastGood = mapObservationToLastGoodQuantity(
    resolved.lastGoodObservation ?? (resolved.effectiveStatus === 'present' || resolved.effectiveStatus === 'explicit_zero' ? resolved.observation : null),
    resolved.scopeHealth?.accountScope ?? null
  );

  const scopeIncompleteReasons = collectScopeIncompleteReasons(resolved.scopeHealth);
  const scopeIncomplete = scopeIncompleteReasons.length > 0;

  if (resolved.effectiveStatus === 'stale' || resolved.isStale) {
    return {
      status: 'stale',
      quantity: null,
      unit: resolved.observation?.unit ?? lastGood?.unit ?? null,
      observationIds: obsIds,
      evidenceRefs,
      stalenessReasons: [...resolved.stalenessReasons],
      incompleteCoverageReasons: scopeIncompleteReasons,
      lastGoodQuantity: lastGood,
    };
  }

  if (scopeIncomplete) {
    return {
      status: 'incomplete',
      quantity: null,
      unit: resolved.observation?.unit ?? lastGood?.unit ?? null,
      observationIds: obsIds,
      evidenceRefs,
      stalenessReasons: [...resolved.stalenessReasons],
      incompleteCoverageReasons: scopeIncompleteReasons,
      lastGoodQuantity: lastGood,
    };
  }

  if (resolved.effectiveStatus === 'present') {
    const qty =
      resolved.observation?.quantity_value != null
        ? normalizeNumeric20_6(String(resolved.observation.quantity_value), 'quantity', {
            allowNegative: false,
          })
        : null;
    return {
      status: qty !== null ? 'available' : 'missing',
      quantity: qty,
      unit: resolved.observation?.unit ?? null,
      observationIds: obsIds,
      evidenceRefs,
      stalenessReasons: [],
      incompleteCoverageReasons: [],
      lastGoodQuantity: lastGood,
    };
  }

  if (resolved.effectiveStatus === 'explicit_zero') {
    return {
      status: 'explicit_zero',
      quantity: '0.000000',
      unit: resolved.observation?.unit ?? binding.unit_of_measure,
      observationIds: obsIds,
      evidenceRefs,
      stalenessReasons: [],
      incompleteCoverageReasons: [],
      lastGoodQuantity: lastGood,
    };
  }

  const mappedStatus: MarketplaceQuantityEvidenceStatus =
    resolved.effectiveStatus === 'unsupported'
      ? 'unsupported'
      : resolved.effectiveStatus === 'removed'
        ? 'removed'
        : 'missing';

  return {
    status: mappedStatus,
    quantity: null,
    unit: resolved.observation?.unit ?? lastGood?.unit ?? null,
    observationIds: obsIds,
    evidenceRefs,
    stalenessReasons: [...resolved.stalenessReasons],
    incompleteCoverageReasons: [],
    lastGoodQuantity: lastGood,
  };
}

async function readPoolProcurementAndAssignmentEvidence(
  conn: Knex | Knex.Transaction,
  tenant: string,
  subject: MarketplaceSubjectMappingRow,
  binding: MarketplaceContractItemBindingWithClientRow,
  input: {
    periodStartIso: string;
    periodEndIso: string;
    asOfIso: string;
    asOfNowIso: string;
    fundingMeasures?: readonly string[];
  }
): Promise<{
  procurement: ProcurementEvidenceInput;
  assignment: AssignmentEvidenceInput;
}> {
  const staleAfterMs = parseStaleAfterMs(binding.stale_after_ms);
  const poolId = subject.subject_mapping_id;

  const [poolPeriod, clientPeriodViews] = await Promise.all([
    readPoolAllocationForPeriod(conn, tenant, {
      poolSubjectMappingId: poolId,
      periodStart: input.periodStartIso,
      periodEnd: input.periodEndIso,
      fundingMeasures: input.fundingMeasures,
    }),
    readClientPoolAllocationsForPeriod(conn, tenant, {
      clientId: binding.client_id,
      poolSubjectMappingId: poolId,
      periodStart: input.periodStartIso,
      periodEnd: input.periodEndIso,
      fundingMeasures: input.fundingMeasures,
    }),
  ]);

  const closingPoolSnap =
    poolPeriod.segments.length > 0
      ? poolPeriod.segments[poolPeriod.segments.length - 1].snapshot
      : null;
  const clientPeriod = clientPeriodViews[0] ?? null;
  const closingClientAlloc =
    clientPeriod && clientPeriod.segments.length > 0
      ? clientPeriod.segments[clientPeriod.segments.length - 1].allocation
      : null;

  // ── 1. Procurement evidence across pool funding subscriptions ────────────
  const procObsIds = new Set<string>();
  const procEvidenceRefs = new Set<string>();
  const procStalenessReasons = new Set<string>();
  const procIncompleteReasons = new Set<string>();
  let procLastGood: MarketplaceLastGoodQuantityEvidence | null = null;
  let anyFundingStale = false;
  let anyFundingIncomplete = false;

  if (closingPoolSnap && closingPoolSnap.fundingSubscriptions.length > 0) {
    // Batch-resolve actual observed measures for funding subscriptions so
    // custom-measure and multi-measure funding feeds never miss S3 health checks.
    const subIdentityIds = Array.from(
      new Set(closingPoolSnap.fundingSubscriptions.map((sub) => sub.externalIdentityId))
    );
    const subObsMeasureRows = (await marketplaceTables(conn, tenant)
      .observations()
      .where({ entity_family: 'subscription_term' })
      .whereIn('identity_id', subIdentityIds)
      .select('observation_id', 'connection_id', 'identity_id', 'measure')) as Array<{
      observation_id: string;
      connection_id: string;
      identity_id: string;
      measure: string;
    }>;

    const measureByObsId = new Map<string, string>();
    const measuresByConnIdentity = new Map<string, Set<string>>();
    for (const row of subObsMeasureRows) {
      measureByObsId.set(row.observation_id, row.measure);
      const key = `${row.connection_id}::${row.identity_id}`;
      const set = measuresByConnIdentity.get(key) ?? new Set<string>();
      set.add(row.measure);
      measuresByConnIdentity.set(key, set);
    }

    const connectionStatusCache = new Map<string, boolean>();
    const isConnectionInactive = async (connectionId: string): Promise<boolean> => {
      if (connectionStatusCache.has(connectionId)) {
        return connectionStatusCache.get(connectionId)!;
      }
      const connection = await getMarketplaceConnection(conn, tenant, connectionId);
      const inactive = connection !== null && connection.status !== 'active';
      connectionStatusCache.set(connectionId, inactive);
      return inactive;
    };

    const lastGoodByFundingLinkId = new Map<
      string,
      MarketplaceLastGoodQuantityEvidence
    >();

    for (const sub of closingPoolSnap.fundingSubscriptions) {
      if (sub.observationId) procObsIds.add(sub.observationId);
      if (sub.sourceEvidenceRef) procEvidenceRefs.add(sub.sourceEvidenceRef);

      const candidateMeasures = new Set<string>();
      if (sub.observationId) {
        const obsMeasure = measureByObsId.get(sub.observationId);
        if (obsMeasure) candidateMeasures.add(obsMeasure);
      }
      if (input.fundingMeasures && input.fundingMeasures.length > 0) {
        for (const m of input.fundingMeasures) {
          if (m.trim().length > 0) candidateMeasures.add(m.trim());
        }
      }
      if (binding.quantity_authority === 'procured') {
        candidateMeasures.add(binding.measure);
      }
      const observedMeasures = measuresByConnIdentity.get(
        `${sub.connectionId}::${sub.externalIdentityId}`
      );
      if (observedMeasures) {
        for (const m of observedMeasures) {
          candidateMeasures.add(m);
        }
      }
      if (candidateMeasures.size === 0) {
        candidateMeasures.add('purchased_seats');
      }

      const connectionInactive = await isConnectionInactive(sub.connectionId);
      if (connectionInactive) {
        anyFundingStale = true;
        procStalenessReasons.add('connection_inactive');
      }

      let bestSubLastGood: MarketplaceLastGoodQuantityEvidence | null = null;

      // Check S3 temporal health & last-good evidence across all candidate measures
      for (const measureToCheck of candidateMeasures) {
        const resolvedSub = await readAsOfMarketplaceEvidence(conn, tenant, {
          connectionId: sub.connectionId,
          identityId: sub.externalIdentityId,
          measure: measureToCheck,
          asOfEffectiveAt: input.asOfIso,
          asOfNow: input.asOfNowIso,
          staleAfterMs,
        });

        const subLastGood = mapObservationToLastGoodQuantity(
          resolvedSub.lastGoodObservation ??
            (resolvedSub.effectiveStatus === 'present' ||
            resolvedSub.effectiveStatus === 'explicit_zero'
              ? resolvedSub.observation
              : null),
          resolvedSub.scopeHealth?.accountScope ?? null
        );
        bestSubLastGood = pickPreferredLastGoodQuantityPure(
          bestSubLastGood,
          subLastGood,
          sub.observationId
        );

        if (resolvedSub.observation) {
          procObsIds.add(resolvedSub.observation.observation_id);
          procEvidenceRefs.add(resolvedSub.observation.source_evidence_ref);
        }

        const hasExplicitStaleObs =
          resolvedSub.effectiveStatus === 'stale' ||
          resolvedSub.observedStatus === 'stale';
        const hasCoverageStale =
          resolvedSub.scopeHealth !== null && resolvedSub.isStale;

        if (hasExplicitStaleObs || hasCoverageStale) {
          anyFundingStale = true;
          for (const r of resolvedSub.stalenessReasons) procStalenessReasons.add(r);
        }

        const subIncompleteReasons = collectScopeIncompleteReasons(
          resolvedSub.scopeHealth
        );
        if (subIncompleteReasons.length > 0) {
          anyFundingIncomplete = true;
          for (const r of subIncompleteReasons) procIncompleteReasons.add(r);
        }
      }

      if (bestSubLastGood) {
        lastGoodByFundingLinkId.set(sub.fundingLinkId, bestSubLastGood);
      }
    }

    procLastGood = aggregatePoolLastGoodQuantitiesPure(
      Array.from(lastGoodByFundingLinkId.values()),
      binding.unit_of_measure
    );
  }

  let procurementStatus: MarketplaceQuantityEvidenceStatus = 'missing';
  let procurementQuantity: string | null = null;
  let procurementKnownPartial: string | null = null;
  let procurementUnit: string | null = closingPoolSnap?.unit ?? subject.unit_of_measure ?? null;

  if (closingPoolSnap) {
    if (closingPoolSnap.fundingStatus === 'unit_mismatch') {
      procurementStatus = 'unit_mismatch';
    } else if (anyFundingStale) {
      procurementStatus = 'stale';
    } else if (anyFundingIncomplete || closingPoolSnap.fundingStatus === 'partial') {
      procurementStatus = 'incomplete';
      procurementKnownPartial = closingPoolSnap.knownFundedQuantity;
      if (closingPoolSnap.fundingStatus === 'partial') {
        procIncompleteReasons.add('partial_pool_funding');
      }
    } else if (closingPoolSnap.fundingStatus === 'available') {
      procurementStatus = 'available';
      procurementQuantity = closingPoolSnap.totalFundedQuantity;
    } else if (closingPoolSnap.fundingStatus === 'explicit_zero') {
      procurementStatus = 'explicit_zero';
      procurementQuantity = '0.000000';
    } else {
      procurementStatus = 'missing';
    }
  }

  const procurement: ProcurementEvidenceInput = {
    status: procurementStatus,
    quantity: procurementQuantity,
    unit: procurementUnit,
    knownPartialQuantity: procurementKnownPartial,
    observationIds: Array.from(procObsIds).sort(),
    evidenceRefs: Array.from(procEvidenceRefs).sort(),
    stalenessReasons: Array.from(procStalenessReasons).sort(),
    incompleteCoverageReasons: Array.from(procIncompleteReasons).sort(),
    lastGoodQuantity: procLastGood,
  };

  // ── 2. Consumption / assignment evidence for this client & pool ──────────
  const shareIds = new Set<string>();
  const assignObsIds = new Set<string>();
  const assignEvidenceRefs = new Set<string>();
  const clientConflictSubjectKeys = new Set<string>();
  const poolConflictSubjectKeys = new Set<string>();
  const conflictCandidateClientIds = new Set<string>();
  let anySegmentClientConflict = false;
  let anySegmentPoolConflict = false;
  let anySegmentPoolUnallocated = false;
  let anySegmentOverAllocated = false;
  let totalPoolSharesAcrossPeriod = 0;

  for (const seg of poolPeriod.segments) {
    const snap = seg.snapshot;
    if (snap.isOverAllocated) anySegmentOverAllocated = true;
    if (snap.hasConflicts) anySegmentPoolConflict = true;
    if (snap.hasUnallocated) anySegmentPoolUnallocated = true;
    totalPoolSharesAcrossPeriod += snap.totalAssignedSubjectCount;

    for (const share of snap.conflicting.shares) {
      poolConflictSubjectKeys.add(share.allocationSubjectKey);
      shareIds.add(share.allocationShareId);
      if (share.sourceObservationId) assignObsIds.add(share.sourceObservationId);
      if (share.sourceEvidenceRef) assignEvidenceRefs.add(share.sourceEvidenceRef);
      if (share.candidateClientIds.includes(binding.client_id)) {
        anySegmentClientConflict = true;
        clientConflictSubjectKeys.add(share.allocationSubjectKey);
        for (const candId of share.candidateClientIds) {
          conflictCandidateClientIds.add(candId);
        }
      }
    }
  }

  if (clientPeriod) {
    for (const seg of clientPeriod.segments) {
      if (seg.allocation.hasHeldConflictsForClient) {
        anySegmentClientConflict = true;
        for (const k of seg.allocation.heldConflictSubjectKeys) {
          clientConflictSubjectKeys.add(k);
        }
      }
      for (const share of seg.allocation.shares) {
        shareIds.add(share.allocationShareId);
        if (share.sourceObservationId) assignObsIds.add(share.sourceObservationId);
        if (share.sourceEvidenceRef) assignEvidenceRefs.add(share.sourceEvidenceRef);
      }
    }
  }

  // Also consult S3 temporal evidence/health for the pool identity itself
  const poolObsResolved = await readAsOfMarketplaceEvidence(conn, tenant, {
    connectionId: subject.connection_id,
    identityId: subject.external_identity_id,
    measure: binding.measure,
    asOfEffectiveAt: input.asOfIso,
    asOfNow: input.asOfNowIso,
    staleAfterMs,
  });

  if (poolObsResolved.observation) {
    assignObsIds.add(poolObsResolved.observation.observation_id);
    assignEvidenceRefs.add(poolObsResolved.observation.source_evidence_ref);
  }

  const assignLastGood = mapObservationToLastGoodQuantity(
    poolObsResolved.lastGoodObservation ??
      (poolObsResolved.effectiveStatus === 'present' ||
      poolObsResolved.effectiveStatus === 'explicit_zero'
        ? poolObsResolved.observation
        : null),
    poolObsResolved.scopeHealth?.accountScope ?? null
  );

  const poolConn = await getMarketplaceConnection(conn, tenant, subject.connection_id);
  const poolConnInactive = poolConn !== null && poolConn.status !== 'active';

  const assignStalenessReasons = new Set<string>(poolObsResolved.stalenessReasons);
  if (poolConnInactive) assignStalenessReasons.add('connection_inactive');

  const assignIncompleteReasons = new Set<string>(
    collectScopeIncompleteReasons(poolObsResolved.scopeHealth)
  );
  const poolScopeIncomplete = assignIncompleteReasons.size > 0;

  const poolExplicitStale =
    poolObsResolved.effectiveStatus === 'stale' ||
    poolObsResolved.observedStatus === 'stale';
  const poolCoverageStale =
    poolObsResolved.scopeHealth !== null && poolObsResolved.isStale;

  let assignmentStatus: MarketplaceQuantityEvidenceStatus;
  let clientAllocatedQuantity: string | null = null;
  const assignmentUnit =
    closingClientAlloc?.unit ??
    closingPoolSnap?.unit ??
    poolObsResolved.observation?.unit ??
    subject.unit_of_measure ??
    null;

  if (poolExplicitStale || poolCoverageStale || poolConnInactive) {
    assignmentStatus = 'stale';
  } else if (poolScopeIncomplete) {
    assignmentStatus = 'incomplete';
  } else if (
    poolObsResolved.observedStatus === 'unsupported' &&
    totalPoolSharesAcrossPeriod === 0
  ) {
    assignmentStatus = 'unsupported';
  } else if (
    poolObsResolved.observedStatus === 'removed' &&
    totalPoolSharesAcrossPeriod === 0
  ) {
    assignmentStatus = 'removed';
  } else if (
    poolObsResolved.observedStatus === 'missing' &&
    totalPoolSharesAcrossPeriod === 0
  ) {
    assignmentStatus = 'missing';
  } else if (totalPoolSharesAcrossPeriod > 0) {
    const allocated = closingClientAlloc?.allocatedQuantity ?? '0.000000';
    clientAllocatedQuantity = allocated;
    assignmentStatus =
      decimal6ToScaledBigInt(allocated) > 0n || anySegmentClientConflict
        ? 'available'
        : 'explicit_zero';
  } else if (poolObsResolved.effectiveStatus === 'explicit_zero') {
    assignmentStatus = 'explicit_zero';
    clientAllocatedQuantity = '0.000000';
  } else if (
    poolObsResolved.effectiveStatus === 'present' &&
    poolObsResolved.observation?.quantity_value != null
  ) {
    // Pool observation exists without S5 per-client shares -> unattributed unless zero
    const obsScaled = decimal6ToScaledBigInt(
      String(poolObsResolved.observation.quantity_value)
    );
    if (obsScaled === 0n) {
      assignmentStatus = 'explicit_zero';
      clientAllocatedQuantity = '0.000000';
    } else {
      assignmentStatus = 'missing';
    }
  } else {
    assignmentStatus = 'missing';
  }

  const assignment: AssignmentEvidenceInput = {
    status: assignmentStatus,
    clientAllocatedQuantity,
    poolTotalAssignedQuantity: closingPoolSnap?.totalAssignedQuantity ?? null,
    poolResidualQuantity: closingPoolSnap?.residualQuantity ?? null,
    poolOverAllocatedQuantity: closingPoolSnap?.overAllocatedQuantity ?? null,
    poolUnallocatedQuantity: closingPoolSnap?.unallocated.totalQuantity ?? null,
    poolConflictingQuantity: closingPoolSnap?.conflicting.totalQuantity ?? null,
    clientHeldConflictQuantity:
      closingClientAlloc?.heldConflictQuantityForClient ?? null,
    clientHeldConflictSubjectKeys: Array.from(clientConflictSubjectKeys).sort(),
    poolConflictingSubjectKeys: Array.from(poolConflictSubjectKeys).sort(),
    conflictingCandidateClientIds: Array.from(conflictCandidateClientIds).sort(),
    isOverAllocated: anySegmentOverAllocated,
    hasClientHeldConflicts: anySegmentClientConflict,
    hasPoolConflicts: anySegmentPoolConflict,
    hasPoolUnallocated: anySegmentPoolUnallocated,
    unit: assignmentUnit,
    shareIds: Array.from(shareIds).sort(),
    observationIds: Array.from(assignObsIds).sort(),
    evidenceRefs: Array.from(assignEvidenceRefs).sort(),
    stalenessReasons: Array.from(assignStalenessReasons).sort(),
    incompleteCoverageReasons: Array.from(assignIncompleteReasons).sort(),
    lastGoodQuantity: assignLastGood,
  };

  return { procurement, assignment };
}

// ── Read-Only S4 / S6 Pricing & Cost Evidence Reader ─────────────────────────

async function findLastGoodPriceEvidence(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    serviceId: string;
    clientContractId: string;
    contractLineId: string;
    supplierOfferId: string | null;
    asOfIso: string;
  }
): Promise<MarketplaceLastGoodPriceEvidence | null> {
  // 1. Prefer the most recent persisted S6 pricing decision for this contract item
  const decisions = await listPricingDecisions(conn, tenant, {
    scopeKind: 'contract_item',
    serviceId: input.serviceId,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
  });
  if (decisions.length > 0) {
    const latest = decisions[decisions.length - 1];
    return {
      decisionId: latest.decision_id,
      costEntryId: latest.cost_entry_id,
      supplierOfferId: latest.supplier_offer_id,
      unitCost: latest.unit_cost != null ? String(latest.unit_cost) : null,
      computedUnitPrice: String(latest.computed_unit_price),
      sellUnitRateMinorUnits: Number(latest.sell_unit_rate_minor_units),
      currencyCode: latest.currency_code,
      unit: latest.unit_of_measure,
      effectiveStart: toOptionalIso(latest.cost_effective_start),
      observedAt: toOptionalIso(latest.cost_observed_at ?? latest.evaluation_as_of),
      evidenceRef: latest.cost_evidence_ref,
      sourceKind: latest.cost_source_kind,
      finality: latest.cost_finality,
    };
  }

  // 2. Fall back to the most recent prior cost entry on the selected offer (if any)
  if (input.supplierOfferId) {
    const entries = await listOfferCostEntries(conn, tenant, {
      supplierOfferId: input.supplierOfferId,
      entryKind: 'unit_cost',
    });
    const asOfMs = parseContractBindingTimestampMs(input.asOfIso, 'asOf').ms;
    const prior = entries
      .filter((entry) => {
        const startMs = parseContractBindingTimestampMs(
          entry.effective_start,
          'effective_start'
        ).ms;
        return startMs <= asOfMs;
      })
      .sort((a, b) => {
        const aStart = parseContractBindingTimestampMs(a.effective_start, 'effective_start').ms;
        const bStart = parseContractBindingTimestampMs(b.effective_start, 'effective_start').ms;
        if (aStart !== bStart) return bStart - aStart;
        const aObs = parseContractBindingTimestampMs(a.observed_at, 'observed_at').ms;
        const bObs = parseContractBindingTimestampMs(b.observed_at, 'observed_at').ms;
        return bObs - aObs;
      })[0];

    if (prior) {
      return mapCostRowToLastGoodPrice(prior);
    }
  }

  return null;
}

async function readPricingEvidenceForBinding(
  conn: Knex | Knex.Transaction,
  tenant: string,
  binding: MarketplaceContractItemBindingWithClientRow,
  input: {
    asOfIso: string;
    asOfNowIso: string;
    periodStartDate: string;
    periodEndDate: string;
    targetCurrencyCode?: string;
  }
): Promise<PricingEvidenceInput> {
  const effectivePricing = await resolveEffectivePricingAssignment(conn, tenant, {
    scopeKind: 'contract_item',
    serviceId: binding.service_id,
    clientContractId: binding.client_contract_id,
    contractLineId: binding.contract_line_id,
    configId: binding.config_id,
    asOf: input.asOfIso,
  });

  const assignment = effectivePricing.assignment;
  const policy = effectivePricing.policy;
  const policyVersion = effectivePricing.policyVersion;
  const resolvedPricingMode =
    assignment?.pricing_override_mode === 'fixed_rate'
      ? 'fixed_rate'
      : policyVersion?.pricing_mode ?? 'catalog_price';
  const resolvedOfferId =
    binding.supplier_offer_id ??
    assignment?.supplier_offer_id ??
    effectivePricing.inheritedProductAssignment?.supplier_offer_id ??
    null;

  const isDerivedPricing =
    resolvedPricingMode === 'markup' || resolvedPricingMode === 'target_margin';

  if (!isDerivedPricing) {
    // Non-derived pricing (fixed_rate, contract_item_fixed, catalog_price, or catalog_default).
    // For `cost_only` bindings that explicitly link a supplierOfferId, still inspect offer cost
    // so reconciliation can surface missing/ambiguous wholesale cost without ever holding billing.
    if (binding.quantity_authority === 'cost_only' && resolvedOfferId !== null) {
      const costRes = await resolveEffectiveOfferCost(conn, tenant, {
        supplierOfferId: resolvedOfferId,
        asOf: input.asOfIso,
        currencyCode: input.targetCurrencyCode,
        unit: binding.unit_of_measure,
        entryKind: 'unit_cost',
        sourceAuthorityOverride: binding.cost_authority_policy ?? undefined,
      });

      if (costRes.status === 'resolved' && costRes.effectiveCost) {
        return {
          isDerivedPricing: false,
          pricingMode: resolvedPricingMode,
          precedenceSource: effectivePricing.precedenceSource,
          assignmentId: assignment?.assignment_id ?? null,
          policyId: policy?.policy_id ?? null,
          policyVersionId: policyVersion?.policy_version_id ?? null,
          decisionId: null,
          supplierOfferId: resolvedOfferId,
          status: 'fixed_or_agreed',
          reasonDetail: null,
          unitCost:
            costRes.effectiveCost.unit_cost != null
              ? String(costRes.effectiveCost.unit_cost)
              : null,
          computedUnitPrice: null,
          sellUnitRateMinorUnits: null,
          currencyCode: costRes.effectiveCost.currency_code,
          unit: costRes.effectiveCost.unit,
          stalenessReasons: [],
          lastGoodPrice: mapCostRowToLastGoodPrice(costRes.effectiveCost),
        };
      }

      const lastGood = await findLastGoodPriceEvidence(conn, tenant, {
        serviceId: binding.service_id,
        clientContractId: binding.client_contract_id,
        contractLineId: binding.contract_line_id,
        supplierOfferId: resolvedOfferId,
        asOfIso: input.asOfIso,
      });

      const status: MarketplacePriceEvidenceStatus =
        costRes.status === 'currency_conflict'
          ? 'currency_mismatch'
          : costRes.status === 'authority_conflict'
            ? 'ambiguous_cost_basis'
            : 'missing_price_evidence';

      return {
        isDerivedPricing: false,
        pricingMode: resolvedPricingMode,
        precedenceSource: effectivePricing.precedenceSource,
        assignmentId: assignment?.assignment_id ?? null,
        policyId: policy?.policy_id ?? null,
        policyVersionId: policyVersion?.policy_version_id ?? null,
        decisionId: null,
        supplierOfferId: resolvedOfferId,
        status,
        reasonDetail:
          costRes.reason ??
          `Wholesale cost evidence for cost_only offer "${resolvedOfferId}" is unavailable (status="${costRes.status}").`,
        unitCost: null,
        computedUnitPrice: null,
        sellUnitRateMinorUnits: null,
        currencyCode: input.targetCurrencyCode ?? null,
        unit: binding.unit_of_measure,
        stalenessReasons: [],
        lastGoodPrice: lastGood,
      };
    }

    return {
      isDerivedPricing: false,
      pricingMode: resolvedPricingMode,
      precedenceSource: effectivePricing.precedenceSource,
      assignmentId: assignment?.assignment_id ?? null,
      policyId: policy?.policy_id ?? null,
      policyVersionId: policyVersion?.policy_version_id ?? null,
      decisionId: null,
      supplierOfferId: resolvedOfferId,
      status: 'fixed_or_agreed',
      reasonDetail: null,
      unitCost: null,
      computedUnitPrice: null,
      sellUnitRateMinorUnits: null,
      currencyCode: input.targetCurrencyCode ?? null,
      unit: binding.unit_of_measure,
      stalenessReasons: [],
      lastGoodPrice: null,
    };
  }

  // Derived pricing (`markup` | `target_margin`): evaluate in strictly read-only mode (`persist: false`)
  try {
    const evalResult = await evaluateMarketplacePricing(conn, tenant, {
      scopeKind: 'contract_item',
      serviceId: binding.service_id,
      clientContractId: binding.client_contract_id,
      contractLineId: binding.contract_line_id,
      configId: binding.config_id,
      supplierOfferId: binding.supplier_offer_id ?? undefined,
      costAuthorityOverride: binding.cost_authority_policy ?? undefined,
      expectedUnitOfMeasure: binding.unit_of_measure,
      targetCurrencyCode: input.targetCurrencyCode,
      asOf: input.asOfIso,
      schedule: {
        servicePeriodBoundaries: buildPricingServicePeriodBoundaries(
          input.periodStartDate,
          input.periodEndDate,
          toPlainDateString(input.asOfIso)
        ),
      },
      persist: false,
    });

    const costEntry = evalResult.costBasis?.costEntry ?? null;
    const computation = evalResult.computation;
    const lastGoodPrice: MarketplaceLastGoodPriceEvidence = {
      decisionId: evalResult.decision?.decision_id ?? null,
      costEntryId: costEntry?.cost_entry_id ?? null,
      supplierOfferId: evalResult.costBasis?.offer.supplier_offer_id ?? resolvedOfferId,
      unitCost: costEntry?.unit_cost != null ? String(costEntry.unit_cost) : null,
      computedUnitPrice: computation?.computedUnitPrice ?? null,
      sellUnitRateMinorUnits: computation?.sellUnitRateMinorUnits ?? null,
      currencyCode: computation?.currencyCode ?? costEntry?.currency_code ?? null,
      unit: computation?.unitOfMeasure ?? costEntry?.unit ?? null,
      effectiveStart: toOptionalIso(costEntry?.effective_start),
      observedAt: toOptionalIso(costEntry?.observed_at),
      evidenceRef: costEntry?.source_evidence_ref ?? null,
      sourceKind: costEntry?.source_kind ?? null,
      finality: costEntry?.finality ?? null,
    };

    // Check optional per-binding staleness threshold against cost entry's observed_at
    const staleAfterMs = parseStaleAfterMs(binding.stale_after_ms);
    if (staleAfterMs !== undefined && costEntry?.observed_at) {
      const obsMs = parseContractBindingTimestampMs(
        costEntry.observed_at,
        'costEntry.observed_at'
      ).ms;
      const nowMs = parseContractBindingTimestampMs(input.asOfNowIso, 'asOfNow').ms;
      if (nowMs - obsMs > staleAfterMs) {
        return {
          isDerivedPricing: true,
          pricingMode: evalResult.pricingMode,
          precedenceSource: evalResult.precedenceSource,
          assignmentId: assignment?.assignment_id ?? null,
          policyId: policy?.policy_id ?? null,
          policyVersionId: policyVersion?.policy_version_id ?? null,
          decisionId: null,
          supplierOfferId: lastGoodPrice.supplierOfferId,
          status: 'stale_price_evidence',
          reasonDetail: `Wholesale cost entry "${costEntry.cost_entry_id}" exceeded binding staleAfterMs (${staleAfterMs}ms).`,
          unitCost: null,
          computedUnitPrice: null,
          sellUnitRateMinorUnits: null,
          currencyCode: lastGoodPrice.currencyCode,
          unit: lastGoodPrice.unit,
          stalenessReasons: ['stale_window_exceeded'],
          lastGoodPrice,
        };
      }
    }

    return {
      isDerivedPricing: true,
      pricingMode: evalResult.pricingMode,
      precedenceSource: evalResult.precedenceSource,
      assignmentId: assignment?.assignment_id ?? null,
      policyId: policy?.policy_id ?? null,
      policyVersionId: policyVersion?.policy_version_id ?? null,
      decisionId: evalResult.decision?.decision_id ?? null,
      supplierOfferId: lastGoodPrice.supplierOfferId,
      status: 'resolved_derived',
      reasonDetail: null,
      unitCost: lastGoodPrice.unitCost,
      computedUnitPrice: lastGoodPrice.computedUnitPrice,
      sellUnitRateMinorUnits: lastGoodPrice.sellUnitRateMinorUnits,
      currencyCode: lastGoodPrice.currencyCode,
      unit: lastGoodPrice.unit,
      stalenessReasons: [],
      lastGoodPrice,
    };
  } catch (error) {
    if (error instanceof MarketplacePricingError) {
      let status: MarketplacePriceEvidenceStatus = 'missing_price_evidence';
      if (error.code === 'currency_mismatch') {
        status = 'currency_mismatch';
      } else if (
        error.code === 'ambiguous_cost_basis' ||
        error.code === 'ambiguous_cost_authority' ||
        error.code === 'cost_basis_conflict'
      ) {
        status = 'ambiguous_cost_basis';
      } else if (error.code === 'unit_mismatch') {
        status = 'unit_mismatch';
      }

      const lastGood = await findLastGoodPriceEvidence(conn, tenant, {
        serviceId: binding.service_id,
        clientContractId: binding.client_contract_id,
        contractLineId: binding.contract_line_id,
        supplierOfferId: resolvedOfferId,
        asOfIso: input.asOfIso,
      });

      return {
        isDerivedPricing: true,
        pricingMode: resolvedPricingMode,
        precedenceSource: effectivePricing.precedenceSource,
        assignmentId: assignment?.assignment_id ?? null,
        policyId: policy?.policy_id ?? null,
        policyVersionId: policyVersion?.policy_version_id ?? null,
        decisionId: lastGood?.decisionId ?? null,
        supplierOfferId: resolvedOfferId,
        status,
        reasonDetail: error.message,
        unitCost: null,
        computedUnitPrice: null,
        sellUnitRateMinorUnits: null,
        currencyCode: input.targetCurrencyCode ?? lastGood?.currencyCode ?? null,
        unit: binding.unit_of_measure,
        stalenessReasons: [],
        lastGoodPrice: lastGood,
      };
    }
    throw error;
  }
}

// ── Internal Single-Binding Evaluator ────────────────────────────────────────

async function evaluateResolvedBindingForPeriod(
  conn: Knex | Knex.Transaction,
  tenant: string,
  binding: MarketplaceContractItemBindingWithClientRow,
  overlappingBindingIds: readonly string[],
  context: {
    periodStartIso: string;
    periodEndIso: string;
    periodStartDate: string;
    periodEndDate: string;
    asOfIso: string;
    asOfNowIso: string;
    fundingMeasures?: readonly string[];
    targetCurrencyCode?: string;
  }
): Promise<MarketplaceContractItemReconciliationResult> {
  let procurement: ProcurementEvidenceInput = emptyProcurementEvidence();
  let assignment: AssignmentEvidenceInput = emptyAssignmentEvidence();

  if (binding.subject_mapping_id !== null) {
    const subject =
      (await marketplaceCatalogTables(conn, tenant)
        .subjectMappings()
        .where({ subject_mapping_id: binding.subject_mapping_id })
        .first()) ?? null;
    if (!subject || subject.mapping_status !== 'mapped') {
      if (binding.quantity_authority === 'procured') {
        procurement = emptyProcurementEvidence('missing');
      } else if (binding.quantity_authority === 'assigned') {
        assignment = emptyAssignmentEvidence('missing');
      }
    } else if (subject.subject_family === 'pool') {
      const poolEvidence = await readPoolProcurementAndAssignmentEvidence(
        conn,
        tenant,
        subject,
        binding,
        {
          periodStartIso: context.periodStartIso,
          periodEndIso: context.periodEndIso,
          asOfIso: context.asOfIso,
          asOfNowIso: context.asOfNowIso,
          fundingMeasures: context.fundingMeasures,
        }
      );
      procurement = poolEvidence.procurement;
      assignment = poolEvidence.assignment;
    } else if (subject.subject_family === 'subscription_term') {
      procurement = await readSubscriptionEvidence(
        conn,
        tenant,
        subject,
        binding,
        context.asOfIso,
        context.asOfNowIso
      );
      assignment = emptyAssignmentEvidence('not_applicable');
    }
  } else {
    if (binding.quantity_authority === 'procured') {
      procurement = emptyProcurementEvidence('missing');
    } else if (binding.quantity_authority === 'assigned') {
      assignment = emptyAssignmentEvidence('missing');
    }
  }

  const [contracted, billed, pricing] = await Promise.all([
    readContractedQuantityForPeriod(conn, tenant, {
      clientContractId: binding.client_contract_id,
      contractLineId: binding.contract_line_id,
      serviceId: binding.service_id,
      configId: binding.config_id,
      periodStartDate: context.periodStartDate,
    }),
    readBilledQuantityForPeriod(conn, tenant, {
      clientId: binding.client_id,
      clientContractId: binding.client_contract_id,
      contractLineId: binding.contract_line_id,
      serviceId: binding.service_id,
      configId: binding.config_id,
      periodStartDate: context.periodStartDate,
      periodEndDate: context.periodEndDate,
    }),
    readPricingEvidenceForBinding(conn, tenant, binding, {
      asOfIso: context.asOfIso,
      asOfNowIso: context.asOfNowIso,
      periodStartDate: context.periodStartDate,
      periodEndDate: context.periodEndDate,
      targetCurrencyCode: context.targetCurrencyCode,
    }),
  ]);

  return evaluateContractItemReconciliationPure({
    tenant,
    clientId: binding.client_id,
    binding: {
      bindingId: binding.binding_id,
      clientContractId: binding.client_contract_id,
      contractLineId: binding.contract_line_id,
      serviceId: binding.service_id,
      configId: binding.config_id,
      subjectMappingId: binding.subject_mapping_id,
      supplierOfferId: binding.supplier_offer_id,
      quantityAuthority: binding.quantity_authority,
      measure: binding.measure,
      unitOfMeasure: binding.unit_of_measure,
    },
    periodStart: context.periodStartIso,
    periodEnd: context.periodEndIso,
    overlappingBindingIds,
    procurement,
    assignment,
    contracted,
    billed,
    pricing,
  });
}

function buildPeriodEvaluationContext(input: {
  periodStart: Date | string;
  periodEnd: Date | string;
  asOf?: Date | string;
  asOfNow?: Date | string;
  fundingMeasures?: readonly string[];
  targetCurrencyCode?: string;
}): {
  periodStartIso: string;
  periodEndIso: string;
  periodStartDate: string;
  periodEndDate: string;
  asOfIso: string;
  asOfNowIso: string;
  fundingMeasures?: readonly string[];
  targetCurrencyCode?: string;
} {
  const period = assertContractBindingInterval(
    input.periodStart,
    input.periodEnd,
    'periodStart',
    'periodEnd'
  );
  const asOfIso =
    input.asOf != null
      ? parseContractBindingTimestampMs(input.asOf, 'asOf').iso
      : new Date(period.endMs! - 1).toISOString();
  const asOfNowIso =
    input.asOfNow != null
      ? parseContractBindingTimestampMs(input.asOfNow, 'asOfNow').iso
      : asOfIso;

  return {
    periodStartIso: period.startIso,
    periodEndIso: period.endIso!,
    periodStartDate: toPlainDateString(period.startIso),
    periodEndDate: toPlainDateString(period.endIso!),
    asOfIso,
    asOfNowIso,
    fundingMeasures: input.fundingMeasures,
    targetCurrencyCode: input.targetCurrencyCode,
  };
}

// ── Public DB-Backed Reconciliation & Hold Gate Services ─────────────────────

/**
 * Reconcile a single contract-item binding over `[periodStart, periodEnd)` in
 * strictly read-only mode (F021, F024).
 */
export async function reconcileContractItemBindingForPeriod(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReconcileContractItemBindingInput
): Promise<MarketplaceContractItemReconciliationResult> {
  const bindingId = assertContractBindingNonEmptyString(input.bindingId, 'bindingId');
  const context = buildPeriodEvaluationContext(input);

  const bindingRow = await getContractItemBinding(conn, tenant, bindingId);
  if (!bindingRow) {
    throw new MarketplaceContractBindingError(
      'binding_not_found',
      `Contract-item binding "${bindingId}" was not found in tenant.`
    );
  }

  const clientContract = await tenantDb(conn, tenant)
    .table('client_contracts')
    .where({ client_contract_id: bindingRow.client_contract_id })
    .select('client_id', 'contract_id')
    .first();

  if (!clientContract) {
    throw new MarketplaceContractBindingError(
      'invalid_contract_item',
      `Client contract "${bindingRow.client_contract_id}" for binding "${bindingId}" was not found in tenant.`
    );
  }

  const bindingWithClient: MarketplaceContractItemBindingWithClientRow = {
    ...bindingRow,
    client_id: clientContract.client_id,
    contract_id: clientContract.contract_id,
  };

  // Defensively check for any overlapping active bindings in the same item+measure
  // scope during this period (omitting `configId` so mixed line+service-wide
  // `config_id IS NULL` and config-specific `config_id = <uuid>` overlaps are caught).
  const effectiveInScope = await resolveEffectiveContractItemBindings(conn, tenant, {
    clientContractId: bindingRow.client_contract_id,
    contractLineId: bindingRow.contract_line_id,
    serviceId: bindingRow.service_id,
    measure: bindingRow.measure,
    periodStart: context.periodStartIso,
    periodEnd: context.periodEndIso,
  });

  const overlappingIds =
    effectiveInScope.overlappingBindingIdsByBindingId.get(bindingId) ?? [];

  return evaluateResolvedBindingForPeriod(
    conn,
    tenant,
    bindingWithClient,
    overlappingIds,
    context
  );
}

/**
 * Reconcile all active marketplace contract-item bindings for a client over
 * `[periodStart, periodEnd)` in strictly read-only mode (F021, F024).
 */
export async function reconcileClientBindingsForPeriod(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReconcileClientBindingsInput
): Promise<ClientPeriodReconciliationSummary> {
  const clientId = assertContractBindingNonEmptyString(input.clientId, 'clientId');
  const context = buildPeriodEvaluationContext(input);

  const resolved = await resolveEffectiveContractItemBindings(conn, tenant, {
    clientId,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    serviceId: input.serviceId,
    periodStart: context.periodStartIso,
    periodEnd: context.periodEndIso,
  });

  if (resolved.bindings.length === 0) {
    return {
      tenant,
      clientId,
      periodStart: context.periodStartIso,
      periodEnd: context.periodEndIso,
      bindingCount: 0,
      heldCount: 0,
      actionableCount: 0,
      expectedUnusedCapacityCount: 0,
      inSyncCount: 0,
      results: [],
      holds: [],
    };
  }

  const results: MarketplaceContractItemReconciliationResult[] = [];
  for (const binding of resolved.bindings) {
    const overlappingIds =
      resolved.overlappingBindingIdsByBindingId.get(binding.binding_id) ?? [];
    results.push(
      await evaluateResolvedBindingForPeriod(
        conn,
        tenant,
        binding,
        overlappingIds,
        context
      )
    );
  }

  const holds = results.map((r) => r.holdDecision);
  const heldCount = holds.filter((h) => h.isHeld).length;
  const actionableCount = results.filter(
    (r) => r.outcomeCategory === 'actionable_variance'
  ).length;
  const expectedUnusedCapacityCount = results.filter(
    (r) => r.outcomeCategory === 'expected_unused_capacity'
  ).length;
  const inSyncCount = results.filter((r) => r.outcomeCategory === 'in_sync').length;

  return {
    tenant,
    clientId,
    periodStart: context.periodStartIso,
    periodEnd: context.periodEndIso,
    bindingCount: results.length,
    heldCount,
    actionableCount,
    expectedUnusedCapacityCount,
    inSyncCount,
    results,
    holds,
  };
}

/**
 * Evaluate the dependent-only billing hold decision for a single contract-item
 * binding over `[periodStart, periodEnd)` (F024).
 */
export async function evaluateContractItemBillingHold(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReconcileContractItemBindingInput
): Promise<MarketplaceContractItemBillingHold> {
  const result = await reconcileContractItemBindingForPeriod(conn, tenant, input);
  return result.holdDecision;
}

/**
 * Evaluate dependent-only billing holds for all active marketplace bindings of a
 * client over `[periodStart, periodEnd)` (F024).
 *
 * Fast path: if the client has zero active bindings overlapping the period,
 * returns immediately without running procurement, allocation, or pricing queries.
 */
export async function evaluateClientBillingHoldsForPeriod(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: EvaluateClientBillingHoldsInput
): Promise<ClientBillingHoldsResult> {
  const summary = await reconcileClientBindingsForPeriod(conn, tenant, input);
  const heldBindings = summary.holds.filter((h) => h.isHeld);
  return {
    tenant,
    clientId: summary.clientId,
    periodStart: summary.periodStart,
    periodEnd: summary.periodEnd,
    bindingCount: summary.bindingCount,
    heldCount: heldBindings.length,
    holds: summary.holds,
    heldBindings,
  };
}
