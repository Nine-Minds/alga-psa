import {
  ENTRA_MAPPING_PARTITION_CRITERIA_VERSION,
  type EntraMappingPartitionCriteria,
} from '../../../../interfaces/entra.interfaces';
import {
  compareCanonical,
  normalizeEntraId,
  resolveDirectorySnapshotOwnership,
  type EntraMatchedPartitionCriteria,
  type EntraOwnershipDecision,
  type EntraPartitionCriteria,
  type EntraSiblingMappingRule,
} from '../ownership';
import type {
  EntraDirectorySnapshot,
  EntraDirectorySnapshotUser,
} from '../snapshot/types';
import type { EntraUserFilterOptions } from '../sync/userFilterPipeline';
import type {
  EntraBillingProfileClassificationInput,
  EntraClientLicenseHolder,
  EntraClientLicenseHolderProjection,
  EntraDirectoryLicenseHolderProjection,
  EntraLicenseHolderProjectionKey,
  EntraLicenseProjectionDirectoryCounts,
  EntraLicenseProjectionIncompleteReason,
  EntraPersistedMappingForProjection,
  EntraPriorOwnershipContext,
  EntraPriorOwnershipLookup,
  ProjectClientLicenseHoldersInput,
  ProjectDirectoryLicenseHoldersInput,
} from './types';

interface ValidatedMappingRule {
  readonly mappingId: string;
  readonly clientId: string;
  readonly rule: EntraSiblingMappingRule;
}

interface NormalizedPriorOwnership {
  readonly clientId: string;
  readonly billingProfileId: string | null;
}

interface MutableClientAccumulator {
  readonly mappingId: string;
  readonly clientId: string;
  readonly holdersByObjectKey: Map<
    string,
    {
      readonly entraObjectId: string;
      readonly skuIds: Set<string>;
      readonly matchedCriteria: EntraMatchedPartitionCriteria;
      readonly user: EntraDirectorySnapshotUser;
    }
  >;
  readonly unlicensedOwnedKeys: Set<string>;
  readonly missingLicenseKeys: Set<string>;
  readonly ownedKeys: Set<string>;
  conflictCount: number;
  deferredCount: number;
  readonly incompleteReasons: Set<EntraLicenseProjectionIncompleteReason>;
}

function requireNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Entra license holder projection requires a non-empty ${fieldName}.`);
  }
  return value.trim();
}

function dedupeIncompleteReasons(
  reasons: Iterable<EntraLicenseProjectionIncompleteReason>
): readonly EntraLicenseProjectionIncompleteReason[] {
  return [...new Set(reasons)].sort(compareCanonical);
}

/**
 * Maps S1 persisted `partition_criteria` (`emailDomains`) to the S2 ownership
 * resolver's `EntraPartitionCriteria` (`mailDomains`) without dropping fields.
 */
export function toResolverPartitionCriteria(
  persisted: EntraMappingPartitionCriteria | null | undefined
): EntraPartitionCriteria | null {
  if (persisted == null) {
    return null;
  }

  if (persisted.version !== ENTRA_MAPPING_PARTITION_CRITERIA_VERSION) {
    throw new Error(
      `Unsupported persisted Entra partition criteria version: ${String((persisted as { version?: unknown }).version)}`
    );
  }

  return {
    version: 1,
    groupIds: [...persisted.groupIds],
    mailDomains: [...persisted.emailDomains],
    upnSuffixes: [...persisted.upnSuffixes],
    departments: [...persisted.departments],
    companyNames: [...persisted.companyNames],
  };
}

/**
 * Converts a persisted active mapped `entra_client_tenant_mappings` row into an
 * S2 `EntraSiblingMappingRule`, preserving `emailDomains -> mailDomains`.
 */
export function toResolverSiblingMappingRule(
  row: EntraPersistedMappingForProjection
): EntraSiblingMappingRule {
  const mappingId = requireNonEmptyString(row.mapping_id, 'mapping_id');
  const clientId = requireNonEmptyString(row.client_id, 'client_id');

  return {
    mappingId,
    clientId,
    partitionCriteria: toResolverPartitionCriteria(row.partition_criteria),
  };
}

function validateAndCanonicalizeMappings(
  mappings: readonly EntraSiblingMappingRule[]
): readonly ValidatedMappingRule[] {
  if (!Array.isArray(mappings)) {
    throw new Error('Entra license holder projection requires mappings to be an array.');
  }

  const seenClientIds = new Set<string>();
  const seenMappingIds = new Set<string>();
  const validated: ValidatedMappingRule[] = [];

  for (let index = 0; index < mappings.length; index += 1) {
    const raw = mappings[index];
    if (!raw || typeof raw !== 'object') {
      throw new Error(`Invalid Entra sibling mapping rule at index ${index}.`);
    }

    const mappingId = requireNonEmptyString(raw.mappingId, `mappings[${index}].mappingId`);
    const clientId = requireNonEmptyString(raw.clientId, `mappings[${index}].clientId`);
    const clientKey = normalizeEntraId(clientId)!;
    const mappingKey = normalizeEntraId(mappingId)!;

    if (seenClientIds.has(clientKey)) {
      throw new Error(
        `Duplicate active clientId "${clientId}" in Entra sibling mapping rules; each client may appear at most once per managed directory.`
      );
    }
    if (seenMappingIds.has(mappingKey)) {
      throw new Error(
        `Duplicate mappingId "${mappingId}" in Entra sibling mapping rules.`
      );
    }

    seenClientIds.add(clientKey);
    seenMappingIds.add(mappingKey);
    validated.push({
      mappingId,
      clientId,
      rule: {
        mappingId,
        clientId,
        partitionCriteria: raw.partitionCriteria,
      },
    });
  }

  return validated.sort((a, b) => compareCanonical(a.clientId, b.clientId));
}

function normalizePriorOwnershipLookup(
  lookup: EntraPriorOwnershipLookup | undefined
): ReadonlyMap<string, NormalizedPriorOwnership> {
  const normalized = new Map<string, NormalizedPriorOwnership>();
  if (!lookup) {
    return normalized;
  }

  const entries: Iterable<[string, EntraPriorOwnershipContext]> =
    lookup instanceof Map ? lookup.entries() : Object.entries(lookup);

  for (const [rawObjectId, context] of entries) {
    const objectKey = normalizeEntraId(rawObjectId);
    if (!objectKey) {
      throw new Error(
        'priorOwnershipByObjectId contains an empty Entra object ID key.'
      );
    }
    if (!context || typeof context !== 'object') {
      throw new Error(
        `Invalid prior ownership context for Entra object ID "${rawObjectId}".`
      );
    }
    const clientId = requireNonEmptyString(
      context.clientId,
      `priorOwnershipByObjectId["${rawObjectId}"].clientId`
    );
    const billingProfileId =
      typeof context.billingProfileId === 'string' && context.billingProfileId.trim().length > 0
        ? context.billingProfileId.trim()
        : null;

    normalized.set(objectKey, { clientId, billingProfileId });
  }

  return normalized;
}

function buildKnownMemberGroupsByObjectId(
  snapshot: EntraDirectorySnapshot
): ReadonlyMap<string, readonly string[]> {
  const groupsByObjectKey = new Map<string, Set<string>>();

  for (const [rawKey, fact] of Object.entries(snapshot.groupMemberships)) {
    if (!fact || fact.status !== 'known') {
      continue;
    }
    const groupId = normalizeEntraId(fact.groupId) ?? normalizeEntraId(rawKey);
    if (!groupId) {
      continue;
    }
    for (const rawMemberId of fact.memberObjectIds) {
      const memberKey = normalizeEntraId(rawMemberId);
      if (!memberKey) {
        continue;
      }
      let groups = groupsByObjectKey.get(memberKey);
      if (!groups) {
        groups = new Set<string>();
        groupsByObjectKey.set(memberKey, groups);
      }
      groups.add(groupId);
    }
  }

  const sortedMap = new Map<string, readonly string[]>();
  for (const [memberKey, groups] of groupsByObjectKey.entries()) {
    sortedMap.set(memberKey, [...groups].sort(compareCanonical));
  }
  return sortedMap;
}

function buildKnownSharedMailboxIdSet(
  snapshot: EntraDirectorySnapshot,
  filterOptions: EntraUserFilterOptions | undefined
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (snapshot.sharedMailboxes.status === 'known') {
    for (const rawId of snapshot.sharedMailboxes.mailboxObjectIds) {
      const key = normalizeEntraId(rawId);
      if (key) ids.add(key);
    }
  }
  if (filterOptions?.sharedMailboxIds) {
    for (const rawId of filterOptions.sharedMailboxIds) {
      const key = normalizeEntraId(rawId);
      if (key) ids.add(key);
    }
  }
  return ids;
}

/**
 * Extracts confirmed, distinct, normalized (trimmed + lowercased), canonically sorted SKU IDs.
 *
 * Returns `null` when license facts are unavailable (`assignedLicenseSkuIds === null`,
 * `'assignedLicenses'` listed in `completeness.unavailableFields`, or a non-string / blank
 * SKU entry). Never coerces missing license facts to `[]`.
 */
function extractConfirmedLicenseSkuIds(
  user: EntraDirectorySnapshotUser
): readonly string[] | null {
  if (
    user.completeness.status === 'incomplete' &&
    user.completeness.unavailableFields?.includes('assignedLicenses')
  ) {
    return null;
  }

  const rawSkus = user.assignedLicenseSkuIds;
  if (!Array.isArray(rawSkus)) {
    return null;
  }

  if (rawSkus.length === 0) {
    return [];
  }

  const normalized = new Set<string>();
  for (const rawSku of rawSkus) {
    const skuId = normalizeEntraId(rawSku);
    if (skuId === null) {
      return null;
    }
    normalized.add(skuId);
  }

  return [...normalized].sort(compareCanonical);
}

function buildSortedSkuCounts(
  holders: readonly EntraClientLicenseHolder[]
): Readonly<Record<string, number>> {
  const counts = new Map<string, number>();
  for (const holder of holders) {
    for (const skuId of holder.assignedLicenseSkuIds) {
      counts.set(skuId, (counts.get(skuId) ?? 0) + 1);
    }
  }

  const sortedRecord: Record<string, number> = {};
  for (const skuId of [...counts.keys()].sort(compareCanonical)) {
    sortedRecord[skuId] = counts.get(skuId)!;
  }
  return sortedRecord;
}

function resolveAffectedDeferredClientIds(
  decision: Extract<EntraOwnershipDecision, { readonly outcome: 'deferred' }>,
  allClientIds: readonly string[]
): readonly string[] {
  // Pre-partition / directory-wide deferrals (incomplete directory read, incomplete delta,
  // unknown eligibility group, freshReadRequired before partition matching, or unavailable
  // pre-partition attribute) affect every sibling client in the directory.
  if (decision.indeterminateMappings.length === 0) {
    return allClientIds;
  }

  const affected = new Set<string>();
  for (const indeterminate of decision.indeterminateMappings) {
    affected.add(indeterminate.clientId);
  }
  for (const matched of decision.matchedOwners) {
    affected.add(matched.clientId);
  }
  return [...affected].sort(compareCanonical);
}

/**
 * Pure, zero-I/O directory-level Microsoft 365 license-holder projection (F018, F019, F020).
 *
 * Executes `resolveDirectorySnapshotOwnership` exactly once over the supplied S3 snapshot
 * and complete active sibling rule set, then projects deterministic, disjoint per-client
 * license holders, completeness signals, unresolved counts, and billing-profile
 * classification inputs with zero contact-creation prerequisites and zero writes.
 */
export function projectDirectoryLicenseHolders(
  input: ProjectDirectoryLicenseHoldersInput
): EntraDirectoryLicenseHolderProjection {
  const tenantId = requireNonEmptyString(input.tenantId, 'tenantId');
  const managedTenantId = requireNonEmptyString(input.managedTenantId, 'managedTenantId');

  if (!input.snapshot || typeof input.snapshot !== 'object') {
    throw new Error('Entra license holder projection requires a directory snapshot.');
  }

  const snapshot = input.snapshot;
  const snapshotManagedTenantId = requireNonEmptyString(
    snapshot.managedTenantId,
    'snapshot.managedTenantId'
  );
  if (normalizeEntraId(snapshotManagedTenantId) !== normalizeEntraId(managedTenantId)) {
    throw new Error(
      `Snapshot managedTenantId "${snapshotManagedTenantId}" does not match requested managedTenantId "${managedTenantId}".`
    );
  }

  const entraTenantId = requireNonEmptyString(snapshot.entraTenantId, 'snapshot.entraTenantId');
  const snapshotId = requireNonEmptyString(snapshot.snapshotId, 'snapshot.snapshotId');
  const snapshotRevision = requireNonEmptyString(snapshot.revision, 'snapshot.revision');
  const collectedAt = requireNonEmptyString(snapshot.collectedAt, 'snapshot.collectedAt');

  if (input.expectedSnapshotRevision !== undefined) {
    const expectedRevision = requireNonEmptyString(
      input.expectedSnapshotRevision,
      'expectedSnapshotRevision'
    );
    if (expectedRevision !== snapshotRevision) {
      throw new Error(
        `Snapshot revision mismatch: expected "${expectedRevision}", received "${snapshotRevision}".`
      );
    }
  }

  const validatedMappings = validateAndCanonicalizeMappings(input.mappings);
  const priorOwnershipMap = normalizePriorOwnershipLookup(input.priorOwnershipByObjectId);

  const resolution = resolveDirectorySnapshotOwnership({
    snapshot,
    mappings: validatedMappings.map((entry) => entry.rule),
    filterOptions: input.filterOptions,
    knownIdentityIds: input.knownIdentityIds,
  });

  const knownMemberGroupsByObjectId = buildKnownMemberGroupsByObjectId(snapshot);
  const knownSharedMailboxIds = buildKnownSharedMailboxIdSet(snapshot, input.filterOptions);

  const snapshotIsComplete = snapshot.complete === true && snapshot.users.status === 'complete';
  const baseSnapshotReasons: EntraLicenseProjectionIncompleteReason[] = [];
  if (!snapshotIsComplete) {
    baseSnapshotReasons.push('incomplete_directory_snapshot');
    for (const reason of snapshot.incompleteReasons) {
      baseSnapshotReasons.push(reason);
    }
    for (const reason of snapshot.users.reasons) {
      baseSnapshotReasons.push(reason);
    }
  }

  const clientAccumulators = new Map<string, MutableClientAccumulator>();
  const allClientIds: string[] = [];

  for (const mapping of validatedMappings) {
    allClientIds.push(mapping.clientId);
    clientAccumulators.set(mapping.clientId, {
      mappingId: mapping.mappingId,
      clientId: mapping.clientId,
      holdersByObjectKey: new Map(),
      unlicensedOwnedKeys: new Set(),
      missingLicenseKeys: new Set(),
      ownedKeys: new Set(),
      conflictCount: 0,
      deferredCount: 0,
      incompleteReasons: new Set(baseSnapshotReasons),
    });
  }

  const directoryIncompleteReasons = new Set<EntraLicenseProjectionIncompleteReason>(
    baseSnapshotReasons
  );
  const claimedOwnerByObjectKey = new Map<string, string>();

  let ownedCount = 0;
  let conflictCount = 0;
  let deferredCount = 0;
  let excludedCount = 0;
  let unmatchedCount = 0;
  let departedCount = 0;

  for (let index = 0; index < resolution.decisions.length; index += 1) {
    const decision = resolution.decisions[index];
    const sourceUser =
      index < snapshot.users.items.length ? snapshot.users.items[index] : null;

    if (decision.outcome === 'owned') {
      ownedCount += 1;

      const accumulator = clientAccumulators.get(decision.owner.clientId);
      if (!accumulator) {
        throw new Error(
          `Resolver returned unknown owning clientId "${decision.owner.clientId}" not present in active sibling mappings.`
        );
      }

      const rawObjectId = requireNonEmptyString(
        decision.identity.entraObjectId,
        'decision.identity.entraObjectId'
      );
      const objectKey = normalizeEntraId(rawObjectId)!;
      const priorClaim = claimedOwnerByObjectKey.get(objectKey);
      if (priorClaim && priorClaim !== decision.owner.clientId) {
        throw new Error(
          `Inconsistent snapshot contains duplicate Entra object ID "${rawObjectId}" resolved to multiple clients ("${priorClaim}" and "${decision.owner.clientId}").`
        );
      }
      claimedOwnerByObjectKey.set(objectKey, decision.owner.clientId);
      accumulator.ownedKeys.add(objectKey);

      const confirmedSkus = sourceUser ? extractConfirmedLicenseSkuIds(sourceUser) : null;
      if (confirmedSkus === null || !sourceUser) {
        accumulator.holdersByObjectKey.delete(objectKey);
        accumulator.unlicensedOwnedKeys.delete(objectKey);
        accumulator.missingLicenseKeys.add(objectKey);
        accumulator.incompleteReasons.add('unavailable_license_facts');
        directoryIncompleteReasons.add('unavailable_license_facts');
        continue;
      }

      // If an earlier duplicate snapshot row for this same identity already had unavailable
      // license facts, keep it flagged as missing license facts rather than silently counting it.
      if (accumulator.missingLicenseKeys.has(objectKey)) {
        continue;
      }

      if (confirmedSkus.length === 0) {
        if (!accumulator.holdersByObjectKey.has(objectKey)) {
          accumulator.unlicensedOwnedKeys.add(objectKey);
        }
        continue;
      }

      accumulator.unlicensedOwnedKeys.delete(objectKey);
      const existingHolder = accumulator.holdersByObjectKey.get(objectKey);
      if (existingHolder) {
        for (const skuId of confirmedSkus) {
          existingHolder.skuIds.add(skuId);
        }
      } else {
        accumulator.holdersByObjectKey.set(objectKey, {
          entraObjectId: rawObjectId,
          skuIds: new Set(confirmedSkus),
          matchedCriteria: decision.owner.matchedCriteria,
          user: sourceUser,
        });
      }
      continue;
    }

    if (decision.outcome === 'conflict') {
      conflictCount += 1;
      directoryIncompleteReasons.add('unresolved_ownership_conflict');
      for (const competingOwner of decision.competingOwners) {
        const accumulator = clientAccumulators.get(competingOwner.clientId);
        if (accumulator) {
          accumulator.conflictCount += 1;
          accumulator.incompleteReasons.add('unresolved_ownership_conflict');
        }
      }
      continue;
    }

    if (decision.outcome === 'deferred') {
      deferredCount += 1;
      directoryIncompleteReasons.add('deferred_ownership_decision');
      const affectedClients = resolveAffectedDeferredClientIds(decision, allClientIds);
      for (const clientId of affectedClients) {
        const accumulator = clientAccumulators.get(clientId);
        if (accumulator) {
          accumulator.deferredCount += 1;
          accumulator.incompleteReasons.add('deferred_ownership_decision');
        }
      }
      continue;
    }

    if (decision.outcome === 'departed') {
      departedCount += 1;
      continue;
    }

    if (decision.reason === 'excluded') {
      excludedCount += 1;
    } else {
      unmatchedCount += 1;
    }
  }

  let totalLicensedHolderCount = 0;
  let totalUnlicensedOwnedUserCount = 0;
  let totalMissingLicenseFactsCount = 0;
  for (const accumulator of clientAccumulators.values()) {
    totalLicensedHolderCount += accumulator.holdersByObjectKey.size;
    totalUnlicensedOwnedUserCount += accumulator.unlicensedOwnedKeys.size;
    totalMissingLicenseFactsCount += accumulator.missingLicenseKeys.size;
  }

  const directoryCounts: EntraLicenseProjectionDirectoryCounts = {
    totalEvaluated: resolution.decisions.length,
    ownedCount,
    licensedHolderCount: totalLicensedHolderCount,
    unlicensedOwnedUserCount: totalUnlicensedOwnedUserCount,
    conflictCount,
    deferredCount,
    excludedCount,
    unmatchedCount,
    departedCount,
    missingLicenseFactsCount: totalMissingLicenseFactsCount,
  };

  const warnings = [...resolution.warnings];
  const clients: EntraClientLicenseHolderProjection[] = [];
  const clientsById: Record<string, EntraClientLicenseHolderProjection> = {};

  for (const mapping of validatedMappings) {
    const accumulator = clientAccumulators.get(mapping.clientId)!;
    const key: EntraLicenseHolderProjectionKey = {
      tenantId,
      managedTenantId,
      entraTenantId,
      clientId: mapping.clientId,
      mappingId: mapping.mappingId,
      snapshotId,
      snapshotRevision,
      collectedAt,
    };

    const sortedHolderKeys = [...accumulator.holdersByObjectKey.keys()].sort(compareCanonical);
    const holders: EntraClientLicenseHolder[] = [];
    const classificationInputs: EntraBillingProfileClassificationInput[] = [];

    for (const objectKey of sortedHolderKeys) {
      const entry = accumulator.holdersByObjectKey.get(objectKey)!;
      const assignedLicenseSkuIds = [...entry.skuIds].sort(compareCanonical);
      const priorOwner = priorOwnershipMap.get(objectKey) ?? null;
      const ownerChanged =
        priorOwner !== null &&
        normalizeEntraId(priorOwner.clientId) !== normalizeEntraId(mapping.clientId);
      const priorProfileDroppedOnTransfer =
        ownerChanged && priorOwner !== null && priorOwner.billingProfileId !== null;
      const effectiveMailboxKind: 'shared' | null =
        entry.user.mailboxKind === 'shared' || knownSharedMailboxIds.has(objectKey)
          ? 'shared'
          : null;

      const classificationInput: EntraBillingProfileClassificationInput = {
        tenantId,
        managedTenantId,
        entraTenantId,
        clientId: mapping.clientId,
        mappingId: mapping.mappingId,
        snapshotId,
        snapshotRevision,
        entraObjectId: entry.entraObjectId,
        matchedCriteria: entry.matchedCriteria,
        email: entry.user.email,
        userPrincipalName: entry.user.userPrincipalName,
        department: entry.user.department,
        companyName: entry.user.companyName,
        userType: entry.user.userType ?? null,
        jobTitle: entry.user.jobTitle,
        mailboxKind: effectiveMailboxKind,
        assignedLicenseSkuIds,
        knownMemberGroupIds: knownMemberGroupsByObjectId.get(objectKey) ?? [],
        ownerChanged,
        priorClientId: priorOwner ? priorOwner.clientId : null,
        priorProfileDroppedOnTransfer,
        billingProfileId: null,
      };

      holders.push({
        entraObjectId: entry.entraObjectId,
        assignedLicenseSkuIds,
        matchedCriteria: entry.matchedCriteria,
        billingProfileClassification: classificationInput,
      });
      classificationInputs.push(classificationInput);
    }

    const missingLicenseFactsCount = accumulator.missingLicenseKeys.size;
    const unresolvedTotal =
      accumulator.conflictCount + accumulator.deferredCount + missingLicenseFactsCount;
    const incompleteReasons = dedupeIncompleteReasons(accumulator.incompleteReasons);
    const complete =
      snapshotIsComplete &&
      accumulator.conflictCount === 0 &&
      accumulator.deferredCount === 0 &&
      missingLicenseFactsCount === 0;
    const observedSkuCounts = buildSortedSkuCounts(holders);

    const clientProjection: EntraClientLicenseHolderProjection = {
      key,
      tenantId,
      managedTenantId,
      entraTenantId,
      clientId: mapping.clientId,
      mappingId: mapping.mappingId,
      snapshotId,
      snapshotRevision,
      collectedAt,
      complete,
      withholdTotals: !complete,
      incompleteReasons,
      holders,
      holderCount: holders.length,
      publishedHolderCount: complete ? holders.length : null,
      ownedUserCount: accumulator.ownedKeys.size,
      unlicensedOwnedUserCount: accumulator.unlicensedOwnedKeys.size,
      observedSkuCounts,
      publishedSkuCounts: complete ? { ...observedSkuCounts } : null,
      unresolvedCounts: {
        conflictCount: accumulator.conflictCount,
        deferredCount: accumulator.deferredCount,
        missingLicenseFactsCount,
        total: unresolvedTotal,
      },
      directoryCounts,
      billingProfileClassificationInputs: classificationInputs,
      warnings,
    };

    clients.push(clientProjection);
    clientsById[mapping.clientId] = clientProjection;
  }

  const directoryComplete =
    snapshotIsComplete &&
    conflictCount === 0 &&
    deferredCount === 0 &&
    totalMissingLicenseFactsCount === 0;

  return {
    tenantId,
    managedTenantId,
    entraTenantId,
    snapshotId,
    snapshotRevision,
    collectedAt,
    snapshotComplete: snapshotIsComplete,
    complete: directoryComplete,
    withholdTotals: !directoryComplete,
    incompleteReasons: dedupeIncompleteReasons(directoryIncompleteReasons),
    clientsById,
    clients,
    directoryCounts,
    absentKnownIdentityIds: resolution.absentKnownIdentityIds,
    warnings,
  };
}

/**
 * Slices a single client's projection from a previously computed directory projection
 * without re-running the ownership resolver. Fails fast if `clientId` is blank or unmapped.
 */
export function selectClientLicenseHolderProjection(
  directoryProjection: EntraDirectoryLicenseHolderProjection,
  clientId: string
): EntraClientLicenseHolderProjection {
  const targetClientId = requireNonEmptyString(clientId, 'clientId');
  const projection = directoryProjection.clientsById[targetClientId];
  if (!projection) {
    throw new Error(
      `Client "${targetClientId}" has no active Entra mapping in managed directory "${directoryProjection.managedTenantId}".`
    );
  }
  return projection;
}

/**
 * Pure, zero-I/O per-client Microsoft 365 license-holder projection (F018, F019, F020).
 *
 * Evaluates the full sibling mapping set once via `projectDirectoryLicenseHolders` and
 * returns the projection for the requested `clientId`. Fails fast if `clientId` is blank
 * or does not correspond to a mapping in `mappings`.
 */
export function projectClientLicenseHolders(
  input: ProjectClientLicenseHoldersInput
): EntraClientLicenseHolderProjection {
  const targetClientId = requireNonEmptyString(input.clientId, 'clientId');
  const directoryProjection = projectDirectoryLicenseHolders(input);
  return selectClientLicenseHolderProjection(directoryProjection, targetClientId);
}
