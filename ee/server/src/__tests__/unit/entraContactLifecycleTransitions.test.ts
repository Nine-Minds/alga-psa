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
  clearResolvedExcludedDiscrepanciesForPlanWithDb,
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
        commit: vi.fn(async () => undefined),
        rollback: vi.fn(async () => undefined),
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
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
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
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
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

  it('clearExcludedContactRetainedDiscrepanciesBatchWithDb and clearResolvedExcludedDiscrepanciesForPlanWithDb open an owning transaction on pool knex handles and run SELECT FOR UPDATE + UPDATE on the same trx', async () => {
    const rows: Array<Record<string, unknown>> = [
      {
        tenant: 'tenant-1',
        queue_item_id: 'ffff-pool-high',
        client_id: 'client-a',
        entra_tenant_id: 'entra-dir-1',
        entra_object_id: 'u-same-1',
        status: 'open',
        payload: { reason: ENTRA_EXCLUDED_CONTACT_RETAINED_REASON, marker: 'keep-1' },
      },
      {
        tenant: 'tenant-1',
        queue_item_id: '0000-pool-low',
        client_id: 'client-b',
        entra_tenant_id: 'entra-dir-1',
        entra_object_id: 'u-same-2',
        status: 'open',
        payload: { reason: ENTRA_EXCLUDED_CONTACT_RETAINED_REASON, marker: 'keep-2' },
      },
    ];

    const trxOps: Array<{ op: 'select' | 'update'; trxId: number; id?: string }> = [];
    let nextTrxId = 0;

    const createTrx = (trxId: number) => {
      const trxFn = vi.fn((table: string) => {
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
          orderBy: vi.fn(() => chain),
          forUpdate: vi.fn(() => chain),
          select: vi.fn(async () => {
            trxOps.push({ op: 'select', trxId });
            return rows.filter((r) => {
              if (r.status !== whereFilter.status) return false;
              if (whereFilter.client_id && r.client_id !== whereFilter.client_id) return false;
              if (whereInClientIds && !whereInClientIds.includes(String(r.client_id))) return false;
              return true;
            });
          }),
          update: vi.fn(async (patch: Record<string, unknown>) => {
            const id = String(whereFilter.queue_item_id ?? '');
            trxOps.push({ op: 'update', trxId, id });
            const target = rows.find(
              (r) => r.queue_item_id === id && r.client_id === whereFilter.client_id && r.status === 'open'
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

      return Object.assign(trxFn, {
        isTransaction: true,
        commit: vi.fn(async () => undefined),
        rollback: vi.fn(async () => undefined),
        fn: { now: vi.fn(() => 'db-now') },
        raw: vi.fn((sql: string, args: unknown[] = []) => ({ sql, args })),
      });
    };

    // Pool knex intentionally rejects direct table queries outside a transaction!
    const poolKnex = Object.assign(
      vi.fn(() => {
        throw new Error('Pool knex must not be queried directly outside knex.transaction()');
      }),
      {
        transaction: vi.fn(async (cb: (trx: any) => Promise<unknown>) => {
          nextTrxId += 1;
          return cb(createTrx(nextTrxId));
        }),
      }
    ) as any;

    // 1. Direct batch call with pool knex opens ONE transaction for SELECT FOR UPDATE + UPDATE.
    const batchResult = await clearExcludedContactRetainedDiscrepanciesBatchWithDb(poolKnex, {
      tenantId: 'tenant-1',
      entraTenantId: 'entra-dir-1',
      targets: [{ clientId: 'client-a', entraObjectId: 'u-same-1' }],
      clearedReason: 'matched_again',
    });
    expect(batchResult).toEqual({ resolved: 1, queueItemIds: ['ffff-pool-high'] });
    expect(poolKnex.transaction).toHaveBeenCalledTimes(1);
    expect(trxOps).toEqual([
      { op: 'select', trxId: 1 },
      { op: 'update', trxId: 1, id: 'ffff-pool-high' },
    ]);

    // Reset rows open and verify plan-level cleanup batches multiple same_owner transitions
    // into ONE owning transaction with ONE ascending FOR UPDATE select + ordered updates.
    rows[0].status = 'open';
    rows[0].payload = { reason: ENTRA_EXCLUDED_CONTACT_RETAINED_REASON, marker: 'keep-1' };
    rows[1].status = 'open';
    rows[1].payload = { reason: ENTRA_EXCLUDED_CONTACT_RETAINED_REASON, marker: 'keep-2' };
    trxOps.length = 0;

    const plan = {
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-dir-1',
      snapshotId: 'snap-1',
      snapshotRevision: 'rev-1',
      transitions: [
        {
          kind: 'same_owner',
          targetClientId: 'client-a',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'u-same-1' },
        },
        {
          kind: 'same_owner',
          targetClientId: 'client-b',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'u-same-2' },
        },
      ],
    } as any;

    const planResult = await clearResolvedExcludedDiscrepanciesForPlanWithDb(poolKnex, plan);
    expect(planResult).toEqual({
      resolved: 2,
      queueItemIds: ['0000-pool-low', 'ffff-pool-high'],
    });
    expect(poolKnex.transaction).toHaveBeenCalledTimes(2);
    expect(trxOps).toEqual([
      { op: 'select', trxId: 2 },
      { op: 'update', trxId: 2, id: '0000-pool-low' },
      { op: 'update', trxId: 2, id: 'ffff-pool-high' },
    ]);
  });

  it('enforces 5-stage canonical lock order (including stage-3 per-identity advisory lock) in executeEntraContactTransferWithDb and applyEntraContactReturnWithDb', async () => {
    const buildStage5Harness = (mode: 'transfer' | 'return') => {
      const lockOrder: string[] = [];
      const trx = Object.assign(
        vi.fn((table: string) => {
          if (table === 'entra_managed_tenants') {
            const chain: any = {
              forUpdate: vi.fn(() => {
                lockOrder.push('entra_managed_tenants');
                return chain;
              }),
              first: vi.fn(async () => ({
                managed_tenant_id: 'managed-1',
                entra_tenant_id: 'entra-dir-1',
              })),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }

          if (table === 'entra_client_tenant_mappings') {
            const chain: any = {
              andWhere: vi.fn(() => chain),
              whereIn: vi.fn(() => chain),
              orderBy: vi.fn(() => chain),
              forUpdate: vi.fn(() => {
                lockOrder.push('entra_client_tenant_mappings');
                return chain;
              }),
              select: vi.fn(async () => [
                {
                  mapping_id: 'map-a',
                  managed_tenant_id: 'managed-1',
                  client_id: 'client-a',
                  revision: 1,
                  deactivate_excluded_contacts: false,
                },
                {
                  mapping_id: 'map-b',
                  managed_tenant_id: 'managed-1',
                  client_id: 'client-b',
                  revision: 1,
                  deactivate_excluded_contacts: false,
                },
              ]),
              first: vi.fn(async () => ({
                mapping_id: 'map-a',
                managed_tenant_id: 'managed-1',
                client_id: 'client-a',
                revision: 1,
              })),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }

          if (table === 'entra_contact_links') {
            let filter: Record<string, unknown> = {};
            const chain: any = {
              forUpdate: vi.fn(() => {
                lockOrder.push('entra_contact_links');
                return chain;
              }),
              first: vi.fn(async () => {
                if ('contact_name_id' in filter) {
                  return undefined;
                }
                return {
                  link_id: 'link-1',
                  client_id: 'client-a',
                  contact_name_id: 'contact-a',
                  is_active: mode === 'transfer',
                  link_status: mode === 'transfer' ? 'active' : 'inactive',
                };
              }),
              update: vi.fn(async () => 1),
            };
            return withTenantScope({
              where: vi.fn((f: Record<string, unknown>) => {
                filter = f;
                return chain;
              }),
            });
          }

          if (table === 'entra_contact_link_transitions') {
            const chain: any = {
              andWhere: vi.fn(() => chain),
              whereNotNull: vi.fn(() => chain),
              whereIn: vi.fn(() => chain),
              orderBy: vi.fn(() => chain),
              limit: vi.fn(() => chain),
              select: vi.fn(async () => []),
              first: vi.fn(async () => undefined),
            };
            return withTenantScope({
              where: vi.fn(() => chain),
              insert: vi.fn(async () => [1]),
            });
          }

          if (table === 'contacts') {
            let filter: Record<string, unknown> = {};
            let whereInIds: string[] | null = null;
            let orderedAscById = false;
            const sourceContactRow = {
              contact_name_id: 'contact-a',
              client_id: 'client-a',
              full_name: 'User One',
              email: 'u-1@shared.test',
              is_inactive: false,
              entra_sync_status_reason: null,
              contact_kind: 'person',
            };
            const emailMatches = [
              {
                contact_name_id: 'contact-b',
                client_id: 'client-b',
                full_name: 'User One',
                email: 'u-1@shared.test',
                is_inactive: false,
                entra_sync_status_reason: null,
                contact_kind: 'person',
              },
            ];
            const allContacts = [sourceContactRow, emailMatches[0]];
            const chain: any = {
              whereRaw: vi.fn(() => chain),
              andWhereRaw: vi.fn(() => chain),
              forNoKeyUpdate: vi.fn(() => {
                lockOrder.push(
                  orderedAscById && whereInIds
                    ? `contacts:forNoKeyUpdate:${whereInIds.join(',')}`
                    : 'contacts:forNoKeyUpdate'
                );
                return chain;
              }),
              orderBy: vi.fn((col?: string, dir?: string) => {
                if (col === 'contact_name_id' && String(dir).toLowerCase() === 'asc') {
                  orderedAscById = true;
                  return chain;
                }
                return Promise.resolve(emailMatches);
              }),
              select: vi.fn(() => {
                if (whereInIds) {
                  return Promise.resolve(
                    allContacts.filter((row) => whereInIds!.includes(row.contact_name_id))
                  );
                }
                return chain;
              }),
              first: vi.fn(async () => {
                if (filter.client_id === 'client-b') {
                  return emailMatches[0];
                }
                return sourceContactRow;
              }),
              update: vi.fn(async () => 1),
            };
            return withTenantScope({
              where: vi.fn((f: Record<string, unknown>) => {
                filter = f;
                whereInIds = null;
                return chain;
              }),
              whereIn: vi.fn((_col: string, ids: string[]) => {
                whereInIds = [...ids];
                return chain;
              }),
            });
          }

          if (
            table.startsWith('contact_phone_numbers') ||
            table.startsWith('contact_additional_email_addresses')
          ) {
            const chain: any = {
              join: vi.fn(() => chain),
              leftJoin: vi.fn(() => chain),
              where: vi.fn(() => chain),
              whereIn: vi.fn(() => chain),
              orderBy: vi.fn(() => chain),
              select: vi.fn(() => chain),
              then: (resolve: (v: unknown[]) => unknown, reject?: (e: unknown) => unknown) =>
                Promise.resolve([]).then(resolve, reject),
            };
            return withTenantScope(chain);
          }

          if (table === 'entra_transition_pending_effects') {
            const chain: any = {
              whereIn: vi.fn(() => chain),
              first: vi.fn(async () => undefined),
              select: vi.fn(async () => []),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }

          if (table === 'users as u') {
            const chain: any = {
              where: vi.fn(() => chain),
              andWhereRaw: vi.fn(() => chain),
              join: vi.fn(() => chain),
              select: vi.fn(() => chain),
              then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
                Promise.resolve([]).then(resolve, reject),
            };
            return withTenantScope(chain);
          }

          if (table === 'portal_invitations') {
            const chain: any = {
              where: vi.fn(() => chain),
              whereNull: vi.fn(() => chain),
              first: vi.fn(async () => undefined),
              select: vi.fn(async () => []),
            };
            return withTenantScope(chain);
          }

          if (table === 'tenant_settings') {
            const chain: any = {
              first: vi.fn(async () => undefined),
            };
            return withTenantScope(chain);
          }

          if (table === 'co_managed_seat_assignments as a') {
            const chain: any = {
              where: vi.fn(() => chain),
              whereNot: vi.fn(() => chain),
              whereNull: vi.fn(() => chain),
              whereNotNull: vi.fn(() => chain),
              whereIn: vi.fn(() => chain),
              andWhere: vi.fn(() => chain),
              whereRaw: vi.fn(() => chain),
              orWhereRaw: vi.fn(() => chain),
              join: vi.fn(() => chain),
              leftJoin: vi.fn(() => chain),
              select: vi.fn(() => chain),
              orderBy: vi.fn(() => chain),
              then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
                Promise.resolve([]).then(resolve, reject),
            };
            return withTenantScope(chain);
          }

          if (table === 'entra_contact_reconciliation_queue') {
            const chain: any = {
              whereIn: vi.fn(() => chain),
              whereRaw: vi.fn(() => chain),
              orderBy: vi.fn(() => chain),
              forUpdate: vi.fn(() => {
                lockOrder.push('entra_contact_reconciliation_queue');
                return chain;
              }),
              select: vi.fn(async () => []),
              update: vi.fn(async () => 1),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }

          throw new Error(`Unexpected table ${table}`);
        }),
        {
          isTransaction: true,
          commit: vi.fn(async () => undefined),
          rollback: vi.fn(async () => undefined),
          fn: { now: vi.fn(() => 'db-now') },
          raw: vi.fn((sql: string, args: unknown[] = []) => {
            if (typeof sql === 'string' && sql.includes('pg_advisory_xact_lock')) {
              lockOrder.push(`pg_advisory_xact_lock:${String(args[0] ?? '')}`);
              return Promise.resolve({ rows: [] });
            }
            return { sql, args };
          }),
        }
      ) as any;

      const knex = {
        transaction: vi.fn(async (cb: (t: typeof trx) => Promise<unknown>) => cb(trx)),
      } as any;
      return { knex, lockOrder };
    };

    const transferHarness = buildStage5Harness('transfer');
    await executeEntraContactTransferWithDb(transferHarness.knex, {
      tenantId: 'Tenant-1',
      managedTenantId: 'managed-1',
      fromClientId: 'client-a',
      fromContactNameId: 'contact-a',
      fromLinkId: 'link-1',
      fromMappingId: 'map-a',
      expectedFromMappingRevision: 1,
      toClientId: 'client-b',
      toMappingId: 'map-b',
      expectedToMappingRevision: 1,
      user: makeUser('U-1'),
    });
    expect(transferHarness.lockOrder).toEqual([
      'entra_managed_tenants',
      'entra_client_tenant_mappings',
      'pg_advisory_xact_lock:entra:contact_identity:tenant-1:entra-dir-1:u-1',
      'entra_contact_links',
      'contacts:forNoKeyUpdate:contact-a,contact-b',
      'entra_contact_reconciliation_queue',
    ]);

    const returnHarness = buildStage5Harness('return');
    await applyEntraContactReturnWithDb(returnHarness.knex, {
      tenantId: 'Tenant-1',
      managedTenantId: 'managed-1',
      clientId: 'client-a',
      mappingId: 'map-a',
      expectedMappingRevision: 1,
      priorLink: {
        linkId: 'link-1',
        contactNameId: 'contact-a',
        clientId: 'client-a',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'U-1',
        isActive: false,
        linkStatus: 'inactive',
      },
      user: makeUser('U-1'),
    });
    expect(returnHarness.lockOrder).toEqual([
      'entra_managed_tenants',
      'entra_client_tenant_mappings',
      'pg_advisory_xact_lock:entra:contact_identity:tenant-1:entra-dir-1:u-1',
      'entra_contact_links',
      'entra_contact_reconciliation_queue',
    ]);
  });

  it('enforces stages 1–2 (managed tenant + mappings ordered by mapping_id ASC) before stage-3 advisory lock in exclusion and departure paths', async () => {
    const buildLifecycleLockHarness = (options: {
      managedTenantRows?: Array<{ managed_tenant_id: string }>;
      retainedDiscrepancy?: boolean;
    }) => {
      const lockOrder: string[] = [];
      const orderByCalls: Array<{ table: string; col: string; dir: string }> = [];
      const managedTenantRows = options.managedTenantRows ?? [{ managed_tenant_id: 'managed-1' }];

      const trx = Object.assign(
        vi.fn((table: string) => {
          if (table === 'entra_managed_tenants') {
            const chain: any = {
              orderBy: vi.fn((col: string, dir: string) => {
                orderByCalls.push({ table, col, dir });
                return chain;
              }),
              forUpdate: vi.fn(() => {
                lockOrder.push('entra_managed_tenants');
                return chain;
              }),
              first: vi.fn(async () => managedTenantRows[0]),
              select: vi.fn(async () => managedTenantRows),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }

          if (table === 'entra_client_tenant_mappings') {
            const chain: any = {
              andWhere: vi.fn(() => chain),
              whereIn: vi.fn(() => chain),
              orderBy: vi.fn((col: string, dir: string) => {
                orderByCalls.push({ table, col, dir });
                return chain;
              }),
              forUpdate: vi.fn(() => {
                lockOrder.push('entra_client_tenant_mappings');
                return chain;
              }),
              select: vi.fn(async () => [{ mapping_id: 'map-a' }]),
              first: vi.fn(async () => ({ mapping_id: 'map-a' })),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }

          if (table === 'entra_contact_links') {
            const chain: any = {
              andWhere: vi.fn(() => chain),
              forUpdate: vi.fn(() => {
                lockOrder.push('entra_contact_links');
                return chain;
              }),
              first: vi.fn(async () => ({
                link_id: 'link-1',
                contact_name_id: 'contact-a',
                client_id: 'client-a',
                is_active: true,
              })),
              update: vi.fn(async () => 1),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }

          if (table === 'contacts') {
            const chain: any = {
              where: vi.fn(() => chain),
              whereIn: vi.fn(() => chain),
              whereNull: vi.fn(() => chain),
              select: vi.fn(() => chain),
              first: vi.fn(async () => ({
                contact_name_id: 'contact-a',
                client_id: 'client-a',
                is_inactive: false,
                contact_kind: 'person',
                entra_sync_status_reason: null,
              })),
              update: vi.fn(async () => 1),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }

          if (
            table.startsWith('contact_phone_numbers') ||
            table.startsWith('contact_additional_email_addresses')
          ) {
            const chain: any = {
              join: vi.fn(() => chain),
              leftJoin: vi.fn(() => chain),
              where: vi.fn(() => chain),
              whereIn: vi.fn(() => chain),
              orderBy: vi.fn(() => chain),
              select: vi.fn(() => chain),
              then: (resolve: (v: unknown[]) => unknown, reject?: (e: unknown) => unknown) =>
                Promise.resolve([]).then(resolve, reject),
            };
            return withTenantScope(chain);
          }

          if (table === 'entra_contact_reconciliation_queue') {
            const chain: any = {
              whereIn: vi.fn(() => chain),
              whereRaw: vi.fn(() => chain),
              orderBy: vi.fn((col: string, dir: string) => {
                orderByCalls.push({ table, col, dir });
                return chain;
              }),
              forUpdate: vi.fn(() => {
                lockOrder.push('entra_contact_reconciliation_queue');
                return chain;
              }),
              select: vi.fn(async () => []),
              update: vi.fn(async () => 1),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }

          if (table === 'entra_transition_pending_effects') {
            const chain: any = {
              whereIn: vi.fn(() => chain),
              first: vi.fn(async () => undefined),
              select: vi.fn(async () => []),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }

          if (table === 'users as u') {
            const chain: any = {
              where: vi.fn(() => chain),
              andWhereRaw: vi.fn(() => chain),
              join: vi.fn(() => chain),
              select: vi.fn(() => chain),
              then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
                Promise.resolve([]).then(resolve, reject),
            };
            return withTenantScope(chain);
          }

          if (table === 'portal_invitations') {
            const chain: any = {
              where: vi.fn(() => chain),
              whereNull: vi.fn(() => chain),
              first: vi.fn(async () => undefined),
              select: vi.fn(async () => []),
            };
            return withTenantScope(chain);
          }

          if (table === 'tenant_settings') {
            const chain: any = {
              first: vi.fn(async () => undefined),
            };
            return withTenantScope(chain);
          }

          if (table === 'co_managed_seat_assignments as a') {
            const chain: any = {
              where: vi.fn(() => chain),
              whereNot: vi.fn(() => chain),
              whereNull: vi.fn(() => chain),
              whereNotNull: vi.fn(() => chain),
              whereIn: vi.fn(() => chain),
              andWhere: vi.fn(() => chain),
              whereRaw: vi.fn(() => chain),
              orWhereRaw: vi.fn(() => chain),
              join: vi.fn(() => chain),
              leftJoin: vi.fn(() => chain),
              select: vi.fn(() => chain),
              orderBy: vi.fn(() => chain),
              then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
                Promise.resolve([]).then(resolve, reject),
            };
            return withTenantScope(chain);
          }

          if (table === 'entra_contact_link_transitions') {
            return withTenantScope({
              insert: vi.fn(async () => [1]),
            });
          }

          throw new Error(`Unexpected table ${table}`);
        }),
        {
          isTransaction: true,
          commit: vi.fn(async () => undefined),
          rollback: vi.fn(async () => undefined),
          fn: { now: vi.fn(() => 'db-now') },
          raw: vi.fn((sql: string, args: unknown[] = []) => {
            if (typeof sql === 'string' && sql.includes('pg_advisory_xact_lock')) {
              lockOrder.push(`pg_advisory_xact_lock:${String(args[0] ?? '')}`);
              return Promise.resolve({ rows: [] });
            }
            if (
              typeof sql === 'string' &&
              /INSERT INTO entra_contact_reconciliation_queue/i.test(sql)
            ) {
              lockOrder.push('entra_contact_reconciliation_queue:insert');
              return Promise.resolve({
                rows: [{ queue_item_id: 'queue-inserted-1', inserted: true }],
              });
            }
            return { sql, args };
          }),
        }
      ) as any;

      const knex = {
        transaction: vi.fn(async (cb: (t: typeof trx) => Promise<unknown>) => cb(trx)),
      } as any;
      return { knex, lockOrder, orderByCalls };
    };

    const makeExclusionTransition = (deactivate: boolean) => ({
      kind: 'exclusion' as const,
      identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'U-1' },
      targetClientId: 'client-a',
      targetMappingId: 'map-a',
      targetMappingRevision: 1,
      priorOwner: {
        linkId: 'link-1',
        contactNameId: 'contact-a',
        clientId: 'client-a',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'U-1',
        isActive: true,
        linkStatus: 'active' as const,
      },
      unassignedReason: 'excluded' as const,
      exclusionReason: 'guest_user' as const,
      priorMappingDeactivatePolicy: deactivate,
      deactivateExcludedContacts: deactivate,
      user: makeUser('U-1', { userType: 'Guest' }),
    });

    // 1. Exclusion retained-discrepancy path with explicit managedTenantId
    const exclRetained = buildLifecycleLockHarness({ retainedDiscrepancy: true });
    const exclRetainedRes = await applyEntraContactExclusionWithDb(exclRetained.knex, {
      tenantId: 'Tenant-1',
      managedTenantId: 'managed-1',
      transition: makeExclusionTransition(false),
    });
    expect(exclRetainedRes.action).toBe('retained_discrepancy');
    expect(exclRetained.lockOrder).toEqual([
      'entra_managed_tenants',
      'entra_client_tenant_mappings',
      'pg_advisory_xact_lock:entra:contact_identity:tenant-1:entra-dir-1:u-1',
      'entra_contact_links',
      'entra_contact_reconciliation_queue:insert',
    ]);
    expect(exclRetained.orderByCalls).toContainEqual({
      table: 'entra_client_tenant_mappings',
      col: 'mapping_id',
      dir: 'asc',
    });

    // 2. Exclusion deactivate path with managedTenantId omitted (locks by entra_tenant_id ASC)
    const exclNullMt = buildLifecycleLockHarness({
      managedTenantRows: [{ managed_tenant_id: 'managed-1' }, { managed_tenant_id: 'managed-2' }],
    });
    const exclNullMtRes = await applyEntraContactExclusionWithDb(exclNullMt.knex, {
      tenantId: 'Tenant-1',
      managedTenantId: null,
      transition: makeExclusionTransition(true),
    });
    expect(exclNullMtRes.action).toBe('deactivated');
    expect(exclNullMt.lockOrder).toEqual([
      'entra_managed_tenants',
      'entra_client_tenant_mappings',
      'pg_advisory_xact_lock:entra:contact_identity:tenant-1:entra-dir-1:u-1',
      'entra_contact_links',
      'entra_contact_reconciliation_queue',
    ]);
    expect(exclNullMt.orderByCalls).toContainEqual({
      table: 'entra_managed_tenants',
      col: 'managed_tenant_id',
      dir: 'asc',
    });
    expect(exclNullMt.orderByCalls).toContainEqual({
      table: 'entra_client_tenant_mappings',
      col: 'mapping_id',
      dir: 'asc',
    });

    // 3. Exclusion with absent directory row still preserves non-throwing semantics
    const exclMissingDir = buildLifecycleLockHarness({ managedTenantRows: [] });
    const exclMissingDirRes = await applyEntraContactExclusionWithDb(exclMissingDir.knex, {
      tenantId: 'Tenant-1',
      managedTenantId: null,
      transition: makeExclusionTransition(true),
    });
    expect(exclMissingDirRes.action).toBe('deactivated');
    expect(exclMissingDir.lockOrder).toEqual([
      'entra_managed_tenants',
      'pg_advisory_xact_lock:entra:contact_identity:tenant-1:entra-dir-1:u-1',
      'entra_contact_links',
      'entra_contact_reconciliation_queue',
    ]);

    const departureTransition = {
      kind: 'departure' as const,
      identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'U-1' },
      departureReason: 'disabled' as const,
      targetClientId: 'client-a',
      targetMappingId: 'map-a',
      targetMappingRevision: 1,
      priorOwner: {
        linkId: 'link-1',
        contactNameId: 'contact-a',
        clientId: 'client-a',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'U-1',
        isActive: true,
        linkStatus: 'active' as const,
      },
      user: makeUser('U-1', { accountEnabled: false }),
    };

    // 4. Departure path with explicit managedTenantId
    const depExplicit = buildLifecycleLockHarness({});
    const depExplicitRes = await applyEntraContactDepartureWithDb(depExplicit.knex, {
      tenantId: 'Tenant-1',
      managedTenantId: 'managed-1',
      clientId: 'client-a',
      transition: departureTransition,
      markInactiveWhenDisabled: true,
    });
    expect(depExplicitRes.action).toBe('deactivated');
    expect(depExplicit.lockOrder).toEqual([
      'entra_managed_tenants',
      'entra_client_tenant_mappings',
      'pg_advisory_xact_lock:entra:contact_identity:tenant-1:entra-dir-1:u-1',
      'entra_contact_links',
      'entra_contact_reconciliation_queue',
    ]);
    expect(depExplicit.orderByCalls).toContainEqual({
      table: 'entra_client_tenant_mappings',
      col: 'mapping_id',
      dir: 'asc',
    });

    // 5. Departure path with managedTenantId omitted
    const depNullMt = buildLifecycleLockHarness({});
    const depNullMtRes = await applyEntraContactDepartureWithDb(depNullMt.knex, {
      tenantId: 'Tenant-1',
      managedTenantId: null,
      clientId: 'client-a',
      transition: departureTransition,
      markInactiveWhenDisabled: true,
    });
    expect(depNullMtRes.action).toBe('deactivated');
    expect(depNullMt.lockOrder).toEqual([
      'entra_managed_tenants',
      'entra_client_tenant_mappings',
      'pg_advisory_xact_lock:entra:contact_identity:tenant-1:entra-dir-1:u-1',
      'entra_contact_links',
      'entra_contact_reconciliation_queue',
    ]);
    expect(depNullMt.orderByCalls).toContainEqual({
      table: 'entra_managed_tenants',
      col: 'managed_tenant_id',
      dir: 'asc',
    });
    expect(depNullMt.orderByCalls).toContainEqual({
      table: 'entra_client_tenant_mappings',
      col: 'mapping_id',
      dir: 'asc',
    });
  });

  it('S12 (F038): applyEntraContactDepartureWithDb records suspect legacy seat review when no canonical link exists (single-client unlinked departure) while returning noop', async () => {
    const legacyUpsertCalls: Array<{ sql: string; bindings: unknown[] }> = [];
    const clientSingleId = '33333333-3333-4333-8333-333333333333';
    const managedSingleId = '22222222-2222-4222-8222-222222222222';
    const matchingLegacySeatRow = {
      assignment_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      arrangement_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      client_id: clientSingleId,
      contact_id: null,
      state: 'active',
      user_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      invitation_id: null,
      user_email: 'unlinked.departed@single.test',
      invitation_email: null,
      invitation_email_normalized: null,
    };

    const trx = Object.assign(
      vi.fn((table: string) => {
        if (table === 'entra_managed_tenants') {
          const chain: any = {
            orderBy: vi.fn(() => chain),
            forShare: vi.fn(() => chain),
            first: vi.fn(async () => ({ managed_tenant_id: managedSingleId })),
            select: vi.fn(async () => [{ managed_tenant_id: managedSingleId }]),
          };
          return withTenantScope({ where: vi.fn(() => chain) });
        }
        if (table === 'entra_client_tenant_mappings') {
          const chain: any = {
            whereNotNull: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            forShare: vi.fn(() => chain),
            select: vi.fn(async () => [
              {
                mapping_id: 'map-single',
                managed_tenant_id: managedSingleId,
                client_id: clientSingleId,
                revision: 1,
                deactivate_excluded_contacts: null,
              },
            ]),
          };
          return withTenantScope({ where: vi.fn(() => chain) });
        }
        if (table === 'entra_contact_links') {
          const chain: any = {
            forUpdate: vi.fn(() => chain),
            first: vi.fn(async () => undefined),
          };
          return withTenantScope({ where: vi.fn(() => chain) });
        }
        if (table === 'entra_transition_pending_effects') {
          const chain: any = {
            whereIn: vi.fn(() => chain),
            first: vi.fn(async () => undefined),
          };
          return withTenantScope({ where: vi.fn(() => chain) });
        }
        if (table === 'co_managed_seat_assignments as a') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereNot: vi.fn(() => chain),
            whereNull: vi.fn(() => chain),
            whereIn: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            whereRaw: vi.fn(() => chain),
            orWhereRaw: vi.fn(() => chain),
            join: vi.fn(() => chain),
            leftJoin: vi.fn(() => chain),
            select: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            then: (resolve: (v: unknown) => unknown) =>
              Promise.resolve([matchingLegacySeatRow]).then(resolve),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      }),
      {
        isTransaction: true,
        commit: vi.fn(async () => undefined),
        rollback: vi.fn(async () => undefined),
        fn: { now: vi.fn(() => 'db-now') },
        raw: vi.fn(async (sql: string, bindings: unknown[] = []) => {
          if (sql.includes('INSERT INTO entra_legacy_co_managed_seat_reviews')) {
            legacyUpsertCalls.push({ sql, bindings });
            return { rows: [{ review_id: 'rev-unlinked-dep-1', inserted: true }] };
          }
          return { rows: [] };
        }),
      }
    ) as any;

    const knex = {
      transaction: vi.fn(async (cb: (t: typeof trx) => Promise<unknown>) => cb(trx)),
    } as any;

    const outcome = await applyEntraContactDepartureWithDb(knex, {
      tenantId: '11111111-1111-4111-8111-111111111111',
      managedTenantId: managedSingleId,
      clientId: clientSingleId,
      expectedSiblingMappings: [{ mappingId: 'map-single', clientId: clientSingleId, revision: 1 }],
      transition: {
        kind: 'departure',
        identity: { entraTenantId: 'entra-dir-single', entraObjectId: 'obj-unlinked-1' },
        departureReason: 'disabled',
        targetClientId: clientSingleId,
        targetMappingId: 'map-single',
        targetMappingRevision: 1,
        priorOwner: null,
        user: makeUser('obj-unlinked-1', {
          email: 'unlinked.departed@single.test',
          userPrincipalName: 'unlinked.departed@single.test',
          accountEnabled: false,
        }),
      },
      markInactiveWhenDisabled: true,
    });

    expect(outcome).toEqual({ action: 'noop', deactivated: false });
    expect(legacyUpsertCalls).toHaveLength(1);
    expect(legacyUpsertCalls[0].bindings[3]).toBe(clientSingleId);
    expect(legacyUpsertCalls[0].bindings[5]).toBe('obj-unlinked-1');
    expect(legacyUpsertCalls[0].bindings[11]).toBe('departure');
    expect(legacyUpsertCalls[0].bindings[13]).toBeNull(); // link_id
    expect(legacyUpsertCalls[0].bindings[14]).toBe(clientSingleId); // source_client_id
    expect(legacyUpsertCalls[0].bindings[15]).toBeNull(); // source_contact_name_id
    expect(legacyUpsertCalls[0].bindings[18]).toBe('unlinked.departed@single.test');
  });

  it('S12 (F038): executeEntraContactTransferWithDb includes prior stored source and destination contact entra_user_principal_name in legacy seat review detection', async () => {
    const legacyUpsertCalls: Array<{ sql: string; bindings: unknown[] }> = [];
    const selectedColumns: Array<string[]> = [];

    const sourceContactRow = {
      contact_name_id: 'contact-a',
      client_id: 'client-a',
      email: 'source.mail@corp.test',
      entra_user_principal_name: 'legacy.only.upn@corp.test',
      is_inactive: false,
      entra_sync_status_reason: null,
      contact_kind: 'person',
    };
    const destContactRow = {
      contact_name_id: 'contact-b',
      client_id: 'client-b',
      email: 'renamed.mail@corp.test',
      entra_user_principal_name: 'dest.prior.upn@corp.test',
      is_inactive: false,
      entra_sync_status_reason: null,
      contact_kind: 'person',
    };
    const allContacts = [sourceContactRow, destContactRow];

    const matchingSourceUpnSeat = {
      assignment_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      arrangement_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      client_id: 'client-a',
      contact_id: null,
      state: 'active',
      user_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      invitation_id: null,
      user_email: 'legacy.only.upn@corp.test',
      invitation_email: null,
      invitation_email_normalized: null,
    };
    const matchingDestPriorUpnSeat = {
      assignment_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      arrangement_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      client_id: 'client-b',
      contact_id: null,
      state: 'invited',
      user_id: null,
      invitation_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      user_email: null,
      invitation_email: 'dest.prior.upn@corp.test',
      invitation_email_normalized: 'dest.prior.upn@corp.test',
    };

    const trx = Object.assign(
      vi.fn((table: string) => {
        if (table === 'entra_managed_tenants') {
          const chain: any = {
            orderBy: vi.fn(() => chain),
            forShare: vi.fn(() => chain),
            first: vi.fn(async () => ({ managed_tenant_id: 'managed-1' })),
            select: vi.fn(async () => [{ managed_tenant_id: 'managed-1' }]),
          };
          return withTenantScope({ where: vi.fn(() => chain) });
        }
        if (table === 'entra_client_tenant_mappings') {
          const chain: any = {
            whereNotNull: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            forShare: vi.fn(() => chain),
            select: vi.fn(async () => [
              {
                mapping_id: 'map-a',
                managed_tenant_id: 'managed-1',
                client_id: 'client-a',
                revision: 1,
                deactivate_excluded_contacts: true,
              },
              {
                mapping_id: 'map-b',
                managed_tenant_id: 'managed-1',
                client_id: 'client-b',
                revision: 1,
                deactivate_excluded_contacts: true,
              },
            ]),
            first: vi.fn(async () => undefined),
          };
          return withTenantScope({ where: vi.fn(() => chain) });
        }
        if (table === 'entra_contact_links') {
          let whereFilter: Record<string, unknown> = {};
          const chain: any = {
            forUpdate: vi.fn(() => chain),
            first: vi.fn(async () => {
              if (whereFilter.contact_name_id === 'contact-b') {
                return undefined;
              }
              return {
                link_id: 'link-1',
                client_id: 'client-a',
                contact_name_id: 'contact-a',
                is_active: true,
                link_status: 'active',
                metadata: {},
              };
            }),
            update: vi.fn(async () => 1),
          };
          return withTenantScope({
            where: vi.fn((f: Record<string, unknown>) => {
              whereFilter = f;
              return chain;
            }),
          });
        }
        if (table === 'entra_contact_link_transitions') {
          const chain: any = {
            where: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            whereNotNull: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            select: vi.fn(async () => []),
            first: vi.fn(async () => undefined),
            insert: vi.fn(async () => [1]),
          };
          return withTenantScope(chain);
        }
        if (table === 'contacts') {
          let filter: Record<string, unknown> = {};
          let whereInIds: string[] | null = null;
          const chain: any = {
            where: vi.fn(() => chain),
            whereIn: vi.fn((_col: string, ids: string[]) => {
              whereInIds = [...ids];
              return chain;
            }),
            whereRaw: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            andWhereRaw: vi.fn(() => chain),
            forNoKeyUpdate: vi.fn(() => chain),
            orderBy: vi.fn((col?: string, dir?: string) => {
              if (col === 'contact_name_id' && String(dir).toLowerCase() === 'asc') {
                return chain;
              }
              return Promise.resolve([destContactRow]);
            }),
            select: vi.fn((cols?: string[]) => {
              if (Array.isArray(cols)) {
                selectedColumns.push(cols);
              }
              if (whereInIds) {
                return Promise.resolve(
                  allContacts.filter((row) => whereInIds!.includes(row.contact_name_id))
                );
              }
              return chain;
            }),
            first: vi.fn(async (cols?: string[]) => {
              if (Array.isArray(cols)) {
                selectedColumns.push(cols);
              }
              if (filter.client_id === 'client-b') {
                return destContactRow;
              }
              return sourceContactRow;
            }),
            update: vi.fn(async () => 1),
          };
          return withTenantScope({
            where: vi.fn((f: Record<string, unknown>) => {
              filter = f;
              whereInIds = null;
              return chain;
            }),
            whereIn: vi.fn((_col: string, ids: string[]) => {
              whereInIds = [...ids];
              return chain;
            }),
          });
        }
        if (
          table.startsWith('contact_phone_numbers') ||
          table.startsWith('contact_additional_email_addresses')
        ) {
          const chain: any = {
            join: vi.fn(() => chain),
            leftJoin: vi.fn(() => chain),
            where: vi.fn(() => chain),
            whereIn: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            select: vi.fn(() => chain),
            then: (resolve: (v: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
          };
          return withTenantScope(chain);
        }
        if (table === 'entra_transition_pending_effects') {
          const chain: any = {
            whereIn: vi.fn(() => chain),
            first: vi.fn(async () => undefined),
            select: vi.fn(async () => []),
          };
          return withTenantScope({ where: vi.fn(() => chain) });
        }
        if (table === 'users as u') {
          const chain: any = {
            where: vi.fn(() => chain),
            andWhereRaw: vi.fn(() => chain),
            join: vi.fn(() => chain),
            select: vi.fn(() => chain),
            then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
          };
          return withTenantScope(chain);
        }
        if (table === 'portal_invitations') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereNull: vi.fn(() => chain),
            first: vi.fn(async () => undefined),
            select: vi.fn(async () => []),
          };
          return withTenantScope(chain);
        }
        if (table === 'tenant_settings') {
          const chain: any = {
            first: vi.fn(async () => undefined),
          };
          return withTenantScope(chain);
        }
        if (table === 'co_managed_seat_assignments as a') {
          let isLegacyQuery = false;
          const chain: any = {
            where: vi.fn(() => chain),
            whereNot: vi.fn(() => chain),
            whereNull: vi.fn((col?: string) => {
              if (col === 'a.contact_id') isLegacyQuery = true;
              return chain;
            }),
            whereNotNull: vi.fn(() => chain),
            whereIn: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            whereRaw: vi.fn(() => chain),
            orWhereRaw: vi.fn(() => chain),
            join: vi.fn(() => chain),
            leftJoin: vi.fn(() => chain),
            select: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            then: (resolve: (v: unknown) => unknown) =>
              Promise.resolve(
                isLegacyQuery ? [matchingSourceUpnSeat, matchingDestPriorUpnSeat] : []
              ).then(resolve),
          };
          return withTenantScope(chain);
        }
        if (table === 'entra_contact_reconciliation_queue') {
          const chain: any = {
            whereIn: vi.fn(() => chain),
            whereRaw: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            forUpdate: vi.fn(() => chain),
            select: vi.fn(async () => []),
            update: vi.fn(async () => 1),
          };
          return withTenantScope({ where: vi.fn(() => chain) });
        }
        throw new Error(`Unexpected table ${table}`);
      }),
      {
        isTransaction: true,
        commit: vi.fn(async () => undefined),
        rollback: vi.fn(async () => undefined),
        fn: { now: vi.fn(() => 'db-now') },
        raw: vi.fn(async (sql: string, bindings: unknown[] = []) => {
          if (sql.includes('INSERT INTO entra_legacy_co_managed_seat_reviews')) {
            legacyUpsertCalls.push({ sql, bindings });
            return { rows: [{ review_id: `rev-${legacyUpsertCalls.length}`, inserted: true }] };
          }
          return { rows: [] };
        }),
      }
    ) as any;

    const knex = {
      transaction: vi.fn(async (cb: (t: typeof trx) => Promise<unknown>) => cb(trx)),
    } as any;

    const result = await executeEntraContactTransferWithDb(knex, {
      tenantId: '11111111-1111-4111-8111-111111111111',
      managedTenantId: 'managed-1',
      fromClientId: 'client-a',
      fromContactNameId: 'contact-a',
      fromLinkId: 'link-1',
      fromMappingId: 'map-a',
      expectedFromMappingRevision: 1,
      toClientId: 'client-b',
      toMappingId: 'map-b',
      expectedToMappingRevision: 1,
      user: makeUser('u-upn-only', {
        email: 'renamed.mail@corp.test',
        userPrincipalName: 'renamed.upn@corp.test',
      }),
    });

    expect(result.action).toBe('transferred');
    expect(
      selectedColumns.some((cols) => cols.includes('entra_user_principal_name'))
    ).toBe(true);
    expect(legacyUpsertCalls).toHaveLength(2);
    expect(legacyUpsertCalls.map((call) => call.bindings[18]).sort()).toEqual([
      'dest.prior.upn@corp.test',
      'legacy.only.upn@corp.test',
    ]);
  });

  it('S12 audit fix #2: unlinked applyEntraContactDepartureWithDb enforces snapshot completeness, metadata, and maxSnapshotAgeMs before recording legacy reviews while preserving PRIOR_OWNER_MISMATCH precedence and non-snapshot no-op', async () => {
    const { EntraContactLinkGuardError } = await import(
      '@ee/lib/integrations/entra/sync/transitionCommitGuards'
    );

    const buildUnlinkedDepartureKnex = () => {
      let legacySeatQueryCount = 0;
      let legacyInsertCount = 0;

      const trx = Object.assign(
        vi.fn((table: string) => {
          if (table === 'entra_managed_tenants') {
            const chain: any = {
              forShare: vi.fn(() => chain),
              first: vi.fn(async () => ({
                managed_tenant_id: 'managed-1',
                entra_tenant_id: 'entra-dir-1',
              })),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          if (table === 'entra_client_tenant_mappings') {
            const chain: any = {
              orderBy: vi.fn(() => chain),
              forShare: vi.fn(() => chain),
              select: vi.fn(async () => [
                {
                  mapping_id: 'map-a',
                  managed_tenant_id: 'managed-1',
                  client_id: 'client-a',
                  revision: 1,
                  deactivate_excluded_contacts: true,
                },
              ]),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          if (table === 'entra_contact_links') {
            const chain: any = {
              forUpdate: vi.fn(() => chain),
              first: vi.fn(async () => undefined),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          if (table === 'entra_transition_pending_effects') {
            const chain: any = {
              whereIn: vi.fn(() => chain),
              first: vi.fn(async () => undefined),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          if (table === 'co_managed_seat_assignments as a') {
            legacySeatQueryCount += 1;
            const chain: any = {
              where: vi.fn(() => chain),
              whereNot: vi.fn(() => chain),
              whereNull: vi.fn(() => chain),
              whereIn: vi.fn(() => chain),
              andWhere: vi.fn(() => chain),
              whereRaw: vi.fn(() => chain),
              orWhereRaw: vi.fn(() => chain),
              join: vi.fn(() => chain),
              leftJoin: vi.fn(() => chain),
              select: vi.fn(() => chain),
              orderBy: vi.fn(() => chain),
              then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
            };
            return withTenantScope(chain);
          }
          throw new Error(`Unexpected table ${table}`);
        }),
        {
          isTransaction: true,
          commit: vi.fn(async () => undefined),
          rollback: vi.fn(async () => undefined),
          fn: { now: vi.fn(() => 'db-now') },
          raw: vi.fn(async (sql: string) => {
            if (sql.includes('INSERT INTO entra_legacy_co_managed_seat_reviews')) {
              legacyInsertCount += 1;
            }
            return { rows: [] };
          }),
        }
      ) as any;

      const knex = {
        transaction: vi.fn(async (cb: (t: typeof trx) => Promise<unknown>) => cb(trx)),
      } as any;

      return {
        knex,
        getLegacySeatQueryCount: () => legacySeatQueryCount,
        getLegacyInsertCount: () => legacyInsertCount,
      };
    };

    const unlinkedTransition = {
      kind: 'departure' as const,
      identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'u-unlinked-dep' },
      departureReason: 'disabled' as const,
      targetClientId: 'client-a',
      targetMappingId: 'map-a',
      targetMappingRevision: 1,
      priorOwner: null,
      user: makeUser('u-unlinked-dep', {
        email: 'unlinked.dep@shared.test',
        accountEnabled: false,
      }),
    };

    // 1. Incomplete snapshot MUST throw STALE_SNAPSHOT before querying or inserting legacy reviews
    const incompleteCase = buildUnlinkedDepartureKnex();
    await expect(
      applyEntraContactDepartureWithDb(incompleteCase.knex, {
        tenantId: 'tenant-1',
        managedTenantId: 'managed-1',
        clientId: 'client-a',
        transition: unlinkedTransition,
        snapshotId: 'snap-inc',
        snapshotRevision: 'rev-inc',
        snapshotCollectedAt: '2026-12-22T12:00:00.000Z',
        snapshotComplete: false,
      })
    ).rejects.toMatchObject({
      name: EntraContactLinkGuardError.name,
      code: 'STALE_SNAPSHOT',
    });
    expect(incompleteCase.getLegacySeatQueryCount()).toBe(0);
    expect(incompleteCase.getLegacyInsertCount()).toBe(0);

    // 2. Stale snapshot (age > maxSnapshotAgeMs) MUST throw STALE_SNAPSHOT before querying or inserting legacy reviews
    const staleCase = buildUnlinkedDepartureKnex();
    await expect(
      applyEntraContactDepartureWithDb(staleCase.knex, {
        tenantId: 'tenant-1',
        managedTenantId: 'managed-1',
        clientId: 'client-a',
        transition: unlinkedTransition,
        snapshotId: 'snap-old',
        snapshotRevision: 'rev-old',
        snapshotCollectedAt: '2026-12-22T10:00:00.000Z',
        snapshotComplete: true,
        maxSnapshotAgeMs: 60_000,
        nowMs: Date.parse('2026-12-22T10:05:00.000Z'),
      })
    ).rejects.toMatchObject({
      name: EntraContactLinkGuardError.name,
      code: 'STALE_SNAPSHOT',
    });
    expect(staleCase.getLegacySeatQueryCount()).toBe(0);
    expect(staleCase.getLegacyInsertCount()).toBe(0);

    // 3. Missing snapshot metadata when snapshot fields are partially supplied MUST throw STALE_SNAPSHOT
    const missingMetaCase = buildUnlinkedDepartureKnex();
    await expect(
      applyEntraContactDepartureWithDb(missingMetaCase.knex, {
        tenantId: 'tenant-1',
        managedTenantId: 'managed-1',
        clientId: 'client-a',
        transition: unlinkedTransition,
        snapshotId: 'snap-partial',
      })
    ).rejects.toMatchObject({
      name: EntraContactLinkGuardError.name,
      code: 'STALE_SNAPSHOT',
    });
    expect(missingMetaCase.getLegacySeatQueryCount()).toBe(0);

    // 4. PRIOR_OWNER_MISMATCH retains precedence over STALE_SNAPSHOT when expectedSiblingMappings + priorOwner are set
    const priorMismatchCase = buildUnlinkedDepartureKnex();
    await expect(
      applyEntraContactDepartureWithDb(priorMismatchCase.knex, {
        tenantId: 'tenant-1',
        managedTenantId: 'managed-1',
        clientId: 'client-a',
        expectedSiblingMappings: [{ mappingId: 'map-a', clientId: 'client-a', revision: 1 }],
        transition: {
          ...unlinkedTransition,
          priorOwner: {
            linkId: 'link-gone',
            contactNameId: 'contact-gone',
            clientId: 'client-a',
            entraTenantId: 'entra-dir-1',
            entraObjectId: 'u-unlinked-dep',
            isActive: true,
            linkStatus: 'active',
          },
        },
        snapshotId: 'snap-inc-2',
        snapshotRevision: 'rev-inc-2',
        snapshotCollectedAt: '2026-12-22T12:00:00.000Z',
        snapshotComplete: false,
      })
    ).rejects.toMatchObject({
      name: EntraContactLinkGuardError.name,
      code: 'PRIOR_OWNER_MISMATCH',
    });
    expect(priorMismatchCase.getLegacySeatQueryCount()).toBe(0);

    // 5. Non-snapshot caller (all snapshot fields omitted) still proceeds normally
    const nonSnapshotCase = buildUnlinkedDepartureKnex();
    const nonSnapshotOutcome = await applyEntraContactDepartureWithDb(nonSnapshotCase.knex, {
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      clientId: 'client-a',
      transition: unlinkedTransition,
    });
    expect(nonSnapshotOutcome).toEqual({ action: 'noop', deactivated: false });
    expect(nonSnapshotCase.getLegacySeatQueryCount()).toBe(1);
  });
});
