/**
 * Deterministic procurement and consumption fixture readers for testing and
 * conformance validation (plan pl-1c2265e9, slice S2, feature F009).
 *
 * IMPORTANT INVARIANT (F004): This module NEVER auto-registers providers into
 * `defaultMarketplaceProviderRegistry`. Callers explicitly instantiate and
 * register fixture providers into an isolated or test registry.
 */
import {
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  MarketplaceReaderError,
  type MarketplaceAssignmentRecord,
  type MarketplaceCompleteness,
  type MarketplaceCredentialRequirement,
  type MarketplaceFeedMode,
  type MarketplaceMeasureDescriptor,
  type MarketplaceNormalizedRecord,
  type MarketplaceOfferRecord,
  type MarketplacePoolRecord,
  type MarketplaceProviderRegistration,
  type MarketplaceReader,
  type MarketplaceReaderErrorDetails,
  type MarketplaceReaderRequest,
  type MarketplaceReaderResponse,
  type MarketplaceRowRejection,
  type MarketplaceStatementRecord,
  type MarketplaceStreamDescriptor,
  type MarketplaceSubscriptionTermRecord,
} from './contracts';
import { computeMarketplaceContentFingerprint } from './fingerprint';

export const FIXTURE_PROCUREMENT_PROVIDER_KEY = 'fixture-procurement' as const;
export const FIXTURE_CONSUMPTION_PROVIDER_KEY = 'fixture-consumption' as const;
export const FIXTURE_COMBINED_PROVIDER_KEY = 'fixture-combined' as const;

export const FIXTURE_PROCUREMENT_SNAPSHOT_STREAM = 'procurement-snapshot' as const;
export const FIXTURE_PROCUREMENT_DELTA_STREAM = 'procurement-delta' as const;
export const FIXTURE_CONSUMPTION_SNAPSHOT_STREAM = 'consumption-snapshot' as const;
export const FIXTURE_CONSUMPTION_DELTA_STREAM = 'consumption-delta' as const;

export const FIXTURE_INITIAL_CHECKPOINT_KEY = '<initial>' as const;

export interface MarketplaceFixtureTransientFault {
  remaining: number;
  retryAfterMs?: number;
  message?: string;
  causeCode?: string;
}

export interface MarketplaceFixtureFaultConfig {
  /**
   * Transient retryable faults keyed by requested checkpoint (`'<initial>'` for
   * `null`, exact checkpoint string, or `'*'`). Mutates `remaining` as attempts fail.
   */
  transientFailuresByCheckpoint?: Record<string, MarketplaceFixtureTransientFault>;
  /**
   * Explicit contract errors thrown on matching requested checkpoint
   * (`'<initial>'`, exact checkpoint string, or `'*'`).
   */
  errorsByCheckpoint?: Record<string, MarketplaceReaderErrorDetails>;
  /**
   * Reader-emitted row rejections attached to matching requested checkpoint.
   */
  rowRejectionsByCheckpoint?: Record<string, readonly MarketplaceRowRejection[]>;
  /**
   * Extra (possibly invalid) records appended to the matching requested checkpoint
   * to test runner-side validation or undeclared measure rejection.
   */
  extraRecordsByCheckpoint?: Record<string, readonly MarketplaceNormalizedRecord[]>;
  /**
   * Override completeness for a specific checkpoint (or `'*'`).
   */
  completenessByCheckpoint?: Record<string, MarketplaceCompleteness>;
  /**
   * Override `coverage.authoritative` for a specific checkpoint (or `'*'`).
   */
  authoritativeByCheckpoint?: Record<string, boolean>;
  /**
   * Override `coverage.windowStart` / `coverage.windowEnd` for a specific checkpoint (or `'*'`).
   */
  windowByCheckpoint?: Record<
    string,
    { readonly windowStart?: string | null; readonly windowEnd?: string | null }
  >;
  /**
   * Optional spy/barrier invoked at the start of every `readPage` call.
   */
  onReadPage?: (request: MarketplaceReaderRequest, callIndex: number) => Promise<void> | void;
}

export interface CreateFixtureProviderOptions {
  readonly providerKey?: string;
  readonly displayName?: string;
  readonly observedAt?: string;
  readonly faults?: MarketplaceFixtureFaultConfig;
  readonly customRecordsByStream?: Readonly<Record<string, readonly MarketplaceNormalizedRecord[]>>;
  readonly getRecordsForStream?: (params: {
    streamKey: string;
    accountScope: string;
    providerNamespace: string;
    checkpoint: string | null;
  }) => readonly MarketplaceNormalizedRecord[] | undefined;
}

