import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntraSyncUser } from '@ee/lib/integrations/entra/sync/types';
import { EntraContactLinkGuardError } from '@ee/lib/integrations/entra/sync/transitionCommitGuards';

const mocks = vi.hoisted(() => ({
  applyEntraContactDepartureMock: vi.fn(),
  applyEntraContactExclusionMock: vi.fn(),
  selectDeactivatableExcludedEntraIdentitiesMock: vi.fn(),
  markDisabledEntraUsersInactiveMock: vi.fn(),
  markDeletedEntraUsersInactiveMock: vi.fn(),
  markExcludedEntraUsersInactiveMock: vi.fn(),
}));

const {
  applyEntraContactDepartureMock,
  applyEntraContactExclusionMock,
  selectDeactivatableExcludedEntraIdentitiesMock,
  markDisabledEntraUsersInactiveMock,
  markDeletedEntraUsersInactiveMock,
  markExcludedEntraUsersInactiveMock,
} = mocks;

vi.mock('@ee/lib/integrations/entra/sync/contactLifecycleTransitions', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    applyEntraContactDeparture: mocks.applyEntraContactDepartureMock,
    applyEntraContactExclusion: mocks.applyEntraContactExclusionMock,
  };
});

vi.mock('@ee/lib/integrations/entra/sync/disableHandler', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    selectDeactivatableExcludedEntraIdentities: mocks.selectDeactivatableExcludedEntraIdentitiesMock,
    markDisabledEntraUsersInactive: mocks.markDisabledEntraUsersInactiveMock,
    markDeletedEntraUsersInactive: mocks.markDeletedEntraUsersInactiveMock,
    markExcludedEntraUsersInactive: mocks.markExcludedEntraUsersInactiveMock,
  };
});

import { executeEntraSync } from '@ee/lib/integrations/entra/sync/syncEngine';

function makeUser(id: string): EntraSyncUser {
  return {
    entraTenantId: 'dir-1',
    entraObjectId: id,
    userPrincipalName: `${id}@example.test`,
    email: `${id}@example.test`,
    displayName: `User ${id}`,
    givenName: 'User',
    surname: id,
    accountEnabled: true,
    jobTitle: null,
    mobilePhone: null,
    businessPhones: [],
    raw: {},
  };
}

