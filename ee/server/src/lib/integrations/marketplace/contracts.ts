/**
 * Versioned provider contract for the Alga PSA Marketplace & Subscription Core
 * (plan pl-1c2265e9, slice S1, features F001–F003).
 *
 * Contract-only module: defines types, constants, and typed error classes shared
 * by the provider registry, downstream reader runner (S2), and provider adapters.
 */

export const MARKETPLACE_PROVIDER_CONTRACT_VERSION = '1.0' as const;

export const SUPPORTED_MARKETPLACE_CONTRACT_VERSIONS = [
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
] as const;

export type MarketplaceContractVersion =
  (typeof SUPPORTED_MARKETPLACE_CONTRACT_VERSIONS)[number];

export const MARKETPLACE_READER_KINDS = ['procurement', 'consumption'] as const;
export type MarketplaceReaderKind = (typeof MARKETPLACE_READER_KINDS)[number];

export const MARKETPLACE_FEED_MODES = ['snapshot', 'delta'] as const;
export type MarketplaceFeedMode = (typeof MARKETPLACE_FEED_MODES)[number];

export const MARKETPLACE_REMOVAL_SEMANTICS = [
  'complete_snapshot_absence',
  'explicit_event',
  'explicit_only',
] as const;
export type MarketplaceRemovalSemantics =
  (typeof MARKETPLACE_REMOVAL_SEMANTICS)[number];

export const MARKETPLACE_ENTITY_FAMILIES = [
  'offer',
  'subscription_term',
  'pool',
  'assignment',
  'statement',
] as const;
export type MarketplaceEntityFamily =
  (typeof MARKETPLACE_ENTITY_FAMILIES)[number];

export const MARKETPLACE_MEASURE_VALUE_TYPES = [
  'integer_seat',
  'fractional_usage',
  'monetary_amount',
  'term_metadata',
] as const;
export type MarketplaceMeasureValueType =
  (typeof MARKETPLACE_MEASURE_VALUE_TYPES)[number];

export const MARKETPLACE_CURRENCY_REQUIREMENTS = [
  'required',
  'optional',
  'none',
] as const;
export type MarketplaceCurrencyRequirement =
  (typeof MARKETPLACE_CURRENCY_REQUIREMENTS)[number];

export const MARKETPLACE_EFFECTIVE_DATE_BASES = [
  'source_effective',
  'first_observed',
] as const;
export type MarketplaceEffectiveDateBasis =
  (typeof MARKETPLACE_EFFECTIVE_DATE_BASES)[number];

export const MARKETPLACE_VALUE_STATUSES = [
  'present',
  'explicit_zero',
  'missing',
  'unsupported',
  'stale',
  'removed',
] as const;
export type MarketplaceValueStatus = (typeof MARKETPLACE_VALUE_STATUSES)[number];

export const MARKETPLACE_COMPLETENESS_VALUES = [
  'complete',
  'partial',
  'unknown',
] as const;
export type MarketplaceCompleteness =
  (typeof MARKETPLACE_COMPLETENESS_VALUES)[number];

export const MARKETPLACE_CONNECTION_STATUSES = [
  'active',
  'disabled',
  'error',
  'pending_setup',
] as const;
export type MarketplaceConnectionStatus =
  (typeof MARKETPLACE_CONNECTION_STATUSES)[number];

export const MARKETPLACE_SOURCE_STATUSES = [
  'active',
  'paused',
  'disabled',
  'error',
] as const;
export type MarketplaceSourceStatus =
  (typeof MARKETPLACE_SOURCE_STATUSES)[number];

export const MARKETPLACE_IDENTITY_STATUSES = [
  'active',
  'removed',
  'archived',
] as const;
export type MarketplaceIdentityStatus =
  (typeof MARKETPLACE_IDENTITY_STATUSES)[number];

export const MARKETPLACE_SECRET_KINDS = [
  'api_key',
  'oauth_client_secret',
  'oauth_refresh_token',
  'bearer_token',
  'signing_secret',
  'certificate',
  'custom',
] as const;
export type MarketplaceSecretKind = (typeof MARKETPLACE_SECRET_KINDS)[number];

/**
 * Declares a tenant-scoped secret reference required by a marketplace provider.
 * Adapters resolve the secret at runtime through
 * `getSecretProviderInstance().getTenantSecret(tenant, secretRef)` — raw
 * credential values are never part of the contract or persisted in connection rows.
 */
export interface MarketplaceCredentialRequirement {
  /** Logical slot key under `connection.credentialSecretRefs` (e.g. `client_secret`). */
  readonly key: string;
  readonly label: string;
  readonly required: boolean;
  /** Structural invariant: credentials must always be tenant-scoped secret references. */
  readonly storageMode: 'tenant_secret_ref';
  readonly secretKind: MarketplaceSecretKind;
  readonly description: string;
}

