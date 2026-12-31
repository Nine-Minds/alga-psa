/**
 * Tenant-scoped, read-only PostgreSQL query service for marketplace
 * profitability dated cost & allocation reads by client, contract, or pool
 * (plan pl-1c2265e9, slice S13, feature F028).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 * Dark slice: strictly read-only. NEVER mutates billing, contract, catalogue,
 * mapping, pool, or issue tables. Every database query flows through
 * `tenantDb(conn, tenant)`.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  decimal6ToScaledBigInt,
  normalizeNumeric20_6,
  resolveCostCandidatesPure,
  scaledBigIntToDecimal6,
  type MarketplaceCostSourceKind,
} from './catalogMappingContracts';
import {
  MARKETPLACE_CATALOG_TABLES,
  getSupplierOffer,
  listAccountMappings,
  listOfferCostEntries,
  listSupplierOffersForProduct,
  type MarketplaceOfferCostRow,
  type MarketplaceSubjectMappingRow,
  type MarketplaceSupplierOfferRow,
} from './catalogMappingRepository';
import {
  MARKETPLACE_TABLES,
  type MarketplaceExternalIdentityRow,
  type MarketplaceObservationRow,
} from './evidenceRepository';
import {
  areUnitsCompatible,
  evaluatePoolAllocationAsOfPure,
  evaluatePoolAllocationForPeriodPure,
  normalizeUnitOfMeasure,
  resolveSubscriptionCapacityAtPure,
  type PoolAllocationAsOfView,
  type PoolAllocationShareRecord,
  type PoolFundingLinkInput,
  type PoolFundingSubscriptionSnapshot,
  type PoolMetadataRef,
} from './poolAllocationContracts';
import {
  MARKETPLACE_POOL_ALLOCATION_TABLES,
  listPoolFundingLinks,
  mapShareRowToRecord,
  type MarketplacePoolAllocationShareRow,
  type MarketplacePoolFundingLinkRow,
} from './poolAllocationRepository';
import {
  listContractItemBindings,
  type MarketplaceContractItemBindingWithClientRow,
} from './contractBindingRepository';
import {
  MarketplaceProfitabilityError,
  allocateAmountProportionallyPure,
  assertProfitabilityCurrencyCode,
  assertProfitabilityNonEmptyString,
  buildProfitabilityReadResultPure,
  computeCoveredEstimatedTotalMicro,
  evaluateStatementVarianceFlagsPure,
  getCostEntryWindowMs,
  multiplyMicroUnits,
  normalizeProfitabilityScope,
  normalizeProfitabilityTimeWindow,
  parseProfitabilityTimestampMs,
  reconcileOfferCostEntriesPure,
  resolveStatementTotalMicro,
  scaleMicroUnitsByRatio,
  type MarketplacePoolResidualSummary,
  type MarketplaceProfitabilityCostLine,
  type MarketplaceProfitabilityReadResult,
  type MarketplaceProfitabilityReviewFlag,
  type MarketplaceProfitabilityScope,
  type MarketplaceReplacedEstimateRecord,
  type NormalizedProfitabilityTimeWindow,
  type ProportionalAllocationBucketInput,
  type ReadMarketplaceProfitabilityCostsInput,
  type ReadMarketplaceProfitabilityOptions,
} from './profitabilityContracts';

// ── Public Ergonomic Wrapper Inputs ──────────────────────────────────────────

export interface ReadProfitabilityCostsByClientInput
  extends ReadMarketplaceProfitabilityOptions {
  readonly clientId: string;
}

export interface ReadProfitabilityCostsByContractInput
  extends ReadMarketplaceProfitabilityOptions {
  readonly clientContractId: string;
  readonly contractLineId?: string;
  readonly serviceId?: string;
  readonly configId?: string | null;
}

export interface ReadProfitabilityCostsByPoolInput
  extends ReadMarketplaceProfitabilityOptions {
  readonly poolSubjectMappingId: string;
}

// ── Internal Accumulator & Segment Types ─────────────────────────────────────

interface ProfitabilityAccumulator {
  lines: MarketplaceProfitabilityCostLine[];
  replacedEstimates: MarketplaceReplacedEstimateRecord[];
  replacedEstimateComputedAmounts: Map<string, bigint>;
  poolResiduals: MarketplacePoolResidualSummary[];
  seenPoolResidualKeys: Set<string>;
  reviewFlags: MarketplaceProfitabilityReviewFlag[];
}

interface PoolWindowSegment {
  readonly windowStart: string;
  readonly windowEnd: string | null;
  readonly startMs: number;
  readonly endMs: number | null;
  readonly durationWeight: bigint;
  readonly totalPeriodWeight: bigint;
  readonly snapshot: PoolAllocationAsOfView;
}

interface LoadedPoolProfitabilityContext {
  readonly pool: MarketplaceSubjectMappingRow & { service_id: string };
  readonly poolRef: PoolMetadataRef;
  readonly fundingLinks: readonly PoolFundingLinkInput[];
  readonly segments: readonly PoolWindowSegment[];
  readonly distinctOfferIds: readonly string[];
  readonly selectedOfferIdFromMetadata: string | null;
}

// ── Small Utility Helpers ────────────────────────────────────────────────────

function createAccumulator(): ProfitabilityAccumulator {
  return {
    lines: [],
    replacedEstimates: [],
    replacedEstimateComputedAmounts: new Map(),
    poolResiduals: [],
    seenPoolResidualKeys: new Set(),
    reviewFlags: [],
  };
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toOptionalIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return toIso(value);
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function filterByObservedAsOf<T extends { observed_at: Date | string }>(
  rows: readonly T[],
  observedAsOfMs: number | null
): T[] {
  if (observedAsOfMs === null) return [...rows];
  return rows.filter(
    (row) => parseProfitabilityTimestampMs(row.observed_at, 'observed_at').ms <= observedAsOfMs
  );
}

function addPoolResidualSummary(
  acc: ProfitabilityAccumulator,
  segment: PoolWindowSegment
): void {
  const snap = segment.snapshot;
  const key = `${snap.poolSubjectMappingId}|${segment.windowStart}|${segment.windowEnd ?? 'asOf'}`;
  if (acc.seenPoolResidualKeys.has(key)) return;
  acc.seenPoolResidualKeys.add(key);

  const unusedMicro =
    snap.residualQuantity !== null ? decimal6ToScaledBigInt(snap.residualQuantity) : null;
  const unallocatedMicro = decimal6ToScaledBigInt(snap.unallocated.totalQuantity);
  const conflictingMicro = decimal6ToScaledBigInt(snap.conflicting.totalQuantity);

  const totalResidualMicro =
    unusedMicro !== null ? unusedMicro + unallocatedMicro + conflictingMicro : null;
  const hasUnattributedResidual =
    (unusedMicro !== null && unusedMicro > 0n) ||
    unallocatedMicro > 0n ||
    conflictingMicro > 0n;

  acc.poolResiduals.push({
    poolSubjectMappingId: snap.poolSubjectMappingId,
    serviceId: snap.serviceId,
    unit: snap.unit,
    windowStart: segment.windowStart,
    windowEnd: segment.windowEnd,
    totalFundedQuantity: snap.totalFundedQuantity,
    totalAssignedQuantity: snap.totalAssignedQuantity,
    unusedCapacityQuantity: snap.residualQuantity,
    unallocatedQuantity: snap.unallocated.totalQuantity,
    conflictingQuantity: snap.conflicting.totalQuantity,
    overAllocatedQuantity: snap.overAllocatedQuantity,
    totalResidualQuantity:
      totalResidualMicro !== null ? scaledBigIntToDecimal6(totalResidualMicro) : null,
    hasUnattributedResidual,
    hasHeldConflicts: snap.hasConflicts,
    fundingStatus: snap.fundingStatus,
  });
}

function addReplacedEstimateAmount(
  acc: ProfitabilityAccumulator,
  estimateId: string,
  amountMicro: bigint
): void {
  const prev = acc.replacedEstimateComputedAmounts.get(estimateId) ?? 0n;
  acc.replacedEstimateComputedAmounts.set(estimateId, prev + amountMicro);
}

function hasExplicitStatementEstimate(
  coveredEstimates: readonly MarketplaceOfferCostRow[]
): boolean {
  return coveredEstimates.some(
    (e) => e.entry_kind === 'statement_charge' && e.total_amount !== null
  );
}

function clipWindowToBindingInterval(
  window: NormalizedProfitabilityTimeWindow,
  binding: MarketplaceContractItemBindingWithClientRow
): {
  readonly clippedWindow: NormalizedProfitabilityTimeWindow;
  readonly bindingClip: { readonly startMs: number; readonly endMs: number } | null;
  readonly fullPeriodWeight: bigint;
} | null {
  if (window.queryMode === 'as_of') {
    return {
      clippedWindow: window,
      bindingClip: null,
      fullPeriodWeight: 1n,
    };
  }
  const periodStartMs = window.periodStartMs!;
  const periodEndMs = window.periodEndMs!;
  const bindingStartMs = parseProfitabilityTimestampMs(
    binding.effective_start,
    'binding.effective_start'
  ).ms;
  const bindingEndMs =
    binding.effective_end != null
      ? parseProfitabilityTimestampMs(binding.effective_end, 'binding.effective_end').ms
      : null;

  const clipStartMs = Math.max(periodStartMs, bindingStartMs);
  const clipEndMs = Math.min(periodEndMs, bindingEndMs ?? periodEndMs);
  if (clipStartMs >= clipEndMs) {
    return null;
  }

  return {
    clippedWindow: {
      queryMode: 'period',
      asOf: null,
      asOfMs: null,
      periodStart: new Date(clipStartMs).toISOString(),
      periodStartMs: clipStartMs,
      periodEnd: new Date(clipEndMs).toISOString(),
      periodEndMs: clipEndMs,
      observedAsOf: window.observedAsOf,
      observedAsOfMs: window.observedAsOfMs,
    },
    bindingClip: { startMs: clipStartMs, endMs: clipEndMs },
    fullPeriodWeight: BigInt(periodEndMs - periodStartMs),
  };
}

// ── Shared Tenant-Scoped Data Loaders ────────────────────────────────────────

async function loadPoolContextForProfitability(
  conn: Knex | Knex.Transaction,
  tenant: string,
  poolSubjectMappingId: string,
  window: NormalizedProfitabilityTimeWindow,
  fundingMeasures?: readonly string[]
): Promise<LoadedPoolProfitabilityContext> {
  const scoped = tenantDb(conn, tenant);
  const pool = await scoped
    .table<MarketplaceSubjectMappingRow>(MARKETPLACE_CATALOG_TABLES.subjectMappings)
    .where({ subject_mapping_id: poolSubjectMappingId })
    .first();

  if (!pool || pool.subject_family !== 'pool' || pool.mapping_status !== 'mapped' || !pool.service_id) {
    throw new MarketplaceProfitabilityError(
      'pool_not_found',
      `Mapped pool subject mapping "${poolSubjectMappingId}" was not found in tenant.`
    );
  }

  const poolRef: PoolMetadataRef = {
    poolSubjectMappingId: pool.subject_mapping_id,
    serviceId: pool.service_id,
    connectionId: pool.connection_id,
    externalIdentityId: pool.external_identity_id,
    unitOfMeasure: pool.unit_of_measure,
  };

  const linkRows = await listPoolFundingLinks(conn, tenant, poolSubjectMappingId, {
    includeInactive: false,
  });

  const fundingLinks: PoolFundingLinkInput[] = [];
  const observationsBySubscriptionMappingId = new Map<string, MarketplaceObservationRow[]>();

  if (linkRows.length > 0) {
    const subMappingIds = linkRows.map((l) => l.subscription_subject_mapping_id);
    const subMappings = await scoped
      .table<MarketplaceSubjectMappingRow>(MARKETPLACE_CATALOG_TABLES.subjectMappings)
      .whereIn('subject_mapping_id', subMappingIds);
    const subById = new Map(subMappings.map((m) => [m.subject_mapping_id, m]));

    const identityIds: string[] = [];
    for (const link of linkRows) {
      const sub = subById.get(link.subscription_subject_mapping_id);
      if (!sub || sub.mapping_status !== 'mapped') continue;
      fundingLinks.push({
        fundingLinkId: link.funding_link_id,
        subscriptionSubjectMappingId: link.subscription_subject_mapping_id,
        connectionId: sub.connection_id,
        externalIdentityId: sub.external_identity_id,
        serviceId: link.service_id,
        supplierOfferId: sub.supplier_offer_id,
        billingTerm: sub.billing_term,
        commitmentTerm: sub.commitment_term,
        unitOfMeasure: link.unit_of_measure ?? sub.unit_of_measure,
        status: link.status,
        effectiveStart: link.effective_start,
        effectiveEnd: link.effective_end,
      });
      identityIds.push(sub.external_identity_id);
    }

    if (identityIds.length > 0) {
      const rawObs = await scoped
        .table<MarketplaceObservationRow>(MARKETPLACE_TABLES.observations)
        .where({ entity_family: 'subscription_term' })
        .whereIn('identity_id', Array.from(new Set(identityIds)));
      const filteredObs = filterByObservedAsOf(rawObs, window.observedAsOfMs);

      for (const fl of fundingLinks) {
        const matching = filteredObs.filter(
          (obs) =>
            obs.connection_id === fl.connectionId &&
            obs.identity_id === fl.externalIdentityId
        );
        observationsBySubscriptionMappingId.set(fl.subscriptionSubjectMappingId, matching);
      }
    }
  }

  // Load pool allocation shares covering the window and apply observedAsOf cutoff.
  const shareQuery = scoped
    .table<MarketplacePoolAllocationShareRow>(
      MARKETPLACE_POOL_ALLOCATION_TABLES.poolAllocationShares
    )
    .where({ pool_subject_mapping_id: poolSubjectMappingId });

  if (window.queryMode === 'as_of') {
    shareQuery
      .andWhere('effective_start', '<=', window.asOf!)
      .andWhere((qb) =>
        qb.whereNull('effective_end').orWhere('effective_end', '>', window.asOf!)
      );
  } else {
    shareQuery
      .andWhere('effective_start', '<', window.periodEnd!)
      .andWhere((qb) =>
        qb.whereNull('effective_end').orWhere('effective_end', '>', window.periodStart!)
      );
  }

  const rawShareRows = await shareQuery.orderBy([
    { column: 'allocation_subject_key', order: 'asc' },
    { column: 'effective_start', order: 'asc' },
  ]);
  const shareRecords: PoolAllocationShareRecord[] = filterByObservedAsOf(
    rawShareRows,
    window.observedAsOfMs
  ).map(mapShareRowToRecord);

  const segments: PoolWindowSegment[] = [];
  if (window.queryMode === 'as_of') {
    const fundingSnapshots: PoolFundingSubscriptionSnapshot[] = [];
    for (const link of fundingLinks) {
      const linkStartMs = parseProfitabilityTimestampMs(
        link.effectiveStart,
        'link.effectiveStart'
      ).ms;
      const linkEndMs =
        link.effectiveEnd != null
          ? parseProfitabilityTimestampMs(link.effectiveEnd, 'link.effectiveEnd').ms
          : null;
      if (
        window.asOfMs! < linkStartMs ||
        (linkEndMs !== null && window.asOfMs! >= linkEndMs)
      ) {
        continue;
      }
      const obsList =
        observationsBySubscriptionMappingId.get(link.subscriptionSubjectMappingId) ?? [];
      fundingSnapshots.push(
        resolveSubscriptionCapacityAtPure(link, obsList, window.asOf!, {
          fundingMeasures,
        })
      );
    }

    const snapshot = evaluatePoolAllocationAsOfPure({
      pool: poolRef,
      asOf: window.asOf!,
      fundingSnapshots,
      shares: shareRecords,
    });

    segments.push({
      windowStart: window.asOf!,
      windowEnd: null,
      startMs: window.asOfMs!,
      endMs: null,
      durationWeight: 1n,
      totalPeriodWeight: 1n,
      snapshot,
    });
  } else {
    const periodView = evaluatePoolAllocationForPeriodPure({
      pool: poolRef,
      periodStart: window.periodStart!,
      periodEnd: window.periodEnd!,
      fundingLinks,
      observationsBySubscriptionMappingId,
      shares: shareRecords,
      fundingMeasures,
    });

    const totalPeriodWeight = BigInt(window.periodEndMs! - window.periodStartMs!);
    for (const seg of periodView.segments) {
      const segStartMs = parseProfitabilityTimestampMs(seg.segmentStart, 'segStart').ms;
      const segEndMs = parseProfitabilityTimestampMs(seg.segmentEnd, 'segEnd').ms;
      segments.push({
        windowStart: seg.segmentStart,
        windowEnd: seg.segmentEnd,
        startMs: segStartMs,
        endMs: segEndMs,
        durationWeight: BigInt(segEndMs - segStartMs),
        totalPeriodWeight,
        snapshot: seg.snapshot,
      });
    }
  }

  const offerIdSet = new Set<string>();
  for (const seg of segments) {
    for (const snap of seg.snapshot.fundingSubscriptions) {
      if (snap.supplierOfferId) {
        offerIdSet.add(snap.supplierOfferId);
      }
    }
  }

  const metaOfferId =
    pool.metadata &&
    typeof pool.metadata === 'object' &&
    typeof (pool.metadata as Record<string, unknown>).selectedSupplierOfferId === 'string'
      ? ((pool.metadata as Record<string, unknown>).selectedSupplierOfferId as string).trim() ||
        null
      : null;

  return {
    pool: pool as MarketplaceSubjectMappingRow & { service_id: string },
    poolRef,
    fundingLinks,
    segments,
    distinctOfferIds: Array.from(offerIdSet).sort(),
    selectedOfferIdFromMetadata: metaOfferId,
  };
}

/**
 * Split period segments at additional cost-entry and/or binding effective
 * boundaries so mid-period rate changes, partial-period final statements, and
 * contiguous binding handoffs produce exact contiguous costed segments.
 */
