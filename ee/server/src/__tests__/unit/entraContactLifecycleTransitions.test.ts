import { describe, expect, it, vi, beforeEach } from 'vitest';
import type {
  EntraDirectorySnapshot,
  EntraDirectorySnapshotUser,
} from '@ee/lib/integrations/entra/snapshot/types';
import { EMPTY_ENTRA_USER_FILTER_CONFIG } from '@ee/lib/integrations/entra/sync/userFilterConfig';
import {
  planDirectorySyncTransitions,
  type EntraPriorCanonicalLink,
  type EntraSyncPlannedMapping,
} from '@ee/lib/integrations/entra/sync/syncPlanner';
import { toResolverPartitionCriteria } from '@ee/lib/integrations/entra/projection/projectLicenseHolders';
import {
  ENTRA_SYNC_MANAGED_INACTIVE_REASONS,
  canReactivateEntraContactOnSync,
  isEntraSyncManagedInactiveReason,
  isExclusionReasonDeactivatable,
} from '@ee/lib/integrations/entra/sync/contactTransitionHistory';
import {
  ENTRA_EXCLUDED_CONTACT_DISCREPANCY_RESOLVED_ACTION,
  ENTRA_EXCLUDED_CONTACT_RETAINED_REASON,
  clearExcludedContactRetainedDiscrepanciesBatchWithDb,
  clearExcludedContactRetainedDiscrepanciesWithDb,
  queueExcludedContactRetainedDiscrepancyWithDb,
} from '@ee/lib/integrations/entra/reconciliationQueueService';
import { executeEntraContactTransferWithDb } from '@ee/lib/integrations/entra/sync/contactTransferCommand';
import {
  applyEntraContactDepartureWithDb,
  applyEntraContactExclusionWithDb,
  applyEntraContactReturnWithDb,
  reconcilePlannedDirectoryTransfersWithDb,
} from '@ee/lib/integrations/entra/sync/contactLifecycleTransitions';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