describe('executeEntraSync per-item error isolation for departure and exclusion transitions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectDeactivatableExcludedEntraIdentitiesMock.mockResolvedValue([]);
  });

  it('isolates PENDING_RECONCILIATION errors in departure, deactivatable exclusion, and retained exclusion loops so sibling identities continue', async () => {
    applyEntraContactDepartureMock
      .mockRejectedValueOnce(
        new EntraContactLinkGuardError('PENDING_RECONCILIATION', 'dep-1 mid recovery')
      )
      .mockResolvedValueOnce({
        action: 'deactivated',
        deactivated: true,
        linkId: 'link-dep-2',
        contactNameId: 'contact-dep-2',
      });

    applyEntraContactExclusionMock
      .mockRejectedValueOnce(
        new EntraContactLinkGuardError('PENDING_RECONCILIATION', 'excl-deact-1 mid recovery')
      )
      .mockResolvedValueOnce({
        action: 'deactivated',
        deactivated: true,
        discrepancySurfaced: false,
        linkId: 'link-excl-2',
        contactNameId: 'contact-excl-2',
      })
      .mockRejectedValueOnce(
        new EntraContactLinkGuardError('PENDING_RECONCILIATION', 'excl-ret-1 mid recovery')
      )
      .mockResolvedValueOnce({
        action: 'retained_discrepancy',
        deactivated: false,
        discrepancySurfaced: true,
        discrepancyAction: 'inserted',
        queueItemId: 'q-ret-2',
        linkId: 'link-ret-2',
        contactNameId: 'contact-ret-2',
      });

    const result = await executeEntraSync({
      tenantId: 'tenant-1',
      clientId: 'client-a',
      managedTenantId: 'mt-1',
      users: [],
      dryRun: false,
      throwOnStaleTransitionError: true,
      departureTransitions: [
        {
          kind: 'departure',
          identity: { entraTenantId: 'dir-1', entraObjectId: 'dep-1' },
          departureReason: 'disabled',
          targetClientId: 'client-a',
          targetMappingId: 'map-a',
          targetMappingRevision: 1,
          priorOwner: {
            linkId: 'link-dep-1',
            contactNameId: 'contact-dep-1',
            clientId: 'client-a',
            entraTenantId: 'dir-1',
            entraObjectId: 'dep-1',
            isActive: false,
            linkStatus: 'pending_reconciliation',
          },
          user: makeUser('dep-1'),
        },
        {
          kind: 'departure',
          identity: { entraTenantId: 'dir-1', entraObjectId: 'dep-2' },
          departureReason: 'disabled',
          targetClientId: 'client-a',
          targetMappingId: 'map-a',
          targetMappingRevision: 1,
          priorOwner: {
            linkId: 'link-dep-2',
            contactNameId: 'contact-dep-2',
            clientId: 'client-a',
            entraTenantId: 'dir-1',
            entraObjectId: 'dep-2',
            isActive: true,
            linkStatus: 'active',
          },
          user: makeUser('dep-2'),
        },
      ],
      exclusionTransitions: [
        {
          kind: 'exclusion',
          identity: { entraTenantId: 'dir-1', entraObjectId: 'excl-deact-1' },
          targetClientId: 'client-a',
          targetMappingId: 'map-a',
          targetMappingRevision: 1,
          priorOwner: {
            linkId: 'link-excl-1',
            contactNameId: 'contact-excl-1',
            clientId: 'client-a',
            entraTenantId: 'dir-1',
            entraObjectId: 'excl-deact-1',
            isActive: false,
            linkStatus: 'pending_reconciliation',
          },
          unassignedReason: 'no_matching_rule',
          exclusionReason: 'no_matching_rule',
          priorMappingDeactivatePolicy: true,
          deactivateExcludedContacts: true,
          user: makeUser('excl-deact-1'),
        },
        {
          kind: 'exclusion',
          identity: { entraTenantId: 'dir-1', entraObjectId: 'excl-deact-2' },
          targetClientId: 'client-a',
          targetMappingId: 'map-a',
          targetMappingRevision: 1,
          priorOwner: {
            linkId: 'link-excl-2',
            contactNameId: 'contact-excl-2',
            clientId: 'client-a',
            entraTenantId: 'dir-1',
            entraObjectId: 'excl-deact-2',
            isActive: true,
            linkStatus: 'active',
          },
          unassignedReason: 'no_matching_rule',
          exclusionReason: 'no_matching_rule',
          priorMappingDeactivatePolicy: true,
          deactivateExcludedContacts: true,
          user: makeUser('excl-deact-2'),
        },
        {
          kind: 'exclusion',
          identity: { entraTenantId: 'dir-1', entraObjectId: 'excl-ret-1' },
          targetClientId: 'client-a',
          targetMappingId: 'map-a',
          targetMappingRevision: 1,
          priorOwner: {
            linkId: 'link-ret-1',
            contactNameId: 'contact-ret-1',
            clientId: 'client-a',
            entraTenantId: 'dir-1',
            entraObjectId: 'excl-ret-1',
            isActive: false,
            linkStatus: 'pending_reconciliation',
          },
          unassignedReason: 'no_matching_rule',
          exclusionReason: 'no_matching_rule',
          priorMappingDeactivatePolicy: false,
          deactivateExcludedContacts: false,
          user: makeUser('excl-ret-1'),
        },
        {
          kind: 'exclusion',
          identity: { entraTenantId: 'dir-1', entraObjectId: 'excl-ret-2' },
          targetClientId: 'client-a',
          targetMappingId: 'map-a',
          targetMappingRevision: 1,
          priorOwner: {
            linkId: 'link-ret-2',
            contactNameId: 'contact-ret-2',
            clientId: 'client-a',
            entraTenantId: 'dir-1',
            entraObjectId: 'excl-ret-2',
            isActive: true,
            linkStatus: 'active',
          },
          unassignedReason: 'no_matching_rule',
          exclusionReason: 'no_matching_rule',
          priorMappingDeactivatePolicy: false,
          deactivateExcludedContacts: false,
          user: makeUser('excl-ret-2'),
        },
      ],
    });

    expect(result.counters.inactivated).toBe(2); // dep-2 + excl-deact-2 succeeded
    expect(result.counters.failed).toBe(3); // dep-1, excl-deact-1, excl-ret-1 recorded cleanly
    expect(result.excludedContactsOutOfScope).toBe(2); // excl-deact-2 + excl-ret-2
    expect(result.userIssues.map((i) => i.entraObjectId)).toEqual([
      'dep-1',
      'excl-deact-1',
      'excl-ret-1',
    ]);
    expect(result.userIssues.every((i) => i.severity === 'failure')).toBe(true);
  });

  it('rethrows stale errors when throwOnStaleTransitionError is true, and records them when false', async () => {
    const departureTransition = {
      kind: 'departure' as const,
      identity: { entraTenantId: 'dir-1', entraObjectId: 'dep-stale' },
      departureReason: 'disabled' as const,
      targetClientId: 'client-a',
      targetMappingId: 'map-a',
      targetMappingRevision: 1,
      priorOwner: {
        linkId: 'link-dep-stale',
        contactNameId: 'contact-dep-stale',
        clientId: 'client-a',
        entraTenantId: 'dir-1',
        entraObjectId: 'dep-stale',
        isActive: true,
        linkStatus: 'active',
      },
      user: makeUser('dep-stale'),
    };

    applyEntraContactDepartureMock.mockRejectedValueOnce(
      new EntraContactLinkGuardError('STALE_SIBLING_MAPPINGS', 'siblings stale')
    );

    await expect(
      executeEntraSync({
        tenantId: 'tenant-1',
        clientId: 'client-a',
        managedTenantId: 'mt-1',
        users: [],
        dryRun: false,
        throwOnStaleTransitionError: true,
        departureTransitions: [departureTransition],
      })
    ).rejects.toMatchObject({ code: 'STALE_SIBLING_MAPPINGS' });

    applyEntraContactDepartureMock.mockRejectedValueOnce(
      new EntraContactLinkGuardError('STALE_SIBLING_MAPPINGS', 'siblings stale')
    );

    const recorded = await executeEntraSync({
      tenantId: 'tenant-1',
      clientId: 'client-a',
      managedTenantId: 'mt-1',
      users: [],
      dryRun: false,
      throwOnStaleTransitionError: false,
      departureTransitions: [departureTransition],
    });
    expect(recorded.counters.failed).toBe(1);
    expect(recorded.userIssues).toHaveLength(1);
    expect(recorded.userIssues[0].entraObjectId).toBe('dep-stale');
  });

  it('isolates PENDING_RECONCILIATION across legacy disabled, deleted, and excluded fallback paths while threading mapping guards and counting only healthy siblings', async () => {
    const expectedSiblings = [
      { mappingId: 'map-a', clientId: 'client-a', revision: 3 },
      { mappingId: 'map-b', clientId: 'client-b', revision: 1 },
    ];

    markDisabledEntraUsersInactiveMock.mockImplementationOnce(
      async (_tenantId, _clientId, identities, options) => {
        options?.onPendingReconciliation?.({
          identity: identities[0],
          code: 'PENDING_RECONCILIATION',
          message: 'dis-pending mid recovery',
        });
        return 1;
      }
    );
    markDeletedEntraUsersInactiveMock.mockImplementationOnce(
      async (_tenantId, _clientId, identities, options) => {
        options?.onPendingReconciliation?.({
          identity: identities[0],
          code: 'PENDING_RECONCILIATION',
          message: 'del-pending mid recovery',
        });
        return 1;
      }
    );
    markExcludedEntraUsersInactiveMock.mockImplementationOnce(
      async (_tenantId, _clientId, identities, options) => {
        options?.onPendingReconciliation?.({
          identity: identities[0],
          code: 'PENDING_RECONCILIATION',
          message: 'excl-pending mid recovery',
        });
        return 1;
      }
    );

    const result = await executeEntraSync({
      tenantId: 'tenant-1',
      clientId: 'client-a',
      managedTenantId: 'mt-1',
      mappingId: 'map-a',
      expectedMappingRevision: 3,
      expectedSiblingMappings: expectedSiblings,
      users: [],
      dryRun: false,
      throwOnStaleTransitionError: true,
      deactivateExcludedContacts: true,
      disabledIdentities: [
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'dis-pending',
          userPrincipalName: 'dis-pending@example.test',
          displayName: 'Disabled Pending',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'dis-healthy',
          userPrincipalName: 'dis-healthy@example.test',
          displayName: 'Disabled Healthy',
        },
      ],
      deletedIdentities: [
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'del-pending',
          userPrincipalName: 'del-pending@example.test',
          displayName: 'Deleted Pending',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'del-healthy',
          userPrincipalName: 'del-healthy@example.test',
          displayName: 'Deleted Healthy',
        },
      ],
      excludedIdentities: [
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'excl-pending',
          userPrincipalName: 'excl-pending@example.test',
          displayName: 'Excluded Pending',
          reason: 'no_matching_rule',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'excl-healthy',
          userPrincipalName: 'excl-healthy@example.test',
          displayName: 'Excluded Healthy',
          reason: 'no_matching_rule',
        },
      ],
    });

    const expectedOptionsMatcher = expect.objectContaining({
      managedTenantId: 'mt-1',
      mappingId: 'map-a',
      expectedMappingRevision: 3,
      expectedSiblingMappings: expectedSiblings,
      onPendingReconciliation: expect.any(Function),
    });

    expect(markDisabledEntraUsersInactiveMock).toHaveBeenCalledWith(
      'tenant-1',
      'client-a',
      [
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'dis-pending',
          userPrincipalName: 'dis-pending@example.test',
          displayName: 'Disabled Pending',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'dis-healthy',
          userPrincipalName: 'dis-healthy@example.test',
          displayName: 'Disabled Healthy',
        },
      ],
      expectedOptionsMatcher
    );
    expect(markDeletedEntraUsersInactiveMock).toHaveBeenCalledWith(
      'tenant-1',
      'client-a',
      [
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'del-pending',
          userPrincipalName: 'del-pending@example.test',
          displayName: 'Deleted Pending',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'del-healthy',
          userPrincipalName: 'del-healthy@example.test',
          displayName: 'Deleted Healthy',
        },
      ],
      expectedOptionsMatcher
    );
    expect(markExcludedEntraUsersInactiveMock).toHaveBeenCalledWith(
      'tenant-1',
      'client-a',
      expect.arrayContaining([
        expect.objectContaining({ entraObjectId: 'excl-pending' }),
        expect.objectContaining({ entraObjectId: 'excl-healthy' }),
      ]),
      expectedOptionsMatcher
    );

    expect(result.counters.inactivated).toBe(3); // 1 disabled + 1 deleted + 1 excluded healthy sibling
    expect(result.counters.failed).toBe(3); // 3 pending identities isolated
    expect(result.excludedContactsOutOfScope).toBe(1); // only healthy excluded sibling counted
    expect(result.userIssues).toEqual([
      {
        severity: 'failure',
        stage: 'link',
        entraObjectId: 'dis-pending',
        userPrincipalName: 'dis-pending@example.test',
        displayName: 'Disabled Pending',
        contactNameId: null,
        message: 'dis-pending mid recovery',
      },
      {
        severity: 'failure',
        stage: 'link',
        entraObjectId: 'del-pending',
        userPrincipalName: 'del-pending@example.test',
        displayName: 'Deleted Pending',
        contactNameId: null,
        message: 'del-pending mid recovery',
      },
      {
        severity: 'failure',
        stage: 'link',
        entraObjectId: 'excl-pending',
        userPrincipalName: 'excl-pending@example.test',
        displayName: 'Excluded Pending',
        contactNameId: null,
        message: 'excl-pending mid recovery',
      },
    ]);
  });

  it('rethrows stale transition errors from legacy fallback phases when throwOnStaleTransitionError is true, and isolates them without aborting subsequent phases when false', async () => {
    markDisabledEntraUsersInactiveMock.mockRejectedValueOnce(
      new EntraContactLinkGuardError('STALE_MAPPING_REVISION', 'revision drifted')
    );

    await expect(
      executeEntraSync({
        tenantId: 'tenant-1',
        clientId: 'client-a',
        managedTenantId: 'mt-1',
        users: [],
        dryRun: false,
        throwOnStaleTransitionError: true,
        disabledIdentities: [{ entraTenantId: 'dir-1', entraObjectId: 'dis-stale' }],
        deletedIdentities: [{ entraTenantId: 'dir-1', entraObjectId: 'del-after' }],
      })
    ).rejects.toMatchObject({ code: 'STALE_MAPPING_REVISION' });
    expect(markDeletedEntraUsersInactiveMock).not.toHaveBeenCalled();

    markDisabledEntraUsersInactiveMock.mockRejectedValueOnce(
      new EntraContactLinkGuardError('STALE_MAPPING_REVISION', 'revision drifted')
    );
    markDeletedEntraUsersInactiveMock.mockResolvedValueOnce(1);
    markExcludedEntraUsersInactiveMock.mockResolvedValueOnce(1);

    const recorded = await executeEntraSync({
      tenantId: 'tenant-1',
      clientId: 'client-a',
      managedTenantId: 'mt-1',
      users: [],
      dryRun: false,
      throwOnStaleTransitionError: false,
      deactivateExcludedContacts: true,
      disabledIdentities: [
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'dis-stale',
          userPrincipalName: 'dis-stale@example.test',
          displayName: 'Disabled Stale',
        },
      ],
      deletedIdentities: [{ entraTenantId: 'dir-1', entraObjectId: 'del-ok' }],
      excludedIdentities: [
        { entraTenantId: 'dir-1', entraObjectId: 'excl-ok', reason: 'no_matching_rule' },
      ],
    });

    expect(recorded.counters.failed).toBe(1);
    expect(recorded.counters.inactivated).toBe(2);
    expect(recorded.excludedContactsOutOfScope).toBe(1);
    expect(recorded.userIssues).toEqual([
      {
        severity: 'failure',
        stage: 'link',
        entraObjectId: 'dis-stale',
        userPrincipalName: 'dis-stale@example.test',
        displayName: 'Disabled Stale',
        contactNameId: null,
        message: 'revision drifted',
      },
    ]);
  });

  it('preserves committed counts and attributes mid-batch non-pending errors to identity #2 via onIdentityError across disabled, deleted, and excluded legacy paths', async () => {
    markDisabledEntraUsersInactiveMock.mockImplementationOnce(
      async (_tenantId, _clientId, identities, options) => {
        // Identity #1 commits, identity #2 throws a generic error with no entraObjectId, identity #3 commits.
        options?.onIdentityError?.({
          identity: identities[1],
          operation: 'disabled',
          error: new Error('db connection reset on disabled #2'),
        });
        return 2;
      }
    );
    markDeletedEntraUsersInactiveMock.mockImplementationOnce(
      async (_tenantId, _clientId, identities, options) => {
        options?.onIdentityError?.({
          identity: {
            entraTenantId: identities[1].entraTenantId.toUpperCase(),
            entraObjectId: identities[1].entraObjectId.toUpperCase(),
          },
          operation: 'deleted',
          error: new Error('unexpected write error on deleted #2'),
        });
        return 2;
      }
    );
    markExcludedEntraUsersInactiveMock.mockImplementationOnce(
      async (_tenantId, _clientId, identities, options) => {
        options?.onIdentityError?.({
          identity: identities[1],
          operation: 'excluded',
          error: new Error('statement timeout on excluded #2'),
        });
        return 2;
      }
    );

    const result = await executeEntraSync({
      tenantId: 'tenant-1',
      clientId: 'client-a',
      managedTenantId: 'mt-1',
      mappingId: 'map-a',
      expectedMappingRevision: 2,
      users: [],
      dryRun: false,
      throwOnStaleTransitionError: true,
      deactivateExcludedContacts: true,
      disabledIdentities: [
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'dis-1',
          userPrincipalName: 'dis-1@example.test',
          displayName: 'Disabled One',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'dis-2',
          userPrincipalName: 'dis-2@example.test',
          displayName: 'Disabled Two',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'dis-3',
          userPrincipalName: 'dis-3@example.test',
          displayName: 'Disabled Three',
        },
      ],
      deletedIdentities: [
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'del-1',
          userPrincipalName: 'del-1@example.test',
          displayName: 'Deleted One',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'del-2',
          userPrincipalName: 'del-2@example.test',
          displayName: 'Deleted Two',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'del-3',
          userPrincipalName: 'del-3@example.test',
          displayName: 'Deleted Three',
        },
      ],
      excludedIdentities: [
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'excl-1',
          userPrincipalName: 'excl-1@example.test',
          displayName: 'Excluded One',
          reason: 'no_matching_rule',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'excl-2',
          userPrincipalName: 'excl-2@example.test',
          displayName: 'Excluded Two',
          reason: 'no_matching_rule',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'excl-3',
          userPrincipalName: 'excl-3@example.test',
          displayName: 'Excluded Three',
          reason: 'no_matching_rule',
        },
      ],
    });

    const expectedOptions = expect.objectContaining({
      managedTenantId: 'mt-1',
      mappingId: 'map-a',
      expectedMappingRevision: 2,
      onPendingReconciliation: expect.any(Function),
      onIdentityError: expect.any(Function),
    });
    expect(markDisabledEntraUsersInactiveMock).toHaveBeenCalledWith(
      'tenant-1',
      'client-a',
      expect.any(Array),
      expectedOptions
    );
    expect(markDeletedEntraUsersInactiveMock).toHaveBeenCalledWith(
      'tenant-1',
      'client-a',
      expect.any(Array),
      expectedOptions
    );
    expect(markExcludedEntraUsersInactiveMock).toHaveBeenCalledWith(
      'tenant-1',
      'client-a',
      expect.any(Array),
      expectedOptions
    );

    expect(result.counters.inactivated).toBe(6); // 2 disabled + 2 deleted + 2 excluded
    expect(result.excludedContactsOutOfScope).toBe(2);
    expect(result.counters.failed).toBe(3);
    expect(result.userIssues).toEqual([
      {
        severity: 'failure',
        stage: 'link',
        entraObjectId: 'dis-2',
        userPrincipalName: 'dis-2@example.test',
        displayName: 'Disabled Two',
        contactNameId: null,
        message: 'db connection reset on disabled #2',
      },
      {
        severity: 'failure',
        stage: 'link',
        entraObjectId: 'DEL-2',
        userPrincipalName: 'del-2@example.test',
        displayName: 'Deleted Two',
        contactNameId: null,
        message: 'unexpected write error on deleted #2',
      },
      {
        severity: 'failure',
        stage: 'link',
        entraObjectId: 'excl-2',
        userPrincipalName: 'excl-2@example.test',
        displayName: 'Excluded Two',
        contactNameId: null,
        message: 'statement timeout on excluded #2',
      },
    ]);
  });

  it('rethrows mid-batch stale transition errors through onIdentityError when throwOnStaleTransitionError is true, and records them with exact attribution when false', async () => {
    const staleErr = new EntraContactLinkGuardError('STALE_SIBLING_MAPPINGS', 'mid-batch stale siblings');

    markDisabledEntraUsersInactiveMock.mockImplementationOnce(
      async (_tenantId, _clientId, identities, options) => {
        options?.onIdentityError?.({
          identity: identities[1],
          operation: 'disabled',
          error: staleErr,
        });
        return 1;
      }
    );

    await expect(
      executeEntraSync({
        tenantId: 'tenant-1',
        clientId: 'client-a',
        managedTenantId: 'mt-1',
        users: [],
        dryRun: false,
        throwOnStaleTransitionError: true,
        disabledIdentities: [
          {
            entraTenantId: 'dir-1',
            entraObjectId: 'dis-ok',
            userPrincipalName: 'dis-ok@example.test',
            displayName: 'Disabled OK',
          },
          {
            entraTenantId: 'dir-1',
            entraObjectId: 'dis-stale-2',
            userPrincipalName: 'dis-stale-2@example.test',
            displayName: 'Disabled Stale Two',
          },
        ],
        deletedIdentities: [{ entraTenantId: 'dir-1', entraObjectId: 'del-never-reached' }],
      })
    ).rejects.toBe(staleErr);
    expect(markDeletedEntraUsersInactiveMock).not.toHaveBeenCalled();

    markDisabledEntraUsersInactiveMock.mockImplementationOnce(
      async (_tenantId, _clientId, identities, options) => {
        options?.onIdentityError?.({
          identity: identities[1],
          operation: 'disabled',
          error: staleErr,
        });
        return 1;
      }
    );

    const recorded = await executeEntraSync({
      tenantId: 'tenant-1',
      clientId: 'client-a',
      managedTenantId: 'mt-1',
      users: [],
      dryRun: false,
      throwOnStaleTransitionError: false,
      disabledIdentities: [
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'dis-ok',
          userPrincipalName: 'dis-ok@example.test',
          displayName: 'Disabled OK',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'dis-stale-2',
          userPrincipalName: 'dis-stale-2@example.test',
          displayName: 'Disabled Stale Two',
        },
      ],
    });

    expect(recorded.counters.inactivated).toBe(1);
    expect(recorded.counters.failed).toBe(1);
    expect(recorded.userIssues).toEqual([
      {
        severity: 'failure',
        stage: 'link',
        entraObjectId: 'dis-stale-2',
        userPrincipalName: 'dis-stale-2@example.test',
        displayName: 'Disabled Stale Two',
        contactNameId: null,
        message: 'mid-batch stale siblings',
      },
    ]);
  });

  it('never misattributes a multi-identity batch-level rejection without an entraObjectId to identities[0]', async () => {
    markDisabledEntraUsersInactiveMock.mockRejectedValueOnce(new Error('pre-loop disabled outage'));
    markDeletedEntraUsersInactiveMock.mockRejectedValueOnce(
      new EntraContactLinkGuardError('INACTIVE_MAPPING', 'deleted specific failure', {
        entraObjectId: 'del-2',
      })
    );
    markExcludedEntraUsersInactiveMock.mockRejectedValueOnce(new Error('pre-loop excluded outage'));

    const result = await executeEntraSync({
      tenantId: 'tenant-1',
      clientId: 'client-a',
      managedTenantId: 'mt-1',
      users: [],
      dryRun: false,
      throwOnStaleTransitionError: false,
      deactivateExcludedContacts: true,
      disabledIdentities: [
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'dis-1',
          userPrincipalName: 'dis-1@example.test',
          displayName: 'Disabled One',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'dis-2',
          userPrincipalName: 'dis-2@example.test',
          displayName: 'Disabled Two',
        },
      ],
      deletedIdentities: [
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'del-1',
          userPrincipalName: 'del-1@example.test',
          displayName: 'Deleted One',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'del-2',
          userPrincipalName: 'del-2@example.test',
          displayName: 'Deleted Two',
        },
      ],
      excludedIdentities: [
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'excl-1',
          userPrincipalName: 'excl-1@example.test',
          displayName: 'Excluded One',
          reason: 'no_matching_rule',
        },
        {
          entraTenantId: 'dir-1',
          entraObjectId: 'excl-2',
          userPrincipalName: 'excl-2@example.test',
          displayName: 'Excluded Two',
          reason: 'no_matching_rule',
        },
      ],
    });

    expect(result.counters.failed).toBe(3);
    expect(result.counters.inactivated).toBe(0);
    expect(result.excludedContactsOutOfScope).toBe(0);
    expect(result.userIssues).toEqual([
      {
        severity: 'failure',
        stage: 'link',
        entraObjectId: 'unknown',
        userPrincipalName: null,
        displayName: null,
        contactNameId: null,
        message: 'pre-loop disabled outage',
      },
      {
        severity: 'failure',
        stage: 'link',
        entraObjectId: 'del-2',
        userPrincipalName: 'del-2@example.test',
        displayName: 'Deleted Two',
        contactNameId: null,
        message: 'deleted specific failure',
      },
      {
        severity: 'failure',
        stage: 'link',
        entraObjectId: 'unknown',
        userPrincipalName: null,
        displayName: null,
        contactNameId: null,
        message: 'pre-loop excluded outage',
      },
    ]);
  });
});
