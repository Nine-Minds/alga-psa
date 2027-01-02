/**
 * Tenant-scoped persistence, lifecycle management, and authorization-enforced
 * internal & client-safe read projections for invoice-linked marketplace
 * licence evidence snapshots (plan pl-1c2265e9, slice S12, features F026, F027).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 * Dark slice: no HTTP routes, UI components, PDF rendering, or menu entries.
 *
 * Lock DAG invariant (preserved everywhere):
 *   lockTenantBilling(tenant) -> invoices FOR UPDATE -> revision/adjustment
 *   rows FOR UPDATE -> marketplace_invoice_evidence_snapshots FOR UPDATE.
 *   Never acquires lockTenantBilling inside snapshot lifecycle helpers that are
 *   invoked from Billing inside an already-locked transaction.
 */
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { isClientUserType, type IUserWithRoles } from '@alga-psa/types';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import {
  getClientIdFromPortalUser,
  getPermittedBillingProfileIdsForPortalUser,
  hasClientBillingReadPermission,
  resolveEffectiveInvoiceBillingProfileId,
} from '@alga-psa/billing/lib/clientPortalAccess';
import { currencyFractionDigits } from '@alga-psa/core';
import {
  assertIsoCurrencyCode,
  normalizeNumeric20_6,
  type MarketplaceCostFinality,
  type MarketplaceCostSourceKind,
} from './catalogMappingContracts';
import {
  marketplaceCatalogTables,
  resolveEffectiveCostsForProduct,
  resolveEffectiveOfferCost,
  type MarketplaceOfferCostRow,
} from './catalogMappingRepository';
import { marketplaceTables } from './evidenceRepository';
import { marketplacePoolAllocationTables } from './poolAllocationRepository';
import type {
  MarketplacePricingMode,
  MarketplacePricingPrecedenceSource,
  MarketplaceRepricingTiming,
} from './pricingPolicyContracts';
import { marketplacePricingTables } from './pricingPolicyRepository';
import {
  classifyInvoiceProtectionPure,
  type MarketplaceBoundInvoiceVersionStamp,
} from './invoiceProtectionContracts';
import {
  loadBoundInvoiceVersionContext,
  type BoundInvoiceItemContext,
} from './invoiceProtectionService';
import {
  MarketplaceInvoiceEvidenceSnapshotError,
  computeSegmentCostAndMarginPure,
  projectClientSafeInvoiceEvidenceSnapshotPure,
  projectInternalInvoiceEvidenceSnapshotPure,
  type MarketplaceClientSafeInvoiceEvidenceSnapshot,
  type MarketplaceInternalInvoiceEvidenceSnapshot,
  type MarketplaceInvoiceEvidenceSegmentKind,
  type MarketplaceInvoiceEvidenceSnapshotRow,
  type MarketplaceInvoiceEvidenceSnapshotSegmentRow,
} from './invoiceEvidenceSnapshotContracts';

// ── Table Accessors ──────────────────────────────────────────────────────────

export const MARKETPLACE_INVOICE_EVIDENCE_SNAPSHOT_TABLES = {
  snapshots: 'marketplace_invoice_evidence_snapshots',
  segments: 'marketplace_invoice_evidence_snapshot_segments',
} as const;

export function marketplaceInvoiceEvidenceSnapshotTables(
  conn: Knex | Knex.Transaction,
  tenant: string
) {
  const db = tenantDb(conn, tenant);
  return {
    snapshots: () =>
      db.table<MarketplaceInvoiceEvidenceSnapshotRow>(
        MARKETPLACE_INVOICE_EVIDENCE_SNAPSHOT_TABLES.snapshots
      ),
    segments: () =>
      db.table<MarketplaceInvoiceEvidenceSnapshotSegmentRow>(
        MARKETPLACE_INVOICE_EVIDENCE_SNAPSHOT_TABLES.segments
      ),
  };
}

// ── Internal Utilities ───────────────────────────────────────────────────────

const LEGACY_ADJUSTMENTS_TABLE = 'contract_recurring_unit_adjustments';
const SEGMENT_ADJUSTMENTS_TABLE = 'contract_recurring_unit_adjustment_segments';

function dateOnly(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const str = String(value ?? '').trim();
  return str.length >= 10 ? str.slice(0, 10) : str;
}

function dateOnlyOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const d = dateOnly(value);
  return d.length >= 10 ? d : null;
}

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const str = String(value).trim();
  if (!str) return null;
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? str : new Date(parsed).toISOString();
}

function addDaysUtc(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function calendarDaysBetween(startDate: string, endDate: string): number {
  const [sy, sm, sd] = startDate.split('-').map(Number);
  const [ey, em, ed] = endDate.split('-').map(Number);
  const startUtc = Date.UTC(sy, sm - 1, sd);
  const endUtc = Date.UTC(ey, em - 1, ed);
  return Math.max(0, Math.round((endUtc - startUtc) / 86_400_000));
}

function uniqueSorted(values: readonly (string | null | undefined)[]): string[] {
  return Array.from(
    new Set(
      values
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim())
        .filter((v) => v.length > 0)
    )
  ).sort();
}

async function hasTableSafe(
  conn: Knex | Knex.Transaction,
  tableName: string
): Promise<boolean> {
  if (!conn || typeof (conn as Knex).schema?.hasTable !== 'function') return false;
  try {
    return await (conn as Knex).schema.hasTable(tableName);
  } catch {
    return false;
  }
}

async function runInTransaction<T>(
  conn: Knex | Knex.Transaction,
  work: (trx: Knex.Transaction) => Promise<T>
): Promise<T> {
  if ((conn as { isTransaction?: boolean }).isTransaction) {
    return work(conn as Knex.Transaction);
  }
  return withTransaction(conn as Knex, work);
}

function compareMergedRevisionsDesc(
  a: { effective_period_start: string; isAssignment: boolean; version: number; created_at: string | null },
  b: { effective_period_start: string; isAssignment: boolean; version: number; created_at: string | null }
): number {
  if (a.effective_period_start !== b.effective_period_start) {
    return a.effective_period_start > b.effective_period_start ? -1 : 1;
  }
  if (a.isAssignment !== b.isAssignment) return a.isAssignment ? -1 : 1;
  if (a.version !== b.version) return b.version - a.version;
  return (b.created_at ?? '').localeCompare(a.created_at ?? '');
}

// ── Snapshot Build Helpers ───────────────────────────────────────────────────

interface ResolvedPricingAndCostContext {
  pricingMode: MarketplacePricingMode;
  precedenceSource: MarketplacePricingPrecedenceSource;
  policyId: string | null;
  policyVersionId: string | null;
  policyVersionNumber: number | null;
  rateDecimal: string | null;
  repricingTiming: MarketplaceRepricingTiming | null;
  pricingDecisionId: string | null;
  pricingPublicationId: string | null;
  supplierOfferId: string | null;
  costEntryId: string | null;
  costSourceKind: MarketplaceCostSourceKind | null;
  costFinality: MarketplaceCostFinality | null;
  costCurrencyCode: string | null;
  costUnitRate: string | null;
  costEffectiveStart: string | null;
  costObservedAt: string | null;
  costEvidenceRef: string | null;
}

