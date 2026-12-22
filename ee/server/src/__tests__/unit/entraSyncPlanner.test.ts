import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntraDirectorySnapshot, EntraDirectorySnapshotUser } from '@ee/lib/integrations/entra/snapshot/types';
import { EMPTY_ENTRA_USER_FILTER_CONFIG, type EntraUserFilterConfig } from '@ee/lib/integrations/entra/sync/userFilterConfig';
import {
  planDirectorySyncTransitions,
  type EntraPriorCanonicalLink,
  type EntraSyncPlannedMapping,
} from '@ee/lib/integrations/entra/sync/syncPlanner';
import { toResolverPartitionCriteria } from '@ee/lib/integrations/entra/projection/projectLicenseHolders';
import {
  ENTRA_OWNERSHIP_CONFLICT_REASON,
  ENTRA_OWNERSHIP_RESOLVED_ACTION,
  clearResolvedEntraOwnershipConflictsWithDb,
  queueEntraOwnershipConflictWithDb,
  reconcileEntraOwnershipConflictQueueWithDb,
} from '@ee/lib/integrations/entra/reconciliationQueueService';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

function makeUser(
  entraObjectId: string,
  overrides: Partial<EntraDirectorySnapshotUser> = {}
): EntraDirectorySnapshotUser {
  const email = overrides.email !== undefined ? overrides.email : `${entraObjectId}@contoso.test`;
  return {
    entraTenantId: 'entra-dir-1',
    entraObjectId,
    userPrincipalName: overrides.userPrincipalName !== undefined ? overrides.userPrincipalName : email,
    email,
    displayName: overrides.displayName ?? `User ${entraObjectId}`,
    givenName: 'Test',
    surname: entraObjectId,
    accountEnabled: overrides.accountEnabled ?? true,
    userType: overrides.userType !== undefined ? overrides.userType : 'Member',
    assignedLicenseCount: overrides.assignedLicenseCount !== undefined ? overrides.assignedLicenseCount : 1,
    jobTitle: null,
    mobilePhone: null,
    businessPhones: [],
    department: overrides.department ?? null,
    companyName: overrides.companyName ?? null,
    assignedLicenseSkuIds: overrides.assignedLicenseSkuIds !== undefined ? overrides.assignedLicenseSkuIds : ['sku-1'],
    directoryStatus: overrides.directoryStatus ?? 'active',
    completeness: overrides.completeness ?? { status: 'complete' },
    raw: {},
    ...overrides,
  };
}

function makeSnapshot(
  users: EntraDirectorySnapshotUser[],
  overrides: Partial<EntraDirectorySnapshot> = {}
): EntraDirectorySnapshot {
  return {
    snapshotId: 'snap-1',
    revision: 'snap_v1_rev1',
    collectedAt: '2026-12-21T00:00:00.000Z',
    entraTenantId: 'entra-dir-1',
    managedTenantId: 'managed-1',
    connectionType: 'direct',
    readMode: 'full',
    membershipMode: 'transitive',
    deltaLink: null,
    priorSnapshotRevision: null,
    requestedGroupIds: [],
    users: {
      status: 'complete',
      pages: 1,
      reasons: [],
      items: users,
    },
    groups: { status: 'not_requested', groups: [], pages: 0 },
    groupMemberships: {},
    sharedMailboxes: { status: 'known', mailboxObjectIds: [] },
    complete: true,
    incompleteReasons: [],
    freshReadIdentityIds: [],
    ...overrides,
  };
}

function makeMapping(
  clientId: string,
  options: {
    mappingId?: string;
    revision?: number;
    partitionCriteria?: EntraSyncPlannedMapping['partitionCriteria'];
    deactivateExcludedContactsOverride?: boolean | null;
    effectiveFilterDeactivate?: boolean;
  } = {}
): EntraSyncPlannedMapping {
  const partitionCriteria = options.partitionCriteria ?? null;
  const override = options.deactivateExcludedContactsOverride ?? null;
  const effectiveDeactivate =
    override !== null ? override : Boolean(options.effectiveFilterDeactivate ?? false);
  return {
    mappingId: options.mappingId ?? `map-${clientId}`,
    managedTenantId: 'managed-1',
    entraTenantId: 'entra-dir-1',
    clientId,
    revision: options.revision ?? 1,
    partitionCriteria,
    resolverPartitionCriteria: toResolverPartitionCriteria(partitionCriteria),
    deactivateExcludedContactsOverride: override,
    effectiveDeactivateExcludedContacts: effectiveDeactivate,
  };
}

