import type { EntraSyncUser } from '../sync/types';

/**
 * Confirmed directory lifecycle status for an identity.
 * Only set `'deleted'` on authoritative deletion evidence (such as Graph delta
 * `@removed`), never inferred from missing pages or partial reads.
 */
export type EntraSnapshotDirectoryStatus = 'active' | 'deleted';

/**
 * Directory user attributes that can be individually marked unavailable when a
 * provider or delta payload omits them without complete prior facts.
 */
export type EntraSnapshotUserAttributeField =
  | 'email'
  | 'userPrincipalName'
  | 'department'
  | 'companyName'
  | 'accountEnabled'
  | 'userType'
  | 'assignedLicenses';

/**
 * Structured completeness failure reasons for snapshot user pages, deltas,
 * group catalogs, group memberships, and shared-mailbox classification.
 */
export type EntraSnapshotIncompleteReason =
  | 'missing_page'
  | 'page_fetch_failed'
  | 'truncated'
  | 'invalid_payload'
  | 'timeout'
  | 'incomplete_delta'
  | 'delta_not_supported'
  | 'missing_prior_facts'
  | 'unavailable'
  | 'group_read_failed'
  | 'group_not_found'
  | 'user_groups_read_failed'
  | 'next_link_loop'
  | 'unexpected_next_link'
  | 'credential_error';

/**
 * Explicit per-identity fact completeness.
 * Distinguishes a fully read user record from one with missing prior facts,
 * failed per-user group expansion, or unavailable partition attributes.
 */
export type EntraSnapshotUserCompleteness =
  | { readonly status: 'complete' }
  | {
      readonly status: 'incomplete';
      readonly reasons: readonly EntraSnapshotIncompleteReason[];
      readonly freshReadRequired: boolean;
      readonly unavailableFields?: readonly EntraSnapshotUserAttributeField[];
      readonly detail?: string;
    };

/**
 * Coherent directory snapshot user projection.
 * Extends `EntraSyncUser` with partition attributes (`department`, `companyName`),
 * distinct normalized `assignedLicenseSkuIds` (`[]` when confirmed empty vs `null`
 * when unavailable), authoritative deletion status, and per-user completeness.
 */
export interface EntraDirectorySnapshotUser extends EntraSyncUser {
  readonly department: string | null;
  readonly companyName: string | null;
  /**
   * Distinct normalized non-empty SKU identifiers extracted from `assignedLicenses`.
   * `[]` when `assignedLicenses` was present and empty; `null` when absent or unreadable.
   */
  readonly assignedLicenseSkuIds: readonly string[] | null;
  readonly directoryStatus: EntraSnapshotDirectoryStatus;
  readonly completeness: EntraSnapshotUserCompleteness;
}

export type EntraDirectoryGroupKind =
  | 'security'
  | 'microsoft365'
  | 'security_microsoft365';

export interface EntraDirectoryGroupMetadata {
  readonly id: string;
  readonly displayName: string | null;
  readonly securityEnabled: boolean;
  readonly groupTypes: readonly string[];
  readonly kind: EntraDirectoryGroupKind;
}

export type EntraDirectoryGroupCatalogFact =
  | {
      readonly status: 'known';
      readonly groups: readonly EntraDirectoryGroupMetadata[];
      readonly pages: number;
    }
  | {
      readonly status: 'unknown';
      readonly groups: readonly EntraDirectoryGroupMetadata[];
      readonly pages: number;
      readonly reasons: readonly EntraSnapshotIncompleteReason[];
      readonly detail?: string;
    }
  | {
      readonly status: 'not_requested';
      readonly groups: readonly EntraDirectoryGroupMetadata[];
      readonly pages: 0;
    };

/**
 * Per-group membership completeness fact.
 * A confirmed empty set (`status: 'known'`, `memberObjectIds: []`) is strictly
 * distinct from an unavailable, failed, or truncated read (`status: 'unknown'`).
 */
export type EntraDirectorySnapshotGroupMembership =
  | {
      readonly status: 'known';
      readonly groupId: string;
      readonly memberObjectIds: readonly string[];
      readonly pages: number;
    }
  | {
      readonly status: 'unknown';
      readonly groupId: string;
      readonly reason: EntraSnapshotIncompleteReason;
      readonly detail?: string;
      readonly pages?: number;
    };

/**
 * Explicit shared-mailbox classification completeness fact.
 * Never collapses unavailable detection into a confirmed empty set.
 */
export type EntraDirectorySharedMailboxFact =
  | {
      readonly status: 'known';
      readonly mailboxObjectIds: readonly string[];
    }
  | {
      readonly status: 'unknown';
      readonly reason: EntraSnapshotIncompleteReason;
      readonly detail?: string;
    };