async function resolvePricingAndCostForBoundItem(
  conn: Knex | Knex.Transaction,
  tenant: string,
  item: BoundInvoiceItemContext,
  effectiveRevPricePolicy: 'catalog' | 'override' | null
): Promise<ResolvedPricingAndCostContext> {
  const policyTables = marketplacePricingTables(conn, tenant);

  // 1. Check latest applied publication covering periodStartDate (<= periodStartDate)
  const sortedAppliedPubs = item.appliedPricingPublications
    .filter((pub) => pub.resolved_effective_date <= item.periodStartDate)
    .sort((a, b) => {
      if (a.resolved_effective_date !== b.resolved_effective_date) {
        return a.resolved_effective_date > b.resolved_effective_date ? -1 : 1;
      }
      const pubCmp = (b.published_at ?? '').localeCompare(a.published_at ?? '');
      if (pubCmp !== 0) return pubCmp;
      const createdCmp = (b.created_at ?? '').localeCompare(a.created_at ?? '');
      if (createdCmp !== 0) return createdCmp;
      return b.publication_id.localeCompare(a.publication_id);
    });
  const latestPub = sortedAppliedPubs[0] ?? null;

  let chosenDecisionId: string | null = latestPub?.decision_id ?? null;
  const pricingPublicationId: string | null = latestPub?.publication_id ?? null;

  // 2. If no publication, pick latest applicable persisted pricing decision
  if (!chosenDecisionId && item.pricingDecisions.length > 0) {
    const precedenceRank = (src: string): number => {
      if (src === 'contract_item_fixed') return 4;
      if (src === 'contract_item_override') return 3;
      if (src === 'product_policy') return 2;
      return 1;
    };
    const applicable = item.pricingDecisions
      .filter((d) => d.resolved_effective_date <= item.periodStartDate)
      .sort((a, b) => {
        const rankDiff = precedenceRank(b.precedence_source) - precedenceRank(a.precedence_source);
        if (rankDiff !== 0) return rankDiff;
        if (a.resolved_effective_date !== b.resolved_effective_date) {
          return a.resolved_effective_date > b.resolved_effective_date ? -1 : 1;
        }
        const asOfCmp = (b.evaluation_as_of ?? '').localeCompare(a.evaluation_as_of ?? '');
        if (asOfCmp !== 0) return asOfCmp;
        const createdCmp = (b.created_at ?? '').localeCompare(a.created_at ?? '');
        if (createdCmp !== 0) return createdCmp;
        return b.decision_id.localeCompare(a.decision_id);
      });
    chosenDecisionId = applicable[0]?.decision_id ?? null;
  }

  let decisionRow: Awaited<ReturnType<ReturnType<typeof policyTables.decisions>['first']>> | null = null;
  if (chosenDecisionId) {
    decisionRow =
      (await policyTables
        .decisions()
        .where({ decision_id: chosenDecisionId })
        .first()) ?? null;
  }

  let pricingMode: MarketplacePricingMode =
    effectiveRevPricePolicy === 'catalog' ? 'catalog_price' : 'fixed_rate';
  let precedenceSource: MarketplacePricingPrecedenceSource =
    effectiveRevPricePolicy === 'catalog' ? 'catalog_default' : 'contract_item_fixed';
  let policyId: string | null = null;
  let policyVersionId: string | null = null;
  let policyVersionNumber: number | null = null;
  let rateDecimal: string | null = null;
  let repricingTiming: MarketplaceRepricingTiming | null = null;
  let supplierOfferId: string | null = item.binding.supplier_offer_id ?? null;
  let costAuthorityPolicy: MarketplaceCostSourceKind | null =
    (item.binding.cost_authority_policy as MarketplaceCostSourceKind | null) ?? null;

  let costEntryId: string | null = null;
  let costSourceKind: MarketplaceCostSourceKind | null = null;
  let costFinality: MarketplaceCostFinality | null = null;
  let costCurrencyCode: string | null = null;
  let costUnitRate: string | null = null;
  let costEffectiveStart: string | null = null;
  let costObservedAt: string | null = null;
  let costEvidenceRef: string | null = null;

  if (decisionRow) {
    pricingMode = decisionRow.pricing_mode as MarketplacePricingMode;
    precedenceSource = decisionRow.precedence_source as MarketplacePricingPrecedenceSource;
    policyId = decisionRow.policy_id ?? null;
    policyVersionId = decisionRow.policy_version_id ?? null;
    policyVersionNumber =
      decisionRow.policy_version_number != null ? Number(decisionRow.policy_version_number) : null;
    rateDecimal =
      decisionRow.rate_decimal != null ? String(decisionRow.rate_decimal) : null;
    repricingTiming = (decisionRow.repricing_timing as MarketplaceRepricingTiming | null) ?? null;
    if (decisionRow.supplier_offer_id) {
      supplierOfferId = decisionRow.supplier_offer_id;
    }
    if (decisionRow.cost_entry_id && decisionRow.unit_cost != null) {
      costEntryId = decisionRow.cost_entry_id;
      costSourceKind = (decisionRow.cost_source_kind as MarketplaceCostSourceKind | null) ?? null;
      costFinality = (decisionRow.cost_finality as MarketplaceCostFinality | null) ?? null;
      costUnitRate = String(decisionRow.unit_cost);
      costEffectiveStart = isoOrNull(decisionRow.cost_effective_start);
      costObservedAt = isoOrNull(decisionRow.cost_observed_at);
      costEvidenceRef = decisionRow.cost_evidence_ref ?? null;

      // Load actual cost entry to preserve exact cost currency (never assume sell currency)
      const costRow = await marketplaceCatalogTables(conn, tenant)
        .offerCosts()
        .where({ cost_entry_id: decisionRow.cost_entry_id })
        .first();
      if (costRow) {
        costCurrencyCode = costRow.currency_code;
        costUnitRate = costRow.unit_cost != null ? String(costRow.unit_cost) : costUnitRate;
        costSourceKind = costRow.source_kind;
        costFinality = costRow.finality;
        costEffectiveStart = isoOrNull(costRow.effective_start) ?? costEffectiveStart;
        costObservedAt = isoOrNull(costRow.observed_at) ?? costObservedAt;
        costEvidenceRef = costRow.source_evidence_ref ?? costEvidenceRef;
      } else {
        costCurrencyCode = decisionRow.currency_code ?? null;
      }
    }
  } else {
    // 3. Fallback: inspect active policy assignments overlapping [periodStartIso, periodEndIso)
    const activeAssignments = await policyTables
      .assignments()
      .where({ service_id: item.serviceId, status: 'active' })
      .where('effective_start', '<', item.periodEndIso)
      .where((qb) => {
        qb.whereNull('effective_end').orWhere('effective_end', '>', item.periodStartIso);
      })
      .where((qb) => {
        qb.where({ scope_kind: 'product' }).orWhere((sub) => {
          sub.where({
            scope_kind: 'contract_item',
            client_contract_id: item.clientContractId,
            contract_line_id: item.contractLineId,
          });
          if (item.configId) {
            sub.andWhere((cfgQb) => {
              cfgQb.where({ config_id: item.configId }).orWhereNull('config_id');
            });
          }
        });
      })
      .orderBy('effective_start', 'desc')
      .orderBy('assignment_id', 'asc');

    const contractAssignment =
      activeAssignments.find(
        (a) => a.scope_kind === 'contract_item' && item.configId && a.config_id === item.configId
      ) ??
      activeAssignments.find((a) => a.scope_kind === 'contract_item') ??
      null;
    const productAssignment =
      activeAssignments.find((a) => a.scope_kind === 'product') ?? null;
    const chosenAssignment = contractAssignment ?? productAssignment;

    if (chosenAssignment) {
      if (chosenAssignment.supplier_offer_id) {
        supplierOfferId = chosenAssignment.supplier_offer_id;
      }
      if (chosenAssignment.cost_authority_policy) {
        costAuthorityPolicy = chosenAssignment.cost_authority_policy as MarketplaceCostSourceKind;
      }
      if (chosenAssignment.pricing_override_mode === 'fixed_rate') {
        pricingMode = 'fixed_rate';
        precedenceSource = 'contract_item_fixed';
      } else if (chosenAssignment.policy_id) {
        const version = await policyTables
          .policyVersions()
          .where({ policy_id: chosenAssignment.policy_id })
          .where('effective_start', '<=', item.periodStartIso)
          .where((qb) => {
            qb.whereNull('effective_end').orWhere('effective_end', '>', item.periodStartIso);
          })
          .orderBy('effective_start', 'desc')
          .orderBy('version_number', 'desc')
          .first();
        if (version) {
          pricingMode = version.pricing_mode as MarketplacePricingMode;
          precedenceSource =
            chosenAssignment.scope_kind === 'contract_item'
              ? 'contract_item_override'
              : 'product_policy';
          policyId = version.policy_id;
          policyVersionId = version.policy_version_id;
          policyVersionNumber = Number(version.version_number);
          rateDecimal = version.rate_decimal != null ? String(version.rate_decimal) : null;
          repricingTiming =
            (chosenAssignment.repricing_timing_override as MarketplaceRepricingTiming | null) ??
            (version.repricing_timing as MarketplaceRepricingTiming);
        }
      }
    }
  }

  // 4. Resolve wholesale cost if not yet populated (e.g., fixed_rate / catalog_price / cost_only)
  if (!costEntryId || costUnitRate === null) {
    if (!supplierOfferId && item.binding.subject_mapping_id) {
      const subject = await marketplaceCatalogTables(conn, tenant)
        .subjectMappings()
        .where({ subject_mapping_id: item.binding.subject_mapping_id })
        .first();
      if (subject?.supplier_offer_id) {
        supplierOfferId = subject.supplier_offer_id;
      } else if (subject?.subject_family === 'pool') {
        const links = await marketplacePoolAllocationTables(conn, tenant)
          .poolFundingLinks()
          .where({ pool_subject_mapping_id: subject.subject_mapping_id, status: 'active' })
          .where('effective_start', '<', item.periodEndIso)
          .where((qb) => {
            qb.whereNull('effective_end').orWhere('effective_end', '>', item.periodStartIso);
          });
        if (links.length > 0) {
          const subSubjects = await marketplaceCatalogTables(conn, tenant)
            .subjectMappings()
            .whereIn(
              'subject_mapping_id',
              links.map((l) => l.subscription_subject_mapping_id)
            );
          const distinctOfferIds = uniqueSorted(subSubjects.map((s) => s.supplier_offer_id));
          if (distinctOfferIds.length === 1) {
            supplierOfferId = distinctOfferIds[0];
          }
        }
      }
    }

    let resolvedCostRow: MarketplaceOfferCostRow | null = null;
    if (supplierOfferId) {
      try {
        const res = await resolveEffectiveOfferCost(conn, tenant, {
          supplierOfferId,
          asOf: item.periodStartIso,
          sourceAuthorityOverride: costAuthorityPolicy ?? undefined,
          entryKind: 'unit_cost',
          preferFinalOverEstimated: true,
        });
        if (res.status === 'resolved' && res.effectiveCost) {
          resolvedCostRow = res.effectiveCost;
        }
      } catch {
        // Offer not found or unresolvable — leave cost missing cleanly
      }
    } else {
      // Single-offer product fallback (never guess across multiple competing offers)
      const productCosts = await resolveEffectiveCostsForProduct(conn, tenant, {
        serviceId: item.serviceId,
        asOf: item.periodStartIso,
        entryKind: 'unit_cost',
        preferFinalOverEstimated: true,
      });
      const resolvedEntries = productCosts.filter(
        (pc) => pc.resolution.status === 'resolved' && pc.resolution.effectiveCost != null
      );
      if (resolvedEntries.length === 1) {
        supplierOfferId = resolvedEntries[0].offer.supplier_offer_id;
        resolvedCostRow = resolvedEntries[0].resolution.effectiveCost;
      }
    }

    if (resolvedCostRow && resolvedCostRow.unit_cost != null) {
      costEntryId = resolvedCostRow.cost_entry_id;
      costSourceKind = resolvedCostRow.source_kind;
      costFinality = resolvedCostRow.finality;
      costCurrencyCode = resolvedCostRow.currency_code;
      costUnitRate = String(resolvedCostRow.unit_cost);
      costEffectiveStart = isoOrNull(resolvedCostRow.effective_start);
      costObservedAt = isoOrNull(resolvedCostRow.observed_at);
      costEvidenceRef = resolvedCostRow.source_evidence_ref ?? null;
    }
  }

  return {
    pricingMode,
    precedenceSource,
    policyId,
    policyVersionId,
    policyVersionNumber,
    rateDecimal,
    repricingTiming,
    pricingDecisionId: decisionRow?.decision_id ?? null,
    pricingPublicationId,
    supplierOfferId,
    costEntryId,
    costSourceKind,
    costFinality,
    costCurrencyCode,
    costUnitRate,
    costEffectiveStart,
    costObservedAt,
    costEvidenceRef,
  };
}

