/**
 * Independently implemented marketplace fixture adapter for conformance
 * verification and adapter-author reference (plan pl-1c2265e9, slice S19,
 * feature F037, test T019).
 *
 * Contract invariants:
 *   - Uses only documented public exports from `@ee/lib/integrations/marketplace`.
 *   - Does NOT import or reuse `fixtures.ts`.
 *   - Contains zero vendor credentials, zero network I/O, and zero imports from
 *     Billing, Products, Workflows, or Invoice modules.
 *   - Never auto-registers into `defaultMarketplaceProviderRegistry`.
 */
import {
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  MarketplaceReaderError,
  computeMarketplaceContentFingerprint,
  normalizeExactDecimal,
  type MarketplaceAssignmentRecord,
  type MarketplaceCredentialRequirement,
  type MarketplaceMeasureDescriptor,
  type MarketplaceNormalizedRecord,
  type MarketplaceOfferRecord,
  type MarketplacePoolRecord,
  type MarketplaceProviderRegistration,
  type MarketplaceReader,
  type MarketplaceReaderRequest,
  type MarketplaceReaderResponse,
  type MarketplaceStatementRecord,
  type MarketplaceStreamDescriptor,
  type MarketplaceSubscriptionTermRecord,
} from '@ee/lib/integrations/marketplace';

export const INDEPENDENT_PROCUREMENT_PROVIDER_KEY = 'example-procurement-adapter' as const;
export const INDEPENDENT_CONSUMPTION_PROVIDER_KEY = 'example-consumption-adapter' as const;
export const INDEPENDENT_COMBINED_PROVIDER_KEY = 'example-combined-adapter' as const;

export const INDEPENDENT_PROCUREMENT_SNAPSHOT_STREAM = 'catalog-offers-and-terms' as const;
export const INDEPENDENT_PROCUREMENT_DELTA_STREAM = 'billing-statements-delta' as const;
export const INDEPENDENT_CONSUMPTION_SNAPSHOT_STREAM = 'entitlement-pools-and-usage' as const;
export const INDEPENDENT_CONSUMPTION_DELTA_STREAM = 'assignment-changes-delta' as const;

export interface IndependentAdapterOptions {
  readonly providerKey?: string;
  readonly displayName?: string;
  readonly observedAt?: string;
}

const DEFAULT_OBSERVED_AT = '2026-12-15T12:00:00.000Z';
const DEFAULT_WINDOW_START = '2026-12-01T00:00:00.000Z';
const DEFAULT_WINDOW_END = '2027-01-01T00:00:00.000Z';

const PROCUREMENT_CREDENTIALS: readonly MarketplaceCredentialRequirement[] = Object.freeze([
  Object.freeze({
    key: 'supplier_api_token',
    label: 'Supplier API Token',
    required: true,
    storageMode: 'tenant_secret_ref' as const,
    secretKind: 'bearer_token' as const,
    description: 'Tenant-scoped secret reference used to authenticate supplier procurement reads.',
  }),
]);

const CONSUMPTION_CREDENTIALS: readonly MarketplaceCredentialRequirement[] = Object.freeze([
  Object.freeze({
    key: 'directory_client_secret',
    label: 'Directory Client Secret',
    required: true,
    storageMode: 'tenant_secret_ref' as const,
    secretKind: 'oauth_client_secret' as const,
    description: 'Tenant-scoped secret reference used to authenticate consumption and assignment reads.',
  }),
]);

const PROCUREMENT_MEASURES: readonly MarketplaceMeasureDescriptor[] = Object.freeze([
  Object.freeze({
    measure: 'supplier_unit_cost',
    displayName: 'Supplier Wholesale Unit Cost',
    entityFamilies: Object.freeze(['offer'] as const),
    valueType: 'monetary_amount' as const,
    supportedUnits: Object.freeze(['seat_month'] as const),
    currencyRequirement: 'required' as const,
    description: 'Wholesale recurring cost per seat-month published on a vendor offer.',
  }),
  Object.freeze({
    measure: 'committed_seats',
    displayName: 'Committed Subscription Seats',
    entityFamilies: Object.freeze(['subscription_term'] as const),
    valueType: 'integer_seat' as const,
    supportedUnits: Object.freeze(['seat'] as const),
    currencyRequirement: 'none' as const,
    description: 'Integer seat count funded by an active procurement subscription term.',
  }),
  Object.freeze({
    measure: 'statement_charge',
    displayName: 'Supplier Statement Charge',
    entityFamilies: Object.freeze(['statement'] as const),
    valueType: 'monetary_amount' as const,
    supportedUnits: Object.freeze(['seat_month'] as const),
    currencyRequirement: 'required' as const,
    description: 'Dated supplier statement charge covering a billing period.',
  }),
]);

