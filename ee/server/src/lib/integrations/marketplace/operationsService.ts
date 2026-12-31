/**
 * Enterprise marketplace operations, sync-health inspection, connection setup,
 * and billing issue-queue orchestration (plan pl-1c2265e9, slice S16, F032 & F035).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 * All DB access flows strictly through `tenantDb(conn, tenant)` and existing
 * S1–S9 marketplace services. Never persists or returns raw credentials.
 */
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type {
  MarketplaceCompleteness,
  MarketplaceConnectionStatus,
  MarketplaceEntityFamily,
  MarketplaceFeedMode,
  MarketplaceProviderCapabilities,
  MarketplaceProviderRegistry,
  MarketplaceReaderKind,
  MarketplaceRemovalSemantics,
  MarketplaceSourceStatus,
  MarketplaceValueStatus,
} from './contracts';
import { defaultMarketplaceProviderRegistry } from './registry';
import {
  getMarketplaceConnection,
  getMarketplaceSource,
  insertMarketplaceConnection,
  insertMarketplaceSource,
  listMarketplaceIngestionRuns,
  listMarketplaceRowRejections,
  listMarketplaceStagedPages,
  marketplaceTables,
  type MarketplaceConnectionRow,
  type MarketplaceIngestionRunRow,
  type MarketplaceIngestionRunStatus,
  type MarketplaceRowRejectionRow,
  type MarketplaceSourceRow,
  type MarketplaceStagedPageRow,
  type MarketplaceStreamCheckpointRow,
} from './evidenceRepository';
import {
  getMarketplaceScopeHealth,
  listMarketplaceScopeHealth,
  type MarketplaceScopeHealth,
} from './coverageTemporal';
import {
  runMarketplaceReader,
  type MarketplaceReaderRunResult,
  type MarketplaceSecretResolver,
} from './runner';
import {
  listMappingReviews,
  mapSupplierOfferToProduct,
  marketplaceCatalogTables,
  replayRetainedObservationsForMappedSubject,
  resolveMappingReview,
  upsertPoolMapping,
  upsertSubscriptionMapping,
  type MarketplaceMappingReviewRow,
  type MarketplaceSubjectMappingRow,
  type MarketplaceSupplierOfferRow,
} from './catalogMappingRepository';
import type {
  MarketplaceResolvedTargetKind,
  MarketplaceReviewStatus,
  MarketplaceReviewSubjectKind,
} from './catalogMappingContracts';
import {
  listContractItemBindings,
  type MarketplaceContractItemBindingWithClientRow,
} from './contractBindingRepository';
import { reconcileContractItemBindingForPeriod } from './reconciliationEngine';
import type {
  MarketplaceLastGoodEvidence,
  MarketplaceQuantityAuthority,
  MarketplaceReconciliationProvenance,
  MarketplaceReconciliationVariance,
} from './contractBindingContracts';
import {
  acknowledgeReconciliationIssue,
  findAffectedBindingsForMappingRepair,
  getReconciliationIssue,
  getReconciliationIssueWithHistory,
  listReconciliationIssues,
  reEvaluateAffectedBindingsAfterMappingRepair,
  resolveReconciliationIssue,
  syncReconciliationIssuesForBinding,
  type MappingRepairReEvaluationResult,
  type MarketplaceReconciliationIssueHistoryRow,
  type MarketplaceReconciliationIssueRow,
  type OperatorIssueTransitionResult,
  type SyncReconciliationIssuesResult,
} from './reconciliationIssueService';
import type {
  MappingRepairTarget,
  MarketplaceReconciliationIssueCode,
  MarketplaceReconciliationIssueScope,
  MarketplaceReconciliationIssueSeverity,
  MarketplaceReconciliationIssueStatus,
} from './reconciliationIssueContracts';

// ── Typed Operations Errors ──────────────────────────────────────────────────

export type MarketplaceOperationsErrorCode =
  | 'edition_unavailable'
  | 'invalid_input'
  | 'provider_not_registered'
  | 'raw_credential_rejected'
  | 'connection_not_found'
  | 'source_not_found'
  | 'staged_page_not_found'
  | 'connection_disabled'
  | 'source_disabled'
  | 'issue_not_found'
  | 'review_not_found'
  | 'duplicate_conflict';

export class MarketplaceOperationsError extends Error {
  public readonly code: MarketplaceOperationsErrorCode;
  public readonly statusCode: number;

  constructor(
    code: MarketplaceOperationsErrorCode,
    message: string,
    statusCode = 400
  ) {
    super(message);
    this.name = 'MarketplaceOperationsError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const FORBIDDEN_RAW_SECRET_KEYS = new Set([
  'value',
  'secret',
  'secretvalue',
  'secret_value',
  'token',
  'access_token',
  'accesstoken',
  'password',
  'apikey',
  'api_key',
  'clientsecret',
  'client_secret_value',
  'raw',
  'rawsecret',
]);

const SECRET_REF_VALUE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

function toIsoStringOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function humanizeIdentifier(value: string): string {
  return value
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readStringField(record: Record<string, unknown>, key: string): string | null {
  const val = record[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

/**
 * Validates that `credentialSecretRefs` contains only tenant-scoped secret
 * reference names (never raw credential payloads or forbidden secret keys).
 */
export function sanitizeCredentialSecretRefsInput(
  raw: unknown,
  allowedKeys?: ReadonlySet<string>
): Record<string, string> {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MarketplaceOperationsError(
      'invalid_input',
      'credentialSecretRefs must be an object mapping credential slot keys to tenant secret reference names.'
    );
  }

  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      throw new MarketplaceOperationsError(
        'invalid_input',
        'Credential slot keys must be non-empty strings.'
      );
    }
    if (FORBIDDEN_RAW_SECRET_KEYS.has(normalizedKey.toLowerCase())) {
      throw new MarketplaceOperationsError(
        'raw_credential_rejected',
        `Credential field "${normalizedKey}" appears to carry a raw secret value; supply a tenant-scoped secret reference key instead.`
      );
    }
    if (allowedKeys && allowedKeys.size > 0 && !allowedKeys.has(normalizedKey)) {
      throw new MarketplaceOperationsError(
        'invalid_input',
        `Unknown credential slot "${normalizedKey}" for this provider.`
      );
    }
    if (typeof value !== 'string') {
      throw new MarketplaceOperationsError(
        'raw_credential_rejected',
        `Credential reference for "${normalizedKey}" must be a tenant secret reference string, never an embedded object or raw credential payload.`
      );
    }
    const trimmedValue = value.trim();
    if (!trimmedValue) {
      continue;
    }
    if (!SECRET_REF_VALUE_PATTERN.test(trimmedValue)) {
      throw new MarketplaceOperationsError(
        'raw_credential_rejected',
        `Credential reference for "${normalizedKey}" must be a valid tenant secret reference identifier (no spaces or raw secret material).`
      );
    }
    sanitized[normalizedKey] = trimmedValue;
  }
  return sanitized;
}

function sanitizeConfigObject(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MarketplaceOperationsError('invalid_input', 'config must be a JSON object.');
  }
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (FORBIDDEN_RAW_SECRET_KEYS.has(key.toLowerCase())) {
      throw new MarketplaceOperationsError(
        'raw_credential_rejected',
        `Connection config must not contain raw secret field "${key}". Use credentialSecretRefs with tenant-scoped secret references.`
      );
    }
  }
  return raw as Record<string, unknown>;
}

export function buildMarketplaceSourceEvidenceHref(params: {
  connectionId?: string | null;
  sourceId?: string | null;
  runId?: string | null;
}): string | null {
  if (!params.connectionId) return null;
  const search = new URLSearchParams();
  search.set('category', 'marketplace');
  search.set('connectionId', params.connectionId);
  if (params.sourceId) search.set('sourceId', params.sourceId);
  if (params.runId) search.set('runId', params.runId);
  return `/msp/settings/integrations?${search.toString()}`;
}

export function buildClientContractHref(
  clientContractId: string,
  contractLineId?: string | null
): string {
  const search = new URLSearchParams();
  search.set('tab', 'client-contracts');
  search.set('clientContractId', clientContractId);
  if (contractLineId) {
    search.set('contractView', 'lines');
    search.set('contractLineId', contractLineId);
  }
  return `/msp/billing?${search.toString()}`;
}

export function buildDraftInvoiceHref(invoiceId: string): string {
  return `/msp/billing?tab=invoicing&subtab=drafts&invoiceId=${encodeURIComponent(invoiceId)}`;
}

// ── F032: Sync Health & Connection Management Types ──────────────────────────

export interface MarketplaceSourceHealthView {
  readonly sourceId: string;
  readonly connectionId: string;
  readonly accountScope: string;
  readonly providerNamespace: string;
  readonly readerKind: MarketplaceReaderKind;
  readonly streamKey: string;
  readonly streamDisplayName: string;
  readonly feedMode: MarketplaceFeedMode;
  readonly removalSemantics: MarketplaceRemovalSemantics;
  readonly status: MarketplaceSourceStatus;
  readonly lastSuccessfulSyncAt: string | null;
  readonly latestCommittedAt: string | null;
  readonly coverageStatus: MarketplaceCompleteness | 'none';
  readonly periodCoveredStart: string | null;
  readonly periodCoveredEnd: string | null;
  readonly lastCompleteWindowStart: string | null;
  readonly lastCompleteWindowEnd: string | null;
  readonly isStale: boolean;
  readonly stalenessReasons: readonly string[];
  readonly ageSinceLastCompleteMs: number | null;
  readonly latestRun: {
    readonly runId: string;
    readonly status: MarketplaceIngestionRunStatus;
    readonly startedAt: string;
    readonly completedAt: string | null;
    readonly pagesProcessed: number;
    readonly recordsAccepted: number;
    readonly recordsDeduplicated: number;
    readonly recordsRejected: number;
    readonly failureCode: string | null;
    readonly failureMessage: string | null;
  } | null;
  readonly failedPageCount: number;
  readonly rowRejectionCount: number;
  readonly affectedBindingsCount: number;
  readonly openIssueCount: number;
  readonly checkpoint: {
    readonly cursor: string | null;
    readonly version: string;
    readonly hasActiveLease: boolean;
  } | null;
  readonly health: MarketplaceScopeHealth;
  readonly inspectHref: string;
}

export interface MarketplaceConnectionHealthView {
  readonly connectionId: string;
  readonly providerKey: string;
  readonly providerDisplayName: string;
  readonly providerRegistered: boolean;
  readonly contractVersion: string;
  readonly displayName: string;
  readonly status: MarketplaceConnectionStatus;
  readonly credentialSecretRefSlots: readonly {
    readonly key: string;
    readonly refName: string;
  }[];
  readonly disabledAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastSuccessfulSyncAt: string | null;
  readonly affectedBindingsCount: number;
  readonly openIssueCount: number;
  readonly openReviewCount: number;
  readonly staleSourceCount: number;
  readonly failingSourceCount: number;
  readonly sources: readonly MarketplaceSourceHealthView[];
}

export interface MarketplaceSyncHealthOverview {
  readonly providers: readonly MarketplaceProviderCapabilities[];
  readonly connections: readonly MarketplaceConnectionHealthView[];
  readonly summary: {
    readonly registeredProviders: number;
    readonly totalConnections: number;
    readonly activeConnections: number;
    readonly totalSources: number;
    readonly staleSources: number;
    readonly failingSources: number;
    readonly totalAffectedBindings: number;
    readonly openIssues: number;
    readonly openReviews: number;
  };
}

export interface MarketplaceStagedPageView {
  readonly stagedPageId: string;
  readonly runId: string;
  readonly pageSequence: number;
  readonly status: 'staged' | 'committed' | 'aborted';
  readonly feedMode: MarketplaceFeedMode;
  readonly completeness: MarketplaceCompleteness;
  readonly requestedCheckpoint: string | null;
  readonly nextCheckpoint: string | null;
  readonly recordCount: number;
  readonly acceptedCount: number;
  readonly deduplicatedCount: number;
  readonly rejectedCount: number;
  readonly abortReason: string | null;
  readonly windowStart: string | null;
  readonly windowEnd: string | null;
  readonly stagedAt: string;
  readonly committedAt: string | null;
  readonly abortedAt: string | null;
}

export interface MarketplaceRowRejectionView {
  readonly rejectionId: string;
  readonly runId: string;
  readonly stagedPageId: string | null;
  readonly sourceEvidenceRef: string;
  readonly externalId: string | null;
  readonly entityFamily: MarketplaceEntityFamily | null;
  readonly reason: string;
  readonly field: string | null;
  readonly createdAt: string;
}

export interface MarketplaceObservationInspectionView {
  readonly observationId: string;
  readonly subjectDisplayName: string;
  readonly entityFamily: MarketplaceEntityFamily;
  readonly measure: string;
  readonly unit: string;
  readonly quantityValue: string | null;
  readonly unitAmount: string | null;
  readonly totalAmount: string | null;
  readonly currencyCode: string | null;
  readonly valueStatus: MarketplaceValueStatus;
  readonly completeness: MarketplaceCompleteness;
  readonly effectiveAt: string | null;
  readonly effectiveStart: string | null;
  readonly effectiveEnd: string | null;
  readonly effectiveDateBasis: string;
  readonly observedAt: string;
  readonly sourceEvidenceRef: string;
}