const PROCUREMENT_CREDENTIAL_REQUIREMENTS: readonly MarketplaceCredentialRequirement[] = Object.freeze([
  Object.freeze({
    key: 'distributor_api_key',
    label: 'Distributor API Key',
    required: true,
    storageMode: 'tenant_secret_ref' as const,
    secretKind: 'api_key' as const,
    description: 'Tenant-scoped secret reference for synthetic distributor procurement reads.',
  }),
]);

const CONSUMPTION_CREDENTIAL_REQUIREMENTS: readonly MarketplaceCredentialRequirement[] = Object.freeze([
  Object.freeze({
    key: 'directory_read_token',
    label: 'Directory Read Token',
    required: true,
    storageMode: 'tenant_secret_ref' as const,
    secretKind: 'bearer_token' as const,
    description: 'Tenant-scoped secret reference for synthetic consumption entitlement reads.',
  }),
]);

const PROCUREMENT_MEASURES: readonly MarketplaceMeasureDescriptor[] = Object.freeze([
  Object.freeze({
    measure: 'unit_wholesale_cost',
    displayName: 'Unit Wholesale Cost',
    entityFamilies: ['offer', 'statement'] as const,
    valueType: 'monetary_amount' as const,
    supportedUnits: ['seat_month', 'seat_year'] as const,
    currencyRequirement: 'required' as const,
    description: 'Supplier wholesale unit cost with explicit ISO-4217 currency.',
  }),
  Object.freeze({
    measure: 'purchased_seats',
    displayName: 'Purchased Seats',
    entityFamilies: ['subscription_term'] as const,
    valueType: 'integer_seat' as const,
    supportedUnits: ['seat'] as const,
    currencyRequirement: 'none' as const,
    description: 'Procured integer seat quantity under a distributor subscription term.',
  }),
  Object.freeze({
    measure: 'statement_charge',
    displayName: 'Statement Charge',
    entityFamilies: ['statement'] as const,
    valueType: 'monetary_amount' as const,
    supportedUnits: ['invoice_line'] as const,
    currencyRequirement: 'required' as const,
    description: 'Dated supplier statement charge over a half-open service period.',
  }),
]);

const CONSUMPTION_MEASURES: readonly MarketplaceMeasureDescriptor[] = Object.freeze([
  Object.freeze({
    measure: 'assigned_seats',
    displayName: 'Assigned Seats',
    entityFamilies: ['pool', 'assignment'] as const,
    valueType: 'integer_seat' as const,
    supportedUnits: ['seat'] as const,
    currencyRequirement: 'none' as const,
    description: 'Integer seats assigned in an entitlement pool or attributed assignment.',
  }),
  Object.freeze({
    measure: 'metered_storage',
    displayName: 'Metered Storage Usage',
    entityFamilies: ['assignment'] as const,
    valueType: 'fractional_usage' as const,
    supportedUnits: ['gb_month'] as const,
    currencyRequirement: 'none' as const,
    description: 'High-precision fractional metered storage consumption over an interval.',
  }),
]);

const PROCUREMENT_STREAMS: readonly MarketplaceStreamDescriptor[] = Object.freeze([
  Object.freeze({
    streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
    readerKind: 'procurement' as const,
    displayName: 'Fixture Procurement Snapshot',
    entityFamilies: ['offer', 'subscription_term', 'statement'] as const,
    feedModes: ['snapshot'] as const,
    removalSemantics: 'complete_snapshot_absence' as const,
    measures: ['unit_wholesale_cost', 'purchased_seats', 'statement_charge'] as const,
  }),
  Object.freeze({
    streamKey: FIXTURE_PROCUREMENT_DELTA_STREAM,
    readerKind: 'procurement' as const,
    displayName: 'Fixture Procurement Delta',
    entityFamilies: ['offer', 'subscription_term', 'statement'] as const,
    feedModes: ['delta'] as const,
    removalSemantics: 'explicit_event' as const,
    measures: ['unit_wholesale_cost', 'purchased_seats', 'statement_charge'] as const,
  }),
]);

const CONSUMPTION_STREAMS: readonly MarketplaceStreamDescriptor[] = Object.freeze([
  Object.freeze({
    streamKey: FIXTURE_CONSUMPTION_SNAPSHOT_STREAM,
    readerKind: 'consumption' as const,
    displayName: 'Fixture Consumption Snapshot',
    entityFamilies: ['pool', 'assignment'] as const,
    feedModes: ['snapshot'] as const,
    removalSemantics: 'complete_snapshot_absence' as const,
    measures: ['assigned_seats', 'metered_storage'] as const,
  }),
  Object.freeze({
    streamKey: FIXTURE_CONSUMPTION_DELTA_STREAM,
    readerKind: 'consumption' as const,
    displayName: 'Fixture Consumption Delta',
    entityFamilies: ['pool', 'assignment'] as const,
    feedModes: ['delta'] as const,
    removalSemantics: 'explicit_event' as const,
    measures: ['assigned_seats', 'metered_storage'] as const,
  }),
]);