async function resolveSourceProvenanceForBoundItem(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  item: BoundInvoiceItemContext,
  extraEvidenceRefs: readonly (string | null | undefined)[]
): Promise<{
  readonly subjectMappingId: string | null;
  readonly observationIds: readonly string[];
  readonly shareIds: readonly string[];
  readonly evidenceRefs: readonly string[];
}> {
  const observationIds: string[] = [];
  const shareIds: string[] = [];
  const evidenceRefs: (string | null | undefined)[] = [...extraEvidenceRefs];

  if (!item.binding.subject_mapping_id) {
    return {
      subjectMappingId: null,
      observationIds: [],
      shareIds: [],
      evidenceRefs: uniqueSorted(evidenceRefs),
    };
  }

  const subject = await marketplaceCatalogTables(conn, tenant)
    .subjectMappings()
    .where({ subject_mapping_id: item.binding.subject_mapping_id })
    .first();
  if (!subject) {
    return {
      subjectMappingId: item.binding.subject_mapping_id,
      observationIds: [],
      shareIds: [],
      evidenceRefs: uniqueSorted(evidenceRefs),
    };
  }

  const obsIdentityPairs: Array<{ connectionId: string; identityId: string }> = [
    { connectionId: subject.connection_id, identityId: subject.external_identity_id },
  ];

  if (subject.subject_family === 'pool') {
    const fundingLinks = await marketplacePoolAllocationTables(conn, tenant)
      .poolFundingLinks()
      .where({ pool_subject_mapping_id: subject.subject_mapping_id, status: 'active' })
      .where('effective_start', '<', item.periodEndIso)
      .where((qb) => {
        qb.whereNull('effective_end').orWhere('effective_end', '>', item.periodStartIso);
      });
    const subIds = fundingLinks.map((l) => l.subscription_subject_mapping_id);
    if (subIds.length > 0) {
      const subSubjects = await marketplaceCatalogTables(conn, tenant)
        .subjectMappings()
        .whereIn('subject_mapping_id', subIds);
      for (const sub of subSubjects) {
        obsIdentityPairs.push({
          connectionId: sub.connection_id,
          identityId: sub.external_identity_id,
        });
      }
    }

    // Strictly filter pool allocation shares to THIS client — never record other
    // clients' shares or pool residuals on a client's invoice evidence snapshot.
    const clientShares = await marketplacePoolAllocationTables(conn, tenant)
      .poolAllocationShares()
      .where({
        pool_subject_mapping_id: subject.subject_mapping_id,
        client_id: clientId,
        allocation_status: 'unique',
      })
      .where('effective_start', '<', item.periodEndIso)
      .where((qb) => {
        qb.whereNull('effective_end').orWhere('effective_end', '>', item.periodStartIso);
      })
      .orderBy('allocation_share_id', 'asc');
    for (const s of clientShares) {
      shareIds.push(s.allocation_share_id);
      if (s.source_observation_id) observationIds.push(s.source_observation_id);
      if (s.source_evidence_ref) evidenceRefs.push(s.source_evidence_ref);
    }
  }

  for (const pair of obsIdentityPairs) {
    const obsRows = await marketplaceTables(conn, tenant)
      .observations()
      .where({
        connection_id: pair.connectionId,
        identity_id: pair.identityId,
      })
      .where((qb) => {
        qb.whereNull('effective_at').orWhere('effective_at', '<', item.periodEndIso);
      })
      .orderBy('observation_id', 'asc')
      .select('observation_id', 'source_evidence_ref');
    for (const obs of obsRows) {
      observationIds.push(obs.observation_id);
      if (obs.source_evidence_ref) evidenceRefs.push(obs.source_evidence_ref);
    }
  }

  return {
    subjectMappingId: subject.subject_mapping_id,
    observationIds: uniqueSorted(observationIds),
    shareIds: uniqueSorted(shareIds),
    evidenceRefs: uniqueSorted(evidenceRefs),
  };
}

interface DraftSegmentPayload {
  segment_kind: MarketplaceInvoiceEvidenceSegmentKind;
  segment_start: string;
  segment_end: string;
  quantity: string;
  prior_quantity: string | null;
  quantity_delta: string | null;
  service_id: string;
  product_name: string;
  product_sku: string | null;
  unit_of_measure: string;
  line_description: string;
  client_id: string;
  client_contract_id: string;
  contract_line_id: string;
  config_id: string | null;
  binding_id: string;
  quantity_authority: string;
  measure: string;
  invoice_charge_item_id: string | null;
  invoice_charge_detail_id: string | null;
  settled_adjustment_id: string | null;
  sell_currency_code: string;
  sell_unit_rate_minor_units: number;
  sell_unit_rate_decimal: string;
  sell_net_amount_minor_units: number;
  sell_tax_amount_minor_units: number;
  pricing_mode: MarketplacePricingMode;
  precedence_source: MarketplacePricingPrecedenceSource;
  policy_id: string | null;
  policy_version_id: string | null;
  policy_version_number: number | null;
  rate_decimal: string | null;
  repricing_timing: MarketplaceRepricingTiming | null;
  pricing_decision_id: string | null;
  pricing_publication_id: string | null;
  revision_id: string | null;
  revision_version: number | null;
  segment_key: string | null;
  subject_mapping_id: string | null;
  observation_ids: readonly string[];
  share_ids: readonly string[];
  evidence_refs: readonly string[];
  supplier_offer_id: string | null;
  cost_entry_id: string | null;
  cost_source_kind: MarketplaceCostSourceKind | null;
  cost_finality: MarketplaceCostFinality | null;
  cost_currency_code: string | null;
  cost_unit_rate: string | null;
  cost_total_amount: string | null;
  cost_effective_start: string | null;
  cost_observed_at: string | null;
  margin_amount_minor_units: number | null;
  margin_rate_decimal: string | null;
  margin_status: 'computed' | 'missing_cost' | 'currency_mismatch' | 'not_applicable';
  is_prorated: boolean;
  covered_days: number | null;
  period_days: number | null;
  proration_factor: string;
  proration_basis: string | null;
}

interface BuiltSnapshotData {
  readonly invoiceRow: {
    invoice_id: string;
    client_id: string;
    invoice_number: string | null;
    status: string;
    currency_code: string;
    billing_period_start: string | null;
    billing_period_end: string | null;
    subtotal_minor_units: number;
    tax_minor_units: number;
    total_amount_minor_units: number;
    finalized_at: string | null;
  };
  readonly stamp: MarketplaceBoundInvoiceVersionStamp;
  readonly segments: readonly DraftSegmentPayload[];
}

