import type { EntraClientTenantMappingRow, EntraMappingPartitionCriteria } from '../../../../interfaces/entra.interfaces';
import type {
  EntraMatchedPartitionCriteria,
  EntraPartitionCriteria,
  EntraSiblingMappingRule,
} from '../ownership/types';
import type {
  EntraCollectDirectorySnapshotInput,
  EntraDirectorySnapshot,
  EntraSnapshotIncompleteReason,
} from '../snapshot/types';
import type { EntraProviderAdapter } from '../providers/types';
import type { EntraUserFilterOptions } from '../sync/userFilterPipeline';

/**
 * Fully qualified read key and snapshot provenance for a per-client M365 license-holder projection.
 *
 * Keeps all four identifier domains strictly distinct:
 * - `tenantId`: Alga PSA MSP tenant ID
 * - `managedTenantId`: Alga internal managed directory row ID
 * - `entraTenantId`: External Microsoft Entra directory GUID
 * - `clientId`: Alga client ID
 */
export interface EntraLicenseHolderProjectionKey {
  readonly tenantId: string;
  readonly managedTenantId: string;
  readonly entraTenantId: string;
  readonly clientId: string;
  readonly mappingId: string;
  readonly snapshotId: string;
  readonly snapshotRevision: string;
  readonly collectedAt: string;
}

/**
 * Projection-specific reasons why a license-holder read is incomplete and totals must be withheld.
 */
export type EntraLicenseProjectionSpecificIncompleteReason =
  | 'incomplete_directory_snapshot'
  | 'unresolved_ownership_conflict'
  | 'deferred_ownership_decision'
  | 'unavailable_license_facts';

/**
 * Combined, canonically sorted incomplete reasons combining projection-specific signals
 * and upstream snapshot incompleteness reasons.
 */
export type EntraLicenseProjectionIncompleteReason =
  | EntraLicenseProjectionSpecificIncompleteReason
  | EntraSnapshotIncompleteReason;

/**
 * Optional prior client ownership context supplied by a caller solely to surface
 * ownership changes and enforce non-carryover of billing profiles across transfers (F020).
 */
export interface EntraPriorOwnershipContext {
  readonly clientId: string;
  readonly billingProfileId?: string | null;
}

export type EntraPriorOwnershipLookup =
  | ReadonlyMap<string, EntraPriorOwnershipContext>
  | Readonly<Record<string, EntraPriorOwnershipContext>>;

/**
 * Typed, read-only input for a future client-local billing-profile classifier (F020).
 *
 * Constructed exclusively for uniquely resolved owners (`outcome === 'owned'`) with
 * confirmed license facts. Never produced for `conflict`, `unassigned`, `departed`,
 * or `deferred` identities.
 */
export interface EntraBillingProfileClassificationInput {
  readonly tenantId: string;
  readonly managedTenantId: string;
  readonly entraTenantId: string;
  readonly clientId: string;
  readonly mappingId: string;
  readonly snapshotId: string;
  readonly snapshotRevision: string;
  readonly entraObjectId: string;
  readonly matchedCriteria: EntraMatchedPartitionCriteria;
  readonly email: string | null;
  readonly userPrincipalName: string | null;
  readonly department: string | null;
  readonly companyName: string | null;
  readonly userType: 'Member' | 'Guest' | null;
  readonly jobTitle: string | null;
  readonly mailboxKind: 'shared' | null;
  readonly assignedLicenseSkuIds: readonly string[];
  readonly knownMemberGroupIds: readonly string[];
  readonly ownerChanged: boolean;
  readonly priorClientId: string | null;
  readonly priorProfileDroppedOnTransfer: boolean;
  /**
   * Structurally `null` in S4: no billing profile is required or assigned by the
   * projection, and any prior client's billing profile is never carried across a transfer.
   */
  readonly billingProfileId: null;
}

/**
 * Optional structured return value for a future client-local billing-profile classifier.
 */