const CONSUMPTION_MEASURES: readonly MarketplaceMeasureDescriptor[] = Object.freeze([
  Object.freeze({
    measure: 'pool_assigned_seats',
    displayName: 'Pool & Assignment Seat Balance',
    entityFamilies: Object.freeze(['pool', 'assignment'] as const),
    valueType: 'integer_seat' as const,
    supportedUnits: Object.freeze(['seat'] as const),
    currencyRequirement: 'none' as const,
    description: 'Integer seat count active at pool or client-assignment scope.',
  }),
  Object.freeze({
    measure: 'metered_storage_usage',
    displayName: 'Metered Storage Consumption',
    entityFamilies: Object.freeze(['assignment'] as const),
    valueType: 'fractional_usage' as const,
    supportedUnits: Object.freeze(['gb_month'] as const),
    currencyRequirement: 'none' as const,
    description: 'Fractional metered storage usage over a half-open effective interval.',
  }),
]);

const PROCUREMENT_STREAMS: readonly MarketplaceStreamDescriptor[] = Object.freeze([
  Object.freeze({
    streamKey: INDEPENDENT_PROCUREMENT_SNAPSHOT_STREAM,
    readerKind: 'procurement' as const,
    displayName: 'Offers and Subscription Terms (Snapshot)',
    entityFamilies: Object.freeze(['offer', 'subscription_term'] as const),
    feedModes: Object.freeze(['snapshot'] as const),
    removalSemantics: 'complete_snapshot_absence' as const,
    measures: Object.freeze(['supplier_unit_cost', 'committed_seats'] as const),
    description: 'Authoritative snapshot of active supplier offers and committed subscription terms.',
  }),
  Object.freeze({
    streamKey: INDEPENDENT_PROCUREMENT_DELTA_STREAM,
    readerKind: 'procurement' as const,
    displayName: 'Supplier Billing Statements (Delta)',
    entityFamilies: Object.freeze(['statement'] as const),
    feedModes: Object.freeze(['delta'] as const),
    removalSemantics: 'explicit_event' as const,
    measures: Object.freeze(['statement_charge'] as const),
    description: 'Incremental feed of supplier billing statement observations.',
  }),
]);

const CONSUMPTION_STREAMS: readonly MarketplaceStreamDescriptor[] = Object.freeze([
  Object.freeze({
    streamKey: INDEPENDENT_CONSUMPTION_SNAPSHOT_STREAM,
    readerKind: 'consumption' as const,
    displayName: 'Entitlement Pools and Usage (Snapshot)',
    entityFamilies: Object.freeze(['pool', 'assignment'] as const),
    feedModes: Object.freeze(['snapshot'] as const),
    removalSemantics: 'complete_snapshot_absence' as const,
    measures: Object.freeze(['pool_assigned_seats', 'metered_storage_usage'] as const),
    description: 'Authoritative snapshot of entitlement pool balances, seat assignments, and metered storage.',
  }),
  Object.freeze({
    streamKey: INDEPENDENT_CONSUMPTION_DELTA_STREAM,
    readerKind: 'consumption' as const,
    displayName: 'Assignment Change Events (Delta)',
    entityFamilies: Object.freeze(['assignment'] as const),
    feedModes: Object.freeze(['delta'] as const),
    removalSemantics: 'explicit_event' as const,
    measures: Object.freeze(['pool_assigned_seats'] as const),
    description: 'Explicit delta events for seat assignment updates, zero balances, and removals.',
  }),
]);

function withFingerprint<T extends MarketplaceNormalizedRecord>(
  draft: Omit<T, 'contentFingerprint'>
): T {
  const contentFingerprint = computeMarketplaceContentFingerprint(draft);
  return Object.freeze({
    ...draft,
    contentFingerprint,
  }) as T;
}

function parseOffsetCursor(checkpoint: string | null): number {
  if (checkpoint === null) {
    return 0;
  }
  const match = /^offset:(\d+)$/.exec(checkpoint);
  if (!match) {
    throw new MarketplaceReaderError({
      code: 'retryable',
      message: `Unrecognized checkpoint cursor "${checkpoint}"; reset or retry stream.`,
      causeCode: 'invalid_cursor',
    });
  }
  return Number.parseInt(match[1], 10);
}