export interface MarketplaceAffectedBindingView {
  readonly bindingId: string;
  readonly clientName: string;
  readonly contractName: string;
  readonly serviceName: string;
  readonly quantityAuthority: MarketplaceQuantityAuthority;
  readonly measure: string;
  readonly unitOfMeasure: string;
  readonly contractHref: string;
}

export interface MarketplaceSourceInspectionDetail {
  readonly connection: {
    readonly connectionId: string;
    readonly displayName: string;
    readonly providerKey: string;
    readonly providerDisplayName: string;
    readonly providerRegistered: boolean;
    readonly status: MarketplaceConnectionStatus;
  };
  readonly source: {
    readonly sourceId: string;
    readonly accountScope: string;
    readonly providerNamespace: string;
    readonly readerKind: MarketplaceReaderKind;
    readonly streamKey: string;
    readonly streamDisplayName: string;
    readonly feedMode: MarketplaceFeedMode;
    readonly removalSemantics: MarketplaceRemovalSemantics;
    readonly status: MarketplaceSourceStatus;
  };
  readonly health: MarketplaceScopeHealth;
  readonly runs: readonly {
    readonly runId: string;
    readonly status: MarketplaceIngestionRunStatus;
    readonly feedMode: MarketplaceFeedMode;
    readonly startingCheckpoint: string | null;
    readonly committedCheckpoint: string | null;
    readonly pagesProcessed: number;
    readonly recordsAccepted: number;
    readonly recordsDeduplicated: number;
    readonly recordsRejected: number;
    readonly attemptCount: number;
    readonly failureCode: string | null;
    readonly failureMessage: string | null;
    readonly startedAt: string;
    readonly completedAt: string | null;
  }[];
  readonly selectedRunId: string | null;
  readonly stagedPages: readonly MarketplaceStagedPageView[];
  readonly rowRejections: readonly MarketplaceRowRejectionView[];
  readonly recentObservations: readonly MarketplaceObservationInspectionView[];
  readonly affectedBindings: readonly MarketplaceAffectedBindingView[];
}

export interface CreateMarketplaceConnectionInputDto {
  readonly providerKey: string;
  readonly displayName: string;
  readonly credentialSecretRefs?: Record<string, string>;
  readonly config?: Record<string, unknown>;
  readonly status?: MarketplaceConnectionStatus;
  readonly sources?: readonly {
    readonly accountScope: string;
    readonly providerNamespace: string;
    readonly readerKind: MarketplaceReaderKind;
    readonly streamKey: string;
    readonly feedMode: MarketplaceFeedMode;
    readonly removalSemantics?: MarketplaceRemovalSemantics;
  }[];
}

export interface UpdateMarketplaceConnectionInputDto {
  readonly displayName?: string;
  readonly status?: MarketplaceConnectionStatus;
  readonly credentialSecretRefs?: Record<string, string>;
  readonly config?: Record<string, unknown>;
}

export interface CreateMarketplaceSourceInputDto {
  readonly connectionId: string;
  readonly accountScope: string;
  readonly providerNamespace: string;
  readonly readerKind: MarketplaceReaderKind;
  readonly streamKey: string;
  readonly feedMode: MarketplaceFeedMode;
  readonly removalSemantics?: MarketplaceRemovalSemantics;
}

export interface RetryMarketplaceSourceInput {
  readonly connectionId: string;
  readonly sourceId: string;
  readonly stagedPageId?: string | null;
  readonly runId?: string | null;
  readonly actor: string;
  readonly pageSize?: number;
  readonly maxPages?: number;
}

export interface RetryMarketplaceSourceResult {
  readonly runResult: MarketplaceReaderRunResult;
  readonly retriedStagedPageId: string | null;
  readonly health: MarketplaceScopeHealth;
  readonly inspection: MarketplaceSourceInspectionDetail;
}

// ── F035: Billing Issue Queue Types ──────────────────────────────────────────

export interface MarketplaceAffectedDraftInvoiceView {
  readonly invoiceId: string;
  readonly invoiceNumber: string;
  readonly status: string;
  readonly currencyCode: string | null;
  readonly totalAmountMinorUnits: number;
  readonly billingPeriodStart: string | null;
  readonly billingPeriodEnd: string | null;
  readonly href: string;
}

export interface MarketplaceIssueHistoryEntryView {
  readonly historyId: string;
  readonly sequenceNumber: number;
  readonly eventType: 'opened' | 'acknowledged' | 'resolved' | 'reopened';
  readonly fromStatus: MarketplaceReconciliationIssueStatus | null;
  readonly toStatus: MarketplaceReconciliationIssueStatus;
  readonly actor: string | null;
  readonly reason: string;
  readonly resolutionKind: string | null;
  readonly evidenceRefs: readonly string[];
  readonly occurredAt: string;
}

export interface MarketplaceReconciliationIssueView {
  readonly issueId: string;
  readonly bindingId: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly clientContractId: string;
  readonly contractName: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly serviceName: string;
  readonly serviceSku: string | null;
  readonly subjectMappingId: string | null;
  readonly subjectDisplayName: string | null;
  readonly subjectExternalIdentityId: string | null;
  readonly subjectFamily: 'subscription_term' | 'pool' | null;
  readonly subjectConnectionId: string | null;
  readonly supplierOfferId: string | null;
  readonly offerDisplayName: string | null;
  readonly providerKey: string | null;
  readonly providerDisplayName: string | null;
  readonly connectionId: string | null;
  readonly connectionDisplayName: string | null;
  readonly sourceId: string | null;
  readonly sourceLabel: string | null;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly measure: string;
  readonly unitOfMeasure: string;
  readonly quantityAuthority: MarketplaceQuantityAuthority | null;
  readonly issueCode: MarketplaceReconciliationIssueCode;
  readonly severity: MarketplaceReconciliationIssueSeverity;
  readonly scope: MarketplaceReconciliationIssueScope;
  readonly status: MarketplaceReconciliationIssueStatus;
  readonly summary: string;
  readonly blocksBilling: boolean;
  readonly affectsQuantityMutation: boolean;
  readonly affectsDerivedCharge: boolean;
  readonly quantities: {
    readonly procured: string | null;
    readonly assigned: string | null;
    readonly contracted: string | null;
    readonly billed: string | null;
    readonly unitOfMeasure: string;
  };
  readonly pricing: {
    readonly currencyCode: string | null;
    readonly unitCost: string | null;
    readonly sellUnitRateMinorUnits: number | null;
  };
  readonly firstOccurredAt: string;
  readonly openedAt: string;
  readonly lastOccurredAt: string;
  readonly occurrenceCount: number;
  readonly reopenCount: number;
  readonly acknowledgedAt: string | null;
  readonly acknowledgedBy: string | null;
  readonly acknowledgedReason: string | null;
  readonly resolvedAt: string | null;
  readonly resolvedBy: string | null;
  readonly resolutionKind: string | null;
  readonly resolutionReason: string | null;
  readonly evidenceRefs: readonly string[];
  readonly lastGoodEvidence: MarketplaceLastGoodEvidence | Record<string, unknown>;
  readonly links: {
    readonly sourceEvidenceHref: string | null;
    readonly contractHref: string;
    readonly affectedDraftInvoices: readonly MarketplaceAffectedDraftInvoiceView[];
  };
  readonly historyCount: number;
}

export interface MarketplaceMappingReviewView {
  readonly reviewId: string;
  readonly subjectKind: MarketplaceReviewSubjectKind;
  readonly reviewStatus: MarketplaceReviewStatus;
  readonly connectionId: string | null;
  readonly connectionDisplayName: string | null;
  readonly providerDisplayName: string | null;
  readonly externalIdentityId: string | null;
  readonly supplierOfferId: string | null;
  readonly subjectMappingId: string | null;
  readonly accountScope: string | null;
  readonly subjectDisplayName: string;
  readonly externalSku: string | null;
  readonly reasonCode: string;
  readonly reasonDetail: string;
  readonly candidates: readonly {
    readonly targetId: string;
    readonly displayName: string;
    readonly matchBasis: string;
  }[];
  readonly occurrenceCount: number;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
  readonly resolvedTargetKind: MarketplaceResolvedTargetKind | null;
  readonly resolvedTargetDisplayName: string | null;
  readonly resolvedBy: string | null;
  readonly resolvedAt: string | null;
  readonly resolutionNote: string | null;
  readonly retainedEvidenceRefs: readonly string[];
  readonly affectedContracts: readonly {
    readonly clientContractId: string;
    readonly clientName: string;
    readonly contractName: string;
    readonly contractHref: string;
  }[];
  readonly affectedDraftInvoices: readonly MarketplaceAffectedDraftInvoiceView[];
  readonly sourceEvidenceHref: string | null;
}

export interface MarketplaceExpectedVarianceView {
  readonly bindingId: string;
  readonly clientName: string;
  readonly contractName: string;
  readonly serviceName: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly code: string;
  readonly category: string;
  readonly message: string;
  readonly procuredQuantity: string | null;
  readonly assignedQuantity: string | null;
  readonly poolResidualQuantity: string | null;
  readonly contractedQuantity: string | null;
  readonly billedQuantity: string | null;
  readonly unitOfMeasure: string;
  readonly contractHref: string;
}

export interface MarketplaceMappingLookupOptions {
  readonly products: readonly {
    readonly serviceId: string;
    readonly name: string;
    readonly sku: string | null;
    readonly unitOfMeasure: string | null;
  }[];
  readonly supplierOffers: readonly {
    readonly supplierOfferId: string;
    readonly name: string;
    readonly vendorSku: string | null;
    readonly billingTerm: string | null;
  }[];
  readonly clients: readonly {
    readonly clientId: string;
    readonly name: string;
  }[];
}

export interface MarketplaceBillingIssueQueueView {
  readonly issues: readonly MarketplaceReconciliationIssueView[];
  readonly mappingReviews: readonly MarketplaceMappingReviewView[];
  readonly expectedVariances: readonly MarketplaceExpectedVarianceView[];
  readonly lookupOptions: MarketplaceMappingLookupOptions;
  readonly summary: {
    readonly openIssuesCount: number;
    readonly acknowledgedIssuesCount: number;
    readonly resolvedIssuesCount: number;
    readonly blockingHoldsCount: number;
    readonly openMappingReviewsCount: number;
    readonly expectedVariancesCount: number;
  };
}

export interface MarketplaceBillingIssueDetailView {
  readonly issue: MarketplaceReconciliationIssueView;
  readonly history: readonly MarketplaceIssueHistoryEntryView[];
  readonly expectedVariances: readonly MarketplaceExpectedVarianceView[];
}

export interface MapAndReEvaluateInput {
  readonly actor: string;
  readonly mode: 'mapping_review' | 'subject_mapping' | 'supplier_offer';
  readonly reviewId?: string;
  readonly targetKind?: MarketplaceResolvedTargetKind;
  readonly targetId?: string | null;
  readonly connectionId?: string;
  readonly externalIdentityId?: string;
  readonly subjectKind?: 'subscription_term' | 'pool';
  readonly supplierOfferId?: string;
  readonly serviceId?: string;
  readonly vendorId?: string | null;
  readonly unitOfMeasure?: string | null;
  readonly billingTerm?: string | null;
  readonly commitmentTerm?: string | null;
  readonly resolutionNote?: string | null;
  readonly periodStart?: string;
  readonly periodEnd?: string;
  readonly replayObservations?: boolean;
}

export interface MapAndReEvaluateResult {
  readonly mode: MapAndReEvaluateInput['mode'];
  readonly resolvedReview?: MarketplaceMappingReviewRow;
  readonly updatedOffer?: MarketplaceSupplierOfferRow;
  readonly updatedSubjectMapping?: MarketplaceSubjectMappingRow;
  readonly replayedObservationsCount: number;
  readonly reEvaluation: MappingRepairReEvaluationResult | null;
}

// ── Shared Display-Name & Draft-Invoice Lookups ──────────────────────────────

interface TenantDisplayMaps {
  readonly clientNames: Map<string, string>;
  readonly contractInfo: Map<string, { contractName: string; currencyCode: string | null; clientId: string }>;
  readonly serviceInfo: Map<string, { serviceName: string; sku: string | null; unitOfMeasure: string | null }>;
  readonly connectionInfo: Map<string, MarketplaceConnectionRow>;
  readonly sourceInfo: Map<string, MarketplaceSourceRow>;
  readonly providerDisplayNames: Map<string, string>;
  readonly offerInfo: Map<string, MarketplaceSupplierOfferRow>;
  readonly subjectInfo: Map<string, MarketplaceSubjectMappingRow & { externalDisplayName: string | null; externalId: string | null }>;
}