function withFingerprint<T extends Omit<MarketplaceNormalizedRecord, 'contentFingerprint'>>(
  record: T
): T & { readonly contentFingerprint: string } {
  return {
    ...record,
    contentFingerprint: computeMarketplaceContentFingerprint(
      record as unknown as Parameters<typeof computeMarketplaceContentFingerprint>[0]
    ),
  };
}

function buildDefaultProcurementSnapshotRecords(
  accountScope: string,
  providerNamespace: string,
  observedAt: string
): readonly MarketplaceNormalizedRecord[] {
  const offerMonthly: MarketplaceOfferRecord = withFingerprint({
    entityFamily: 'offer' as const,
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'offer' as const,
      externalId: 'offer-m365-bp-monthly',
      displayName: 'Microsoft 365 Business Premium (Monthly)',
    },
    measure: 'unit_wholesale_cost',
    unit: 'seat_month',
    unitAmount: '80.000000',
    currencyCode: 'USD',
    effective: {
      effectiveAt: '2026-11-27T00:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
    },
    observedAt,
    term: {
      billingTerm: 'monthly',
      commitmentTerm: 'P1M',
      renewalAt: '2026-12-27T00:00:00.000Z',
      cancellationDeadlineAt: '2026-12-24T23:59:59.000Z',
    },
    sourceEvidenceRef: 'proc-snap:offer-monthly:v1',
    sourceRevision: 'proc-rev-1',
    valueStatus: 'present' as const,
    vendorSku: 'DIST-M365-BP-M',
    offerName: 'Microsoft 365 Business Premium (Monthly)',
  });

  const offerAnnual: MarketplaceOfferRecord = withFingerprint({
    entityFamily: 'offer' as const,
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'offer' as const,
      externalId: 'offer-m365-bp-annual',
      displayName: 'Microsoft 365 Business Premium (Annual Commit)',
    },
    measure: 'unit_wholesale_cost',
    unit: 'seat_month',
    unitAmount: '74.500000',
    currencyCode: 'USD',
    effective: {
      effectiveAt: '2026-11-27T00:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
    },
    observedAt,
    term: {
      billingTerm: 'monthly',
      commitmentTerm: 'P1Y',
      renewalAt: '2027-11-27T00:00:00.000Z',
      cancellationDeadlineAt: '2027-11-20T23:59:59.000Z',
    },
    sourceEvidenceRef: 'proc-snap:offer-annual:v1',
    sourceRevision: 'proc-rev-1',
    valueStatus: 'present' as const,
    vendorSku: 'DIST-M365-BP-A',
    offerName: 'Microsoft 365 Business Premium (Annual Commit)',
  });

  const subscriptionTerm: MarketplaceSubscriptionTermRecord = withFingerprint({
    entityFamily: 'subscription_term' as const,
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'subscription_term' as const,
      externalId: 'sub-m365-shared-pool-01',
      displayName: 'Shared M365 Pool Subscription #1',
      externalParentId: 'offer-m365-bp-monthly',
    },
    measure: 'purchased_seats',
    unit: 'seat',
    quantityValue: '40.000000',
    currencyCode: null,
    effective: {
      effectiveAt: '2026-11-27T00:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
    },
    observedAt,
    term: {
      billingTerm: 'monthly',
      commitmentTerm: 'P1Y',
      renewalAt: '2027-11-27T00:00:00.000Z',
      cancellationDeadlineAt: '2027-11-20T23:59:59.000Z',
    },
    sourceEvidenceRef: 'proc-snap:sub-01:v1',
    sourceRevision: 'proc-rev-1',
    valueStatus: 'present' as const,
    offerExternalId: 'offer-m365-bp-monthly',
  });

  const statementLine: MarketplaceStatementRecord = withFingerprint({
    entityFamily: 'statement' as const,
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'statement' as const,
      externalId: 'stmt-2026-11-line-01',
      displayName: 'Distributor Statement Nov-Dec 2026 Line 1',
      externalParentId: 'sub-m365-shared-pool-01',
    },
    measure: 'statement_charge',
    unit: 'invoice_line',
    quantityValue: '40.000000',
    unitAmount: '80.000000',
    totalAmount: '3200.000000',
    currencyCode: 'USD',
    effective: {
      effectiveStart: '2026-11-27T00:00:00.000Z',
      effectiveEnd: '2026-12-27T00:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
    },
    observedAt,
    sourceEvidenceRef: 'proc-snap:stmt-2026-11:line-01',
    sourceRevision: 'stmt-rev-1',
    valueStatus: 'present' as const,
    statementPeriodStart: '2026-11-27T00:00:00.000Z',
    statementPeriodEnd: '2026-12-27T00:00:00.000Z',
    isFinal: true,
  });

  return [offerMonthly, offerAnnual, subscriptionTerm, statementLine];
}