function makeUser(
  entraObjectId: string,
  overrides: Partial<EntraDirectorySnapshotUser> = {}
): EntraDirectorySnapshotUser {
  const email = overrides.email !== undefined ? overrides.email : `${entraObjectId}@shared.test`;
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
    assignedLicenseSkuIds: overrides.assignedLicenseSkuIds ?? ['sku-1'],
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
    snapshotId: 'snap-s7',
    revision: 'snap_v1_s7',
    collectedAt: '2026-12-22T00:00:00.000Z',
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

describe('S7 lifecycle transition helpers and planner contracts (F025–F028)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('recognizes only sync-managed inactive reasons and never treats null/manual reasons as sync-managed', () => {
    for (const reason of ENTRA_SYNC_MANAGED_INACTIVE_REASONS) {
      expect(isEntraSyncManagedInactiveReason(reason)).toBe(true);
    }
    expect(isEntraSyncManagedInactiveReason(null)).toBe(false);
    expect(isEntraSyncManagedInactiveReason(undefined)).toBe(false);
    expect(isEntraSyncManagedInactiveReason('')).toBe(false);
    expect(isEntraSyncManagedInactiveReason('manual_override')).toBe(false);
  });

  it('emits explicit transfer and return transitions with per-mapping source deactivation policy', () => {
    const mappingA = makeMapping('client-a', {
      revision: 2,
      partitionCriteria: {
        version: 1,
        groupIds: ['grp-a'],
        emailDomains: [],
        upnSuffixes: [],
        departments: [],
        companyNames: [],
      },
      deactivateExcludedContactsOverride: false, // explicit false overrides directory true!
      effectiveFilterDeactivate: true,
    });
    const mappingB = makeMapping('client-b', {
      revision: 3,
      partitionCriteria: {
        version: 1,
        groupIds: ['grp-b'],
        emailDomains: [],
        upnSuffixes: [],
        departments: [],
        companyNames: [],
      },
      deactivateExcludedContactsOverride: null, // inherits directory true
      effectiveFilterDeactivate: true,
    });

    const priorLinks: EntraPriorCanonicalLink[] = [
      {
        linkId: 'link-a-to-b',
        contactNameId: 'contact-a-1',
        clientId: 'client-a',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'u-move-ab',
        isActive: true,
        linkStatus: 'active',
      },
      {
        linkId: 'link-b-to-a',
        contactNameId: 'contact-b-1',
        clientId: 'client-b',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'u-move-ba',
        isActive: true,
        linkStatus: 'active',
      },
      {
        linkId: 'link-return-b',
        contactNameId: 'contact-b-return',
        clientId: 'client-b',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'u-return-b',
        isActive: false,
        linkStatus: 'inactive',
      },
    ];

    const snapshot = makeSnapshot(
      [
        makeUser('u-move-ab', { email: 'ab@shared.test' }),
        makeUser('u-move-ba', { email: 'ba@shared.test' }),
        makeUser('u-return-b', { email: 'retb@shared.test' }),
      ],
      {
        requestedGroupIds: ['grp-a', 'grp-b'],
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: ['u-move-ba'], pages: 1 },
          'grp-b': {
            status: 'known',
            groupId: 'grp-b',
            memberObjectIds: ['u-move-ab', 'u-return-b'],
            pages: 1,
          },
        },
      }
    );

    const plan = planDirectorySyncTransitions({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-dir-1',
      snapshot,
      mappings: [mappingA, mappingB],
      effectiveFilterConfig: { ...EMPTY_ENTRA_USER_FILTER_CONFIG, deactivateExcludedContacts: true },
      priorLinks,
    });

    expect(plan.transferTransitions).toHaveLength(2);
    const moveAB = plan.transferTransitions.find((t) => t.identity.entraObjectId === 'u-move-ab')!;
    const moveBA = plan.transferTransitions.find((t) => t.identity.entraObjectId === 'u-move-ba')!;

    // A had explicit false -> deactivateSourceContact is false!
    expect(moveAB).toMatchObject({
      kind: 'transfer',
      fromClientId: 'client-a',
      fromMappingRevision: 2,
      toClientId: 'client-b',
      toMappingRevision: 3,
      deactivateSourceContact: false,
    });
    // B inherited directory true -> deactivateSourceContact is true!
    expect(moveBA).toMatchObject({
      kind: 'transfer',
      fromClientId: 'client-b',
      fromMappingRevision: 3,
      toClientId: 'client-a',
      toMappingRevision: 2,
      deactivateSourceContact: true,
    });

    expect(plan.returnTransitions).toHaveLength(1);
    expect(plan.returnTransitions[0]).toMatchObject({
      kind: 'return',
      targetClientId: 'client-b',
      targetMappingRevision: 3,
      priorLink: expect.objectContaining({ linkId: 'link-return-b', contactNameId: 'contact-b-return' }),
    });

    // Neither transfers nor returns are duplicated in slice.users
    expect(plan.clientSlicesById['client-a'].users).toEqual([]);
    expect(plan.clientSlicesById['client-b'].users).toEqual([]);
  });

  it('rejects transfer with MISSING_CLIENT_ID / PRIOR_OWNER_MISMATCH before opening a transaction when inputs are invalid', async () => {
    const knexMock = {
      transaction: vi.fn(),
    } as any;

    await expect(
      executeEntraContactTransferWithDb(knexMock, {
        tenantId: 'tenant-1',
        fromClientId: '',
        fromContactNameId: 'c-1',
        toClientId: 'client-b',
        user: makeUser('u-1'),
      })
    ).rejects.toMatchObject({ code: 'MISSING_CLIENT_ID' });

    await expect(
      executeEntraContactTransferWithDb(knexMock, {
        tenantId: 'tenant-1',
        fromClientId: 'client-a',
        fromContactNameId: 'c-1',
        toClientId: 'client-a',
        user: makeUser('u-1'),
      })
    ).rejects.toMatchObject({ code: 'PRIOR_OWNER_MISMATCH' });

    expect(knexMock.transaction).not.toHaveBeenCalled();
  });

  it('deduplicates retained-exclusion discrepancies atomically and clears only excluded_contact_retained rows', async () => {
    const rows: Array<Record<string, unknown>> = [
      {
        tenant: 'tenant-1',
        queue_item_id: 'email-ambig-1',
        client_id: 'client-a',
        entra_tenant_id: 'entra-dir-1',
        entra_object_id: 'obj-1',
        status: 'open',
        payload: { reason: 'multiple_email_matches' },
      },
      {
        tenant: 'tenant-1',
        queue_item_id: 'conflict-1',
        client_id: null,
        entra_tenant_id: 'entra-dir-1',
        entra_object_id: 'obj-1',
        status: 'open',
        payload: { reason: 'ownership_conflict' },
      },
    ];
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const rawSqls: string[] = [];

    const knexMock = Object.assign(
      vi.fn((table: string) => {
        if (table !== 'entra_contact_reconciliation_queue') {
          throw new Error(`Unexpected table ${table}`);
        }
        let whereFilter: Record<string, unknown> = {};
        let requireNonNullClient = false;
        let requireReason: string | null = null;
        const chain: any = {
          where: vi.fn((filter: Record<string, unknown>) => {
            whereFilter = { ...whereFilter, ...filter };
            return chain;
          }),
          andWhere: vi.fn((col: string, val: unknown) => {
            whereFilter[col] = val;
            return chain;
          }),
          whereNotNull: vi.fn((col: string) => {
            if (col === 'client_id') requireNonNullClient = true;
            return chain;
          }),
          whereRaw: vi.fn((_sql: string, args: unknown[]) => {
            if (Array.isArray(args) && args.length === 1) {
              requireReason = String(args[0]);
            }
            return chain;
          }),
          select: vi.fn(async () =>
            rows.filter((r) => {
              if (requireNonNullClient && r.client_id === null) return false;
              if (requireReason && (r.payload as Record<string, unknown>)?.reason !== requireReason) {
                return false;
              }
              for (const [k, v] of Object.entries(whereFilter)) {
                if (k === 'tenant') continue;
                if (r[k] !== v) return false;
              }
              return true;
            })
          ),
          update: vi.fn(async (patch: Record<string, unknown>) => {
            const id = String(whereFilter.queue_item_id ?? '');
            updates.push({ id, patch });
            const target = rows.find((r) => r.queue_item_id === id);
            if (target) Object.assign(target, patch);
            return 1;
          }),
        };
        return withTenantScope(chain);
      }),
      {
        fn: { now: vi.fn(() => 'db-now') },
        raw: vi.fn((sql: string, args: unknown[] = []) => {
          rawSqls.push(sql);
          if (/INSERT INTO entra_contact_reconciliation_queue/i.test(sql) && /ON CONFLICT/i.test(sql)) {
            const [tenant, queueItemId, managedTenantId, clientId, entraTenantId, entraObjectId, upn, displayName, email, payloadJson, createdAt, updatedAt] = args;
            const payload = JSON.parse(String(payloadJson));
            const existing = rows.find(
              (r) =>
                r.tenant === tenant &&
                r.client_id === clientId &&
                r.entra_tenant_id === entraTenantId &&
                r.entra_object_id === entraObjectId &&
                r.status === 'open' &&
                (r.payload as Record<string, unknown>)?.reason === ENTRA_EXCLUDED_CONTACT_RETAINED_REASON
            );
            if (existing) {
              Object.assign(existing, { payload, updated_at: updatedAt });
              return Promise.resolve({ rows: [{ queue_item_id: existing.queue_item_id, inserted: false }] });
            }
            rows.push({
              tenant,
              queue_item_id: queueItemId,
              managed_tenant_id: managedTenantId,
              client_id: clientId,
              entra_tenant_id: entraTenantId,
              entra_object_id: entraObjectId,
              user_principal_name: upn,
              display_name: displayName,
              email,
              status: 'open',
              payload,
              created_at: createdAt,
              updated_at: updatedAt,
            });
            return Promise.resolve({ rows: [{ queue_item_id: queueItemId, inserted: true }] });
          }
          return { sql, args };
        }),
      }
    ) as any;

    const first = await queueExcludedContactRetainedDiscrepancyWithDb(knexMock, {
      tenantId: 'tenant-1',
      clientId: 'client-a',
      managedTenantId: 'managed-1',
      entraTenantId: 'ENTRA-DIR-1',
      entraObjectId: 'OBJ-1',
      contactNameId: 'contact-a',
      unassignedReason: 'no_matching_rule',
      exclusionReason: 'no_matching_rule',
    });
    const second = await queueExcludedContactRetainedDiscrepancyWithDb(knexMock, {
      tenantId: 'tenant-1',
      clientId: 'client-a',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-dir-1',
      entraObjectId: 'obj-1',
      contactNameId: 'contact-a',
      unassignedReason: 'no_matching_rule',
      exclusionReason: 'no_matching_rule',
    });

    expect(first.action).toBe('inserted');
    expect(second.action).toBe('updated');
    expect(second.queueItemId).toBe(first.queueItemId);
    expect(rawSqls[0]).toContain("ON CONFLICT (tenant, client_id, entra_tenant_id, entra_object_id)");
    expect(rawSqls[0]).toContain(ENTRA_EXCLUDED_CONTACT_RETAINED_REASON);

    // Clear resolves ONLY the retained-exclusion discrepancy for client-a, leaving multiple_email_matches & ownership_conflict open.
    const cleared = await clearExcludedContactRetainedDiscrepanciesWithDb(knexMock, {
      tenantId: 'tenant-1',
      clientId: 'client-a',
      entraTenantId: 'entra-dir-1',
      entraObjectId: 'obj-1',
      clearedReason: 'returned',
    });
    expect(cleared).toEqual({ resolved: 1, queueItemIds: [first.queueItemId] });
    expect(updates).toHaveLength(1);
    expect(updates[0].patch).toMatchObject({
      status: 'resolved',
      resolution_action: ENTRA_EXCLUDED_CONTACT_DISCREPANCY_RESOLVED_ACTION,
    });
    expect(rows.find((r) => r.queue_item_id === 'email-ambig-1')?.status).toBe('open');
    expect(rows.find((r) => r.queue_item_id === 'conflict-1')?.status).toBe('open');
  });

  it('reconcilePlannedDirectoryTransfersWithDb is a strict zero-DB no-op when dryRun=true', async () => {
    const knexMock = {
      transaction: vi.fn(),
    } as any;
    const plan = planDirectorySyncTransitions({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-dir-1',
      snapshot: makeSnapshot([makeUser('u-move', { email: 'm@beta.test' })]),
      mappings: [
        makeMapping('client-a', {
          partitionCriteria: {
            version: 1,
            groupIds: [],
            emailDomains: ['alpha.test'],
            upnSuffixes: [],
            departments: [],
            companyNames: [],
          },
        }),
        makeMapping('client-b', {
          partitionCriteria: {
            version: 1,
            groupIds: [],
            emailDomains: ['beta.test'],
            upnSuffixes: [],
            departments: [],
            companyNames: [],
          },
        }),
      ],
      effectiveFilterConfig: EMPTY_ENTRA_USER_FILTER_CONFIG,
      priorLinks: [
        {
          linkId: 'link-1',
          contactNameId: 'contact-a',
          clientId: 'client-a',
          entraTenantId: 'entra-dir-1',
          entraObjectId: 'u-move',
          isActive: true,
          linkStatus: 'active',
        },
      ],
    });
    expect(plan.transferTransitions).toHaveLength(1);

    const res = await reconcilePlannedDirectoryTransfersWithDb(knexMock, plan, { dryRun: true });
    expect(res).toEqual({
      applied: 0,
      ambiguous: 0,
      failed: 0,
      outcomes: [],
      contributionsByClientId: {},
    });
    expect(knexMock.transaction).not.toHaveBeenCalled();
  });

  it('departure applier is a zero-DB no-op when markInactiveWhenDisabled is false or priorOwner belongs to another client', async () => {
    const knexMock = {
      transaction: vi.fn(),
    } as any;
    const departureTransition = {
      kind: 'departure' as const,
      identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'u-1' },
      departureReason: 'disabled' as const,
      targetClientId: 'client-a',
      targetMappingId: 'map-a',
      targetMappingRevision: 1,
      priorOwner: {
        linkId: 'link-1',
        contactNameId: 'c-1',
        clientId: 'client-a',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'u-1',
        isActive: true,
        linkStatus: 'active',
      },
      user: makeUser('u-1', { accountEnabled: false }),
    };

    expect(
      await applyEntraContactDepartureWithDb(knexMock, {
        tenantId: 'tenant-1',
        clientId: 'client-a',
        transition: departureTransition,
        markInactiveWhenDisabled: false,
      })
    ).toEqual({ action: 'noop', deactivated: false });

    expect(
      await applyEntraContactDepartureWithDb(knexMock, {
        tenantId: 'tenant-1',
        clientId: 'client-b',
        transition: departureTransition,
        markInactiveWhenDisabled: true,
      })
    ).toEqual({ action: 'noop', deactivated: false });

    expect(knexMock.transaction).not.toHaveBeenCalled();
  });

  it('return applier rejects missing clientId before opening a transaction', async () => {
    const knexMock = { transaction: vi.fn() } as any;
    await expect(
      applyEntraContactReturnWithDb(knexMock, {
        tenantId: 'tenant-1',
        clientId: '   ',
        priorLink: {
          linkId: 'link-1',
          contactNameId: 'c-1',
          clientId: 'client-a',
          entraTenantId: 'entra-dir-1',
          entraObjectId: 'u-1',
          isActive: false,
          linkStatus: 'inactive',
        },
        user: makeUser('u-1'),
      })
    ).rejects.toMatchObject({ code: 'MISSING_CLIENT_ID' });
    expect(knexMock.transaction).not.toHaveBeenCalled();
  });

  it('exclusion applier is a zero-DB no-op when targetClientId is blank', async () => {
    const knexMock = { transaction: vi.fn() } as any;
    const res = await applyEntraContactExclusionWithDb(knexMock, {
      tenantId: 'tenant-1',
      transition: {
        kind: 'exclusion',
        identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'u-1' },
        targetClientId: '  ',
        targetMappingId: null,
        targetMappingRevision: null,
        priorOwner: {
          linkId: 'link-1',
          contactNameId: 'c-1',
          clientId: 'client-a',
          entraTenantId: 'entra-dir-1',
          entraObjectId: 'u-1',
          isActive: true,
          linkStatus: 'active',
        },
        unassignedReason: 'excluded',
        exclusionReason: 'guest_user',
        priorMappingDeactivatePolicy: true,
        deactivateExcludedContacts: true,
        user: makeUser('u-1', { userType: 'Guest' }),
      },
    });
    expect(res).toEqual({ action: 'noop', deactivated: false, discrepancySurfaced: false });
    expect(knexMock.transaction).not.toHaveBeenCalled();
  });

  it('treats non-deactivatable exclusions (shared_mailbox, service_account, missing_identity) as strict noops under both deactivateExcludedContacts=true and false', async () => {
    const knexMock = { transaction: vi.fn() } as any;

    for (const reason of ['shared_mailbox', 'service_account', 'missing_identity'] as const) {
      expect(isExclusionReasonDeactivatable('excluded', reason)).toBe(false);
      for (const policy of [true, false]) {
        const res = await applyEntraContactExclusionWithDb(knexMock, {
          tenantId: 'tenant-1',
          managedTenantId: 'managed-1',
          transition: {
            kind: 'exclusion',
            identity: { entraTenantId: 'entra-dir-1', entraObjectId: `u-${reason}` },
            targetClientId: 'client-a',
            targetMappingId: 'map-a',
            targetMappingRevision: 1,
            priorOwner: {
              linkId: 'link-1',
              contactNameId: 'contact-1',
              clientId: 'client-a',
              entraTenantId: 'entra-dir-1',
              entraObjectId: `u-${reason}`,
              isActive: true,
              linkStatus: 'active',
            },
            unassignedReason: 'excluded',
            exclusionReason: reason,
            priorMappingDeactivatePolicy: policy,
            deactivateExcludedContacts: false,
            user: makeUser(`u-${reason}`),
          },
        });
        expect(res).toEqual({
          action: 'noop',
          deactivated: false,
          discrepancySurfaced: false,
        });
      }
    }

    expect(knexMock.transaction).not.toHaveBeenCalled();
  });

  it('canReactivateEntraContactOnSync protects pre-reconciliation person/null contacts from disabled shared-mailbox reactivation', () => {
    const disabledSharedUser = { accountEnabled: false, mailboxKind: 'shared' as const };
    const enabledUser = { accountEnabled: true, mailboxKind: null };

    // Disabled shared mailbox MUST NOT reactivate 'person' or legacy-null contact_kind rows.
    expect(
      canReactivateEntraContactOnSync(
        { isInactive: true, entraSyncStatusReason: 'disabled_upstream', contactKind: 'person' },
        disabledSharedUser
      )
    ).toBe(false);
    expect(
      canReactivateEntraContactOnSync(
        { isInactive: true, entraSyncStatusReason: 'disabled_upstream', contactKind: null },
        disabledSharedUser
      )
    ).toBe(false);
    // Disabled shared mailbox ONLY reactivates explicitly classified shared_mailbox disabled_upstream rows.
    expect(
      canReactivateEntraContactOnSync(
        { isInactive: true, entraSyncStatusReason: 'disabled_upstream', contactKind: 'shared_mailbox' },
        disabledSharedUser
      )
    ).toBe(true);
    expect(
      canReactivateEntraContactOnSync(
        { isInactive: true, entraSyncStatusReason: 'excluded_by_filter', contactKind: 'person' },
        disabledSharedUser
      )
    ).toBe(false);
    expect(
      canReactivateEntraContactOnSync(
        { isInactive: true, entraSyncStatusReason: 'excluded_by_filter', contactKind: null },
        disabledSharedUser
      )
    ).toBe(false);
    expect(
      canReactivateEntraContactOnSync(
        { isInactive: true, entraSyncStatusReason: 'excluded_by_filter', contactKind: 'shared_mailbox' },
        disabledSharedUser
      )
    ).toBe(false);
    expect(
      canReactivateEntraContactOnSync(
        { isInactive: true, entraSyncStatusReason: null, contactKind: 'shared_mailbox' },
        disabledSharedUser
      )
    ).toBe(false);

    // Enabled user reactivates sync-managed reasons, never manual inactivity.
    expect(
      canReactivateEntraContactOnSync(
        { isInactive: true, entraSyncStatusReason: 'excluded_by_filter', contactKind: 'person' },
        enabledUser
      )
    ).toBe(true);
    expect(
      canReactivateEntraContactOnSync(
        { isInactive: true, entraSyncStatusReason: 'transferred_out', contactKind: 'person' },
        enabledUser
      )
    ).toBe(true);
    expect(
      canReactivateEntraContactOnSync(
        { isInactive: true, entraSyncStatusReason: null, contactKind: 'person' },
        enabledUser
      )
    ).toBe(false);
  });

  it('clearExcludedContactRetainedDiscrepanciesWithDb strictly scopes by clientId and fails closed when blank', async () => {
    const rows: Array<Record<string, unknown>> = [
      {
        tenant: 'tenant-1',
        queue_item_id: 'excl-client-a',
        client_id: 'client-a',
        entra_tenant_id: 'entra-dir-1',
        entra_object_id: 'obj-shared',
        status: 'open',
        payload: { reason: ENTRA_EXCLUDED_CONTACT_RETAINED_REASON },
      },
      {
        tenant: 'tenant-1',
        queue_item_id: 'excl-client-b',
        client_id: 'client-b',
        entra_tenant_id: 'entra-dir-1',
        entra_object_id: 'obj-shared',
        status: 'open',
        payload: { reason: ENTRA_EXCLUDED_CONTACT_RETAINED_REASON },
      },
    ];
    const updates: Array<{ id: string; clientId: unknown; patch: Record<string, unknown> }> = [];
    const tableSpy = vi.fn((table: string) => {
      if (table !== 'entra_contact_reconciliation_queue') {
        throw new Error(`Unexpected table ${table}`);
      }
      let whereFilter: Record<string, unknown> = {};
      let requireReason: string | null = null;
      const chain: any = {
        where: vi.fn((filter: Record<string, unknown>) => {
          whereFilter = { ...whereFilter, ...filter };
          return chain;
        }),
        andWhere: vi.fn((col: string, val: unknown) => {
          whereFilter[col] = val;
          return chain;
        }),
        whereRaw: vi.fn((_sql: string, args: unknown[]) => {
          if (Array.isArray(args) && args.length === 1) {
            requireReason = String(args[0]);
          }
          return chain;
        }),
        select: vi.fn(async () =>
          rows.filter((r) => {
            if (requireReason && (r.payload as Record<string, unknown>)?.reason !== requireReason) {
              return false;
            }
            for (const [k, v] of Object.entries(whereFilter)) {
              if (k === 'tenant') continue;
              if (r[k] !== v) return false;
            }
            return true;
          })
        ),
        update: vi.fn(async (patch: Record<string, unknown>) => {
          const id = String(whereFilter.queue_item_id ?? '');
          updates.push({ id, clientId: whereFilter.client_id, patch });
          const target = rows.find((r) => r.queue_item_id === id && r.client_id === whereFilter.client_id);
          if (target) {
            Object.assign(target, patch);
            return 1;
          }
          return 0;
        }),
      };
      return withTenantScope(chain);
    });
    const knexMock = Object.assign(tableSpy, {
      fn: { now: vi.fn(() => 'db-now') },
      raw: vi.fn((sql: string, args: unknown[] = []) => ({ sql, args })),
    }) as any;

    // Blank / whitespace clientId fails closed without querying or mutating anything.
    const blankRes = await clearExcludedContactRetainedDiscrepanciesWithDb(knexMock, {
      tenantId: 'tenant-1',
      clientId: '   ',
      entraTenantId: 'entra-dir-1',
      entraObjectId: 'obj-shared',
      clearedReason: 'returned',
    });
    expect(blankRes).toEqual({ resolved: 0, queueItemIds: [] });
    expect(tableSpy).not.toHaveBeenCalled();

    // Scoped clear for client-a resolves ONLY client-a's row, leaving sibling client-b open.
    const scopedRes = await clearExcludedContactRetainedDiscrepanciesWithDb(knexMock, {
      tenantId: 'tenant-1',
      clientId: 'client-a',
      entraTenantId: 'entra-dir-1',
      entraObjectId: 'obj-shared',
      clearedReason: 'disabled_upstream',
    });
    expect(scopedRes).toEqual({ resolved: 1, queueItemIds: ['excl-client-a'] });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ id: 'excl-client-a', clientId: 'client-a' });
    expect(rows.find((r) => r.queue_item_id === 'excl-client-a')?.status).toBe('resolved');
    expect(rows.find((r) => r.queue_item_id === 'excl-client-b')?.status).toBe('open');
  });

  it('clearExcludedContactRetainedDiscrepanciesBatchWithDb acquires FOR UPDATE once in ascending queue_item_id order across inverted targets', async () => {
    const rows: Array<Record<string, unknown>> = [
      {
        tenant: 'tenant-1',
        queue_item_id: 'ffff-higher-uuid',
        client_id: 'client-a',
        entra_tenant_id: 'entra-dir-1',
        entra_object_id: 'obj-1',
        status: 'open',
        payload: { reason: ENTRA_EXCLUDED_CONTACT_RETAINED_REASON },
      },
      {
        tenant: 'tenant-1',
        queue_item_id: '0000-lower-uuid',
        client_id: 'client-b',
        entra_tenant_id: 'entra-dir-1',
        entra_object_id: 'obj-2',
        status: 'open',
        payload: { reason: ENTRA_EXCLUDED_CONTACT_RETAINED_REASON },
      },
      {
        tenant: 'tenant-1',
        queue_item_id: '5555-untargeted-cross-pair',
        client_id: 'client-a',
        entra_tenant_id: 'entra-dir-1',
        entra_object_id: 'obj-2',
        status: 'open',
        payload: { reason: ENTRA_EXCLUDED_CONTACT_RETAINED_REASON },
      },
    ];
    let selectCalls = 0;
    let forUpdateCalls = 0;
    const orderByCalls: Array<[string, string]> = [];
    const updatedOrder: string[] = [];

    const tableSpy = vi.fn((table: string) => {
      if (table !== 'entra_contact_reconciliation_queue') {
        throw new Error(`Unexpected table ${table}`);
      }
      let whereFilter: Record<string, unknown> = {};
      let whereInClientIds: string[] | null = null;
      const chain: any = {
        where: vi.fn((filter: Record<string, unknown>) => {
          whereFilter = { ...whereFilter, ...filter };
          return chain;
        }),
        whereIn: vi.fn((col: string, vals: string[]) => {
          if (col === 'client_id') whereInClientIds = vals;
          return chain;
        }),
        whereRaw: vi.fn(() => chain),
        orderBy: vi.fn((col: string, dir: string) => {
          orderByCalls.push([col, dir]);
          return chain;
        }),
        forUpdate: vi.fn(() => {
          forUpdateCalls += 1;
          return chain;
        }),
        select: vi.fn(async () => {
          selectCalls += 1;
          return rows.filter((r) => {
            if (whereInClientIds && !whereInClientIds.includes(String(r.client_id))) {
              return false;
            }
            return r.status === whereFilter.status;
          });
        }),
        update: vi.fn(async (patch: Record<string, unknown>) => {
          const id = String(whereFilter.queue_item_id ?? '');
          updatedOrder.push(id);
          const target = rows.find(
            (r) => r.queue_item_id === id && r.client_id === whereFilter.client_id
          );
          if (target) {
            Object.assign(target, patch);
            return 1;
          }
          return 0;
        }),
      };
      return withTenantScope(chain);
    });

    const knexMock = Object.assign(tableSpy, {
      fn: { now: vi.fn(() => 'db-now') },
      raw: vi.fn((sql: string, args: unknown[] = []) => ({ sql, args })),
    }) as any;

    const result = await clearExcludedContactRetainedDiscrepanciesBatchWithDb(knexMock, {
      tenantId: 'tenant-1',
      entraTenantId: 'entra-dir-1',
      targets: [
        { clientId: 'client-a', entraObjectId: 'obj-1' },
        { clientId: 'client-b', entraObjectId: 'obj-2' },
      ],
      clearedReason: 'transferred',
    });

    expect(selectCalls).toBe(1);
    expect(forUpdateCalls).toBe(1);
    expect(orderByCalls).toEqual([['queue_item_id', 'asc']]);
    expect(updatedOrder).toEqual(['0000-lower-uuid', 'ffff-higher-uuid']);
    expect(result).toEqual({
      resolved: 2,
      queueItemIds: ['0000-lower-uuid', 'ffff-higher-uuid'],
    });
    expect(rows.find((r) => r.queue_item_id === '5555-untargeted-cross-pair')?.status).toBe('open');
  });
});