export interface EntraDirectorySnapshotUsers {
  readonly status: 'complete' | 'incomplete';
  readonly pages: number;
  readonly items: readonly EntraDirectorySnapshotUser[];
  readonly reasons: readonly EntraSnapshotIncompleteReason[];
  readonly detail?: string;
}

/**
 * Minimal structural projection of a sibling rule accepted by snapshot collection
 * so `snapshot/` stays acyclic with `ownership/`.
 */
export interface EntraSnapshotSiblingRuleInput {
  readonly mappingId?: string;
  readonly clientId?: string;
  readonly partitionCriteria?: {
    readonly version: 1;
    readonly groupIds?: readonly string[];
    readonly mailDomains?: readonly string[];
    readonly upnSuffixes?: readonly string[];
    readonly departments?: readonly string[];
    readonly companyNames?: readonly string[];
  } | null;
}

export interface EntraCollectDirectorySnapshotInput {
  /** Alga PSA tenant ID (MSP). */
  readonly tenant: string;
  /** Internal or provider-scoped managed tenant identifier. */
  readonly managedTenantId: string;
  /**
   * External Microsoft Entra tenant ID when distinct from `managedTenantId`.
   * Defaults to `managedTenantId` when omitted.
   */
  readonly entraTenantId?: string;
  /**
   * Explicit group IDs to collect memberships for (security or Microsoft 365).
   * Combined with `siblingMappings[*].partitionCriteria.groupIds`, `includeGroupIds`,
   * and `excludeGroupIds`, deduplicated and normalized.
   */
  readonly requestedGroupIds?: readonly string[];
  /**
   * Sibling mapping rules whose referenced group IDs and attributes inform
   * snapshot collection and delta completeness checks.
   */
  readonly siblingMappings?: readonly EntraSnapshotSiblingRuleInput[];
  /** Optional directory-level eligibility filter group IDs. */
  readonly includeGroupIds?: readonly string[];
  /** Optional directory-level exclusion filter group IDs. */
  readonly excludeGroupIds?: readonly string[];
  /** Membership expansion mode. Defaults to `'transitive'`. */
  readonly membershipMode?: 'direct' | 'transitive';
  /** Read mode. Defaults to `'full'`. */
  readonly readMode?: 'full' | 'delta';
  /** Graph `/users/delta` continuation token for incremental delta reads. */
  readonly deltaLink?: string | null;
  /** Prior snapshot used to merge unchanged facts during `readMode: 'delta'`. */
  readonly priorSnapshot?: EntraDirectorySnapshot | null;
  /**
   * During `readMode: 'delta'`, when `true`, reuse known group memberships from
   * `priorSnapshot` instead of refetching groups live (missing/unknown prior groups
   * remain `status: 'unknown'`). Defaults to `false` (fetch requested groups live).
   */
  readonly reusePriorGroupMemberships?: boolean;
  /** Whether to read the directory group catalog (security + M365 Unified). Defaults to `true`. */
  readonly includeGroupCatalog?: boolean;
  /** Whether to probe shared-mailbox IDs. Defaults to `true`. */
  readonly includeSharedMailboxes?: boolean;
  /** Surface user request failures to callers that cannot use a partial preview. */
  readonly throwOnUserReadFailure?: boolean;
  /** Optional upper bound on user pages before marking the read truncated. */
  readonly maxUserPages?: number;
  /** Optional upper bound on pages per group membership read before marking truncated. */
  readonly maxGroupMemberPages?: number;
  /** Optional upper bound on group catalog pages before marking truncated. */
  readonly maxGroupCatalogPages?: number;
  readonly signal?: AbortSignal;
}

export interface EntraDirectorySnapshot {
  readonly snapshotId: string;
  readonly revision: string;
  readonly collectedAt: string;
  /** External Microsoft Entra tenant ID (distinct from Alga `tenant` and internal `managedTenantId`). */
  readonly entraTenantId: string;
  /** Managed tenant identifier supplied by the caller. */
  readonly managedTenantId: string;
  readonly connectionType: 'direct' | 'cipp';
  readonly readMode: 'full' | 'delta';
  readonly membershipMode: 'direct' | 'transitive';
  readonly deltaLink: string | null;
  readonly priorSnapshotRevision: string | null;
  readonly requestedGroupIds: readonly string[];
  readonly users: EntraDirectorySnapshotUsers;
  readonly groups: EntraDirectoryGroupCatalogFact;
  readonly groupMemberships: Readonly<Record<string, EntraDirectorySnapshotGroupMembership>>;
  readonly sharedMailboxes: EntraDirectorySharedMailboxFact;
  /**
   * `true` only when user collection, every requested group membership set,
   * and every identity record in the snapshot are proven complete.
   */
  readonly complete: boolean;
  readonly incompleteReasons: readonly EntraSnapshotIncompleteReason[];
  readonly freshReadIdentityIds: readonly string[];
}