function refinePoolSegmentsByCostBoundaries(
  segments: readonly PoolWindowSegment[],
  costEntries: readonly MarketplaceOfferCostRow[],
  window: NormalizedProfitabilityTimeWindow,
  extraTimestamps: readonly number[] = []
): PoolWindowSegment[] {
  if (
    window.queryMode !== 'period' ||
    (costEntries.length === 0 && extraTimestamps.length === 0)
  ) {
    return [...segments];
  }
  const periodStartMs = window.periodStartMs!;
  const periodEndMs = window.periodEndMs!;

  const extraBoundaries: number[] = [];
  for (const entry of costEntries) {
    const win = getCostEntryWindowMs(entry);
    if (win.startMs > periodStartMs && win.startMs < periodEndMs) {
      extraBoundaries.push(win.startMs);
    }
    if (win.endMs !== null && win.endMs > periodStartMs && win.endMs < periodEndMs) {
      extraBoundaries.push(win.endMs);
    }
  }
  for (const ts of extraTimestamps) {
    if (ts > periodStartMs && ts < periodEndMs) {
      extraBoundaries.push(ts);
    }
  }
  if (extraBoundaries.length === 0) return [...segments];

  const uniqueBounds = Array.from(new Set(extraBoundaries)).sort((a, b) => a - b);
  const refined: PoolWindowSegment[] = [];

  for (const seg of segments) {
    const segStart = seg.startMs;
    const segEnd = seg.endMs!;
    const internal = uniqueBounds.filter((b) => b > segStart && b < segEnd);
    if (internal.length === 0) {
      refined.push(seg);
      continue;
    }
    const pts = [segStart, ...internal, segEnd];
    for (let i = 0; i < pts.length - 1; i += 1) {
      const s = pts[i];
      const e = pts[i + 1];
      refined.push({
        windowStart: new Date(s).toISOString(),
        windowEnd: new Date(e).toISOString(),
        startMs: s,
        endMs: e,
        durationWeight: BigInt(e - s),
        totalPeriodWeight: seg.totalPeriodWeight,
        snapshot: seg.snapshot,
      });
    }
  }
  return refined;
}

async function readContractedQuantityAsOf(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    contractLineId: string;
    serviceId: string;
    configId: string | null;
    asOfDate: string;
  }
): Promise<string | null> {
  const scoped = tenantDb(conn, tenant);
  const cfgQuery = scoped
    .table('contract_line_service_configuration')
    .where({
      contract_line_id: input.contractLineId,
      service_id: input.serviceId,
    })
    .select('config_id', 'quantity');

  if (input.configId !== null) {
    cfgQuery.andWhere({ config_id: input.configId });
  }

  const configRows = (await cfgQuery.orderBy('created_at', 'asc')) as Array<{
    config_id: string;
    quantity: number | string | null;
  }>;
  if (configRows.length === 0) return null;

  const configIds = configRows.map((c) => c.config_id);
  const revisions = (await scoped
    .table('contract_line_unit_pricing_revisions')
    .where({
      contract_line_id: input.contractLineId,
      service_id: input.serviceId,
    })
    .whereIn('config_id', configIds)
    .where('effective_period_start', '<=', input.asOfDate)
    .orderBy('effective_period_start', 'desc')
    .orderBy('created_at', 'desc')
    .select('config_id', 'quantity')) as Array<{
    config_id: string;
    quantity: number | string;
  }>;

  const latestByConfig = new Map<string, number | string>();
  for (const rev of revisions) {
    if (!latestByConfig.has(rev.config_id)) {
      latestByConfig.set(rev.config_id, rev.quantity);
    }
  }

  let totalMicro = 0n;
  let foundAny = false;
  for (const cfg of configRows) {
    const revQty = latestByConfig.get(cfg.config_id);
    if (revQty !== undefined) {
      foundAny = true;
      totalMicro += decimal6ToScaledBigInt(String(revQty));
    } else if (cfg.quantity !== null && cfg.quantity !== undefined) {
      foundAny = true;
      totalMicro += decimal6ToScaledBigInt(String(cfg.quantity));
    }
  }

  return foundAny ? scaledBigIntToDecimal6(totalMicro) : null;
}

async function readSubscriptionQuantityForWindow(
  conn: Knex | Knex.Transaction,
  tenant: string,
  subMapping: MarketplaceSubjectMappingRow,
  window: NormalizedProfitabilityTimeWindow,
  fundingMeasures?: readonly string[]
): Promise<{
  status: 'available' | 'explicit_zero' | 'missing' | 'stale' | 'unsupported' | 'removed';
  quantity: string | null;
  unit: string | null;
  observationId: string | null;
  evidenceRef: string | null;
}> {
  const rawObs = await tenantDb(conn, tenant)
    .table<MarketplaceObservationRow>(MARKETPLACE_TABLES.observations)
    .where({
      connection_id: subMapping.connection_id,
      identity_id: subMapping.external_identity_id,
      entity_family: 'subscription_term',
    });
  const filteredObs = filterByObservedAsOf(rawObs, window.observedAsOfMs);

  const probeIso =
    window.queryMode === 'as_of'
      ? window.asOf!
      : new Date(window.periodEndMs! - 1).toISOString();

  const syntheticLink: PoolFundingLinkInput = {
    fundingLinkId: subMapping.subject_mapping_id,
    subscriptionSubjectMappingId: subMapping.subject_mapping_id,
    connectionId: subMapping.connection_id,
    externalIdentityId: subMapping.external_identity_id,
    serviceId: subMapping.service_id ?? '',
    supplierOfferId: subMapping.supplier_offer_id,
    billingTerm: subMapping.billing_term,
    commitmentTerm: subMapping.commitment_term,
    unitOfMeasure: subMapping.unit_of_measure,
    status: 'active',
    effectiveStart: '1970-01-01T00:00:00.000Z',
    effectiveEnd: null,
  };

  const snap = resolveSubscriptionCapacityAtPure(syntheticLink, filteredObs, probeIso, {
    fundingMeasures,
  });

  return {
    status: snap.capacityStatus,
    quantity: snap.fundedQuantity,
    unit: snap.unit,
    observationId: snap.observationId,
    evidenceRef: snap.sourceEvidenceRef,
  };
}

// ── Unmatched Statement Line Builder ─────────────────────────────────────────

function buildUnmatchedStatementLine(input: {
  readonly lineKey: string;
  readonly entry: MarketplaceOfferCostRow;
  readonly totalMicro: bigint | null;
  readonly effectiveUnitCost: string | null;
  readonly windowStart: string;
  readonly windowEnd: string | null;
  readonly serviceId: string | null;
  readonly poolSubjectMappingId: string | null;
  readonly subscriptionSubjectMappingId: string | null;
  readonly clientContractId: string | null;
  readonly contractLineId: string | null;
  readonly configId: string | null;
  readonly bindingId: string | null;
  readonly replacedEstimatedCostEntryIds: readonly string[];
}): MarketplaceProfitabilityCostLine {
  const e = input.entry;
  return {
    lineKey: input.lineKey,
    attributionKind: 'unmatched_statement',
    isAttributed: false,
    costStatus: input.totalMicro !== null ? 'resolved' : 'missing_cost',
    clientId: null,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    serviceId: input.serviceId,
    configId: input.configId,
    bindingId: input.bindingId,
    quantityAuthority: null,
    poolSubjectMappingId: input.poolSubjectMappingId,
    subscriptionSubjectMappingId: input.subscriptionSubjectMappingId,
    supplierOfferId: e.supplier_offer_id,
    obligationKey: e.obligation_key,
    costEntryId: e.cost_entry_id,
    sourceKind: e.source_kind,
    finality: e.finality,
    entryKind: e.entry_kind,
    currencyCode: e.currency_code,
    unit: e.unit,
    quantity:
      e.quantity != null
        ? normalizeNumeric20_6(String(e.quantity), 'entry.quantity', {
            allowNegative: true,
          })
        : null,
    unitCost: input.effectiveUnitCost,
    totalCost:
      input.totalMicro !== null ? scaledBigIntToDecimal6(input.totalMicro) : null,
    allocationShareNumerator: null,
    allocationShareDenominator: null,
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    effectiveStart: toIso(e.effective_start),
    effectiveEnd: toOptionalIso(e.effective_end),
    effectiveDateBasis: e.effective_date_basis,
    observedAt: toIso(e.observed_at),
    statementPeriodStart: toOptionalIso(e.statement_period_start),
    statementPeriodEnd: toOptionalIso(e.statement_period_end),
    sourceEvidenceRef: e.source_evidence_ref,
    replacedEstimatedCostEntryIds: input.replacedEstimatedCostEntryIds,
    coveredEstimatedAmount: null,
    shareIds: [],
    subjectCount: null,
  };
}

// ── Pool Cost & Allocation Evaluation ────────────────────────────────────────

interface PoolBucketMeta {
  readonly key: string;
  readonly segmentIndex: number;
  readonly segment: PoolWindowSegment;
  readonly attributionKind:
    | 'client_contract_binding'
    | 'pool_client_share'
    | 'unattributed_pool_unused'
    | 'unattributed_pool_unallocated'
    | 'unattributed_pool_conflicting';
  readonly isAttributed: boolean;
  readonly isResidualBucket: boolean;
  readonly clientId: string | null;
  readonly quantityMicro: bigint;
  readonly weight: bigint;
  readonly shareIds: readonly string[];
  readonly subjectCount: number | null;
}

function buildPoolBuckets(
  segments: readonly PoolWindowSegment[],
  bindingForClient?: MarketplaceContractItemBindingWithClientRow
): PoolBucketMeta[] {
  const buckets: PoolBucketMeta[] = [];

  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx];
    const snap = seg.snapshot;

    for (const clientAlloc of snap.clientAllocations) {
      const qtyMicro = decimal6ToScaledBigInt(clientAlloc.allocatedQuantity);
      const isBoundClient =
        bindingForClient !== undefined &&
        bindingForClient.client_id === clientAlloc.clientId;
      buckets.push({
        key: `${isBoundClient ? `binding:${bindingForClient.binding_id}:` : ''}pool:${snap.poolSubjectMappingId}:seg:${idx}:client:${clientAlloc.clientId}`,
        segmentIndex: idx,
        segment: seg,
        attributionKind: isBoundClient ? 'client_contract_binding' : 'pool_client_share',
        isAttributed: true,
        isResidualBucket: false,
        clientId: clientAlloc.clientId,
        quantityMicro: qtyMicro,
        weight: qtyMicro * seg.durationWeight,
        shareIds: clientAlloc.shares.map((s) => s.allocationShareId),
        subjectCount: clientAlloc.subjectCount,
      });
    }

    if (snap.residualQuantity !== null) {
      const unusedMicro = decimal6ToScaledBigInt(snap.residualQuantity);
      if (unusedMicro > 0n) {
        buckets.push({
          key: `pool:${snap.poolSubjectMappingId}:seg:${idx}:residual:unused`,
          segmentIndex: idx,
          segment: seg,
          attributionKind: 'unattributed_pool_unused',
          isAttributed: false,
          isResidualBucket: true,
          clientId: null,
          quantityMicro: unusedMicro,
          weight: unusedMicro * seg.durationWeight,
          shareIds: [],
          subjectCount: null,
        });
      }
    }

    const unallocatedMicro = decimal6ToScaledBigInt(snap.unallocated.totalQuantity);
    if (unallocatedMicro > 0n) {
      buckets.push({
        key: `pool:${snap.poolSubjectMappingId}:seg:${idx}:residual:unallocated`,
        segmentIndex: idx,
        segment: seg,
        attributionKind: 'unattributed_pool_unallocated',
        isAttributed: false,
        isResidualBucket: true,
        clientId: null,
        quantityMicro: unallocatedMicro,
        weight: unallocatedMicro * seg.durationWeight,
        shareIds: snap.unallocated.shares.map((s) => s.allocationShareId),
        subjectCount: snap.unallocated.subjectCount,
      });
    }

    const conflictingMicro = decimal6ToScaledBigInt(snap.conflicting.totalQuantity);
    if (conflictingMicro > 0n) {
      buckets.push({
        key: `pool:${snap.poolSubjectMappingId}:seg:${idx}:residual:conflicting`,
        segmentIndex: idx,
        segment: seg,
        attributionKind: 'unattributed_pool_conflicting',
        isAttributed: false,
        isResidualBucket: true,
        clientId: null,
        quantityMicro: conflictingMicro,
        weight: conflictingMicro * seg.durationWeight,
        shareIds: snap.conflicting.shares.map((s) => s.allocationShareId),
        subjectCount: snap.conflicting.subjectCount,
      });
    }
  }

  return buckets;
}

function computeExpectedPoolQuantityMicro(
  segments: readonly PoolWindowSegment[]
): bigint | null {
  if (segments.length === 0) return null;
  let weightedSum = 0n;
  let totalDur = 0n;
  for (const seg of segments) {
    const snap = seg.snapshot;
    let qtyMicro: bigint;
    if (snap.totalFundedQuantity !== null && !snap.isOverAllocated) {
      qtyMicro = decimal6ToScaledBigInt(snap.totalFundedQuantity);
    } else {
      qtyMicro = decimal6ToScaledBigInt(snap.totalAssignedQuantity);
    }
    weightedSum += qtyMicro * seg.durationWeight;
    totalDur += seg.durationWeight;
  }
  if (totalDur <= 0n) return null;
  return weightedSum / totalDur;
}