export interface MarketplaceMeasureDescriptor {
  readonly measure: string;
  readonly displayName: string;
  readonly entityFamilies: readonly MarketplaceEntityFamily[];
  readonly valueType: MarketplaceMeasureValueType;
  readonly supportedUnits: readonly string[];
  readonly currencyRequirement: MarketplaceCurrencyRequirement;
  readonly description?: string;
}

export interface MarketplaceStreamDescriptor {
  readonly streamKey: string;
  readonly readerKind: MarketplaceReaderKind;
  readonly displayName: string;
  readonly entityFamilies: readonly MarketplaceEntityFamily[];
  readonly feedModes: readonly MarketplaceFeedMode[];
  readonly removalSemantics: MarketplaceRemovalSemantics;
  readonly measures: readonly string[];
  readonly description?: string;
}

/**
 * Tenant-scoped connection handle passed to readers. Carries opaque secret
 * reference names only, never decrypted credential values.
 */
export interface MarketplaceConnectionRef {
  readonly connectionId: string;
  readonly providerKey: string;
  readonly contractVersion: MarketplaceContractVersion;
  readonly displayName: string;
  readonly credentialSecretRefs: Readonly<Record<string, string>>;
  readonly config: Readonly<Record<string, unknown>>;
}

export interface MarketplaceReaderRequest {
  readonly tenant: string;
  readonly connection: MarketplaceConnectionRef;
  readonly accountScope: string;
  readonly providerNamespace: string;
  readonly streamKey: string;
  readonly checkpoint: string | null;
  readonly pageSize: number;
}

export interface MarketplaceSubjectIdentity {
  readonly accountScope: string;
  readonly providerNamespace: string;
  readonly entityFamily: MarketplaceEntityFamily;
  readonly externalId: string;
  readonly displayName?: string | null;
  readonly externalParentId?: string | null;
}

export interface MarketplaceEffectiveTime {
  /** Instantaneous effective timestamp when applicable; null if interval-only or unknown. */
  readonly effectiveAt?: string | null;
  /** Inclusive start of a half-open effective interval `[effectiveStart, effectiveEnd)`. */
  readonly effectiveStart?: string | null;
  /** Exclusive end of a half-open effective interval `[effectiveStart, effectiveEnd)`. */
  readonly effectiveEnd?: string | null;
  /** Distinguishes true source-effective dates from first-observed fallback without backdating. */
  readonly effectiveDateBasis: MarketplaceEffectiveDateBasis;
}

export interface MarketplaceTermMetadata {
  readonly billingTerm?: string | null;
  readonly commitmentTerm?: string | null;
  readonly renewalAt?: string | null;
  readonly cancellationDeadlineAt?: string | null;
}

export interface MarketplaceNormalizedRecordBase<
  TFamily extends MarketplaceEntityFamily = MarketplaceEntityFamily,