export interface EntraBillingProfileClassificationResult {
  readonly billingProfileId: string | null;
  readonly reason?: string;
}

/**
 * Pure, read-only seam type for a future client-local billing-profile classifier.
 * S4 exports this contract without invoking or persisting any profile assignments.
 */
export type EntraBillingProfileClassifier = (
  input: EntraBillingProfileClassificationInput
) => EntraBillingProfileClassificationResult | string | null;

/**
 * Confirmed uniquely owned license holder belonging to a single client.
 */
export interface EntraClientLicenseHolder {
  readonly entraObjectId: string;
  /** Distinct, normalized (trimmed, lowercased), canonically sorted assigned SKU IDs. */
  readonly assignedLicenseSkuIds: readonly string[];
  readonly matchedCriteria: EntraMatchedPartitionCriteria;
  readonly billingProfileClassification: EntraBillingProfileClassificationInput;
}

/**
 * Unresolved and incomplete counts affecting a specific client projection.
 */
export interface EntraLicenseProjectionUnresolvedCounts {
  /** Ownership conflicts whose `competingOwners` include this client. */
  readonly conflictCount: number;
  /**
   * Deferred decisions affecting this client (directory-wide / pre-partition deferrals
   * plus mapping-scoped deferrals where this client is matched or indeterminate).
   */
  readonly deferredCount: number;
  /** Owned identities for this client whose `assignedLicenseSkuIds` were unavailable. */
  readonly missingLicenseFactsCount: number;
  /** Sum of `conflictCount + deferredCount + missingLicenseFactsCount`. */
  readonly total: number;
}

/**
 * Directory-wide evaluation summary across the full resolved snapshot.
 */
export interface EntraLicenseProjectionDirectoryCounts {
  readonly totalEvaluated: number;
  readonly ownedCount: number;
  readonly licensedHolderCount: number;
  readonly unlicensedOwnedUserCount: number;
  readonly conflictCount: number;
  readonly deferredCount: number;
  readonly excludedCount: number;
  readonly unmatchedCount: number;
  readonly departedCount: number;
  readonly missingLicenseFactsCount: number;
}

/**
 * Read-only per-client Microsoft 365 license-holder projection (F018, F019, F020).
 *
 * Completeness scoping:
 * `complete` is `true` iff:
 * 1. `snapshot.complete === true` and `snapshot.users.status === 'complete'`
 * 2. Zero deferred decisions affect this client (including directory-wide deferrals)
 * 3. Zero ownership conflicts have `competingOwners` including this client
 *    (an overlap strictly between sibling clients A and B makes A and B incomplete
 *    while leaving an unrelated sibling client C complete and still reporting the
 *    overlap in `directoryCounts.conflictCount`)
 * 4. Zero owned identities for this client have unavailable license facts
 */
export interface EntraClientLicenseHolderProjection {
  readonly key: EntraLicenseHolderProjectionKey;
  readonly tenantId: string;
  readonly managedTenantId: string;
  readonly entraTenantId: string;
  readonly clientId: string;
  readonly mappingId: string;
  readonly snapshotId: string;
  readonly snapshotRevision: string;
  readonly collectedAt: string;
  readonly complete: boolean;
  /** Always `!complete`. Downstream consumers must withhold totals when `true`. */
  readonly withholdTotals: boolean;
  readonly incompleteReasons: readonly EntraLicenseProjectionIncompleteReason[];
  readonly holders: readonly EntraClientLicenseHolder[];
  readonly holderCount: number;
  /** `holderCount` when `complete === true`, otherwise `null` to prevent false zeros. */
  readonly publishedHolderCount: number | null;
  readonly ownedUserCount: number;
  /** Confirmed owned users with `assignedLicenseSkuIds.length === 0` (distinct from missing license facts). */
  readonly unlicensedOwnedUserCount: number;
  /** Per-SKU counts derived strictly from confirmed `holders`. */
  readonly observedSkuCounts: Readonly<Record<string, number>>;
  /** `observedSkuCounts` when `complete === true`, otherwise `null` to prevent false zeros. */
  readonly publishedSkuCounts: Readonly<Record<string, number>> | null;
  readonly unresolvedCounts: EntraLicenseProjectionUnresolvedCounts;
  readonly directoryCounts: EntraLicenseProjectionDirectoryCounts;
  readonly billingProfileClassificationInputs: readonly EntraBillingProfileClassificationInput[];
  readonly warnings: readonly string[];
}