function paginateRecords(
  allRecords: readonly MarketplaceNormalizedRecord[],
  request: MarketplaceReaderRequest,
  mode: 'snapshot' | 'delta'
): MarketplaceReaderResponse {
  const startOffset = parseOffsetCursor(request.checkpoint);
  const boundedPageSize = Math.max(1, request.pageSize);
  const pageRecords = allRecords.slice(startOffset, startOffset + boundedPageSize);
  const nextOffset = startOffset + pageRecords.length;
  const hasMore = nextOffset < allRecords.length;

  return {
    records: pageRecords,
    nextCheckpoint: hasMore ? `offset:${nextOffset}` : null,
    coverage: {
      accountScope: request.accountScope,
      providerNamespace: request.providerNamespace,
      streamKey: request.streamKey,
      windowStart: DEFAULT_WINDOW_START,
      windowEnd: DEFAULT_WINDOW_END,
      authoritative: true,
    },
    mode,
    completeness: hasMore ? 'partial' : 'complete',
    rowRejections: [],
  };
}

function buildProcurementSnapshotRecords(
  accountScope: string,
  providerNamespace: string,
  observedAt: string
): readonly MarketplaceNormalizedRecord[] {
  const monthlyOffer = withFingerprint<MarketplaceOfferRecord>({
    entityFamily: 'offer',
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'offer',
      externalId: 'offer-suite-monthly-v1',
      displayName: 'Productivity Suite (Monthly Commitment)',
    },
    measure: 'supplier_unit_cost',
    unit: 'seat_month',
    quantityValue: null,
    unitAmount: normalizeExactDecimal('18.50'),
    totalAmount: null,
    currencyCode: 'USD',
    effective: {
      effectiveAt: '2026-12-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
    },
    observedAt,
    term: {
      billingTerm: 'monthly',
      commitmentTerm: 'monthly',
      renewalAt: '2027-01-01T00:00:00.000Z',
      cancellationDeadlineAt: '2026-12-25T00:00:00.000Z',
    },
    sourceEvidenceRef: `${accountScope}:offer:offer-suite-monthly-v1:rev1`,
    sourceRevision: 'rev-2026-12-01',
    valueStatus: 'present',
    vendorSku: 'PROD-SUITE-M1',
    offerName: 'Productivity Suite Monthly',
  });

  const annualOffer = withFingerprint<MarketplaceOfferRecord>({
    entityFamily: 'offer',
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'offer',
      externalId: 'offer-suite-annual-v1',
      displayName: 'Productivity Suite (Annual Commitment)',
    },
    measure: 'supplier_unit_cost',
    unit: 'seat_month',
    quantityValue: null,
    unitAmount: normalizeExactDecimal('15.75'),
    totalAmount: null,
    currencyCode: 'USD',
    effective: {
      effectiveAt: '2026-12-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
    },
    observedAt,
    term: {
      billingTerm: 'monthly',
      commitmentTerm: 'annual',
      renewalAt: '2027-12-01T00:00:00.000Z',
      cancellationDeadlineAt: '2027-11-15T00:00:00.000Z',
    },
    sourceEvidenceRef: `${accountScope}:offer:offer-suite-annual-v1:rev1`,
    sourceRevision: 'rev-2026-12-01',
    valueStatus: 'present',
    vendorSku: 'PROD-SUITE-A1',
    offerName: 'Productivity Suite Annual',
  });

  const subscriptionTerm = withFingerprint<MarketplaceSubscriptionTermRecord>({
    entityFamily: 'subscription_term',
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'subscription_term',
      externalId: 'sub-term-primary-40',
      displayName: 'Primary Suite Subscription (40 seats)',
      externalParentId: 'offer-suite-annual-v1',
    },
    measure: 'committed_seats',
    unit: 'seat',
    quantityValue: normalizeExactDecimal('40', { requireInteger: true }),
    unitAmount: null,
    totalAmount: null,
    currencyCode: null,
    effective: {
      effectiveStart: '2026-12-01T00:00:00.000Z',
      effectiveEnd: '2027-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
    },
    observedAt,
    term: {
      billingTerm: 'monthly',
      commitmentTerm: 'annual',
      renewalAt: '2027-12-01T00:00:00.000Z',
      cancellationDeadlineAt: '2027-11-15T00:00:00.000Z',
    },
    sourceEvidenceRef: `${accountScope}:sub:sub-term-primary-40:rev1`,
    sourceRevision: 'sub-rev-1',
    valueStatus: 'present',
    offerExternalId: 'offer-suite-annual-v1',
  });

  return [monthlyOffer, annualOffer, subscriptionTerm];
}