async function loadTenantDisplayMaps(
  conn: Knex | Knex.Transaction,
  tenant: string,
  registry: MarketplaceProviderRegistry
): Promise<TenantDisplayMaps> {
  const db = tenantDb(conn, tenant);
  const mpTables = marketplaceTables(conn, tenant);
  const catTables = marketplaceCatalogTables(conn, tenant);

  const [
    clients,
    clientContracts,
    services,
    connections,
    sources,
    offers,
    subjectMappings,
    identities,
  ] = await Promise.all([
    db.table('clients').select('client_id', 'client_name') as Promise<
      Array<{ client_id: string; client_name: string }>
    >,
    (() => {
      const q = db.table('client_contracts as cc');
      db.tenantJoin(q, 'contracts as c', 'c.contract_id', 'cc.contract_id');
      return q.select(
        'cc.client_contract_id',
        'cc.client_id',
        'c.contract_name',
        'c.currency_code'
      ) as Promise<
        Array<{
          client_contract_id: string;
          client_id: string;
          contract_name: string | null;
          currency_code: string | null;
        }>
      >;
    })(),
    db
      .table('service_catalog')
      .select('service_id', 'service_name', 'sku', 'unit_of_measure') as Promise<
      Array<{
        service_id: string;
        service_name: string;
        sku: string | null;
        unit_of_measure: string | null;
      }>
    >,
    mpTables.connections().select('*'),
    mpTables.sources().select('*'),
    catTables.supplierOffers().select('*'),
    catTables.subjectMappings().select('*'),
    mpTables
      .externalIdentities()
      .select('identity_id', 'display_name', 'external_id') as Promise<
      Array<{ identity_id: string; display_name: string | null; external_id: string }>
    >,
  ]);

  const clientNames = new Map<string, string>();
  for (const c of clients) {
    clientNames.set(c.client_id, c.client_name || 'Unnamed Client');
  }

  const contractInfo = new Map<
    string,
    { contractName: string; currencyCode: string | null; clientId: string }
  >();
  for (const cc of clientContracts) {
    contractInfo.set(cc.client_contract_id, {
      contractName: cc.contract_name || 'Client Contract',
      currencyCode: cc.currency_code ?? null,
      clientId: cc.client_id,
    });
  }

  const serviceInfo = new Map<
    string,
    { serviceName: string; sku: string | null; unitOfMeasure: string | null }
  >();
  for (const s of services) {
    serviceInfo.set(s.service_id, {
      serviceName: s.service_name || 'Unnamed Product',
      sku: s.sku ?? null,
      unitOfMeasure: s.unit_of_measure ?? null,
    });
  }

  const connectionInfo = new Map<string, MarketplaceConnectionRow>();
  for (const c of connections) {
    connectionInfo.set(c.connection_id, c);
  }

  const sourceInfo = new Map<string, MarketplaceSourceRow>();
  for (const s of sources) {
    sourceInfo.set(s.source_id, s);
  }

  const providerDisplayNames = new Map<string, string>();
  for (const cap of registry.discoverCapabilities()) {
    providerDisplayNames.set(cap.providerKey, cap.displayName);
  }

  const offerInfo = new Map<string, MarketplaceSupplierOfferRow>();
  for (const o of offers) {
    offerInfo.set(o.supplier_offer_id, o);
  }

  const identityById = new Map<string, { display_name: string | null; external_id: string }>();
  for (const idRow of identities) {
    identityById.set(idRow.identity_id, idRow);
  }

  const subjectInfo = new Map<
    string,
    MarketplaceSubjectMappingRow & { externalDisplayName: string | null; externalId: string | null }
  >();
  for (const sm of subjectMappings) {
    const ext = identityById.get(sm.external_identity_id);
    subjectInfo.set(sm.subject_mapping_id, {
      ...sm,
      externalDisplayName: ext?.display_name ?? null,
      externalId: ext?.external_id ?? null,
    });
  }

  return {
    clientNames,
    contractInfo,
    serviceInfo,
    connectionInfo,
    sourceInfo,
    providerDisplayNames,
    offerInfo,
    subjectInfo,
  };
}

export interface DraftInvoiceCandidateRow {
  invoice_id: string;
  invoice_number: string;
  status: string;
  client_id: string;
  client_contract_id: string | null;
  currency_code: string | null;
  total_amount: string | number;
  billing_period_start: Date | string | null;
  billing_period_end: Date | string | null;
  matched_contract_ids: Set<string>;
  matched_service_ids: Set<string>;
}

async function loadTenantDraftInvoices(
  conn: Knex | Knex.Transaction,
  tenant: string
): Promise<DraftInvoiceCandidateRow[]> {
  const db = tenantDb(conn, tenant);
  const drafts = (await db
    .table('invoices')
    .where({ status: 'draft' })
    .select(
      'invoice_id',
      'invoice_number',
      'status',
      'client_id',
      'client_contract_id',
      'currency_code',
      'total_amount',
      'billing_period_start',
      'billing_period_end'
    )
    .orderBy('created_at', 'desc')) as Array<{
    invoice_id: string;
    invoice_number: string;
    status: string;
    client_id: string;
    client_contract_id: string | null;
    currency_code: string | null;
    total_amount: string | number;
    billing_period_start: Date | string | null;
    billing_period_end: Date | string | null;
  }>;

  if (drafts.length === 0) return [];

  const draftIds = drafts.map((d) => d.invoice_id);
  const [charges, items] = await Promise.all([
    db
      .table('invoice_charges')
      .whereIn('invoice_id', draftIds)
      .select('invoice_id', 'client_contract_id', 'service_id') as Promise<
      Array<{ invoice_id: string; client_contract_id: string | null; service_id: string | null }>
    >,
    db
      .table('invoice_items')
      .whereIn('invoice_id', draftIds)
      .select('invoice_id', 'client_contract_id', 'service_id') as Promise<
      Array<{ invoice_id: string; client_contract_id: string | null; service_id: string | null }>
    >,
  ]);

  const byInvoice = new Map<string, DraftInvoiceCandidateRow>();
  for (const d of drafts) {
    const matchedContractIds = new Set<string>();
    if (d.client_contract_id) matchedContractIds.add(d.client_contract_id);
    byInvoice.set(d.invoice_id, {
      ...d,
      matched_contract_ids: matchedContractIds,
      matched_service_ids: new Set<string>(),
    });
  }

  for (const row of [...charges, ...items]) {
    const entry = byInvoice.get(row.invoice_id);
    if (!entry) continue;
    if (row.client_contract_id) entry.matched_contract_ids.add(row.client_contract_id);
    if (row.service_id) entry.matched_service_ids.add(row.service_id);
  }

  return Array.from(byInvoice.values());
}

export function findMatchingDraftInvoices(
  drafts: readonly DraftInvoiceCandidateRow[],
  filter: {
    clientId: string;
    clientContractId?: string | null;
    serviceId?: string | null;
  }
): MarketplaceAffectedDraftInvoiceView[] {
  return drafts
    .filter((d) => {
      if (d.client_id !== filter.clientId) return false;
      if (filter.clientContractId && d.matched_contract_ids.size > 0) {
        return d.matched_contract_ids.has(filter.clientContractId);
      }
      if (filter.serviceId) {
        return d.matched_service_ids.has(filter.serviceId);
      }
      return false;
    })
    .map((d) => ({
      invoiceId: d.invoice_id,
      invoiceNumber: d.invoice_number,
      status: d.status,
      currencyCode: d.currency_code ?? null,
      totalAmountMinorUnits: Number(d.total_amount ?? 0),
      billingPeriodStart: toIsoStringOrNull(d.billing_period_start),
      billingPeriodEnd: toIsoStringOrNull(d.billing_period_end),
      href: buildDraftInvoiceHref(d.invoice_id),
    }));
}

// ── F032: Sync Health & Connection Management Services ───────────────────────

function isFailingRunStatus(status: MarketplaceIngestionRunStatus | null): boolean {
  return (
    status === 'failed_retryable' ||
    status === 'failed_auth' ||
    status === 'failed_validation' ||
    status === 'failed_conflict' ||
    status === 'interrupted'
  );
}

