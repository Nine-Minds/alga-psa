import { createHash, randomUUID } from 'node:crypto';
import type {
  EntraCollectDirectorySnapshotInput,
  EntraDirectoryGroupKind,
  EntraDirectorySnapshot,
  EntraDirectorySnapshotGroupMembership,
  EntraDirectorySnapshotUser,
  EntraDirectorySnapshotUsers,
  EntraSnapshotIncompleteReason,
  EntraSnapshotSiblingRuleInput,
  EntraSnapshotUserAttributeField,
} from './types';

function compareCanonical(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeSnapshotId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

export function dedupeReasons(
  reasons: Iterable<EntraSnapshotIncompleteReason>
): readonly EntraSnapshotIncompleteReason[] {
  return [...new Set(reasons)].sort(compareCanonical);
}

export function dedupeNormalizedIds(ids: Iterable<string>): readonly string[] {
  const seen = new Map<string, string>();
  for (const raw of ids) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    const key = normalizeSnapshotId(trimmed);
    if (key && !seen.has(key)) {
      seen.set(key, trimmed);
    }
  }
  return [...seen.values()].sort(compareCanonical);
}

/**
 * Extracts distinct normalized non-empty license SKU IDs from Graph/CIPP `assignedLicenses`.
 *
 * - Returns `null` when `assignedLicenses` is absent, null, non-array, or contains a
 *   non-empty entry without a readable string `skuId` (distinct from confirmed zero licenses).
 * - Returns `[]` when `assignedLicenses` is an empty array (confirmed zero licenses).
 */
export function extractAssignedLicenseSkuIds(
  rawAssignedLicenses: unknown
): readonly string[] | null {
  if (!Array.isArray(rawAssignedLicenses)) {
    return null;
  }
  if (rawAssignedLicenses.length === 0) {
    return [];
  }

  const skuIds = new Set<string>();
  for (const entry of rawAssignedLicenses) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return null;
    }
    const record = entry as Record<string, unknown>;
    const rawSkuId =
      typeof record.skuId === 'string'
        ? record.skuId
        : typeof record.SkuId === 'string'
          ? record.SkuId
          : null;
    const normalized = normalizeSnapshotId(rawSkuId);
    if (!normalized) {
      return null;
    }
    skuIds.add(normalized);
  }

  return [...skuIds].sort(compareCanonical);
}

/**
 * Classifies a directory group for Entra snapshot catalog inclusion.
 * Admits security groups (`securityEnabled === true`) and Microsoft 365 groups
 * (`groupTypes` containing `'Unified'`), excluding plain distribution lists.
 */
export function classifyDirectoryGroup(
  securityEnabled: boolean,
  groupTypes: readonly string[]
): EntraDirectoryGroupKind | null {
  const isUnified = groupTypes.some((type) => type.trim().toLowerCase() === 'unified');
  if (securityEnabled && isUnified) {
    return 'security_microsoft365';
  }
  if (isUnified) {
    return 'microsoft365';
  }
  if (securityEnabled) {
    return 'security';
  }
  return null;
}

/**
 * Collects, normalizes, deduplicates, and canonically sorts all group IDs required
 * by a snapshot request (explicit `requestedGroupIds`, sibling rules' `groupIds`,
 * and directory eligibility `includeGroupIds` / `excludeGroupIds`).
 */
export function collectRequestedGroupIds(
  input: Pick<
    EntraCollectDirectorySnapshotInput,
    'requestedGroupIds' | 'siblingMappings' | 'includeGroupIds' | 'excludeGroupIds'
  >
): {
  readonly normalizedIds: readonly string[];
  readonly rawByNormalizedId: ReadonlyMap<string, string>;
} {
  const rawByNormalizedId = new Map<string, string>();
  const register = (values: readonly string[] | undefined): void => {
    if (!values) return;
    for (const raw of values) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      const normalized = normalizeSnapshotId(trimmed);
      if (normalized && !rawByNormalizedId.has(normalized)) {
        rawByNormalizedId.set(normalized, trimmed);
      }
    }
  };

  register(input.requestedGroupIds);
  register(input.includeGroupIds);
  register(input.excludeGroupIds);
  if (input.siblingMappings) {
    for (const mapping of input.siblingMappings) {
      register(mapping.partitionCriteria?.groupIds);
    }
  }

  const normalizedIds = [...rawByNormalizedId.keys()].sort(compareCanonical);
  return { normalizedIds, rawByNormalizedId };
}

/**
 * Determines which user attribute fields are required by the supplied sibling rules
 * (in addition to core identity/lifecycle fields).
 */
export function collectSiblingRequiredAttributeFields(
  siblingMappings: readonly EntraSnapshotSiblingRuleInput[] | undefined
): ReadonlySet<EntraSnapshotUserAttributeField> {
  const required = new Set<EntraSnapshotUserAttributeField>();
  if (!siblingMappings) {
    return required;
  }
  for (const mapping of siblingMappings) {
    const criteria = mapping.partitionCriteria;
    if (!criteria) continue;
    if ((criteria.mailDomains?.length ?? 0) > 0) required.add('email');
    if ((criteria.upnSuffixes?.length ?? 0) > 0) required.add('userPrincipalName');
    if ((criteria.departments?.length ?? 0) > 0) required.add('department');
    if ((criteria.companyNames?.length ?? 0) > 0) required.add('companyName');
  }
  return required;
}