function buildProcurementDeltaRecords(
  accountScope: string,
  providerNamespace: string,
  observedAt: string
): readonly MarketplaceNormalizedRecord[] {
  const statementPrimary = withFingerprint<MarketplaceStatementRecord>({
    entityFamily: 'statement',
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'statement',
      externalId: 'stmt-2026-12-line-1',
      displayName: 'December 2026 Primary Suite Charge',
      externalParentId: 'sub-term-primary-40',
    },
    measure: 'statement_charge',
    unit: 'seat_month',
    quantityValue: normalizeExactDecimal('40', { requireInteger: true }),
    unitAmount: normalizeExactDecimal('15.75'),
    totalAmount: normalizeExactDecimal('630.00'),
    currencyCode: 'USD',
    effective: {
      effectiveStart: '2026-12-01T00:00:00.000Z',
      effectiveEnd: '2027-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
    },
    observedAt,
    sourceEvidenceRef: `${accountScope}:stmt:2026-12:line-1`,
    sourceRevision: 'stmt-2026-12-final',
    valueStatus: 'present',
    statementPeriodStart: '2026-12-01T00:00:00.000Z',
    statementPeriodEnd: '2027-01-01T00:00:00.000Z',
    isFinal: true,
  });

  const statementAdjustment = withFingerprint<MarketplaceStatementRecord>({
    entityFamily: 'statement',
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'statement',
      externalId: 'stmt-2026-12-line-2',
      displayName: 'December 2026 Mid-Cycle Seat Proration',
      externalParentId: 'sub-term-primary-40',
    },
    measure: 'statement_charge',
    unit: 'seat_month',
    quantityValue: normalizeExactDecimal('2', { requireInteger: true }),
    unitAmount: normalizeExactDecimal('7.875000'),
    totalAmount: normalizeExactDecimal('15.750000'),
    currencyCode: 'USD',
    effective: {
      effectiveStart: '2026-12-16T00:00:00.000Z',
      effectiveEnd: '2027-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
    },
    observedAt,
    sourceEvidenceRef: `${accountScope}:stmt:2026-12:line-2`,
    sourceRevision: 'stmt-2026-12-final',
    valueStatus: 'present',
    statementPeriodStart: '2026-12-01T00:00:00.000Z',
    statementPeriodEnd: '2027-01-01T00:00:00.000Z',
    isFinal: true,
  });

  return [statementPrimary, statementAdjustment];
}

