import type { EntraSyncUser } from '../sync/types';
import type { EntraFilteredOutUser, EntraUserFilterOptions } from '../sync/userFilterPipeline';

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
export type EntraDirectoryStatus = 'active' | 'deleted';

/**
 * Directory user facts consumed by the pure ownership resolver.
 * Compatible with `EntraSyncUser`, extended with optional partition attributes
 * and explicit confirmed deletion status.
 */
export interface EntraOwnershipDirectoryUser extends EntraSyncUser {
  readonly department?: string | null;
  readonly companyName?: string | null;
  readonly directoryStatus?: EntraDirectoryStatus;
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
}

/**
 * Pre-partition exclusion reasons delegated from `filterEntraUsers`, excluding
 * `account_disabled` which is promoted to a confirmed `departed` decision.
 */
export type EntraFilterExclusionReason = Exclude<
  EntraFilteredOutUser['reason'],
  'account_disabled'
>;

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
      readonly outcome: 'incomplete';
      readonly identity: EntraDirectoryIdentityKey;
      readonly reason: 'unknown_group_membership';
      readonly matchedOwners: readonly EntraOwnershipMatch[];
      readonly indeterminateMappings: readonly EntraIndeterminateMapping[];
    };

export interface ResolveDirectoryOwnershipInput {
  readonly users: readonly EntraOwnershipDirectoryUser[];
  readonly mappings: readonly EntraSiblingMappingRule[];
  readonly groupMemberships?: EntraGroupMembershipFacts;
  readonly filterOptions?: EntraUserFilterOptions;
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