async function buildSnapshotDataForInvoice(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    readonly invoiceId: string;
    readonly invoice?: Record<string, unknown> | null;
    readonly verifiedStamp?: MarketplaceBoundInvoiceVersionStamp | null;
  }
): Promise<BuiltSnapshotData | null> {
  const db = tenantDb(conn, tenant);
  const rawInvoice =
    input.invoice ??
    (await db.table('invoices').where({ invoice_id: input.invoiceId }).first());
  if (!rawInvoice || !rawInvoice.client_id) {
    return null;
  }

  const versionCtx = await loadBoundInvoiceVersionContext(conn, tenant, {
    invoiceId: input.invoiceId,
    invoice: rawInvoice,
  });

  if (!versionCtx.hasBoundItems || versionCtx.boundItems.length === 0) {
    return null;
  }

  const stamp = input.verifiedStamp ?? versionCtx.stamp;
  if (!stamp) {
    return null;
  }

  const clientId = String(rawInvoice.client_id);
  const sellCurrencyCode = assertIsoCurrencyCode(
    rawInvoice.currency_code ?? versionCtx.invoiceCurrencyCode ?? 'USD',
    'currency_code'
  );

  // Batch-load service catalog display fields for all bound service_ids
  const serviceIds = uniqueSorted(versionCtx.boundItems.map((b) => b.serviceId));
  const catalogRows = (await db
    .table('service_catalog')
    .whereIn('service_id', serviceIds)
    .select('service_id', 'service_name', 'sku', 'unit_of_measure', 'unit_code', 'description')) as Array<{
    service_id: string;
    service_name: string;
    sku: string | null;
    unit_of_measure: string | null;
    unit_code: string | null;
    description: string | null;
  }>;
  const catalogByServiceId = new Map(catalogRows.map((c) => [String(c.service_id), c]));

  // Batch-load invoice_charges and invoice_charge_details for this invoice
  const chargeRows = (await db
    .table('invoice_charges')
    .where({ invoice_id: input.invoiceId })
    .orderBy('item_id', 'asc')
    .select(
      'item_id',
      'service_id',
      'client_contract_id',
      'description',
      'quantity',
      'unit_price',
      'net_amount',
      'tax_amount',
      'adjustment_source_kind',
      'adjustment_source_id',
      'adjustment_source_revision',
      'adjustment_period_start',
      'adjustment_period_end',
      'unit_label',
      'unit_code'
    )) as Array<{
    item_id: string;
    service_id: string | null;
    client_contract_id: string | null;
    description: string | null;
    quantity: number | string | null;
    unit_price: number | string | null;
    net_amount: number | string | null;
    tax_amount: number | string | null;
    adjustment_source_kind: string | null;
    adjustment_source_id: string | null;
    adjustment_source_revision: number | string | null;
    adjustment_period_start: Date | string | null;
    adjustment_period_end: Date | string | null;
    unit_label: string | null;
    unit_code: string | null;
  }>;
  const chargeById = new Map(chargeRows.map((c) => [String(c.item_id), c]));

  const chargeIds = chargeRows.map((c) => String(c.item_id));
  const detailQuery = db.table('invoice_charge_details as d');
  db.tenantJoin(
    detailQuery,
    'contract_line_service_configuration as cfg',
    'cfg.config_id',
    'd.config_id',
    { type: 'left' }
  );
  const detailRows =
    chargeIds.length > 0
      ? ((await detailQuery
          .whereIn('d.item_id', chargeIds)
          .orderBy('d.service_period_start', 'asc')
          .orderBy('d.item_detail_id', 'asc')
          .select(
            'd.item_detail_id',
            'd.item_id',
            'd.service_id',
            'd.config_id',
            'd.quantity',
            'd.rate',
            'd.service_period_start',
            'd.service_period_end',
            'cfg.contract_line_id'
          )) as Array<{
          item_detail_id: string;
          item_id: string;
          service_id: string | null;
          config_id: string | null;
          quantity: number | string | null;
          rate: number | string | null;
          service_period_start: Date | string | null;
          service_period_end: Date | string | null;
          contract_line_id: string | null;
        }>)
      : [];

  // Load detailed adjustment rows settled on this invoice (legacy + multi-segment)
  interface DetailedAdjustmentRow {
    adjustment_id: string;
    revision_id: string;
    revision_version: number;
    segment_key: string | null;
    contract_line_id: string;
    service_id: string;
    config_id: string | null;
    client_contract_id: string | null;
    adjustment_period_start: string;
    adjustment_period_end: string;
    mid_period_effective_date: string;
    segment_end_date: string;
    previous_quantity: number;
    new_quantity: number;
    quantity_delta: number;
    unit_rate_cents: number;
    covered_days: number;
    full_period_days: number;
    amount_cents: number;
    reason: string;
    settled_charge_id: string | null;
  }

  const detailedAdjByChargeId = new Map<string, DetailedAdjustmentRow>();
  const detailedAdjBySourceId = new Map<string, DetailedAdjustmentRow>();
  const loadDetailedAdjs = async (tableName: string, isSegmentTable: boolean) => {
    if (!(await hasTableSafe(conn, tableName))) return;
    const rows = (await db
      .table(tableName)
      .where({ settled_invoice_id: input.invoiceId, status: 'settled' })
      .orderBy('mid_period_effective_date', 'asc')
      .orderBy('adjustment_id', 'asc')
      .select(
        'adjustment_id',
        'revision_id',
        'revision_version',
        ...(isSegmentTable ? ['segment_key', 'segment_end_date'] : []),
        'contract_line_id',
        'service_id',
        'config_id',
        'client_contract_id',
        'adjustment_period_start',
        'adjustment_period_end',
        'mid_period_effective_date',
        'previous_quantity',
        'new_quantity',
        'quantity_delta',
        'unit_rate_cents',
        'covered_days',
        'full_period_days',
        'amount_cents',
        'reason',
        'settled_charge_id'
      )) as Array<Record<string, unknown>>;

    for (const r of rows) {
      const entry: DetailedAdjustmentRow = {
        adjustment_id: String(r.adjustment_id),
        revision_id: String(r.revision_id),
        revision_version: Number(r.revision_version ?? 1),
        segment_key: isSegmentTable && r.segment_key ? String(r.segment_key) : null,
        contract_line_id: String(r.contract_line_id),
        service_id: String(r.service_id),
        config_id: r.config_id ? String(r.config_id) : null,
        client_contract_id: r.client_contract_id ? String(r.client_contract_id) : null,
        adjustment_period_start: dateOnly(r.adjustment_period_start),
        adjustment_period_end: dateOnly(r.adjustment_period_end),
        mid_period_effective_date: dateOnly(r.mid_period_effective_date),
        segment_end_date: isSegmentTable && r.segment_end_date
          ? dateOnly(r.segment_end_date)
          : dateOnly(r.adjustment_period_end),
        previous_quantity: Number(r.previous_quantity ?? 0),
        new_quantity: Number(r.new_quantity ?? 0),
        quantity_delta: Number(r.quantity_delta ?? 0),
        unit_rate_cents: Math.round(Number(r.unit_rate_cents ?? 0)),
        covered_days: Number(r.covered_days ?? 0),
        full_period_days: Number(r.full_period_days ?? 1),
        amount_cents: Math.round(Number(r.amount_cents ?? 0)),
        reason: String(r.reason ?? ''),
        settled_charge_id: r.settled_charge_id ? String(r.settled_charge_id) : null,
      };
      if (entry.settled_charge_id) {
        detailedAdjByChargeId.set(entry.settled_charge_id, entry);
      }
      const sourceKey = entry.segment_key ? entry.adjustment_id : entry.revision_id;
      detailedAdjBySourceId.set(sourceKey, entry);
    }
  };
  await loadDetailedAdjs(LEGACY_ADJUSTMENTS_TABLE, false);
  await loadDetailedAdjs(SEGMENT_ADJUSTMENTS_TABLE, true);

  // Deterministically order bound items before emitting segments
  const sortedBoundItems = [...versionCtx.boundItems].sort((a, b) => {
    const bindCmp = a.binding.binding_id.localeCompare(b.binding.binding_id);
    if (bindCmp !== 0) return bindCmp;
    const startCmp = a.periodStartDate.localeCompare(b.periodStartDate);
    if (startCmp !== 0) return startCmp;
    return a.periodEndDate.localeCompare(b.periodEndDate);
  });

  const segments: DraftSegmentPayload[] = [];

  for (const item of sortedBoundItems) {
    const product = catalogByServiceId.get(item.serviceId);
    const productName = product?.service_name?.trim() || 'Marketplace Product';
    const productSku = product?.sku != null && product.sku.trim().length > 0 ? product.sku.trim() : null;
    const unitOfMeasure =
      item.binding.unit_of_measure?.trim() ||
      product?.unit_of_measure?.trim() ||
      product?.unit_code?.trim() ||
      'seat';

    // Determine effective standing revision covering periodStartDate
    const mergedRevs = [
      ...item.templateRevisions.map((r) => ({ ...r, isAssignment: false })),
      ...item.assignmentRevisions.map((r) => ({ ...r, isAssignment: true })),
    ]
      .filter((r) => r.effective_period_start <= item.periodStartDate)
      .sort(compareMergedRevisionsDesc);
    const effectiveRev = mergedRevs[0] ?? null;

    const pricingAndCost = await resolvePricingAndCostForBoundItem(
      conn,
      tenant,
      item,
      effectiveRev
        ? effectiveRev.price_policy === 'catalog'
          ? 'catalog'
          : 'override'
        : null
    );

    const provenance = await resolveSourceProvenanceForBoundItem(
      conn,
      tenant,
      clientId,
      item,
      [
        pricingAndCost.costEvidenceRef,
        pricingAndCost.pricingDecisionId ? `pricing_decision:${pricingAndCost.pricingDecisionId}` : null,
        pricingAndCost.pricingPublicationId
          ? `pricing_publication:${pricingAndCost.pricingPublicationId}`
          : null,
      ]
    );

    const fullPeriodDays = calendarDaysBetween(item.periodStartDate, item.periodEndDate);

    // 1. Recurring segments from matched invoice_charge_details
    const recurringChargeIdSet = new Set(item.recurringChargeIds);
    const matchingDetails = detailRows.filter((d) => {
      if (!recurringChargeIdSet.has(String(d.item_id))) return false;
      if (!d.contract_line_id || d.contract_line_id !== item.contractLineId) return false;
      if (item.configId && d.config_id && d.config_id !== item.configId) return false;
      return true;
    });

    // Count details per charge so multi-detail charges allocate net/tax cleanly
    const detailCountByChargeId = new Map<string, number>();
    for (const d of matchingDetails) {
      detailCountByChargeId.set(d.item_id, (detailCountByChargeId.get(d.item_id) ?? 0) + 1);
    }

    for (const detail of matchingDetails) {
      const charge = chargeById.get(String(detail.item_id));
      const detailCount = detailCountByChargeId.get(detail.item_id) ?? 1;

      const segStart = detail.service_period_start
        ? dateOnly(detail.service_period_start)
        : item.periodStartDate;
      let segEnd = item.periodEndDate;
      if (detail.service_period_end) {
        const rawEnd = dateOnly(detail.service_period_end);
        if (rawEnd === item.periodEndDate || addDaysUtc(rawEnd, 1) === item.periodEndDate) {
          segEnd = item.periodEndDate;
        } else if (rawEnd >= segStart) {
          segEnd = addDaysUtc(rawEnd, 1);
        }
      }
      if (segEnd < segStart) segEnd = segStart;

      const segCoveredDays = calendarDaysBetween(segStart, segEnd);
      const effectivePeriodDays = fullPeriodDays > 0 ? fullPeriodDays : segCoveredDays || 1;
      const qtyStr = normalizeNumeric20_6(String(detail.quantity ?? charge?.quantity ?? 0), 'quantity', {
        allowNegative: false,
      });
      const sellUnitRateMinor = Math.round(Number(detail.rate ?? charge?.unit_price ?? 0));
      const sellNetMinor =
        detailCount === 1 && charge?.net_amount != null
          ? Math.round(Number(charge.net_amount))
          : Math.round(Number(detail.quantity ?? 0) * sellUnitRateMinor);
      const sellTaxMinor =
        detailCount === 1 && charge?.tax_amount != null
          ? Math.round(Number(charge.tax_amount))
          : 0;

      const math = computeSegmentCostAndMarginPure({
        segmentKind: 'recurring',
        quantity: qtyStr,
        sellCurrencyCode,
        sellUnitRateMinorUnits: sellUnitRateMinor,
        sellNetAmountMinorUnits: sellNetMinor,
        costCurrencyCode: pricingAndCost.costCurrencyCode,
        costUnitRate: pricingAndCost.costUnitRate,
        coveredDays: segCoveredDays,
        periodDays: effectivePeriodDays,
      });

      const lineDescription =
        charge?.description && charge.description.trim().length > 0
          ? charge.description.trim()
          : productName;

      segments.push({
        segment_kind: 'recurring',
        segment_start: segStart,
        segment_end: segEnd,
        quantity: qtyStr,
        prior_quantity: null,
        quantity_delta: null,
        service_id: item.serviceId,
        product_name: productName,
        product_sku: productSku,
        unit_of_measure: unitOfMeasure,
        line_description: lineDescription,
        client_id: clientId,
        client_contract_id: item.clientContractId,
        contract_line_id: item.contractLineId,
        config_id: detail.config_id ?? item.configId,
        binding_id: item.binding.binding_id,
        quantity_authority: item.binding.quantity_authority,
        measure: item.binding.measure,
        invoice_charge_item_id: String(detail.item_id),
        invoice_charge_detail_id: String(detail.item_detail_id),
        settled_adjustment_id: null,
        sell_currency_code: math.sellCurrencyCode,
        sell_unit_rate_minor_units: sellUnitRateMinor,
        sell_unit_rate_decimal: math.sellUnitRateDecimal,
        sell_net_amount_minor_units: sellNetMinor,
        sell_tax_amount_minor_units: sellTaxMinor,
        pricing_mode: pricingAndCost.pricingMode,
        precedence_source: pricingAndCost.precedenceSource,
        policy_id: pricingAndCost.policyId,
        policy_version_id: pricingAndCost.policyVersionId,
        policy_version_number: pricingAndCost.policyVersionNumber,
        rate_decimal: pricingAndCost.rateDecimal,
        repricing_timing: pricingAndCost.repricingTiming,
        pricing_decision_id: pricingAndCost.pricingDecisionId,
        pricing_publication_id: pricingAndCost.pricingPublicationId,
        revision_id: effectiveRev?.revision_id ?? null,
        revision_version: effectiveRev?.version ?? null,
        segment_key: null,
        subject_mapping_id: provenance.subjectMappingId,
        observation_ids: provenance.observationIds,
        share_ids: provenance.shareIds,
        evidence_refs: uniqueSorted([
          ...provenance.evidenceRefs,
          `charge:${detail.item_id}`,
          `detail:${detail.item_detail_id}`,
        ]),
        supplier_offer_id: pricingAndCost.supplierOfferId,
        cost_entry_id: pricingAndCost.costEntryId,
        cost_source_kind: pricingAndCost.costSourceKind,
        cost_finality: pricingAndCost.costFinality,
        cost_currency_code: math.costCurrencyCode,
        cost_unit_rate: math.costUnitRate,
        cost_total_amount: math.costTotalAmount,
        cost_effective_start: pricingAndCost.costEffectiveStart,
        cost_observed_at: pricingAndCost.costObservedAt,
        margin_amount_minor_units: math.marginAmountMinorUnits,
        margin_rate_decimal: math.marginRateDecimal,
        margin_status: math.marginStatus,
        is_prorated: math.isProrated,
        covered_days: math.coveredDays,
        period_days: math.periodDays,
        proration_factor: math.prorationFactor,
        proration_basis: math.isProrated ? 'daily_calendar' : 'full_period',
      });
    }

    // 2. Mid-period `contract_change` segments ordered chronologically
    const changeEntries = item.contractChangeCharges
      .map((cc) => {
        const charge = chargeById.get(cc.item_id);
        const adj =
          detailedAdjByChargeId.get(cc.item_id) ??
          (cc.adjustment_source_id
            ? detailedAdjBySourceId.get(cc.adjustment_source_id)
            : undefined);
        const segStart =
          adj?.mid_period_effective_date ??
          (charge?.adjustment_period_start
            ? dateOnly(charge.adjustment_period_start)
            : item.periodStartDate);
        const segEnd =
          adj?.segment_end_date ??
          (charge?.adjustment_period_end
            ? dateOnly(charge.adjustment_period_end)
            : item.periodEndDate);
        return { cc, charge, adj, segStart, segEnd };
      })
      .sort((a, b) => {
        const sCmp = a.segStart.localeCompare(b.segStart);
        if (sCmp !== 0) return sCmp;
        const eCmp = a.segEnd.localeCompare(b.segEnd);
        if (eCmp !== 0) return eCmp;
        return a.cc.item_id.localeCompare(b.cc.item_id);
      });

    for (const { cc, charge, adj, segStart, segEnd } of changeEntries) {
      const effectiveSegEnd = segEnd < segStart ? segStart : segEnd;
      const coveredDays =
        adj?.covered_days != null
          ? adj.covered_days
          : calendarDaysBetween(segStart, effectiveSegEnd);
      const periodDays =
        adj?.full_period_days != null && adj.full_period_days > 0
          ? adj.full_period_days
          : fullPeriodDays > 0
            ? fullPeriodDays
            : coveredDays || 1;

      const qtyVal = adj ? adj.new_quantity : Math.max(0, cc.quantity);
      const priorQtyStr = adj
        ? normalizeNumeric20_6(String(adj.previous_quantity), 'prior_quantity', {
            allowNegative: false,
          })
        : null;
      const deltaQtyStr = normalizeNumeric20_6(
        String(adj ? adj.quantity_delta : cc.quantity),
        'quantity_delta',
        { allowNegative: true }
      );
      const qtyStr = normalizeNumeric20_6(String(qtyVal), 'quantity', {
        allowNegative: false,
      });

      const sellUnitRateMinor = Math.round(
        Number(adj?.unit_rate_cents ?? charge?.unit_price ?? cc.unit_price ?? 0)
      );
      const sellNetMinor = Math.round(Number(charge?.net_amount ?? cc.net_amount ?? 0));
      const sellTaxMinor = Math.round(Number(charge?.tax_amount ?? 0));

      const math = computeSegmentCostAndMarginPure({
        segmentKind: 'contract_change',
        quantity: qtyStr,
        quantityDelta: deltaQtyStr,
        sellCurrencyCode,
        sellUnitRateMinorUnits: sellUnitRateMinor,
        sellNetAmountMinorUnits: sellNetMinor,
        costCurrencyCode: pricingAndCost.costCurrencyCode,
        costUnitRate: pricingAndCost.costUnitRate,
        coveredDays,
        periodDays,
      });

      const lineDescription =
        charge?.description && charge.description.trim().length > 0
          ? charge.description.trim()
          : adj?.reason && adj.reason.trim().length > 0
            ? adj.reason.trim()
            : `${productName} adjustment`;

      segments.push({
        segment_kind: 'contract_change',
        segment_start: segStart,
        segment_end: effectiveSegEnd,
        quantity: qtyStr,
        prior_quantity: priorQtyStr,
        quantity_delta: deltaQtyStr,
        service_id: item.serviceId,
        product_name: productName,
        product_sku: productSku,
        unit_of_measure: unitOfMeasure,
        line_description: lineDescription,
        client_id: clientId,
        client_contract_id: item.clientContractId,
        contract_line_id: item.contractLineId,
        config_id: adj?.config_id ?? item.configId,
        binding_id: item.binding.binding_id,
        quantity_authority: item.binding.quantity_authority,
        measure: item.binding.measure,
        invoice_charge_item_id: cc.item_id,
        invoice_charge_detail_id: null,
        settled_adjustment_id: adj?.adjustment_id ?? null,
        sell_currency_code: math.sellCurrencyCode,
        sell_unit_rate_minor_units: sellUnitRateMinor,
        sell_unit_rate_decimal: math.sellUnitRateDecimal,
        sell_net_amount_minor_units: sellNetMinor,
        sell_tax_amount_minor_units: sellTaxMinor,
        pricing_mode: pricingAndCost.pricingMode,
        precedence_source: pricingAndCost.precedenceSource,
        policy_id: pricingAndCost.policyId,
        policy_version_id: pricingAndCost.policyVersionId,
        policy_version_number: pricingAndCost.policyVersionNumber,
        rate_decimal: pricingAndCost.rateDecimal,
        repricing_timing: pricingAndCost.repricingTiming,
        pricing_decision_id: pricingAndCost.pricingDecisionId,
        pricing_publication_id: pricingAndCost.pricingPublicationId,
        revision_id: adj?.revision_id ?? effectiveRev?.revision_id ?? null,
        revision_version: adj?.revision_version ?? cc.adjustment_source_revision ?? null,
        segment_key: adj?.segment_key ?? null,
        subject_mapping_id: provenance.subjectMappingId,
        observation_ids: provenance.observationIds,
        share_ids: provenance.shareIds,
        evidence_refs: uniqueSorted([
          ...provenance.evidenceRefs,
          `charge:${cc.item_id}`,
          adj ? `adjustment:${adj.adjustment_id}` : null,
        ]),
        supplier_offer_id: pricingAndCost.supplierOfferId,
        cost_entry_id: pricingAndCost.costEntryId,
        cost_source_kind: pricingAndCost.costSourceKind,
        cost_finality: pricingAndCost.costFinality,
        cost_currency_code: math.costCurrencyCode,
        cost_unit_rate: math.costUnitRate,
        cost_total_amount: math.costTotalAmount,
        cost_effective_start: pricingAndCost.costEffectiveStart,
        cost_observed_at: pricingAndCost.costObservedAt,
        margin_amount_minor_units: math.marginAmountMinorUnits,
        margin_rate_decimal: math.marginRateDecimal,
        margin_status: math.marginStatus,
        is_prorated: math.isProrated,
        covered_days: math.coveredDays,
        period_days: math.periodDays,
        proration_factor: math.prorationFactor,
        proration_basis: math.isProrated ? 'daily_calendar' : 'full_period',
      });
    }
  }

  if (segments.length === 0) {
    return null;
  }

  return {
    invoiceRow: {
      invoice_id: String(rawInvoice.invoice_id),
      client_id: clientId,
      invoice_number:
        rawInvoice.invoice_number != null ? String(rawInvoice.invoice_number) : null,
      status: String(rawInvoice.status ?? 'draft'),
      currency_code: sellCurrencyCode,
      billing_period_start: dateOnlyOrNull(rawInvoice.billing_period_start),
      billing_period_end: dateOnlyOrNull(rawInvoice.billing_period_end),
      subtotal_minor_units: Math.round(Number(rawInvoice.subtotal ?? 0)),
      tax_minor_units: Math.round(Number(rawInvoice.tax ?? 0)),
      total_amount_minor_units: Math.round(Number(rawInvoice.total_amount ?? 0)),
      finalized_at: isoOrNull(rawInvoice.finalized_at),
    },
    stamp,
    segments,
  };
}