async function evaluatePoolForProfitability(
  conn: Knex | Knex.Transaction,
  tenant: string,
  acc: ProfitabilityAccumulator,
  input: {
    readonly poolContext: LoadedPoolProfitabilityContext;
    readonly window: NormalizedProfitabilityTimeWindow;
    readonly mode: 'full_pool' | 'single_client';
    readonly targetClientId?: string;
    readonly binding?: MarketplaceContractItemBindingWithClientRow;
    readonly bindingClip?: { readonly startMs: number; readonly endMs: number } | null;
    readonly explicitSupplierOfferId?: string | null;
    readonly costAuthorityPolicyOverride?: MarketplaceCostSourceKind | null;
    readonly currencyFilter?: string;
  }
): Promise<void> {
  const { poolContext, window, mode, targetClientId, binding } = input;
  const bindingClip = input.bindingClip ?? null;
  const clipBounds =
    bindingClip && window.queryMode === 'period'
      ? [bindingClip.startMs, bindingClip.endMs]
      : [];
  const isSegmentInClip = (seg: PoolWindowSegment): boolean => {
    if (!bindingClip || window.queryMode !== 'period') return true;
    return seg.startMs >= bindingClip.startMs && seg.endMs! <= bindingClip.endMs;
  };
  const poolId = poolContext.pool.subject_mapping_id;
  const serviceId = poolContext.pool.service_id;

  // Record pool residual summaries (non-leaking aggregates in all scopes).
  for (const seg of poolContext.segments) {
    addPoolResidualSummary(acc, seg);

    // Emit held conflict flags (strictly scoped so client queries never leak other clients).
    if (seg.snapshot.hasConflicts) {
      if (mode === 'full_pool') {
        acc.reviewFlags.push({
          code: 'held_allocation_conflict',
          severity: 'action_required',
          message: `Pool "${poolId}" has ${seg.snapshot.conflicting.subjectCount} held conflicting allocation share(s) (${seg.snapshot.conflicting.totalQuantity} ${seg.snapshot.unit ?? 'unit'}) excluded from client attribution.`,
          supplierOfferId: null,
          obligationKey: null,
          clientId: null,
          clientContractId: null,
          bindingId: null,
          poolSubjectMappingId: poolId,
          currencyCode: null,
          unit: seg.snapshot.unit,
          estimatedAmount: null,
          finalAmount: null,
          deltaAmount: null,
          expectedQuantity: seg.snapshot.conflicting.totalQuantity,
          statementQuantity: null,
          deltaQuantity: null,
          costEntryIds: [],
          evidenceRefs: seg.snapshot.conflicting.shares
            .map((s) => s.sourceEvidenceRef)
            .filter((r): r is string => Boolean(r)),
          details: {
            conflictingSubjectKeys: seg.snapshot.conflicting.shares.map(
              (s) => s.allocationSubjectKey
            ),
          },
        });
      } else if (targetClientId) {
        const clientConflicts = seg.snapshot.conflicting.shares.filter((s) =>
          s.candidateClientIds.includes(targetClientId)
        );
        if (clientConflicts.length > 0) {
          let heldQtyMicro = 0n;
          for (const share of clientConflicts) {
            heldQtyMicro += decimal6ToScaledBigInt(share.quantity);
          }
          acc.reviewFlags.push({
            code: 'held_allocation_conflict',
            severity: 'action_required',
            message: `Client "${targetClientId}" has ${clientConflicts.length} held conflicting share(s) in pool "${poolId}" (${scaledBigIntToDecimal6(heldQtyMicro)} ${seg.snapshot.unit ?? 'unit'}).`,
            supplierOfferId: null,
            obligationKey: null,
            clientId: targetClientId,
            clientContractId: binding?.client_contract_id ?? null,
            bindingId: binding?.binding_id ?? null,
            poolSubjectMappingId: poolId,
            currencyCode: null,
            unit: seg.snapshot.unit,
            estimatedAmount: null,
            finalAmount: null,
            deltaAmount: null,
            expectedQuantity: scaledBigIntToDecimal6(heldQtyMicro),
            statementQuantity: null,
            deltaQuantity: null,
            costEntryIds: [],
            evidenceRefs: clientConflicts
              .map((s) => s.sourceEvidenceRef)
              .filter((r): r is string => Boolean(r)),
            details: {
              // Deliberately omit other candidate client IDs to enforce strict client isolation.
              heldSubjectKeys: clientConflicts.map((s) => s.allocationSubjectKey),
            },
          });
        }
      }
    }

    if (
      seg.snapshot.fundingStatus === 'missing' ||
      seg.snapshot.fundingStatus === 'partial'
    ) {
      acc.reviewFlags.push({
        code: 'missing_quantity',
        severity: 'warning',
        message: `Pool "${poolId}" funding capacity is ${seg.snapshot.fundingStatus} (missing funding subscription observations); unused residual is not fabricated as zero.`,
        supplierOfferId: null,
        obligationKey: null,
        clientId: targetClientId ?? null,
        clientContractId: binding?.client_contract_id ?? null,
        bindingId: binding?.binding_id ?? null,
        poolSubjectMappingId: poolId,
        currencyCode: null,
        unit: seg.snapshot.unit,
        estimatedAmount: null,
        finalAmount: null,
        deltaAmount: null,
        expectedQuantity: seg.snapshot.knownFundedQuantity,
        statementQuantity: null,
        deltaQuantity: null,
        costEntryIds: [],
        evidenceRefs: [],
        details: {
          fundingStatus: seg.snapshot.fundingStatus,
          missingFundingSubscriptionIds: seg.snapshot.missingFundingSubscriptionIds,
        },
      });
    }
  }

  // Resolve explicit vs single vs ambiguous offer cost basis for the pool.
  const selectedOfferId =
    input.explicitSupplierOfferId ??
    binding?.supplier_offer_id ??
    poolContext.selectedOfferIdFromMetadata ??
    (poolContext.distinctOfferIds.length === 1 ? poolContext.distinctOfferIds[0] : null);

  const shouldEmitBucket = (bucket: PoolBucketMeta): boolean => {
    if (mode === 'full_pool') return true;
    return bucket.isAttributed && bucket.clientId === targetClientId;
  };

  if (selectedOfferId === null) {
    const isAmbiguous = poolContext.distinctOfferIds.length > 1;
    const status = isAmbiguous ? 'ambiguous_cost_basis' : 'missing_cost';
    acc.reviewFlags.push({
      code: isAmbiguous ? 'ambiguous_cost_basis' : 'missing_cost',
      severity: 'action_required',
      message: isAmbiguous
        ? `Pool "${poolId}" is funded by ${poolContext.distinctOfferIds.length} distinct supplier offers (${poolContext.distinctOfferIds.join(', ')}) without an explicit offer cost basis selection; refusing to invent a blended rate.`
        : `Pool "${poolId}" has no mapped supplier offer funding it; cost cannot be derived.`,
      supplierOfferId: null,
      obligationKey: null,
      clientId: targetClientId ?? null,
      clientContractId: binding?.client_contract_id ?? null,
      bindingId: binding?.binding_id ?? null,
      poolSubjectMappingId: poolId,
      currencyCode: null,
      unit: poolContext.pool.unit_of_measure,
      estimatedAmount: null,
      finalAmount: null,
      deltaAmount: null,
      expectedQuantity: null,
      statementQuantity: null,
      deltaQuantity: null,
      costEntryIds: [],
      evidenceRefs: [],
      details: {
        competingOfferIds: poolContext.distinctOfferIds,
      },
    });

    const clippedSegments = refinePoolSegmentsByCostBoundaries(
      poolContext.segments,
      [],
      window,
      clipBounds
    ).filter(isSegmentInClip);
    const buckets = buildPoolBuckets(clippedSegments, binding);
    for (const bucket of buckets) {
      if (!shouldEmitBucket(bucket)) continue;
      acc.lines.push({
        lineKey: `${bucket.key}:${status}`,
        attributionKind: bucket.attributionKind,
        isAttributed: bucket.isAttributed,
        costStatus: status,
        clientId: bucket.clientId,
        clientContractId:
          bucket.attributionKind === 'client_contract_binding'
            ? binding!.client_contract_id
            : null,
        contractLineId:
          bucket.attributionKind === 'client_contract_binding'
            ? binding!.contract_line_id
            : null,
        serviceId,
        configId:
          bucket.attributionKind === 'client_contract_binding'
            ? binding!.config_id
            : null,
        bindingId:
          bucket.attributionKind === 'client_contract_binding'
            ? binding!.binding_id
            : null,
        quantityAuthority:
          bucket.attributionKind === 'client_contract_binding'
            ? binding!.quantity_authority
            : null,
        poolSubjectMappingId: poolId,
        subscriptionSubjectMappingId: null,
        supplierOfferId: null,
        obligationKey: null,
        costEntryId: null,
        sourceKind: null,
        finality: null,
        entryKind: null,
        currencyCode: null,
        unit: bucket.segment.snapshot.unit ?? poolContext.pool.unit_of_measure,
        quantity: scaledBigIntToDecimal6(bucket.quantityMicro),
        unitCost: null,
        totalCost: null,
        allocationShareNumerator: null,
        allocationShareDenominator: null,
        windowStart: bucket.segment.windowStart,
        windowEnd: bucket.segment.windowEnd,
        effectiveStart: null,
        effectiveEnd: null,
        effectiveDateBasis: null,
        observedAt: null,
        statementPeriodStart: null,
        statementPeriodEnd: null,
        sourceEvidenceRef: null,
        replacedEstimatedCostEntryIds: [],
        coveredEstimatedAmount: null,
        shareIds: bucket.shareIds,
        subjectCount: bucket.subjectCount,
      });
    }
    return;
  }

  const offer = await getSupplierOffer(conn, tenant, selectedOfferId);
  if (!offer) {
    acc.reviewFlags.push({
      code: 'missing_cost',
      severity: 'action_required',
      message: `Selected supplier offer "${selectedOfferId}" for pool "${poolId}" was not found.`,
      supplierOfferId: selectedOfferId,
      obligationKey: null,
      clientId: targetClientId ?? null,
      clientContractId: binding?.client_contract_id ?? null,
      bindingId: binding?.binding_id ?? null,
      poolSubjectMappingId: poolId,
      currencyCode: null,
      unit: poolContext.pool.unit_of_measure,
      estimatedAmount: null,
      finalAmount: null,
      deltaAmount: null,
      expectedQuantity: null,
      statementQuantity: null,
      deltaQuantity: null,
      costEntryIds: [],
      evidenceRefs: [],
      details: {},
    });
    return;
  }

  const costAuthorityPolicy =
    input.costAuthorityPolicyOverride !== undefined
      ? input.costAuthorityPolicyOverride
      : (binding?.cost_authority_policy ?? offer.cost_authority_policy ?? null);

  const rawCostRows = await listOfferCostEntries(conn, tenant, {
    supplierOfferId: offer.supplier_offer_id,
    includeSuperseded: false,
  });

  const reconciliation = reconcileOfferCostEntriesPure({
    supplierOfferId: offer.supplier_offer_id,
    offerCurrencyCode: offer.currency_code,
    entries: rawCostRows,
    window,
    currencyFilter: input.currencyFilter,
    context: {
      clientId: targetClientId ?? null,
      clientContractId: binding?.client_contract_id ?? null,
      bindingId: binding?.binding_id ?? null,
      poolSubjectMappingId: poolId,
    },
  });

  acc.reviewFlags.push(...reconciliation.currencyMismatchFlags);
  acc.replacedEstimates.push(...reconciliation.coveredEstimates);

  // Separate final statement groups:
  // 1) currency-mismatched statements with zero same-currency covered estimates stay unmatched in their own currency (never overwrite estimates)
  // 2) aligned final statements: primary governing statement allocates across pool; extra unmatched obligation statements remain visible as unmatched_statement.
  const alignedFinals = reconciliation.finalGroups.filter(
    (g) => !g.hasCurrencyMismatchWithEstimates || g.coveredEstimates.length > 0
  );
  const mismatchedCurrencyFinals = reconciliation.finalGroups.filter(
    (g) => g.hasCurrencyMismatchWithEstimates && g.coveredEstimates.length === 0
  );

  // Retain currency-mismatched final statements visibly in full_pool mode (or direct unmatched view)
  for (const mismatchGroup of mismatchedCurrencyFinals) {
    const fin = mismatchGroup.finalEntry;
    const { totalMicro, effectiveUnitCost } = resolveStatementTotalMicro(fin, null);
    if (mode === 'full_pool') {
      acc.lines.push(
        buildUnmatchedStatementLine({
          lineKey: `pool:${poolId}:unmatched_stmt:${fin.cost_entry_id}`,
          entry: fin,
          totalMicro,
          effectiveUnitCost,
          windowStart: window.asOf ?? window.periodStart!,
          windowEnd: window.periodEnd,
          serviceId,
          poolSubjectMappingId: poolId,
          subscriptionSubjectMappingId: null,
          clientContractId: null,
          contractLineId: null,
          configId: null,
          bindingId: null,
          replacedEstimatedCostEntryIds: [],
        })
      );
    }
  }

  const expectedPoolQtyMicro = computeExpectedPoolQuantityMicro(poolContext.segments);
  const poolUnit =
    poolContext.segments.find((s) => s.snapshot.unit !== null)?.snapshot.unit ??
    poolContext.pool.unit_of_measure ??
    binding?.unit_of_measure ??
    null;

  // Determine if a primary aligned final statement governs the pool obligation.
  // Prefer statements that covered estimates; if none covered estimates and there is an aligned final statement,
  // allocate the first aligned final statement across the pool AND flag `unmatched_final_statement` (no matching estimate).
  const governingFinalGroups: typeof alignedFinals = [];
  const orphanFinalGroups: typeof alignedFinals = [];

  const withCovered = alignedFinals.filter((g) => g.coveredEstimates.length > 0);
  if (withCovered.length > 0) {
    governingFinalGroups.push(...withCovered);
    orphanFinalGroups.push(...alignedFinals.filter((g) => g.coveredEstimates.length === 0));
  } else if (alignedFinals.length > 0) {
    governingFinalGroups.push(alignedFinals[0]);
    orphanFinalGroups.push(...alignedFinals.slice(1));
  }

  // Flag & retain any orphan aligned final statements that did not match an estimate/obligation.
  for (const orphan of orphanFinalGroups) {
    const fin = orphan.finalEntry;
    const { totalMicro, effectiveUnitCost } = resolveStatementTotalMicro(fin, null);
    acc.reviewFlags.push({
      code: 'unmatched_final_statement',
      severity: 'action_required',
      message: `Final statement "${fin.cost_entry_id}" (obligation "${fin.obligation_key ?? 'unspecified'}") has no matching estimate or pool obligation attribution; retained in unmatched statements for review.`,
      supplierOfferId: offer.supplier_offer_id,
      obligationKey: fin.obligation_key,
      clientId: targetClientId ?? null,
      clientContractId: binding?.client_contract_id ?? null,
      bindingId: binding?.binding_id ?? null,
      poolSubjectMappingId: poolId,
      currencyCode: fin.currency_code,
      unit: fin.unit,
      estimatedAmount: null,
      finalAmount: totalMicro !== null ? scaledBigIntToDecimal6(totalMicro) : null,
      deltaAmount: null,
      expectedQuantity: null,
      statementQuantity:
        fin.quantity != null
          ? normalizeNumeric20_6(String(fin.quantity), 'fin.quantity', {
              allowNegative: true,
            })
          : null,
      deltaQuantity: null,
      costEntryIds: [fin.cost_entry_id],
      evidenceRefs: [fin.source_evidence_ref],
      details: { unmatchedReason: 'no_matching_estimate_or_obligation' },
    });
    if (mode === 'full_pool') {
      acc.lines.push(
        buildUnmatchedStatementLine({
          lineKey: `pool:${poolId}:unmatched_stmt:${fin.cost_entry_id}`,
          entry: fin,
          totalMicro,
          effectiveUnitCost,
          windowStart: window.asOf ?? window.periodStart!,
          windowEnd: window.periodEnd,
          serviceId,
          poolSubjectMappingId: poolId,
          subscriptionSubjectMappingId: null,
          clientContractId: null,
          contractLineId: null,
          configId: null,
          bindingId: null,
          replacedEstimatedCostEntryIds: [],
        })
      );
    }
  }

  // Allocate governing final statements across ONLY the pool segments overlapping each
  // statement's effective/statement period (refined on statement + binding clip boundaries).
  const governingFinalEntries = governingFinalGroups.map((g) => g.finalEntry);
  if (governingFinalGroups.length > 0) {
    const finalRefinedSegments = refinePoolSegmentsByCostBoundaries(
      poolContext.segments,
      governingFinalEntries,
      window,
      clipBounds
    );

    for (const group of governingFinalGroups) {
      const fin = group.finalEntry;
      const finWin = getCostEntryWindowMs(fin);
      const finEnd = finWin.endMs ?? Number.POSITIVE_INFINITY;

      const finSegments =
        window.queryMode === 'as_of'
          ? finalRefinedSegments
          : finalRefinedSegments.filter(
              (seg) => seg.startMs < finEnd && seg.endMs! > finWin.startMs
            );

      if (finSegments.length === 0) {
        continue;
      }

      // In single_client mode with a binding clip, skip statements that do not overlap
      // the binding's active interval so inactive bindings neither emit lines nor inflate totals.
      if (mode === 'single_client' && bindingClip && !finSegments.some(isSegmentInClip)) {
        continue;
      }

      const buckets = buildPoolBuckets(finSegments, binding);
      const totalWeight = buckets.reduce((sum, b) => sum + b.weight, 0n);
      const expectedQtyForFinMicro = computeExpectedPoolQuantityMicro(finSegments);

      const { totalMicro: stmtTotalMicro, effectiveUnitCost } =
        resolveStatementTotalMicro(fin, expectedQtyForFinMicro);

      const probeIso = finSegments[0].windowStart;
      const rawCoveredEstMicro = computeCoveredEstimatedTotalMicro(
        group.coveredEstimates,
        expectedQtyForFinMicro,
        costAuthorityPolicy,
        probeIso
      );
      const coveredDurationWeight = finSegments.reduce(
        (sum, seg) => sum + seg.durationWeight,
        0n
      );
      const fullPeriodWeight = finSegments[0].totalPeriodWeight;
      const coveredEstMicro =
        rawCoveredEstMicro !== null &&
        window.queryMode === 'period' &&
        !hasExplicitStatementEstimate(group.coveredEstimates)
          ? scaleMicroUnitsByRatio(
              rawCoveredEstMicro,
              coveredDurationWeight,
              fullPeriodWeight
            )
          : rawCoveredEstMicro;

      if (group.coveredEstimates.length === 0) {
        acc.reviewFlags.push({
          code: 'unmatched_final_statement',
          severity: 'warning',
          message: `Final statement "${fin.cost_entry_id}" for offer "${offer.supplier_offer_id}" has no matching estimated cost entry to reconcile against.`,
          supplierOfferId: offer.supplier_offer_id,
          obligationKey: fin.obligation_key,
          clientId: targetClientId ?? null,
          clientContractId: binding?.client_contract_id ?? null,
          bindingId: binding?.binding_id ?? null,
          poolSubjectMappingId: poolId,
          currencyCode: fin.currency_code,
          unit: fin.unit,
          estimatedAmount: null,
          finalAmount:
            stmtTotalMicro !== null ? scaledBigIntToDecimal6(stmtTotalMicro) : null,
          deltaAmount: null,
          expectedQuantity:
            expectedQtyForFinMicro !== null
              ? scaledBigIntToDecimal6(expectedQtyForFinMicro)
              : null,
          statementQuantity:
            fin.quantity != null
              ? normalizeNumeric20_6(String(fin.quantity), 'fin.quantity', {
                  allowNegative: true,
                })
              : null,
          deltaQuantity: null,
          costEntryIds: [fin.cost_entry_id],
          evidenceRefs: [fin.source_evidence_ref],
          details: { unmatchedReason: 'no_matching_estimate' },
        });
      }

      const varianceFlags = evaluateStatementVarianceFlagsPure({
        finalEntry: fin,
        finalTotalMicro: stmtTotalMicro,
        coveredEstimates: group.coveredEstimates,
        coveredEstimatedTotalMicro: coveredEstMicro,
        expectedQuantityMicro: expectedQtyForFinMicro,
        expectedUnit: poolUnit,
        context: {
          clientId: targetClientId ?? null,
          clientContractId: binding?.client_contract_id ?? null,
          bindingId: binding?.binding_id ?? null,
          poolSubjectMappingId: poolId,
        },
      });
      acc.reviewFlags.push(...varianceFlags);

      if (stmtTotalMicro === null || totalWeight === 0n) {
        if (
          coveredEstMicro !== null &&
          group.coveredEstimates.length > 0 &&
          mode === 'full_pool'
        ) {
          addReplacedEstimateAmount(
            acc,
            group.coveredEstimates[0].cost_entry_id,
            coveredEstMicro
          );
        }
        if (mode === 'full_pool') {
          acc.lines.push(
            buildUnmatchedStatementLine({
              lineKey: `pool:${poolId}:unmatched_stmt:${fin.cost_entry_id}`,
              entry: fin,
              totalMicro: stmtTotalMicro,
              effectiveUnitCost,
              windowStart: finSegments[0].windowStart,
              windowEnd: finSegments[finSegments.length - 1].windowEnd,
              serviceId,
              poolSubjectMappingId: poolId,
              subscriptionSubjectMappingId: null,
              clientContractId: null,
              contractLineId: null,
              configId: null,
              bindingId: null,
              replacedEstimatedCostEntryIds: group.coveredEstimates.map(
                (e) => e.cost_entry_id
              ),
            })
          );
        }
        continue;
      }

      const unitCompatible = !poolUnit || areUnitsCompatible(fin.unit, poolUnit);
      const allocInputs: ProportionalAllocationBucketInput[] = buckets.map((b) => ({
        key: b.key,
        weight: b.weight,
        isResidualBucket: b.isResidualBucket,
      }));
      const allocated = unitCompatible
        ? allocateAmountProportionallyPure(stmtTotalMicro, allocInputs)
        : [];
      const allocatedByKey = new Map(allocated.map((a) => [a.key, a]));

      const coveredAllocatedList =
        unitCompatible && coveredEstMicro !== null
          ? allocateAmountProportionallyPure(coveredEstMicro, allocInputs)
          : [];
      const coveredAllocatedByKey = new Map(
        coveredAllocatedList.map((a) => [a.key, a])
      );

      let emittedCoveredEstMicro = 0n;

      for (const bucket of buckets) {
        if (!shouldEmitBucket(bucket)) continue;
        if (!isSegmentInClip(bucket.segment)) continue;
        const allocRow = allocatedByKey.get(bucket.key);
        const coveredRow = coveredAllocatedByKey.get(bucket.key);
        if (coveredRow) {
          emittedCoveredEstMicro += coveredRow.allocatedMicro;
        }
        const totalCostStr = unitCompatible
          ? (allocRow?.allocatedDecimal6 ?? '0.000000')
          : null;

        acc.lines.push({
          lineKey: `${bucket.key}:cost:${fin.cost_entry_id}`,
          attributionKind: bucket.attributionKind,
          isAttributed: bucket.isAttributed,
          costStatus: unitCompatible ? 'resolved' : 'unit_mismatch',
          clientId: bucket.clientId,
          clientContractId:
            bucket.attributionKind === 'client_contract_binding'
              ? binding!.client_contract_id
              : null,
          contractLineId:
            bucket.attributionKind === 'client_contract_binding'
              ? binding!.contract_line_id
              : null,
          serviceId,
          configId:
            bucket.attributionKind === 'client_contract_binding'
              ? binding!.config_id
              : null,
          bindingId:
            bucket.attributionKind === 'client_contract_binding'
              ? binding!.binding_id
              : null,
          quantityAuthority:
            bucket.attributionKind === 'client_contract_binding'
              ? binding!.quantity_authority
              : null,
          poolSubjectMappingId: poolId,
          subscriptionSubjectMappingId: null,
          supplierOfferId: offer.supplier_offer_id,
          obligationKey: fin.obligation_key,
          costEntryId: fin.cost_entry_id,
          sourceKind: fin.source_kind,
          finality: fin.finality,
          entryKind: fin.entry_kind,
          currencyCode: fin.currency_code,
          unit: fin.unit,
          quantity: scaledBigIntToDecimal6(bucket.quantityMicro),
          unitCost: effectiveUnitCost,
          totalCost: totalCostStr,
          allocationShareNumerator: bucket.weight.toString(),
          allocationShareDenominator: totalWeight.toString(),
          windowStart: bucket.segment.windowStart,
          windowEnd: bucket.segment.windowEnd,
          effectiveStart: toIso(fin.effective_start),
          effectiveEnd: toOptionalIso(fin.effective_end),
          effectiveDateBasis: fin.effective_date_basis,
          observedAt: toIso(fin.observed_at),
          statementPeriodStart: toOptionalIso(fin.statement_period_start),
          statementPeriodEnd: toOptionalIso(fin.statement_period_end),
          sourceEvidenceRef: fin.source_evidence_ref,
          replacedEstimatedCostEntryIds: group.coveredEstimates.map(
            (e) => e.cost_entry_id
          ),
          coveredEstimatedAmount: coveredRow?.allocatedDecimal6 ?? null,
          shareIds: bucket.shareIds,
          subjectCount: bucket.subjectCount,
        });
      }

      if (coveredEstMicro !== null && group.coveredEstimates.length > 0) {
        // In full_pool mode record the pool's covered estimate; in single_client mode
        // record ONLY the queried client's/binding's emitted slice so replacedEstimatedTotal
        // never leaks other clients' volume or contradicts coveredEstimatedAmount.
        addReplacedEstimateAmount(
          acc,
          group.coveredEstimates[0].cost_entry_id,
          mode === 'full_pool' ? coveredEstMicro : emittedCoveredEstMicro
        );
      }
    }
  }

  // Evaluate any uncovered estimates (only if no governing final statement replaced them,
  // or if uncovered estimates exist in another currency / uncovered sub-period).
  const remainingEstimates = reconciliation.uncoveredEstimates;
  if (governingFinalGroups.length > 0 && remainingEstimates.length === 0) {
    return;
  }

  // Group uncovered estimates by currency so distinct currencies never collide or blend.
  const uncoveredByCurrency = new Map<string, MarketplaceOfferCostRow[]>();
  for (const est of remainingEstimates) {
    const list = uncoveredByCurrency.get(est.currency_code) ?? [];
    list.push(est);
    uncoveredByCurrency.set(est.currency_code, list);
  }

  if (uncoveredByCurrency.size === 0 && governingFinalGroups.length === 0) {
    // Missing cost for this offer across the window.
    acc.reviewFlags.push({
      code: 'missing_cost',
      severity: 'action_required',
      message: `No active cost entry covers supplier offer "${offer.supplier_offer_id}" for pool "${poolId}" in the requested window.`,
      supplierOfferId: offer.supplier_offer_id,
      obligationKey: null,
      clientId: targetClientId ?? null,
      clientContractId: binding?.client_contract_id ?? null,
      bindingId: binding?.binding_id ?? null,
      poolSubjectMappingId: poolId,
      currencyCode: offer.currency_code,
      unit: poolUnit,
      estimatedAmount: null,
      finalAmount: null,
      deltaAmount: null,
      expectedQuantity:
        expectedPoolQtyMicro !== null
          ? scaledBigIntToDecimal6(expectedPoolQtyMicro)
          : null,
      statementQuantity: null,
      deltaQuantity: null,
      costEntryIds: [],
      evidenceRefs: [],
      details: {},
    });

    const clippedMissingSegments = refinePoolSegmentsByCostBoundaries(
      poolContext.segments,
      [],
      window,
      clipBounds
    ).filter(isSegmentInClip);
    const buckets = buildPoolBuckets(clippedMissingSegments, binding);
    for (const bucket of buckets) {
      if (!shouldEmitBucket(bucket)) continue;
      acc.lines.push({
        lineKey: `${bucket.key}:missing_cost`,
        attributionKind: bucket.attributionKind,
        isAttributed: bucket.isAttributed,
        costStatus: 'missing_cost',
        clientId: bucket.clientId,
        clientContractId:
          bucket.attributionKind === 'client_contract_binding'
            ? binding!.client_contract_id
            : null,
        contractLineId:
          bucket.attributionKind === 'client_contract_binding'
            ? binding!.contract_line_id
            : null,
        serviceId,
        configId:
          bucket.attributionKind === 'client_contract_binding'
            ? binding!.config_id
            : null,
        bindingId:
          bucket.attributionKind === 'client_contract_binding'
            ? binding!.binding_id
            : null,
        quantityAuthority:
          bucket.attributionKind === 'client_contract_binding'
            ? binding!.quantity_authority
            : null,
        poolSubjectMappingId: poolId,
        subscriptionSubjectMappingId: null,
        supplierOfferId: offer.supplier_offer_id,
        obligationKey: null,
        costEntryId: null,
        sourceKind: null,
        finality: null,
        entryKind: null,
        currencyCode: offer.currency_code,
        unit: poolUnit,
        quantity: scaledBigIntToDecimal6(bucket.quantityMicro),
        unitCost: null,
        totalCost: null,
        allocationShareNumerator: null,
        allocationShareDenominator: null,
        windowStart: bucket.segment.windowStart,
        windowEnd: bucket.segment.windowEnd,
        effectiveStart: null,
        effectiveEnd: null,
        effectiveDateBasis: null,
        observedAt: null,
        statementPeriodStart: null,
        statementPeriodEnd: null,
        sourceEvidenceRef: null,
        replacedEstimatedCostEntryIds: [],
        coveredEstimatedAmount: null,
        shareIds: bucket.shareIds,
        subjectCount: bucket.subjectCount,
      });
    }
    return;
  }

  for (const [currencyCode, currencyEstimates] of Array.from(
    uncoveredByCurrency.entries()
  ).sort(([a], [b]) => a.localeCompare(b))) {
    // Refine segments on BOTH estimate boundaries AND governing final-statement + binding clip boundaries
    // so covered sub-windows are skipped while uncovered sub-windows retain estimated costs with zero drift.
    const refinedSegments = refinePoolSegmentsByCostBoundaries(
      poolContext.segments,
      [...currencyEstimates, ...governingFinalEntries],
      window,
      clipBounds
    );

    const refinedBuckets = buildPoolBuckets(refinedSegments, binding);
    const bucketsBySegment = new Map<number, PoolBucketMeta[]>();
    for (const b of refinedBuckets) {
      const list = bucketsBySegment.get(b.segmentIndex) ?? [];
      list.push(b);
      bucketsBySegment.set(b.segmentIndex, list);
    }

    for (let segIdx = 0; segIdx < refinedSegments.length; segIdx += 1) {
      const seg = refinedSegments[segIdx];
      if (!isSegmentInClip(seg)) continue;
      // Check whether a governing final statement of the same currency covers this segment.
      const coveredByFinal = governingFinalGroups.some((g) => {
        if (g.finalEntry.currency_code !== currencyCode) return false;
        const finWin = getCostEntryWindowMs(g.finalEntry);
        const finEnd = finWin.endMs ?? Number.POSITIVE_INFINITY;
        const segEnd = seg.endMs ?? seg.startMs + 1;
        return finWin.startMs <= seg.startMs && finEnd >= segEnd;
      });
      if (coveredByFinal) continue;

      const resolution = resolveCostCandidatesPure(currencyEstimates, {
        asOf: seg.windowStart,
        costAuthorityPolicy,
        currencyCode,
        preferFinalOverEstimated: false,
      });

      const segBuckets = bucketsBySegment.get(segIdx) ?? [];

      if (resolution.status === 'authority_conflict') {
        acc.reviewFlags.push({
          code: 'ambiguous_cost_basis',
          severity: 'action_required',
          message: `Offer "${offer.supplier_offer_id}" has competing cost sources (${resolution.competingSources.join(', ')}) without a cost_authority_policy.`,
          supplierOfferId: offer.supplier_offer_id,
          obligationKey: null,
          clientId: targetClientId ?? null,
          clientContractId: binding?.client_contract_id ?? null,
          bindingId: binding?.binding_id ?? null,
          poolSubjectMappingId: poolId,
          currencyCode,
          unit: poolUnit,
          estimatedAmount: null,
          finalAmount: null,
          deltaAmount: null,
          expectedQuantity: null,
          statementQuantity: null,
          deltaQuantity: null,
          costEntryIds: resolution.candidates.map((c) => c.cost_entry_id),
          evidenceRefs: resolution.candidates.map((c) => c.source_evidence_ref),
          details: { competingSources: resolution.competingSources },
        });
        for (const bucket of segBuckets) {
          if (!shouldEmitBucket(bucket)) continue;
          acc.lines.push({
            lineKey: `${bucket.key}:ambiguous:${currencyCode}`,
            attributionKind: bucket.attributionKind,
            isAttributed: bucket.isAttributed,
            costStatus: 'ambiguous_cost_basis',
            clientId: bucket.clientId,
            clientContractId:
              bucket.attributionKind === 'client_contract_binding'
                ? binding!.client_contract_id
                : null,
            contractLineId:
              bucket.attributionKind === 'client_contract_binding'
                ? binding!.contract_line_id
                : null,
            serviceId,
            configId:
              bucket.attributionKind === 'client_contract_binding'
                ? binding!.config_id
                : null,
            bindingId:
              bucket.attributionKind === 'client_contract_binding'
                ? binding!.binding_id
                : null,
            quantityAuthority:
              bucket.attributionKind === 'client_contract_binding'
                ? binding!.quantity_authority
                : null,
            poolSubjectMappingId: poolId,
            subscriptionSubjectMappingId: null,
            supplierOfferId: offer.supplier_offer_id,
            obligationKey: null,
            costEntryId: null,
            sourceKind: null,
            finality: 'estimated',
            entryKind: null,
            currencyCode,
            unit: poolUnit,
            quantity: scaledBigIntToDecimal6(bucket.quantityMicro),
            unitCost: null,
            totalCost: null,
            allocationShareNumerator: null,
            allocationShareDenominator: null,
            windowStart: seg.windowStart,
            windowEnd: seg.windowEnd,
            effectiveStart: null,
            effectiveEnd: null,
            effectiveDateBasis: null,
            observedAt: null,
            statementPeriodStart: null,
            statementPeriodEnd: null,
            sourceEvidenceRef: null,
            replacedEstimatedCostEntryIds: [],
            coveredEstimatedAmount: null,
            shareIds: bucket.shareIds,
            subjectCount: bucket.subjectCount,
          });
        }
        continue;
      }

      if (resolution.status !== 'resolved' || !resolution.effectiveCost) {
        continue;
      }

      const cost = resolution.effectiveCost;
      const unitCompatible = !poolUnit || areUnitsCompatible(cost.unit, poolUnit);
      if (!unitCompatible) {
        acc.reviewFlags.push({
          code: 'unit_mismatch',
          severity: 'action_required',
          message: `Cost entry "${cost.cost_entry_id}" unit "${cost.unit}" does not match pool "${poolId}" unit "${poolUnit}".`,
          supplierOfferId: offer.supplier_offer_id,
          obligationKey: cost.obligation_key,
          clientId: targetClientId ?? null,
          clientContractId: binding?.client_contract_id ?? null,
          bindingId: binding?.binding_id ?? null,
          poolSubjectMappingId: poolId,
          currencyCode,
          unit: cost.unit,
          estimatedAmount: null,
          finalAmount: null,
          deltaAmount: null,
          expectedQuantity: null,
          statementQuantity: null,
          deltaQuantity: null,
          costEntryIds: [cost.cost_entry_id],
          evidenceRefs: [cost.source_evidence_ref],
          details: { costUnit: cost.unit, poolUnit },
        });
      }

      // Compute cost per bucket: either statement_charge proportional allocation or unit_cost * qty * (segDur / periodDur).
      let proportionalMap: Map<string, string> | null = null;
      let segTotalWeight = 0n;
      if (unitCompatible && cost.entry_kind === 'statement_charge' && cost.total_amount !== null) {
        const stmtTotalMicro = scaleMicroUnitsByRatio(
          decimal6ToScaledBigInt(String(cost.total_amount)),
          seg.durationWeight,
          seg.totalPeriodWeight
        );
        segTotalWeight = segBuckets.reduce((s, b) => s + b.quantityMicro, 0n);
        if (segTotalWeight > 0n) {
          proportionalMap = new Map(
            allocateAmountProportionallyPure(
              stmtTotalMicro,
              segBuckets.map((b) => ({
                key: b.key,
                weight: b.quantityMicro,
                isResidualBucket: b.isResidualBucket,
              }))
            ).map((r) => [r.key, r.allocatedDecimal6])
          );
        }
      }

      const unitCostNorm =
        cost.unit_cost !== null
          ? normalizeNumeric20_6(String(cost.unit_cost), 'cost.unit_cost', {
              allowNegative: true,
            })
          : null;
      const unitCostMicro =
        unitCostNorm !== null ? decimal6ToScaledBigInt(unitCostNorm) : null;

      for (const bucket of segBuckets) {
        if (!shouldEmitBucket(bucket)) continue;
        let totalCostStr: string | null = null;
        if (unitCompatible) {
          if (proportionalMap) {
            totalCostStr = proportionalMap.get(bucket.key) ?? '0.000000';
          } else if (unitCostMicro !== null) {
            const fullCost = multiplyMicroUnits(unitCostMicro, bucket.quantityMicro);
            const proratedCost = scaleMicroUnitsByRatio(
              fullCost,
              seg.durationWeight,
              seg.totalPeriodWeight
            );
            totalCostStr = scaledBigIntToDecimal6(proratedCost);
          }
        }

        acc.lines.push({
          lineKey: `${bucket.key}:cost:${cost.cost_entry_id}`,
          attributionKind: bucket.attributionKind,
          isAttributed: bucket.isAttributed,
          costStatus: !unitCompatible
            ? 'unit_mismatch'
            : totalCostStr === '0.000000' && bucket.quantityMicro === 0n
              ? 'explicit_zero'
              : totalCostStr !== null
                ? 'resolved'
                : 'missing_cost',
          clientId: bucket.clientId,
          clientContractId:
            bucket.attributionKind === 'client_contract_binding'
              ? binding!.client_contract_id
              : null,
          contractLineId:
            bucket.attributionKind === 'client_contract_binding'
              ? binding!.contract_line_id
              : null,
          serviceId,
          configId:
            bucket.attributionKind === 'client_contract_binding'
              ? binding!.config_id
              : null,
          bindingId:
            bucket.attributionKind === 'client_contract_binding'
              ? binding!.binding_id
              : null,
          quantityAuthority:
            bucket.attributionKind === 'client_contract_binding'
              ? binding!.quantity_authority
              : null,
          poolSubjectMappingId: poolId,
          subscriptionSubjectMappingId: null,
          supplierOfferId: offer.supplier_offer_id,
          obligationKey: cost.obligation_key,
          costEntryId: cost.cost_entry_id,
          sourceKind: cost.source_kind,
          finality: cost.finality,
          entryKind: cost.entry_kind,
          currencyCode: cost.currency_code,
          unit: cost.unit,
          quantity: scaledBigIntToDecimal6(bucket.quantityMicro),
          unitCost: unitCostNorm,
          totalCost: totalCostStr,
          allocationShareNumerator: proportionalMap ? bucket.quantityMicro.toString() : null,
          allocationShareDenominator: proportionalMap ? segTotalWeight.toString() : null,
          windowStart: seg.windowStart,
          windowEnd: seg.windowEnd,
          effectiveStart: toIso(cost.effective_start),
          effectiveEnd: toOptionalIso(cost.effective_end),
          effectiveDateBasis: cost.effective_date_basis,
          observedAt: toIso(cost.observed_at),
          statementPeriodStart: toOptionalIso(cost.statement_period_start),
          statementPeriodEnd: toOptionalIso(cost.statement_period_end),
          sourceEvidenceRef: cost.source_evidence_ref,
          replacedEstimatedCostEntryIds: [],
          coveredEstimatedAmount: null,
          shareIds: bucket.shareIds,
          subjectCount: bucket.subjectCount,
        });
      }
    }
  }
}