> {
  readonly entityFamily: TFamily;
  readonly subject: MarketplaceSubjectIdentity & { readonly entityFamily: TFamily };
  readonly measure: string;
  /** Explicit unit (e.g. `seat`, `gb_month`, `user_month`, `currency_unit`). Never implied. */
  readonly unit: string;
  /** Exact decimal string for integer seat counts or fractional metered usage. */
  readonly quantityValue?: string | null;
  /** Exact decimal string for supplier unit rate / price per unit. */
  readonly unitAmount?: string | null;
  /** Exact decimal string for total monetary amount. */
  readonly totalAmount?: string | null;
  /** ISO 4217 uppercase 3-letter code when monetary; null/omitted otherwise. */
  readonly currencyCode?: string | null;
  readonly effective: MarketplaceEffectiveTime;
  readonly observedAt: string;
  readonly term?: MarketplaceTermMetadata;
  readonly sourceEvidenceRef: string;
  readonly sourceRevision?: string | null;
  readonly contentFingerprint: string;
  readonly valueStatus: MarketplaceValueStatus;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface MarketplaceOfferRecord extends MarketplaceNormalizedRecordBase<'offer'> {
  readonly vendorSku?: string | null;
  readonly offerName?: string | null;
}

export interface MarketplaceSubscriptionTermRecord
  extends MarketplaceNormalizedRecordBase<'subscription_term'> {
  readonly offerExternalId?: string | null;
}

export interface MarketplacePoolRecord extends MarketplaceNormalizedRecordBase<'pool'> {
  readonly productExternalId?: string | null;
}

export interface MarketplaceAssignmentRecord
  extends MarketplaceNormalizedRecordBase<'assignment'> {
  readonly poolExternalId?: string | null;
  readonly assigneeExternalId?: string | null;
}

export interface MarketplaceStatementRecord
  extends MarketplaceNormalizedRecordBase<'statement'> {
  readonly statementPeriodStart?: string | null;
  readonly statementPeriodEnd?: string | null;
  readonly isFinal?: boolean;
}

export type MarketplaceNormalizedRecord =
  | MarketplaceOfferRecord
  | MarketplaceSubscriptionTermRecord
  | MarketplacePoolRecord
  | MarketplaceAssignmentRecord
  | MarketplaceStatementRecord;

export interface MarketplaceCoverageDescriptor {
  readonly accountScope: string;
  readonly providerNamespace: string;
  readonly streamKey: string;
  readonly windowStart?: string | null;
  readonly windowEnd?: string | null;
  readonly authoritative: boolean;
}

export interface MarketplaceRowRejection {
  readonly code: 'row_rejection';
  readonly sourceEvidenceRef: string;
  readonly externalId?: string | null;
  readonly entityFamily?: MarketplaceEntityFamily | null;
  readonly reason: string;
  readonly field?: string | null;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface MarketplaceReaderResponse {
  readonly records: readonly MarketplaceNormalizedRecord[];
  readonly nextCheckpoint: string | null;
  readonly coverage: MarketplaceCoverageDescriptor;
  readonly mode: MarketplaceFeedMode;
  readonly completeness: MarketplaceCompleteness;
  readonly rowRejections: readonly MarketplaceRowRejection[];
}

export const MARKETPLACE_READER_ERROR_CODES = [
  'retryable',
  'invalid_credentials',
  'unsupported_measure',
  'row_rejection',
] as const;
export type MarketplaceReaderErrorCode =
  (typeof MARKETPLACE_READER_ERROR_CODES)[number];

export type MarketplaceReaderErrorDetails =
  | {
      readonly code: 'retryable';
      readonly message: string;
      readonly retryAfterMs?: number;
      readonly causeCode?: string;
    }
  | {
      readonly code: 'invalid_credentials';
      readonly message: string;
      readonly credentialKey?: string;
    }
  | {
      readonly code: 'unsupported_measure';
      readonly message: string;
      readonly measure: string;
      readonly streamKey?: string;
    }
  | {
      readonly code: 'row_rejection';
      readonly message: string;
      readonly rowRejection: MarketplaceRowRejection;
    };

export class MarketplaceReaderError extends Error {
  public readonly code: MarketplaceReaderErrorCode;
  public readonly details: MarketplaceReaderErrorDetails;

  constructor(details: MarketplaceReaderErrorDetails, options?: { cause?: unknown }) {
    super(details.message, options);
    this.name = 'MarketplaceReaderError';
    this.code = details.code;
    this.details = details;
  }
}

export interface MarketplaceReader {
  readonly kind: MarketplaceReaderKind;
  readPage(request: MarketplaceReaderRequest): Promise<MarketplaceReaderResponse>;
}

/**
 * Pure metadata projection returned by capability discovery. Must never require
 * network access, vendor I/O, or secret resolution.
 */
export interface MarketplaceProviderCapabilities {
  readonly providerKey: string;
  readonly contractVersion: MarketplaceContractVersion;
  readonly displayName: string;
  readonly readerKinds: readonly MarketplaceReaderKind[];
  readonly streams: readonly MarketplaceStreamDescriptor[];
  readonly measures: readonly MarketplaceMeasureDescriptor[];
  readonly feedModes: readonly MarketplaceFeedMode[];
  readonly removalSemantics: readonly MarketplaceRemovalSemantics[];
  readonly credentialRequirements: readonly MarketplaceCredentialRequirement[];
}

export interface MarketplaceProviderRegistration
  extends MarketplaceProviderCapabilities {
  readonly readers: Partial<Record<MarketplaceReaderKind, MarketplaceReader>>;
}

export type MarketplaceProviderRegistryErrorCode =
  | 'invalid_provider_key'
  | 'unsupported_contract_version'
  | 'duplicate_provider'
  | 'invalid_display_name'
  | 'invalid_reader_kinds'
  | 'missing_reader'
  | 'unexpected_reader'
  | 'invalid_stream'
  | 'invalid_measure'
  | 'invalid_feed_modes'
  | 'invalid_removal_semantics'
  | 'invalid_credential_requirement'
  | 'edition_unavailable';

export class MarketplaceProviderRegistryError extends Error {
  public readonly code: MarketplaceProviderRegistryErrorCode;

  constructor(code: MarketplaceProviderRegistryErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceProviderRegistryError';
    this.code = code;
  }
}

export interface MarketplaceProviderRegistry {
  register(provider: MarketplaceProviderRegistration): void;
  getProvider(providerKey: string): MarketplaceProviderRegistration | undefined;
  getReader(
    providerKey: string,
    readerKind: MarketplaceReaderKind
  ): MarketplaceReader | undefined;
  listProviders(): readonly MarketplaceProviderRegistration[];
  discoverCapabilities(
    providerKey?: string
  ): readonly MarketplaceProviderCapabilities[];
}