export async function listMarketplaceSyncHealthOverview(
  conn: Knex | Knex.Transaction,
  tenant: string,
  options: {
    registry?: MarketplaceProviderRegistry;
    asOfNow?: Date | string;
    staleAfterMs?: number;
  } = {}
): Promise<MarketplaceSyncHealthOverview> {
  const registry = options.registry ?? defaultMarketplaceProviderRegistry;
  const providers = registry.discoverCapabilities();
  const providerByKey = new Map<string, MarketplaceProviderCapabilities>();
  for (const p of providers) {
    providerByKey.set(p.providerKey, p);
  }

  const mpTables = marketplaceTables(conn, tenant);
  const catTables = marketplaceCatalogTables(conn, tenant);

  const [
    connections,
    sources,
    checkpoints,
    healthRows,
    runs,
    abortedPages,
    rowRejections,
    bindings,
    subjectMappings,
    offers,
    openIssues,
    openReviews,
  ] = await Promise.all([
    mpTables.connections().select('*').orderBy('created_at', 'desc'),
    mpTables.sources().select('*').orderBy('created_at', 'asc'),
    mpTables.streamCheckpoints().select('*'),
    listMarketplaceScopeHealth(conn, tenant, {
      asOfNow: options.asOfNow,
      staleAfterMs: options.staleAfterMs,
    }),
    mpTables.ingestionRuns().select('*').orderBy('started_at', 'desc'),
    mpTables
      .stagedPages()
      .whereIn('status', ['aborted', 'staged'])
      .select('connection_id', 'source_id', 'staged_page_id', 'status'),
    mpTables.rowRejections().select('connection_id', 'source_id', 'rejection_id'),
    listContractItemBindings(conn, tenant, { status: 'active' }),
    catTables.subjectMappings().select('subject_mapping_id', 'connection_id'),
    catTables.supplierOffers().select('supplier_offer_id', 'connection_id'),
    listReconciliationIssues(conn, tenant, { statuses: ['open', 'acknowledged'] }),
    listMappingReviews(conn, tenant, { reviewStatus: ['unmapped', 'ambiguous'] }),
  ]);

  const checkpointBySource = new Map<string, MarketplaceStreamCheckpointRow>();
  for (const cp of checkpoints) {
    checkpointBySource.set(`${cp.connection_id}::${cp.source_id}`, cp);
  }

  const healthBySource = new Map<string, MarketplaceScopeHealth>();
  for (const h of healthRows) {
    healthBySource.set(`${h.connectionId}::${h.sourceId}`, h);
  }

  const latestRunBySource = new Map<string, MarketplaceIngestionRunRow>();
  for (const run of runs) {
    const key = `${run.connection_id}::${run.source_id}`;
    if (!latestRunBySource.has(key)) {
      latestRunBySource.set(key, run);
    }
  }

  const failedPageCountBySource = new Map<string, number>();
  for (const page of abortedPages) {
    const key = `${page.connection_id}::${page.source_id}`;
    failedPageCountBySource.set(key, (failedPageCountBySource.get(key) ?? 0) + 1);
  }

  const rejectionCountBySource = new Map<string, number>();
  for (const rej of rowRejections) {
    const key = `${rej.connection_id}::${rej.source_id}`;
    rejectionCountBySource.set(key, (rejectionCountBySource.get(key) ?? 0) + 1);
  }

  const subjectConnById = new Map<string, string>();
  for (const sm of subjectMappings) {
    subjectConnById.set(sm.subject_mapping_id, sm.connection_id);
  }
  const offerConnById = new Map<string, string | null>();
  for (const o of offers) {
    offerConnById.set(o.supplier_offer_id, o.connection_id);
  }

  const bindingsByConn = new Map<string, Set<string>>();
  for (const binding of bindings) {
    const connIds = new Set<string>();
    if (binding.subject_mapping_id) {
      const cid = subjectConnById.get(binding.subject_mapping_id);
      if (cid) connIds.add(cid);
    }
    if (binding.supplier_offer_id) {
      const cid = offerConnById.get(binding.supplier_offer_id);
      if (cid) connIds.add(cid);
    }
    for (const cid of connIds) {
      const set = bindingsByConn.get(cid) ?? new Set<string>();
      set.add(binding.binding_id);
      bindingsByConn.set(cid, set);
    }
  }

  const openIssuesByConn = new Map<string, number>();
  const openIssuesBySource = new Map<string, number>();
  const bindingsBySource = new Map<string, Set<string>>();
  for (const issue of openIssues) {
    if (issue.connection_id) {
      openIssuesByConn.set(
        issue.connection_id,
        (openIssuesByConn.get(issue.connection_id) ?? 0) + 1
      );
      if (issue.source_id) {
        const sKey = `${issue.connection_id}::${issue.source_id}`;
        openIssuesBySource.set(sKey, (openIssuesBySource.get(sKey) ?? 0) + 1);
        const bSet = bindingsBySource.get(sKey) ?? new Set<string>();
        bSet.add(issue.binding_id);
        bindingsBySource.set(sKey, bSet);
      }
    }
  }

  const openReviewsByConn = new Map<string, number>();
  for (const rev of openReviews) {
    if (rev.connection_id) {
      openReviewsByConn.set(
        rev.connection_id,
        (openReviewsByConn.get(rev.connection_id) ?? 0) + 1
      );
    }
  }

  const sourcesByConn = new Map<string, MarketplaceSourceRow[]>();
  for (const src of sources) {
    const arr = sourcesByConn.get(src.connection_id) ?? [];
    arr.push(src);
    sourcesByConn.set(src.connection_id, arr);
  }

  const asOfMs =
    options.asOfNow !== undefined ? new Date(options.asOfNow).getTime() : Date.now();

  let staleSourcesTotal = 0;
  let failingSourcesTotal = 0;
  const affectedBindingIdsGlobal = new Set<string>();

  const connectionViews: MarketplaceConnectionHealthView[] = connections.map((c) => {
    const provider = providerByKey.get(c.provider_key);
    const connSources = sourcesByConn.get(c.connection_id) ?? [];
    const connBindingSet = bindingsByConn.get(c.connection_id) ?? new Set<string>();
    for (const bid of connBindingSet) affectedBindingIdsGlobal.add(bid);

    let connLastSuccessMs = -1;
    let connLastSuccessIso: string | null = null;
    let connStaleCount = 0;
    let connFailingCount = 0;

    const sourceViews: MarketplaceSourceHealthView[] = connSources.map((s) => {
      const key = `${c.connection_id}::${s.source_id}`;
      const health = healthBySource.get(key) ?? {
        tenant,
        connectionId: c.connection_id,
        sourceId: s.source_id,
        accountScope: s.account_scope,
        providerNamespace: s.provider_namespace,
        streamKey: s.stream_key,
        feedMode: s.feed_mode,
        removalSemantics: s.removal_semantics,
        connectionStatus: c.status,
        sourceStatus: s.status,
        latestRunId: null,
        latestRunStatus: null,
        latestCommittedAt: null,
        latestFeedMode: null,
        latestCompleteness: null,
        latestAuthoritative: false,
        latestWindowStart: null,
        latestWindowEnd: null,
        latestCoverageScope: {},
        latestFailureCode: null,
        latestFailureAt: null,
        lastCompleteRunId: null,
        lastCompleteAt: null,
        lastCompleteFeedMode: null,
        lastCompleteWindowStart: null,
        lastCompleteWindowEnd: null,
        lastCompleteCoverageScope: {},
        lastInferredRemovalCount: 0,
        lastInferredRemovalAt: null,
        isStale: s.status !== 'active' || c.status !== 'active',
        stalenessReasons:
          c.status !== 'active'
            ? ['connection_inactive']
            : s.status !== 'active'
              ? ['source_inactive']
              : [],
        ageSinceLastCompleteMs: null,
      };

      const latestRun = latestRunBySource.get(key) ?? null;
      const cp = checkpointBySource.get(key) ?? null;
      const failedPageCount = failedPageCountBySource.get(key) ?? 0;
      const rowRejectionCount = rejectionCountBySource.get(key) ?? 0;
      const sourceBindingsCount = Math.max(
        bindingsBySource.get(key)?.size ?? 0,
        connSources.length === 1 ? connBindingSet.size : 0
      );

      const lastSuccessIso = health.lastCompleteAt ?? health.latestCommittedAt ?? null;
      if (lastSuccessIso) {
        const ms = Date.parse(lastSuccessIso);
        if (!Number.isNaN(ms) && ms > connLastSuccessMs) {
          connLastSuccessMs = ms;
          connLastSuccessIso = lastSuccessIso;
        }
      }

      if (health.isStale) {
        connStaleCount += 1;
        staleSourcesTotal += 1;
      }

      const failing =
        s.status === 'error' ||
        isFailingRunStatus(health.latestRunStatus) ||
        isFailingRunStatus(latestRun?.status ?? null) ||
        failedPageCount > 0;
      if (failing) {
        connFailingCount += 1;
        failingSourcesTotal += 1;
      }

      const streamMeta = provider?.streams.find((st) => st.streamKey === s.stream_key);

      return {
        sourceId: s.source_id,
        connectionId: c.connection_id,
        accountScope: s.account_scope,
        providerNamespace: s.provider_namespace,
        readerKind: s.reader_kind,
        streamKey: s.stream_key,
        streamDisplayName: streamMeta?.displayName ?? humanizeIdentifier(s.stream_key),
        feedMode: s.feed_mode,
        removalSemantics: s.removal_semantics,
        status: s.status,
        lastSuccessfulSyncAt: lastSuccessIso,
        latestCommittedAt: health.latestCommittedAt,
        coverageStatus: health.latestCompleteness ?? 'none',
        periodCoveredStart: health.latestWindowStart ?? health.lastCompleteWindowStart,
        periodCoveredEnd: health.latestWindowEnd ?? health.lastCompleteWindowEnd,
        lastCompleteWindowStart: health.lastCompleteWindowStart,
        lastCompleteWindowEnd: health.lastCompleteWindowEnd,
        isStale: health.isStale,
        stalenessReasons: health.stalenessReasons,
        ageSinceLastCompleteMs: health.ageSinceLastCompleteMs,
        latestRun: latestRun
          ? {
              runId: latestRun.run_id,
              status: latestRun.status,
              startedAt: toIsoStringOrNull(latestRun.started_at) ?? '',
              completedAt: toIsoStringOrNull(latestRun.completed_at),
              pagesProcessed: latestRun.pages_processed,
              recordsAccepted: latestRun.records_accepted,
              recordsDeduplicated: latestRun.records_deduplicated,
              recordsRejected: latestRun.records_rejected,
              failureCode: latestRun.failure_code,
              failureMessage: latestRun.failure_message,
            }
          : null,
        failedPageCount,
        rowRejectionCount,
        affectedBindingsCount: sourceBindingsCount,
        openIssueCount: openIssuesBySource.get(key) ?? 0,
        checkpoint: cp
          ? {
              cursor: cp.checkpoint,
              version: String(cp.checkpoint_version),
              hasActiveLease:
                cp.active_run_id !== null &&
                cp.lease_expires_at !== null &&
                new Date(cp.lease_expires_at).getTime() > asOfMs,
            }
          : null,
        health,
        inspectHref:
          buildMarketplaceSourceEvidenceHref({
            connectionId: c.connection_id,
            sourceId: s.source_id,
            runId: latestRun?.run_id ?? null,
          }) ?? '/msp/settings/integrations?category=marketplace',
      };
    });

    const refs = asRecord(c.credential_secret_refs);
    const credentialSecretRefSlots = Object.entries(refs)
      .filter(([, value]) => typeof value === 'string' && value.trim().length > 0)
      .map(([key, value]) => ({
        key,
        refName: String(value).trim(),
      }));

    return {
      connectionId: c.connection_id,
      providerKey: c.provider_key,
      providerDisplayName: provider?.displayName ?? humanizeIdentifier(c.provider_key),
      providerRegistered: Boolean(provider),
      contractVersion: String(c.contract_version),
      displayName: c.display_name,
      status: c.status,
      credentialSecretRefSlots,
      disabledAt: toIsoStringOrNull(c.disabled_at),
      createdAt: toIsoStringOrNull(c.created_at) ?? '',
      updatedAt: toIsoStringOrNull(c.updated_at) ?? '',
      lastSuccessfulSyncAt: connLastSuccessIso,
      affectedBindingsCount: connBindingSet.size,
      openIssueCount: openIssuesByConn.get(c.connection_id) ?? 0,
      openReviewCount: openReviewsByConn.get(c.connection_id) ?? 0,
      staleSourceCount: connStaleCount,
      failingSourceCount: connFailingCount,
      sources: sourceViews,
    };
  });

  return {
    providers,
    connections: connectionViews,
    summary: {
      registeredProviders: providers.length,
      totalConnections: connections.length,
      activeConnections: connections.filter((c) => c.status === 'active').length,
      totalSources: sources.length,
      staleSources: staleSourcesTotal,
      failingSources: failingSourcesTotal,
      totalAffectedBindings: affectedBindingIdsGlobal.size,
      openIssues: openIssues.length,
      openReviews: openReviews.length,
    },
  };
}

export async function createMarketplaceConnectionAndSources(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CreateMarketplaceConnectionInputDto,
  options: { registry?: MarketplaceProviderRegistry } = {}
): Promise<{ connection: MarketplaceConnectionRow; sources: MarketplaceSourceRow[] }> {
  const registry = options.registry ?? defaultMarketplaceProviderRegistry;
  const providerKey = typeof input.providerKey === 'string' ? input.providerKey.trim() : '';
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  if (!providerKey) {
    throw new MarketplaceOperationsError('invalid_input', 'providerKey is required.');
  }
  if (!displayName) {
    throw new MarketplaceOperationsError('invalid_input', 'displayName is required.');
  }

  const provider = registry.getProvider(providerKey);
  if (!provider) {
    throw new MarketplaceOperationsError(
      'provider_not_registered',
      `Marketplace provider "${providerKey}" is not registered on this instance.`,
      400
    );
  }

  const allowedSecretKeys = new Set(provider.credentialRequirements.map((req) => req.key));
  const sanitizedRefs = sanitizeCredentialSecretRefsInput(
    input.credentialSecretRefs,
    allowedSecretKeys
  );
  const sanitizedConfig = sanitizeConfigObject(input.config);

  for (const req of provider.credentialRequirements) {
    if (req.required && !sanitizedRefs[req.key]) {
      throw new MarketplaceOperationsError(
        'invalid_input',
        `Required tenant secret reference "${req.key}" (${req.label}) must be provided.`
      );
    }
  }

  const requestedStatus: MarketplaceConnectionStatus = input.status ?? 'active';
  if (!['active', 'disabled', 'pending_setup'].includes(requestedStatus)) {
    throw new MarketplaceOperationsError(
      'invalid_input',
      `Invalid initial connection status "${requestedStatus}".`
    );
  }

  const requestedSources = input.sources ?? [];
  for (const src of requestedSources) {
    const stream = provider.streams.find((st) => st.streamKey === src.streamKey);
    if (!stream) {
      throw new MarketplaceOperationsError(
        'invalid_input',
        `Stream "${src.streamKey}" is not declared by provider "${providerKey}".`
      );
    }
    if (stream.readerKind !== src.readerKind) {
      throw new MarketplaceOperationsError(
        'invalid_input',
        `Stream "${src.streamKey}" expects readerKind "${stream.readerKind}" (received "${src.readerKind}").`
      );
    }
    if (!stream.feedModes.includes(src.feedMode)) {
      throw new MarketplaceOperationsError(
        'invalid_input',
        `Stream "${src.streamKey}" does not support feedMode "${src.feedMode}".`
      );
    }
    if (!src.accountScope?.trim() || !src.providerNamespace?.trim()) {
      throw new MarketplaceOperationsError(
        'invalid_input',
        'Each source requires non-empty accountScope and providerNamespace.'
      );
    }
  }

  const execute = async (trx: Knex.Transaction) => {
    const connection = await insertMarketplaceConnection(trx, tenant, {
      providerKey: provider.providerKey,
      contractVersion: provider.contractVersion,
      displayName,
      status: requestedStatus,
      credentialSecretRefs: sanitizedRefs,
      config: sanitizedConfig,
      disabledAt: requestedStatus === 'disabled' ? new Date() : null,
    });

    const createdSources: MarketplaceSourceRow[] = [];
    for (const src of requestedSources) {
      const stream = provider.streams.find((st) => st.streamKey === src.streamKey)!;
      const source = await insertMarketplaceSource(trx, tenant, {
        connectionId: connection.connection_id,
        accountScope: src.accountScope.trim(),
        providerNamespace: src.providerNamespace.trim(),
        readerKind: src.readerKind,
        streamKey: src.streamKey,
        feedMode: src.feedMode,
        removalSemantics: src.removalSemantics ?? stream.removalSemantics,
        status: requestedStatus === 'disabled' ? 'disabled' : 'active',
      });
      createdSources.push(source);
    }

    return { connection, sources: createdSources };
  };

  if ('isTransaction' in conn && conn.isTransaction) {
    return execute(conn as Knex.Transaction);
  }
  return withTransaction(conn, execute);
}

export async function updateMarketplaceConnectionConfig(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  input: UpdateMarketplaceConnectionInputDto,
  options: { registry?: MarketplaceProviderRegistry } = {}
): Promise<MarketplaceConnectionRow> {
  const existing = await getMarketplaceConnection(conn, tenant, connectionId);
  if (!existing) {
    throw new MarketplaceOperationsError(
      'connection_not_found',
      `Marketplace connection "${connectionId}" was not found.`,
      404
    );
  }

  const registry = options.registry ?? defaultMarketplaceProviderRegistry;
  const provider = registry.getProvider(existing.provider_key);
  const now = new Date();
  const patch: Record<string, unknown> = { updated_at: now };

  if (input.displayName !== undefined) {
    const trimmed = input.displayName.trim();
    if (!trimmed) {
      throw new MarketplaceOperationsError('invalid_input', 'displayName must be non-empty.');
    }
    patch.display_name = trimmed;
  }

  if (input.status !== undefined) {
    if (!['active', 'disabled', 'pending_setup', 'error'].includes(input.status)) {
      throw new MarketplaceOperationsError(
        'invalid_input',
        `Invalid connection status "${input.status}".`
      );
    }
    patch.status = input.status;
    patch.disabled_at = input.status === 'disabled' ? now : null;
  }

  if (input.credentialSecretRefs !== undefined) {
    const allowedKeys = provider
      ? new Set(provider.credentialRequirements.map((req) => req.key))
      : undefined;
    const sanitizedRefs = sanitizeCredentialSecretRefsInput(
      input.credentialSecretRefs,
      allowedKeys
    );
    patch.credential_secret_refs = JSON.stringify(sanitizedRefs);
  }

  if (input.config !== undefined) {
    patch.config = JSON.stringify(sanitizeConfigObject(input.config));
  }

  const [updated] = await marketplaceTables(conn, tenant)
    .connections()
    .where({ connection_id: connectionId })
    .update(patch)
    .returning('*');

  return updated;
}