async function persistSnapshotRows(
  trx: Knex.Transaction,
  tenant: string,
  built: BuiltSnapshotData,
  opts: {
    readonly existingHeader: MarketplaceInvoiceEvidenceSnapshotRow | null;
    readonly targetStatus: 'draft' | 'finalized';
    readonly capturedBy: string | null;
    readonly finalizedAtIso: string | null;
    readonly finalizedBy: string | null;
  }
): Promise<MarketplaceInternalInvoiceEvidenceSnapshot> {
  const tables = marketplaceInvoiceEvidenceSnapshotTables(trx, tenant);
  const nowIso = new Date().toISOString();
  const fractionDigits = currencyFractionDigits(built.invoiceRow.currency_code);

  const headerPayload = {
    client_id: built.invoiceRow.client_id,
    invoice_number: built.invoiceRow.invoice_number,
    invoice_status: built.invoiceRow.status,
    snapshot_status: opts.targetStatus,
    currency_code: built.invoiceRow.currency_code,
    currency_fraction_digits: fractionDigits,
    billing_period_start: built.invoiceRow.billing_period_start,
    billing_period_end: built.invoiceRow.billing_period_end,
    subtotal_minor_units: built.invoiceRow.subtotal_minor_units,
    tax_minor_units: built.invoiceRow.tax_minor_units,
    total_amount_minor_units: built.invoiceRow.total_amount_minor_units,
    version_token: built.stamp.versionToken,
    source_version: built.stamp.components.sourceVersion,
    policy_version: built.stamp.components.policyVersion,
    draft_state_version: built.stamp.components.draftStateVersion,
    contract_revision_version: built.stamp.components.contractRevisionVersion,
    binding_ids: JSON.stringify(built.stamp.bindingIds) as unknown as readonly string[],
    segment_count: built.segments.length,
    captured_at: nowIso,
    captured_by: opts.capturedBy ?? opts.existingHeader?.captured_by ?? null,
    finalized_at: opts.targetStatus === 'finalized' ? opts.finalizedAtIso ?? nowIso : null,
    finalized_by: opts.targetStatus === 'finalized' ? opts.finalizedBy : null,
    updated_at: nowIso,
  };

  let headerRow: MarketplaceInvoiceEvidenceSnapshotRow;
  if (opts.existingHeader) {
    const [updated] = await tables
      .snapshots()
      .where({ snapshot_id: opts.existingHeader.snapshot_id })
      .update(headerPayload)
      .returning('*');
    headerRow = updated;
    await tables.segments().where({ snapshot_id: headerRow.snapshot_id }).delete();
  } else {
    const [inserted] = await tables
      .snapshots()
      .insert({
        tenant,
        invoice_id: built.invoiceRow.invoice_id,
        ...headerPayload,
        created_at: nowIso,
      })
      .returning('*');
    headerRow = inserted;
  }

  const insertedSegments: MarketplaceInvoiceEvidenceSnapshotSegmentRow[] = [];
  if (built.segments.length > 0) {
    const rowsToInsert = built.segments.map((seg, ordinal) => ({
      tenant,
      snapshot_id: headerRow.snapshot_id,
      invoice_id: built.invoiceRow.invoice_id,
      segment_ordinal: ordinal,
      segment_kind: seg.segment_kind,
      segment_start: seg.segment_start,
      segment_end: seg.segment_end,
      quantity: seg.quantity,
      prior_quantity: seg.prior_quantity,
      quantity_delta: seg.quantity_delta,
      service_id: seg.service_id,
      product_name: seg.product_name,
      product_sku: seg.product_sku,
      unit_of_measure: seg.unit_of_measure,
      line_description: seg.line_description,
      client_id: seg.client_id,
      client_contract_id: seg.client_contract_id,
      contract_line_id: seg.contract_line_id,
      config_id: seg.config_id,
      binding_id: seg.binding_id,
      quantity_authority: seg.quantity_authority,
      measure: seg.measure,
      invoice_charge_item_id: seg.invoice_charge_item_id,
      invoice_charge_detail_id: seg.invoice_charge_detail_id,
      settled_adjustment_id: seg.settled_adjustment_id,
      sell_currency_code: seg.sell_currency_code,
      sell_unit_rate_minor_units: seg.sell_unit_rate_minor_units,
      sell_unit_rate_decimal: seg.sell_unit_rate_decimal,
      sell_net_amount_minor_units: seg.sell_net_amount_minor_units,
      sell_tax_amount_minor_units: seg.sell_tax_amount_minor_units,
      pricing_mode: seg.pricing_mode,
      precedence_source: seg.precedence_source,
      policy_id: seg.policy_id,
      policy_version_id: seg.policy_version_id,
      policy_version_number: seg.policy_version_number,
      rate_decimal: seg.rate_decimal,
      repricing_timing: seg.repricing_timing,
      pricing_decision_id: seg.pricing_decision_id,
      pricing_publication_id: seg.pricing_publication_id,
      revision_id: seg.revision_id,
      revision_version: seg.revision_version,
      segment_key: seg.segment_key,
      subject_mapping_id: seg.subject_mapping_id,
      observation_ids: JSON.stringify(seg.observation_ids) as unknown as readonly string[],
      share_ids: JSON.stringify(seg.share_ids) as unknown as readonly string[],
      evidence_refs: JSON.stringify(seg.evidence_refs) as unknown as readonly string[],
      supplier_offer_id: seg.supplier_offer_id,
      cost_entry_id: seg.cost_entry_id,
      cost_source_kind: seg.cost_source_kind,
      cost_finality: seg.cost_finality,
      cost_currency_code: seg.cost_currency_code,
      cost_unit_rate: seg.cost_unit_rate,
      cost_total_amount: seg.cost_total_amount,
      cost_effective_start: seg.cost_effective_start,
      cost_observed_at: seg.cost_observed_at,
      margin_amount_minor_units: seg.margin_amount_minor_units,
      margin_rate_decimal: seg.margin_rate_decimal,
      margin_status: seg.margin_status,
      is_prorated: seg.is_prorated,
      covered_days: seg.covered_days,
      period_days: seg.period_days,
      proration_factor: seg.proration_factor,
      proration_basis: seg.proration_basis,
      created_at: nowIso,
    }));

    const inserted = await tables.segments().insert(rowsToInsert).returning('*');
    insertedSegments.push(...inserted);
  }

  return projectInternalInvoiceEvidenceSnapshotPure(headerRow, insertedSegments);
}