function buildDefaultProcurementDeltaRecords(
  accountScope: string,
  providerNamespace: string,
  observedAt: string
): readonly MarketplaceNormalizedRecord[] {
  const updatedOffer: MarketplaceOfferRecord = withFingerprint({
    entityFamily: 'offer' as const,
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'offer' as const,
      externalId: 'offer-m365-bp-monthly',
      displayName: 'Microsoft 365 Business Premium (Monthly)',
    },
    measure: 'unit_wholesale_cost',
    unit: 'seat_month',
    unitAmount: '84.000000',
    currencyCode: 'USD',
    effective: {
      effectiveAt: '2026-12-27T00:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
    },
    observedAt,
    term: {
      billingTerm: 'monthly',
      commitmentTerm: 'P1M',
      renewalAt: '2027-01-27T00:00:00.000Z',
      cancellationDeadlineAt: '2027-01-24T23:59:59.000Z',
    },
    sourceEvidenceRef: 'proc-delta:offer-monthly:v2',
    sourceRevision: 'proc-rev-2',
    valueStatus: 'present' as const,
    vendorSku: 'DIST-M365-BP-M',
    offerName: 'Microsoft 365 Business Premium (Monthly)',
  });

  const updatedSubscription: MarketplaceSubscriptionTermRecord = withFingerprint({
    entityFamily: 'subscription_term' as const,
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'subscription_term' as const,
      externalId: 'sub-m365-shared-pool-01',
      displayName: 'Shared M365 Pool Subscription #1',
      externalParentId: 'offer-m365-bp-monthly',
    },
    measure: 'purchased_seats',
    unit: 'seat',
    quantityValue: '42.000000',
    currencyCode: null,
    effective: {
      effectiveAt: '2026-12-12T00:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
    },
    observedAt,
    sourceEvidenceRef: 'proc-delta:sub-01:v2',
    sourceRevision: 'proc-rev-2',
    valueStatus: 'present' as const,
    offerExternalId: 'offer-m365-bp-monthly',
  });

  const updatedStatement: MarketplaceStatementRecord = withFingerprint({
    entityFamily: 'statement' as const,
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'statement' as const,
      externalId: 'stmt-2026-12-line-01',
      displayName: 'Distributor Statement Dec-Jan Line 1',
      externalParentId: 'sub-m365-shared-pool-01',
    },
    measure: 'statement_charge',
    unit: 'invoice_line',
    quantityValue: '42.000000',
    unitAmount: '84.000000',
    totalAmount: '3528.000000',
    currencyCode: 'USD',
    effective: {
      effectiveStart: '2026-12-27T00:00:00.000Z',
      effectiveEnd: '2027-01-27T00:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
    },
    observedAt,
    sourceEvidenceRef: 'proc-delta:stmt-2026-12:line-01',
    sourceRevision: null, // Exercises fingerprint-based dedupe path!
    valueStatus: 'present' as const,
    statementPeriodStart: '2026-12-27T00:00:00.000Z',
    statementPeriodEnd: '2027-01-27T00:00:00.000Z',
    isFinal: false,
  });

  return [updatedOffer, updatedSubscription, updatedStatement];
}