describe('planDirectorySyncTransitions (S6 — F021, F029)', () => {
  it('classifies join, same_owner, exclusion (with per-mapping override vs inherited), departure, conflict, and unassigned in one directory pass', () => {
    const filterConfig: EntraUserFilterConfig = {
      ...EMPTY_ENTRA_USER_FILTER_CONFIG,
      memberUsersOnly: true,
      deactivateExcludedContacts: true,
    };

    const mappingA = makeMapping('client-a', {
      partitionCriteria: {
        version: 1,
        groupIds: [],
        emailDomains: ['alpha.test'],
        upnSuffixes: [],
        departments: [],
        companyNames: [],
      },
      // Inherits directory deactivateExcludedContacts: true
      deactivateExcludedContactsOverride: null,
      effectiveFilterDeactivate: filterConfig.deactivateExcludedContacts,
    });
    const mappingB = makeMapping('client-b', {
      partitionCriteria: {
        version: 1,
        groupIds: ['grp-b'],
        emailDomains: [],
        upnSuffixes: [],
        departments: [],
        companyNames: [],
      },
      // Explicit false overrides directory true!
      deactivateExcludedContactsOverride: false,
      effectiveFilterDeactivate: filterConfig.deactivateExcludedContacts,
    });

    const priorLinks: EntraPriorCanonicalLink[] = [
      {
        linkId: 'l-same',
        contactNameId: 'c-same',
        clientId: 'client-a',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'u-same',
        isActive: true,
        linkStatus: 'active',
      },
      {
        linkId: 'l-excl-a',
        contactNameId: 'c-excl-a',
        clientId: 'client-a',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'u-excl-a',
        isActive: true,
        linkStatus: 'active',
      },
      {
        linkId: 'l-excl-b',
        contactNameId: 'c-excl-b',
        clientId: 'client-b',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'u-excl-b',
        isActive: true,
        linkStatus: 'active',
      },
      {
        linkId: 'l-dep-disabled',
        contactNameId: 'c-dep-disabled',
        clientId: 'client-a',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'u-disabled',
        isActive: true,
        linkStatus: 'active',
      },
      {
        linkId: 'l-dep-deleted',
        contactNameId: 'c-dep-deleted',
        clientId: 'client-b',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'u-deleted',
        isActive: true,
        linkStatus: 'active',
      },
      {
        linkId: 'l-conflict',
        contactNameId: 'c-conflict',
        clientId: 'client-a',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'u-conflict',
        isActive: true,
        linkStatus: 'active',
      },
      // Cross-client prior owner (S7 emits explicit transfer transition)
      {
        linkId: 'l-cross',
        contactNameId: 'c-cross',
        clientId: 'client-a',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'u-cross',
        isActive: true,
        linkStatus: 'active',
      },
      // Inactive prior link in destination client (S7 emits explicit return transition)
      {
        linkId: 'l-return',
        contactNameId: 'c-return',
        clientId: 'client-a',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'u-return',
        isActive: false,
        linkStatus: 'inactive',
      },
    ];

    const users = [
      makeUser('u-join-a', { email: 'join@alpha.test', userPrincipalName: 'join@alpha.test' }),
      makeUser('u-same', { email: 'same@alpha.test', userPrincipalName: 'same@alpha.test' }),
      makeUser('u-return', { email: 'return@alpha.test', userPrincipalName: 'return@alpha.test' }),
      makeUser('u-excl-a', { email: 'guest@alpha.test', userPrincipalName: 'guest@alpha.test', userType: 'Guest' }),
      makeUser('u-excl-b', { email: 'leftgroup@other.test', userPrincipalName: 'leftgroup@other.test' }),
      makeUser('u-disabled', { email: 'dis@alpha.test', userPrincipalName: 'dis@alpha.test', accountEnabled: false }),
      makeUser('u-deleted', { email: 'del@beta.test', userPrincipalName: 'del@beta.test', directoryStatus: 'deleted' }),
      makeUser('u-conflict', { email: 'overlap@alpha.test', userPrincipalName: 'overlap@alpha.test' }),
      makeUser('u-cross', { email: 'cross@beta.test', userPrincipalName: 'cross@beta.test' }),
      makeUser('u-unowned', { email: 'nobody@other.test', userPrincipalName: 'nobody@other.test' }),
    ];

    const snapshot = makeSnapshot(users, {
      requestedGroupIds: ['grp-b'],
      groupMemberships: {
        'grp-b': {
          status: 'known',
          groupId: 'grp-b',
          memberObjectIds: ['u-conflict', 'u-cross'],
          pages: 1,
        },
      },
    });

    const plan = planDirectorySyncTransitions({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-dir-1',
      snapshot,
      mappings: [mappingB, mappingA], // reversed order to confirm order independence
      effectiveFilterConfig: filterConfig,
      priorLinks,
    });

    const byId = new Map(plan.transitions.map((t) => [t.identity.entraObjectId, t]));

    expect(byId.get('u-join-a')).toMatchObject({ kind: 'join', targetClientId: 'client-a', priorOwner: null });
    expect(byId.get('u-same')).toMatchObject({ kind: 'same_owner', targetClientId: 'client-a' });
    expect(byId.get('u-excl-a')).toMatchObject({
      kind: 'exclusion',
      targetClientId: 'client-a',
      exclusionReason: 'guest_user',
      deactivateExcludedContacts: true,
    });
    expect(byId.get('u-excl-b')).toMatchObject({
      kind: 'exclusion',
      targetClientId: 'client-b',
      unassignedReason: 'no_matching_rule',
      // Explicit false on client-b overrides directory true!
      deactivateExcludedContacts: false,
    });
    expect(byId.get('u-disabled')).toMatchObject({
      kind: 'departure',
      departureReason: 'disabled',
      targetClientId: 'client-a',
    });
    expect(byId.get('u-deleted')).toMatchObject({
      kind: 'departure',
      departureReason: 'deleted',
      targetClientId: 'client-b',
    });
    expect(byId.get('u-conflict')).toMatchObject({
      kind: 'held',
      holdReason: 'ownership_conflict',
      priorOwner: expect.objectContaining({ clientId: 'client-a' }),
    });
    expect(byId.get('u-cross')).toMatchObject({
      kind: 'transfer',
      fromClientId: 'client-a',
      fromContactNameId: 'c-cross',
      fromLinkId: 'l-cross',
      fromMappingId: 'map-client-a',
      fromMappingRevision: 1,
      deactivateSourceContact: true,
      toClientId: 'client-b',
      toMappingId: 'map-client-b',
      toMappingRevision: 1,
      targetClientId: 'client-b',
      priorOwner: expect.objectContaining({ clientId: 'client-a', isActive: true }),
    });
    expect(byId.get('u-return')).toMatchObject({
      kind: 'return',
      targetClientId: 'client-a',
      targetMappingId: 'map-client-a',
      targetMappingRevision: 1,
      priorLink: expect.objectContaining({ linkId: 'l-return', contactNameId: 'c-return', isActive: false }),
    });
    expect(byId.get('u-unowned')).toMatchObject({ kind: 'unassigned', targetClientId: null });

    // Per-client slice isolation
    const sliceA = plan.clientSlicesById['client-a'];
    const sliceB = plan.clientSlicesById['client-b'];

    expect(sliceA.users.map((u) => u.entraObjectId)).toEqual(['u-join-a', 'u-same']);
    expect(sliceA.returnTransitions.map((t) => t.identity.entraObjectId)).toEqual(['u-return']);
    expect(sliceA.transfersOut.map((t) => t.identity.entraObjectId)).toEqual(['u-cross']);
    expect(sliceA.excludedIdentities.map((e) => e.entraObjectId)).toEqual(['u-excl-a']);
    expect(sliceA.exclusionTransitions.map((e) => e.identity.entraObjectId)).toEqual(['u-excl-a']);
    expect(sliceA.disabledIdentities.map((d) => d.entraObjectId)).toEqual(['u-disabled']);
    expect(sliceA.deletedIdentities).toEqual([]);
    expect(sliceA.heldConflicts.map((c) => c.entraObjectId)).toEqual(['u-conflict']);

    expect(sliceB.users).toEqual([]);
    expect(sliceB.transfersIn.map((t) => t.identity.entraObjectId)).toEqual(['u-cross']);
    expect(sliceB.excludedIdentities).toEqual([]); // explicit false honored!
    expect(sliceB.exclusionTransitions).toEqual([
      expect.objectContaining({
        identity: expect.objectContaining({ entraObjectId: 'u-excl-b' }),
        deactivateExcludedContacts: false,
      }),
    ]);
    expect(sliceB.disabledIdentities).toEqual([]);
    expect(sliceB.deletedIdentities.map((d) => d.entraObjectId)).toEqual(['u-deleted']);
    expect(sliceB.heldConflicts.map((c) => c.entraObjectId)).toEqual(['u-conflict']);

    // Resolved non-conflict identities never include conflict identities
    const resolvedIds = plan.resolvedNonConflictIdentities.map((r) => r.entraObjectId);
    expect(resolvedIds).not.toContain('u-conflict');
    expect(resolvedIds).toContain('u-join-a');
    expect(resolvedIds).toContain('u-excl-a');
    expect(resolvedIds).toContain('u-disabled');
  });

  it('defers absent prior-owned identities and unknown group memberships without inferred departures or conflict clearing', () => {
    const mappingA = makeMapping('client-a', {
      partitionCriteria: {
        version: 1,
        groupIds: ['grp-missing'],
        emailDomains: [],
        upnSuffixes: [],
        departments: [],
        companyNames: [],
      },
    });
    const priorLinks: EntraPriorCanonicalLink[] = [
      {
        linkId: 'l-absent',
        contactNameId: 'c-absent',
        clientId: 'client-a',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'u-absent-from-page',
        isActive: true,
        linkStatus: 'active',
      },
    ];

    const snapshot = makeSnapshot(
      [makeUser('u-unknown-group', { email: 'ug@alpha.test', userPrincipalName: 'ug@alpha.test' })],
      {
        requestedGroupIds: ['grp-missing'],
        users: {
          status: 'incomplete',
          pages: 1,
          reasons: ['missing_page'],
          items: [makeUser('u-unknown-group', { email: 'ug@alpha.test', userPrincipalName: 'ug@alpha.test' })],
        },
        groupMemberships: {
          'grp-missing': {
            status: 'unknown',
            groupId: 'grp-missing',
            reason: 'group_read_failed',
          },
        },
        complete: false,
        incompleteReasons: ['group_read_failed', 'missing_page'],
      }
    );

    const plan = planDirectorySyncTransitions({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-dir-1',
      snapshot,
      mappings: [mappingA],
      effectiveFilterConfig: EMPTY_ENTRA_USER_FILTER_CONFIG,
      priorLinks,
      openConflictObjectIds: ['u-open-conflict-absent'],
    });

    expect(plan.snapshotComplete).toBe(false);
    expect(plan.deferredTransitions.map((d) => d.identity.entraObjectId).sort()).toEqual([
      'u-absent-from-page',
      'u-open-conflict-absent',
      'u-unknown-group',
    ]);
    // Zero inferred departures, zero users to mutate, and zero deferred items in resolvedNonConflictIdentities
    const sliceA = plan.clientSlicesById['client-a'];
    expect(sliceA.users).toEqual([]);
    expect(sliceA.disabledIdentities).toEqual([]);
    expect(sliceA.deletedIdentities).toEqual([]);
    expect(sliceA.excludedIdentities).toEqual([]);
    expect(sliceA.deferredIdentities).toHaveLength(3);
    expect(plan.resolvedNonConflictIdentities).toEqual([]);
    expect(plan.warnings.some((w) => w.includes('incomplete'))).toBe(true);
  });

  it('preserves exact legacy single-client behavior for an unpartitioned mapping including shared mailbox tagging', () => {
    const legacyMapping = makeMapping('client-legacy', { partitionCriteria: null });
    const snapshot = makeSnapshot(
      [
        makeUser('u-1', { email: 'u1@contoso.test', userPrincipalName: 'u1@contoso.test' }),
        makeUser('u-shared', {
          email: 'shared@contoso.test',
          userPrincipalName: 'shared@contoso.test',
          accountEnabled: false,
        }),
      ],
      {
        sharedMailboxes: { status: 'known', mailboxObjectIds: ['u-shared'] },
      }
    );

    const plan = planDirectorySyncTransitions({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-dir-1',
      snapshot,
      mappings: [legacyMapping],
      effectiveFilterConfig: {
        ...EMPTY_ENTRA_USER_FILTER_CONFIG,
        importSharedMailboxes: true,
      },
      priorLinks: [],
    });

    const slice = plan.clientSlicesById['client-legacy'];
    expect(slice.users).toHaveLength(2);
    const shared = slice.users.find((u) => u.entraObjectId === 'u-shared');
    expect(shared?.mailboxKind).toBe('shared');
    expect(plan.directoryEligibleUserCount).toBe(2);
    expect(slice.disabledIdentities).toEqual([]);
  });
});