// ── Snapshot Lifecycle Services (F026) ───────────────────────────────────────

export interface CaptureDraftInvoiceEvidenceSnapshotInput {
  readonly invoiceId: string;
  readonly invoice?: Record<string, unknown> | null;
  readonly capturedBy?: string | null;
}

export interface CaptureDraftInvoiceEvidenceSnapshotResult {
  readonly action: 'captured' | 'refreshed' | 'skipped_unbound' | 'preserved_finalized';
  readonly snapshot: MarketplaceInternalInvoiceEvidenceSnapshot | null;
}

/**
 * Capture or refresh a draft marketplace evidence snapshot during invoice
 * generation (`createInvoiceFromBillingResultImpl`) or editable draft
 * recalculation (`BillingEngine.recalculateInvoice`).
 *
 * Guarantees:
 *   - Never mutates a finalized/protected invoice or sealed snapshot.
 *   - Produces zero rows for unbound invoices.
 *   - Preserves lock DAG order (never acquires `lockTenantBilling`).
 */
export async function captureDraftInvoiceEvidenceSnapshot(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CaptureDraftInvoiceEvidenceSnapshotInput
): Promise<CaptureDraftInvoiceEvidenceSnapshotResult> {
  return runInTransaction(conn, async (trx) => {
    const tables = marketplaceInvoiceEvidenceSnapshotTables(trx, tenant);
    const existing = await tables
      .snapshots()
      .where({ invoice_id: input.invoiceId })
      .forUpdate()
      .first();

    // Immutable guard: once sealed as finalized, never overwrite.
    if (existing && existing.snapshot_status === 'finalized') {
      const existingSegments = await tables
        .segments()
        .where({ snapshot_id: existing.snapshot_id })
        .orderBy('segment_ordinal', 'asc');
      return {
        action: 'preserved_finalized',
        snapshot: projectInternalInvoiceEvidenceSnapshotPure(existing, existingSegments),
      };
    }

    const db = tenantDb(trx, tenant);
    const invoiceRow =
      input.invoice ??
      (await db.table('invoices').where({ invoice_id: input.invoiceId }).first());
    if (!invoiceRow) {
      return { action: 'skipped_unbound', snapshot: null };
    }

    // Do not mutate snapshots for already-protected invoices (issued / paid / cancelled)
    const protection = classifyInvoiceProtectionPure({
      status: invoiceRow.status as string | null | undefined,
      finalizedAt: invoiceRow.finalized_at as Date | string | null | undefined,
      hasAccountingMapping: false,
      hasExportInProgress: false,
    });
    if (protection.isProtected || protection.isCancelled) {
      if (existing) {
        const existingSegments = await tables
          .segments()
          .where({ snapshot_id: existing.snapshot_id })
          .orderBy('segment_ordinal', 'asc');
        return {
          action: 'preserved_finalized',
          snapshot: projectInternalInvoiceEvidenceSnapshotPure(existing, existingSegments),
        };
      }
      return { action: 'skipped_unbound', snapshot: null };
    }

    const built = await buildSnapshotDataForInvoice(trx, tenant, {
      invoiceId: input.invoiceId,
      invoice: invoiceRow,
    });

    if (!built) {
      // Bound charges were removed from this editable draft -> clean up draft snapshot
      if (existing && existing.snapshot_status === 'draft') {
        await tables.segments().where({ snapshot_id: existing.snapshot_id }).delete();
        await tables.snapshots().where({ snapshot_id: existing.snapshot_id }).delete();
      }
      return { action: 'skipped_unbound', snapshot: null };
    }

    const snapshot = await persistSnapshotRows(trx, tenant, built, {
      existingHeader: existing ?? null,
      targetStatus: 'draft',
      capturedBy: input.capturedBy ?? null,
      finalizedAtIso: null,
      finalizedBy: null,
    });

    return {
      action: existing ? 'refreshed' : 'captured',
      snapshot,
    };
  });
}