// ── Direct (Non-Pool) Offer / Binding / Subscription Cost Evaluation ─────────

async function evaluateDirectOfferForProfitability(
  conn: Knex | Knex.Transaction,
  tenant: string,
  acc: ProfitabilityAccumulator,
  input: {
    readonly attributionKind: 'client_contract_binding' | 'direct_client_account';
    readonly lineKeyPrefix: string;
    readonly clientId: string;
    readonly clientContractId: string | null;
    readonly contractLineId: string | null;
    readonly serviceId: string | null;
    readonly configId: string | null;
    readonly bindingId: string | null;
    readonly quantityAuthority: MarketplaceContractItemBindingWithClientRow['quantity_authority'] | null;
    readonly subscriptionSubjectMappingId: string | null;
    readonly offer: MarketplaceSupplierOfferRow | null;
    readonly competingOfferIds?: readonly string[];
    readonly costAuthorityPolicyOverride?: MarketplaceCostSourceKind | null;
    readonly quantity: string | null;
    readonly quantityStatus: 'available' | 'explicit_zero' | 'missing' | 'stale' | 'unsupported' | 'removed';
    readonly expectedUnit: string | null;
    readonly window: NormalizedProfitabilityTimeWindow;
    readonly fullPeriodWeight?: bigint;
    readonly currencyFilter?: string;
  }
): Promise<void> {
  const { window } = input;
  const windowStart = window.asOf ?? window.periodStart!;
  const windowEnd = window.periodEnd;
  const fullPeriodWeight =
    input.fullPeriodWeight ??
    (window.queryMode === 'period'
      ? BigInt(window.periodEndMs! - window.periodStartMs!)
      : 1n);

  if (input.quantityStatus !== 'available' && input.quantityStatus !== 'explicit_zero' && input.quantityStatus !== 'removed') {
    acc.reviewFlags.push({
      code: 'missing_quantity',
      severity: 'warning',
      message: `Quantity evidence is "${input.quantityStatus}" for ${input.lineKeyPrefix}; refusing to substitute zero.`,
      supplierOfferId: input.offer?.supplier_offer_id ?? null,
      obligationKey: null,
      clientId: input.clientId,
      clientContractId: input.clientContractId,
      bindingId: input.bindingId,
      poolSubjectMappingId: null,
      currencyCode: input.offer?.currency_code ?? null,
      unit: input.expectedUnit,
      estimatedAmount: null,
      finalAmount: null,
      deltaAmount: null,
      expectedQuantity: null,
      statementQuantity: null,
      deltaQuantity: null,
      costEntryIds: [],
      evidenceRefs: [],
      details: { quantityStatus: input.quantityStatus },
    });
  }

  if (!input.offer) {
    const isAmbiguous = (input.competingOfferIds?.length ?? 0) > 1;
    const status = isAmbiguous ? 'ambiguous_cost_basis' : 'missing_cost';
    acc.reviewFlags.push({
      code: isAmbiguous ? 'ambiguous_cost_basis' : 'missing_cost',
      severity: 'action_required',
      message: isAmbiguous
        ? `Multiple supplier offers (${input.competingOfferIds!.join(', ')}) exist for service "${input.serviceId}" without explicit offer selection on ${input.lineKeyPrefix}.`
        : `No mapped supplier offer found for ${input.lineKeyPrefix}.`,
      supplierOfferId: null,
      obligationKey: null,
      clientId: input.clientId,
      clientContractId: input.clientContractId,
      bindingId: input.bindingId,
      poolSubjectMappingId: null,
      currencyCode: null,
      unit: input.expectedUnit,
      estimatedAmount: null,
      finalAmount: null,
      deltaAmount: null,
      expectedQuantity: input.quantity,
      statementQuantity: null,
      deltaQuantity: null,
      costEntryIds: [],
      evidenceRefs: [],
      details: { competingOfferIds: input.competingOfferIds ?? [] },
    });
    acc.lines.push({
      lineKey: `${input.lineKeyPrefix}:${status}`,
      attributionKind: input.attributionKind,
      isAttributed: true,
      costStatus: status,
      clientId: input.clientId,
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      serviceId: input.serviceId,
      configId: input.configId,
      bindingId: input.bindingId,
      quantityAuthority: input.quantityAuthority,
      poolSubjectMappingId: null,
      subscriptionSubjectMappingId: input.subscriptionSubjectMappingId,
      supplierOfferId: null,
      obligationKey: null,
      costEntryId: null,
      sourceKind: null,
      finality: null,
      entryKind: null,
      currencyCode: null,
      unit: input.expectedUnit,
      quantity: input.quantity,
      unitCost: null,
      totalCost: null,
      allocationShareNumerator: null,
      allocationShareDenominator: null,
      windowStart,
      windowEnd,
      effectiveStart: null,
      effectiveEnd: null,
      effectiveDateBasis: null,
      observedAt: null,
      statementPeriodStart: null,
      statementPeriodEnd: null,
      sourceEvidenceRef: null,
      replacedEstimatedCostEntryIds: [],
      coveredEstimatedAmount: null,
      shareIds: [],
      subjectCount: null,
    });
    return;
  }

  const offer = input.offer;
  const costAuthorityPolicy =
    input.costAuthorityPolicyOverride !== undefined
      ? input.costAuthorityPolicyOverride
      : (offer.cost_authority_policy ?? null);

  const rawCostRows = await listOfferCostEntries(conn, tenant, {
    supplierOfferId: offer.supplier_offer_id,
    includeSuperseded: false,
  });

  const reconciliation = reconcileOfferCostEntriesPure({
    supplierOfferId: offer.supplier_offer_id,
    offerCurrencyCode: offer.currency_code,
    entries: rawCostRows,
    window,
    currencyFilter: input.currencyFilter,
    context: {
      clientId: input.clientId,
      clientContractId: input.clientContractId,
      bindingId: input.bindingId,
      poolSubjectMappingId: null,
    },
  });

  acc.reviewFlags.push(...reconciliation.currencyMismatchFlags);
  acc.replacedEstimates.push(...reconciliation.coveredEstimates);

  const qtyMicro =
    input.quantity !== null ? decimal6ToScaledBigInt(input.quantity) : null;

  const alignedFinals = reconciliation.finalGroups.filter(
    (g) => !g.hasCurrencyMismatchWithEstimates || g.coveredEstimates.length > 0
  );
  const mismatchedCurrencyFinals = reconciliation.finalGroups.filter(
    (g) => g.hasCurrencyMismatchWithEstimates && g.coveredEstimates.length === 0
  );

  for (const mismatchGroup of mismatchedCurrencyFinals) {
    const fin = mismatchGroup.finalEntry;
    const { totalMicro, effectiveUnitCost } = resolveStatementTotalMicro(fin, qtyMicro);
    acc.lines.push(
      buildUnmatchedStatementLine({
        lineKey: `${input.lineKeyPrefix}:unmatched_stmt:${fin.cost_entry_id}`,
        entry: fin,
        totalMicro,
        effectiveUnitCost,
        windowStart,
        windowEnd,
        serviceId: input.serviceId,
        poolSubjectMappingId: null,
        subscriptionSubjectMappingId: input.subscriptionSubjectMappingId,
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        configId: input.configId,
        bindingId: input.bindingId,
        replacedEstimatedCostEntryIds: [],
      })
    );
  }

  const directGoverningFinals: typeof alignedFinals = [];
  const directOrphanFinals: typeof alignedFinals = [];
  const directWithCovered = alignedFinals.filter((g) => g.coveredEstimates.length > 0);
  if (directWithCovered.length > 0) {
    directGoverningFinals.push(...directWithCovered);
    directOrphanFinals.push(...alignedFinals.filter((g) => g.coveredEstimates.length === 0));
  } else if (alignedFinals.length > 0) {
    directGoverningFinals.push(alignedFinals[0]);
    directOrphanFinals.push(...alignedFinals.slice(1));
  }

  for (const orphan of directOrphanFinals) {
    const fin = orphan.finalEntry;
    const { totalMicro, effectiveUnitCost } = resolveStatementTotalMicro(fin, null);
    acc.reviewFlags.push({
      code: 'unmatched_final_statement',
      severity: 'action_required',
      message: `Final statement "${fin.cost_entry_id}" (obligation "${fin.obligation_key ?? 'unspecified'}") has no matching estimate or binding obligation; retained in unmatched statements for review.`,
      supplierOfferId: offer.supplier_offer_id,
      obligationKey: fin.obligation_key,
      clientId: input.clientId,
      clientContractId: input.clientContractId,
      bindingId: input.bindingId,
      poolSubjectMappingId: null,
      currencyCode: fin.currency_code,
      unit: fin.unit,
      estimatedAmount: null,
      finalAmount: totalMicro !== null ? scaledBigIntToDecimal6(totalMicro) : null,
      deltaAmount: null,
      expectedQuantity: null,
      statementQuantity:
        fin.quantity != null
          ? normalizeNumeric20_6(String(fin.quantity), 'fin.quantity', {
              allowNegative: true,
            })
          : null,
      deltaQuantity: null,
      costEntryIds: [fin.cost_entry_id],
      evidenceRefs: [fin.source_evidence_ref],
      details: { unmatchedReason: 'no_matching_estimate_or_obligation' },
    });
    acc.lines.push(
      buildUnmatchedStatementLine({
        lineKey: `${input.lineKeyPrefix}:unmatched_stmt:${fin.cost_entry_id}`,
        entry: fin,
        totalMicro,
        effectiveUnitCost,
        windowStart,
        windowEnd,
        serviceId: input.serviceId,
        poolSubjectMappingId: null,
        subscriptionSubjectMappingId: input.subscriptionSubjectMappingId,
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        configId: input.configId,
        bindingId: input.bindingId,
        replacedEstimatedCostEntryIds: [],
      })
    );
  }

  for (const group of directGoverningFinals) {
    const fin = group.finalEntry;
    const finWin = getCostEntryWindowMs(fin);

    let lineWindowStart = windowStart;
    let lineWindowEnd = windowEnd;
    let overlapDurWeight = fullPeriodWeight;
    let statementSpanWeight: bigint | null = null;

    if (window.queryMode === 'period') {
      const pStart = window.periodStartMs!;
      const pEnd = window.periodEndMs!;
      const overlapStart = Math.max(pStart, finWin.startMs);
      const overlapEnd = Math.min(pEnd, finWin.endMs ?? pEnd);
      if (overlapStart >= overlapEnd) {
        continue;
      }
      lineWindowStart = new Date(overlapStart).toISOString();
      lineWindowEnd = new Date(overlapEnd).toISOString();
      overlapDurWeight = BigInt(overlapEnd - overlapStart);
      if (finWin.endMs !== null && finWin.endMs > finWin.startMs) {
        statementSpanWeight = BigInt(finWin.endMs - finWin.startMs);
      }
    }

    const { totalMicro: rawStmtTotalMicro, effectiveUnitCost } =
      resolveStatementTotalMicro(fin, qtyMicro);
    const stmtTotalMicro =
      rawStmtTotalMicro !== null &&
      window.queryMode === 'period' &&
      statementSpanWeight !== null &&
      overlapDurWeight < statementSpanWeight
        ? scaleMicroUnitsByRatio(
            rawStmtTotalMicro,
            overlapDurWeight,
            statementSpanWeight
          )
        : rawStmtTotalMicro;

    const rawCoveredEstMicro = computeCoveredEstimatedTotalMicro(
      group.coveredEstimates,
      qtyMicro,
      costAuthorityPolicy,
      lineWindowStart
    );
    let coveredEstMicro = rawCoveredEstMicro;
    if (rawCoveredEstMicro !== null && window.queryMode === 'period') {
      if (!hasExplicitStatementEstimate(group.coveredEstimates)) {
        coveredEstMicro = scaleMicroUnitsByRatio(
          rawCoveredEstMicro,
          overlapDurWeight,
          fullPeriodWeight
        );
      } else if (
        statementSpanWeight !== null &&
        overlapDurWeight < statementSpanWeight
      ) {
        coveredEstMicro = scaleMicroUnitsByRatio(
          rawCoveredEstMicro,
          overlapDurWeight,
          statementSpanWeight
        );
      }
    }

    if (coveredEstMicro !== null && group.coveredEstimates.length > 0) {
      addReplacedEstimateAmount(
        acc,
        group.coveredEstimates[0].cost_entry_id,
        coveredEstMicro
      );
    }

    if (group.coveredEstimates.length === 0) {
      acc.reviewFlags.push({
        code: 'unmatched_final_statement',
        severity: 'warning',
        message: `Final statement "${fin.cost_entry_id}" for offer "${offer.supplier_offer_id}" has no matching estimated cost entry to reconcile against.`,
        supplierOfferId: offer.supplier_offer_id,
        obligationKey: fin.obligation_key,
        clientId: input.clientId,
        clientContractId: input.clientContractId,
        bindingId: input.bindingId,
        poolSubjectMappingId: null,
        currencyCode: fin.currency_code,
        unit: fin.unit,
        estimatedAmount: null,
        finalAmount:
          stmtTotalMicro !== null ? scaledBigIntToDecimal6(stmtTotalMicro) : null,
        deltaAmount: null,
        expectedQuantity: input.quantity,
        statementQuantity:
          fin.quantity != null
            ? normalizeNumeric20_6(String(fin.quantity), 'fin.quantity', {
                allowNegative: true,
              })
            : null,
        deltaQuantity: null,
        costEntryIds: [fin.cost_entry_id],
        evidenceRefs: [fin.source_evidence_ref],
        details: { unmatchedReason: 'no_matching_estimate' },
      });
    }

    const varianceFlags = evaluateStatementVarianceFlagsPure({
      finalEntry: fin,
      finalTotalMicro: stmtTotalMicro,
      coveredEstimates: group.coveredEstimates,
      coveredEstimatedTotalMicro: coveredEstMicro,
      expectedQuantityMicro: qtyMicro,
      expectedUnit: input.expectedUnit,
      context: {
        clientId: input.clientId,
        clientContractId: input.clientContractId,
        bindingId: input.bindingId,
        poolSubjectMappingId: null,
      },
    });
    acc.reviewFlags.push(...varianceFlags);

    const unitCompatible =
      !input.expectedUnit || areUnitsCompatible(fin.unit, input.expectedUnit);

    acc.lines.push({
      lineKey: `${input.lineKeyPrefix}:cost:${fin.cost_entry_id}`,
      attributionKind: input.attributionKind,
      isAttributed: true,
      costStatus: !unitCompatible
        ? 'unit_mismatch'
        : stmtTotalMicro !== null
          ? 'resolved'
          : 'missing_quantity',
      clientId: input.clientId,
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      serviceId: input.serviceId,
      configId: input.configId,
      bindingId: input.bindingId,
      quantityAuthority: input.quantityAuthority,
      poolSubjectMappingId: null,
      subscriptionSubjectMappingId: input.subscriptionSubjectMappingId,
      supplierOfferId: offer.supplier_offer_id,
      obligationKey: fin.obligation_key,
      costEntryId: fin.cost_entry_id,
      sourceKind: fin.source_kind,
      finality: fin.finality,
      entryKind: fin.entry_kind,
      currencyCode: fin.currency_code,
      unit: fin.unit,
      quantity:
        input.quantity ??
        (fin.quantity != null
          ? normalizeNumeric20_6(String(fin.quantity), 'fin.quantity', {
              allowNegative: true,
            })
          : null),
      unitCost: effectiveUnitCost,
      totalCost:
        unitCompatible && stmtTotalMicro !== null
          ? scaledBigIntToDecimal6(stmtTotalMicro)
          : null,
      allocationShareNumerator: null,
      allocationShareDenominator: null,
      windowStart: lineWindowStart,
      windowEnd: lineWindowEnd,
      effectiveStart: toIso(fin.effective_start),
      effectiveEnd: toOptionalIso(fin.effective_end),
      effectiveDateBasis: fin.effective_date_basis,
      observedAt: toIso(fin.observed_at),
      statementPeriodStart: toOptionalIso(fin.statement_period_start),
      statementPeriodEnd: toOptionalIso(fin.statement_period_end),
      sourceEvidenceRef: fin.source_evidence_ref,
      replacedEstimatedCostEntryIds: group.coveredEstimates.map((e) => e.cost_entry_id),
      coveredEstimatedAmount:
        coveredEstMicro !== null ? scaledBigIntToDecimal6(coveredEstMicro) : null,
      shareIds: [],
      subjectCount: null,
    });
  }

  // Evaluate uncovered estimates grouped distinctly by currency.
  const uncoveredByCurrency = new Map<string, MarketplaceOfferCostRow[]>();
  for (const est of reconciliation.uncoveredEstimates) {
    const list = uncoveredByCurrency.get(est.currency_code) ?? [];
    list.push(est);
    uncoveredByCurrency.set(est.currency_code, list);
  }

  if (alignedFinals.length === 0 && uncoveredByCurrency.size === 0) {
    acc.reviewFlags.push({
      code: 'missing_cost',
      severity: 'action_required',
      message: `No active cost entry covers supplier offer "${offer.supplier_offer_id}" in the requested window.`,
      supplierOfferId: offer.supplier_offer_id,
      obligationKey: null,
      clientId: input.clientId,
      clientContractId: input.clientContractId,
      bindingId: input.bindingId,
      poolSubjectMappingId: null,
      currencyCode: offer.currency_code,
      unit: input.expectedUnit,
      estimatedAmount: null,
      finalAmount: null,
      deltaAmount: null,
      expectedQuantity: input.quantity,
      statementQuantity: null,
      deltaQuantity: null,
      costEntryIds: [],
      evidenceRefs: [],
      details: {},
    });
    acc.lines.push({
      lineKey: `${input.lineKeyPrefix}:missing_cost`,
      attributionKind: input.attributionKind,
      isAttributed: true,
      costStatus: 'missing_cost',
      clientId: input.clientId,
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      serviceId: input.serviceId,
      configId: input.configId,
      bindingId: input.bindingId,
      quantityAuthority: input.quantityAuthority,
      poolSubjectMappingId: null,
      subscriptionSubjectMappingId: input.subscriptionSubjectMappingId,
      supplierOfferId: offer.supplier_offer_id,
      obligationKey: null,
      costEntryId: null,
      sourceKind: null,
      finality: null,
      entryKind: null,
      currencyCode: offer.currency_code,
      unit: input.expectedUnit,
      quantity: input.quantity,
      unitCost: null,
      totalCost: null,
      allocationShareNumerator: null,
      allocationShareDenominator: null,
      windowStart,
      windowEnd,
      effectiveStart: null,
      effectiveEnd: null,
      effectiveDateBasis: null,
      observedAt: null,
      statementPeriodStart: null,
      statementPeriodEnd: null,
      sourceEvidenceRef: null,
      replacedEstimatedCostEntryIds: [],
      coveredEstimatedAmount: null,
      shareIds: [],
      subjectCount: null,
    });
    return;
  }

  for (const [currencyCode, currencyEstimates] of Array.from(
    uncoveredByCurrency.entries()
  ).sort(([a], [b]) => a.localeCompare(b))) {
    // Build sub-windows split on BOTH estimate boundaries AND governing final-statement
    // boundaries so covered sub-windows are skipped while uncovered sub-windows retain
    // estimated costs with zero double counting and zero dropped days.
    const subWindows: Array<{
      startMs: number;
      endMs: number | null;
      startIso: string;
      endIso: string | null;
      durWeight: bigint;
      totalWeight: bigint;
    }> = [];

    if (window.queryMode === 'as_of') {
      subWindows.push({
        startMs: window.asOfMs!,
        endMs: null,
        startIso: window.asOf!,
        endIso: null,
        durWeight: 1n,
        totalWeight: 1n,
      });
    } else {
      const pStart = window.periodStartMs!;
      const pEnd = window.periodEndMs!;
      const bounds = new Set<number>([pStart, pEnd]);
      for (const est of currencyEstimates) {
        const w = getCostEntryWindowMs(est);
        if (w.startMs > pStart && w.startMs < pEnd) bounds.add(w.startMs);
        if (w.endMs !== null && w.endMs > pStart && w.endMs < pEnd) bounds.add(w.endMs);
      }
      for (const g of directGoverningFinals) {
        if (g.finalEntry.currency_code !== currencyCode) continue;
        const w = getCostEntryWindowMs(g.finalEntry);
        if (w.startMs > pStart && w.startMs < pEnd) bounds.add(w.startMs);
        if (w.endMs !== null && w.endMs > pStart && w.endMs < pEnd) bounds.add(w.endMs);
      }
      const sortedPts = Array.from(bounds).sort((a, b) => a - b);
      for (let i = 0; i < sortedPts.length - 1; i += 1) {
        subWindows.push({
          startMs: sortedPts[i],
          endMs: sortedPts[i + 1],
          startIso: new Date(sortedPts[i]).toISOString(),
          endIso: new Date(sortedPts[i + 1]).toISOString(),
          durWeight: BigInt(sortedPts[i + 1] - sortedPts[i]),
          totalWeight: fullPeriodWeight,
        });
      }
    }

    for (let idx = 0; idx < subWindows.length; idx += 1) {
      const sw = subWindows[idx];
      const coveredByFinal = directGoverningFinals.some((g) => {
        if (g.finalEntry.currency_code !== currencyCode) return false;
        const finWin = getCostEntryWindowMs(g.finalEntry);
        const finEnd = finWin.endMs ?? Number.POSITIVE_INFINITY;
        const swEnd = sw.endMs ?? sw.startMs + 1;
        return finWin.startMs <= sw.startMs && finEnd >= swEnd;
      });
      if (coveredByFinal) continue;

      const resolution = resolveCostCandidatesPure(currencyEstimates, {
        asOf: sw.startIso,
        costAuthorityPolicy,
        currencyCode,
        preferFinalOverEstimated: false,
      });

      if (resolution.status === 'authority_conflict') {
        acc.reviewFlags.push({
          code: 'ambiguous_cost_basis',
          severity: 'action_required',
          message: `Offer "${offer.supplier_offer_id}" has competing cost sources (${resolution.competingSources.join(', ')}) without a cost_authority_policy.`,
          supplierOfferId: offer.supplier_offer_id,
          obligationKey: null,
          clientId: input.clientId,
          clientContractId: input.clientContractId,
          bindingId: input.bindingId,
          poolSubjectMappingId: null,
          currencyCode,
          unit: input.expectedUnit,
          estimatedAmount: null,
          finalAmount: null,
          deltaAmount: null,
          expectedQuantity: input.quantity,
          statementQuantity: null,
          deltaQuantity: null,
          costEntryIds: resolution.candidates.map((c) => c.cost_entry_id),
          evidenceRefs: resolution.candidates.map((c) => c.source_evidence_ref),
          details: { competingSources: resolution.competingSources },
        });
        acc.lines.push({
          lineKey: `${input.lineKeyPrefix}:seg:${idx}:ambiguous:${currencyCode}`,
          attributionKind: input.attributionKind,
          isAttributed: true,
          costStatus: 'ambiguous_cost_basis',
          clientId: input.clientId,
          clientContractId: input.clientContractId,
          contractLineId: input.contractLineId,
          serviceId: input.serviceId,
          configId: input.configId,
          bindingId: input.bindingId,
          quantityAuthority: input.quantityAuthority,
          poolSubjectMappingId: null,
          subscriptionSubjectMappingId: input.subscriptionSubjectMappingId,
          supplierOfferId: offer.supplier_offer_id,
          obligationKey: null,
          costEntryId: null,
          sourceKind: null,
          finality: 'estimated',
          entryKind: null,
          currencyCode,
          unit: input.expectedUnit,
          quantity: input.quantity,
          unitCost: null,
          totalCost: null,
          allocationShareNumerator: null,
          allocationShareDenominator: null,
          windowStart: sw.startIso,
          windowEnd: sw.endIso,
          effectiveStart: null,
          effectiveEnd: null,
          effectiveDateBasis: null,
          observedAt: null,
          statementPeriodStart: null,
          statementPeriodEnd: null,
          sourceEvidenceRef: null,
          replacedEstimatedCostEntryIds: [],
          coveredEstimatedAmount: null,
          shareIds: [],
          subjectCount: null,
        });
        continue;
      }

      if (resolution.status !== 'resolved' || !resolution.effectiveCost) continue;
      const cost = resolution.effectiveCost;

      const unitCompatible =
        !input.expectedUnit || areUnitsCompatible(cost.unit, input.expectedUnit);
      if (!unitCompatible) {
        acc.reviewFlags.push({
          code: 'unit_mismatch',
          severity: 'action_required',
          message: `Cost entry "${cost.cost_entry_id}" unit "${cost.unit}" does not match expected unit "${input.expectedUnit}".`,
          supplierOfferId: offer.supplier_offer_id,
          obligationKey: cost.obligation_key,
          clientId: input.clientId,
          clientContractId: input.clientContractId,
          bindingId: input.bindingId,
          poolSubjectMappingId: null,
          currencyCode,
          unit: cost.unit,
          estimatedAmount: null,
          finalAmount: null,
          deltaAmount: null,
          expectedQuantity: input.quantity,
          statementQuantity: null,
          deltaQuantity: null,
          costEntryIds: [cost.cost_entry_id],
          evidenceRefs: [cost.source_evidence_ref],
          details: { costUnit: cost.unit, expectedUnit: input.expectedUnit },
        });
      }

      const unitCostNorm =
        cost.unit_cost !== null
          ? normalizeNumeric20_6(String(cost.unit_cost), 'cost.unit_cost', {
              allowNegative: true,
            })
          : null;

      let totalCostMicro: bigint | null = null;
      if (unitCompatible) {
        if (cost.entry_kind === 'statement_charge' && cost.total_amount !== null) {
          totalCostMicro = scaleMicroUnitsByRatio(
            decimal6ToScaledBigInt(String(cost.total_amount)),
            sw.durWeight,
            sw.totalWeight
          );
        } else if (unitCostNorm !== null && qtyMicro !== null) {
          const full = multiplyMicroUnits(decimal6ToScaledBigInt(unitCostNorm), qtyMicro);
          totalCostMicro = scaleMicroUnitsByRatio(full, sw.durWeight, sw.totalWeight);
        }
      }

      acc.lines.push({
        lineKey: `${input.lineKeyPrefix}:seg:${idx}:cost:${cost.cost_entry_id}`,
        attributionKind: input.attributionKind,
        isAttributed: true,
        costStatus: !unitCompatible
          ? 'unit_mismatch'
          : qtyMicro === null && cost.entry_kind === 'unit_cost'
            ? 'missing_quantity'
            : totalCostMicro === 0n && qtyMicro === 0n
              ? 'explicit_zero'
              : totalCostMicro !== null
                ? 'resolved'
                : 'missing_cost',
        clientId: input.clientId,
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        serviceId: input.serviceId,
        configId: input.configId,
        bindingId: input.bindingId,
        quantityAuthority: input.quantityAuthority,
        poolSubjectMappingId: null,
        subscriptionSubjectMappingId: input.subscriptionSubjectMappingId,
        supplierOfferId: offer.supplier_offer_id,
        obligationKey: cost.obligation_key,
        costEntryId: cost.cost_entry_id,
        sourceKind: cost.source_kind,
        finality: cost.finality,
        entryKind: cost.entry_kind,
        currencyCode: cost.currency_code,
        unit: cost.unit,
        quantity: input.quantity,
        unitCost: unitCostNorm,
        totalCost:
          totalCostMicro !== null ? scaledBigIntToDecimal6(totalCostMicro) : null,
        allocationShareNumerator: null,
        allocationShareDenominator: null,
        windowStart: sw.startIso,
        windowEnd: sw.endIso,
        effectiveStart: toIso(cost.effective_start),
        effectiveEnd: toOptionalIso(cost.effective_end),
        effectiveDateBasis: cost.effective_date_basis,
        observedAt: toIso(cost.observed_at),
        statementPeriodStart: toOptionalIso(cost.statement_period_start),
        statementPeriodEnd: toOptionalIso(cost.statement_period_end),
        sourceEvidenceRef: cost.source_evidence_ref,
        replacedEstimatedCostEntryIds: [],
        coveredEstimatedAmount: null,
        shareIds: [],
        subjectCount: null,
      });
    }
  }
}