describe('ownership conflict queue deduplication, clearing, and dry-run purity (F029)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function buildQueueKnexDouble(initialOpenRows: Array<Record<string, unknown>> = []) {
    const rows = [...initialOpenRows];
    const inserts: Array<Record<string, unknown>> = [];
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const rawQueries: Array<{ sql: string; args: unknown[] }> = [];

    const knexMock = Object.assign(
      vi.fn((table: string) => {
        if (table !== 'entra_contact_reconciliation_queue') {
          throw new Error(`Unexpected table ${table}`);
        }
        let currentWhere: Record<string, unknown> = {};
        let requireNullClient = false;
        const chain: any = {
          where: vi.fn((filter: Record<string, unknown>) => {
            currentWhere = { ...currentWhere, ...filter };
            return chain;
          }),
          whereNull: vi.fn((col: string) => {
            if (col === 'client_id') requireNullClient = true;
            return chain;
          }),
          orderBy: vi.fn(() => chain),
          select: vi.fn(async () =>
            rows.filter((row) => {
              if (requireNullClient && row.client_id !== null) return false;
              for (const [k, v] of Object.entries(currentWhere)) {
                if (k === 'tenant') continue;
                if (row[k] !== v) return false;
              }
              return true;
            })
          ),
          insert: vi.fn(async (row: Record<string, unknown>) => {
            const payload =
              typeof (row.payload as { args?: unknown[] })?.args?.[0] === 'string'
                ? JSON.parse(String((row.payload as { args: unknown[] }).args[0]))
                : row.payload;
            const stored = { ...row, payload };
            rows.push(stored);
            inserts.push(stored);
            return [1];
          }),
          update: vi.fn(async (patch: Record<string, unknown>) => {
            const targetId = String(currentWhere.queue_item_id ?? '');
            updates.push({ id: targetId, patch });
            const target = rows.find((r) => r.queue_item_id === targetId);
            if (target) {
              Object.assign(target, patch);
              if (typeof (patch.payload as { args?: unknown[] })?.args?.[0] === 'string') {
                target.payload = JSON.parse(String((patch.payload as { args: unknown[] }).args[0]));
              }
            }
            return 1;
          }),
        };
        return withTenantScope(chain);
      }),
      {
        fn: { now: vi.fn(() => 'db-now') },
        raw: vi.fn((sql: string, args: unknown[] = []) => {
          rawQueries.push({ sql, args });
          if (
            /INSERT INTO entra_contact_reconciliation_queue/i.test(sql) &&
            /ON CONFLICT/i.test(sql)
          ) {
            const [
              tenant,
              queueItemId,
              managedTenantId,
              entraTenantId,
              entraObjectId,
              userPrincipalName,
              displayName,
              email,
              payloadJson,
              createdAt,
              updatedAt,
            ] = args;
            const payload =
              typeof payloadJson === 'string' ? JSON.parse(payloadJson) : payloadJson;

            // Simulate ux_entra_reconciliation_queue_open_ownership_conflict
            const existing = rows.find(
              (row) =>
                (row.tenant === undefined || row.tenant === tenant) &&
                row.managed_tenant_id === managedTenantId &&
                row.entra_tenant_id === entraTenantId &&
                row.entra_object_id === entraObjectId &&
                row.status === 'open' &&
                row.client_id === null &&
                row.managed_tenant_id !== null &&
                (row.payload as Record<string, unknown>)?.reason ===
                  ENTRA_OWNERSHIP_CONFLICT_REASON
            );

            if (existing) {
              const patch = {
                user_principal_name: userPrincipalName ?? null,
                display_name: displayName ?? null,
                email: email ?? null,
                candidate_contacts: [],
                payload,
                updated_at: updatedAt,
              };
              Object.assign(existing, patch);
              updates.push({ id: String(existing.queue_item_id), patch });
              return Promise.resolve({
                rows: [{ queue_item_id: existing.queue_item_id, inserted: false }],
              });
            }

            const stored = {
              tenant,
              queue_item_id: queueItemId,
              managed_tenant_id: managedTenantId,
              client_id: null,
              entra_tenant_id: entraTenantId,
              entra_object_id: entraObjectId,
              user_principal_name: userPrincipalName ?? null,
              display_name: displayName ?? null,
              email: email ?? null,
              candidate_contacts: [],
              status: 'open',
              payload,
              created_at: createdAt,
              updated_at: updatedAt,
            };
            rows.push(stored);
            inserts.push(stored);
            return Promise.resolve({
              rows: [{ queue_item_id: queueItemId, inserted: true }],
            });
          }
          return { sql, args };
        }),
      }
    ) as any;

    return { knexMock, rows, inserts, updates, rawQueries };
  }

  it('deduplicates repeated ownership conflicts atomically via ON CONFLICT and ignores client-scoped multiple_email_matches rows', async () => {
    const { knexMock, rows, inserts, updates, rawQueries } = buildQueueKnexDouble([
      {
        tenant: 'tenant-1',
        queue_item_id: 'client-email-ambig',
        managed_tenant_id: 'managed-1',
        client_id: 'client-a',
        entra_tenant_id: 'entra-1',
        entra_object_id: 'obj-1',
        status: 'open',
        payload: { reason: 'multiple_email_matches' },
      },
    ]);

    const competingOwners = [
      {
        mappingId: 'map-a',
        clientId: 'client-a',
        matchedCriteria: {
          legacyUnrestricted: false,
          groupIds: [],
          mailDomains: ['shared.test'],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        },
      },
      {
        mappingId: 'map-b',
        clientId: 'client-b',
        matchedCriteria: {
          legacyUnrestricted: false,
          groupIds: ['grp-b'],
          mailDomains: [],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        },
      },
    ];

    const first = await queueEntraOwnershipConflictWithDb(knexMock, {
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      entraTenantId: '  ENTRA-1  ',
      entraObjectId: '  OBJ-1  ',
      displayName: 'Alice Initial',
      email: 'alice@shared.test',
      competingOwners,
      priorOwner: { linkId: 'link-1', clientId: 'client-a', contactNameId: 'contact-a', isActive: true },
    });
    const createdAtAfterFirst = rows.find((r) => r.queue_item_id === first.queueItemId)?.created_at;

    const second = await queueEntraOwnershipConflictWithDb(knexMock, {
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-1',
      entraObjectId: 'obj-1',
      displayName: 'Alice Refreshed',
      email: 'alice@shared.test',
      competingOwners,
      priorOwner: { linkId: 'link-1', clientId: 'client-a', contactNameId: 'contact-a', isActive: true },
    });

    expect(first.action).toBe('inserted');
    expect(second.action).toBe('updated');
    expect(second.queueItemId).toBe(first.queueItemId);
    expect(inserts).toHaveLength(1);
    expect(updates).toHaveLength(1);
    expect(updates[0].patch).not.toHaveProperty('tenant');
    // Atomic upsert uses knex.raw directly (no separate SELECT-then-INSERT via table builder)
    expect(knexMock).not.toHaveBeenCalled();
    expect(rawQueries).toHaveLength(2);
    const normalizedSql = rawQueries[0].sql.replace(/\s+/g, ' ').trim();
    expect(normalizedSql).toContain(
      "ON CONFLICT (tenant, managed_tenant_id, entra_tenant_id, entra_object_id) WHERE status = 'open' AND client_id IS NULL AND managed_tenant_id IS NOT NULL AND (payload->>'reason') = 'ownership_conflict' DO UPDATE SET"
    );
    expect(normalizedSql).toContain('RETURNING queue_item_id, (xmax = 0) AS inserted');
    // Citus safety: DO UPDATE SET must never update tenant, queue_item_id, or created_at, and must not call NOW()
    const doUpdateSegment = normalizedSql.split('DO UPDATE SET')[1].split('RETURNING')[0];
    expect(doUpdateSegment).not.toMatch(/\btenant\s*=/i);
    expect(doUpdateSegment).not.toMatch(/\bqueue_item_id\s*=/i);
    expect(doUpdateSegment).not.toMatch(/\bcreated_at\s*=/i);
    expect(doUpdateSegment).not.toMatch(/\bNOW\s*\(/i);

    const conflictRows = rows.filter(
      (r) => r.client_id === null && (r.payload as Record<string, unknown>)?.reason === ENTRA_OWNERSHIP_CONFLICT_REASON
    );
    expect(conflictRows).toHaveLength(1);
    expect(conflictRows[0].entra_tenant_id).toBe('entra-1');
    expect(conflictRows[0].entra_object_id).toBe('obj-1');
    expect(conflictRows[0].created_at).toBe(createdAtAfterFirst);
    expect(conflictRows[0].display_name).toBe('Alice Refreshed');
    expect(conflictRows[0].payload).toMatchObject({
      reason: ENTRA_OWNERSHIP_CONFLICT_REASON,
      priorOwner: { clientId: 'client-a', contactNameId: 'contact-a', linkId: 'link-1', isActive: true },
    });
  });

  it('clears open ownership conflict on complete non-conflict resolution and never touches DB on dryRun=true', async () => {
    const { knexMock, rows, updates } = buildQueueKnexDouble([
      {
        tenant: 'tenant-1',
        queue_item_id: 'conflict-1',
        managed_tenant_id: 'managed-1',
        client_id: null,
        entra_tenant_id: 'entra-1',
        entra_object_id: 'obj-1',
        status: 'open',
        payload: { reason: ENTRA_OWNERSHIP_CONFLICT_REASON, competingOwners: [] },
      },
    ]);

    // Dry run must touch zero tables and zero raw queries
    const dryRes = await reconcileEntraOwnershipConflictQueueWithDb(knexMock, {
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-1',
      conflicts: [],
      resolvedIdentities: [{ entraObjectId: 'obj-1', outcome: 'owned' }],
      dryRun: true,
    });
    expect(dryRes).toEqual({ inserted: 0, updated: 0, resolved: 0, queueItemIds: [] });
    expect(knexMock).not.toHaveBeenCalled();
    expect(knexMock.raw).not.toHaveBeenCalled();

    // Real resolution clears the open conflict even when entraTenantId / entraObjectId casing differs
    const cleared = await clearResolvedEntraOwnershipConflictsWithDb(knexMock, {
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      entraTenantId: '  ENTRA-1  ',
      resolvedIdentities: [{ entraObjectId: '  OBJ-1  ', outcome: 'owned' }],
      snapshotId: 'snap-2',
      snapshotRevision: 'snap_v1_rev2',
    });
    expect(cleared).toEqual({ resolved: 1, queueItemIds: ['conflict-1'] });
    expect(updates[0].patch).toMatchObject({
      status: 'resolved',
      resolution_action: ENTRA_OWNERSHIP_RESOLVED_ACTION,
    });
    expect(updates[0].patch).not.toHaveProperty('tenant');
    expect(rows[0].status).toBe('resolved');
  });

  it('rejects blank or whitespace-only directory identifiers in queueEntraOwnershipConflictWithDb', async () => {
    const { knexMock } = buildQueueKnexDouble();
    const base = {
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-1',
      entraObjectId: 'obj-1',
      competingOwners: [],
    };

    await expect(
      queueEntraOwnershipConflictWithDb(knexMock, { ...base, managedTenantId: '   ' })
    ).rejects.toThrow('managedTenantId is required');
    await expect(
      queueEntraOwnershipConflictWithDb(knexMock, { ...base, entraTenantId: '   ' })
    ).rejects.toThrow('entraTenantId is required');
    await expect(
      queueEntraOwnershipConflictWithDb(knexMock, { ...base, entraObjectId: '   ' })
    ).rejects.toThrow('entraObjectId is required');
    expect(knexMock.raw).not.toHaveBeenCalled();
  });
});