function buildDefaultConsumptionSnapshotRecords(
  accountScope: string,
  providerNamespace: string,
  observedAt: string
): readonly MarketplaceNormalizedRecord[] {
  const poolBalance: MarketplacePoolRecord = withFingerprint({
    entityFamily: 'pool' as const,
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'pool' as const,
      externalId: 'pool-m365-bp-shared',
      displayName: 'M365 Business Premium Shared Pool',
    },
    measure: 'assigned_seats',
    unit: 'seat',
    quantityValue: '36.000000',
    currencyCode: null,
    effective: {
      effectiveAt: '2026-11-27T00:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
    },
    observedAt,
    sourceEvidenceRef: 'cons-snap:pool-01:v1',
    sourceRevision: 'cons-rev-1',
    valueStatus: 'present' as const,
    productExternalId: 'offer-m365-bp-monthly',
  });

  const clientAlphaSeats: MarketplaceAssignmentRecord = withFingerprint({
    entityFamily: 'assignment' as const,
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'assignment' as const,
      externalId: 'assign-client-alpha-seats',
      displayName: 'Client Alpha Assigned Seats',
      externalParentId: 'pool-m365-bp-shared',
    },
    measure: 'assigned_seats',
    unit: 'seat',
    quantityValue: '20.000000',
    currencyCode: null,
    effective: {
      effectiveAt: '2026-11-27T00:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
    },
    observedAt,
    sourceEvidenceRef: 'cons-snap:assign-alpha:v1',
    sourceRevision: 'cons-rev-1',
    valueStatus: 'present' as const,
    poolExternalId: 'pool-m365-bp-shared',
    assigneeExternalId: 'partition-client-alpha',
  });

  const clientBetaSeats: MarketplaceAssignmentRecord = withFingerprint({
    entityFamily: 'assignment' as const,
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'assignment' as const,
      externalId: 'assign-client-beta-seats',
      displayName: 'Client Beta Assigned Seats',
      externalParentId: 'pool-m365-bp-shared',
    },
    measure: 'assigned_seats',
    unit: 'seat',
    quantityValue: '16.000000',
    currencyCode: null,
    effective: {
      effectiveAt: '2026-11-27T00:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
    },
    observedAt,
    sourceEvidenceRef: 'cons-snap:assign-beta:v1',
    sourceRevision: 'cons-rev-1',
    valueStatus: 'present' as const,
    poolExternalId: 'pool-m365-bp-shared',
    assigneeExternalId: 'partition-client-beta',
  });

  const clientAlphaStorage: MarketplaceAssignmentRecord = withFingerprint({
    entityFamily: 'assignment' as const,
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'assignment' as const,
      externalId: 'assign-client-alpha-storage',
      displayName: 'Client Alpha Metered Storage',
      externalParentId: 'pool-m365-bp-shared',
    },
    measure: 'metered_storage',
    unit: 'gb_month',
    quantityValue: '123.456789',
    currencyCode: null,
    effective: {
      effectiveStart: '2026-11-27T00:00:00.000Z',
      effectiveEnd: '2026-12-27T00:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
    },
    observedAt,
    sourceEvidenceRef: 'cons-snap:storage-alpha:v1',
    sourceRevision: null, // Exercises fingerprint-based dedupe path!
    valueStatus: 'present' as const,
    poolExternalId: 'pool-m365-bp-shared',
    assigneeExternalId: 'partition-client-alpha',
  });

  return [poolBalance, clientAlphaSeats, clientBetaSeats, clientAlphaStorage];
}

function buildDefaultConsumptionDeltaRecords(
  accountScope: string,
  providerNamespace: string,
  observedAt: string
): readonly MarketplaceNormalizedRecord[] {
  const clientAlphaTransfer: MarketplaceAssignmentRecord = withFingerprint({
    entityFamily: 'assignment' as const,
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'assignment' as const,
      externalId: 'assign-client-alpha-seats',
      displayName: 'Client Alpha Assigned Seats',
      externalParentId: 'pool-m365-bp-shared',
    },
    measure: 'assigned_seats',
    unit: 'seat',
    quantityValue: '19.000000',
    currencyCode: null,
    effective: {
      effectiveAt: '2026-12-12T00:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
    },
    observedAt,
    sourceEvidenceRef: 'cons-delta:assign-alpha:v2',
    sourceRevision: 'cons-rev-2',
    valueStatus: 'present' as const,
    poolExternalId: 'pool-m365-bp-shared',
    assigneeExternalId: 'partition-client-alpha',
  });

  const clientBetaTransfer: MarketplaceAssignmentRecord = withFingerprint({
    entityFamily: 'assignment' as const,
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'assignment' as const,
      externalId: 'assign-client-beta-seats',
      displayName: 'Client Beta Assigned Seats',
      externalParentId: 'pool-m365-bp-shared',
    },
    measure: 'assigned_seats',
    unit: 'seat',
    quantityValue: '17.000000',
    currencyCode: null,
    effective: {
      effectiveAt: '2026-12-12T00:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
    },
    observedAt,
    sourceEvidenceRef: 'cons-delta:assign-beta:v2',
    sourceRevision: 'cons-rev-2',
    valueStatus: 'present' as const,
    poolExternalId: 'pool-m365-bp-shared',
    assigneeExternalId: 'partition-client-beta',
  });

  const clientBetaStorage: MarketplaceAssignmentRecord = withFingerprint({
    entityFamily: 'assignment' as const,
    subject: {
      accountScope,
      providerNamespace,
      entityFamily: 'assignment' as const,
      externalId: 'assign-client-beta-storage',
      displayName: 'Client Beta Metered Storage',
      externalParentId: 'pool-m365-bp-shared',
    },
    measure: 'metered_storage',
    unit: 'gb_month',
    quantityValue: '42.125500',
    currencyCode: null,
    effective: {
      effectiveStart: '2026-11-27T00:00:00.000Z',
      effectiveEnd: '2026-12-27T00:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
    },
    observedAt,
    sourceEvidenceRef: 'cons-delta:storage-beta:v2',
    sourceRevision: 'cons-rev-2',
    valueStatus: 'present' as const,
    poolExternalId: 'pool-m365-bp-shared',
    assigneeExternalId: 'partition-client-beta',
  });

  return [clientAlphaTransfer, clientBetaTransfer, clientBetaStorage];
}