/**
 * Directory-level projection containing deterministic per-client projections for all
 * active sibling clients computed from a single `resolveDirectorySnapshotOwnership` pass.
 */
export interface EntraDirectoryLicenseHolderProjection {
  readonly tenantId: string;
  readonly managedTenantId: string;
  readonly entraTenantId: string;
  readonly snapshotId: string;
  readonly snapshotRevision: string;
  readonly collectedAt: string;
  readonly snapshotComplete: boolean;
  /**
   * `true` iff the snapshot is complete and there are zero directory-wide conflicts,
   * deferrals, or missing license facts across all sibling clients.
   */
  readonly complete: boolean;
  readonly withholdTotals: boolean;
  readonly incompleteReasons: readonly EntraLicenseProjectionIncompleteReason[];
  readonly clientsById: Readonly<Record<string, EntraClientLicenseHolderProjection>>;
  readonly clients: readonly EntraClientLicenseHolderProjection[];
  readonly directoryCounts: EntraLicenseProjectionDirectoryCounts;
  readonly absentKnownIdentityIds: readonly string[];
  readonly warnings: readonly string[];
}

export interface ProjectDirectoryLicenseHoldersInput {
  readonly tenantId: string;
  readonly managedTenantId: string;
  readonly snapshot: EntraDirectorySnapshot;
  readonly expectedSnapshotRevision?: string;
  readonly mappings: readonly EntraSiblingMappingRule[];
  readonly filterOptions?: EntraUserFilterOptions;
  readonly knownIdentityIds?: readonly string[] | ReadonlySet<string>;
  readonly priorOwnershipByObjectId?: EntraPriorOwnershipLookup;
}

export interface ProjectClientLicenseHoldersInput extends ProjectDirectoryLicenseHoldersInput {
  readonly clientId: string;
}

export type EntraPersistedMappingForProjection = Pick<
  EntraClientTenantMappingRow,
  'mapping_id' | 'client_id' | 'partition_criteria'
>;

export type EntraSnapshotReadOptions = Omit<
  EntraCollectDirectorySnapshotInput,
  'tenant' | 'managedTenantId' | 'entraTenantId' | 'siblingMappings' | 'includeGroupIds' | 'excludeGroupIds'
>;

export interface ReadDirectoryLicenseHoldersInput {
  readonly tenantId: string;
  readonly managedTenantId: string;
  /** Pre-collected directory snapshot. Required unless `adapter` is provided. */
  readonly snapshot?: EntraDirectorySnapshot;
  /** Provider adapter used to collect a fresh snapshot when `snapshot` is omitted. */
  readonly adapter?: EntraProviderAdapter;
  readonly snapshotOptions?: EntraSnapshotReadOptions;
  readonly expectedSnapshotRevision?: string;
  /** Optional override for directory eligibility filter options; defaults to DB settings. */
  readonly filterOptions?: EntraUserFilterOptions;
  readonly knownIdentityIds?: readonly string[] | ReadonlySet<string>;
  readonly priorOwnershipByObjectId?: EntraPriorOwnershipLookup;
}

export interface ReadClientLicenseHoldersInput extends ReadDirectoryLicenseHoldersInput {
  readonly clientId: string;
}

export type EntraPersistedPartitionCriteria = EntraMappingPartitionCriteria;
export type EntraResolverPartitionCriteria = EntraPartitionCriteria;