// ── Binding Evaluation (Shared by Contract & Client Scopes) ──────────────────

async function evaluateContractBindingForProfitability(
  conn: Knex | Knex.Transaction,
  tenant: string,
  acc: ProfitabilityAccumulator,
  input: {
    readonly binding: MarketplaceContractItemBindingWithClientRow;
    readonly window: NormalizedProfitabilityTimeWindow;
    readonly fundingMeasures?: readonly string[];
    readonly currencyFilter?: string;
    readonly explicitSupplierOfferId?: string;
    readonly coveredPoolIds?: Set<string>;
    readonly coveredSubscriptionIds?: Set<string>;
    readonly coveredOfferIds?: Set<string>;
  }
): Promise<void> {
  const { binding, window } = input;
  const scoped = tenantDb(conn, tenant);

  const bindingWindowClip = clipWindowToBindingInterval(window, binding);
  if (!bindingWindowClip) {
    return;
  }
  const { clippedWindow, bindingClip, fullPeriodWeight } = bindingWindowClip;

  let subjectMapping: MarketplaceSubjectMappingRow | null = null;
  if (binding.subject_mapping_id) {
    subjectMapping =
      (await scoped
        .table<MarketplaceSubjectMappingRow>(MARKETPLACE_CATALOG_TABLES.subjectMappings)
        .where({ subject_mapping_id: binding.subject_mapping_id })
        .first()) ?? null;
  }

  // Case 1: Pool-backed binding (`assigned` or `cost_only`/`contracted`/`procured` linked to a pool).
  if (subjectMapping && subjectMapping.subject_family === 'pool') {
    input.coveredPoolIds?.add(subjectMapping.subject_mapping_id);
    if (binding.supplier_offer_id) {
      input.coveredOfferIds?.add(binding.supplier_offer_id);
    }

    const poolContext = await loadPoolContextForProfitability(
      conn,
      tenant,
      subjectMapping.subject_mapping_id,
      window,
      input.fundingMeasures
    );

    // For `assigned` or `cost_only` on a pool: attribute ONLY this client's allocated pool
    // share across the binding's active interval (never double-counting contiguous handoffs).
    if (
      binding.quantity_authority === 'assigned' ||
      binding.quantity_authority === 'cost_only'
    ) {
      await evaluatePoolForProfitability(conn, tenant, acc, {
        poolContext,
        window,
        mode: 'single_client',
        targetClientId: binding.client_id,
        binding,
        bindingClip,
        explicitSupplierOfferId:
          binding.supplier_offer_id ?? input.explicitSupplierOfferId ?? null,
        costAuthorityPolicyOverride: binding.cost_authority_policy ?? undefined,
        currencyFilter: input.currencyFilter,
      });
      return;
    }

    // For `contracted` or `procured` linked to a pool: keep pool residuals visible as metadata
    // and resolve the binding's contracted or pool-funded quantity clipped to the binding interval.
    for (const seg of poolContext.segments) {
      addPoolResidualSummary(acc, seg);
    }

    const selectedOfferId =
      binding.supplier_offer_id ??
      input.explicitSupplierOfferId ??
      poolContext.selectedOfferIdFromMetadata ??
      (poolContext.distinctOfferIds.length === 1
        ? poolContext.distinctOfferIds[0]
        : null);
    const offer = selectedOfferId
      ? await getSupplierOffer(conn, tenant, selectedOfferId)
      : null;

    let quantity: string | null = null;
    let quantityStatus: 'available' | 'explicit_zero' | 'missing' = 'missing';
    if (binding.quantity_authority === 'contracted') {
      const asOfDate = (clippedWindow.asOf ?? clippedWindow.periodStart!).slice(0, 10);
      quantity = await readContractedQuantityAsOf(conn, tenant, {
        contractLineId: binding.contract_line_id,
        serviceId: binding.service_id,
        configId: binding.config_id,
        asOfDate,
      });
      quantityStatus =
        quantity === null
          ? 'missing'
          : decimal6ToScaledBigInt(quantity) === 0n
            ? 'explicit_zero'
            : 'available';
    } else {
      const clippedPoolSegments =
        bindingClip && window.queryMode === 'period'
          ? refinePoolSegmentsByCostBoundaries(poolContext.segments, [], window, [
              bindingClip.startMs,
              bindingClip.endMs,
            ]).filter(
              (seg) =>
                seg.startMs >= bindingClip.startMs && seg.endMs! <= bindingClip.endMs
            )
          : poolContext.segments;
      const poolFundedMicro = computeExpectedPoolQuantityMicro(clippedPoolSegments);
      if (poolFundedMicro !== null) {
        quantity = scaledBigIntToDecimal6(poolFundedMicro);
        quantityStatus = poolFundedMicro === 0n ? 'explicit_zero' : 'available';
      }
    }

    await evaluateDirectOfferForProfitability(conn, tenant, acc, {
      attributionKind: 'client_contract_binding',
      lineKeyPrefix: `binding:${binding.binding_id}`,
      clientId: binding.client_id,
      clientContractId: binding.client_contract_id,
      contractLineId: binding.contract_line_id,
      serviceId: binding.service_id,
      configId: binding.config_id,
      bindingId: binding.binding_id,
      quantityAuthority: binding.quantity_authority,
      subscriptionSubjectMappingId: null,
      offer,
      competingOfferIds:
        selectedOfferId === null ? poolContext.distinctOfferIds : undefined,
      costAuthorityPolicyOverride: binding.cost_authority_policy ?? undefined,
      quantity,
      quantityStatus,
      expectedUnit: binding.unit_of_measure,
      window: clippedWindow,
      fullPeriodWeight,
      currencyFilter: input.currencyFilter,
    });
    return;
  }

  // Case 2: Subscription-backed or offer-only binding.
  if (subjectMapping && subjectMapping.subject_family === 'subscription_term') {
    input.coveredSubscriptionIds?.add(subjectMapping.subject_mapping_id);
  }

  let offer: MarketplaceSupplierOfferRow | null = null;
  let competingOfferIds: string[] = [];

  const preferredOfferId =
    binding.supplier_offer_id ??
    input.explicitSupplierOfferId ??
    subjectMapping?.supplier_offer_id ??
    null;

  if (preferredOfferId) {
    offer = await getSupplierOffer(conn, tenant, preferredOfferId);
  } else {
    const productOffers = await listSupplierOffersForProduct(
      conn,
      tenant,
      binding.service_id
    );
    const mappedOffers = productOffers.filter((o) => o.mapping_status === 'mapped');
    if (mappedOffers.length === 1) {
      offer = mappedOffers[0];
    } else if (mappedOffers.length > 1) {
      competingOfferIds = mappedOffers.map((o) => o.supplier_offer_id).sort();
    }
  }

  if (offer) {
    input.coveredOfferIds?.add(offer.supplier_offer_id);
  }

  let quantity: string | null = null;
  let quantityStatus:
    | 'available'
    | 'explicit_zero'
    | 'missing'
    | 'stale'
    | 'unsupported'
    | 'removed' = 'missing';

  if (
    binding.quantity_authority === 'procured' &&
    subjectMapping &&
    subjectMapping.subject_family === 'subscription_term'
  ) {
    const subQty = await readSubscriptionQuantityForWindow(
      conn,
      tenant,
      subjectMapping,
      clippedWindow,
      input.fundingMeasures
    );
    quantity = subQty.quantity;
    quantityStatus = subQty.status;
  } else if (
    binding.quantity_authority === 'cost_only' &&
    subjectMapping &&
    subjectMapping.subject_family === 'subscription_term'
  ) {
    const subQty = await readSubscriptionQuantityForWindow(
      conn,
      tenant,
      subjectMapping,
      clippedWindow,
      input.fundingMeasures
    );
    if (subQty.quantity !== null) {
      quantity = subQty.quantity;
      quantityStatus = subQty.status;
    } else {
      const asOfDate = (clippedWindow.asOf ?? clippedWindow.periodStart!).slice(0, 10);
      quantity = await readContractedQuantityAsOf(conn, tenant, {
        contractLineId: binding.contract_line_id,
        serviceId: binding.service_id,
        configId: binding.config_id,
        asOfDate,
      });
      quantityStatus =
        quantity === null
          ? 'missing'
          : decimal6ToScaledBigInt(quantity) === 0n
            ? 'explicit_zero'
            : 'available';
    }
  } else {
    const asOfDate = (clippedWindow.asOf ?? clippedWindow.periodStart!).slice(0, 10);
    quantity = await readContractedQuantityAsOf(conn, tenant, {
      contractLineId: binding.contract_line_id,
      serviceId: binding.service_id,
      configId: binding.config_id,
      asOfDate,
    });
    quantityStatus =
      quantity === null
        ? 'missing'
        : decimal6ToScaledBigInt(quantity) === 0n
          ? 'explicit_zero'
          : 'available';
  }

  await evaluateDirectOfferForProfitability(conn, tenant, acc, {
    attributionKind: 'client_contract_binding',
    lineKeyPrefix: `binding:${binding.binding_id}`,
    clientId: binding.client_id,
    clientContractId: binding.client_contract_id,
    contractLineId: binding.contract_line_id,
    serviceId: binding.service_id,
    configId: binding.config_id,
    bindingId: binding.binding_id,
    quantityAuthority: binding.quantity_authority,
    subscriptionSubjectMappingId:
      subjectMapping?.subject_family === 'subscription_term'
        ? subjectMapping.subject_mapping_id
        : null,
    offer,
    competingOfferIds,
    costAuthorityPolicyOverride: binding.cost_authority_policy ?? undefined,
    quantity,
    quantityStatus,
    expectedUnit: binding.unit_of_measure,
    window: clippedWindow,
    fullPeriodWeight,
    currencyFilter: input.currencyFilter,
  });
}