function parseFixtureOffset(
  streamKey: string,
  checkpoint: string | null,
  totalRecords: number
): { offset: number; atDeltaEnd: boolean } {
  if (checkpoint === null) {
    return { offset: 0, atDeltaEnd: false };
  }
  if (checkpoint === `${streamKey}:cursor:end`) {
    return { offset: totalRecords, atDeltaEnd: true };
  }
  const prefix = `${streamKey}:offset:`;
  if (!checkpoint.startsWith(prefix)) {
    throw new MarketplaceReaderError({
      code: 'row_rejection',
      message: `Unrecognized fixture checkpoint "${checkpoint}" for stream "${streamKey}".`,
      rowRejection: {
        code: 'row_rejection',
        sourceEvidenceRef: `checkpoint:${checkpoint}`,
        reason: `Unrecognized fixture checkpoint "${checkpoint}".`,
        field: 'checkpoint',
      },
    });
  }
  const parsed = Number.parseInt(checkpoint.slice(prefix.length), 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return { offset: 0, atDeltaEnd: false };
  }
  return { offset: parsed, atDeltaEnd: false };
}

function lookupFaultByCheckpoint<T>(
  map: Record<string, T> | undefined,
  checkpoint: string | null
): T | undefined {
  if (!map) return undefined;
  const key = checkpoint ?? FIXTURE_INITIAL_CHECKPOINT_KEY;
  if (key in map) return map[key];
  if ('*' in map) return map['*'];
  return undefined;
}

function createFixtureReader(params: {
  kind: 'procurement' | 'consumption';
  allowedCredentialKeys: ReadonlySet<string>;
  streamsByKey: ReadonlyMap<string, MarketplaceFeedMode>;
  observedAt: string;
  faults?: MarketplaceFixtureFaultConfig;
  getRecordsForStream: (
    streamKey: string,
    accountScope: string,
    providerNamespace: string,
    checkpoint: string | null
  ) => readonly MarketplaceNormalizedRecord[];
}): MarketplaceReader {
  let callIndex = 0;

  return {
    kind: params.kind,
    async readPage(request: MarketplaceReaderRequest): Promise<MarketplaceReaderResponse> {
      callIndex += 1;
      await params.faults?.onReadPage?.(request, callIndex);

      // Verify bounded credential scoping: reader never accepts undeclared keys.
      for (const suppliedKey of Object.keys(request.connection.credentialSecretRefs)) {
        if (!params.allowedCredentialKeys.has(suppliedKey)) {
          throw new MarketplaceReaderError({
            code: 'invalid_credentials',
            message: `Fixture reader received undeclared credential key "${suppliedKey}".`,
            credentialKey: suppliedKey,
          });
        }
      }

      // Deterministic transient retryable fault injection.
      const transient = lookupFaultByCheckpoint(
        params.faults?.transientFailuresByCheckpoint,
        request.checkpoint
      );
      if (transient && transient.remaining > 0) {
        transient.remaining -= 1;
        throw new MarketplaceReaderError({
          code: 'retryable',
          message: transient.message ?? `Injected transient error at checkpoint ${request.checkpoint ?? '<initial>'}.`,
          retryAfterMs: transient.retryAfterMs ?? 0,
          causeCode: transient.causeCode ?? '429',
        });
      }

      // Deterministic explicit contract error injection.
      const injectedError = lookupFaultByCheckpoint(
        params.faults?.errorsByCheckpoint,
        request.checkpoint
      );
      if (injectedError) {
        throw new MarketplaceReaderError(injectedError);
      }

      const mode = params.streamsByKey.get(request.streamKey);
      if (!mode) {
        throw new MarketplaceReaderError({
          code: 'unsupported_measure',
          message: `Unknown fixture stream "${request.streamKey}".`,
          measure: 'unknown',
          streamKey: request.streamKey,
        });
      }

      const dataset = params.getRecordsForStream(
        request.streamKey,
        request.accountScope,
        request.providerNamespace,
        request.checkpoint
      );
      const { offset, atDeltaEnd } = parseFixtureOffset(
        request.streamKey,
        request.checkpoint,
        dataset.length
      );

      const extraRecords =
        lookupFaultByCheckpoint(params.faults?.extraRecordsByCheckpoint, request.checkpoint) ?? [];
      const rowRejections =
        lookupFaultByCheckpoint(params.faults?.rowRejectionsByCheckpoint, request.checkpoint) ?? [];

      const maxBaseCount = Math.max(0, request.pageSize - extraRecords.length);
      const slice = atDeltaEnd ? [] : dataset.slice(offset, offset + maxBaseCount);
      const nextOffset = offset + slice.length;
      const hasMore = !atDeltaEnd && nextOffset < dataset.length;

      let nextCheckpoint: string | null;
      if (hasMore) {
        nextCheckpoint = `${request.streamKey}:offset:${nextOffset}`;
      } else if (mode === 'delta') {
        nextCheckpoint = `${request.streamKey}:cursor:end`;
      } else {
        nextCheckpoint = null;
      }

      const completeness =
        lookupFaultByCheckpoint(params.faults?.completenessByCheckpoint, request.checkpoint) ??
        (hasMore ? 'partial' : 'complete');
      const authoritative =
        lookupFaultByCheckpoint(params.faults?.authoritativeByCheckpoint, request.checkpoint) ??
        true;
      const windowOverride = lookupFaultByCheckpoint(
        params.faults?.windowByCheckpoint,
        request.checkpoint
      );
      const windowStart =
        windowOverride && 'windowStart' in windowOverride
          ? (windowOverride.windowStart ?? null)
          : '2026-11-27T00:00:00.000Z';
      const windowEnd =
        windowOverride && 'windowEnd' in windowOverride
          ? (windowOverride.windowEnd ?? null)
          : '2026-12-27T00:00:00.000Z';

      return {
        records: [...slice, ...extraRecords],
        nextCheckpoint,
        coverage: {
          accountScope: request.accountScope,
          providerNamespace: request.providerNamespace,
          streamKey: request.streamKey,
          windowStart,
          windowEnd,
          authoritative,
        },
        mode,
        completeness,
        rowRejections: [...rowRejections],
      };
    },
  };
}