function buildConsumptionSnapshotRecords(
  accountScope: string,
  providerNamespace: string,
  observedAt: string
): readonly MarketplaceNormalizedRecord[] {
  const poolRecord = withFingerprint<MarketplacePoolRecord>({
    entityFamily: 'pool',
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'pool',
      externalId: 'pool-suite-shared-01',
      displayName: 'Shared Productivity Suite Pool',
    },
    measure: 'pool_assigned_seats',
    unit: 'seat',
    quantityValue: normalizeExactDecimal('36', { requireInteger: true }),
    unitAmount: null,
    totalAmount: null,
    currencyCode: null,
    effective: {
      effectiveAt: '2026-12-15T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
    },
    observedAt,
    sourceEvidenceRef: `${accountScope}:pool:pool-suite-shared-01:snap1`,
    sourceRevision: null,
    valueStatus: 'present',
    productExternalId: 'PROD-SUITE-A1',
  });

  const activeSeatAssignment = withFingerprint<MarketplaceAssignmentRecord>({
    entityFamily: 'assignment',
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'assignment',
      externalId: 'assign-group-alpha-seats',
      displayName: 'Client Alpha Seat Allocation',
      externalParentId: 'pool-suite-shared-01',
    },
    measure: 'pool_assigned_seats',
    unit: 'seat',
    quantityValue: normalizeExactDecimal('24', { requireInteger: true }),
    unitAmount: null,
    totalAmount: null,
    currencyCode: null,
    effective: {
      effectiveAt: '2026-12-15T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
    },
    observedAt,
    sourceEvidenceRef: `${accountScope}:assign:group-alpha-seats:snap1`,
    sourceRevision: null,
    valueStatus: 'present',
    poolExternalId: 'pool-suite-shared-01',
    assigneeExternalId: 'partition-alpha',
  });

  const zeroSeatAssignment = withFingerprint<MarketplaceAssignmentRecord>({
    entityFamily: 'assignment',
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'assignment',
      externalId: 'assign-group-standby-seats',
      displayName: 'Standby Partition (Authoritative Zero)',
      externalParentId: 'pool-suite-shared-01',
    },
    measure: 'pool_assigned_seats',
    unit: 'seat',
    quantityValue: normalizeExactDecimal('0', { requireInteger: true }),
    unitAmount: null,
    totalAmount: null,
    currencyCode: null,
    effective: {
      effectiveAt: null,
      effectiveDateBasis: 'first_observed',
    },
    observedAt,
    sourceEvidenceRef: `${accountScope}:assign:group-standby-seats:snap1`,
    sourceRevision: null,
    valueStatus: 'explicit_zero',
    poolExternalId: 'pool-suite-shared-01',
    assigneeExternalId: 'partition-standby',
  });

  const meteredStorage = withFingerprint<MarketplaceAssignmentRecord>({
    entityFamily: 'assignment',
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'assignment',
      externalId: 'assign-group-alpha-storage',
      displayName: 'Client Alpha Archival Storage',
      externalParentId: 'pool-suite-shared-01',
    },
    measure: 'metered_storage_usage',
    unit: 'gb_month',
    quantityValue: normalizeExactDecimal('142.375000'),
    unitAmount: null,
    totalAmount: null,
    currencyCode: null,
    effective: {
      effectiveStart: '2026-12-01T00:00:00.000Z',
      effectiveEnd: '2027-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
    },
    observedAt,
    sourceEvidenceRef: `${accountScope}:usage:group-alpha-storage:snap1`,
    sourceRevision: null,
    valueStatus: 'present',
    poolExternalId: 'pool-suite-shared-01',
    assigneeExternalId: 'partition-alpha',
  });

  return [poolRecord, activeSeatAssignment, zeroSeatAssignment, meteredStorage];
}

function buildConsumptionDeltaRecords(
  accountScope: string,
  providerNamespace: string,
  observedAt: string
): readonly MarketplaceNormalizedRecord[] {
  const betaTransfer = withFingerprint<MarketplaceAssignmentRecord>({
    entityFamily: 'assignment',
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'assignment',
      externalId: 'assign-group-beta-seats',
      displayName: 'Client Beta Seat Allocation',
      externalParentId: 'pool-suite-shared-01',
    },
    measure: 'pool_assigned_seats',
    unit: 'seat',
    quantityValue: normalizeExactDecimal('12', { requireInteger: true }),
    unitAmount: null,
    totalAmount: null,
    currencyCode: null,
    effective: {
      effectiveAt: '2026-12-12T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
    },
    observedAt,
    sourceEvidenceRef: `${accountScope}:delta:group-beta-seats:evt1`,
    sourceRevision: 'evt-1001',
    valueStatus: 'present',
    poolExternalId: 'pool-suite-shared-01',
    assigneeExternalId: 'partition-beta',
  });

  const explicitRemoval = withFingerprint<MarketplaceAssignmentRecord>({
    entityFamily: 'assignment',
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'assignment',
      externalId: 'assign-group-retired-seats',
      displayName: 'Retired Partition Assignment',
      externalParentId: 'pool-suite-shared-01',
    },
    measure: 'pool_assigned_seats',
    unit: 'seat',
    quantityValue: null,
    unitAmount: null,
    totalAmount: null,
    currencyCode: null,
    effective: {
      effectiveAt: '2026-12-14T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
    },
    observedAt,
    sourceEvidenceRef: `${accountScope}:delta:group-retired-seats:evt2`,
    sourceRevision: 'evt-1002',
    valueStatus: 'removed',
    poolExternalId: 'pool-suite-shared-01',
    assigneeExternalId: 'partition-retired',
  });

  return [betaTransfer, explicitRemoval];
}