export async function createMarketplaceSourceForConnection(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CreateMarketplaceSourceInputDto,
  options: { registry?: MarketplaceProviderRegistry } = {}
): Promise<MarketplaceSourceRow> {
  const connection = await getMarketplaceConnection(conn, tenant, input.connectionId);
  if (!connection) {
    throw new MarketplaceOperationsError(
      'connection_not_found',
      `Marketplace connection "${input.connectionId}" was not found.`,
      404
    );
  }

  const registry = options.registry ?? defaultMarketplaceProviderRegistry;
  const provider = registry.getProvider(connection.provider_key);
  if (!provider) {
    throw new MarketplaceOperationsError(
      'provider_not_registered',
      `Marketplace provider "${connection.provider_key}" is not registered on this instance.`,
      400
    );
  }

  const stream = provider.streams.find((st) => st.streamKey === input.streamKey);
  if (!stream) {
    throw new MarketplaceOperationsError(
      'invalid_input',
      `Stream "${input.streamKey}" is not declared by provider "${connection.provider_key}".`
    );
  }
  if (stream.readerKind !== input.readerKind) {
    throw new MarketplaceOperationsError(
      'invalid_input',
      `Stream "${input.streamKey}" expects readerKind "${stream.readerKind}".`
    );
  }
  if (!stream.feedModes.includes(input.feedMode)) {
    throw new MarketplaceOperationsError(
      'invalid_input',
      `Stream "${input.streamKey}" does not support feedMode "${input.feedMode}".`
    );
  }
  if (!input.accountScope?.trim() || !input.providerNamespace?.trim()) {
    throw new MarketplaceOperationsError(
      'invalid_input',
      'accountScope and providerNamespace are required.'
    );
  }

  try {
    return await insertMarketplaceSource(conn, tenant, {
      connectionId: connection.connection_id,
      accountScope: input.accountScope.trim(),
      providerNamespace: input.providerNamespace.trim(),
      readerKind: input.readerKind,
      streamKey: input.streamKey,
      feedMode: input.feedMode,
      removalSemantics: input.removalSemantics ?? stream.removalSemantics,
      status: connection.status === 'disabled' ? 'disabled' : 'active',
    });
  } catch (error) {
    if ((error as { code?: string })?.code === '23505') {
      throw new MarketplaceOperationsError(
        'duplicate_conflict',
        'A source with the same account scope, namespace, reader kind, and stream key already exists for this connection.',
        409
      );
    }
    throw error;
  }
}

export async function updateMarketplaceSourceStatus(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  sourceId: string,
  status: MarketplaceSourceStatus
): Promise<MarketplaceSourceRow> {
  if (!['active', 'paused', 'disabled', 'error'].includes(status)) {
    throw new MarketplaceOperationsError('invalid_input', `Invalid source status "${status}".`);
  }
  const existing = await getMarketplaceSource(conn, tenant, connectionId, sourceId);
  if (!existing) {
    throw new MarketplaceOperationsError(
      'source_not_found',
      `Marketplace source "${sourceId}" was not found.`,
      404
    );
  }

  const [updated] = await marketplaceTables(conn, tenant)
    .sources()
    .where({ connection_id: connectionId, source_id: sourceId })
    .update({ status, updated_at: new Date() })
    .returning('*');

  return updated;
}

export async function inspectMarketplaceSourceRun(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  sourceId: string,
  options: {
    runId?: string | null;
    limit?: number;
    registry?: MarketplaceProviderRegistry;
    asOfNow?: Date | string;
    staleAfterMs?: number;
  } = {}
): Promise<MarketplaceSourceInspectionDetail> {
  const registry = options.registry ?? defaultMarketplaceProviderRegistry;
  const connection = await getMarketplaceConnection(conn, tenant, connectionId);
  if (!connection) {
    throw new MarketplaceOperationsError(
      'connection_not_found',
      `Marketplace connection "${connectionId}" was not found.`,
      404
    );
  }
  const source = await getMarketplaceSource(conn, tenant, connectionId, sourceId);
  if (!source) {
    throw new MarketplaceOperationsError(
      'source_not_found',
      `Marketplace source "${sourceId}" was not found.`,
      404
    );
  }

  const provider = registry.getProvider(connection.provider_key);
  const streamMeta = provider?.streams.find((st) => st.streamKey === source.stream_key);

  const [health, runsAsc, maps, bindings] = await Promise.all([
    getMarketplaceScopeHealth(conn, tenant, connectionId, sourceId, {
      asOfNow: options.asOfNow,
      staleAfterMs: options.staleAfterMs,
    }),
    listMarketplaceIngestionRuns(conn, tenant, connectionId, sourceId),
    loadTenantDisplayMaps(conn, tenant, registry),
    listContractItemBindings(conn, tenant, { status: 'active' }),
  ]);

  const runsDesc = [...runsAsc].reverse();
  const requestedRunId = options.runId?.trim() || null;
  const selectedRun =
    (requestedRunId ? runsDesc.find((r) => r.run_id === requestedRunId) : null) ??
    runsDesc[0] ??
    null;

  const [stagedPages, rowRejections, observations] = await Promise.all([
    selectedRun
      ? listMarketplaceStagedPages(conn, tenant, connectionId, selectedRun.run_id)
      : Promise.resolve<MarketplaceStagedPageRow[]>([]),
    selectedRun
      ? listMarketplaceRowRejections(conn, tenant, connectionId, selectedRun.run_id)
      : Promise.resolve<MarketplaceRowRejectionRow[]>([]),
    (() => {
      const db = tenantDb(conn, tenant);
      const q = db.table('marketplace_observations as o');
      db.tenantJoin(q, 'marketplace_external_identities as ei', 'ei.identity_id', 'o.identity_id');
      return q
        .where({ 'o.connection_id': connectionId, 'o.source_id': sourceId })
        .orderBy('o.observed_at', 'desc')
        .limit(Math.min(Math.max(options.limit ?? 25, 1), 100))
        .select(
          'o.observation_id',
          'o.entity_family',
          'o.measure',
          'o.unit',
          'o.quantity_value',
          'o.unit_amount',
          'o.total_amount',
          'o.currency_code',
          'o.value_status',
          'o.completeness',
          'o.effective_at',
          'o.effective_start',
          'o.effective_end',
          'o.effective_date_basis',
          'o.observed_at',
          'o.source_evidence_ref',
          'ei.display_name as identity_display_name',
          'ei.external_id as identity_external_id'
        ) as Promise<
        Array<{
          observation_id: string;
          entity_family: MarketplaceEntityFamily;
          measure: string;
          unit: string;
          quantity_value: string | null;
          unit_amount: string | null;
          total_amount: string | null;
          currency_code: string | null;
          value_status: MarketplaceValueStatus;
          completeness: MarketplaceCompleteness;
          effective_at: Date | string | null;
          effective_start: Date | string | null;
          effective_end: Date | string | null;
          effective_date_basis: string;
          observed_at: Date | string;
          source_evidence_ref: string;
          identity_display_name: string | null;
          identity_external_id: string;
        }>
      >;
    })(),
  ]);

  const affectedBindings: MarketplaceAffectedBindingView[] = bindings
    .filter((b) => {
      if (b.subject_mapping_id) {
        const sm = maps.subjectInfo.get(b.subject_mapping_id);
        if (sm?.connection_id === connectionId) return true;
      }
      if (b.supplier_offer_id) {
        const offer = maps.offerInfo.get(b.supplier_offer_id);
        if (offer?.connection_id === connectionId) return true;
      }
      return false;
    })
    .map((b) => {
      const cInfo = maps.contractInfo.get(b.client_contract_id);
      const sInfo = maps.serviceInfo.get(b.service_id);
      return {
        bindingId: b.binding_id,
        clientName: maps.clientNames.get(b.client_id) ?? 'Client',
        contractName: cInfo?.contractName ?? 'Client Contract',
        serviceName: sInfo?.serviceName ?? 'Product',
        quantityAuthority: b.quantity_authority,
        measure: b.measure,
        unitOfMeasure: b.unit_of_measure,
        contractHref: buildClientContractHref(b.client_contract_id, b.contract_line_id),
      };
    });

  return {
    connection: {
      connectionId: connection.connection_id,
      displayName: connection.display_name,
      providerKey: connection.provider_key,
      providerDisplayName: provider?.displayName ?? humanizeIdentifier(connection.provider_key),
      providerRegistered: Boolean(provider),
      status: connection.status,
    },
    source: {
      sourceId: source.source_id,
      accountScope: source.account_scope,
      providerNamespace: source.provider_namespace,
      readerKind: source.reader_kind,
      streamKey: source.stream_key,
      streamDisplayName: streamMeta?.displayName ?? humanizeIdentifier(source.stream_key),
      feedMode: source.feed_mode,
      removalSemantics: source.removal_semantics,
      status: source.status,
    },
    health,
    runs: runsDesc.slice(0, 20).map((r) => ({
      runId: r.run_id,
      status: r.status,
      feedMode: r.feed_mode,
      startingCheckpoint: r.starting_checkpoint,
      committedCheckpoint: r.committed_checkpoint,
      pagesProcessed: r.pages_processed,
      recordsAccepted: r.records_accepted,
      recordsDeduplicated: r.records_deduplicated,
      recordsRejected: r.records_rejected,
      attemptCount: r.attempt_count,
      failureCode: r.failure_code,
      failureMessage: r.failure_message,
      startedAt: toIsoStringOrNull(r.started_at) ?? '',
      completedAt: toIsoStringOrNull(r.completed_at),
    })),
    selectedRunId: selectedRun?.run_id ?? null,
    stagedPages: stagedPages.map((p) => {
      const scope = asRecord(p.coverage_scope);
      return {
        stagedPageId: p.staged_page_id,
        runId: p.run_id,
        pageSequence: p.page_sequence,
        status: p.status,
        feedMode: p.feed_mode,
        completeness: p.completeness,
        requestedCheckpoint: p.requested_checkpoint,
        nextCheckpoint: p.next_checkpoint,
        recordCount: p.record_count,
        acceptedCount: p.accepted_count,
        deduplicatedCount: p.deduplicated_count,
        rejectedCount: p.rejected_count,
        abortReason: p.abort_reason,
        windowStart: readStringField(scope, 'windowStart'),
        windowEnd: readStringField(scope, 'windowEnd'),
        stagedAt: toIsoStringOrNull(p.staged_at) ?? '',
        committedAt: toIsoStringOrNull(p.committed_at),
        abortedAt: toIsoStringOrNull(p.aborted_at),
      };
    }),
    rowRejections: rowRejections.map((r) => ({
      rejectionId: r.rejection_id,
      runId: r.run_id,
      stagedPageId: r.staged_page_id,
      sourceEvidenceRef: r.source_evidence_ref,
      externalId: r.external_id,
      entityFamily: r.entity_family,
      reason: r.reason,
      field: r.field,
      createdAt: toIsoStringOrNull(r.created_at) ?? '',
    })),
    recentObservations: observations.map((o) => ({
      observationId: o.observation_id,
      subjectDisplayName: o.identity_display_name || o.identity_external_id,
      entityFamily: o.entity_family,
      measure: o.measure,
      unit: o.unit,
      quantityValue: o.quantity_value,
      unitAmount: o.unit_amount,
      totalAmount: o.total_amount,
      currencyCode: o.currency_code,
      valueStatus: o.value_status,
      completeness: o.completeness,
      effectiveAt: toIsoStringOrNull(o.effective_at),
      effectiveStart: toIsoStringOrNull(o.effective_start),
      effectiveEnd: toIsoStringOrNull(o.effective_end),
      effectiveDateBasis: o.effective_date_basis,
      observedAt: toIsoStringOrNull(o.observed_at) ?? '',
      sourceEvidenceRef: o.source_evidence_ref,
    })),
    affectedBindings,
  };
}

