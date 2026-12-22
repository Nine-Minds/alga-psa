import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntraSyncUser } from '@ee/lib/integrations/entra/sync/types';
import { EntraContactLinkGuardError } from '@ee/lib/integrations/entra/sync/transitionCommitGuards';

const mocks = vi.hoisted(() => ({
  applyEntraContactDepartureMock: vi.fn(),
  applyEntraContactExclusionMock: vi.fn(),
  selectDeactivatableExcludedEntraIdentitiesMock: vi.fn(),
}));

const {
  applyEntraContactDepartureMock,
  applyEntraContactExclusionMock,
  selectDeactivatableExcludedEntraIdentitiesMock,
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
});
