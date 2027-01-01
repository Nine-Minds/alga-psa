/**
 * Community Edition inert stub for marketplace operations & billing issue queue
 * (plan pl-1c2265e9, slice S16, F032 & F035).
 *
 * Imports nothing from `ee/`. Reads return empty/inert snapshots; mutations
 * throw `MarketplaceOperationsError('edition_unavailable', ...)`.
 */
import type {
  MarketplaceCompleteness,
  MarketplaceConnectionStatus,
  MarketplaceEntityFamily,
  MarketplaceFeedMode,
  MarketplaceProviderCapabilities,
  MarketplaceReaderKind,
  MarketplaceRemovalSemantics,
  MarketplaceSourceStatus,
  MarketplaceValueStatus,
} from './contracts';
import type { MarketplaceScopeHealth } from './coverageTemporal';
import type {
  MarketplaceResolvedTargetKind,
  MarketplaceReviewStatus,
  MarketplaceReviewSubjectKind,
} from './catalogMappingContracts';
import type {
  MarketplaceLastGoodEvidence,
  MarketplaceQuantityAuthority,
} from './contractBindingContracts';
import type {
  MarketplaceReconciliationIssueCode,
  MarketplaceReconciliationIssueScope,
  MarketplaceReconciliationIssueSeverity,
  MarketplaceReconciliationIssueStatus,
} from './reconciliationIssueContracts';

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
    statusCode = 403
  ) {
    super(message);
    this.name = 'MarketplaceOperationsError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function editionUnavailable(operation: string): never {
  throw new MarketplaceOperationsError(
    'edition_unavailable',
    `${operation} requires Alga PSA Enterprise Edition.`,
    403
  );
}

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
    readonly status: string;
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
  readonly runs: readonly Record<string, unknown>[];
  readonly selectedRunId: string | null;
  readonly stagedPages: readonly MarketplaceStagedPageView[];
  readonly rowRejections: readonly MarketplaceRowRejectionView[];
  readonly recentObservations: readonly MarketplaceObservationInspectionView[];
  readonly affectedBindings: readonly MarketplaceAffectedBindingView[];
}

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

export function sanitizeCredentialSecretRefsInput(): Record<string, string> {
  return {};
}

export function buildMarketplaceSourceEvidenceHref(): string | null {
  return null;
}

export function buildClientContractHref(clientContractId: string): string {
  return `/msp/billing?tab=client-contracts&clientContractId=${encodeURIComponent(clientContractId)}`;
}

export function buildDraftInvoiceHref(invoiceId: string): string {
  return `/msp/billing?tab=invoicing&subtab=drafts&invoiceId=${encodeURIComponent(invoiceId)}`;
}

export function findMatchingDraftInvoices(): MarketplaceAffectedDraftInvoiceView[] {
  return [];
}

export async function listMarketplaceSyncHealthOverview(): Promise<MarketplaceSyncHealthOverview> {
  return {
    providers: [],
    connections: [],
    summary: {
      registeredProviders: 0,
      totalConnections: 0,
      activeConnections: 0,
      totalSources: 0,
      staleSources: 0,
      failingSources: 0,
      totalAffectedBindings: 0,
      openIssues: 0,
      openReviews: 0,
    },
  };
}

export async function createMarketplaceConnectionAndSources(): Promise<never> {
  return editionUnavailable('createMarketplaceConnectionAndSources');
}

export async function updateMarketplaceConnectionConfig(): Promise<never> {
  return editionUnavailable('updateMarketplaceConnectionConfig');
}

export async function createMarketplaceSourceForConnection(): Promise<never> {
  return editionUnavailable('createMarketplaceSourceForConnection');
}

export async function updateMarketplaceSourceStatus(): Promise<never> {
  return editionUnavailable('updateMarketplaceSourceStatus');
}

export async function inspectMarketplaceSourceRun(): Promise<never> {
  return editionUnavailable('inspectMarketplaceSourceRun');
}

export async function retryMarketplaceSourceIngestion(): Promise<never> {
  return editionUnavailable('retryMarketplaceSourceIngestion');
}

export async function listMarketplaceBillingIssueQueue(): Promise<MarketplaceBillingIssueQueueView> {
  return {
    issues: [],
    mappingReviews: [],
    expectedVariances: [],
    lookupOptions: {
      products: [],
      supplierOffers: [],
      clients: [],
    },
    summary: {
      openIssuesCount: 0,
      acknowledgedIssuesCount: 0,
      resolvedIssuesCount: 0,
      blockingHoldsCount: 0,
      openMappingReviewsCount: 0,
      expectedVariancesCount: 0,
    },
  };
}

export async function getMarketplaceBillingIssueDetail(): Promise<never> {
  return editionUnavailable('getMarketplaceBillingIssueDetail');
}

export async function acknowledgeMarketplaceBillingIssue(): Promise<never> {
  return editionUnavailable('acknowledgeMarketplaceBillingIssue');
}

export async function resolveMarketplaceBillingIssue(): Promise<never> {
  return editionUnavailable('resolveMarketplaceBillingIssue');
}

export async function retryMarketplaceBillingIssue(): Promise<never> {
  return editionUnavailable('retryMarketplaceBillingIssue');
}

export async function mapAndReEvaluateMarketplaceIssue(): Promise<never> {
  return editionUnavailable('mapAndReEvaluateMarketplaceIssue');
}