export function createProcurementFixtureProvider(
  options: CreateFixtureProviderOptions = {}
): MarketplaceProviderRegistration {
  const observedAt = options.observedAt ?? '2026-12-18T08:00:00.000Z';
  const streamsByKey = new Map<string, MarketplaceFeedMode>([
    [FIXTURE_PROCUREMENT_SNAPSHOT_STREAM, 'snapshot'],
    [FIXTURE_PROCUREMENT_DELTA_STREAM, 'delta'],
  ]);

  const reader = createFixtureReader({
    kind: 'procurement',
    allowedCredentialKeys: new Set(PROCUREMENT_CREDENTIAL_REQUIREMENTS.map((r) => r.key)),
    streamsByKey,
    observedAt,
    faults: options.faults,
    getRecordsForStream: (streamKey, accountScope, providerNamespace, checkpoint) => {
      const dynamic = options.getRecordsForStream?.({
        streamKey,
        accountScope,
        providerNamespace,
        checkpoint,
      });
      if (dynamic) {
        return dynamic;
      }
      if (options.customRecordsByStream?.[streamKey]) {
        return options.customRecordsByStream[streamKey];
      }
      if (streamKey === FIXTURE_PROCUREMENT_DELTA_STREAM) {
        return buildDefaultProcurementDeltaRecords(accountScope, providerNamespace, observedAt);
      }
      return buildDefaultProcurementSnapshotRecords(accountScope, providerNamespace, observedAt);
    },
  });

  return {
    providerKey: options.providerKey ?? FIXTURE_PROCUREMENT_PROVIDER_KEY,
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: options.displayName ?? 'Fixture Procurement Distributor',
    readerKinds: ['procurement'],
    feedModes: ['snapshot', 'delta'],
    removalSemantics: ['complete_snapshot_absence', 'explicit_event'],
    measures: PROCUREMENT_MEASURES,
    streams: PROCUREMENT_STREAMS,
    credentialRequirements: PROCUREMENT_CREDENTIAL_REQUIREMENTS,
    readers: { procurement: reader },
  };
}