// ── Client Scope Unbound Pool & Direct Account Discovery ─────────────────────

async function discoverClientPoolIdsForWindow(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  window: NormalizedProfitabilityTimeWindow
): Promise<string[]> {
  const query = tenantDb(conn, tenant)
    .table<MarketplacePoolAllocationShareRow>(
      MARKETPLACE_POOL_ALLOCATION_TABLES.poolAllocationShares
    )
    .select(
      'pool_subject_mapping_id',
      'client_id',
      'allocation_status',
      'candidate_client_ids',
      'observed_at'
    );

  if (window.queryMode === 'as_of') {
    query
      .where('effective_start', '<=', window.asOf!)
      .andWhere((qb) =>
        qb.whereNull('effective_end').orWhere('effective_end', '>', window.asOf!)
      );
  } else {
    query
      .where('effective_start', '<', window.periodEnd!)
      .andWhere((qb) =>
        qb.whereNull('effective_end').orWhere('effective_end', '>', window.periodStart!)
      );
  }

  const rows = filterByObservedAsOf(await query, window.observedAsOfMs);
  const poolIds = new Set<string>();
  for (const row of rows) {
    if (row.client_id === clientId) {
      poolIds.add(row.pool_subject_mapping_id);
    } else if (
      row.allocation_status === 'conflicting' &&
      asStringArray(row.candidate_client_ids).includes(clientId)
    ) {
      poolIds.add(row.pool_subject_mapping_id);
    }
  }
  return Array.from(poolIds).sort();
}