/**
 * Validates that a Graph continuation/delta URL is a well-formed HTTP(S) URL
 * matching the expected Graph base origin (prevents cross-origin redirects/SSRF).
 */
export function isSameOriginGraphUrl(candidateUrl: string, expectedBaseUrl: string): boolean {
  try {
    const expected = new URL(expectedBaseUrl);
    const candidate = new URL(candidateUrl);
    return (
      (candidate.protocol === 'https:' || candidate.protocol === 'http:') &&
      candidate.origin === expected.origin
    );
  } catch {
    return false;
  }
}

export function createSnapshotId(): string {
  return randomUUID();
}

export function createSnapshotRevision(input: {
  readonly snapshotId: string;
  readonly entraTenantId: string;
  readonly connectionType: 'direct' | 'cipp';
  readonly readMode: 'full' | 'delta';
  readonly collectedAt: string;
  readonly complete: boolean;
  readonly deltaLink: string | null;
  readonly userCount: number;
  readonly requestedGroupIds: readonly string[];
}): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        snapshotId: input.snapshotId,
        entraTenantId: input.entraTenantId,
        connectionType: input.connectionType,
        readMode: input.readMode,
        collectedAt: input.collectedAt,
        complete: input.complete,
        deltaLink: input.deltaLink,
        userCount: input.userCount,
        requestedGroupIds: input.requestedGroupIds,
      })
    )
    .digest('hex')
    .slice(0, 24);
  return `snap_v1_${digest}`;
}

/**
 * Summarizes overall snapshot completeness across users, requested group memberships,
 * and per-identity fresh-read flags.
 */
export function summarizeSnapshotCompleteness(input: {
  readonly users: EntraDirectorySnapshotUsers;
  readonly requestedGroupIds: readonly string[];
  readonly groupMemberships: Readonly<Record<string, EntraDirectorySnapshotGroupMembership>>;
  readonly extraFreshReadIdentityIds?: Iterable<string>;
}): {
  readonly complete: boolean;
  readonly incompleteReasons: readonly EntraSnapshotIncompleteReason[];
  readonly freshReadIdentityIds: readonly string[];
} {
  const reasons = new Set<EntraSnapshotIncompleteReason>();
  const freshReadIds = new Map<string, string>();

  const registerFreshRead = (id: string): void => {
    const trimmed = id.trim();
    const key = normalizeSnapshotId(trimmed);
    if (key && !freshReadIds.has(key)) {
      freshReadIds.set(key, trimmed);
    }
  };

  if (input.users.status === 'incomplete') {
    for (const reason of input.users.reasons) {
      reasons.add(reason);
    }
    if (input.users.reasons.length === 0) {
      reasons.add('unavailable');
    }
  }

  for (const user of input.users.items) {
    if (user.completeness.status === 'incomplete') {
      for (const reason of user.completeness.reasons) {
        reasons.add(reason);
      }
      if (user.completeness.freshReadRequired) {
        registerFreshRead(user.entraObjectId);
      }
    }
  }

  for (const groupId of input.requestedGroupIds) {
    const fact = input.groupMemberships[groupId];
    if (!fact) {
      reasons.add('unavailable');
      continue;
    }
    if (fact.status === 'unknown') {
      reasons.add(fact.reason);
    }
  }

  if (input.extraFreshReadIdentityIds) {
    for (const id of input.extraFreshReadIdentityIds) {
      registerFreshRead(id);
    }
  }

  const incompleteReasons = [...reasons].sort(compareCanonical);
  const freshReadIdentityIds = [...freshReadIds.values()].sort(compareCanonical);
  const complete =
    input.users.status === 'complete' &&
    incompleteReasons.length === 0 &&
    freshReadIdentityIds.length === 0;

  return {
    complete,
    incompleteReasons,
    freshReadIdentityIds,
  };
}

/**
 * Checks whether a prior snapshot belongs to the same external Entra tenant and
 * carries a complete user collection suitable for delta merging.
 */
export function isUsablePriorSnapshot(
  priorSnapshot: EntraDirectorySnapshot | null | undefined,
  entraTenantId: string
): priorSnapshot is EntraDirectorySnapshot {
  if (!priorSnapshot) {
    return false;
  }
  const priorTenant = normalizeSnapshotId(priorSnapshot.entraTenantId);
  const expectedTenant = normalizeSnapshotId(entraTenantId);
  if (!priorTenant || !expectedTenant || priorTenant !== expectedTenant) {
    return false;
  }
  return priorSnapshot.users.status === 'complete';
}

export function indexCompletePriorUsers(
  priorSnapshot: EntraDirectorySnapshot | null | undefined,
  entraTenantId: string
): ReadonlyMap<string, EntraDirectorySnapshotUser> {
  const index = new Map<string, EntraDirectorySnapshotUser>();
  if (!priorSnapshot) {
    return index;
  }
  const priorTenant = normalizeSnapshotId(priorSnapshot.entraTenantId);
  const expectedTenant = normalizeSnapshotId(entraTenantId);
  if (!priorTenant || !expectedTenant || priorTenant !== expectedTenant) {
    return index;
  }
  for (const user of priorSnapshot.users.items) {
    const key = normalizeSnapshotId(user.entraObjectId);
    if (key && user.completeness.status === 'complete' && user.directoryStatus !== 'deleted') {
      index.set(key, user);
    }
  }
  return index;
}
