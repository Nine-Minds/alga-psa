/**
 * Tenant-scoped pricing publication preview, apply, idempotency ledger, and
 * durable conflict-review services connecting S6 pricing evaluation to Alga's
 * existing catalogue (`previewCatalogPriceChanges`, `writeServiceCatalogPricing`)
 * and dated contract-item (`scheduleRecurringUnitRevisionInTransaction`) writers
 * (plan pl-1c2265e9, slice S7, features F017, F019).
 *
 * Dark slice: no HTTP routes, server action UI endpoints, menus, or visible UI.
 * All writes require explicit authorization and execute under `lockTenantBilling`.
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 */
import type { Knex } from 'knex';
import { advanceCatalogRateRevision, tenantDb, withTransaction } from '@alga-psa/db';
import type { IContractLineUnitPricingRevision, IServicePrice } from '@alga-psa/types';
import { lockTenantBilling } from '@alga-psa/billing/lib/billing/billingMutationLock';
import {
  rejectBilledSeatBoundary,
  resolveEffectiveRecurringUnitPricingInTransaction,
  scheduleRecurringUnitRevisionInTransaction,
  validateProspectivePricingBoundary,
} from '@alga-psa/billing/lib/billing/seatRevisions';
import {
  previewCatalogPriceChanges,
  type CatalogPriceChangesPreview,
} from '@alga-psa/billing/lib/catalog/previewCatalogPriceChanges';
import {
  isServiceCatalogPricingError,
  todayCalendarDate,
  writeServiceCatalogPricing,
} from '@alga-psa/billing/lib/catalog/serviceCatalogPricing';
import { getEffectiveTenantDefaultCurrency } from '@alga-psa/billing/lib/catalog/tenantDefaultCurrency';
import type {
  MarketplaceCostEntryKind,
  MarketplaceCostSourceKind,
} from './catalogMappingContracts';
import { parseIsoTimestampMs, stripCitusShardSuffix } from './catalogMappingContracts';
import {
  MarketplacePricingError,
  normalizeCalendarDate,
  type MarketplacePricingAssignmentScopeKind,
  type MarketplacePricingMode,
  type QuantityPolicyContext,
  type RepricingScheduleContext,
} from './pricingPolicyContracts';
import {
  evaluateMarketplacePricing,
  listPricingPolicyVersions,
  marketplacePricingTables,
  persistEvaluatedMarketplacePricingDecision,
  resolveEffectivePricingAssignment,
  type CatalogFallbackPriceInput,
  type EvaluateMarketplacePricingResult,
  type MarketplacePricingDecisionRow,
} from './pricingPolicyRepository';
import {
  assertPublicationAuthMode,
  assertReviewIssueCode,
  assertReviewIssueStatus,
  buildReviewIssueDraft,
  classifyPricingEvaluationErrorToIssue,
  computePricingPreviewToken,
  computePricingPublicationFingerprint,
  computePricingReviewIssueFingerprint,
  evaluatePublicationAuthorizationPure,
  MarketplacePricingPublicationError,
  validateCandidatePolicyOverridePure,
  type CandidatePolicyOverride,
  type MarketplacePricingConflictEntityType,
  type MarketplacePricingPublicationAuthMode,
  type MarketplacePricingPublicationStatus,
  type MarketplacePricingPublicationTargetKind,
  type MarketplacePricingReviewIssueCode,
  type MarketplacePricingReviewIssueDraft,
  type MarketplacePricingReviewIssueStatus,
  type PricingPublicationAuthorization,
  type ReviewIssueScopeContext,
} from './pricingPublicationContracts';
import type {
  MarketplaceIssueOpenedTransition,
  MarketplaceIssueOpenedTransitionHook,
} from './reconciliationIssueContracts';
import type { MarketplaceReconciliationIssueRow } from './reconciliationIssueService';
import {
  findActiveBindingForContractItemScope,
  findProtectedInvoicesForBindingPeriod,
  recordProtectedPeriodCorrectionIssue,
  type ProtectedInvoicePeriodMatch,
} from './invoiceProtectionService';

export const MARKETPLACE_PRICING_PUBLICATION_TABLES = {
  publications: 'marketplace_pricing_publications',
  reviewIssues: 'marketplace_pricing_review_issues',
} as const;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toUuidOrNull(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return UUID_PATTERN.test(trimmed) ? trimmed : null;
}

function toIsoStringOrNull(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(value);
}

function toSqlDateString(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value).trim();
  return text.length >= 10 ? text.slice(0, 10) : text;
}

async function runInTransaction<T>(
  conn: Knex | Knex.Transaction,
  work: (trx: Knex.Transaction) => Promise<T>
): Promise<T> {
  if ((conn as { isTransaction?: boolean }).isTransaction) {
    return work(conn as Knex.Transaction);
  }
  // withTransaction: a recalculated draft's tax is requested from a commit hook.
  return withTransaction(conn as Knex, work);
}

// ── Persisted Table Rows & Accessors ─────────────────────────────────────────