async function evaluateDirectClientAccountMappings(
  conn: Knex | Knex.Transaction,
  tenant: string,
  acc: ProfitabilityAccumulator,
  input: {
    readonly clientId: string;
    readonly window: NormalizedProfitabilityTimeWindow;
    readonly coveredSubscriptionIds: ReadonlySet<string>;
    readonly coveredOfferIds: ReadonlySet<string>;
    readonly fundingMeasures?: readonly string[];
    readonly currencyFilter?: string;
  }
): Promise<void> {
  const accountMappings = await listAccountMappings(conn, tenant, {
    clientId: input.clientId,
    scopeKind: 'client',
    mappingStatus: 'mapped',
  });
  if (accountMappings.length === 0) return;

  const scoped = tenantDb(conn, tenant);
  const matchedIdentityIds = new Set<string>();

  for (const acct of accountMappings) {
    const identities = await scoped
      .table<MarketplaceExternalIdentityRow>(MARKETPLACE_TABLES.externalIdentities)
      .where({
        connection_id: acct.connection_id,
        account_scope: acct.account_scope,
        provider_namespace: acct.provider_namespace,
      })
      .whereIn('entity_family', ['subscription_term', 'offer']);
    for (const ident of identities) {
      matchedIdentityIds.add(ident.identity_id);
    }
  }

  if (matchedIdentityIds.size === 0) return;
  const identityIdList = Array.from(matchedIdentityIds).sort();

  // Check active pool funding links so subscriptions funding a shared pool are not double-counted here.
  const fundingLinks = await scoped
    .table<MarketplacePoolFundingLinkRow>(
      MARKETPLACE_POOL_ALLOCATION_TABLES.poolFundingLinks
    )
    .where({ status: 'active' });
  const poolFundedSubIds = new Set(
    fundingLinks.map((fl) => fl.subscription_subject_mapping_id)
  );

  // 1. Direct client-mapped subscriptions.
  const subMappings = await scoped
    .table<MarketplaceSubjectMappingRow>(MARKETPLACE_CATALOG_TABLES.subjectMappings)
    .where({ subject_family: 'subscription_term', mapping_status: 'mapped' })
    .whereIn('external_identity_id', identityIdList)
    .orderBy('subject_mapping_id', 'asc');

  const evaluatedOffers = new Set<string>(input.coveredOfferIds);
  const evaluatedSubscriptionIds = new Set<string>(input.coveredSubscriptionIds);

  for (const sub of subMappings) {
    if (evaluatedSubscriptionIds.has(sub.subject_mapping_id)) continue;
    if (poolFundedSubIds.has(sub.subject_mapping_id)) continue;
    evaluatedSubscriptionIds.add(sub.subject_mapping_id);

    let offer: MarketplaceSupplierOfferRow | null = null;
    if (sub.supplier_offer_id) {
      offer = await getSupplierOffer(conn, tenant, sub.supplier_offer_id);
    } else if (sub.service_id) {
      const offers = (
        await listSupplierOffersForProduct(conn, tenant, sub.service_id)
      ).filter((o) => o.mapping_status === 'mapped');
      if (offers.length === 1) offer = offers[0];
    }

    if (offer) {
      // Track offer solely so Step 2 (orphan-offer scan) does not re-emit already-evaluated offers;
      // never skip distinct direct client subscriptions that share a supplier_offer_id.
      evaluatedOffers.add(offer.supplier_offer_id);
    }

    const subQty = await readSubscriptionQuantityForWindow(
      conn,
      tenant,
      sub,
      input.window,
      input.fundingMeasures
    );

    await evaluateDirectOfferForProfitability(conn, tenant, acc, {
      attributionKind: 'direct_client_account',
      lineKeyPrefix: `direct_sub:${sub.subject_mapping_id}`,
      clientId: input.clientId,
      clientContractId: null,
      contractLineId: null,
      serviceId: sub.service_id ?? offer?.service_id ?? null,
      configId: null,
      bindingId: null,
      quantityAuthority: null,
      subscriptionSubjectMappingId: sub.subject_mapping_id,
      offer,
      quantity: subQty.quantity,
      quantityStatus: subQty.status,
      expectedUnit:
        normalizeUnitOfMeasure(sub.unit_of_measure) ??
        normalizeUnitOfMeasure(offer?.unit_of_measure),
      window: input.window,
      currencyFilter: input.currencyFilter,
    });
  }

  // 2. Direct client-mapped offers without a subscription or contract binding (retain unmatched final statements).
  const directOffers = await scoped
    .table<MarketplaceSupplierOfferRow>(MARKETPLACE_CATALOG_TABLES.supplierOffers)
    .whereIn('external_identity_id', identityIdList)
    .orderBy('supplier_offer_id', 'asc');

  for (const offer of directOffers) {
    if (evaluatedOffers.has(offer.supplier_offer_id)) continue;
    evaluatedOffers.add(offer.supplier_offer_id);

    const rawCostRows = await listOfferCostEntries(conn, tenant, {
      supplierOfferId: offer.supplier_offer_id,
      includeSuperseded: false,
    });

    const reconciliation = reconcileOfferCostEntriesPure({
      supplierOfferId: offer.supplier_offer_id,
      offerCurrencyCode: offer.currency_code,
      entries: rawCostRows,
      window: input.window,
      currencyFilter: input.currencyFilter,
      context: {
        clientId: input.clientId,
        clientContractId: null,
        bindingId: null,
        poolSubjectMappingId: null,
      },
    });

    acc.reviewFlags.push(...reconciliation.currencyMismatchFlags);
    acc.replacedEstimates.push(...reconciliation.coveredEstimates);

    for (const group of reconciliation.finalGroups) {
      const fin = group.finalEntry;
      const { totalMicro, effectiveUnitCost } = resolveStatementTotalMicro(fin, null);
      acc.reviewFlags.push({
        code: 'unmatched_final_statement',
        severity: 'action_required',
        message: `Final statement "${fin.cost_entry_id}" for direct client-mapped offer "${offer.supplier_offer_id}" has no matching contract binding or subscription quantity; retained in unmatched statements for review.`,
        supplierOfferId: offer.supplier_offer_id,
        obligationKey: fin.obligation_key,
        clientId: input.clientId,
        clientContractId: null,
        bindingId: null,
        poolSubjectMappingId: null,
        currencyCode: fin.currency_code,
        unit: fin.unit,
        estimatedAmount: null,
        finalAmount: totalMicro !== null ? scaledBigIntToDecimal6(totalMicro) : null,
        deltaAmount: null,
        expectedQuantity: null,
        statementQuantity:
          fin.quantity != null
            ? normalizeNumeric20_6(String(fin.quantity), 'fin.quantity', {
                allowNegative: true,
              })
            : null,
        deltaQuantity: null,
        costEntryIds: [fin.cost_entry_id],
        evidenceRefs: [fin.source_evidence_ref],
        details: { unmatchedReason: 'no_matching_binding_or_subscription' },
      });

      acc.lines.push(
        buildUnmatchedStatementLine({
          lineKey: `direct_offer:${offer.supplier_offer_id}:unmatched_stmt:${fin.cost_entry_id}`,
          entry: fin,
          totalMicro,
          effectiveUnitCost,
          windowStart: input.window.asOf ?? input.window.periodStart!,
          windowEnd: input.window.periodEnd,
          serviceId: offer.service_id,
          poolSubjectMappingId: null,
          subscriptionSubjectMappingId: null,
          clientContractId: null,
          contractLineId: null,
          configId: null,
          bindingId: null,
          replacedEstimatedCostEntryIds: group.coveredEstimates.map(
            (e) => e.cost_entry_id
          ),
        })
      );
    }
  }
}