function createProcurementReader(observedAt: string): MarketplaceReader {
  return {
    kind: 'procurement',
    async readPage(request: MarketplaceReaderRequest): Promise<MarketplaceReaderResponse> {
      if (request.streamKey === INDEPENDENT_PROCUREMENT_SNAPSHOT_STREAM) {
        const records = buildProcurementSnapshotRecords(
          request.accountScope,
          request.providerNamespace,
          observedAt
        );
        return paginateRecords(records, request, 'snapshot');
      }
      if (request.streamKey === INDEPENDENT_PROCUREMENT_DELTA_STREAM) {
        const records = buildProcurementDeltaRecords(
          request.accountScope,
          request.providerNamespace,
          observedAt
        );
        return paginateRecords(records, request, 'delta');
      }
      throw new MarketplaceReaderError({
        code: 'unsupported_measure',
        message: `Unsupported procurement stream "${request.streamKey}".`,
        measure: 'unknown',
        streamKey: request.streamKey,
      });
    },
  };
}

function createConsumptionReader(observedAt: string): MarketplaceReader {
  return {
    kind: 'consumption',
    async readPage(request: MarketplaceReaderRequest): Promise<MarketplaceReaderResponse> {
      if (request.streamKey === INDEPENDENT_CONSUMPTION_SNAPSHOT_STREAM) {
        const records = buildConsumptionSnapshotRecords(
          request.accountScope,
          request.providerNamespace,
          observedAt
        );
        return paginateRecords(records, request, 'snapshot');
      }
      if (request.streamKey === INDEPENDENT_CONSUMPTION_DELTA_STREAM) {
        const records = buildConsumptionDeltaRecords(
          request.accountScope,
          request.providerNamespace,
          observedAt
        );
        return paginateRecords(records, request, 'delta');
      }
      throw new MarketplaceReaderError({
        code: 'unsupported_measure',
        message: `Unsupported consumption stream "${request.streamKey}".`,
        measure: 'unknown',
        streamKey: request.streamKey,
      });
    },
  };
}

export function createIndependentProcurementProvider(
  options: IndependentAdapterOptions = {}
): MarketplaceProviderRegistration {
  const observedAt = options.observedAt ?? DEFAULT_OBSERVED_AT;
  return {
    providerKey: options.providerKey ?? INDEPENDENT_PROCUREMENT_PROVIDER_KEY,
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: options.displayName ?? 'Example Independent Procurement Adapter',
    readerKinds: ['procurement'],
    feedModes: ['snapshot', 'delta'],
    removalSemantics: ['complete_snapshot_absence', 'explicit_event'],
    measures: PROCUREMENT_MEASURES,
    streams: PROCUREMENT_STREAMS,
    credentialRequirements: PROCUREMENT_CREDENTIALS,
    readers: {
      procurement: createProcurementReader(observedAt),
    },
  };
}

export function createIndependentConsumptionProvider(
  options: IndependentAdapterOptions = {}
): MarketplaceProviderRegistration {
  const observedAt = options.observedAt ?? DEFAULT_OBSERVED_AT;
  return {
    providerKey: options.providerKey ?? INDEPENDENT_CONSUMPTION_PROVIDER_KEY,
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: options.displayName ?? 'Example Independent Consumption Adapter',
    readerKinds: ['consumption'],
    feedModes: ['snapshot', 'delta'],
    removalSemantics: ['complete_snapshot_absence', 'explicit_event'],
    measures: CONSUMPTION_MEASURES,
    streams: CONSUMPTION_STREAMS,
    credentialRequirements: CONSUMPTION_CREDENTIALS,
    readers: {
      consumption: createConsumptionReader(observedAt),
    },
  };
}

export function createIndependentCombinedProvider(
  options: IndependentAdapterOptions = {}
): MarketplaceProviderRegistration {
  const observedAt = options.observedAt ?? DEFAULT_OBSERVED_AT;
  return {
    providerKey: options.providerKey ?? INDEPENDENT_COMBINED_PROVIDER_KEY,
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: options.displayName ?? 'Example Independent Combined Adapter',
    readerKinds: ['procurement', 'consumption'],
    feedModes: ['snapshot', 'delta'],
    removalSemantics: ['complete_snapshot_absence', 'explicit_event'],
    measures: [...PROCUREMENT_MEASURES, ...CONSUMPTION_MEASURES],
    streams: [...PROCUREMENT_STREAMS, ...CONSUMPTION_STREAMS],
    credentialRequirements: [...PROCUREMENT_CREDENTIALS, ...CONSUMPTION_CREDENTIALS],
    readers: {
      procurement: createProcurementReader(observedAt),
      consumption: createConsumptionReader(observedAt),
    },
  };
}

export const independentFixtureAdapters = Object.freeze({
  procurement: createIndependentProcurementProvider,
  consumption: createIndependentConsumptionProvider,
  combined: createIndependentCombinedProvider,
});

export default independentFixtureAdapters;