export function createConsumptionFixtureProvider(
  options: CreateFixtureProviderOptions = {}
): MarketplaceProviderRegistration {
  const observedAt = options.observedAt ?? '2026-12-18T08:00:00.000Z';
  const streamsByKey = new Map<string, MarketplaceFeedMode>([
    [FIXTURE_CONSUMPTION_SNAPSHOT_STREAM, 'snapshot'],
    [FIXTURE_CONSUMPTION_DELTA_STREAM, 'delta'],
  ]);

  const reader = createFixtureReader({
    kind: 'consumption',
    allowedCredentialKeys: new Set(CONSUMPTION_CREDENTIAL_REQUIREMENTS.map((r) => r.key)),
    streamsByKey,
    observedAt,
    faults: options.faults,
    getRecordsForStream: (streamKey, accountScope, providerNamespace, checkpoint) => {
      const dynamic = options.getRecordsForStream?.({
        streamKey,
        accountScope,
        providerNamespace,
        checkpoint,
      });
      if (dynamic) {
        return dynamic;
      }
      if (options.customRecordsByStream?.[streamKey]) {
        return options.customRecordsByStream[streamKey];
      }
      if (streamKey === FIXTURE_CONSUMPTION_DELTA_STREAM) {
        return buildDefaultConsumptionDeltaRecords(accountScope, providerNamespace, observedAt);
      }
      return buildDefaultConsumptionSnapshotRecords(accountScope, providerNamespace, observedAt);
    },
  });

  return {
    providerKey: options.providerKey ?? FIXTURE_CONSUMPTION_PROVIDER_KEY,
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: options.displayName ?? 'Fixture Consumption Directory',
    readerKinds: ['consumption'],
    feedModes: ['snapshot', 'delta'],
    removalSemantics: ['complete_snapshot_absence', 'explicit_event'],
    measures: CONSUMPTION_MEASURES,
    streams: CONSUMPTION_STREAMS,
    credentialRequirements: CONSUMPTION_CREDENTIAL_REQUIREMENTS,
    readers: { consumption: reader },
  };
}

export function createCombinedFixtureProvider(
  options: {
    readonly providerKey?: string;
    readonly displayName?: string;
    readonly observedAt?: string;
    readonly procurementFaults?: MarketplaceFixtureFaultConfig;
    readonly consumptionFaults?: MarketplaceFixtureFaultConfig;
  } = {}
): MarketplaceProviderRegistration {
  const procurement = createProcurementFixtureProvider({
    observedAt: options.observedAt,
    faults: options.procurementFaults,
  });
  const consumption = createConsumptionFixtureProvider({
    observedAt: options.observedAt,
    faults: options.consumptionFaults,
  });

  const allAllowedCreds = new Set([
    ...PROCUREMENT_CREDENTIAL_REQUIREMENTS.map((r) => r.key),
    ...CONSUMPTION_CREDENTIAL_REQUIREMENTS.map((r) => r.key),
  ]);

  const wrapForCombinedCreds = (
    baseReader: MarketplaceReader,
    ownKeys: ReadonlySet<string>
  ): MarketplaceReader => ({
    kind: baseReader.kind,
    async readPage(request: MarketplaceReaderRequest): Promise<MarketplaceReaderResponse> {
      for (const suppliedKey of Object.keys(request.connection.credentialSecretRefs)) {
        if (!allAllowedCreds.has(suppliedKey)) {
          throw new MarketplaceReaderError({
            code: 'invalid_credentials',
            message: `Combined fixture reader received undeclared credential key "${suppliedKey}".`,
            credentialKey: suppliedKey,
          });
        }
      }
      // Project only this sub-reader's own keys before delegating to baseReader.
      const filteredRefs: Record<string, string> = {};
      for (const key of ownKeys) {
        if (request.connection.credentialSecretRefs[key]) {
          filteredRefs[key] = request.connection.credentialSecretRefs[key];
        }
      }
      return baseReader.readPage({
        ...request,
        connection: {
          ...request.connection,
          credentialSecretRefs: Object.freeze(filteredRefs),
        },
      });
    },
  });

  return {
    providerKey: options.providerKey ?? FIXTURE_COMBINED_PROVIDER_KEY,
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: options.displayName ?? 'Fixture Combined Procurement & Consumption Provider',
    readerKinds: ['procurement', 'consumption'],
    feedModes: ['snapshot', 'delta'],
    removalSemantics: ['complete_snapshot_absence', 'explicit_event'],
    measures: [...PROCUREMENT_MEASURES, ...CONSUMPTION_MEASURES],
    streams: [...PROCUREMENT_STREAMS, ...CONSUMPTION_STREAMS],
    credentialRequirements: [
      ...PROCUREMENT_CREDENTIAL_REQUIREMENTS,
      ...CONSUMPTION_CREDENTIAL_REQUIREMENTS,
    ],
    readers: {
      procurement: wrapForCombinedCreds(
        procurement.readers.procurement!,
        new Set(PROCUREMENT_CREDENTIAL_REQUIREMENTS.map((r) => r.key))
      ),
      consumption: wrapForCombinedCreds(
        consumption.readers.consumption!,
        new Set(CONSUMPTION_CREDENTIAL_REQUIREMENTS.map((r) => r.key))
      ),
    },
  };
}