// ── Public Entry Points ──────────────────────────────────────────────────────

/**
 * Unified dark read-only query entry point for marketplace profitability dated
 * cost & allocation reads, scoped by `client`, `contract`, or `pool`.
 */
export async function readMarketplaceProfitabilityCosts(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadMarketplaceProfitabilityCostsInput
): Promise<MarketplaceProfitabilityReadResult> {
  const validTenant = assertProfitabilityNonEmptyString(tenant, 'tenant');
  const scope = normalizeProfitabilityScope(input.scope);
  const window = normalizeProfitabilityTimeWindow(input);
  const currencyFilter =
    input.currencyCode !== undefined
      ? assertProfitabilityCurrencyCode(input.currencyCode, 'currencyCode')
      : undefined;
  const explicitSupplierOfferId =
    input.supplierOfferId !== undefined
      ? assertProfitabilityNonEmptyString(input.supplierOfferId, 'supplierOfferId')
      : undefined;

  const acc = createAccumulator();
  const scopedDb = tenantDb(conn, validTenant);

  if (scope.kind === 'pool') {
    const poolContext = await loadPoolContextForProfitability(
      conn,
      validTenant,
      scope.poolSubjectMappingId,
      window,
      input.fundingMeasures
    );

    await evaluatePoolForProfitability(conn, validTenant, acc, {
      poolContext,
      window,
      mode: 'full_pool',
      explicitSupplierOfferId: explicitSupplierOfferId ?? null,
      currencyFilter,
    });
  } else if (scope.kind === 'contract') {
    const clientContract = await scopedDb
      .table('client_contracts')
      .where({ client_contract_id: scope.clientContractId })
      .select('client_contract_id', 'client_id', 'contract_id')
      .first();
    if (!clientContract) {
      throw new MarketplaceProfitabilityError(
        'contract_not_found',
        `Client contract "${scope.clientContractId}" was not found in tenant.`
      );
    }

    const bindings = await listContractItemBindings(conn, validTenant, {
      clientContractId: scope.clientContractId,
      contractLineId: scope.contractLineId,
      serviceId: scope.serviceId,
      configId: scope.configId,
      status: 'active',
      ...(window.queryMode === 'as_of'
        ? { activeAsOf: window.asOf! }
        : { periodStart: window.periodStart!, periodEnd: window.periodEnd! }),
    });

    for (const binding of bindings) {
      await evaluateContractBindingForProfitability(conn, validTenant, acc, {
        binding,
        window,
        fundingMeasures: input.fundingMeasures,
        currencyFilter,
        explicitSupplierOfferId,
      });
    }
  } else {
    const clientRow = await scopedDb
      .table('clients')
      .where({ client_id: scope.clientId })
      .select('client_id')
      .first();
    if (!clientRow) {
      throw new MarketplaceProfitabilityError(
        'client_not_found',
        `Client "${scope.clientId}" was not found in tenant.`
      );
    }

    const coveredPoolIds = new Set<string>();
    const coveredSubscriptionIds = new Set<string>();
    const coveredOfferIds = new Set<string>();

    // Path A: Active contract item bindings for this client.
    const bindings = await listContractItemBindings(conn, validTenant, {
      clientId: scope.clientId,
      status: 'active',
      ...(window.queryMode === 'as_of'
        ? { activeAsOf: window.asOf! }
        : { periodStart: window.periodStart!, periodEnd: window.periodEnd! }),
    });

    for (const binding of bindings) {
      await evaluateContractBindingForProfitability(conn, validTenant, acc, {
        binding,
        window,
        fundingMeasures: input.fundingMeasures,
        currencyFilter,
        explicitSupplierOfferId,
        coveredPoolIds,
        coveredSubscriptionIds,
        coveredOfferIds,
      });
    }

    // Path B: Unbound shared-pool client allocations (never double-counting Path A pools).
    const clientPoolIds = await discoverClientPoolIdsForWindow(
      conn,
      validTenant,
      scope.clientId,
      window
    );

    for (const poolId of clientPoolIds) {
      if (coveredPoolIds.has(poolId)) continue;
      const poolContext = await loadPoolContextForProfitability(
        conn,
        validTenant,
        poolId,
        window,
        input.fundingMeasures
      );
      await evaluatePoolForProfitability(conn, validTenant, acc, {
        poolContext,
        window,
        mode: 'single_client',
        targetClientId: scope.clientId,
        explicitSupplierOfferId: explicitSupplierOfferId ?? null,
        currencyFilter,
      });
      coveredPoolIds.add(poolId);
    }

    // Path C: Direct client-mapped account subscriptions & offers (never double-counting Path A/B).
    await evaluateDirectClientAccountMappings(conn, validTenant, acc, {
      clientId: scope.clientId,
      window,
      coveredSubscriptionIds,
      coveredOfferIds,
      fundingMeasures: input.fundingMeasures,
      currencyFilter,
    });
  }

  return buildProfitabilityReadResultPure({
    tenant: validTenant,
    scope,
    window,
    lines: acc.lines,
    replacedEstimates: acc.replacedEstimates,
    replacedEstimateComputedAmounts: acc.replacedEstimateComputedAmounts,
    poolResiduals: acc.poolResiduals,
    reviewFlags: acc.reviewFlags,
  });
}

/**
 * Ergonomic typed wrapper: read dated marketplace profitability costs and
 * allocations attributed to a single client (strict client isolation).
 */
export async function readProfitabilityCostsByClient(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadProfitabilityCostsByClientInput
): Promise<MarketplaceProfitabilityReadResult> {
  const { clientId, ...options } = input;
  return readMarketplaceProfitabilityCosts(conn, tenant, {
    ...options,
    scope: { kind: 'client', clientId },
  });
}

/**
 * Ergonomic typed wrapper: read dated marketplace profitability costs and
 * allocations scoped to an exact client contract assignment (never leaking
 * across shared templates or other clients).
 */
export async function readProfitabilityCostsByContract(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadProfitabilityCostsByContractInput
): Promise<MarketplaceProfitabilityReadResult> {
  const { clientContractId, contractLineId, serviceId, configId, ...options } = input;
  return readMarketplaceProfitabilityCosts(conn, tenant, {
    ...options,
    scope: {
      kind: 'contract',
      clientContractId,
      ...(contractLineId !== undefined ? { contractLineId } : {}),
      ...(serviceId !== undefined ? { serviceId } : {}),
      ...(configId !== undefined ? { configId } : {}),
    },
  });
}

/**
 * Ergonomic typed wrapper: read dated marketplace profitability costs and
 * allocations for a shared pool, including per-client attributed shares and
 * explicitly unattributed pool residual counted exactly once.
 */
export async function readProfitabilityCostsByPool(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadProfitabilityCostsByPoolInput
): Promise<MarketplaceProfitabilityReadResult> {
  const { poolSubjectMappingId, ...options } = input;
  return readMarketplaceProfitabilityCosts(conn, tenant, {
    ...options,
    scope: { kind: 'pool', poolSubjectMappingId },
  });
}