export interface MarketplacePricingPublicationRow {
  tenant: string;
  publication_id: string;
  publication_fingerprint: string;
  decision_id: string;
  decision_fingerprint: string;
  scope_kind: MarketplacePricingAssignmentScopeKind;
  target_kind: MarketplacePricingPublicationTargetKind;
  service_id: string;
  client_contract_id: string | null;
  contract_line_id: string | null;
  config_id: string | null;
  assignment_id: string | null;
  policy_id: string | null;
  policy_version_id: string | null;
  policy_version_number: number | null;
  authorization_mode: MarketplacePricingPublicationAuthMode;
  authorized_by: string | null;
  preview_token: string | null;
  resolved_effective_date: Date | string;
  currency_code: string;
  sell_unit_rate_minor_units: string | number;
  preserved_quantity: number | null;
  price_policy: 'override' | 'catalog' | null;
  service_price_id: string | null;
  default_rate_updated: boolean;
  revision_id: string | null;
  revision_version: number | null;
  status: MarketplacePricingPublicationStatus;
  impact_summary: Record<string, unknown>;
  metadata: Record<string, unknown>;
  published_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplacePricingReviewIssueRow {
  tenant: string;
  issue_id: string;
  issue_fingerprint: string;
  issue_code: MarketplacePricingReviewIssueCode;
  status: MarketplacePricingReviewIssueStatus;
  scope_kind: MarketplacePricingAssignmentScopeKind;
  service_id: string;
  client_contract_id: string | null;
  contract_line_id: string | null;
  config_id: string | null;
  assignment_id: string | null;
  policy_id: string | null;
  policy_version_id: string | null;
  decision_id: string | null;
  supplier_offer_id: string | null;
  cost_entry_id: string | null;
  effective_date: Date | string | null;
  currency_code: string | null;
  conflicting_entity_type: MarketplacePricingConflictEntityType | null;
  conflicting_entity_id: string | null;
  summary: string;
  remediation_guidance: string;
  details: Record<string, unknown>;
  occurrence_count: number;
  first_detected_at: Date | string;
  last_detected_at: Date | string;
  resolved_at: Date | string | null;
  resolved_by: string | null;
  resolution_note: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplacePricingPublicationTableAccessors {
  publications: () => Knex.QueryBuilder<
    MarketplacePricingPublicationRow,
    MarketplacePricingPublicationRow[]
  >;
  reviewIssues: () => Knex.QueryBuilder<
    MarketplacePricingReviewIssueRow,
    MarketplacePricingReviewIssueRow[]
  >;
}

export function marketplacePricingPublicationTables(
  conn: Knex | Knex.Transaction,
  tenant: string
): MarketplacePricingPublicationTableAccessors {
  const scoped = tenantDb(conn, tenant);
  return {
    publications: () =>
      scoped.table<MarketplacePricingPublicationRow>(
        MARKETPLACE_PRICING_PUBLICATION_TABLES.publications
      ),
    reviewIssues: () =>
      scoped.table<MarketplacePricingReviewIssueRow>(
        MARKETPLACE_PRICING_PUBLICATION_TABLES.reviewIssues
      ),
  };
}

// ── Repository Read & Review Issue Lifecycle Helpers ─────────────────────────

export async function getPricingPublication(
  conn: Knex | Knex.Transaction,
  tenant: string,
  publicationId: string
): Promise<MarketplacePricingPublicationRow | null> {
  const row = await marketplacePricingPublicationTables(conn, tenant)
    .publications()
    .where({ publication_id: publicationId })
    .first();
  return row ?? null;
}

export async function findPricingPublicationByFingerprint(
  conn: Knex | Knex.Transaction,
  tenant: string,
  publicationFingerprint: string
): Promise<MarketplacePricingPublicationRow | null> {
  const row = await marketplacePricingPublicationTables(conn, tenant)
    .publications()
    .where({ publication_fingerprint: publicationFingerprint })
    .first();
  return row ?? null;
}

export async function listPricingPublications(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: {
    scopeKind?: MarketplacePricingAssignmentScopeKind;
    serviceId?: string;
    clientContractId?: string;
    contractLineId?: string;
    policyId?: string;
    decisionId?: string;
    status?: MarketplacePricingPublicationStatus;
  } = {}
): Promise<MarketplacePricingPublicationRow[]> {
  const query = marketplacePricingPublicationTables(conn, tenant).publications();
  if (filter.scopeKind) query.andWhere({ scope_kind: filter.scopeKind });
  if (filter.serviceId) query.andWhere({ service_id: filter.serviceId });
  if (filter.clientContractId) {
    query.andWhere({ client_contract_id: filter.clientContractId });
  }
  if (filter.contractLineId) query.andWhere({ contract_line_id: filter.contractLineId });
  if (filter.policyId) query.andWhere({ policy_id: filter.policyId });
  if (filter.decisionId) query.andWhere({ decision_id: filter.decisionId });
  if (filter.status) query.andWhere({ status: filter.status });
  return query.orderBy('published_at', 'desc');
}

export async function getPricingReviewIssue(
  conn: Knex | Knex.Transaction,
  tenant: string,
  issueId: string
): Promise<MarketplacePricingReviewIssueRow | null> {
  const row = await marketplacePricingPublicationTables(conn, tenant)
    .reviewIssues()
    .where({ issue_id: issueId })
    .first();
  return row ?? null;
}

export async function listPricingReviewIssues(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: {
    status?: MarketplacePricingReviewIssueStatus;
    issueCode?: MarketplacePricingReviewIssueCode;
    scopeKind?: MarketplacePricingAssignmentScopeKind;
    serviceId?: string;
    clientContractId?: string;
    contractLineId?: string;
    policyId?: string;
  } = {}
): Promise<MarketplacePricingReviewIssueRow[]> {
  const query = marketplacePricingPublicationTables(conn, tenant).reviewIssues();
  if (filter.status) query.andWhere({ status: assertReviewIssueStatus(filter.status) });
  if (filter.issueCode) {
    query.andWhere({ issue_code: assertReviewIssueCode(filter.issueCode) });
  }
  if (filter.scopeKind) query.andWhere({ scope_kind: filter.scopeKind });
  if (filter.serviceId) query.andWhere({ service_id: filter.serviceId });
  if (filter.clientContractId) {
    query.andWhere({ client_contract_id: filter.clientContractId });
  }
  if (filter.contractLineId) query.andWhere({ contract_line_id: filter.contractLineId });
  if (filter.policyId) query.andWhere({ policy_id: filter.policyId });
  return query.orderBy('last_detected_at', 'desc');
}

export async function recordPricingReviewIssue(
  conn: Knex | Knex.Transaction,
  tenant: string,
  draft: MarketplacePricingReviewIssueDraft
): Promise<{ issue: MarketplacePricingReviewIssueRow; created: boolean }> {
  const issueFingerprint = computePricingReviewIssueFingerprint({
    tenant,
    issueCode: draft.issueCode,
    scopeKind: draft.scopeKind,
    serviceId: draft.serviceId,
    clientContractId: draft.clientContractId,
    contractLineId: draft.contractLineId,
    configId: draft.configId,
    effectiveDate: draft.effectiveDate,
    currencyCode: draft.currencyCode,
    conflictingEntityType: draft.conflictingEntityType,
    conflictingEntityId: draft.conflictingEntityId,
  });

  return runInTransaction(conn, async (trx) => {
    const tables = marketplacePricingPublicationTables(trx, tenant);
    const nowIso = new Date().toISOString();

    const updatePayload = (currentCount: number, existingRow: MarketplacePricingReviewIssueRow) => ({
      assignment_id: draft.assignmentId ?? existingRow.assignment_id,
      policy_id: draft.policyId ?? existingRow.policy_id,
      policy_version_id: draft.policyVersionId ?? existingRow.policy_version_id,
      decision_id: draft.decisionId ?? existingRow.decision_id,
      supplier_offer_id: draft.supplierOfferId ?? existingRow.supplier_offer_id,
      cost_entry_id: draft.costEntryId ?? existingRow.cost_entry_id,
      summary: draft.summary,
      remediation_guidance: draft.remediationGuidance,
      details: JSON.stringify(draft.details) as unknown as Record<string, unknown>,
      occurrence_count: currentCount + 1,
      last_detected_at: nowIso,
      updated_at: nowIso,
    });

    const existing = await tables
      .reviewIssues()
      .where({ issue_fingerprint: issueFingerprint, status: 'open' })
      .forUpdate()
      .first();

    if (existing) {
      const [updated] = await tables
        .reviewIssues()
        .where({ issue_id: existing.issue_id })
        .update(updatePayload(Number(existing.occurrence_count), existing))
        .returning('*');
      return { issue: updated, created: false };
    }

    // Wrap the insert in a nested savepoint so a concurrent 23505 rolls back
    // only the savepoint and never leaves the outer PostgreSQL transaction in
    // an aborted (25P02) state before the fallback SELECT/UPDATE.
    try {
      const inserted = await trx.transaction(async (sp) => {
        const [row] = await marketplacePricingPublicationTables(sp, tenant)
          .reviewIssues()
          .insert({
            tenant,
            issue_fingerprint: issueFingerprint,
            issue_code: draft.issueCode,
            status: 'open',
            scope_kind: draft.scopeKind,
            service_id: draft.serviceId,
            client_contract_id: draft.clientContractId,
            contract_line_id: draft.contractLineId,
            config_id: draft.configId,
            assignment_id: draft.assignmentId,
            policy_id: draft.policyId,
            policy_version_id: draft.policyVersionId,
            decision_id: draft.decisionId,
            supplier_offer_id: draft.supplierOfferId,
            cost_entry_id: draft.costEntryId,
            effective_date: draft.effectiveDate,
            currency_code: draft.currencyCode,
            conflicting_entity_type: draft.conflictingEntityType,
            conflicting_entity_id: draft.conflictingEntityId,
            summary: draft.summary,
            remediation_guidance: draft.remediationGuidance,
            details: JSON.stringify(draft.details) as unknown as Record<string, unknown>,
            occurrence_count: 1,
            first_detected_at: nowIso,
            last_detected_at: nowIso,
            created_at: nowIso,
            updated_at: nowIso,
          })
          .returning('*');
        return row;
      });
      return { issue: inserted, created: true };
    } catch (error) {
      const dbErr = error as { code?: string; constraint?: string };
      if (
        dbErr?.code === '23505' &&
        stripCitusShardSuffix(dbErr.constraint) ===
          'marketplace_pricing_review_issues_open_fingerprint_ux'
      ) {
        const raced = await tables
          .reviewIssues()
          .where({ issue_fingerprint: issueFingerprint, status: 'open' })
          .forUpdate()
          .first();
        if (raced) {
          const [updated] = await tables
            .reviewIssues()
            .where({ issue_id: raced.issue_id })
            .update(updatePayload(Number(raced.occurrence_count), raced))
            .returning('*');
          return { issue: updated, created: false };
        }
      }
      throw error;
    }
  });
}

export async function resolvePricingReviewIssue(
  conn: Knex | Knex.Transaction,
  tenant: string,
  issueId: string,
  input: {
    status?: 'resolved' | 'dismissed';
    resolvedBy?: string | null;
    resolutionNote?: string | null;
  } = {}
): Promise<MarketplacePricingReviewIssueRow> {
  const nextStatus = input.status ?? 'resolved';
  if (nextStatus !== 'resolved' && nextStatus !== 'dismissed') {
    throw new MarketplacePricingPublicationError(
      'invalid_input',
      `Invalid resolution status "${String(nextStatus)}". Expected "resolved" or "dismissed".`
    );
  }
  const nowIso = new Date().toISOString();
  const [updated] = await marketplacePricingPublicationTables(conn, tenant)
    .reviewIssues()
    .where({ issue_id: issueId })
    .update({
      status: nextStatus,
      resolved_at: nowIso,
      resolved_by: input.resolvedBy?.trim() || null,
      resolution_note: input.resolutionNote?.trim() || null,
      updated_at: nowIso,
    })
    .returning('*');
  if (!updated) {
    throw new MarketplacePricingPublicationError(
      'issue_not_found',
      `Marketplace pricing review issue "${issueId}" was not found in tenant.`
    );
  }
  return updated;
}

async function persistIssueDrafts(
  trx: Knex.Transaction,
  tenant: string,
  drafts: readonly MarketplacePricingReviewIssueDraft[]
): Promise<MarketplacePricingReviewIssueRow[]> {
  const persisted: MarketplacePricingReviewIssueRow[] = [];
  for (const draft of drafts) {
    const { issue } = await recordPricingReviewIssue(trx, tenant, draft);
    persisted.push(issue);
  }
  return persisted;
}

// ── Shared Snapshot & Conflict Inspection Helpers ────────────────────────────

async function loadLatestPolicyVersionNumber(
  conn: Knex | Knex.Transaction,
  tenant: string,
  policyId: string | null
): Promise<number | null> {
  if (!policyId) return null;
  const versions = await listPricingPolicyVersions(conn, tenant, policyId);
  if (versions.length === 0) return null;
  return versions[versions.length - 1].version_number;
}

async function loadEffectiveContextForErrorEnrichment(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    scopeKind: MarketplacePricingAssignmentScopeKind;
    serviceId: string;
    clientContractId?: string | null;
    contractLineId?: string | null;
    configId?: string | null;
    asOfIso: string;
    supplierOfferId?: string | null;
    targetCurrencyCode?: string | null;
  }
): Promise<ReviewIssueScopeContext> {
  try {
    const effective = await resolveEffectivePricingAssignment(conn, tenant, {
      scopeKind: input.scopeKind,
      serviceId: input.serviceId,
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      configId: input.configId,
      asOf: input.asOfIso,
    });
    return {
      scopeKind: input.scopeKind,
      serviceId: input.serviceId,
      clientContractId: input.clientContractId ?? null,
      contractLineId: input.contractLineId ?? null,
      configId: input.configId ?? null,
      assignmentId: effective.assignment?.assignment_id ?? null,
      policyId: effective.policy?.policy_id ?? effective.assignment?.policy_id ?? null,
      policyVersionId: effective.policyVersion?.policy_version_id ?? null,
      supplierOfferId:
        input.supplierOfferId ??
        effective.assignment?.supplier_offer_id ??
        effective.inheritedProductAssignment?.supplier_offer_id ??
        null,
      currencyCode:
        input.targetCurrencyCode ??
        effective.policyVersion?.currency_code ??
        effective.assignment?.fixed_currency_code ??
        null,
    };
  } catch {
    return {
      scopeKind: input.scopeKind,
      serviceId: input.serviceId,
      clientContractId: input.clientContractId ?? null,
      contractLineId: input.contractLineId ?? null,
      configId: input.configId ?? null,
      supplierOfferId: input.supplierOfferId ?? null,
      currencyCode: input.targetCurrencyCode ?? null,
    };
  }
}

interface CatalogBoundaryInspection {
  readonly existingPriceAtBoundary: {
    price_id: string;
    rate: number;
    price_book_id: string | null;
    is_retired: boolean;
    updated_at: string | null;
  } | null;
  readonly competingBookForRow: {
    price_book_id: string;
    name: string;
    status: string;
    effective_date: string;
  } | null;
  readonly stagedBookConflict: {
    price_book_id: string;
    name: string;
    status: string;
    rate: number;
  } | null;
  readonly bareActiveBookAtDate: {
    price_book_id: string;
    name: string;
    status: string;
  } | null;
  readonly boundaryState: Record<string, unknown>;
}

async function inspectCatalogBoundary(
  conn: Knex | Knex.Transaction,
  tenant: string,
  serviceId: string,
  currencyCode: string,
  effectiveDate: string
): Promise<CatalogBoundaryInspection> {
  const db = tenantDb(conn, tenant);
  const priceRow = await db
    .table('service_prices')
    .where({
      service_id: serviceId,
      currency_code: currencyCode,
      effective_date: effectiveDate,
    })
    .select('price_id', 'rate', 'price_book_id', 'is_retired', 'updated_at')
    .first();

  let competingBookForRow: CatalogBoundaryInspection['competingBookForRow'] = null;
  if (priceRow?.price_book_id) {
    const book = await db
      .table('catalog_price_books')
      .where({ price_book_id: priceRow.price_book_id })
      .select('price_book_id', 'name', 'status', 'effective_date')
      .first();
    if (book && book.status !== 'discarded') {
      competingBookForRow = {
        price_book_id: String(book.price_book_id),
        name: String(book.name),
        status: String(book.status),
        effective_date: toSqlDateString(book.effective_date) ?? effectiveDate,
      };
    }
  }

  // Check staged price-book import rows at the exact same boundary.
  const stagedQuery = db.table('catalog_price_book_staged_prices as staged');
  db.tenantJoin(
    stagedQuery,
    'catalog_price_books as book',
    'staged.price_book_id',
    'book.price_book_id'
  );
  const stagedRow = await stagedQuery
    .where({
      'staged.service_id': serviceId,
      'staged.currency_code': currencyCode,
      'staged.effective_date': effectiveDate,
    })
    .whereNot('book.status', 'discarded')
    .select('book.price_book_id', 'book.name', 'book.status', 'staged.rate')
    .first();

  const stagedBookConflict = stagedRow
    ? {
        price_book_id: String(stagedRow.price_book_id),
        name: String(stagedRow.name),
        status: String(stagedRow.status),
        rate: Number(stagedRow.rate),
      }
    : null;

  // Check whether an active/scheduled bare price book owns this exact date without rows yet.
  let bareActiveBookAtDate: CatalogBoundaryInspection['bareActiveBookAtDate'] = null;
  if (!competingBookForRow && !stagedBookConflict) {
    const bookAtDate = await db
      .table('catalog_price_books')
      .where({ effective_date: effectiveDate })
      .whereIn('status', ['scheduled', 'superseded'])
      .select('price_book_id', 'name', 'status')
      .first();
    if (bookAtDate) {
      const anyBookRow = await db
        .table('service_prices')
        .where({ price_book_id: bookAtDate.price_book_id })
        .first('price_id');
      if (!anyBookRow) {
        bareActiveBookAtDate = {
          price_book_id: String(bookAtDate.price_book_id),
          name: String(bookAtDate.name),
          status: String(bookAtDate.status),
        };
      }
    }
  }

  const existingPriceAtBoundary = priceRow
    ? {
        price_id: String(priceRow.price_id),
        rate: Number(priceRow.rate),
        price_book_id: priceRow.price_book_id ? String(priceRow.price_book_id) : null,
        is_retired: Boolean(priceRow.is_retired),
        updated_at: toIsoStringOrNull(priceRow.updated_at),
      }
    : null;

  return {
    existingPriceAtBoundary,
    competingBookForRow,
    stagedBookConflict,
    bareActiveBookAtDate,
    boundaryState: {
      existingPriceId: existingPriceAtBoundary?.price_id ?? null,
      existingRate: existingPriceAtBoundary?.rate ?? null,
      existingPriceBookId: existingPriceAtBoundary?.price_book_id ?? null,
      existingIsRetired: existingPriceAtBoundary?.is_retired ?? null,
      existingUpdatedAt: existingPriceAtBoundary?.updated_at ?? null,
      stagedBookId: stagedBookConflict?.price_book_id ?? null,
      bareActiveBookId: bareActiveBookAtDate?.price_book_id ?? null,
    },
  };
}

function detectCatalogBoundaryConflict(params: {
  inspection: CatalogBoundaryInspection;
  sellUnitRateMinorUnits: number;
  currencyCode: string;
  effectiveDate: string;
  context: ReviewIssueScopeContext;
}): MarketplacePricingReviewIssueDraft | null {
  const { inspection, sellUnitRateMinorUnits, currencyCode, effectiveDate, context } = params;

  if (inspection.competingBookForRow && inspection.existingPriceAtBoundary) {
    return buildReviewIssueDraft(context, {
      issueCode: 'competing_price_book',
      summary: `Competing price book "${inspection.competingBookForRow.name}" (${inspection.competingBookForRow.status}) already sets ${currencyCode} rate ${inspection.existingPriceAtBoundary.rate} on ${effectiveDate} (proposed: ${sellUnitRateMinorUnits}).`,
      remediationGuidance:
        'Withdraw or revise the competing catalog price book, or choose a later effective boundary before publishing this marketplace pricing rule.',
      conflictingEntityType: 'catalog_price_book',
      conflictingEntityId: inspection.competingBookForRow.price_book_id,
      details: {
        priceBookId: inspection.competingBookForRow.price_book_id,
        priceBookName: inspection.competingBookForRow.name,
        priceBookStatus: inspection.competingBookForRow.status,
        existingServicePriceId: inspection.existingPriceAtBoundary.price_id,
        existingRateMinorUnits: inspection.existingPriceAtBoundary.rate,
        proposedRateMinorUnits: sellUnitRateMinorUnits,
        currencyCode,
        effectiveDate,
      },
    });
  }

  if (inspection.stagedBookConflict) {
    return buildReviewIssueDraft(context, {
      issueCode: 'competing_price_book',
      summary: `Staged price book "${inspection.stagedBookConflict.name}" (${inspection.stagedBookConflict.status}) already stages ${currencyCode} rate ${inspection.stagedBookConflict.rate} on ${effectiveDate} (proposed: ${sellUnitRateMinorUnits}).`,
      remediationGuidance:
        'Discard or complete the competing price book import before publishing a marketplace pricing rule on the same effective date.',
      conflictingEntityType: 'catalog_price_book',
      conflictingEntityId: inspection.stagedBookConflict.price_book_id,
      details: {
        priceBookId: inspection.stagedBookConflict.price_book_id,
        priceBookName: inspection.stagedBookConflict.name,
        priceBookStatus: inspection.stagedBookConflict.status,
        stagedRateMinorUnits: inspection.stagedBookConflict.rate,
        proposedRateMinorUnits: sellUnitRateMinorUnits,
        currencyCode,
        effectiveDate,
      },
    });
  }

  if (inspection.bareActiveBookAtDate) {
    return buildReviewIssueDraft(context, {
      issueCode: 'competing_price_book',
      summary: `Active/scheduled catalog price book "${inspection.bareActiveBookAtDate.name}" (${inspection.bareActiveBookAtDate.status}) is already registered on ${effectiveDate}.`,
      remediationGuidance:
        'Reconcile or withdraw the competing catalog price book on this effective date, or schedule the marketplace pricing publication for a different boundary.',
      conflictingEntityType: 'catalog_price_book',
      conflictingEntityId: inspection.bareActiveBookAtDate.price_book_id,
      details: {
        priceBookId: inspection.bareActiveBookAtDate.price_book_id,
        priceBookName: inspection.bareActiveBookAtDate.name,
        priceBookStatus: inspection.bareActiveBookAtDate.status,
        proposedRateMinorUnits: sellUnitRateMinorUnits,
        currencyCode,
        effectiveDate,
      },
    });
  }

  if (inspection.existingPriceAtBoundary) {
    const existing = inspection.existingPriceAtBoundary;
    if (
      existing.price_book_id !== null ||
      existing.is_retired ||
      existing.rate !== sellUnitRateMinorUnits
    ) {
      return buildReviewIssueDraft(context, {
        issueCode: 'competing_price_book',
        summary: `Existing catalog service_prices row (${existing.price_id}) already defines ${currencyCode} rate ${existing.rate}${existing.is_retired ? ' (retired)' : ''} on ${effectiveDate}, conflicting with proposed rate ${sellUnitRateMinorUnits}.`,
        remediationGuidance:
          'Review the existing effective-dated catalog price row at this boundary and reconcile it manually or pick a subsequent boundary before retrying.',
        conflictingEntityType: existing.price_book_id ? 'catalog_price_book' : 'service_price',
        conflictingEntityId: existing.price_book_id ?? existing.price_id,
        details: {
          existingServicePriceId: existing.price_id,
          existingPriceBookId: existing.price_book_id,
          existingRateMinorUnits: existing.rate,
          existingIsRetired: existing.is_retired,
          proposedRateMinorUnits: sellUnitRateMinorUnits,
          currencyCode,
          effectiveDate,
        },
      });
    }
  }

  return null;
}

// ── Catalogue-Wide Preview & Apply (F017, F019) ──────────────────────────────

export interface PreviewCatalogPricingPublicationInput {
  serviceId: string;
  asOf?: Date | string;
  /** Test seam aligned with `writeServiceCatalogPricing`; defaults to `normalizeCalendarDate(asOf)` when `asOf` is supplied, else today UTC. */
  today?: string;
  supplierOfferId?: string | null;
  costAuthorityOverride?: MarketplaceCostSourceKind | null;
  costEntryKind?: MarketplaceCostEntryKind | 'any';
  preferFinalOverEstimated?: boolean;
  targetCurrencyCode?: string | null;
  expectedUnitOfMeasure?: string | null;
  schedule: RepricingScheduleContext;
  catalogFallbackPrice?: CatalogFallbackPriceInput | null;
  quantityPolicyContext?: QuantityPolicyContext | null;
  /** Optional unsaved candidate policy override to validate (e.g. 100% margin rejection preview). */
  candidatePolicyOverride?: CandidatePolicyOverride | null;
  /** When true, persist any detected review issues during preview (default false — read-only preview). */
  recordIssues?: boolean;
  metadata?: Record<string, unknown>;
}

export interface CatalogPricingPublicationPreview {
  readonly status: 'ready' | 'already_applied' | 'noop_no_policy' | 'blocked';
  readonly serviceId: string;
  readonly resolvedEffectiveDate: string | null;
  readonly currencyCode: string | null;
  readonly sellUnitRateMinorUnits: number | null;
  readonly wouldUpdateDefaultRate: boolean;
  readonly autoApplyEligible: boolean;
  readonly previewToken: string | null;
  readonly publicationFingerprint: string | null;
  readonly decisionFingerprint: string | null;
  readonly evaluation: EvaluateMarketplacePricingResult | null;
  readonly impact: CatalogPriceChangesPreview | null;
  readonly existingPublication: MarketplacePricingPublicationRow | null;
  readonly issues: MarketplacePricingReviewIssueDraft[];
  readonly persistedIssues: MarketplacePricingReviewIssueRow[];
}

export interface ApplyCatalogPricingPublicationInput
  extends Omit<PreviewCatalogPricingPublicationInput, 'recordIssues'> {
  authorization: PricingPublicationAuthorization;
  /** Optional optimistic-concurrency preview token returned by `previewCatalogPricingPublication`. */
  expectedPreviewToken?: string | null;
  /** Optional optimistic-concurrency policy version ID guard. */
  expectedPolicyVersionId?: string | null;
  /** Optional optimistic-concurrency assignment ID guard. */
  expectedAssignmentId?: string | null;
  /** Optional optimistic-concurrency decision fingerprint guard. */
  expectedDecisionFingerprint?: string | null;
}

export interface ApplyCatalogPricingPublicationResult {
  readonly status: 'applied' | 'noop_no_policy' | 'blocked';
  readonly alreadyApplied: boolean;
  readonly reusedExisting: boolean;
  readonly serviceId: string;
  readonly resolvedEffectiveDate: string | null;
  readonly currencyCode: string | null;
  readonly sellUnitRateMinorUnits: number | null;
  readonly defaultRateUpdated: boolean;
  readonly previewToken: string | null;
  readonly decision: MarketplacePricingDecisionRow | null;
  readonly publication: MarketplacePricingPublicationRow | null;
  readonly writtenPrices: IServicePrice[];
  readonly servicePatch: { default_rate?: number };
  readonly impact: CatalogPriceChangesPreview | null;
  readonly issues: MarketplacePricingReviewIssueRow[];
}

interface OptimisticConcurrencyExpectations {
  expectedPreviewToken?: string | null;
  expectedPolicyVersionId?: string | null;
  expectedAssignmentId?: string | null;
  expectedDecisionFingerprint?: string | null;
}

interface EvaluatePublicationCoreOptions {
  /**
   * When true, serialize evaluation with concurrent S6 policy/version/assignment
   * writes inside the active apply transaction (`pg_advisory_xact_lock` + `FOR SHARE`).
   */
  lockForApply?: boolean;
  /** Optional optimistic-concurrency guards supplied by `apply*` callers. */
  concurrencyExpectations?: OptimisticConcurrencyExpectations;
}

function hasConcurrencyExpectations(
  expectations: OptimisticConcurrencyExpectations | undefined
): boolean {
  if (!expectations) return false;
  return (
    expectations.expectedPreviewToken != null ||
    expectations.expectedPolicyVersionId != null ||
    expectations.expectedAssignmentId != null ||
    expectations.expectedDecisionFingerprint != null
  );
}

function buildEvaluationErrorIssues(params: {
  error: unknown;
  errContext: ReviewIssueScopeContext;
  expectations?: OptimisticConcurrencyExpectations;
}): MarketplacePricingReviewIssueDraft[] {
  const { error, errContext, expectations } = params;
  if (
    hasConcurrencyExpectations(expectations) &&
    error instanceof MarketplacePricingError &&
    (error.code === 'policy_archived' || error.code === 'policy_version_not_found')
  ) {
    const conflictingEntityId =
      errContext.policyVersionId ??
      expectations?.expectedPolicyVersionId ??
      errContext.assignmentId ??
      expectations?.expectedAssignmentId ??
      null;
    const conflictingEntityType =
      errContext.policyVersionId ?? expectations?.expectedPolicyVersionId
        ? ('pricing_policy_version' as const)
        : ('pricing_assignment' as const);
    return [
      buildReviewIssueDraft(errContext, {
        issueCode: 'concurrent_policy_edit',
        summary: `Concurrent pricing policy change detected before apply: ${error.message}`,
        remediationGuidance:
          'Re-run pricing preview to inspect the latest active pricing policy, versions, and assignment state before applying.',
        conflictingEntityType,
        conflictingEntityId,
        details: {
          sourceErrorCode: error.code,
          expectedPreviewToken: expectations?.expectedPreviewToken ?? null,
          expectedPolicyVersionId: expectations?.expectedPolicyVersionId ?? null,
          expectedAssignmentId: expectations?.expectedAssignmentId ?? null,
          expectedDecisionFingerprint: expectations?.expectedDecisionFingerprint ?? null,
        },
      }),
    ];
  }

  const baseIssue = classifyPricingEvaluationErrorToIssue(error, errContext);
  if (expectations) {
    const versionDrifted =
      expectations.expectedPolicyVersionId != null &&
      errContext.policyVersionId != null &&
      expectations.expectedPolicyVersionId !== errContext.policyVersionId;
    const assignmentDrifted =
      expectations.expectedAssignmentId != null &&
      errContext.assignmentId != null &&
      expectations.expectedAssignmentId !== errContext.assignmentId;
    if (versionDrifted || assignmentDrifted) {
      const driftIssue = detectConcurrentPolicyEditIssue({
        expectedPolicyVersionId: expectations.expectedPolicyVersionId,
        expectedAssignmentId: expectations.expectedAssignmentId,
        actualPreviewToken: null,
        actualPolicyVersionId: errContext.policyVersionId ?? null,
        actualAssignmentId: errContext.assignmentId ?? null,
        actualDecisionFingerprint: null,
        context: errContext,
      });
      if (driftIssue) {
        return [driftIssue, baseIssue];
      }
    }
  }
  return [baseIssue];
}

async function evaluateCatalogPublicationCore(
  trx: Knex.Transaction,
  tenant: string,
  input: PreviewCatalogPricingPublicationInput,
  options: EvaluatePublicationCoreOptions = {}
): Promise<{
  asOfIso: string;
  today: string;
  status: 'ready' | 'already_applied' | 'noop_no_policy' | 'blocked';
  evaluation: EvaluateMarketplacePricingResult | null;
  impact: CatalogPriceChangesPreview | null;
  resolvedEffectiveDate: string | null;
  currencyCode: string | null;
  sellUnitRateMinorUnits: number | null;
  wouldUpdateDefaultRate: boolean;
  autoApplyEligible: boolean;
  previewToken: string | null;
  publicationFingerprint: string | null;
  existingPublication: MarketplacePricingPublicationRow | null;
  latestPolicyVersionNumber: number | null;
  inspection: CatalogBoundaryInspection | null;
  issues: MarketplacePricingReviewIssueDraft[];
}> {
  const asOfIso = parseIsoTimestampMs(input.asOf ?? new Date().toISOString(), 'asOf').iso;
  const today = input.today
    ? normalizeCalendarDate(input.today, 'today')
    : input.asOf != null
      ? normalizeCalendarDate(asOfIso, 'asOf')
      : todayCalendarDate();

  const productRow = await tenantDb(trx, tenant)
    .table('service_catalog')
    .where({ service_id: input.serviceId })
    .select('service_id', 'service_name', 'item_kind', 'default_rate', 'unit_of_measure')
    .first();
  if (!productRow) {
    throw new MarketplacePricingPublicationError(
      'invalid_input',
      `Service "${input.serviceId}" was not found in tenant.`
    );
  }
  if (productRow.item_kind !== 'product') {
    const issue = buildReviewIssueDraft(
      { scopeKind: 'product', serviceId: input.serviceId },
      {
        issueCode: 'ineligible_target',
        summary: `Catalog item "${input.serviceId}" has item_kind="${productRow.item_kind}"; marketplace pricing publication requires a canonical product (item_kind='product').`,
        remediationGuidance:
          'Link the pricing policy assignment to a canonical product in service_catalog.',
      }
    );
    return {
      asOfIso,
      today,
      status: 'blocked',
      evaluation: null,
      impact: null,
      resolvedEffectiveDate: null,
      currencyCode: null,
      sellUnitRateMinorUnits: null,
      wouldUpdateDefaultRate: false,
      autoApplyEligible: false,
      previewToken: null,
      publicationFingerprint: null,
      existingPublication: null,
      latestPolicyVersionNumber: null,
      inspection: null,
      issues: [issue],
    };
  }

  // Validate candidate policy override early (e.g. target_margin >= 100% / negative rate).
  if (input.candidatePolicyOverride) {
    const errContext = await loadEffectiveContextForErrorEnrichment(trx, tenant, {
      scopeKind: 'product',
      serviceId: input.serviceId,
      asOfIso,
      supplierOfferId: input.supplierOfferId,
      targetCurrencyCode: input.targetCurrencyCode,
    });
    const candidateIssue = validateCandidatePolicyOverridePure(
      input.candidatePolicyOverride,
      errContext
    );
    if (candidateIssue) {
      return {
        asOfIso,
        today,
        status: 'blocked',
        evaluation: null,
        impact: null,
        resolvedEffectiveDate: null,
        currencyCode: errContext.currencyCode ?? null,
        sellUnitRateMinorUnits: null,
        wouldUpdateDefaultRate: false,
        autoApplyEligible: false,
        previewToken: null,
        publicationFingerprint: null,
        existingPublication: null,
        latestPolicyVersionNumber: null,
        inspection: null,
        issues: [candidateIssue],
      };
    }
  }

  let evaluation: EvaluateMarketplacePricingResult;
  try {
    evaluation = await evaluateMarketplacePricing(trx, tenant, {
      scopeKind: 'product',
      serviceId: input.serviceId,
      asOf: asOfIso,
      supplierOfferId: input.supplierOfferId,
      costAuthorityOverride: input.costAuthorityOverride,
      costEntryKind: input.costEntryKind,
      preferFinalOverEstimated: input.preferFinalOverEstimated,
      targetCurrencyCode: input.targetCurrencyCode,
      expectedUnitOfMeasure: input.expectedUnitOfMeasure,
      schedule: input.schedule,
      catalogFallbackPrice: input.catalogFallbackPrice,
      quantityPolicyContext: input.quantityPolicyContext,
      persist: false,
      lockForApply: options.lockForApply,
      metadata: input.metadata,
    });
  } catch (error) {
    const errContext = await loadEffectiveContextForErrorEnrichment(trx, tenant, {
      scopeKind: 'product',
      serviceId: input.serviceId,
      asOfIso,
      supplierOfferId: input.supplierOfferId,
      targetCurrencyCode: input.targetCurrencyCode,
    });
    const issues = buildEvaluationErrorIssues({
      error,
      errContext,
      expectations: options.concurrencyExpectations,
    });
    return {
      asOfIso,
      today,
      status: 'blocked',
      evaluation: null,
      impact: null,
      resolvedEffectiveDate: null,
      currencyCode: errContext.currencyCode ?? null,
      sellUnitRateMinorUnits: null,
      wouldUpdateDefaultRate: false,
      autoApplyEligible: false,
      previewToken: null,
      publicationFingerprint: null,
      existingPublication: null,
      latestPolicyVersionNumber: null,
      inspection: null,
      issues,
    };
  }

  if (
    evaluation.precedenceSource === 'catalog_default' ||
    !evaluation.computation ||
    !evaluation.timing ||
    !evaluation.decisionFingerprint
  ) {
    return {
      asOfIso,
      today,
      status: 'noop_no_policy',
      evaluation,
      impact: null,
      resolvedEffectiveDate: null,
      currencyCode: null,
      sellUnitRateMinorUnits: null,
      wouldUpdateDefaultRate: false,
      autoApplyEligible: false,
      previewToken: null,
      publicationFingerprint: null,
      existingPublication: null,
      latestPolicyVersionNumber: null,
      inspection: null,
      issues: [],
    };
  }

  const resolvedEffectiveDate = evaluation.timing.resolvedEffectiveDate;
  const currencyCode = evaluation.computation.currencyCode;
  const sellUnitRateMinorUnits = evaluation.computation.sellUnitRateMinorUnits;
  const autoApplyEligible = Boolean(evaluation.policyVersion?.auto_apply);
  const wouldUpdateDefaultRate = resolvedEffectiveDate === today;

  const publicationFingerprint = computePricingPublicationFingerprint({
    tenant,
    scopeKind: 'product',
    targetKind: 'catalog_price',
    serviceId: input.serviceId,
    clientContractId: null,
    contractLineId: null,
    configId: null,
    decisionFingerprint: evaluation.decisionFingerprint,
    resolvedEffectiveDate,
    currencyCode,
    sellUnitRateMinorUnits,
  });

  const latestPolicyVersionNumber = await loadLatestPolicyVersionNumber(
    trx,
    tenant,
    evaluation.policy?.policy_id ?? null
  );

  const inspection = await inspectCatalogBoundary(
    trx,
    tenant,
    input.serviceId,
    currencyCode,
    resolvedEffectiveDate
  );

  const previewToken = computePricingPreviewToken({
    tenant,
    scopeKind: 'product',
    serviceId: input.serviceId,
    clientContractId: null,
    contractLineId: null,
    configId: null,
    assignmentId: evaluation.assignment?.assignment_id ?? null,
    assignmentStatus: evaluation.assignment?.status ?? null,
    assignmentUpdatedAt: toIsoStringOrNull(evaluation.assignment?.updated_at),
    policyId: evaluation.policy?.policy_id ?? null,
    policyStatus: evaluation.policy?.status ?? null,
    policyVersionId: evaluation.policyVersion?.policy_version_id ?? null,
    policyVersionNumber: evaluation.policyVersion?.version_number ?? null,
    latestPolicyVersionNumber,
    decisionFingerprint: evaluation.decisionFingerprint,
    resolvedEffectiveDate,
    currencyCode,
    sellUnitRateMinorUnits,
    boundaryState: inspection.boundaryState,
  });

  const existingPublication = await findPricingPublicationByFingerprint(
    trx,
    tenant,
    publicationFingerprint
  );

  const issueContext: ReviewIssueScopeContext = {
    scopeKind: 'product',
    serviceId: input.serviceId,
    assignmentId: evaluation.assignment?.assignment_id ?? null,
    policyId: evaluation.policy?.policy_id ?? null,
    policyVersionId: evaluation.policyVersion?.policy_version_id ?? null,
    supplierOfferId: evaluation.costBasis?.offer.supplier_offer_id ?? null,
    costEntryId: evaluation.costBasis?.costEntry.cost_entry_id ?? null,
    effectiveDate: resolvedEffectiveDate,
    currencyCode,
  };

  // Compute contract impact preview using the shared billing preview core.
  const impact = await previewCatalogPriceChanges(
    trx,
    tenant,
    [{ serviceId: input.serviceId, currency: currencyCode, newRateCents: sellUnitRateMinorUnits }],
    resolvedEffectiveDate,
    { currencyMismatchReason: (billsIn) => `Contract bills in ${billsIn}.` }
  );

  // Check if this exact publication was already applied and still matches live state.
  if (
    existingPublication &&
    existingPublication.status === 'applied' &&
    inspection.existingPriceAtBoundary &&
    inspection.existingPriceAtBoundary.price_book_id === null &&
    !inspection.existingPriceAtBoundary.is_retired &&
    inspection.existingPriceAtBoundary.rate === sellUnitRateMinorUnits
  ) {
    return {
      asOfIso,
      today,
      status: 'already_applied',
      evaluation,
      impact,
      resolvedEffectiveDate,
      currencyCode,
      sellUnitRateMinorUnits,
      wouldUpdateDefaultRate,
      autoApplyEligible,
      previewToken,
      publicationFingerprint,
      existingPublication,
      latestPolicyVersionNumber,
      inspection,
      issues: [],
    };
  }

  const issues: MarketplacePricingReviewIssueDraft[] = [];

  // Refuse back-dated catalog price writes (past / billed periods).
  if (resolvedEffectiveDate < today) {
    issues.push(
      buildReviewIssueDraft(issueContext, {
        issueCode: 'billed_period_protected',
        summary: `Resolved effective date ${resolvedEffectiveDate} is before ${today}; dated catalog prices cannot be back-dated into past or billed periods.`,
        remediationGuidance:
          'Advance the repricing boundary to today or the next unbilled service-period start date before publishing.',
        conflictingEntityType: 'service_period',
        conflictingEntityId: resolvedEffectiveDate,
        details: {
          resolvedEffectiveDate,
          today,
          currencyCode,
          sellUnitRateMinorUnits,
        },
      })
    );
  }

  const boundaryConflict = detectCatalogBoundaryConflict({
    inspection,
    sellUnitRateMinorUnits,
    currencyCode,
    effectiveDate: resolvedEffectiveDate,
    context: issueContext,
  });
  if (boundaryConflict) {
    issues.push(boundaryConflict);
  }

  return {
    asOfIso,
    today,
    status: issues.length > 0 ? 'blocked' : 'ready',
    evaluation,
    impact,
    resolvedEffectiveDate,
    currencyCode,
    sellUnitRateMinorUnits,
    wouldUpdateDefaultRate,
    autoApplyEligible,
    previewToken,
    publicationFingerprint,
    existingPublication,
    latestPolicyVersionNumber,
    inspection,
    issues,
  };
}

export async function previewCatalogPricingPublication(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: PreviewCatalogPricingPublicationInput
): Promise<CatalogPricingPublicationPreview> {
  return runInTransaction(conn, async (trx) => {
    const core = await evaluateCatalogPublicationCore(trx, tenant, input);
    const persistedIssues =
      input.recordIssues && core.issues.length > 0
        ? await persistIssueDrafts(trx, tenant, core.issues)
        : [];
    return {
      status: core.status,
      serviceId: input.serviceId,
      resolvedEffectiveDate: core.resolvedEffectiveDate,
      currencyCode: core.currencyCode,
      sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
      wouldUpdateDefaultRate: core.wouldUpdateDefaultRate,
      autoApplyEligible: core.autoApplyEligible,
      previewToken: core.previewToken,
      publicationFingerprint: core.publicationFingerprint,
      decisionFingerprint: core.evaluation?.decisionFingerprint ?? null,
      evaluation: core.evaluation,
      impact: core.impact,
      existingPublication: core.existingPublication,
      issues: core.issues,
      persistedIssues,
    };
  });
}

function detectConcurrentPolicyEditIssue(params: {
  expectedPreviewToken?: string | null;
  expectedPolicyVersionId?: string | null;
  expectedAssignmentId?: string | null;
  expectedDecisionFingerprint?: string | null;
  actualPreviewToken: string | null;
  actualPolicyVersionId: string | null;
  actualAssignmentId: string | null;
  actualDecisionFingerprint: string | null;
  context: ReviewIssueScopeContext;
}): MarketplacePricingReviewIssueDraft | null {
  const mismatches: string[] = [];
  if (
    params.expectedPolicyVersionId != null &&
    params.expectedPolicyVersionId !== params.actualPolicyVersionId
  ) {
    mismatches.push(
      `policyVersionId changed (${params.expectedPolicyVersionId} -> ${params.actualPolicyVersionId ?? 'null'})`
    );
  }
  if (
    params.expectedAssignmentId != null &&
    params.expectedAssignmentId !== params.actualAssignmentId
  ) {
    mismatches.push(
      `assignmentId changed (${params.expectedAssignmentId} -> ${params.actualAssignmentId ?? 'null'})`
    );
  }
  if (
    params.expectedDecisionFingerprint != null &&
    params.expectedDecisionFingerprint !== params.actualDecisionFingerprint
  ) {
    mismatches.push('decisionFingerprint changed between preview and apply');
  }
  if (
    params.expectedPreviewToken != null &&
    params.expectedPreviewToken !== params.actualPreviewToken
  ) {
    mismatches.push('previewToken is stale (policy, assignment, cost, or boundary state changed)');
  }
  if (mismatches.length === 0) return null;

  return buildReviewIssueDraft(params.context, {
    issueCode: 'concurrent_policy_edit',
    summary: `Concurrent pricing policy or target state change detected before apply: ${mismatches.join('; ')}.`,
    remediationGuidance:
      'Re-run pricing preview to inspect the latest policy version, cost observation, and target boundary state before applying.',
    conflictingEntityType: params.actualPolicyVersionId
      ? 'pricing_policy_version'
      : 'pricing_assignment',
    conflictingEntityId: params.actualPolicyVersionId ?? params.actualAssignmentId ?? null,
    details: {
      mismatches,
      expectedPreviewToken: params.expectedPreviewToken ?? null,
      actualPreviewToken: params.actualPreviewToken,
      expectedPolicyVersionId: params.expectedPolicyVersionId ?? null,
      actualPolicyVersionId: params.actualPolicyVersionId,
      expectedAssignmentId: params.expectedAssignmentId ?? null,
      actualAssignmentId: params.actualAssignmentId,
      expectedDecisionFingerprint: params.expectedDecisionFingerprint ?? null,
      actualDecisionFingerprint: params.actualDecisionFingerprint,
    },
  });
}

function summarizeCatalogImpact(
  impact: CatalogPriceChangesPreview | null
): Record<string, unknown> {
  if (!impact) return {};
  return {
    effectiveDate: impact.effectiveDate,
    willChangeCount: impact.willChange.length,
    customCount: impact.custom.length,
    unreviewedCount: impact.unreviewed.length,
    excludedCount: impact.excluded.length,
    totalMonthlyDeltaByCurrency: impact.totalMonthlyDeltaByCurrency,
  };
}

export async function applyCatalogPricingPublication(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ApplyCatalogPricingPublicationInput
): Promise<ApplyCatalogPricingPublicationResult> {
  return runInTransaction(conn, async (trx) => {
    // Acquire the tenant billing lock FIRST so evaluation, token verification,
    // conflict checks, and billing writes are strictly serialized against all
    // billing writers (no TOCTOU). `lockForApply: true` additionally acquires S6
    // assignment scope advisory locks and `FOR SHARE` row locks on active
    // assignments and the governing policy so concurrent policy/version/assignment
    // mutations serialize cleanly with this apply transaction.
    await lockTenantBilling(trx, tenant);

    const core = await evaluateCatalogPublicationCore(trx, tenant, input, {
      lockForApply: true,
      concurrencyExpectations: input,
    });

    if (core.status === 'noop_no_policy') {
      if (hasConcurrencyExpectations(input)) {
        const noopDriftContext: ReviewIssueScopeContext = {
          scopeKind: 'product',
          serviceId: input.serviceId,
          assignmentId: core.evaluation?.assignment?.assignment_id ?? null,
          policyId: core.evaluation?.policy?.policy_id ?? null,
          policyVersionId: core.evaluation?.policyVersion?.policy_version_id ?? null,
          effectiveDate: core.resolvedEffectiveDate,
          currencyCode: core.currencyCode,
        };
        const concurrencyIssue = detectConcurrentPolicyEditIssue({
          expectedPreviewToken: input.expectedPreviewToken,
          expectedPolicyVersionId: input.expectedPolicyVersionId,
          expectedAssignmentId: input.expectedAssignmentId,
          expectedDecisionFingerprint: input.expectedDecisionFingerprint,
          actualPreviewToken: core.previewToken,
          actualPolicyVersionId: core.evaluation?.policyVersion?.policy_version_id ?? null,
          actualAssignmentId: core.evaluation?.assignment?.assignment_id ?? null,
          actualDecisionFingerprint: core.evaluation?.decisionFingerprint ?? null,
          context: noopDriftContext,
        });
        if (concurrencyIssue) {
          const persistedIssues = await persistIssueDrafts(trx, tenant, [concurrencyIssue]);
          return {
            status: 'blocked',
            alreadyApplied: false,
            reusedExisting: false,
            serviceId: input.serviceId,
            resolvedEffectiveDate: null,
            currencyCode: null,
            sellUnitRateMinorUnits: null,
            defaultRateUpdated: false,
            previewToken: null,
            decision: null,
            publication: null,
            writtenPrices: [],
            servicePatch: {},
            impact: null,
            issues: persistedIssues,
          };
        }
      }
      return {
        status: 'noop_no_policy',
        alreadyApplied: false,
        reusedExisting: false,
        serviceId: input.serviceId,
        resolvedEffectiveDate: null,
        currencyCode: null,
        sellUnitRateMinorUnits: null,
        defaultRateUpdated: false,
        previewToken: null,
        decision: null,
        publication: null,
        writtenPrices: [],
        servicePatch: {},
        impact: null,
        issues: [],
      };
    }

    // If evaluation failed (e.g., missing_cost, unit_mismatch, currency_mismatch,
    // invalid_margin, ambiguous_authority), persist durable review issues and stop.
    if (!core.evaluation || !core.evaluation.computation || !core.evaluation.timing) {
      const persistedIssues = await persistIssueDrafts(trx, tenant, core.issues);
      return {
        status: 'blocked',
        alreadyApplied: false,
        reusedExisting: false,
        serviceId: input.serviceId,
        resolvedEffectiveDate: core.resolvedEffectiveDate,
        currencyCode: core.currencyCode,
        sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
        defaultRateUpdated: false,
        previewToken: core.previewToken,
        decision: null,
        publication: null,
        writtenPrices: [],
        servicePatch: {},
        impact: core.impact,
        issues: persistedIssues,
      };
    }

    const issueContext: ReviewIssueScopeContext = {
      scopeKind: 'product',
      serviceId: input.serviceId,
      assignmentId: core.evaluation.assignment?.assignment_id ?? null,
      policyId: core.evaluation.policy?.policy_id ?? null,
      policyVersionId: core.evaluation.policyVersion?.policy_version_id ?? null,
      supplierOfferId: core.evaluation.costBasis?.offer.supplier_offer_id ?? null,
      costEntryId: core.evaluation.costBasis?.costEntry.cost_entry_id ?? null,
      effectiveDate: core.resolvedEffectiveDate,
      currencyCode: core.currencyCode,
    };

    // 1. Authorization gate (explicit approval; auto_apply requires policyVersion.auto_apply = true).
    const authCheck = evaluatePublicationAuthorizationPure({
      authorization: input.authorization,
      policyAutoApply: core.autoApplyEligible,
      context: issueContext,
    });
    if ('issue' in authCheck) {
      const persistedIssues = await persistIssueDrafts(trx, tenant, [authCheck.issue]);
      return {
        status: 'blocked',
        alreadyApplied: false,
        reusedExisting: false,
        serviceId: input.serviceId,
        resolvedEffectiveDate: core.resolvedEffectiveDate,
        currencyCode: core.currencyCode,
        sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
        defaultRateUpdated: false,
        previewToken: core.previewToken,
        decision: null,
        publication: null,
        writtenPrices: [],
        servicePatch: {},
        impact: core.impact,
        issues: persistedIssues,
      };
    }

    // 2. Idempotent replay check: if this exact decision/target/boundary/rate was
    //    already applied and live policy/expectations match, return existing row
    //    with zero duplicate billing or provenance writes.
    if (core.status === 'already_applied' && core.existingPublication) {
      const tokenMatchesOriginalOrCurrent =
        input.expectedPreviewToken == null ||
        input.expectedPreviewToken === core.existingPublication.preview_token ||
        input.expectedPreviewToken === core.previewToken;
      const versionMatches =
        input.expectedPolicyVersionId == null ||
        input.expectedPolicyVersionId === core.existingPublication.policy_version_id;
      const assignmentMatches =
        input.expectedAssignmentId == null ||
        input.expectedAssignmentId === core.existingPublication.assignment_id;
      const decisionMatches =
        input.expectedDecisionFingerprint == null ||
        input.expectedDecisionFingerprint === core.existingPublication.decision_fingerprint;

      if (
        tokenMatchesOriginalOrCurrent &&
        versionMatches &&
        assignmentMatches &&
        decisionMatches
      ) {
        const existingDecision = await marketplacePricingTables(trx, tenant)
          .decisions()
          .where({ decision_id: core.existingPublication.decision_id })
          .first();
        return {
          status: 'applied',
          alreadyApplied: true,
          reusedExisting: true,
          serviceId: input.serviceId,
          resolvedEffectiveDate: core.resolvedEffectiveDate,
          currencyCode: core.currencyCode,
          sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
          defaultRateUpdated: false,
          previewToken: core.previewToken,
          decision: existingDecision ?? null,
          publication: core.existingPublication,
          writtenPrices: [],
          servicePatch: {},
          impact: core.impact,
          issues: [],
        };
      }
    }

    // 3. Persist the single coherent S6 evaluation snapshot idempotently so any
    //    subsequent conflict issue or publication row carries exact decision
    //    provenance without re-evaluating under a newer MVCC snapshot.
    const { decision } = await persistEvaluatedMarketplacePricingDecision(trx, tenant, {
      scopeKind: 'product',
      serviceId: input.serviceId,
      asOf: core.asOfIso,
      evaluation: core.evaluation,
      metadata: input.metadata,
    });
    const enrichedContext: ReviewIssueScopeContext = {
      ...issueContext,
      decisionId: decision.decision_id,
    };

    // 4. Boundary conflicts (competing_price_book, billed_period_protected) take
    //    precedence when a competing billing row exists; otherwise check
    //    concurrent_policy_edit against previewToken / expected version / assignment.
    const blockingDrafts: MarketplacePricingReviewIssueDraft[] = core.issues.map((draft) => ({
      ...draft,
      decisionId: draft.decisionId ?? decision.decision_id,
    }));

    const concurrencyIssue = detectConcurrentPolicyEditIssue({
      expectedPreviewToken: input.expectedPreviewToken,
      expectedPolicyVersionId: input.expectedPolicyVersionId,
      expectedAssignmentId: input.expectedAssignmentId,
      expectedDecisionFingerprint: input.expectedDecisionFingerprint,
      actualPreviewToken: core.previewToken!,
      actualPolicyVersionId: core.evaluation.policyVersion?.policy_version_id ?? null,
      actualAssignmentId: core.evaluation.assignment?.assignment_id ?? null,
      actualDecisionFingerprint: core.evaluation.decisionFingerprint!,
      context: enrichedContext,
    });

    // If a policy/assignment/decision changed concurrently, surface
    // `concurrent_policy_edit` immediately; if only boundary state changed and
    // a more specific boundary conflict (e.g. `competing_price_book`) was already
    // diagnosed, keep the specific conflict without double-reporting.
    if (concurrencyIssue) {
      const policyOrDecisionChanged =
        (input.expectedPolicyVersionId != null &&
          input.expectedPolicyVersionId !==
            (core.evaluation.policyVersion?.policy_version_id ?? null)) ||
        (input.expectedAssignmentId != null &&
          input.expectedAssignmentId !== (core.evaluation.assignment?.assignment_id ?? null)) ||
        (input.expectedDecisionFingerprint != null &&
          input.expectedDecisionFingerprint !== core.evaluation.decisionFingerprint) ||
        blockingDrafts.length === 0;
      if (policyOrDecisionChanged) {
        blockingDrafts.unshift(concurrencyIssue);
      }
    }

    if (blockingDrafts.length > 0) {
      const persistedIssues = await persistIssueDrafts(trx, tenant, blockingDrafts);
      return {
        status: 'blocked',
        alreadyApplied: false,
        reusedExisting: false,
        serviceId: input.serviceId,
        resolvedEffectiveDate: core.resolvedEffectiveDate,
        currencyCode: core.currencyCode,
        sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
        defaultRateUpdated: false,
        previewToken: core.previewToken,
        decision,
        publication: null,
        writtenPrices: [],
        servicePatch: {},
        impact: core.impact,
        issues: persistedIssues,
      };
    }

    // 5. Publish through the single shared effective-dated catalogue writer.
    const actorUuid = toUuidOrNull(input.authorization.actorUserId);
    let writeResult: Awaited<ReturnType<typeof writeServiceCatalogPricing>>;
    try {
      writeResult = await writeServiceCatalogPricing(trx, tenant, input.serviceId, {
        appendAt: {
          effectiveDate: core.resolvedEffectiveDate!,
          priceBookId: null,
          prices: [
            {
              currency_code: core.currencyCode!,
              rate: core.sellUnitRateMinorUnits!,
            },
          ],
        },
        actorUserId: actorUuid,
        today: core.today,
      });
    } catch (error) {
      if (isServiceCatalogPricingError(error)) {
        const conflictIssue = buildReviewIssueDraft(enrichedContext, {
          issueCode: 'competing_price_book',
          summary: error.message,
          remediationGuidance:
            'Reconcile the competing effective-dated catalog price or price book at this boundary before retrying.',
          conflictingEntityType: 'service_price',
          conflictingEntityId: core.inspection?.existingPriceAtBoundary?.price_id ?? null,
          details: { issues: error.issues },
        });
        const persistedIssues = await persistIssueDrafts(trx, tenant, [conflictIssue]);
        return {
          status: 'blocked',
          alreadyApplied: false,
          reusedExisting: false,
          serviceId: input.serviceId,
          resolvedEffectiveDate: core.resolvedEffectiveDate,
          currencyCode: core.currencyCode,
          sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
          defaultRateUpdated: false,
          previewToken: core.previewToken,
          decision,
          publication: null,
          writtenPrices: [],
          servicePatch: {},
          impact: core.impact,
          issues: persistedIssues,
        };
      }
      throw error;
    }

    // Mirror `default_rate` ONLY when `writeServiceCatalogPricing` returns it
    // (effective-today primary currency). Future-dated writes never move `default_rate`.
    let defaultRateUpdated = false;
    if (writeResult.servicePatch.default_rate !== undefined) {
      const updated = await tenantDb(trx, tenant)
        .table('service_catalog')
        .where({ service_id: input.serviceId })
        .whereRaw('default_rate IS DISTINCT FROM ?', [writeResult.servicePatch.default_rate])
        .update({ default_rate: writeResult.servicePatch.default_rate });
      if (updated > 0) await advanceCatalogRateRevision(trx, tenant);
      defaultRateUpdated = true;
    }

    const writtenPriceRow =
      writeResult.prices.find(
        (row) =>
          row.currency_code === core.currencyCode &&
          toSqlDateString(row.effective_date) === core.resolvedEffectiveDate
      ) ?? writeResult.prices[0] ?? null;

    const nowIso = new Date().toISOString();
    const authMode = assertPublicationAuthMode(input.authorization.mode);
    const catalogPubFields = {
      decision_id: decision.decision_id,
      decision_fingerprint: decision.decision_fingerprint,
      assignment_id: core.evaluation.assignment?.assignment_id ?? null,
      policy_id: core.evaluation.policy?.policy_id ?? null,
      policy_version_id: core.evaluation.policyVersion?.policy_version_id ?? null,
      policy_version_number: core.evaluation.policyVersion?.version_number ?? null,
      authorization_mode: authMode,
      authorized_by: input.authorization.actorUserId?.trim() || null,
      preview_token: input.expectedPreviewToken ?? core.previewToken,
      service_price_id: writtenPriceRow?.price_id ? String(writtenPriceRow.price_id) : null,
      default_rate_updated: defaultRateUpdated,
      status: 'applied' as const,
      impact_summary: JSON.stringify(
        summarizeCatalogImpact(core.impact)
      ) as unknown as Record<string, unknown>,
      metadata: JSON.stringify({
        authorizationReason: input.authorization.authorizationReason ?? null,
        ...(input.metadata ?? {}),
      }) as unknown as Record<string, unknown>,
      published_at: nowIso,
      updated_at: nowIso,
    };

    const pubTables = marketplacePricingPublicationTables(trx, tenant);
    const [publication] = core.existingPublication
      ? await pubTables
          .publications()
          .where({ publication_id: core.existingPublication.publication_id })
          .update(catalogPubFields)
          .returning('*')
      : await pubTables
          .publications()
          .insert({
            tenant,
            publication_fingerprint: core.publicationFingerprint!,
            scope_kind: 'product',
            target_kind: 'catalog_price',
            service_id: input.serviceId,
            client_contract_id: null,
            contract_line_id: null,
            config_id: null,
            resolved_effective_date: core.resolvedEffectiveDate!,
            currency_code: core.currencyCode!,
            sell_unit_rate_minor_units: core.sellUnitRateMinorUnits!,
            preserved_quantity: null,
            price_policy: null,
            revision_id: null,
            revision_version: null,
            created_at: nowIso,
            ...catalogPubFields,
          })
          .returning('*');

    return {
      status: 'applied',
      alreadyApplied: false,
      reusedExisting: false,
      serviceId: input.serviceId,
      resolvedEffectiveDate: core.resolvedEffectiveDate,
      currencyCode: core.currencyCode,
      sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
      defaultRateUpdated,
      previewToken: core.previewToken,
      decision,
      publication,
      writtenPrices: writeResult.prices,
      servicePatch: writeResult.servicePatch,
      impact: core.impact,
      issues: [],
    };
  });
}

// ── Contract-Item Preview & Apply (F017, F019) ───────────────────────────────

export interface PreviewContractItemPricingPublicationInput {
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId?: string | null;
  asOf?: Date | string;
  today?: string;
  supplierOfferId?: string | null;
  costAuthorityOverride?: MarketplaceCostSourceKind | null;
  costEntryKind?: MarketplaceCostEntryKind | 'any';
  preferFinalOverEstimated?: boolean;
  targetCurrencyCode?: string | null;
  expectedUnitOfMeasure?: string | null;
  schedule: RepricingScheduleContext;
  catalogFallbackPrice?: CatalogFallbackPriceInput | null;
  quantityPolicyContext?: QuantityPolicyContext | null;
  candidatePolicyOverride?: CandidatePolicyOverride | null;
  recordIssues?: boolean;
  metadata?: Record<string, unknown>;
}

export interface ContractItemPricingPublicationPreview {
  readonly status:
    | 'ready'
    | 'already_applied'
    | 'noop_fixed'
    | 'noop_no_policy'
    | 'noop_inherited_product_policy'
    | 'blocked';
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly recurringUnitKind: 'product' | 'service' | null;
  readonly contractCurrencyCode: string | null;
  readonly resolvedEffectiveDate: string | null;
  readonly currencyCode: string | null;
  readonly sellUnitRateMinorUnits: number | null;
  readonly targetPricePolicy: 'override' | 'catalog' | null;
  readonly standingQuantity: number | null;
  readonly currentUnitRateMinorUnits: number | null;
  readonly currentPricePolicy: 'override' | 'catalog' | null;
  readonly autoApplyEligible: boolean;
  readonly previewToken: string | null;
  readonly publicationFingerprint: string | null;
  readonly decisionFingerprint: string | null;
  readonly evaluation: EvaluateMarketplacePricingResult | null;
  readonly existingPublication: MarketplacePricingPublicationRow | null;
  readonly issues: MarketplacePricingReviewIssueDraft[];
  readonly persistedIssues: MarketplacePricingReviewIssueRow[];
}

export interface ApplyContractItemPricingPublicationInput
  extends Omit<PreviewContractItemPricingPublicationInput, 'recordIssues'> {
  authorization: PricingPublicationAuthorization;
  expectedPreviewToken?: string | null;
  expectedPolicyVersionId?: string | null;
  expectedAssignmentId?: string | null;
  expectedDecisionFingerprint?: string | null;
  /** Optional timestamp recorded on durable protected-period correction issues. */
  occurredAt?: Date | string;
  /** Optional S14 hook invoked inside trx if a protected-period correction issue opens/reopens. */
  onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
}

export interface ApplyContractItemPricingPublicationResult {
  readonly status:
    | 'applied'
    | 'noop_fixed'
    | 'noop_no_policy'
    | 'noop_inherited_product_policy'
    | 'blocked';
  readonly alreadyApplied: boolean;
  readonly reusedExisting: boolean;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly resolvedEffectiveDate: string | null;
  readonly currencyCode: string | null;
  readonly sellUnitRateMinorUnits: number | null;
  readonly preservedQuantity: number | null;
  readonly previewToken: string | null;
  readonly decision: MarketplacePricingDecisionRow | null;
  readonly publication: MarketplacePricingPublicationRow | null;
  readonly revision: IContractLineUnitPricingRevision | null;
  readonly issues: MarketplacePricingReviewIssueRow[];
  readonly correctionIssue?: MarketplaceReconciliationIssueRow | null;
  readonly correctionIssueTransitions?: readonly MarketplaceIssueOpenedTransition[];
}

interface ContractItemTargetInspection {
  readonly ok: boolean;
  readonly configId: string | null;
  readonly recurringUnitKind: 'product' | 'service' | null;
  readonly contractCurrencyCode: string | null;
  readonly issues: MarketplacePricingReviewIssueDraft[];
}

async function inspectContractItemTarget(
  trx: Knex.Transaction,
  tenant: string,
  input: {
    clientContractId: string;
    contractLineId: string;
    serviceId: string;
    configId?: string | null;
  }
): Promise<ContractItemTargetInspection> {
  const db = tenantDb(trx, tenant);

  const clientContract = await db
    .table('client_contracts')
    .where({ client_contract_id: input.clientContractId })
    .select('client_contract_id', 'contract_id', 'client_id', 'is_active')
    .first();
  if (!clientContract) {
    throw new MarketplacePricingPublicationError(
      'invalid_input',
      `Client contract "${input.clientContractId}" was not found in tenant.`
    );
  }

  const contractLine = await db
    .table('contract_lines')
    .where({ contract_line_id: input.contractLineId })
    .select('contract_line_id', 'contract_id', 'contract_line_type', 'is_active')
    .first();
  if (!contractLine) {
    throw new MarketplacePricingPublicationError(
      'invalid_input',
      `Contract line "${input.contractLineId}" was not found in tenant.`
    );
  }

  const serviceRow = await db
    .table('service_catalog')
    .where({ service_id: input.serviceId })
    .select('service_id', 'item_kind', 'unit_of_measure')
    .first();
  if (!serviceRow) {
    throw new MarketplacePricingPublicationError(
      'invalid_input',
      `Service "${input.serviceId}" was not found in tenant.`
    );
  }

  // Resolve config_id (explicit or unique matching row on contract_line_service_configuration).
  let resolvedConfigId = input.configId ?? null;
  if (resolvedConfigId) {
    const cfg = await db
      .table('contract_line_service_configuration')
      .where({
        config_id: resolvedConfigId,
        contract_line_id: input.contractLineId,
        service_id: input.serviceId,
      })
      .select('config_id')
      .first();
    if (!cfg) {
      throw new MarketplacePricingPublicationError(
        'invalid_input',
        `Contract line service configuration "${resolvedConfigId}" does not match contractLineId "${input.contractLineId}" and serviceId "${input.serviceId}".`
      );
    }
  } else {
    const matchingConfigs = await db
      .table('contract_line_service_configuration')
      .where({
        contract_line_id: input.contractLineId,
        service_id: input.serviceId,
      })
      .select('config_id');
    if (matchingConfigs.length === 1) {
      resolvedConfigId = String(matchingConfigs[0].config_id);
    }
  }

  const baseContext: ReviewIssueScopeContext = {
    scopeKind: 'contract_item',
    serviceId: input.serviceId,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    configId: resolvedConfigId,
  };

  if (
    contractLine.contract_id !== null &&
    String(contractLine.contract_id) !== String(clientContract.contract_id)
  ) {
    return {
      ok: false,
      configId: resolvedConfigId,
      recurringUnitKind: null,
      contractCurrencyCode: null,
      issues: [
        buildReviewIssueDraft(baseContext, {
          issueCode: 'ineligible_target',
          summary: `Contract line "${input.contractLineId}" does not belong to client contract "${input.clientContractId}".`,
          remediationGuidance:
            'Verify the clientContractId and contractLineId pairing before publishing contract-specific pricing.',
          conflictingEntityType: 'client_contract',
          conflictingEntityId: input.clientContractId,
        }),
      ],
    };
  }

  // Load contract currency (never infer FX).
  const contractRow = clientContract.contract_id
    ? await db
        .table('contracts')
        .where({ contract_id: clientContract.contract_id })
        .select('contract_id', 'currency_code')
        .first()
    : null;
  const contractCurrencyCode: string | null =
    contractRow?.currency_code && String(contractRow.currency_code).trim().length > 0
      ? String(contractRow.currency_code).trim().toUpperCase()
      : (await getEffectiveTenantDefaultCurrency(trx, tenant)) ?? null;

  // Client-assignment isolation guard: refuse writing a client-specific pricing
  // revision onto a contract_line shared by multiple active client_contracts.
  if (contractLine.contract_id) {
    const activeAssignments = (await db
      .table('client_contracts')
      .where({ contract_id: contractLine.contract_id, is_active: true })
      .select('client_contract_id', 'client_id')) as Array<{
      client_contract_id: string;
      client_id: string;
    }>;
    if (activeAssignments.length > 1) {
      const otherAssignments = activeAssignments.filter(
        (a) => String(a.client_contract_id) !== input.clientContractId
      );
      return {
        ok: false,
        configId: resolvedConfigId,
        recurringUnitKind: null,
        contractCurrencyCode,
        issues: [
          buildReviewIssueDraft(
            { ...baseContext, currencyCode: contractCurrencyCode },
            {
              issueCode: 'shared_template_conflict',
              summary: `Contract line "${input.contractLineId}" is shared by ${activeAssignments.length} active client contracts; writing a client-specific price revision would leak pricing across clients.`,
              remediationGuidance:
                'Clone or split the shared contract line into a dedicated client contract line before applying a client-specific pricing override.',
              conflictingEntityType: 'client_contract',
              conflictingEntityId:
                otherAssignments[0]?.client_contract_id ?? String(contractLine.contract_id),
              details: {
                contractId: String(contractLine.contract_id),
                targetClientContractId: input.clientContractId,
                activeClientContractIds: activeAssignments.map((a) =>
                  String(a.client_contract_id)
                ),
                activeClientIds: activeAssignments.map((a) => String(a.client_id)),
              },
            }
          ),
        ],
      };
    }
  }

  if (!resolvedConfigId) {
    return {
      ok: false,
      configId: null,
      recurringUnitKind: null,
      contractCurrencyCode,
      issues: [
        buildReviewIssueDraft(
          { ...baseContext, currencyCode: contractCurrencyCode },
          {
            issueCode: 'ineligible_target',
            summary: `Could not resolve a unique contract_line_service_configuration for line "${input.contractLineId}" and service "${input.serviceId}".`,
            remediationGuidance:
              'Specify an explicit configId for the recurring product or unit-priced Fixed service configuration on this contract line.',
          }
        ),
      ],
    };
  }

  if (contractLine.contract_line_type !== 'Fixed') {
    return {
      ok: false,
      configId: resolvedConfigId,
      recurringUnitKind: null,
      contractCurrencyCode,
      issues: [
        buildReviewIssueDraft(
          { ...baseContext, currencyCode: contractCurrencyCode },
          {
            issueCode: 'ineligible_target',
            summary: `Contract line "${input.contractLineId}" has contract_line_type="${contractLine.contract_line_type}"; dated recurring unit pricing revisions require a Fixed contract line.`,
            remediationGuidance:
              'Configure this recurring product or unit-priced service on a Fixed contract line before publishing dated item revisions.',
          }
        ),
      ],
    };
  }

  const cfgRow = await db
    .table('contract_line_service_configuration as clsc')
    .innerJoin('contract_line_service_fixed_config as fc', function joinFixed() {
      this.on('fc.config_id', '=', 'clsc.config_id').andOn('fc.tenant', '=', 'clsc.tenant');
    })
    .where({
      'clsc.config_id': resolvedConfigId,
      'clsc.contract_line_id': input.contractLineId,
      'clsc.service_id': input.serviceId,
    })
    .select('clsc.configuration_type', 'fc.pricing_basis')
    .first();

  if (!cfgRow || cfgRow.configuration_type !== 'Fixed') {
    return {
      ok: false,
      configId: resolvedConfigId,
      recurringUnitKind: null,
      contractCurrencyCode,
      issues: [
        buildReviewIssueDraft(
          { ...baseContext, currencyCode: contractCurrencyCode },
          {
            issueCode: 'ineligible_target',
            summary: `Configuration "${resolvedConfigId}" is not an eligible Fixed configuration with a fixed_config record.`,
            remediationGuidance:
              'Ensure the contract line item has a Fixed configuration (`configuration_type = Fixed`) and `contract_line_service_fixed_config` row.',
          }
        ),
      ],
    };
  }

  const isProduct = serviceRow.item_kind === 'product';
  if (!isProduct && cfgRow.pricing_basis !== 'unit') {
    return {
      ok: false,
      configId: resolvedConfigId,
      recurringUnitKind: null,
      contractCurrencyCode,
      issues: [
        buildReviewIssueDraft(
          { ...baseContext, currencyCode: contractCurrencyCode },
          {
            issueCode: 'ineligible_target',
            summary: `Service "${input.serviceId}" uses bundle pricing (pricing_basis="${cfgRow.pricing_basis}"); only recurring catalog products or unit-priced Fixed services support dated item pricing revisions.`,
            remediationGuidance:
              'Switch the service configuration to unit pricing (`pricing_basis = unit`) or use a recurring catalog product.',
          }
        ),
      ],
    };
  }

  return {
    ok: true,
    configId: resolvedConfigId,
    recurringUnitKind: isProduct ? 'product' : 'service',
    contractCurrencyCode,
    issues: [],
  };
}

interface ExistingRevisionRow {
  revision_id: string;
  quantity: number;
  unit_rate_cents: number | null;
  price_policy: 'override' | 'catalog';
  version: number;
  created_by: string | null;
  updated_by: string | null;
  updated_at: string | null;
}

async function loadExistingRevisionAtBoundary(
  conn: Knex | Knex.Transaction,
  tenant: string,
  params: {
    contractLineId: string;
    serviceId: string;
    configId: string;
    effectivePeriodStart: string;
  }
): Promise<ExistingRevisionRow | null> {
  const row = await tenantDb(conn, tenant)
    .table('contract_line_unit_pricing_revisions')
    .where({
      contract_line_id: params.contractLineId,
      service_id: params.serviceId,
      config_id: params.configId,
      effective_period_start: params.effectivePeriodStart,
    })
    .select(
      'revision_id',
      'quantity',
      'unit_rate_cents',
      'price_policy',
      'version',
      'created_by',
      'updated_by',
      'updated_at'
    )
    .first();
  if (!row) return null;
  return {
    revision_id: String(row.revision_id),
    quantity: Number(row.quantity),
    unit_rate_cents: row.unit_rate_cents == null ? null : Number(row.unit_rate_cents),
    price_policy: row.price_policy === 'catalog' ? 'catalog' : 'override',
    version: Number(row.version ?? 1),
    created_by: row.created_by == null ? null : String(row.created_by),
    updated_by: row.updated_by == null ? null : String(row.updated_by),
    updated_at: toIsoStringOrNull(row.updated_at),
  };
}

async function evaluateContractItemPublicationCore(
  trx: Knex.Transaction,
  tenant: string,
  input: PreviewContractItemPricingPublicationInput,
  options: EvaluatePublicationCoreOptions = {}
): Promise<{
  asOfIso: string;
  status: ContractItemPricingPublicationPreview['status'];
  configId: string | null;
  recurringUnitKind: 'product' | 'service' | null;
  contractCurrencyCode: string | null;
  evaluation: EvaluateMarketplacePricingResult | null;
  resolvedEffectiveDate: string | null;
  currencyCode: string | null;
  sellUnitRateMinorUnits: number | null;
  targetPricePolicy: 'override' | 'catalog' | null;
  standingQuantity: number | null;
  currentUnitRateMinorUnits: number | null;
  currentPricePolicy: 'override' | 'catalog' | null;
  autoApplyEligible: boolean;
  previewToken: string | null;
  publicationFingerprint: string | null;
  existingPublication: MarketplacePricingPublicationRow | null;
  existingRevisionAtBoundary: ExistingRevisionRow | null;
  issues: MarketplacePricingReviewIssueDraft[];
}> {
  const asOfIso = parseIsoTimestampMs(input.asOf ?? new Date().toISOString(), 'asOf').iso;

  const target = await inspectContractItemTarget(trx, tenant, {
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    serviceId: input.serviceId,
    configId: input.configId,
  });

  if (!target.ok || !target.configId || !target.recurringUnitKind) {
    return {
      asOfIso,
      status: 'blocked',
      configId: target.configId,
      recurringUnitKind: target.recurringUnitKind,
      contractCurrencyCode: target.contractCurrencyCode,
      evaluation: null,
      resolvedEffectiveDate: null,
      currencyCode: target.contractCurrencyCode,
      sellUnitRateMinorUnits: null,
      targetPricePolicy: null,
      standingQuantity: null,
      currentUnitRateMinorUnits: null,
      currentPricePolicy: null,
      autoApplyEligible: false,
      previewToken: null,
      publicationFingerprint: null,
      existingPublication: null,
      existingRevisionAtBoundary: null,
      issues: target.issues,
    };
  }

  const resolvedConfigId = target.configId;
  const effectiveTargetCurrency = input.targetCurrencyCode ?? target.contractCurrencyCode;

  // Guard explicit targetCurrencyCode vs contract currency (no implicit FX).
  if (
    input.targetCurrencyCode &&
    target.contractCurrencyCode &&
    input.targetCurrencyCode.trim().toUpperCase() !== target.contractCurrencyCode
  ) {
    const errContext = await loadEffectiveContextForErrorEnrichment(trx, tenant, {
      scopeKind: 'contract_item',
      serviceId: input.serviceId,
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      configId: resolvedConfigId,
      asOfIso,
      supplierOfferId: input.supplierOfferId,
      targetCurrencyCode: target.contractCurrencyCode,
    });
    return {
      asOfIso,
      status: 'blocked',
      configId: resolvedConfigId,
      recurringUnitKind: target.recurringUnitKind,
      contractCurrencyCode: target.contractCurrencyCode,
      evaluation: null,
      resolvedEffectiveDate: null,
      currencyCode: target.contractCurrencyCode,
      sellUnitRateMinorUnits: null,
      targetPricePolicy: null,
      standingQuantity: null,
      currentUnitRateMinorUnits: null,
      currentPricePolicy: null,
      autoApplyEligible: false,
      previewToken: null,
      publicationFingerprint: null,
      existingPublication: null,
      existingRevisionAtBoundary: null,
      issues: [
        buildReviewIssueDraft(errContext, {
          issueCode: 'currency_mismatch',
          summary: `Requested targetCurrencyCode "${input.targetCurrencyCode.trim().toUpperCase()}" does not match contract currency "${target.contractCurrencyCode}" (FX is never inferred).`,
          remediationGuidance:
            'Publish contract-item pricing in the contract currency or update the cost/policy currency to match the contract.',
          conflictingEntityType: 'client_contract',
          conflictingEntityId: input.clientContractId,
          details: {
            requestedCurrencyCode: input.targetCurrencyCode.trim().toUpperCase(),
            contractCurrencyCode: target.contractCurrencyCode,
          },
        }),
      ],
    };
  }

  if (input.candidatePolicyOverride) {
    const errContext = await loadEffectiveContextForErrorEnrichment(trx, tenant, {
      scopeKind: 'contract_item',
      serviceId: input.serviceId,
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      configId: resolvedConfigId,
      asOfIso,
      supplierOfferId: input.supplierOfferId,
      targetCurrencyCode: effectiveTargetCurrency,
    });
    const candidateIssue = validateCandidatePolicyOverridePure(
      input.candidatePolicyOverride,
      errContext
    );
    if (candidateIssue) {
      return {
        asOfIso,
        status: 'blocked',
        configId: resolvedConfigId,
        recurringUnitKind: target.recurringUnitKind,
        contractCurrencyCode: target.contractCurrencyCode,
        evaluation: null,
        resolvedEffectiveDate: null,
        currencyCode: effectiveTargetCurrency,
        sellUnitRateMinorUnits: null,
        targetPricePolicy: null,
        standingQuantity: null,
        currentUnitRateMinorUnits: null,
        currentPricePolicy: null,
        autoApplyEligible: false,
        previewToken: null,
        publicationFingerprint: null,
        existingPublication: null,
        existingRevisionAtBoundary: null,
        issues: [candidateIssue],
      };
    }
  }

  let evaluation: EvaluateMarketplacePricingResult;
  try {
    evaluation = await evaluateMarketplacePricing(trx, tenant, {
      scopeKind: 'contract_item',
      serviceId: input.serviceId,
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      configId: resolvedConfigId,
      asOf: asOfIso,
      supplierOfferId: input.supplierOfferId,
      costAuthorityOverride: input.costAuthorityOverride,
      costEntryKind: input.costEntryKind,
      preferFinalOverEstimated: input.preferFinalOverEstimated,
      targetCurrencyCode: effectiveTargetCurrency,
      expectedUnitOfMeasure: input.expectedUnitOfMeasure,
      schedule: input.schedule,
      catalogFallbackPrice: input.catalogFallbackPrice,
      quantityPolicyContext: input.quantityPolicyContext,
      persist: false,
      lockForApply: options.lockForApply,
      metadata: input.metadata,
    });
  } catch (error) {
    const errContext = await loadEffectiveContextForErrorEnrichment(trx, tenant, {
      scopeKind: 'contract_item',
      serviceId: input.serviceId,
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      configId: resolvedConfigId,
      asOfIso,
      supplierOfferId: input.supplierOfferId,
      targetCurrencyCode: effectiveTargetCurrency,
    });
    const issues = buildEvaluationErrorIssues({
      error,
      errContext,
      expectations: options.concurrencyExpectations,
    });
    return {
      asOfIso,
      status: 'blocked',
      configId: resolvedConfigId,
      recurringUnitKind: target.recurringUnitKind,
      contractCurrencyCode: target.contractCurrencyCode,
      evaluation: null,
      resolvedEffectiveDate: null,
      currencyCode: effectiveTargetCurrency,
      sellUnitRateMinorUnits: null,
      targetPricePolicy: null,
      standingQuantity: null,
      currentUnitRateMinorUnits: null,
      currentPricePolicy: null,
      autoApplyEligible: false,
      previewToken: null,
      publicationFingerprint: null,
      existingPublication: null,
      existingRevisionAtBoundary: null,
      issues,
    };
  }

  if (evaluation.precedenceSource === 'catalog_default') {
    return {
      asOfIso,
      status: 'noop_no_policy',
      configId: resolvedConfigId,
      recurringUnitKind: target.recurringUnitKind,
      contractCurrencyCode: target.contractCurrencyCode,
      evaluation,
      resolvedEffectiveDate: null,
      currencyCode: target.contractCurrencyCode,
      sellUnitRateMinorUnits: null,
      targetPricePolicy: null,
      standingQuantity: null,
      currentUnitRateMinorUnits: null,
      currentPricePolicy: null,
      autoApplyEligible: false,
      previewToken: null,
      publicationFingerprint: null,
      existingPublication: null,
      existingRevisionAtBoundary: null,
      issues: [],
    };
  }

  // Inherited product rules publish via the catalogue writer — do not write a
  // contract override revision that would detach this line from catalogue inheritance.
  if (evaluation.precedenceSource === 'product_policy') {
    return {
      asOfIso,
      status: 'noop_inherited_product_policy',
      configId: resolvedConfigId,
      recurringUnitKind: target.recurringUnitKind,
      contractCurrencyCode: target.contractCurrencyCode,
      evaluation,
      resolvedEffectiveDate: evaluation.timing?.resolvedEffectiveDate ?? null,
      currencyCode: evaluation.computation?.currencyCode ?? target.contractCurrencyCode,
      sellUnitRateMinorUnits: evaluation.computation?.sellUnitRateMinorUnits ?? null,
      targetPricePolicy: 'catalog',
      standingQuantity: null,
      currentUnitRateMinorUnits: null,
      currentPricePolicy: null,
      autoApplyEligible: Boolean(evaluation.policyVersion?.auto_apply),
      previewToken: null,
      publicationFingerprint: null,
      existingPublication: null,
      existingRevisionAtBoundary: null,
      issues: [],
    };
  }

  if (!evaluation.computation || !evaluation.timing || !evaluation.decisionFingerprint) {
    return {
      asOfIso,
      status: 'noop_no_policy',
      configId: resolvedConfigId,
      recurringUnitKind: target.recurringUnitKind,
      contractCurrencyCode: target.contractCurrencyCode,
      evaluation,
      resolvedEffectiveDate: null,
      currencyCode: target.contractCurrencyCode,
      sellUnitRateMinorUnits: null,
      targetPricePolicy: null,
      standingQuantity: null,
      currentUnitRateMinorUnits: null,
      currentPricePolicy: null,
      autoApplyEligible: false,
      previewToken: null,
      publicationFingerprint: null,
      existingPublication: null,
      existingRevisionAtBoundary: null,
      issues: [],
    };
  }

  const resolvedEffectiveDate = evaluation.timing.resolvedEffectiveDate;
  const currencyCode = evaluation.computation.currencyCode;
  const sellUnitRateMinorUnits = evaluation.computation.sellUnitRateMinorUnits;
  const targetPricePolicy: 'override' | 'catalog' =
    evaluation.pricingMode === 'catalog_price' ? 'catalog' : 'override';
  const autoApplyEligible = Boolean(evaluation.policyVersion?.auto_apply);

  // Read standing quantity & rate independently of price (quantity is preserved!).
  const effectiveUnitPricing = await resolveEffectiveRecurringUnitPricingInTransaction({
    trx,
    tenant,
    contractLineId: input.contractLineId,
    serviceId: input.serviceId,
    configId: resolvedConfigId,
    kind: target.recurringUnitKind,
    boundary: resolvedEffectiveDate,
  });

  const existingRevision = await loadExistingRevisionAtBoundary(trx, tenant, {
    contractLineId: input.contractLineId,
    serviceId: input.serviceId,
    configId: resolvedConfigId,
    effectivePeriodStart: resolvedEffectiveDate,
  });

  const latestPolicyVersionNumber = await loadLatestPolicyVersionNumber(
    trx,
    tenant,
    evaluation.policy?.policy_id ?? null
  );

  const publicationFingerprint = computePricingPublicationFingerprint({
    tenant,
    scopeKind: 'contract_item',
    targetKind: 'contract_item_revision',
    serviceId: input.serviceId,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    configId: resolvedConfigId,
    decisionFingerprint: evaluation.decisionFingerprint,
    resolvedEffectiveDate,
    currencyCode,
    sellUnitRateMinorUnits,
  });

  const previewToken = computePricingPreviewToken({
    tenant,
    scopeKind: 'contract_item',
    serviceId: input.serviceId,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    configId: resolvedConfigId,
    assignmentId: evaluation.assignment?.assignment_id ?? null,
    assignmentStatus: evaluation.assignment?.status ?? null,
    assignmentUpdatedAt: toIsoStringOrNull(evaluation.assignment?.updated_at),
    policyId: evaluation.policy?.policy_id ?? null,
    policyStatus: evaluation.policy?.status ?? null,
    policyVersionId: evaluation.policyVersion?.policy_version_id ?? null,
    policyVersionNumber: evaluation.policyVersion?.version_number ?? null,
    latestPolicyVersionNumber,
    decisionFingerprint: evaluation.decisionFingerprint,
    resolvedEffectiveDate,
    currencyCode,
    sellUnitRateMinorUnits,
    boundaryState: {
      standingQuantity: effectiveUnitPricing.quantity,
      currentPricePolicy: effectiveUnitPricing.pricePolicy,
      currentUnitRateCents: effectiveUnitPricing.unitRateCents,
      existingRevisionId: existingRevision?.revision_id ?? null,
      existingRevisionVersion: existingRevision?.version ?? null,
      existingRevisionQuantity: existingRevision?.quantity ?? null,
      existingRevisionRate: existingRevision?.unit_rate_cents ?? null,
      existingRevisionPolicy: existingRevision?.price_policy ?? null,
      existingRevisionUpdatedAt: existingRevision?.updated_at ?? null,
    },
  });

  const existingPublication = await findPricingPublicationByFingerprint(
    trx,
    tenant,
    publicationFingerprint
  );

  const issueContext: ReviewIssueScopeContext = {
    scopeKind: 'contract_item',
    serviceId: input.serviceId,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    configId: resolvedConfigId,
    assignmentId: evaluation.assignment?.assignment_id ?? null,
    policyId: evaluation.policy?.policy_id ?? null,
    policyVersionId: evaluation.policyVersion?.policy_version_id ?? null,
    supplierOfferId: evaluation.costBasis?.offer.supplier_offer_id ?? null,
    costEntryId: evaluation.costBasis?.costEntry.cost_entry_id ?? null,
    effectiveDate: resolvedEffectiveDate,
    currencyCode,
  };

  // Fixed-rate agreement preservation: if the agreed fixed price is already the
  // effective standing rate (and there is no conflicting different revision at
  // this boundary), emit zero spurious writes across wholesale cost changes.
  const isFixedAgreement =
    evaluation.precedenceSource === 'contract_item_fixed' ||
    evaluation.pricingMode === 'fixed_rate';
  if (
    isFixedAgreement &&
    effectiveUnitPricing.pricePolicy === 'override' &&
    effectiveUnitPricing.unitRateCents === sellUnitRateMinorUnits &&
    (!existingRevision ||
      (existingRevision.price_policy === 'override' &&
        existingRevision.unit_rate_cents === sellUnitRateMinorUnits))
  ) {
    return {
      asOfIso,
      status: existingPublication?.status === 'applied' ? 'already_applied' : 'noop_fixed',
      configId: resolvedConfigId,
      recurringUnitKind: target.recurringUnitKind,
      contractCurrencyCode: target.contractCurrencyCode,
      evaluation,
      resolvedEffectiveDate,
      currencyCode,
      sellUnitRateMinorUnits,
      targetPricePolicy,
      standingQuantity: effectiveUnitPricing.quantity,
      currentUnitRateMinorUnits: effectiveUnitPricing.unitRateCents,
      currentPricePolicy: effectiveUnitPricing.pricePolicy,
      autoApplyEligible,
      previewToken,
      publicationFingerprint,
      existingPublication,
      existingRevisionAtBoundary: existingRevision,
      issues: [],
    };
  }

  // Idempotent replay check: this exact publication already wrote the revision
  // at this boundary and no manual edit has bumped its version or altered rate/policy.
  if (
    existingPublication &&
    existingPublication.status === 'applied' &&
    existingRevision &&
    existingPublication.revision_id === existingRevision.revision_id &&
    existingPublication.revision_version === existingRevision.version &&
    existingRevision.price_policy === targetPricePolicy &&
    (targetPricePolicy === 'catalog' ||
      existingRevision.unit_rate_cents === sellUnitRateMinorUnits)
  ) {
    return {
      asOfIso,
      status: 'already_applied',
      configId: resolvedConfigId,
      recurringUnitKind: target.recurringUnitKind,
      contractCurrencyCode: target.contractCurrencyCode,
      evaluation,
      resolvedEffectiveDate,
      currencyCode,
      sellUnitRateMinorUnits,
      targetPricePolicy,
      standingQuantity: effectiveUnitPricing.quantity,
      currentUnitRateMinorUnits: effectiveUnitPricing.unitRateCents,
      currentPricePolicy: effectiveUnitPricing.pricePolicy,
      autoApplyEligible,
      previewToken,
      publicationFingerprint,
      existingPublication,
      existingRevisionAtBoundary: existingRevision,
      issues: [],
    };
  }

  const issues: MarketplacePricingReviewIssueDraft[] = [];

  // Check invoiced-period & canonical cadence boundary rules.
  const billedError = await rejectBilledSeatBoundary({
    trx,
    tenant,
    contractLineId: input.contractLineId,
    effectivePeriodStart: resolvedEffectiveDate,
  });
  if (billedError) {
    issues.push(
      buildReviewIssueDraft(issueContext, {
        issueCode: 'billed_period_protected',
        summary: billedError,
        remediationGuidance:
          'Advance the repricing boundary to the next unbilled service-period start date; already-billed periods are immutable.',
        conflictingEntityType: 'service_period',
        conflictingEntityId: resolvedEffectiveDate,
        details: {
          resolvedEffectiveDate,
          contractLineId: input.contractLineId,
          sellUnitRateMinorUnits,
        },
      })
    );
  } else {
    const boundaryError = await validateProspectivePricingBoundary(
      trx,
      tenant,
      input.contractLineId,
      resolvedEffectiveDate
    );
    if (boundaryError) {
      issues.push(
        buildReviewIssueDraft(issueContext, {
          issueCode: 'billed_period_protected',
          summary: boundaryError,
          remediationGuidance:
            'Choose a canonical unbilled service-period boundary for this contract cadence; mid-period price changes are not permitted.',
          conflictingEntityType: 'service_period',
          conflictingEntityId: resolvedEffectiveDate,
          details: {
            resolvedEffectiveDate,
            contractLineId: input.contractLineId,
            sellUnitRateMinorUnits,
          },
        })
      );
    }
  }

  // Detect pending manual revision (or conflicting revision) at the exact boundary.
  if (existingRevision) {
    const priorPubForRevision = await marketplacePricingPublicationTables(trx, tenant)
      .publications()
      .where({ revision_id: existingRevision.revision_id })
      .orderBy('published_at', 'desc')
      .first();

    const editedManuallyAfterPublication =
      priorPubForRevision != null &&
      priorPubForRevision.revision_version != null &&
      existingRevision.version > priorPubForRevision.revision_version;
    const isUnownedManualRevision = priorPubForRevision == null;

    if (isUnownedManualRevision || editedManuallyAfterPublication) {
      issues.push(
        buildReviewIssueDraft(issueContext, {
          issueCode: 'pending_manual_revision',
          summary: `Pending manual contract revision (${existingRevision.revision_id}, v${existingRevision.version}, policy=${existingRevision.price_policy}, rate=${existingRevision.unit_rate_cents ?? 'catalog'}, qty=${existingRevision.quantity}) already exists at boundary ${resolvedEffectiveDate}; refusing to overwrite manual edit with rate ${sellUnitRateMinorUnits}.`,
          remediationGuidance:
            'Review the pending manual contract revision at this boundary and reconcile or supersede it explicitly before applying automated marketplace pricing.',
          conflictingEntityType: 'contract_line_unit_pricing_revision',
          conflictingEntityId: existingRevision.revision_id,
          details: {
            revisionId: existingRevision.revision_id,
            revisionVersion: existingRevision.version,
            existingQuantity: existingRevision.quantity,
            existingPricePolicy: existingRevision.price_policy,
            existingUnitRateCents: existingRevision.unit_rate_cents,
            existingCreatedBy: existingRevision.created_by,
            existingUpdatedBy: existingRevision.updated_by,
            proposedPricePolicy: targetPricePolicy,
            proposedUnitRateCents:
              targetPricePolicy === 'override' ? sellUnitRateMinorUnits : null,
            effectivePeriodStart: resolvedEffectiveDate,
          },
        })
      );
    } else {
      // Another marketplace pricing policy/decision already wrote a different rate
      // to this exact boundary — require review rather than silently overwriting.
      issues.push(
        buildReviewIssueDraft(issueContext, {
          issueCode: 'concurrent_policy_edit',
          summary: `Boundary ${resolvedEffectiveDate} already carries revision ${existingRevision.revision_id} (v${existingRevision.version}, rate=${existingRevision.unit_rate_cents ?? 'catalog'}) published by an earlier pricing decision (${priorPubForRevision.decision_id}).`,
          remediationGuidance:
            'Review the conflicting policy publication at this service-period boundary before superseding the scheduled rate.',
          conflictingEntityType: 'contract_line_unit_pricing_revision',
          conflictingEntityId: existingRevision.revision_id,
          details: {
            revisionId: existingRevision.revision_id,
            revisionVersion: existingRevision.version,
            priorPublicationId: priorPubForRevision.publication_id,
            priorDecisionId: priorPubForRevision.decision_id,
            priorPolicyVersionId: priorPubForRevision.policy_version_id,
            existingUnitRateCents: existingRevision.unit_rate_cents,
            proposedUnitRateCents:
              targetPricePolicy === 'override' ? sellUnitRateMinorUnits : null,
          },
        })
      );
    }
  }

  return {
    asOfIso,
    status: issues.length > 0 ? 'blocked' : 'ready',
    configId: resolvedConfigId,
    recurringUnitKind: target.recurringUnitKind,
    contractCurrencyCode: target.contractCurrencyCode,
    evaluation,
    resolvedEffectiveDate,
    currencyCode,
    sellUnitRateMinorUnits,
    targetPricePolicy,
    standingQuantity: effectiveUnitPricing.quantity,
    currentUnitRateMinorUnits: effectiveUnitPricing.unitRateCents,
    currentPricePolicy: effectiveUnitPricing.pricePolicy,
    autoApplyEligible,
    previewToken,
    publicationFingerprint,
    existingPublication,
    existingRevisionAtBoundary: existingRevision,
    issues,
  };
}

export async function previewContractItemPricingPublication(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: PreviewContractItemPricingPublicationInput
): Promise<ContractItemPricingPublicationPreview> {
  return runInTransaction(conn, async (trx) => {
    const core = await evaluateContractItemPublicationCore(trx, tenant, input);
    const persistedIssues =
      input.recordIssues && core.issues.length > 0
        ? await persistIssueDrafts(trx, tenant, core.issues)
        : [];
    return {
      status: core.status,
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      serviceId: input.serviceId,
      configId: core.configId,
      recurringUnitKind: core.recurringUnitKind,
      contractCurrencyCode: core.contractCurrencyCode,
      resolvedEffectiveDate: core.resolvedEffectiveDate,
      currencyCode: core.currencyCode,
      sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
      targetPricePolicy: core.targetPricePolicy,
      standingQuantity: core.standingQuantity,
      currentUnitRateMinorUnits: core.currentUnitRateMinorUnits,
      currentPricePolicy: core.currentPricePolicy,
      autoApplyEligible: core.autoApplyEligible,
      previewToken: core.previewToken,
      publicationFingerprint: core.publicationFingerprint,
      decisionFingerprint: core.evaluation?.decisionFingerprint ?? null,
      evaluation: core.evaluation,
      existingPublication: core.existingPublication,
      issues: core.issues,
      persistedIssues,
    };
  });
}

export async function applyContractItemPricingPublication(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ApplyContractItemPricingPublicationInput
): Promise<ApplyContractItemPricingPublicationResult> {
  return runInTransaction(conn, async (trx) => {
    await lockTenantBilling(trx, tenant);

    const core = await evaluateContractItemPublicationCore(trx, tenant, input, {
      lockForApply: true,
      concurrencyExpectations: input,
    });

    if (
      core.status === 'noop_no_policy' ||
      core.status === 'noop_inherited_product_policy'
    ) {
      if (hasConcurrencyExpectations(input)) {
        const noopDriftContext: ReviewIssueScopeContext = {
          scopeKind: 'contract_item',
          serviceId: input.serviceId,
          clientContractId: input.clientContractId,
          contractLineId: input.contractLineId,
          configId: core.configId,
          assignmentId: core.evaluation?.assignment?.assignment_id ?? null,
          policyId: core.evaluation?.policy?.policy_id ?? null,
          policyVersionId: core.evaluation?.policyVersion?.policy_version_id ?? null,
          effectiveDate: core.resolvedEffectiveDate,
          currencyCode: core.currencyCode,
        };
        const concurrencyIssue = detectConcurrentPolicyEditIssue({
          expectedPreviewToken: input.expectedPreviewToken,
          expectedPolicyVersionId: input.expectedPolicyVersionId,
          expectedAssignmentId: input.expectedAssignmentId,
          expectedDecisionFingerprint: input.expectedDecisionFingerprint,
          actualPreviewToken: core.previewToken,
          actualPolicyVersionId: core.evaluation?.policyVersion?.policy_version_id ?? null,
          actualAssignmentId: core.evaluation?.assignment?.assignment_id ?? null,
          actualDecisionFingerprint: core.evaluation?.decisionFingerprint ?? null,
          context: noopDriftContext,
        });
        if (concurrencyIssue) {
          const persistedIssues = await persistIssueDrafts(trx, tenant, [concurrencyIssue]);
          return {
            status: 'blocked',
            alreadyApplied: false,
            reusedExisting: false,
            clientContractId: input.clientContractId,
            contractLineId: input.contractLineId,
            serviceId: input.serviceId,
            configId: core.configId,
            resolvedEffectiveDate: core.resolvedEffectiveDate,
            currencyCode: core.currencyCode,
            sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
            preservedQuantity: core.standingQuantity,
            previewToken: core.previewToken,
            decision: null,
            publication: null,
            revision: null,
            issues: persistedIssues,
          };
        }
      }
      return {
        status: core.status,
        alreadyApplied: false,
        reusedExisting: false,
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        serviceId: input.serviceId,
        configId: core.configId,
        resolvedEffectiveDate: core.resolvedEffectiveDate,
        currencyCode: core.currencyCode,
        sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
        preservedQuantity: core.standingQuantity,
        previewToken: core.previewToken,
        decision: null,
        publication: null,
        revision: null,
        issues: [],
      };
    }

    if (
      !core.evaluation ||
      !core.evaluation.computation ||
      !core.evaluation.timing ||
      !core.configId ||
      !core.recurringUnitKind
    ) {
      const persistedIssues = await persistIssueDrafts(trx, tenant, core.issues);
      return {
        status: 'blocked',
        alreadyApplied: false,
        reusedExisting: false,
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        serviceId: input.serviceId,
        configId: core.configId,
        resolvedEffectiveDate: core.resolvedEffectiveDate,
        currencyCode: core.currencyCode,
        sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
        preservedQuantity: core.standingQuantity,
        previewToken: core.previewToken,
        decision: null,
        publication: null,
        revision: null,
        issues: persistedIssues,
      };
    }

    const issueContext: ReviewIssueScopeContext = {
      scopeKind: 'contract_item',
      serviceId: input.serviceId,
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      configId: core.configId,
      assignmentId: core.evaluation.assignment?.assignment_id ?? null,
      policyId: core.evaluation.policy?.policy_id ?? null,
      policyVersionId: core.evaluation.policyVersion?.policy_version_id ?? null,
      supplierOfferId: core.evaluation.costBasis?.offer.supplier_offer_id ?? null,
      costEntryId: core.evaluation.costBasis?.costEntry.cost_entry_id ?? null,
      effectiveDate: core.resolvedEffectiveDate,
      currencyCode: core.currencyCode,
    };

    // 1. Authorization gate.
    const authCheck = evaluatePublicationAuthorizationPure({
      authorization: input.authorization,
      policyAutoApply: core.autoApplyEligible,
      context: issueContext,
    });
    if ('issue' in authCheck) {
      const persistedIssues = await persistIssueDrafts(trx, tenant, [authCheck.issue]);
      return {
        status: 'blocked',
        alreadyApplied: false,
        reusedExisting: false,
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        serviceId: input.serviceId,
        configId: core.configId,
        resolvedEffectiveDate: core.resolvedEffectiveDate,
        currencyCode: core.currencyCode,
        sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
        preservedQuantity: core.standingQuantity,
        previewToken: core.previewToken,
        decision: null,
        publication: null,
        revision: null,
        issues: persistedIssues,
      };
    }

    // 2. Fixed-rate no-op: agreed fixed rate is already standing — zero spurious writes.
    if (core.status === 'noop_fixed') {
      if (core.existingPublication) {
        const tokenMatchesOriginalOrCurrent =
          input.expectedPreviewToken == null ||
          input.expectedPreviewToken === core.existingPublication.preview_token ||
          input.expectedPreviewToken === core.previewToken;
        const versionMatches =
          input.expectedPolicyVersionId == null ||
          input.expectedPolicyVersionId === core.existingPublication.policy_version_id;
        const assignmentMatches =
          input.expectedAssignmentId == null ||
          input.expectedAssignmentId === core.existingPublication.assignment_id;
        const decisionMatches =
          input.expectedDecisionFingerprint == null ||
          input.expectedDecisionFingerprint === core.existingPublication.decision_fingerprint;

        if (
          tokenMatchesOriginalOrCurrent &&
          versionMatches &&
          assignmentMatches &&
          decisionMatches
        ) {
          const existingDecision = await marketplacePricingTables(trx, tenant)
            .decisions()
            .where({ decision_id: core.existingPublication.decision_id })
            .first();
          return {
            status: 'noop_fixed',
            alreadyApplied: true,
            reusedExisting: true,
            clientContractId: input.clientContractId,
            contractLineId: input.contractLineId,
            serviceId: input.serviceId,
            configId: core.configId,
            resolvedEffectiveDate: core.resolvedEffectiveDate,
            currencyCode: core.currencyCode,
            sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
            preservedQuantity: core.standingQuantity,
            previewToken: core.previewToken,
            decision: existingDecision ?? null,
            publication: core.existingPublication,
            revision: null,
            issues: [],
          };
        }
      }

      const { decision } = await persistEvaluatedMarketplacePricingDecision(trx, tenant, {
        scopeKind: 'contract_item',
        serviceId: input.serviceId,
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        configId: core.configId,
        asOf: core.asOfIso,
        evaluation: core.evaluation,
        metadata: input.metadata,
      });

      const noopContext: ReviewIssueScopeContext = {
        ...issueContext,
        decisionId: decision.decision_id,
      };
      const noopConcurrencyIssue = detectConcurrentPolicyEditIssue({
        expectedPreviewToken: input.expectedPreviewToken,
        expectedPolicyVersionId: input.expectedPolicyVersionId,
        expectedAssignmentId: input.expectedAssignmentId,
        expectedDecisionFingerprint: input.expectedDecisionFingerprint,
        actualPreviewToken: core.previewToken!,
        actualPolicyVersionId: core.evaluation.policyVersion?.policy_version_id ?? null,
        actualAssignmentId: core.evaluation.assignment?.assignment_id ?? null,
        actualDecisionFingerprint: core.evaluation.decisionFingerprint!,
        context: noopContext,
      });
      if (noopConcurrencyIssue) {
        const persistedIssues = await persistIssueDrafts(trx, tenant, [noopConcurrencyIssue]);
        return {
          status: 'blocked',
          alreadyApplied: false,
          reusedExisting: false,
          clientContractId: input.clientContractId,
          contractLineId: input.contractLineId,
          serviceId: input.serviceId,
          configId: core.configId,
          resolvedEffectiveDate: core.resolvedEffectiveDate,
          currencyCode: core.currencyCode,
          sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
          preservedQuantity: core.standingQuantity,
          previewToken: core.previewToken,
          decision,
          publication: null,
          revision: null,
          issues: persistedIssues,
        };
      }

      const nowIso = new Date().toISOString();
      const noopPubFields = {
        decision_id: decision.decision_id,
        decision_fingerprint: decision.decision_fingerprint,
        assignment_id: core.evaluation.assignment?.assignment_id ?? null,
        policy_id: core.evaluation.policy?.policy_id ?? null,
        policy_version_id: core.evaluation.policyVersion?.policy_version_id ?? null,
        policy_version_number: core.evaluation.policyVersion?.version_number ?? null,
        authorization_mode: assertPublicationAuthMode(input.authorization.mode),
        authorized_by: input.authorization.actorUserId?.trim() || null,
        preview_token: input.expectedPreviewToken ?? core.previewToken,
        preserved_quantity: core.standingQuantity,
        price_policy: core.targetPricePolicy,
        revision_id: core.existingRevisionAtBoundary?.revision_id ?? null,
        revision_version: core.existingRevisionAtBoundary?.version ?? null,
        status: 'noop_fixed' as const,
        impact_summary: JSON.stringify({
          standingQuantity: core.standingQuantity,
          currentUnitRateMinorUnits: core.currentUnitRateMinorUnits,
          preservedFixedAgreement: true,
        }) as unknown as Record<string, unknown>,
        metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<string, unknown>,
        published_at: nowIso,
        updated_at: nowIso,
      };
      const noopTables = marketplacePricingPublicationTables(trx, tenant);
      const [publication] = core.existingPublication
        ? await noopTables
            .publications()
            .where({ publication_id: core.existingPublication.publication_id })
            .update(noopPubFields)
            .returning('*')
        : await noopTables
            .publications()
            .insert({
              tenant,
              publication_fingerprint: core.publicationFingerprint!,
              scope_kind: 'contract_item',
              target_kind: 'contract_item_revision',
              service_id: input.serviceId,
              client_contract_id: input.clientContractId,
              contract_line_id: input.contractLineId,
              config_id: core.configId,
              resolved_effective_date: core.resolvedEffectiveDate!,
              currency_code: core.currencyCode!,
              sell_unit_rate_minor_units: core.sellUnitRateMinorUnits!,
              service_price_id: null,
              default_rate_updated: false,
              created_at: nowIso,
              ...noopPubFields,
            })
            .returning('*');

      return {
        status: 'noop_fixed',
        alreadyApplied: false,
        reusedExisting: false,
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        serviceId: input.serviceId,
        configId: core.configId,
        resolvedEffectiveDate: core.resolvedEffectiveDate,
        currencyCode: core.currencyCode,
        sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
        preservedQuantity: core.standingQuantity,
        previewToken: core.previewToken,
        decision,
        publication,
        revision: null,
        issues: [],
      };
    }

    // 3. Idempotent replay check: return existing applied publication with zero
    //    duplicate revision or history rows.
    if (core.status === 'already_applied' && core.existingPublication) {
      const tokenMatchesOriginalOrCurrent =
        input.expectedPreviewToken == null ||
        input.expectedPreviewToken === core.existingPublication.preview_token ||
        input.expectedPreviewToken === core.previewToken;
      const versionMatches =
        input.expectedPolicyVersionId == null ||
        input.expectedPolicyVersionId === core.existingPublication.policy_version_id;
      const assignmentMatches =
        input.expectedAssignmentId == null ||
        input.expectedAssignmentId === core.existingPublication.assignment_id;
      const decisionMatches =
        input.expectedDecisionFingerprint == null ||
        input.expectedDecisionFingerprint === core.existingPublication.decision_fingerprint;

      if (
        tokenMatchesOriginalOrCurrent &&
        versionMatches &&
        assignmentMatches &&
        decisionMatches
      ) {
        const existingDecision = await marketplacePricingTables(trx, tenant)
          .decisions()
          .where({ decision_id: core.existingPublication.decision_id })
          .first();
        const liveRevision = core.existingPublication.revision_id
          ? await tenantDb(trx, tenant)
              .table('contract_line_unit_pricing_revisions')
              .where({ revision_id: core.existingPublication.revision_id })
              .first()
          : null;
        return {
          status: 'applied',
          alreadyApplied: true,
          reusedExisting: true,
          clientContractId: input.clientContractId,
          contractLineId: input.contractLineId,
          serviceId: input.serviceId,
          configId: core.configId,
          resolvedEffectiveDate: core.resolvedEffectiveDate,
          currencyCode: core.currencyCode,
          sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
          preservedQuantity: core.existingPublication.preserved_quantity,
          previewToken: core.previewToken,
          decision: existingDecision ?? null,
          publication: core.existingPublication,
          revision: (liveRevision as IContractLineUnitPricingRevision | null) ?? null,
          issues: [],
        };
      }
    }

    // 4. Persist the single coherent S6 evaluation snapshot idempotently for
    //    provenance on conflict or apply (never re-evaluating under a newer snapshot).
    const { decision } = await persistEvaluatedMarketplacePricingDecision(trx, tenant, {
      scopeKind: 'contract_item',
      serviceId: input.serviceId,
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      configId: core.configId,
      asOf: core.asOfIso,
      evaluation: core.evaluation,
      metadata: input.metadata,
    });
    const enrichedContext: ReviewIssueScopeContext = {
      ...issueContext,
      decisionId: decision.decision_id,
    };

    const blockingDrafts: MarketplacePricingReviewIssueDraft[] = core.issues.map((draft) => ({
      ...draft,
      decisionId: draft.decisionId ?? decision.decision_id,
    }));

    const concurrencyIssue = detectConcurrentPolicyEditIssue({
      expectedPreviewToken: input.expectedPreviewToken,
      expectedPolicyVersionId: input.expectedPolicyVersionId,
      expectedAssignmentId: input.expectedAssignmentId,
      expectedDecisionFingerprint: input.expectedDecisionFingerprint,
      actualPreviewToken: core.previewToken!,
      actualPolicyVersionId: core.evaluation.policyVersion?.policy_version_id ?? null,
      actualAssignmentId: core.evaluation.assignment?.assignment_id ?? null,
      actualDecisionFingerprint: core.evaluation.decisionFingerprint!,
      context: enrichedContext,
    });

    if (concurrencyIssue) {
      const policyOrDecisionChanged =
        (input.expectedPolicyVersionId != null &&
          input.expectedPolicyVersionId !==
            (core.evaluation.policyVersion?.policy_version_id ?? null)) ||
        (input.expectedAssignmentId != null &&
          input.expectedAssignmentId !== (core.evaluation.assignment?.assignment_id ?? null)) ||
        (input.expectedDecisionFingerprint != null &&
          input.expectedDecisionFingerprint !== core.evaluation.decisionFingerprint) ||
        blockingDrafts.length === 0;
      if (policyOrDecisionChanged) {
        blockingDrafts.unshift(concurrencyIssue);
      }
    }

    // Check for any protected (issued, paid, or exported) invoice covering
    // resolvedEffectiveDate so late pricing/policy changes never mutate
    // protected history and always record explicit original-charge references.
    const clientContractRow = await tenantDb(trx, tenant)
      .table('client_contracts')
      .where({ client_contract_id: input.clientContractId })
      .first<{ client_id: string } | undefined>('client_id');

    let protectedMatches: ProtectedInvoicePeriodMatch[] = [];
    if (clientContractRow && core.resolvedEffectiveDate) {
      const [y, m, d] = core.resolvedEffectiveDate.split('-').map(Number);
      const nextDay = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
      protectedMatches = await findProtectedInvoicesForBindingPeriod(trx, tenant, {
        clientId: clientContractRow.client_id,
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        serviceId: input.serviceId,
        configId: core.configId,
        periodStartDate: core.resolvedEffectiveDate,
        periodEndDate: nextDay,
      });
    }

    if (protectedMatches.length > 0) {
      const hasProtectedReviewIssue = blockingDrafts.some(
        (d) => d.issueCode === 'billed_period_protected'
      );
      const protectedSummaryRefs = protectedMatches.map((m) => ({
        invoice: m.invoice,
        originalCharges: m.originalCharges,
        settledAdjustmentIds: m.settledAdjustmentIds,
      }));
      if (hasProtectedReviewIssue) {
        for (let i = 0; i < blockingDrafts.length; i += 1) {
          if (blockingDrafts[i].issueCode === 'billed_period_protected') {
            blockingDrafts[i] = {
              ...blockingDrafts[i],
              details: {
                ...blockingDrafts[i].details,
                protectedInvoices: protectedSummaryRefs,
              },
            };
          }
        }
      } else {
        const primary = protectedMatches[0];
        blockingDrafts.unshift(
          buildReviewIssueDraft(enrichedContext, {
            issueCode: 'billed_period_protected',
            summary: `Effective date ${core.resolvedEffectiveDate} is covered by protected ${primary.invoice.protectionReason} invoice ${primary.invoice.invoiceNumber ?? primary.invoice.invoiceId}.`,
            remediationGuidance:
              'Protected invoice history cannot be mutated. Advance the repricing boundary or issue an authorized credit note / separate adjustment referencing the original invoice charges.',
            conflictingEntityType: 'service_period',
            conflictingEntityId: primary.invoice.invoiceId,
            details: {
              resolvedEffectiveDate: core.resolvedEffectiveDate,
              contractLineId: input.contractLineId,
              sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
              protectedInvoices: protectedSummaryRefs,
            },
          })
        );
      }
    }

    if (blockingDrafts.length > 0) {
      const persistedIssues = await persistIssueDrafts(trx, tenant, blockingDrafts);
      let correctionIssue: MarketplaceReconciliationIssueRow | null = null;
      const correctionIssueTransitions: MarketplaceIssueOpenedTransition[] = [];

      // When S8/S9 marketplace tables exist and an active binding covers this
      // item, also record the explicit durable correction issue with original-
      // charge references in `marketplace_reconciliation_issues`.
      if (
        protectedMatches.length > 0 &&
        clientContractRow &&
        core.resolvedEffectiveDate &&
        (await trx.schema.hasTable('marketplace_contract_item_bindings')) &&
        (await trx.schema.hasTable('marketplace_reconciliation_issues'))
      ) {
        const binding = await findActiveBindingForContractItemScope(trx, tenant, {
          clientContractId: input.clientContractId,
          contractLineId: input.contractLineId,
          serviceId: input.serviceId,
          configId: core.configId,
          asOfDate: core.resolvedEffectiveDate,
        });
        if (binding) {
          for (const match of protectedMatches) {
            const pStart =
              match.invoice.billingPeriodStart ??
              match.originalCharges[0]?.servicePeriodStart ??
              core.resolvedEffectiveDate;
            const rawEnd =
              match.invoice.billingPeriodEnd ??
              match.originalCharges[0]?.servicePeriodEnd ??
              null;
            let pEnd: string;
            if (rawEnd && rawEnd > pStart) {
              pEnd = rawEnd;
            } else {
              const [y, m, d] = pStart.split('-').map(Number);
              pEnd = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
            }
            const originalRate = match.effectiveBilledUnitRateMinorUnits;
            const proposedRate = core.sellUnitRateMinorUnits;
            const rateDelta =
              originalRate != null && proposedRate != null
                ? proposedRate - originalRate
                : null;
            const billedQty = match.totalBilledQuantity ?? core.standingQuantity;
            const estimatedAmountDelta =
              rateDelta != null && billedQty != null ? rateDelta * billedQty : null;

            const recorded = await recordProtectedPeriodCorrectionIssue(trx, tenant, {
              binding,
              clientId: clientContractRow.client_id,
              configId: core.configId,
              periodStart: `${pStart}T00:00:00.000Z`,
              periodEnd: `${pEnd}T00:00:00.000Z`,
              correctionKind: 'late_pricing_change',
              protectedMatch: match,
              delta: {
                originalBilledQuantity: billedQty,
                proposedQuantity: billedQty,
                quantityDelta: 0,
                originalUnitRateMinorUnits: originalRate,
                proposedUnitRateMinorUnits: proposedRate,
                unitRateDeltaMinorUnits: rateDelta,
                estimatedAmountDeltaMinorUnits: estimatedAmountDelta,
                currencyCode: core.currencyCode ?? match.invoice.currencyCode,
              },
              sourceEvidence: {
                observationIds: core.evaluation.costBasis?.costEntry.observation_id
                  ? [core.evaluation.costBasis.costEntry.observation_id]
                  : [],
                shareIds: [],
                costEntryId: core.evaluation.costBasis?.costEntry.cost_entry_id ?? null,
                supplierOfferId: core.evaluation.costBasis?.offer.supplier_offer_id ?? null,
                policyId: core.evaluation.policy?.policy_id ?? null,
                policyVersionId: core.evaluation.policyVersion?.policy_version_id ?? null,
                decisionId: decision.decision_id,
                evidenceRefs: core.evaluation.costBasis?.costEntry.source_evidence_ref
                  ? [core.evaluation.costBasis.costEntry.source_evidence_ref]
                  : [],
              },
              occurredAt: input.occurredAt,
              actor: input.authorization.actorUserId ?? 'marketplace-pricing-publication',
              onIssueOpenedTransition: input.onIssueOpenedTransition,
            });
            if (!correctionIssue) correctionIssue = recorded.issue;
            if (recorded.openedTransition) {
              correctionIssueTransitions.push(recorded.openedTransition);
            }
          }
        }
      }

      return {
        status: 'blocked',
        alreadyApplied: false,
        reusedExisting: false,
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        serviceId: input.serviceId,
        configId: core.configId,
        resolvedEffectiveDate: core.resolvedEffectiveDate,
        currencyCode: core.currencyCode,
        sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
        preservedQuantity: core.standingQuantity,
        previewToken: core.previewToken,
        decision,
        publication: null,
        revision: null,
        issues: persistedIssues,
        correctionIssue,
        correctionIssueTransitions,
      };
    }

    // 5. Write dated item pricing revision via the single shared billing writer.
    //    Preserves standing quantity, forbids mid-period price writes, and enforces
    //    CAS (`expectedVersion: null`) so manual edits are never silently overwritten.
    const scheduleResult = await scheduleRecurringUnitRevisionInTransaction({
      trx,
      tenant,
      userId: input.authorization.actorUserId?.trim() || null,
      contractLineId: input.contractLineId,
      serviceId: input.serviceId,
      configId: core.configId,
      kind: core.recurringUnitKind,
      quantity: core.standingQuantity!,
      pricePolicy: core.targetPricePolicy!,
      unitRateCents:
        core.targetPricePolicy === 'override' ? core.sellUnitRateMinorUnits! : null,
      effectivePeriodStart: core.resolvedEffectiveDate!,
      allowMidPeriod: false,
      expectedVersion: null,
    });

    if ('error' in scheduleResult) {
      const writerError = scheduleResult.error;
      const lowerErr = writerError.toLowerCase();
      const issueCode: MarketplacePricingReviewIssueCode = lowerErr.includes('already-billed')
        ? 'billed_period_protected'
        : lowerErr.includes('someone else') || lowerErr.includes('another change')
          ? 'pending_manual_revision'
          : lowerErr.includes('catalog price')
            ? 'missing_cost'
            : lowerErr.includes('boundary')
              ? 'billed_period_protected'
              : 'ineligible_target';
      const fallbackIssue = buildReviewIssueDraft(enrichedContext, {
        issueCode,
        summary: writerError,
        remediationGuidance:
          issueCode === 'pending_manual_revision'
            ? 'Review the conflicting manual revision at this boundary before retrying publication.'
            : issueCode === 'missing_cost'
              ? 'Publish a catalog price in the contract currency covering this boundary or choose an explicit unit price override.'
              : 'Verify the contract boundary and billing configuration before retrying publication.',
        conflictingEntityType:
          issueCode === 'pending_manual_revision'
            ? 'contract_line_unit_pricing_revision'
            : issueCode === 'missing_cost'
              ? null
              : 'service_period',
        conflictingEntityId: issueCode === 'missing_cost' ? null : core.resolvedEffectiveDate,
        details: { writerError },
      });
      const persistedIssues = await persistIssueDrafts(trx, tenant, [fallbackIssue]);
      return {
        status: 'blocked',
        alreadyApplied: false,
        reusedExisting: false,
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        serviceId: input.serviceId,
        configId: core.configId,
        resolvedEffectiveDate: core.resolvedEffectiveDate,
        currencyCode: core.currencyCode,
        sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
        preservedQuantity: core.standingQuantity,
        previewToken: core.previewToken,
        decision,
        publication: null,
        revision: null,
        issues: persistedIssues,
      };
    }

    // Repricing a period also reprices the mid-period true-ups inside it; the
    // editable drafts carrying those have to follow.
    // Loaded on demand: a static import drags the whole billing engine into
    // the marketplace barrel, which the conformance runner cannot resolve.
    for (const invoiceId of scheduleResult.settledInvoiceIds ?? []) {
      const { BillingEngine } = await import('@alga-psa/billing/services');
      await BillingEngine.forTransaction(trx, tenant).recalculateInvoice(invoiceId, trx, tenant);
    }

    const revision = scheduleResult.revision;
    const nowIso = new Date().toISOString();
    const contractPubFields = {
      decision_id: decision.decision_id,
      decision_fingerprint: decision.decision_fingerprint,
      assignment_id: core.evaluation.assignment?.assignment_id ?? null,
      policy_id: core.evaluation.policy?.policy_id ?? null,
      policy_version_id: core.evaluation.policyVersion?.policy_version_id ?? null,
      policy_version_number: core.evaluation.policyVersion?.version_number ?? null,
      authorization_mode: assertPublicationAuthMode(input.authorization.mode),
      authorized_by: input.authorization.actorUserId?.trim() || null,
      preview_token: input.expectedPreviewToken ?? core.previewToken,
      preserved_quantity: Number(revision.quantity),
      price_policy: core.targetPricePolicy,
      revision_id: String(revision.revision_id),
      revision_version: Number(revision.version ?? 1),
      status: 'applied' as const,
      impact_summary: JSON.stringify({
        standingQuantity: core.standingQuantity,
        previousUnitRateMinorUnits: core.currentUnitRateMinorUnits,
        previousPricePolicy: core.currentPricePolicy,
        newUnitRateMinorUnits:
          core.targetPricePolicy === 'override' ? core.sellUnitRateMinorUnits : null,
        newPricePolicy: core.targetPricePolicy,
      }) as unknown as Record<string, unknown>,
      metadata: JSON.stringify({
        authorizationReason: input.authorization.authorizationReason ?? null,
        ...(input.metadata ?? {}),
      }) as unknown as Record<string, unknown>,
      published_at: nowIso,
      updated_at: nowIso,
    };
    const contractPubTables = marketplacePricingPublicationTables(trx, tenant);
    const [publication] = core.existingPublication
      ? await contractPubTables
          .publications()
          .where({ publication_id: core.existingPublication.publication_id })
          .update(contractPubFields)
          .returning('*')
      : await contractPubTables
          .publications()
          .insert({
            tenant,
            publication_fingerprint: core.publicationFingerprint!,
            scope_kind: 'contract_item',
            target_kind: 'contract_item_revision',
            service_id: input.serviceId,
            client_contract_id: input.clientContractId,
            contract_line_id: input.contractLineId,
            config_id: core.configId,
            resolved_effective_date: core.resolvedEffectiveDate!,
            currency_code: core.currencyCode!,
            sell_unit_rate_minor_units: core.sellUnitRateMinorUnits!,
            service_price_id: null,
            default_rate_updated: false,
            created_at: nowIso,
            ...contractPubFields,
          })
          .returning('*');

    // The boundary is open for this item now, so an earlier "billed period"
    // issue for the same item and date no longer describes anything.
    await contractPubTables
      .reviewIssues()
      .where({
        issue_code: 'billed_period_protected',
        status: 'open',
        scope_kind: 'contract_item',
        client_contract_id: input.clientContractId,
        contract_line_id: input.contractLineId,
        service_id: input.serviceId,
        effective_date: core.resolvedEffectiveDate!,
      })
      .update({
        status: 'resolved',
        resolved_at: nowIso,
        resolution_note: 'Price published for this item and effective date.',
        updated_at: nowIso,
      });

    return {
      status: 'applied',
      alreadyApplied: false,
      reusedExisting: false,
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      serviceId: input.serviceId,
      configId: core.configId,
      resolvedEffectiveDate: core.resolvedEffectiveDate,
      currencyCode: core.currencyCode,
      sellUnitRateMinorUnits: core.sellUnitRateMinorUnits,
      preservedQuantity: Number(revision.quantity),
      previewToken: core.previewToken,
      decision,
      publication,
      revision,
      issues: [],
    };
  });
}