export interface FinalizeInvoiceEvidenceSnapshotInput {
  readonly invoiceId: string;
  readonly invoice?: Record<string, unknown> | null;
  readonly finalizedAt?: Date | string | null;
  readonly finalizedBy?: string | null;
  readonly verifiedStamp?: MarketplaceBoundInvoiceVersionStamp | null;
}

export interface FinalizeInvoiceEvidenceSnapshotResult {
  readonly action: 'finalized' | 'already_finalized' | 'skipped_unbound';
  readonly snapshot: MarketplaceInternalInvoiceEvidenceSnapshot | null;
}

/**
 * Capture/refresh from verified finalization inputs and seal the snapshot as
 * immutable (`snapshot_status = 'finalized'`). Invoked inside
 * `finalizeInvoiceWithKnex`'s transaction immediately after S11 finalization
 * verification passes and `invoices` is marked finalized.
 */
export async function finalizeInvoiceEvidenceSnapshot(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: FinalizeInvoiceEvidenceSnapshotInput
): Promise<FinalizeInvoiceEvidenceSnapshotResult> {
  return runInTransaction(conn, async (trx) => {
    const tables = marketplaceInvoiceEvidenceSnapshotTables(trx, tenant);
    const existing = await tables
      .snapshots()
      .where({ invoice_id: input.invoiceId })
      .forUpdate()
      .first();

    // Immutable guard: never overwrite an already-sealed snapshot.
    if (existing && existing.snapshot_status === 'finalized') {
      const existingSegments = await tables
        .segments()
        .where({ snapshot_id: existing.snapshot_id })
        .orderBy('segment_ordinal', 'asc');
      return {
        action: 'already_finalized',
        snapshot: projectInternalInvoiceEvidenceSnapshotPure(existing, existingSegments),
      };
    }

    const db = tenantDb(trx, tenant);
    const invoiceRow =
      input.invoice ??
      (await db.table('invoices').where({ invoice_id: input.invoiceId }).first());
    if (!invoiceRow) {
      return { action: 'skipped_unbound', snapshot: null };
    }

    const built = await buildSnapshotDataForInvoice(trx, tenant, {
      invoiceId: input.invoiceId,
      invoice: invoiceRow,
      verifiedStamp: input.verifiedStamp ?? null,
    });

    if (!built) {
      if (existing && existing.snapshot_status === 'draft') {
        await tables.segments().where({ snapshot_id: existing.snapshot_id }).delete();
        await tables.snapshots().where({ snapshot_id: existing.snapshot_id }).delete();
      }
      return { action: 'skipped_unbound', snapshot: null };
    }

    const finalizedAtIso =
      isoOrNull(input.finalizedAt) ??
      isoOrNull(invoiceRow.finalized_at) ??
      new Date().toISOString();

    const snapshot = await persistSnapshotRows(trx, tenant, built, {
      existingHeader: existing ?? null,
      targetStatus: 'finalized',
      capturedBy: input.finalizedBy ?? existing?.captured_by ?? null,
      finalizedAtIso,
      finalizedBy: input.finalizedBy ?? null,
    });

    return {
      action: 'finalized',
      snapshot,
    };
  });
}

export interface UnfinalizeInvoiceEvidenceSnapshotInput {
  readonly invoiceId: string;
}

export interface UnfinalizeInvoiceEvidenceSnapshotResult {
  readonly action: 'reopened' | 'already_draft' | 'skipped_unbound';
  readonly snapshot: MarketplaceInternalInvoiceEvidenceSnapshot | null;
}

/**
 * Atomically unlock (unseal back to `'draft'`) a saved marketplace invoice
 * licence evidence snapshot when `unfinalizeInvoice` reopens an invoice.
 *
 * Guarantees:
 *   - Preserves Lock DAG order: never acquires `lockTenantBilling`; locks only
 *     the snapshot row via `FOR UPDATE`, strictly downstream of `invoices FOR UPDATE`.
 *   - Refuses with `snapshot_immutable` if the live `invoices` row is still
 *     protected or cancelled, so stray callers cannot unlock finalized snapshots.
 *   - Produces zero writes for unbound/legacy invoices (`skipped_unbound`).
 *   - Retains existing segment rows until the reopened draft is edited/recalculated,
 *     re-finalized, or deleted.
 */
export async function unfinalizeInvoiceEvidenceSnapshot(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: UnfinalizeInvoiceEvidenceSnapshotInput
): Promise<UnfinalizeInvoiceEvidenceSnapshotResult> {
  return runInTransaction(conn, async (trx) => {
    const tables = marketplaceInvoiceEvidenceSnapshotTables(trx, tenant);
    const existing = await tables
      .snapshots()
      .where({ invoice_id: input.invoiceId })
      .forUpdate()
      .first();

    if (!existing) {
      return { action: 'skipped_unbound', snapshot: null };
    }

    const db = tenantDb(trx, tenant);
    const invoiceRow = await db
      .table('invoices')
      .where({ invoice_id: input.invoiceId })
      .first<
        | {
            invoice_id: string;
            status: string | null;
            finalized_at: Date | string | null;
          }
        | undefined
      >('invoice_id', 'status', 'finalized_at');

    const protection = classifyInvoiceProtectionPure({
      status: invoiceRow?.status,
      finalizedAt: invoiceRow?.finalized_at,
      hasAccountingMapping: false,
      hasExportInProgress: false,
    });
    if (!invoiceRow || protection.isProtected || protection.isCancelled) {
      throw new MarketplaceInvoiceEvidenceSnapshotError(
        'snapshot_immutable',
        `Cannot unlock finalized marketplace evidence snapshot for invoice ${input.invoiceId} while the invoice is still finalized, protected, or cancelled.`
      );
    }

    const segments = await tables
      .segments()
      .where({ snapshot_id: existing.snapshot_id })
      .orderBy('segment_ordinal', 'asc');

    if (existing.snapshot_status === 'draft') {
      let header = existing;
      if (existing.invoice_status !== 'draft') {
        const [updated] = await tables
          .snapshots()
          .where({ snapshot_id: existing.snapshot_id })
          .update({
            invoice_status: 'draft',
            updated_at: new Date().toISOString(),
          })
          .returning('*');
        header = updated ?? existing;
      }
      return {
        action: 'already_draft',
        snapshot: projectInternalInvoiceEvidenceSnapshotPure(header, segments),
      };
    }

    const [updatedHeader] = await tables
      .snapshots()
      .where({ snapshot_id: existing.snapshot_id })
      .update({
        snapshot_status: 'draft',
        invoice_status: 'draft',
        finalized_at: null,
        finalized_by: null,
        updated_at: new Date().toISOString(),
      })
      .returning('*');

    return {
      action: 'reopened',
      snapshot: projectInternalInvoiceEvidenceSnapshotPure(updatedHeader, segments),
    };
  });
}

/**
 * Clean up draft snapshot rows before deleting an editable draft invoice
 * (`deleteInvoiceWithKnex`), keeping restrictive composite FKs
 * `(tenant, invoice_id)` intact while protecting finalized snapshots from
 * silent deletion.
 */
export async function deleteDraftInvoiceEvidenceSnapshot(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string
): Promise<{ readonly deleted: boolean }> {
  return runInTransaction(conn, async (trx) => {
    const tables = marketplaceInvoiceEvidenceSnapshotTables(trx, tenant);
    const existing = await tables
      .snapshots()
      .where({ invoice_id: invoiceId })
      .forUpdate()
      .first();

    if (!existing) {
      return { deleted: false };
    }

    if (existing.snapshot_status === 'finalized') {
      throw new MarketplaceInvoiceEvidenceSnapshotError(
        'snapshot_immutable',
        `Cannot delete finalized marketplace evidence snapshot for invoice ${invoiceId}.`
      );
    }

    await tables.segments().where({ snapshot_id: existing.snapshot_id }).delete();
    await tables.snapshots().where({ snapshot_id: existing.snapshot_id }).delete();
    return { deleted: true };
  });
}

// ── Authorized Read Services (F027) ──────────────────────────────────────────

export interface MarketplaceInvoiceEvidenceActor {
  readonly user_id: string;
  readonly tenant?: string | null;
  readonly user_type?: string | null;
  readonly contact_id?: string | null;
  readonly clientId?: string | null;
}

export interface ReadInternalInvoiceEvidenceSnapshotInput {
  readonly invoiceId: string;
  readonly user: MarketplaceInvoiceEvidenceActor;
}

export interface ReadClientSafeInvoiceEvidenceSnapshotInput {
  readonly invoiceId: string;
  readonly user: MarketplaceInvoiceEvidenceActor;
  /**
   * Internal-only flag (e.g., S18 draft PDF preview). Always ignored for
   * client-portal callers, who may strictly only read finalized/issued invoices.
   */
  readonly allowDraftPreviewForInternal?: boolean;
}

function normalizeUserType(
  value: string | null | undefined
): 'internal' | 'client' | 'service' {
  if (value === 'client' || value === 'service' || value === 'internal') {
    return value;
  }
  return 'internal';
}