export async function retryMarketplaceSourceIngestion(
  conn: Knex,
  tenant: string,
  input: RetryMarketplaceSourceInput,
  options: {
    registry?: MarketplaceProviderRegistry;
    resolveSecret?: MarketplaceSecretResolver;
    runReader?: typeof runMarketplaceReader;
    now?: () => Date;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<RetryMarketplaceSourceResult> {
  const registry = options.registry ?? defaultMarketplaceProviderRegistry;
  const connection = await getMarketplaceConnection(conn, tenant, input.connectionId);
  if (!connection) {
    throw new MarketplaceOperationsError(
      'connection_not_found',
      `Marketplace connection "${input.connectionId}" was not found.`,
      404
    );
  }
  if (connection.status === 'disabled') {
    throw new MarketplaceOperationsError(
      'connection_disabled',
      'Cannot retry a disabled marketplace connection. Enable the connection first.',
      409
    );
  }

  const source = await getMarketplaceSource(conn, tenant, input.connectionId, input.sourceId);
  if (!source) {
    throw new MarketplaceOperationsError(
      'source_not_found',
      `Marketplace source "${input.sourceId}" was not found.`,
      404
    );
  }
  if (source.status === 'disabled') {
    throw new MarketplaceOperationsError(
      'source_disabled',
      'Cannot retry a disabled marketplace source. Enable the source first.',
      409
    );
  }

  const provider = registry.getProvider(connection.provider_key);
  if (!provider) {
    throw new MarketplaceOperationsError(
      'provider_not_registered',
      `Marketplace provider "${connection.provider_key}" is not registered on this instance.`,
      400
    );
  }

  let verifiedStagedPageId: string | null = null;
  if (input.stagedPageId) {
    const pageRow = await marketplaceTables(conn, tenant)
      .stagedPages()
      .where({
        connection_id: input.connectionId,
        source_id: input.sourceId,
        staged_page_id: input.stagedPageId,
      })
      .first();
    if (!pageRow) {
      throw new MarketplaceOperationsError(
        'staged_page_not_found',
        `Staged page "${input.stagedPageId}" was not found for this source.`,
        404
      );
    }
    verifiedStagedPageId = pageRow.staged_page_id;
  }

  const executeReader = options.runReader ?? runMarketplaceReader;
  const runResult = await executeReader({
    conn,
    tenant,
    connectionId: input.connectionId,
    sourceId: input.sourceId,
    workerId: `operator-retry:${input.actor}`,
    pageSize: input.pageSize,
    maxPages: input.maxPages,
    registry,
    resolveSecret: options.resolveSecret,
    now: options.now,
    sleep: options.sleep,
  });

  const inspection = await inspectMarketplaceSourceRun(
    conn,
    tenant,
    input.connectionId,
    input.sourceId,
    {
      runId: runResult.runId,
      registry,
      asOfNow: options.now?.(),
    }
  );

  return {
    runResult,
    retriedStagedPageId: verifiedStagedPageId,
    health: inspection.health,
    inspection,
  };
}

// ── F035: Billing Issue Queue Services ───────────────────────────────────────

function extractQuantitySummaryFromIssue(
  issue: MarketplaceReconciliationIssueRow
): {
  procured: string | null;
  assigned: string | null;
  contracted: string | null;
  billed: string | null;
  currencyCode: string | null;
  unitCost: string | null;
  sellUnitRateMinorUnits: number | null;
} {
  const details = asRecord(issue.details);
  const lastGood = asRecord(issue.last_good_evidence);
  const lastGoodPrice = asRecord(lastGood.price);
  const lastGoodQty = asRecord(lastGood.quantity);

  const procured =
    readStringField(details, 'procuredQuantity') ??
    readStringField(details, 'fundedQuantity') ??
    readStringField(details, 'poolFundedQuantity') ??
    null;
  const assigned =
    readStringField(details, 'assignedQuantity') ??
    readStringField(details, 'clientAllocatedQuantity') ??
    readStringField(details, 'poolTotalAssignedQuantity') ??
    null;
  const contracted =
    readStringField(details, 'contractedQuantity') ??
    readStringField(details, 'expectedQuantity') ??
    readStringField(details, 'proposedQuantity') ??
    readStringField(lastGoodQty, 'quantity') ??
    null;
  const billed =
    readStringField(details, 'billedQuantity') ??
    readStringField(details, 'invoicedQuantity') ??
    null;

  const currencyCode =
    readStringField(details, 'currencyCode') ??
    readStringField(details, 'targetCurrencyCode') ??
    readStringField(lastGoodPrice, 'currencyCode') ??
    null;
  const unitCost =
    readStringField(details, 'unitCost') ?? readStringField(lastGoodPrice, 'unitCost') ?? null;
  const rawMinor =
    typeof lastGoodPrice.sellUnitRateMinorUnits === 'number'
      ? lastGoodPrice.sellUnitRateMinorUnits
      : null;

  return {
    procured,
    assigned,
    contracted,
    billed,
    currencyCode,
    unitCost,
    sellUnitRateMinorUnits: rawMinor,
  };
}

function enrichIssueRow(
  row: MarketplaceReconciliationIssueRow,
  maps: TenantDisplayMaps,
  drafts: readonly DraftInvoiceCandidateRow[],
  bindingById: ReadonlyMap<string, MarketplaceContractItemBindingWithClientRow>,
  historyCountByIssueId: ReadonlyMap<string, number>,
  liveQuantitiesByKey?: ReadonlyMap<
    string,
    {
      procured: string | null;
      assigned: string | null;
      contracted: string | null;
      billed: string | null;
      currencyCode: string | null;
      unitCost: string | null;
      sellUnitRateMinorUnits: number | null;
    }
  >
): MarketplaceReconciliationIssueView {
  const binding = bindingById.get(row.binding_id);
  const contract = maps.contractInfo.get(row.client_contract_id);
  const service = maps.serviceInfo.get(row.service_id);
  const connection = row.connection_id ? maps.connectionInfo.get(row.connection_id) : undefined;
  const source = row.source_id ? maps.sourceInfo.get(row.source_id) : undefined;
  const subject = row.subject_mapping_id ? maps.subjectInfo.get(row.subject_mapping_id) : undefined;
  const offer = row.supplier_offer_id ? maps.offerInfo.get(row.supplier_offer_id) : undefined;

  const periodStartIso = toIsoStringOrNull(row.period_start) ?? '';
  const periodEndIso = toIsoStringOrNull(row.period_end) ?? '';
  const liveKey = `${row.binding_id}::${periodStartIso}::${periodEndIso}`;
  const live = liveQuantitiesByKey?.get(liveKey);
  const stored = extractQuantitySummaryFromIssue(row);

  const affectedDraftInvoices = findMatchingDraftInvoices(drafts, {
    clientId: row.client_id,
    clientContractId: row.client_contract_id,
    serviceId: row.service_id,
  });

  const providerKey = row.provider_key ?? connection?.provider_key ?? null;
  const providerDisplayName = providerKey
    ? (maps.providerDisplayNames.get(providerKey) ?? humanizeIdentifier(providerKey))
    : null;

  return {
    issueId: row.issue_id,
    bindingId: row.binding_id,
    clientId: row.client_id,
    clientName: maps.clientNames.get(row.client_id) ?? 'Client',
    clientContractId: row.client_contract_id,
    contractName: contract?.contractName ?? 'Client Contract',
    contractLineId: row.contract_line_id,
    serviceId: row.service_id,
    serviceName: service?.serviceName ?? 'Product',
    serviceSku: service?.sku ?? null,
    subjectMappingId: row.subject_mapping_id,
    subjectDisplayName: subject?.externalDisplayName ?? subject?.externalId ?? null,
    subjectExternalIdentityId: subject?.external_identity_id ?? null,
    subjectFamily: subject?.subject_family ?? null,
    subjectConnectionId: subject?.connection_id ?? row.connection_id ?? null,
    supplierOfferId: row.supplier_offer_id,
    offerDisplayName: offer?.offer_name ?? offer?.vendor_sku ?? null,
    providerKey,
    providerDisplayName,
    connectionId: row.connection_id,
    connectionDisplayName: connection?.display_name ?? null,
    sourceId: row.source_id,
    sourceLabel: source ? `${source.account_scope} / ${source.stream_key}` : null,
    periodStart: periodStartIso,
    periodEnd: periodEndIso,
    measure: row.measure,
    unitOfMeasure: row.unit_of_measure,
    quantityAuthority: binding?.quantity_authority ?? null,
    issueCode: row.issue_code,
    severity: row.severity,
    scope: row.scope,
    status: row.status,
    summary: row.summary,
    blocksBilling: row.blocks_billing,
    affectsQuantityMutation: row.affects_quantity_mutation,
    affectsDerivedCharge: row.affects_derived_charge,
    quantities: {
      procured: live?.procured ?? stored.procured,
      assigned: live?.assigned ?? stored.assigned,
      contracted: live?.contracted ?? stored.contracted,
      billed: live?.billed ?? stored.billed,
      unitOfMeasure: row.unit_of_measure,
    },
    pricing: {
      currencyCode: live?.currencyCode ?? stored.currencyCode ?? contract?.currencyCode ?? null,
      unitCost: live?.unitCost ?? stored.unitCost,
      sellUnitRateMinorUnits: live?.sellUnitRateMinorUnits ?? stored.sellUnitRateMinorUnits,
    },
    firstOccurredAt: toIsoStringOrNull(row.first_occurred_at) ?? '',
    openedAt: toIsoStringOrNull(row.opened_at) ?? '',
    lastOccurredAt: toIsoStringOrNull(row.last_occurred_at) ?? '',
    occurrenceCount: row.occurrence_count,
    reopenCount: row.reopen_count,
    acknowledgedAt: toIsoStringOrNull(row.acknowledged_at),
    acknowledgedBy: row.acknowledged_by,
    acknowledgedReason: row.acknowledged_reason,
    resolvedAt: toIsoStringOrNull(row.resolved_at),
    resolvedBy: row.resolved_by,
    resolutionKind: row.resolution_kind,
    resolutionReason: row.resolution_reason,
    evidenceRefs: Array.isArray(row.evidence_refs) ? row.evidence_refs : [],
    lastGoodEvidence: row.last_good_evidence ?? {},
    links: {
      sourceEvidenceHref: buildMarketplaceSourceEvidenceHref({
        connectionId: row.connection_id,
        sourceId: row.source_id,
      }),
      contractHref: buildClientContractHref(row.client_contract_id, row.contract_line_id),
      affectedDraftInvoices,
    },
    historyCount: historyCountByIssueId.get(row.issue_id) ?? 1,
  };
}

export async function listMarketplaceBillingIssueQueue(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: {
    status?: MarketplaceReconciliationIssueStatus | 'all';
    severity?: MarketplaceReconciliationIssueSeverity;
    clientId?: string;
    issueCode?: MarketplaceReconciliationIssueCode;
    includeResolved?: boolean;
    asOfNow?: Date | string;
    registry?: MarketplaceProviderRegistry;
  } = {}
): Promise<MarketplaceBillingIssueQueueView> {
  const registry = filter.registry ?? defaultMarketplaceProviderRegistry;
  const db = tenantDb(conn, tenant);

  const [allIssues, reviews, bindings, maps, drafts, historyCounts, products] =
    await Promise.all([
      listReconciliationIssues(conn, tenant, {
        ...(filter.clientId ? { clientId: filter.clientId } : {}),
        ...(filter.severity ? { severity: filter.severity } : {}),
        ...(filter.issueCode ? { issueCode: filter.issueCode } : {}),
      }),
      listMappingReviews(conn, tenant, {}),
      listContractItemBindings(conn, tenant, {
        status: 'active',
        ...(filter.clientId ? { clientId: filter.clientId } : {}),
      }),
      loadTenantDisplayMaps(conn, tenant, registry),
      loadTenantDraftInvoices(conn, tenant),
      db
        .table('marketplace_reconciliation_issue_history')
        .select('issue_id')
        .count('* as cnt')
        .groupBy('issue_id') as Promise<Array<{ issue_id: string; cnt: string | number }>>,
      db
        .table('service_catalog')
        .where({ is_active: true })
        .select('service_id', 'service_name', 'sku', 'unit_of_measure')
        .orderBy('service_name', 'asc') as Promise<
        Array<{
          service_id: string;
          service_name: string;
          sku: string | null;
          unit_of_measure: string | null;
        }>
      >,
    ]);

  const historyCountByIssueId = new Map<string, number>();
  for (const h of historyCounts) {
    historyCountByIssueId.set(h.issue_id, Number(h.cnt ?? 0));
  }

  const bindingById = new Map<string, MarketplaceContractItemBindingWithClientRow>();
  for (const b of bindings) {
    bindingById.set(b.binding_id, b);
  }

  // Evaluate live reconciliation comparison & expected variances for unique
  // (bindingId, periodStart, periodEnd) pairs present on issues, plus any active
  // bindings without issues (bounded to avoid excessive per-request work).
  const evalTargets = new Map<
    string,
    { bindingId: string; periodStart: string; periodEnd: string; currencyCode?: string }
  >();
  for (const issue of allIssues) {
    const start = toIsoStringOrNull(issue.period_start);
    const end = toIsoStringOrNull(issue.period_end);
    if (!start || !end) continue;
    const key = `${issue.binding_id}::${start}::${end}`;
    if (!evalTargets.has(key) && evalTargets.size < 40) {
      const contract = maps.contractInfo.get(issue.client_contract_id);
      evalTargets.set(key, {
        bindingId: issue.binding_id,
        periodStart: start,
        periodEnd: end,
        currencyCode: contract?.currencyCode ?? undefined,
      });
    }
  }

  // Also check up to 10 active bindings for expected pool residuals when no issues
  // yet cover them (using current month window).
  const nowDate = filter.asOfNow ? new Date(filter.asOfNow) : new Date();
  const defaultPeriodStart = new Date(
    Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1)
  ).toISOString();
  const defaultPeriodEnd = new Date(
    Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, 1)
  ).toISOString();
  const evaluatedBindingIds = new Set(Array.from(evalTargets.values()).map((t) => t.bindingId));
  for (const b of bindings) {
    if (evalTargets.size >= 50) break;
    if (evaluatedBindingIds.has(b.binding_id)) continue;
    const contract = maps.contractInfo.get(b.client_contract_id);
    evalTargets.set(`${b.binding_id}::${defaultPeriodStart}::${defaultPeriodEnd}`, {
      bindingId: b.binding_id,
      periodStart: defaultPeriodStart,
      periodEnd: defaultPeriodEnd,
      currencyCode: contract?.currencyCode ?? undefined,
    });
  }

  const liveQuantitiesByKey = new Map<
    string,
    {
      procured: string | null;
      assigned: string | null;
      contracted: string | null;
      billed: string | null;
      currencyCode: string | null;
      unitCost: string | null;
      sellUnitRateMinorUnits: number | null;
    }
  >();
  const expectedVariances: MarketplaceExpectedVarianceView[] = [];
  const seenExpectedKey = new Set<string>();

  for (const [key, target] of evalTargets.entries()) {
    try {
      const rec = await reconcileContractItemBindingForPeriod(conn, tenant, {
        bindingId: target.bindingId,
        periodStart: target.periodStart,
        periodEnd: target.periodEnd,
        asOfNow: filter.asOfNow,
        targetCurrencyCode: target.currencyCode,
      });

      liveQuantitiesByKey.set(key, {
        procured: rec.procuredQuantity ?? null,
        assigned: rec.assignedQuantity ?? rec.poolTotalAssignedQuantity ?? null,
        contracted: rec.contractedQuantity ?? null,
        billed: rec.billedQuantity ?? null,
        currencyCode: rec.lastGoodEvidence.price?.currencyCode ?? null,
        unitCost: rec.lastGoodEvidence.price?.unitCost ?? null,
        sellUnitRateMinorUnits: rec.lastGoodEvidence.price?.sellUnitRateMinorUnits ?? null,
      });

      for (const ev of rec.expectedVariances) {
        const dedupeKey = `${rec.bindingId}::${rec.periodStart}::${rec.periodEnd}::${ev.code}`;
        if (seenExpectedKey.has(dedupeKey)) continue;
        seenExpectedKey.add(dedupeKey);

        const contract = maps.contractInfo.get(rec.clientContractId);
        const service = maps.serviceInfo.get(rec.serviceId);
        expectedVariances.push({
          bindingId: rec.bindingId,
          clientName: maps.clientNames.get(rec.clientId) ?? 'Client',
          contractName: contract?.contractName ?? 'Client Contract',
          serviceName: service?.serviceName ?? 'Product',
          periodStart: rec.periodStart,
          periodEnd: rec.periodEnd,
          code: ev.code,
          category: ev.category,
          message: ev.message,
          procuredQuantity: rec.procuredQuantity ?? null,
          assignedQuantity: rec.poolTotalAssignedQuantity ?? rec.assignedQuantity ?? null,
          poolResidualQuantity: rec.poolResidualQuantity ?? null,
          contractedQuantity: rec.contractedQuantity ?? null,
          billedQuantity: rec.billedQuantity ?? null,
          unitOfMeasure: rec.unitOfMeasure,
          contractHref: buildClientContractHref(rec.clientContractId, rec.contractLineId),
        });
      }
    } catch {
      // Expected-variance enrichment is best-effort; never drop persisted issues.
    }
  }

  const openIssuesCount = allIssues.filter((i) => i.status === 'open').length;
  const acknowledgedIssuesCount = allIssues.filter((i) => i.status === 'acknowledged').length;
  const resolvedIssuesCount = allIssues.filter((i) => i.status === 'resolved').length;
  const blockingHoldsCount = allIssues.filter(
    (i) => i.status !== 'resolved' && i.blocks_billing
  ).length;

  const filteredIssues = allIssues.filter((issue) => {
    if (filter.status && filter.status !== 'all') {
      return issue.status === filter.status;
    }
    if (filter.includeResolved) return true;
    return issue.status !== 'resolved';
  });

  const issueViews = filteredIssues.map((row) =>
    enrichIssueRow(row, maps, drafts, bindingById, historyCountByIssueId, liveQuantitiesByKey)
  );

  const openReviews = reviews.filter((r) => r.review_status !== 'resolved');
  const visibleReviews = filter.includeResolved ? reviews : openReviews;

  const reviewViews: MarketplaceMappingReviewView[] = visibleReviews.map((r) => {
    const connection = r.connection_id ? maps.connectionInfo.get(r.connection_id) : undefined;
    const providerDisplayName = connection
      ? (maps.providerDisplayNames.get(connection.provider_key) ??
          humanizeIdentifier(connection.provider_key))
      : null;

    // Identify bindings affected by this review's subject_mapping or supplier_offer
    const matchedBindings = bindings.filter(
      (b) =>
        (r.subject_mapping_id && b.subject_mapping_id === r.subject_mapping_id) ||
        (r.supplier_offer_id && b.supplier_offer_id === r.supplier_offer_id)
    );

    const affectedContracts = Array.from(
      new Map(
        matchedBindings.map((b) => [
          b.client_contract_id,
          {
            clientContractId: b.client_contract_id,
            clientName: maps.clientNames.get(b.client_id) ?? 'Client',
            contractName: maps.contractInfo.get(b.client_contract_id)?.contractName ?? 'Client Contract',
            contractHref: buildClientContractHref(b.client_contract_id, b.contract_line_id),
          },
        ])
      ).values()
    );

    const affectedDraftMap = new Map<string, MarketplaceAffectedDraftInvoiceView>();
    for (const b of matchedBindings) {
      for (const inv of findMatchingDraftInvoices(drafts, {
        clientId: b.client_id,
        clientContractId: b.client_contract_id,
        serviceId: b.service_id,
      })) {
        affectedDraftMap.set(inv.invoiceId, inv);
      }
    }

    const resolveTargetName = (kind: MarketplaceResolvedTargetKind | null, id: string | null) => {
      if (!kind) return null;
      if (kind === 'shared_pool') return 'Shared Licence Pool';
      if (!id) return null;
      if (kind === 'product') return maps.serviceInfo.get(id)?.serviceName ?? 'Product';
      if (kind === 'supplier_offer') {
        const offer = maps.offerInfo.get(id);
        return offer?.offer_name ?? offer?.vendor_sku ?? 'Supplier Offer';
      }
      if (kind === 'client') return maps.clientNames.get(id) ?? 'Client';
      return null;
    };

    const candidates = Array.isArray(r.candidates)
      ? r.candidates.map((cand) => ({
          targetId: cand.targetId,
          displayName:
            cand.label ||
            maps.serviceInfo.get(cand.targetId)?.serviceName ||
            maps.clientNames.get(cand.targetId) ||
            maps.offerInfo.get(cand.targetId)?.offer_name ||
            'Candidate',
          matchBasis: cand.matchedOn,
        }))
      : [];

    return {
      reviewId: r.review_id,
      subjectKind: r.subject_kind,
      reviewStatus: r.review_status,
      connectionId: r.connection_id,
      connectionDisplayName: connection?.display_name ?? null,
      providerDisplayName,
      externalIdentityId: r.external_identity_id,
      supplierOfferId: r.supplier_offer_id,
      subjectMappingId: r.subject_mapping_id,
      accountScope: r.account_scope,
      subjectDisplayName:
        r.display_name || r.external_sku || r.external_id || r.account_scope || 'Unmapped Subject',
      externalSku: r.external_sku,
      reasonCode: r.reason_code,
      reasonDetail: r.reason_detail,
      candidates,
      occurrenceCount: r.occurrence_count,
      firstSeenAt: toIsoStringOrNull(r.first_seen_at) ?? '',
      lastSeenAt: toIsoStringOrNull(r.last_seen_at) ?? '',
      resolvedTargetKind: r.resolved_target_kind,
      resolvedTargetDisplayName: resolveTargetName(
        r.resolved_target_kind,
        r.resolved_target_id
      ),
      resolvedBy: r.resolved_by,
      resolvedAt: toIsoStringOrNull(r.resolved_at),
      resolutionNote: r.resolution_note,
      retainedEvidenceRefs: Array.isArray(r.retained_evidence_refs)
        ? r.retained_evidence_refs
        : [],
      affectedContracts,
      affectedDraftInvoices: Array.from(affectedDraftMap.values()),
      sourceEvidenceHref: buildMarketplaceSourceEvidenceHref({
        connectionId: r.connection_id,
      }),
    };
  });

  const lookupOptions: MarketplaceMappingLookupOptions = {
    products: products.map((p) => ({
      serviceId: p.service_id,
      name: p.service_name,
      sku: p.sku,
      unitOfMeasure: p.unit_of_measure,
    })),
    supplierOffers: Array.from(maps.offerInfo.values()).map((o) => ({
      supplierOfferId: o.supplier_offer_id,
      name: o.offer_name || o.vendor_sku || o.offer_key,
      vendorSku: o.vendor_sku,
      billingTerm: o.billing_term,
    })),
    clients: Array.from(maps.clientNames.entries())
      .map(([clientId, name]) => ({ clientId, name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };

  return {
    issues: issueViews,
    mappingReviews: reviewViews,
    expectedVariances,
    lookupOptions,
    summary: {
      openIssuesCount,
      acknowledgedIssuesCount,
      resolvedIssuesCount,
      blockingHoldsCount,
      openMappingReviewsCount: openReviews.length,
      expectedVariancesCount: expectedVariances.length,
    },
  };
}

export async function getMarketplaceBillingIssueDetail(
  conn: Knex | Knex.Transaction,
  tenant: string,
  issueId: string,
  options: { registry?: MarketplaceProviderRegistry; asOfNow?: Date | string } = {}
): Promise<MarketplaceBillingIssueDetailView> {
  const registry = options.registry ?? defaultMarketplaceProviderRegistry;
  const withHistory = await getReconciliationIssueWithHistory(conn, tenant, issueId);
  if (!withHistory) {
    throw new MarketplaceOperationsError(
      'issue_not_found',
      `Reconciliation issue "${issueId}" was not found.`,
      404
    );
  }

  const [maps, drafts, bindings] = await Promise.all([
    loadTenantDisplayMaps(conn, tenant, registry),
    loadTenantDraftInvoices(conn, tenant),
    listContractItemBindings(conn, tenant, {
      clientId: withHistory.issue.client_id,
    }),
  ]);

  const bindingById = new Map<string, MarketplaceContractItemBindingWithClientRow>();
  for (const b of bindings) {
    bindingById.set(b.binding_id, b);
  }

  const periodStartIso = toIsoStringOrNull(withHistory.issue.period_start) ?? '';
  const periodEndIso = toIsoStringOrNull(withHistory.issue.period_end) ?? '';
  const liveQuantitiesByKey = new Map<
    string,
    {
      procured: string | null;
      assigned: string | null;
      contracted: string | null;
      billed: string | null;
      currencyCode: string | null;
      unitCost: string | null;
      sellUnitRateMinorUnits: number | null;
    }
  >();
  const expectedVariances: MarketplaceExpectedVarianceView[] = [];

  if (periodStartIso && periodEndIso) {
    try {
      const contract = maps.contractInfo.get(withHistory.issue.client_contract_id);
      const rec = await reconcileContractItemBindingForPeriod(conn, tenant, {
        bindingId: withHistory.issue.binding_id,
        periodStart: periodStartIso,
        periodEnd: periodEndIso,
        asOfNow: options.asOfNow,
        targetCurrencyCode: contract?.currencyCode ?? undefined,
      });
      liveQuantitiesByKey.set(
        `${withHistory.issue.binding_id}::${periodStartIso}::${periodEndIso}`,
        {
          procured: rec.procuredQuantity ?? null,
          assigned: rec.assignedQuantity ?? rec.poolTotalAssignedQuantity ?? null,
          contracted: rec.contractedQuantity ?? null,
          billed: rec.billedQuantity ?? null,
          currencyCode: rec.lastGoodEvidence.price?.currencyCode ?? null,
          unitCost: rec.lastGoodEvidence.price?.unitCost ?? null,
          sellUnitRateMinorUnits: rec.lastGoodEvidence.price?.sellUnitRateMinorUnits ?? null,
        }
      );

      for (const ev of rec.expectedVariances) {
        const service = maps.serviceInfo.get(rec.serviceId);
        expectedVariances.push({
          bindingId: rec.bindingId,
          clientName: maps.clientNames.get(rec.clientId) ?? 'Client',
          contractName: contract?.contractName ?? 'Client Contract',
          serviceName: service?.serviceName ?? 'Product',
          periodStart: rec.periodStart,
          periodEnd: rec.periodEnd,
          code: ev.code,
          category: ev.category,
          message: ev.message,
          procuredQuantity: rec.procuredQuantity ?? null,
          assignedQuantity: rec.poolTotalAssignedQuantity ?? rec.assignedQuantity ?? null,
          poolResidualQuantity: rec.poolResidualQuantity ?? null,
          contractedQuantity: rec.contractedQuantity ?? null,
          billedQuantity: rec.billedQuantity ?? null,
          unitOfMeasure: rec.unitOfMeasure,
          contractHref: buildClientContractHref(rec.clientContractId, rec.contractLineId),
        });
      }
    } catch {
      // Best-effort live comparison enrichment
    }
  }

  const historyCountByIssueId = new Map([[issueId, withHistory.history.length]]);
  const issue = enrichIssueRow(
    withHistory.issue,
    maps,
    drafts,
    bindingById,
    historyCountByIssueId,
    liveQuantitiesByKey
  );

  const history: MarketplaceIssueHistoryEntryView[] = withHistory.history.map(
    (h: MarketplaceReconciliationIssueHistoryRow) => ({
      historyId: h.history_id,
      sequenceNumber: h.sequence_number,
      eventType: h.event_type,
      fromStatus: h.from_status,
      toStatus: h.to_status,
      actor: h.actor,
      reason: h.reason,
      resolutionKind: h.resolution_kind,
      evidenceRefs: Array.isArray(h.evidence_refs) ? h.evidence_refs : [],
      occurredAt: toIsoStringOrNull(h.occurred_at) ?? '',
    })
  );

  return {
    issue,
    history,
    expectedVariances,
  };
}

export async function acknowledgeMarketplaceBillingIssue(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: { issueId: string; actor: string; reason: string }
): Promise<OperatorIssueTransitionResult> {
  return acknowledgeReconciliationIssue(conn, tenant, {
    issueId: input.issueId,
    actor: input.actor,
    reason: input.reason,
  });
}

export async function resolveMarketplaceBillingIssue(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: { issueId: string; actor: string; reason: string }
): Promise<OperatorIssueTransitionResult> {
  return resolveReconciliationIssue(conn, tenant, {
    issueId: input.issueId,
    actor: input.actor,
    reason: input.reason,
  });
}

export async function retryMarketplaceBillingIssue(
  conn: Knex,
  tenant: string,
  input: {
    issueId: string;
    actor: string;
    retrySource?: boolean;
  },
  options: {
    registry?: MarketplaceProviderRegistry;
    resolveSecret?: MarketplaceSecretResolver;
    runReader?: typeof runMarketplaceReader;
    now?: () => Date;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<{
  readonly ingestionResult: MarketplaceReaderRunResult | null;
  readonly reconciliationSync: SyncReconciliationIssuesResult;
}> {
  const issue = await getReconciliationIssue(conn, tenant, input.issueId);
  if (!issue) {
    throw new MarketplaceOperationsError(
      'issue_not_found',
      `Reconciliation issue "${input.issueId}" was not found.`,
      404
    );
  }

  let ingestionResult: MarketplaceReaderRunResult | null = null;
  const registry = options.registry ?? defaultMarketplaceProviderRegistry;
  if (input.retrySource !== false && issue.connection_id && issue.source_id) {
    const connection = await getMarketplaceConnection(conn, tenant, issue.connection_id);
    if (
      connection &&
      connection.status !== 'disabled' &&
      registry.getProvider(connection.provider_key)
    ) {
      const source = await getMarketplaceSource(
        conn,
        tenant,
        issue.connection_id,
        issue.source_id
      );
      if (source && source.status !== 'disabled') {
        const retried = await retryMarketplaceSourceIngestion(
          conn,
          tenant,
          {
            connectionId: issue.connection_id,
            sourceId: issue.source_id,
            actor: input.actor,
          },
          options
        );
        ingestionResult = retried.runResult;
      }
    }
  }

  const periodStart = toIsoStringOrNull(issue.period_start);
  const periodEnd = toIsoStringOrNull(issue.period_end);
  if (!periodStart || !periodEnd) {
    throw new MarketplaceOperationsError(
      'invalid_input',
      'Issue is missing periodStart/periodEnd for reconciliation retry.'
    );
  }

  const reconciliationSync = await syncReconciliationIssuesForBinding(conn, tenant, {
    bindingId: issue.binding_id,
    periodStart,
    periodEnd,
    asOfNow: options.now?.(),
    actor: input.actor,
    resolutionKind: 'reconciliation_cleared',
    resolutionReason: 'Actionable variance cleared after operator retry.',
  });

  return {
    ingestionResult,
    reconciliationSync,
  };
}

export async function mapAndReEvaluateMarketplaceIssue(
  conn: Knex,
  tenant: string,
  input: MapAndReEvaluateInput,
  options: { asOfNow?: Date | string } = {}
): Promise<MapAndReEvaluateResult> {
  const actor = input.actor?.trim();
  if (!actor) {
    throw new MarketplaceOperationsError('invalid_input', 'actor is required.');
  }

  let resolvedReview: MarketplaceMappingReviewRow | undefined;
  let updatedOffer: MarketplaceSupplierOfferRow | undefined;
  let updatedSubjectMapping: MarketplaceSubjectMappingRow | undefined;
  let repairTarget: MappingRepairTarget | null = null;
  let replayedObservationsCount = 0;

  if (input.mode === 'mapping_review') {
    if (!input.reviewId || !input.targetKind) {
      throw new MarketplaceOperationsError(
        'invalid_input',
        'reviewId and targetKind are required for mapping_review repair.'
      );
    }
    const resolved = await resolveMappingReview(conn, tenant, {
      reviewId: input.reviewId,
      targetKind: input.targetKind,
      targetId: input.targetId ?? null,
      resolvedBy: actor,
      resolutionNote: input.resolutionNote ?? null,
      vendorId: input.vendorId ?? null,
      unitOfMeasure: input.unitOfMeasure ?? null,
      billingTerm: input.billingTerm ?? null,
      commitmentTerm: input.commitmentTerm ?? null,
    });
    resolvedReview = resolved.review;
    updatedOffer = resolved.offer;
    updatedSubjectMapping = resolved.subjectMapping;

    if (input.replayObservations !== false) {
      if (resolved.offer) {
        const replayed = await replayRetainedObservationsForMappedSubject(conn, tenant, {
          subjectKind: 'offer',
          mappingId: resolved.offer.supplier_offer_id,
        });
        replayedObservationsCount = replayed.replayedObservationIds.length;
      } else if (resolved.subjectMapping) {
        const replayed = await replayRetainedObservationsForMappedSubject(conn, tenant, {
          subjectKind: resolved.subjectMapping.subject_family,
          mappingId: resolved.subjectMapping.subject_mapping_id,
        });
        replayedObservationsCount = replayed.replayedObservationIds.length;
      }
    }

    if (resolved.subjectMapping) {
      repairTarget = {
        kind: 'subject_mapping',
        subjectMappingId: resolved.subjectMapping.subject_mapping_id,
      };
    } else if (resolved.offer) {
      repairTarget = {
        kind: 'supplier_offer',
        supplierOfferId: resolved.offer.supplier_offer_id,
      };
    } else {
      repairTarget = {
        kind: 'mapping_review',
        reviewId: resolved.review.review_id,
      };
    }
  } else if (input.mode === 'subject_mapping') {
    if (!input.connectionId || !input.externalIdentityId || !input.subjectKind) {
      throw new MarketplaceOperationsError(
        'invalid_input',
        'connectionId, externalIdentityId, and subjectKind are required for subject_mapping repair.'
      );
    }
    if (input.subjectKind === 'subscription_term') {
      updatedSubjectMapping = await upsertSubscriptionMapping(conn, tenant, {
        connectionId: input.connectionId,
        externalIdentityId: input.externalIdentityId,
        serviceId: input.serviceId ?? null,
        supplierOfferId: input.supplierOfferId ?? null,
        unitOfMeasure: input.unitOfMeasure ?? null,
        billingTerm: input.billingTerm ?? null,
        commitmentTerm: input.commitmentTerm ?? null,
        mappingStatus: 'mapped',
        resolvedBy: actor,
        resolutionNote: input.resolutionNote ?? null,
      });
    } else {
      if (!input.serviceId) {
        throw new MarketplaceOperationsError(
          'invalid_input',
          'serviceId is required for pool subject_mapping repair.'
        );
      }
      updatedSubjectMapping = await upsertPoolMapping(conn, tenant, {
        connectionId: input.connectionId,
        externalIdentityId: input.externalIdentityId,
        serviceId: input.serviceId,
        unitOfMeasure: input.unitOfMeasure ?? null,
        billingTerm: input.billingTerm ?? null,
        commitmentTerm: input.commitmentTerm ?? null,
        mappingStatus: 'mapped',
        resolvedBy: actor,
        resolutionNote: input.resolutionNote ?? null,
      });
    }
    if (input.replayObservations !== false) {
      const replayed = await replayRetainedObservationsForMappedSubject(conn, tenant, {
        subjectKind: updatedSubjectMapping.subject_family,
        mappingId: updatedSubjectMapping.subject_mapping_id,
      });
      replayedObservationsCount = replayed.replayedObservationIds.length;
    }
    repairTarget = {
      kind: 'subject_mapping',
      subjectMappingId: updatedSubjectMapping.subject_mapping_id,
    };
  } else if (input.mode === 'supplier_offer') {
    if (!input.supplierOfferId || !input.serviceId) {
      throw new MarketplaceOperationsError(
        'invalid_input',
        'supplierOfferId and serviceId are required for supplier_offer repair.'
      );
    }
    updatedOffer = await mapSupplierOfferToProduct(conn, tenant, {
      supplierOfferId: input.supplierOfferId,
      serviceId: input.serviceId,
      vendorId: input.vendorId ?? null,
      resolvedBy: actor,
      resolutionNote: input.resolutionNote ?? null,
    });
    if (input.replayObservations !== false) {
      const replayed = await replayRetainedObservationsForMappedSubject(conn, tenant, {
        subjectKind: 'offer',
        mappingId: updatedOffer.supplier_offer_id,
      });
      replayedObservationsCount = replayed.replayedObservationIds.length;
    }
    repairTarget = {
      kind: 'supplier_offer',
      supplierOfferId: updatedOffer.supplier_offer_id,
    };
  } else {
    throw new MarketplaceOperationsError(
      'invalid_input',
      `Unsupported map repair mode "${String(input.mode)}".`
    );
  }

  let reEvaluation: MappingRepairReEvaluationResult | null = null;
  if (repairTarget) {
    // Resolve evaluation period(s): prefer explicit periodStart/periodEnd; otherwise
    // resolve affected bindings via findAffectedBindingsForMappingRepair across
    // open/acknowledged issue windows so unmapped offers (whose open
    // missing_price_evidence issue has supplier_offer_id = NULL) and multi-period
    // open issues are all re-evaluated on their actual billing periods.
    const periodsToEvaluate: Array<{ periodStart: string; periodEnd: string }> = [];

    if (input.periodStart && input.periodEnd) {
      periodsToEvaluate.push({
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
      });
    } else {
      const openIssues = await listReconciliationIssues(conn, tenant, {
        statuses: ['open', 'acknowledged'],
      });

      const issuesByPeriodKey = new Map<
        string,
        { periodStart: string; periodEnd: string; issues: MarketplaceReconciliationIssueRow[] }
      >();
      for (const issue of openIssues) {
        const pStart = toIsoStringOrNull(issue.period_start);
        const pEnd = toIsoStringOrNull(issue.period_end);
        if (!pStart || !pEnd) continue;
        const key = `${pStart}::${pEnd}`;
        const existing = issuesByPeriodKey.get(key);
        if (existing) {
          existing.issues.push(issue);
        } else {
          issuesByPeriodKey.set(key, {
            periodStart: pStart,
            periodEnd: pEnd,
            issues: [issue],
          });
        }
      }

      for (const entry of issuesByPeriodKey.values()) {
        const affectedBindings = await findAffectedBindingsForMappingRepair(conn, tenant, {
          target: repairTarget,
          periodStart: entry.periodStart,
          periodEnd: entry.periodEnd,
        });
        const affectedBindingIds = new Set(affectedBindings.map((b) => b.binding_id));

        const periodHasMatchingIssue = entry.issues.some((issue) => {
          if (affectedBindingIds.has(issue.binding_id)) return true;
          if (
            repairTarget.kind === 'subject_mapping' &&
            issue.subject_mapping_id === repairTarget.subjectMappingId
          ) {
            return true;
          }
          if (
            repairTarget.kind === 'supplier_offer' &&
            issue.supplier_offer_id === repairTarget.supplierOfferId
          ) {
            return true;
          }
          return false;
        });

        if (periodHasMatchingIssue) {
          periodsToEvaluate.push({
            periodStart: entry.periodStart,
            periodEnd: entry.periodEnd,
          });
        }
      }

      if (periodsToEvaluate.length === 0) {
        const nowDate = options.asOfNow ? new Date(options.asOfNow) : new Date();
        periodsToEvaluate.push({
          periodStart: new Date(
            Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1)
          ).toISOString(),
          periodEnd: new Date(
            Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, 1)
          ).toISOString(),
        });
      }
    }

    const reason =
      input.resolutionNote?.trim() ||
      'Mapping repaired from Billing Issue Queue; affected bindings re-evaluated.';

    const results: MappingRepairReEvaluationResult[] = [];
    for (const window of periodsToEvaluate) {
      const result = await reEvaluateAffectedBindingsAfterMappingRepair(conn, tenant, {
        target: repairTarget,
        periodStart: window.periodStart,
        periodEnd: window.periodEnd,
        asOfNow: options.asOfNow,
        actor,
        reason,
      });
      results.push(result);
    }

    if (results.length === 1) {
      reEvaluation = results[0];
    } else if (results.length > 1) {
      const uniqueBindingIds = Array.from(
        new Set(results.flatMap((r) => r.evaluatedBindingIds))
      ).sort((a, b) => a.localeCompare(b));
      reEvaluation = {
        tenant,
        target: repairTarget,
        periodStart: results[0].periodStart,
        periodEnd: results[results.length - 1].periodEnd,
        evaluatedBindingIds: uniqueBindingIds,
        bindingResults: results.flatMap((r) => r.bindingResults),
        openedIssues: results.flatMap((r) => r.openedIssues),
        reopenedIssues: results.flatMap((r) => r.reopenedIssues),
        refreshedIssues: results.flatMap((r) => r.refreshedIssues),
        resolvedIssues: results.flatMap((r) => r.resolvedIssues),
        openedTransitions: results.flatMap((r) => r.openedTransitions),
        committedOccurrences: results.flatMap((r) => r.committedOccurrences),
      };
    }
  }

  return {
    mode: input.mode,
    ...(resolvedReview ? { resolvedReview } : {}),
    ...(updatedOffer ? { updatedOffer } : {}),
    ...(updatedSubjectMapping ? { updatedSubjectMapping } : {}),
    replayedObservationsCount,
    reEvaluation,
  };
}
