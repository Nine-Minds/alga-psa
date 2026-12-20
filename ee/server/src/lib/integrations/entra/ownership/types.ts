import type { EntraSyncUser } from '../sync/types';
import type { EntraFilteredOutUser, EntraUserFilterOptions } from '../sync/userFilterPipeline';
import type {
  EntraDirectorySnapshot,
  EntraSnapshotDirectoryStatus,
  EntraSnapshotIncompleteReason,
  EntraSnapshotUserAttributeField,
  EntraSnapshotUserCompleteness,
} from '../snapshot/types';

/**
 * External Microsoft Entra directory identity.
 * Kept distinct from Alga's `tenantId` (MSP) and `managedTenantId` (internal row ID).
 */
export interface EntraDirectoryIdentityKey {
  readonly entraTenantId: string;
  readonly entraObjectId: string;
}

/**
 * Confirmed directory lifecycle status for an identity.
 * Only set `'deleted'` on authoritative deletion evidence (never on incomplete reads).
 */
export type EntraDirectoryStatus = EntraSnapshotDirectoryStatus;

/**
 * Directory user facts consumed by the pure ownership resolver.
 * Compatible with `EntraSyncUser` and `EntraDirectorySnapshotUser`, extended with
 * optional partition attributes, license SKU IDs, authoritative deletion status,
 * and per-user completeness metadata.
 */
export interface EntraOwnershipDirectoryUser extends EntraSyncUser {
  readonly department?: string | null;
  readonly companyName?: string | null;
  readonly assignedLicenseSkuIds?: readonly string[] | null;
  readonly directoryStatus?: EntraDirectoryStatus;
  readonly completeness?: EntraSnapshotUserCompleteness;
}

/**
 * Versioned partition criteria stored on an active sibling client mapping.
 *
 * Semantics:
 * - Values within each populated field are OR alternatives.
 * - Populated fields on the same mapping row are combined with AND.
 * - `mailDomains` matches `email` only; `upnSuffixes` matches `userPrincipalName` only.
 */
export interface EntraPartitionCriteriaV1 {
  readonly version: 1;
  readonly groupIds?: readonly string[];
  readonly mailDomains?: readonly string[];
  readonly upnSuffixes?: readonly string[];
  readonly departments?: readonly string[];
  readonly companyNames?: readonly string[];
}

export type EntraPartitionCriteria = EntraPartitionCriteriaV1;

export interface NormalizedEntraPartitionCriteria {
  readonly version: 1;
  readonly groupIds: readonly string[];
  readonly mailDomains: readonly string[];
  readonly upnSuffixes: readonly string[];
  readonly departments: readonly string[];
  readonly companyNames: readonly string[];
}

/**
 * An active client mapping row participating in directory ownership resolution.
 */
export interface EntraSiblingMappingRule {
  readonly mappingId: string;
  readonly clientId: string;
  readonly partitionCriteria?: EntraPartitionCriteria | null;
}

/**
 * Group membership fact for a single security or Microsoft 365 group.
 *
 * Explicitly distinguishes a complete, confirmed membership set (`status: 'known'`,
 * where absence means confirmed non-membership) from unavailable or incomplete data
 * (`status: 'unknown'`).
 */
export type EntraGroupMembershipFact =
  | {
      readonly status: 'known';
      readonly memberObjectIds: ReadonlySet<string> | readonly string[];
    }
  | {
      readonly status: 'unknown';
      readonly reason?: string;
    };

export type EntraGroupMembershipFacts =
  | ReadonlyMap<string, EntraGroupMembershipFact>
  | Readonly<Record<string, EntraGroupMembershipFact>>;

export interface EntraMatchedPartitionCriteria {
  /** True only when matched by a single legacy sibling row with no configured selectors. */
  readonly legacyUnrestricted: boolean;
  readonly groupIds: readonly string[];
  readonly mailDomains: readonly string[];
  readonly upnSuffixes: readonly string[];
  readonly departments: readonly string[];
  readonly companyNames: readonly string[];
}

export interface EntraOwnershipMatch {
  readonly mappingId: string;
  readonly clientId: string;
  readonly matchedCriteria: EntraMatchedPartitionCriteria;
}

export interface EntraIndeterminateGroupRef {
  readonly groupId: string;
  readonly reason?: string;
}

export interface EntraIndeterminateMapping {
  readonly mappingId: string;
  readonly clientId: string;
  readonly unknownGroups: readonly EntraIndeterminateGroupRef[];
  readonly unavailableAttributes?: readonly EntraSnapshotUserAttributeField[];
}