function assertValidActor(
  user: MarketplaceInvoiceEvidenceActor | null | undefined,
  tenant: string
): void {
  if (!user || typeof user.user_id !== 'string' || user.user_id.trim().length === 0) {
    throw new MarketplaceInvoiceEvidenceSnapshotError(
      'unauthorized',
      'Authentication required to read invoice evidence snapshots.'
    );
  }
  if (user.tenant && user.tenant !== tenant) {
    throw new MarketplaceInvoiceEvidenceSnapshotError(
      'forbidden',
      'Permission denied: cross-tenant invoice evidence snapshot access is not permitted.'
    );
  }
}

async function loadSnapshotPairByInvoiceId(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string
): Promise<{
  readonly header: MarketplaceInvoiceEvidenceSnapshotRow;
  readonly segments: readonly MarketplaceInvoiceEvidenceSnapshotSegmentRow[];
} | null> {
  const tables = marketplaceInvoiceEvidenceSnapshotTables(conn, tenant);
  const header = await tables.snapshots().where({ invoice_id: invoiceId }).first();
  if (!header) {
    return null;
  }
  const segments = await tables
    .segments()
    .where({ snapshot_id: header.snapshot_id })
    .orderBy('segment_ordinal', 'asc');
  return { header, segments };
}

/**
 * Read the full internal invoice evidence snapshot (including wholesale cost,
 * gross margin, pricing policy provenance, and source versions).
 *
 * Enforces:
 *   - Authenticated non-client-portal caller (`!isClientUserType(user.user_type)`).
 *   - `billing:read` RBAC permission.
 *   - Tenant isolation (`tenantDb(conn, tenant)` + caller tenant match).
 *   - Co-managed/client-scope access via `createClientScopeContext`.
 *
 * Returns `null` cleanly for unbound/legacy invoices with no saved snapshot.
 */
export async function readInternalInvoiceEvidenceSnapshot(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadInternalInvoiceEvidenceSnapshotInput
): Promise<MarketplaceInternalInvoiceEvidenceSnapshot | null> {
  assertValidActor(input.user, tenant);

  if (isClientUserType(input.user.user_type)) {
    throw new MarketplaceInvoiceEvidenceSnapshotError(
      'forbidden',
      'Permission denied: client portal users cannot read internal invoice evidence snapshots.'
    );
  }

  const canReadBilling = await hasPermission(
    {
      user_id: input.user.user_id,
      user_type: normalizeUserType(input.user.user_type),
      tenant,
    },
    'billing',
    'read',
    conn
  );
  if (!canReadBilling) {
    throw new MarketplaceInvoiceEvidenceSnapshotError(
      'forbidden',
      'Permission denied: billing:read permission is required to read internal invoice evidence snapshots.'
    );
  }

  const db = tenantDb(conn, tenant);
  const invoice = await db
    .table('invoices')
    .where({ invoice_id: input.invoiceId })
    .first<{ invoice_id: string; client_id: string | null } | undefined>(
      'invoice_id',
      'client_id'
    );
  if (!invoice || !invoice.client_id) {
    return null;
  }

  const clientScope = await createClientScopeContext(
    conn,
    tenant,
    {
      ...input.user,
      tenant,
    } as IUserWithRoles
  );
  if (!(await clientScope.permits('client', String(invoice.client_id)))) {
    throw new MarketplaceInvoiceEvidenceSnapshotError(
      'forbidden',
      'Permission denied: invoice client is outside the caller client scope.'
    );
  }

  const pair = await loadSnapshotPairByInvoiceId(conn, tenant, input.invoiceId);
  if (!pair) {
    return null;
  }

  return projectInternalInvoiceEvidenceSnapshotPure(pair.header, pair.segments);
}

/**
 * Read the strict allowlist client-safe invoice evidence snapshot (sell-side
 * fields only; zero wholesale cost, margin, supplier, policy, or internal
 * provenance keys).
 *
 * Enforces:
 *   - Client-portal callers (`isClientUserType(user.user_type)`):
 *     - `getClientIdFromPortalUser` + `hasClientBillingReadPermission`
 *     - `invoice.client_id === portalClientId`
 *     - billing-profile scope (`getPermittedBillingProfileIdsForPortalUser` +
 *       `resolveEffectiveInvoiceBillingProfileId`)
 *     - strictly issued/finalized invoice (`status !== 'draft'`,
 *       `finalized_at != null`, and `snapshot_status === 'finalized'`).
 *   - Internal callers (e.g., S18 PDF rendering):
 *     - `billing:read` RBAC permission + `createClientScopeContext`
 *     - requires issued/finalized state unless `allowDraftPreviewForInternal` is
 *       explicitly `true`.
 *
 * Returns `null` cleanly for unbound/legacy invoices with no saved snapshot.
 */
export async function readClientSafeInvoiceEvidenceSnapshot(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadClientSafeInvoiceEvidenceSnapshotInput
): Promise<MarketplaceClientSafeInvoiceEvidenceSnapshot | null> {
  assertValidActor(input.user, tenant);

  const db = tenantDb(conn, tenant);

  if (isClientUserType(input.user.user_type)) {
    const portalClientId = await getClientIdFromPortalUser(
      conn,
      { user_type: input.user.user_type, contact_id: input.user.contact_id ?? undefined },
      tenant
    );
    if (!portalClientId) {
      throw new MarketplaceInvoiceEvidenceSnapshotError(
        'forbidden',
        'Permission denied: client portal user is not linked to a client.'
      );
    }

    const canReadClientBilling = await hasClientBillingReadPermission(
      conn,
      { user_id: input.user.user_id },
      tenant
    );
    if (!canReadClientBilling) {
      throw new MarketplaceInvoiceEvidenceSnapshotError(
        'forbidden',
        'Permission denied: client billing read permission is required.'
      );
    }

    const invoice = await db
      .table('invoices')
      .where({ invoice_id: input.invoiceId })
      .first<
        | {
            invoice_id: string;
            client_id: string | null;
            status: string | null;
            finalized_at: Date | string | null;
            billing_profile_id: string | null;
          }
        | undefined
      >('invoice_id', 'client_id', 'status', 'finalized_at', 'billing_profile_id');

    if (!invoice || invoice.client_id !== portalClientId) {
      throw new MarketplaceInvoiceEvidenceSnapshotError(
        'forbidden',
        'Permission denied: invoice access denied.'
      );
    }

    const permittedProfileIds = await getPermittedBillingProfileIdsForPortalUser(
      conn,
      tenant,
      { user_id: input.user.user_id },
      portalClientId
    );
    if (permittedProfileIds !== null) {
      const effectiveProfileId = await resolveEffectiveInvoiceBillingProfileId(
        conn,
        tenant,
        invoice
      );
      if (!effectiveProfileId || !permittedProfileIds.has(effectiveProfileId)) {
        throw new MarketplaceInvoiceEvidenceSnapshotError(
          'forbidden',
          'Permission denied: invoice billing profile is outside portal user scope.'
        );
      }
    }

    const normalizedStatus = String(invoice.status ?? '').trim().toLowerCase();
    if (normalizedStatus === 'draft' || invoice.finalized_at == null) {
      throw new MarketplaceInvoiceEvidenceSnapshotError(
        'not_finalized',
        'Draft or unfinalized invoices are not accessible to client portal users.'
      );
    }

    const pair = await loadSnapshotPairByInvoiceId(conn, tenant, input.invoiceId);
    if (!pair) {
      return null;
    }

    if (pair.header.snapshot_status !== 'finalized') {
      throw new MarketplaceInvoiceEvidenceSnapshotError(
        'not_finalized',
        'Invoice evidence snapshot has not been finalized.'
      );
    }

    return projectClientSafeInvoiceEvidenceSnapshotPure(pair.header, pair.segments);
  }

  // Internal caller explicitly requesting the client-safe projection (e.g., S18 PDF/preview)
  const canReadBilling = await hasPermission(
    {
      user_id: input.user.user_id,
      user_type: normalizeUserType(input.user.user_type),
      tenant,
    },
    'billing',
    'read',
    conn
  );
  if (!canReadBilling) {
    throw new MarketplaceInvoiceEvidenceSnapshotError(
      'forbidden',
      'Permission denied: billing:read permission is required.'
    );
  }

  const invoice = await db
    .table('invoices')
    .where({ invoice_id: input.invoiceId })
    .first<
      | {
          invoice_id: string;
          client_id: string | null;
          status: string | null;
          finalized_at: Date | string | null;
        }
      | undefined
    >('invoice_id', 'client_id', 'status', 'finalized_at');
  if (!invoice || !invoice.client_id) {
    return null;
  }

  const clientScope = await createClientScopeContext(
    conn,
    tenant,
    {
      ...input.user,
      tenant,
    } as IUserWithRoles
  );
  if (!(await clientScope.permits('client', String(invoice.client_id)))) {
    throw new MarketplaceInvoiceEvidenceSnapshotError(
      'forbidden',
      'Permission denied: invoice client is outside the caller client scope.'
    );
  }

  const allowDraftPreview = input.allowDraftPreviewForInternal === true;
  const normalizedStatus = String(invoice.status ?? '').trim().toLowerCase();
  const isIssuedInvoice = normalizedStatus !== 'draft' && invoice.finalized_at != null;
  if (!isIssuedInvoice && !allowDraftPreview) {
    throw new MarketplaceInvoiceEvidenceSnapshotError(
      'not_finalized',
      'Invoice must be finalized to read the client-safe evidence snapshot.'
    );
  }

  const pair = await loadSnapshotPairByInvoiceId(conn, tenant, input.invoiceId);
  if (!pair) {
    return null;
  }

  if (pair.header.snapshot_status !== 'finalized' && !allowDraftPreview) {
    throw new MarketplaceInvoiceEvidenceSnapshotError(
      'not_finalized',
      'Invoice evidence snapshot has not been finalized.'
    );
  }

  return projectClientSafeInvoiceEvidenceSnapshotPure(pair.header, pair.segments);
}