/**
 * Pre-partition exclusion reasons delegated from `filterEntraUsers`, excluding
 * `account_disabled` which is promoted to a confirmed `departed` decision.
 */
export type EntraFilterExclusionReason = Exclude<
  EntraFilteredOutUser['reason'],
  'account_disabled'
>;

/**
 * Structured reasons explaining why ownership resolution for an identity was deferred
 * rather than committing an exclusion, ownership change, or inferred departure.
 */
export type EntraOwnershipDeferralReason =
  | 'unknown_group_membership'
  | 'incomplete_directory_read'
  | 'incomplete_delta'
  | 'incomplete_user_facts'
  | 'unavailable_attribute'
  | 'unknown_eligibility_group'
  | 'fresh_read_required';

export type EntraOwnershipDecision =
  | {
      readonly outcome: 'owned';
      readonly identity: EntraDirectoryIdentityKey;
      readonly owner: EntraOwnershipMatch;
    }
  | {
      readonly outcome: 'unassigned';
      readonly identity: EntraDirectoryIdentityKey;
      readonly reason: 'no_matching_rule';
    }
  | {
      readonly outcome: 'unassigned';
      readonly identity: EntraDirectoryIdentityKey;
      readonly reason: 'excluded';
      readonly exclusionReason: EntraFilterExclusionReason;
    }
  | {
      readonly outcome: 'conflict';
      readonly identity: EntraDirectoryIdentityKey;
      readonly competingOwners: readonly EntraOwnershipMatch[];
    }
  | {
      readonly outcome: 'departed';
      readonly identity: EntraDirectoryIdentityKey;
      readonly reason: 'disabled' | 'deleted';
    }
  | {
      readonly outcome: 'deferred';
      readonly identity: EntraDirectoryIdentityKey;
      readonly reason: EntraOwnershipDeferralReason;
      readonly reasons: readonly EntraOwnershipDeferralReason[];
      readonly matchedOwners: readonly EntraOwnershipMatch[];
      readonly indeterminateMappings: readonly EntraIndeterminateMapping[];
      readonly freshReadRequired: boolean;
      readonly missingFacts: readonly string[];
    };

export interface ResolveDirectoryOwnershipInput {
  readonly users: readonly EntraOwnershipDirectoryUser[];
  readonly mappings: readonly EntraSiblingMappingRule[];
  readonly groupMemberships?: EntraGroupMembershipFacts;
  readonly filterOptions?: EntraUserFilterOptions;
  /**
   * Optional prior/known Entra object IDs alongside an optional directory completeness
   * signal so incomplete reads explicitly defer absent identities instead of inferring departures.
   */
  readonly knownIdentityIds?: readonly string[] | ReadonlySet<string>;
  readonly directoryReadContext?: {
    readonly entraTenantId: string;
    readonly readMode: 'full' | 'delta';
    readonly usersComplete: boolean;
    readonly incompleteReasons?: readonly EntraSnapshotIncompleteReason[];
    readonly freshReadIdentityIds?: readonly string[];
  };
}

export interface ResolveDirectoryIdentityOwnershipInput {
  readonly user: EntraOwnershipDirectoryUser;
  readonly mappings: readonly EntraSiblingMappingRule[];
  readonly groupMemberships?: EntraGroupMembershipFacts;
  readonly filterOptions?: EntraUserFilterOptions;
}

export interface ResolveDirectoryOwnershipResult {
  readonly decisions: readonly EntraOwnershipDecision[];
  readonly unknownFieldCounts: {
    readonly userType: number;
    readonly assignedLicenseCount: number;
  };
  readonly warnings: readonly string[];
}

export interface ResolveDirectorySnapshotOwnershipInput {
  readonly snapshot: EntraDirectorySnapshot;
  readonly mappings: readonly EntraSiblingMappingRule[];
  readonly filterOptions?: EntraUserFilterOptions;
  /**
   * Previously known / prior-linked Entra object IDs (for example active contact links)
   * so any identity absent from an incomplete directory read or incomplete delta is
   * explicitly deferred with zero inferred departures.
   */
  readonly knownIdentityIds?: readonly string[] | ReadonlySet<string>;
}

export interface ResolveDirectorySnapshotOwnershipResult
  extends ResolveDirectoryOwnershipResult {
  readonly snapshotId: string;
  readonly snapshotRevision: string;
  readonly snapshotComplete: boolean;
  readonly snapshotIncompleteReasons: readonly EntraSnapshotIncompleteReason[];
  readonly absentKnownIdentityIds: readonly string[];
}
