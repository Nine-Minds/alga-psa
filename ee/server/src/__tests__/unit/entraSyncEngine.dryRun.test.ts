import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntraSyncUser } from '@ee/lib/integrations/entra/sync/types';

const findExistingLinkedContactForClientMock = vi.fn().mockResolvedValue(null);
const findContactMatchesByEmailMock = vi.fn();
const queueAmbiguousContactMatchMock = vi.fn();
const linkExistingMatchedContactMock = vi.fn();
const createContactForEntraUserMock = vi.fn();
const previewEmailOwnershipForCreateMock = vi.fn().mockResolvedValue({ kind: 'free' });
const evaluateClientPortalProvisioningEligibilityMock = vi.fn();
const handleEligibleClientPortalProvisioningMock = vi.fn();
const handleIneligibleClientPortalLifecycleMock = vi.fn();
const publishWorkflowManagedPortalProvisioningEventMock = vi.fn();
const queueEntraPortalConflictMock = vi.fn();
const previewLinkedContactChangeMock = vi.fn();
const markDisabledEntraUsersInactiveMock = vi.fn();
const markExcludedEntraUsersInactiveMock = vi.fn();
const selectLinkedEntraIdentitiesMock = vi.fn();
const reactivateExcludedEntraContactMock = vi.fn();
const reactivateDisabledSharedMailboxContactMock = vi.fn().mockResolvedValue(false);

/**
 * The engine consults the portal-provisioning hooks on every non-dry-run
 * reconciliation, so suites that only care about counters still need them to
 * answer something. Ineligible-with-no-action is the neutral answer.
 */
function resetPortalProvisioningMocks(): void {
  evaluateClientPortalProvisioningEligibilityMock.mockReset();
  handleEligibleClientPortalProvisioningMock.mockReset();
  handleIneligibleClientPortalLifecycleMock.mockReset();
  publishWorkflowManagedPortalProvisioningEventMock.mockReset();
  queueEntraPortalConflictMock.mockReset();
  queueEntraPortalConflictMock.mockResolvedValue({ queueItemId: 'portal-conflict-1', action: 'inserted' });
  evaluateClientPortalProvisioningEligibilityMock.mockReturnValue({
    eligible: false,
    reason: 'mode_disabled',
  });
  handleEligibleClientPortalProvisioningMock.mockResolvedValue({ outcome: 'provisioned' });
  handleIneligibleClientPortalLifecycleMock.mockResolvedValue({ outcome: 'none' });
}

vi.mock('@ee/lib/integrations/entra/sync/contactMatcher', () => ({
  findExistingLinkedContactForClient: findExistingLinkedContactForClientMock,
  findContactMatchesByEmail: findContactMatchesByEmailMock,
}));

vi.mock('@ee/lib/integrations/entra/sync/contactReconciler', () => ({
  queueAmbiguousContactMatch: queueAmbiguousContactMatchMock,
  linkExistingMatchedContact: linkExistingMatchedContactMock,
  createContactForEntraUser: createContactForEntraUserMock,
  previewLinkedContactChange: previewLinkedContactChangeMock,
  previewEmailOwnershipForCreate: previewEmailOwnershipForCreateMock,
  reactivateExcludedEntraContact: reactivateExcludedEntraContactMock,
  reactivateDisabledSharedMailboxContact: reactivateDisabledSharedMailboxContactMock,
}));

vi.mock('@ee/lib/integrations/entra/sync/disableHandler', () => ({
  excludeForeignOwnedEntraIdentities: vi.fn(
    async (_tenantId: string, _clientId: string, refs: unknown[]) => refs
  ),
  excludeSharedMailboxEntraIdentities: vi.fn(
    async (_tenantId: string, _clientId: string, refs: unknown[]) => refs
  ),
  markDisabledEntraUsersInactive: markDisabledEntraUsersInactiveMock,
  markExcludedEntraUsersInactive: markExcludedEntraUsersInactiveMock,
  selectLinkedEntraIdentities: selectLinkedEntraIdentitiesMock,
}));

vi.mock('@ee/lib/integrations/entra/sync/clientPortalProvisioning', () => ({
  evaluateClientPortalProvisioningEligibility: evaluateClientPortalProvisioningEligibilityMock,
  handleEligibleClientPortalProvisioning: handleEligibleClientPortalProvisioningMock,
  handleIneligibleClientPortalLifecycle: handleIneligibleClientPortalLifecycleMock,
}));

vi.mock('@ee/lib/integrations/entra/sync/workflowManagedProvisioning', () => ({
  publishWorkflowManagedPortalProvisioningEvent:
    publishWorkflowManagedPortalProvisioningEventMock,
}));

vi.mock('@ee/lib/integrations/entra/reconciliationQueueService', () => ({
  queueEntraPortalConflict: queueEntraPortalConflictMock,
  settleEntraEmailConflicts: vi.fn(async () => ({ settled: 0, queueItemIds: [] })),
}));

vi.mock('@ee/lib/integrations/entra/sync/legacyCoManagedSeatReview', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    previewSuspectLegacyCoManagedSeatReviewsForCandidates: vi.fn(async () => ({
      count: 0,
      items: [],
    })),
  };
});

function buildUser(seed: string): EntraSyncUser {
  return {
    entraTenantId: 'entra-tenant-111',
    entraObjectId: `entra-object-${seed}`,
    userPrincipalName: `${seed}@example.com`,
    email: `${seed}@example.com`,
    displayName: `User ${seed}`,
    givenName: 'User',
    surname: seed,
    accountEnabled: true,
    jobTitle: null,
    mobilePhone: null,
    businessPhones: [],
    raw: {},
  };
}

describe('executeEntraSync dry-run behavior', () => {
  it('T111: returns preview counters without running any write paths', async () => {
    findContactMatchesByEmailMock.mockReset();
    queueAmbiguousContactMatchMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    createContactForEntraUserMock.mockReset();
    resetPortalProvisioningMocks();
    previewLinkedContactChangeMock.mockReset();
    reactivateDisabledSharedMailboxContactMock.mockReset();
    reactivateDisabledSharedMailboxContactMock.mockResolvedValue(false);
    previewLinkedContactChangeMock.mockResolvedValue({ alreadyLinked: false, fieldsWouldChange: false });

    findContactMatchesByEmailMock
      .mockResolvedValueOnce([
        {
          contactNameId: 'contact-amb-1',
          clientId: 'client-111',
          email: 'ambiguous@example.com',
          fullName: 'Ambiguous One',
          isInactive: false,
        },
        {
          contactNameId: 'contact-amb-2',
          clientId: 'client-111',
          email: 'ambiguous@example.com',
          fullName: 'Ambiguous Two',
          isInactive: false,
        },
      ])
      .mockResolvedValueOnce([
        {
          contactNameId: 'contact-linked',
          clientId: 'client-111',
          email: 'linked@example.com',
          fullName: 'Linked User',
          isInactive: false,
        },
      ])
      .mockResolvedValueOnce([]);

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId: 'tenant-111',
      clientId: 'client-111',
      managedTenantId: 'managed-111',
      dryRun: true,
      users: [buildUser('ambiguous'), buildUser('linked'), buildUser('created')],
    });

    expect(result.dryRun).toBe(true);
    expect(result.counters).toEqual({
      created: 1,
      linked: 1,
      updated: 0,
      ambiguous: 1,
      conflict: 0,
      dismissed: 0,
      inactivated: 0,
      skipped: 0,
      failed: 0,
    });
    expect(result.preview?.map((identity) => identity.bucket)).toEqual([
      'needs_decision',
      'link',
      'create',
    ]);
    expect(findContactMatchesByEmailMock).toHaveBeenCalledTimes(3);
    expect(queueAmbiguousContactMatchMock).not.toHaveBeenCalled();
    expect(linkExistingMatchedContactMock).not.toHaveBeenCalled();
    expect(createContactForEntraUserMock).not.toHaveBeenCalled();
    expect(evaluateClientPortalProvisioningEligibilityMock).not.toHaveBeenCalled();
    expect(handleEligibleClientPortalProvisioningMock).not.toHaveBeenCalled();
  });

  it('counts an identity whose email conflict was already dismissed as dismissed, not as a conflict', async () => {
    findContactMatchesByEmailMock.mockReset();
    findContactMatchesByEmailMock.mockResolvedValue([]);
    queueAmbiguousContactMatchMock.mockReset();
    createContactForEntraUserMock.mockReset();
    resetPortalProvisioningMocks();
    const owner = {
      kind: 'primary',
      email: 'held@example.com',
      contactNameId: 'contact-elsewhere',
      clientId: 'client-other',
      fullName: 'Held Elsewhere',
      clientName: 'Other Client',
      isInactive: false,
    };
    previewEmailOwnershipForCreateMock
      .mockResolvedValueOnce({ kind: 'conflict', owner, dismissed: true })
      .mockResolvedValueOnce({ kind: 'conflict', owner, dismissed: false });

    try {
      const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
      const result = await executeEntraSync({
        tenantId: 'tenant-dismissed',
        clientId: 'client-dismissed',
        managedTenantId: 'managed-dismissed',
        dryRun: true,
        users: [buildUser('lena'), buildUser('open')],
      });

      expect(result.counters).toMatchObject({ conflict: 1, dismissed: 1, created: 0, linked: 0 });
      expect(result.preview?.map((identity) => [identity.entraObjectId, identity.bucket])).toEqual([
        [buildUser('lena').entraObjectId, 'dismissed'],
        [buildUser('open').entraObjectId, 'conflict'],
      ]);
      // Only the still-open identity is in the conflict bucket.
      expect(
        result.preview?.filter((identity) => identity.bucket === 'conflict').map((identity) => identity.entraObjectId)
      ).toEqual([buildUser('open').entraObjectId]);
      expect(createContactForEntraUserMock).not.toHaveBeenCalled();
    } finally {
      previewEmailOwnershipForCreateMock.mockReset();
      previewEmailOwnershipForCreateMock.mockResolvedValue({ kind: 'free' });
    }
  });

  it('T112: threads portal entitlement context into each sync user when provided', async () => {
    findContactMatchesByEmailMock.mockReset();
    queueAmbiguousContactMatchMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    createContactForEntraUserMock.mockReset();

    findContactMatchesByEmailMock.mockResolvedValueOnce([]);

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    await executeEntraSync({
      tenantId: 'tenant-112',
      clientId: 'client-112',
      managedTenantId: 'managed-112',
      dryRun: true,
      users: [buildUser('entitled')],
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'group-112',
        membershipMode: 'transitive',
      },
    });

    expect(findContactMatchesByEmailMock).toHaveBeenCalledTimes(1);
    expect(findContactMatchesByEmailMock).toHaveBeenCalledWith(
      'tenant-112',
      'client-112',
      expect.objectContaining({
        entraObjectId: 'entra-object-entitled',
        clientPortalEntitlement: {
          groupId: 'group-112',
          membershipMode: 'transitive',
          isMember: null,
        },
      })
    );
  });

  it('T115: does not attempt portal provisioning for ambiguous reconciliation outcomes', async () => {
    findContactMatchesByEmailMock.mockReset();
    queueAmbiguousContactMatchMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    createContactForEntraUserMock.mockReset();
    evaluateClientPortalProvisioningEligibilityMock.mockReset();
    handleEligibleClientPortalProvisioningMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockResolvedValue({ outcome: 'none' });
    handleEligibleClientPortalProvisioningMock.mockResolvedValue({ outcome: 'provisioned' });

    findContactMatchesByEmailMock.mockResolvedValueOnce([
      { contactNameId: 'c1' },
      { contactNameId: 'c2' },
    ]);
    linkExistingMatchedContactMock.mockResolvedValue({ contactNameId: 'contact-115' });
    createContactForEntraUserMock.mockResolvedValue({ contactNameId: 'contact-115' });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    await executeEntraSync({
      tenantId: 'tenant-115',
      clientId: 'client-115',
      managedTenantId: 'managed-115',
      dryRun: false,
      users: [buildUser('ambiguous')],
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'group-115',
        membershipMode: 'transitive',
      },
    });

    expect(queueAmbiguousContactMatchMock).toHaveBeenCalledTimes(1);
    expect(evaluateClientPortalProvisioningEligibilityMock).not.toHaveBeenCalled();
    expect(handleEligibleClientPortalProvisioningMock).not.toHaveBeenCalled();
  });

  it('T116: skips provisioning when mode is disabled after successful reconciliation', async () => {
    findContactMatchesByEmailMock.mockReset();
    queueAmbiguousContactMatchMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    createContactForEntraUserMock.mockReset();
    evaluateClientPortalProvisioningEligibilityMock.mockReset();
    handleEligibleClientPortalProvisioningMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockResolvedValue({ outcome: 'none' });
    handleEligibleClientPortalProvisioningMock.mockResolvedValue({ outcome: 'provisioned' });

    findContactMatchesByEmailMock.mockResolvedValueOnce([
      {
        contactNameId: 'contact-116',
        clientId: 'client-116',
        email: 'linked116@example.com',
        fullName: 'Linked 116',
        isInactive: false,
      },
    ]);
    evaluateClientPortalProvisioningEligibilityMock.mockReturnValue({
      eligible: false,
      reason: 'mode_disabled',
    });
    linkExistingMatchedContactMock.mockResolvedValue({ contactNameId: 'contact-116' });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    await executeEntraSync({
      tenantId: 'tenant-116',
      clientId: 'client-116',
      managedTenantId: 'managed-116',
      dryRun: false,
      users: [buildUser('linked116')],
      portalEntitlement: {
        provisioningMode: 'disabled',
        groupId: 'group-116',
        membershipMode: 'transitive',
      },
    });

    expect(linkExistingMatchedContactMock).toHaveBeenCalledTimes(1);
    expect(evaluateClientPortalProvisioningEligibilityMock).toHaveBeenCalledTimes(1);
    expect(handleEligibleClientPortalProvisioningMock).not.toHaveBeenCalled();
  });

  it('T125/T012: skips portal provisioning when entitlement group is not configured', async () => {
    findContactMatchesByEmailMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    evaluateClientPortalProvisioningEligibilityMock.mockReset();
    handleEligibleClientPortalProvisioningMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockResolvedValue({ outcome: 'none' });
    handleEligibleClientPortalProvisioningMock.mockResolvedValue({ outcome: 'provisioned' });

    findContactMatchesByEmailMock.mockResolvedValueOnce([
      {
        contactNameId: 'contact-125',
        clientId: 'client-125',
        email: 'linked125@example.com',
        fullName: 'Linked 125',
        isInactive: false,
      },
    ]);
    linkExistingMatchedContactMock.mockResolvedValue({ contactNameId: 'contact-125' });
    evaluateClientPortalProvisioningEligibilityMock.mockReturnValue({
      eligible: false,
      reason: 'missing_group',
    });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    await executeEntraSync({
      tenantId: 'tenant-125',
      clientId: 'client-125',
      managedTenantId: 'managed-125',
      dryRun: false,
      users: [buildUser('linked125')],
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: null,
        membershipMode: 'transitive',
      },
    });

    expect(linkExistingMatchedContactMock).toHaveBeenCalledTimes(1);
    expect(handleEligibleClientPortalProvisioningMock).not.toHaveBeenCalled();
  });

  it('T127/F067: does not run built-in provisioning mutations in workflow-managed mode', async () => {
    findContactMatchesByEmailMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    evaluateClientPortalProvisioningEligibilityMock.mockReset();
    handleEligibleClientPortalProvisioningMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockResolvedValue({ outcome: 'none' });
    handleEligibleClientPortalProvisioningMock.mockResolvedValue({ outcome: 'provisioned' });

    findContactMatchesByEmailMock.mockResolvedValueOnce([
      {
        contactNameId: 'contact-127',
        clientId: 'client-127',
        email: 'linked127@example.com',
        fullName: 'Linked 127',
        isInactive: false,
      },
    ]);
    linkExistingMatchedContactMock.mockResolvedValue({ contactNameId: 'contact-127' });
    evaluateClientPortalProvisioningEligibilityMock.mockReturnValue({
      eligible: false,
      reason: 'workflow_managed',
    });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    await executeEntraSync({
      tenantId: 'tenant-127',
      clientId: 'client-127',
      managedTenantId: 'managed-127',
      dryRun: false,
      users: [buildUser('linked127')],
      portalEntitlement: {
        provisioningMode: 'workflow_managed',
        groupId: 'group-127',
        membershipMode: 'transitive',
      },
    });

    expect(linkExistingMatchedContactMock).toHaveBeenCalledTimes(1);
    expect(handleEligibleClientPortalProvisioningMock).not.toHaveBeenCalled();
  });

  it('T128/T013: runs built-in provisioning hook after successful non-ambiguous reconciliation when eligible', async () => {
    findContactMatchesByEmailMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    evaluateClientPortalProvisioningEligibilityMock.mockReset();
    handleEligibleClientPortalProvisioningMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockResolvedValue({ outcome: 'none' });
    handleEligibleClientPortalProvisioningMock.mockResolvedValue({ outcome: 'provisioned' });

    findContactMatchesByEmailMock.mockResolvedValueOnce([
      {
        contactNameId: 'contact-128',
        clientId: 'client-128',
        email: 'linked128@example.com',
        fullName: 'Linked 128',
        isInactive: false,
      },
    ]);
    linkExistingMatchedContactMock.mockResolvedValue({ contactNameId: 'contact-128' });
    evaluateClientPortalProvisioningEligibilityMock.mockReturnValue({
      eligible: true,
      reason: 'eligible',
    });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    await executeEntraSync({
      tenantId: 'tenant-128',
      clientId: 'client-128',
      managedTenantId: 'managed-128',
      dryRun: false,
      users: [buildUser('linked128')],
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'group-128',
        membershipMode: 'transitive',
      },
    });

    expect(handleEligibleClientPortalProvisioningMock).toHaveBeenCalledTimes(1);
    expect(handleEligibleClientPortalProvisioningMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-128',
        clientId: 'client-128',
        managedTenantId: 'managed-128',
        contactNameId: 'contact-128',
      }),
      expect.objectContaining({
        entraObjectId: 'entra-object-linked128',
      })
    );
  });

  it('T131/T014: records skipped conflict outcome when provisioning detects portal-user conflicts', async () => {
    findContactMatchesByEmailMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    evaluateClientPortalProvisioningEligibilityMock.mockReset();
    handleEligibleClientPortalProvisioningMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockReset();
    queueEntraPortalConflictMock.mockReset();
    queueEntraPortalConflictMock.mockResolvedValue({ queueItemId: 'portal-conflict-131', action: 'inserted' });
    handleIneligibleClientPortalLifecycleMock.mockResolvedValue({ outcome: 'none' });

    findContactMatchesByEmailMock.mockResolvedValueOnce([
      {
        contactNameId: 'contact-131',
        clientId: 'client-131',
        email: 'linked131@example.com',
        fullName: 'Linked 131',
        isInactive: false,
      },
    ]);
    linkExistingMatchedContactMock.mockResolvedValue({ contactNameId: 'contact-131' });
    evaluateClientPortalProvisioningEligibilityMock.mockReturnValue({
      eligible: true,
      reason: 'eligible',
    });
    handleEligibleClientPortalProvisioningMock.mockResolvedValue({
      outcome: 'skipped_conflict',
      reason: 'email_conflict',
    });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId: 'tenant-131',
      clientId: 'client-131',
      managedTenantId: 'managed-131',
      mappingId: 'mapping-131',
      dryRun: false,
      users: [buildUser('linked131')],
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'group-131',
        membershipMode: 'transitive',
      },
    });

    expect(result.counters).toMatchObject({
      linked: 1,
      skipped: 1,
      created: 0,
      ambiguous: 0,
      failed: 0,
    });
    expect(result.userIssues).toEqual([
      expect.objectContaining({
        severity: 'notice',
        stage: 'link',
        entraObjectId: 'entra-object-linked131',
        contactNameId: 'contact-131',
        message: expect.stringContaining('email conflict'),
      }),
    ]);
    expect(queueEntraPortalConflictMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-131',
        managedTenantId: 'managed-131',
        clientId: 'client-131',
        mappingId: 'mapping-131',
        contactNameId: 'contact-131',
        entraObjectId: 'entra-object-linked131',
        conflictType: 'email_conflict',
        source: 'entra_sync',
      })
    );
  });

  it('T132/T015: increments inactivated count when entitlement removal deactivates an Entra-managed portal user', async () => {
    findContactMatchesByEmailMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    evaluateClientPortalProvisioningEligibilityMock.mockReset();
    handleEligibleClientPortalProvisioningMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockResolvedValue({
      outcome: 'deactivated',
      reason: 'missing_entitlement',
    });

    findContactMatchesByEmailMock.mockResolvedValueOnce([
      { contactNameId: 'contact-132', clientId: 'client-132', email: 'linked132@example.com' },
    ]);
    linkExistingMatchedContactMock.mockResolvedValue({ contactNameId: 'contact-132' });
    evaluateClientPortalProvisioningEligibilityMock.mockReturnValue({
      eligible: false,
      reason: 'missing_entitlement',
    });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId: 'tenant-132',
      clientId: 'client-132',
      managedTenantId: 'managed-132',
      dryRun: false,
      users: [buildUser('linked132')],
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'group-132',
        membershipMode: 'transitive',
        deactivateOnEntitlementRemoval: true,
      },
    });
    expect(result.counters.inactivated).toBe(1);
    expect(handleEligibleClientPortalProvisioningMock).not.toHaveBeenCalled();
  });

  it('T133/T016: increments inactivated count when disabled Entra account deactivates an Entra-managed portal user', async () => {
    findContactMatchesByEmailMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    evaluateClientPortalProvisioningEligibilityMock.mockReset();
    handleEligibleClientPortalProvisioningMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockResolvedValue({
      outcome: 'deactivated',
      reason: 'account_disabled',
    });

    findContactMatchesByEmailMock.mockResolvedValueOnce([
      { contactNameId: 'contact-133', clientId: 'client-133', email: 'linked133@example.com' },
    ]);
    linkExistingMatchedContactMock.mockResolvedValue({ contactNameId: 'contact-133' });
    evaluateClientPortalProvisioningEligibilityMock.mockReturnValue({
      eligible: false,
      reason: 'account_disabled',
    });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId: 'tenant-133',
      clientId: 'client-133',
      managedTenantId: 'managed-133',
      dryRun: false,
      users: [buildUser('linked133')],
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'group-133',
        membershipMode: 'transitive',
        deactivateOnEntitlementRemoval: true,
      },
    });
    expect(result.counters.inactivated).toBe(1);
    expect(handleEligibleClientPortalProvisioningMock).not.toHaveBeenCalled();
  });

  it('T023/F069/F071: workflow-managed mode publishes eligible access event and skips built-in provisioning', async () => {
    findContactMatchesByEmailMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    evaluateClientPortalProvisioningEligibilityMock.mockReset();
    handleEligibleClientPortalProvisioningMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockReset();
    publishWorkflowManagedPortalProvisioningEventMock.mockReset();

    findContactMatchesByEmailMock.mockResolvedValueOnce([
      { contactNameId: 'contact-223', clientId: 'client-223', email: 'eligible223@example.com' },
    ]);
    linkExistingMatchedContactMock.mockResolvedValue({ contactNameId: 'contact-223' });
    evaluateClientPortalProvisioningEligibilityMock.mockReturnValue({
      eligible: false,
      reason: 'workflow_managed',
    });
    publishWorkflowManagedPortalProvisioningEventMock.mockResolvedValue(
      'ENTRA_PORTAL_ACCESS_ELIGIBLE'
    );

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    await executeEntraSync({
      tenantId: 'tenant-223',
      clientId: 'client-223',
      managedTenantId: 'managed-223',
      syncRunId: 'run-223',
      dryRun: false,
      users: [
        {
          ...buildUser('linked223'),
          accountEnabled: true,
          clientPortalEntitlement: { groupId: 'group-223', membershipMode: 'transitive', isMember: true },
        },
      ],
      portalEntitlement: {
        provisioningMode: 'workflow_managed',
        groupId: 'group-223',
        membershipMode: 'transitive',
        defaultRoleName: 'User',
        workflowTarget: 'workflow-223',
      },
    });

    expect(publishWorkflowManagedPortalProvisioningEventMock).toHaveBeenCalledTimes(1);
    expect(publishWorkflowManagedPortalProvisioningEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-223',
        clientId: 'client-223',
        contactNameId: 'contact-223',
        syncRunId: 'run-223',
        workflowTarget: 'workflow-223',
      }),
      expect.objectContaining({
        entraObjectId: 'entra-object-linked223',
      })
    );
    expect(handleEligibleClientPortalProvisioningMock).not.toHaveBeenCalled();
    expect(handleIneligibleClientPortalLifecycleMock).not.toHaveBeenCalled();
  });

  it('T024/F070/F071: workflow-managed mode publishes access-removed event on entitlement loss or disabled account', async () => {
    findContactMatchesByEmailMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    evaluateClientPortalProvisioningEligibilityMock.mockReset();
    handleEligibleClientPortalProvisioningMock.mockReset();
    handleIneligibleClientPortalLifecycleMock.mockReset();
    publishWorkflowManagedPortalProvisioningEventMock.mockReset();

    findContactMatchesByEmailMock.mockResolvedValueOnce([
      { contactNameId: 'contact-224', clientId: 'client-224', email: 'removed224@example.com' },
    ]);
    linkExistingMatchedContactMock.mockResolvedValue({ contactNameId: 'contact-224' });
    evaluateClientPortalProvisioningEligibilityMock.mockReturnValue({
      eligible: false,
      reason: 'workflow_managed',
    });
    publishWorkflowManagedPortalProvisioningEventMock.mockResolvedValue(
      'ENTRA_PORTAL_ACCESS_REMOVED'
    );

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    await executeEntraSync({
      tenantId: 'tenant-224',
      clientId: 'client-224',
      managedTenantId: 'managed-224',
      syncRunId: 'run-224',
      dryRun: false,
      users: [
        {
          ...buildUser('linked224'),
          accountEnabled: false,
          clientPortalEntitlement: { groupId: 'group-224', membershipMode: 'transitive', isMember: false },
        },
      ],
      portalEntitlement: {
        provisioningMode: 'workflow_managed',
        groupId: 'group-224',
        membershipMode: 'transitive',
        defaultRoleName: 'User',
        workflowTarget: 'workflow-224',
      },
    });

    expect(publishWorkflowManagedPortalProvisioningEventMock).toHaveBeenCalledTimes(1);
    expect(handleEligibleClientPortalProvisioningMock).not.toHaveBeenCalled();
    expect(handleIneligibleClientPortalLifecycleMock).not.toHaveBeenCalled();
  });

  it('never provisions or queues portal access for a shared mailbox, even when eligible', async () => {
    findContactMatchesByEmailMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    resetPortalProvisioningMocks();
    findContactMatchesByEmailMock.mockResolvedValueOnce([{
      contactNameId: 'shared-contact', clientId: 'client-shared', email: 'shared@example.com',
      fullName: 'Shared Mailbox', isInactive: false,
    }]);
    linkExistingMatchedContactMock.mockResolvedValue({ contactNameId: 'shared-contact' });
    evaluateClientPortalProvisioningEligibilityMock.mockReturnValue({ eligible: true, reason: 'eligible' });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    await executeEntraSync({
      tenantId: 'tenant-shared', clientId: 'client-shared', managedTenantId: 'managed-shared',
      dryRun: false,
      users: [{ ...buildUser('shared'), mailboxKind: 'shared' }],
      portalEntitlement: { provisioningMode: 'built_in', groupId: 'entitled', membershipMode: 'transitive' },
    });

    expect(linkExistingMatchedContactMock).toHaveBeenCalledOnce();
    expect(evaluateClientPortalProvisioningEligibilityMock).toHaveBeenCalledOnce();
    expect(handleEligibleClientPortalProvisioningMock).not.toHaveBeenCalled();
    expect(publishWorkflowManagedPortalProvisioningEventMock).not.toHaveBeenCalled();
    expect(handleIneligibleClientPortalLifecycleMock).not.toHaveBeenCalled();
  });
});

describe('executeEntraSync updated counter', () => {
  beforeEach(() => {
    findContactMatchesByEmailMock.mockReset();
    queueAmbiguousContactMatchMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    createContactForEntraUserMock.mockReset();
    resetPortalProvisioningMocks();
    previewLinkedContactChangeMock.mockReset();
    markDisabledEntraUsersInactiveMock.mockReset();
    selectLinkedEntraIdentitiesMock.mockReset();
    selectLinkedEntraIdentitiesMock.mockResolvedValue([]);
  });

  const matchFor = (seed: string) => [
    {
      contactNameId: `contact-${seed}`,
      clientId: 'client-222',
      email: `${seed}@example.com`,
      fullName: `User ${seed}`,
      isInactive: false,
    },
  ];

  it('counts a link that overwrote a field as updated', async () => {
    findContactMatchesByEmailMock.mockResolvedValue(matchFor('overwritten'));
    linkExistingMatchedContactMock.mockResolvedValue({
      action: 'linked',
      fieldsUpdated: true,
      contactNameId: 'contact-overwritten',
      linkIdentity: { entraTenantId: 'entra-tenant-111', entraObjectId: 'entra-object-overwritten' },
    });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId: 'tenant-222',
      clientId: 'client-222',
      managedTenantId: 'managed-222',
      fieldSyncConfig: { displayName: true },
      users: [buildUser('overwritten')],
    });

    expect(result.counters).toEqual({
      created: 0,
      linked: 1,
      updated: 1,
      ambiguous: 0,
      conflict: 0,
      dismissed: 0,
      inactivated: 0,
      skipped: 0,
      failed: 0,
    });
  });

  it('leaves updated at zero when a link changed nothing', async () => {
    findContactMatchesByEmailMock.mockResolvedValue(matchFor('unchanged'));
    linkExistingMatchedContactMock.mockResolvedValue({
      action: 'linked',
      fieldsUpdated: false,
      contactNameId: 'contact-unchanged',
      linkIdentity: { entraTenantId: 'entra-tenant-111', entraObjectId: 'entra-object-unchanged' },
    });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId: 'tenant-222',
      clientId: 'client-222',
      managedTenantId: 'managed-222',
      users: [buildUser('unchanged')],
    });

    expect(result.counters.linked).toBe(1);
    expect(result.counters.updated).toBe(0);
  });
});

describe('executeEntraSync inactivation is inside the dry-run guard', () => {
  const disabled = [
    {
      entraTenantId: 'entra-tenant-111',
      entraObjectId: 'entra-object-disabled',
      displayName: 'Disabled User',
      email: 'disabled@example.com',
      userPrincipalName: 'disabled@example.com',
    },
  ];

  beforeEach(() => {
    findContactMatchesByEmailMock.mockReset();
    queueAmbiguousContactMatchMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    createContactForEntraUserMock.mockReset();
    resetPortalProvisioningMocks();
    previewLinkedContactChangeMock.mockReset();
    markDisabledEntraUsersInactiveMock.mockReset();
    selectLinkedEntraIdentitiesMock.mockReset();
    selectLinkedEntraIdentitiesMock.mockResolvedValue([]);
  });

  it('F8: a dry run counts the inactivations it would make and performs none', async () => {
    selectLinkedEntraIdentitiesMock.mockResolvedValue([
      { identity: disabled[0], linkedContactCount: 1 },
    ]);

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId: 'tenant-333',
      clientId: 'client-333',
      managedTenantId: 'managed-333',
      dryRun: true,
      users: [],
      disabledIdentities: disabled,
    });

    // The landmine: a preview that deactivates real contacts is worse than no
    // preview at all.
    expect(markDisabledEntraUsersInactiveMock).not.toHaveBeenCalled();
    expect(result.counters.inactivated).toBe(1);
    expect(result.preview).toEqual([
      expect.objectContaining({ bucket: 'mark_inactive', entraObjectId: 'entra-object-disabled' }),
    ]);
  });

  it('does not promise to inactivate a disabled account that has no contact here', async () => {
    // The account is disabled in Entra but was never synced into Alga, so there
    // is nothing to mark. Listing it under "Marked inactive" would tell the
    // operator a change is coming that the real run cannot make.
    selectLinkedEntraIdentitiesMock.mockResolvedValue([]);

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId: 'tenant-333',
      clientId: 'client-333',
      managedTenantId: 'managed-333',
      dryRun: true,
      users: [],
      disabledIdentities: disabled,
    });

    expect(result.counters.inactivated).toBe(0);
    expect(result.preview).toEqual([]);
  });

  it('a real run performs the inactivation and reports the same count', async () => {
    markDisabledEntraUsersInactiveMock.mockResolvedValue(1);

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId: 'tenant-333',
      clientId: 'client-333',
      managedTenantId: 'managed-333',
      users: [],
      disabledIdentities: disabled,
    });

    expect(markDisabledEntraUsersInactiveMock).toHaveBeenCalledWith(
      'tenant-333',
      'client-333',
      [
        {
          entraTenantId: 'entra-tenant-111',
          entraObjectId: 'entra-object-disabled',
          displayName: 'Disabled User',
          email: 'disabled@example.com',
          userPrincipalName: 'disabled@example.com',
        },
      ],
      expect.objectContaining({
        managedTenantId: 'managed-333',
        onPendingReconciliation: expect.any(Function),
      })
    );
    expect(selectLinkedEntraIdentitiesMock).not.toHaveBeenCalled();
    expect(result.counters.inactivated).toBe(1);
    expect(result.preview).toBeUndefined();
  });

  it('a preflight reports the counts the real run then reports on unchanged data', async () => {
    const users = [buildUser('created'), buildUser('linked')];
    const linkedMatch = [
      {
        contactNameId: 'contact-linked',
        clientId: 'client-444',
        email: 'linked@example.com',
        fullName: 'Linked User',
        isInactive: false,
      },
    ];

    findContactMatchesByEmailMock.mockImplementation(async (_tenant, _client, user) =>
      user.entraObjectId === 'entra-object-linked' ? linkedMatch : []
    );
    previewLinkedContactChangeMock.mockResolvedValue({ alreadyLinked: false, fieldsWouldChange: true });
    selectLinkedEntraIdentitiesMock.mockResolvedValue([
      { identity: disabled[0], linkedContactCount: 1 },
    ]);

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const preview = await executeEntraSync({
      tenantId: 'tenant-444',
      clientId: 'client-444',
      managedTenantId: 'managed-444',
      dryRun: true,
      users,
      disabledIdentities: disabled,
    });

    linkExistingMatchedContactMock.mockResolvedValue({
      action: 'linked',
      fieldsUpdated: true,
      contactNameId: 'contact-linked',
      linkIdentity: { entraTenantId: 'entra-tenant-111', entraObjectId: 'entra-object-linked' },
    });
    createContactForEntraUserMock.mockResolvedValue({
      action: 'created',
      contactNameId: 'contact-created',
      linkIdentity: { entraTenantId: 'entra-tenant-111', entraObjectId: 'entra-object-created' },
    });
    markDisabledEntraUsersInactiveMock.mockResolvedValue(1);

    const real = await executeEntraSync({
      tenantId: 'tenant-444',
      clientId: 'client-444',
      managedTenantId: 'managed-444',
      users,
      disabledIdentities: disabled,
    });

    expect(preview.counters).toEqual(real.counters);
  });
});

describe('executeEntraSync continues past per-user failures', () => {
  const base = { tenantId: 'tenant-555', clientId: 'client-555', managedTenantId: 'managed-555' };

  function resetAll(): void {
    findExistingLinkedContactForClientMock.mockReset();
    findExistingLinkedContactForClientMock.mockResolvedValue(null);
    findContactMatchesByEmailMock.mockReset();
    queueAmbiguousContactMatchMock.mockReset();
    linkExistingMatchedContactMock.mockReset();
    createContactForEntraUserMock.mockReset();
    previewLinkedContactChangeMock.mockReset();
    markDisabledEntraUsersInactiveMock.mockReset();
    markExcludedEntraUsersInactiveMock.mockReset();
    selectLinkedEntraIdentitiesMock.mockReset();
    reactivateExcludedEntraContactMock.mockReset();
    reactivateExcludedEntraContactMock.mockResolvedValue(false);
    reactivateDisabledSharedMailboxContactMock.mockReset();
    reactivateDisabledSharedMailboxContactMock.mockResolvedValue(false);
    resetPortalProvisioningMocks();
  }

  const matched = (id: string) => [
    { contactNameId: id, clientId: 'client-555', email: `${id}@example.com`, fullName: id, isInactive: false },
  ];

  it('T004: a create failure for the middle user is recorded and the third user is still created', async () => {
    resetAll();
    findContactMatchesByEmailMock.mockResolvedValue([]);
    createContactForEntraUserMock
      .mockResolvedValueOnce({ action: 'created', contactNameId: 'c1' })
      .mockRejectedValueOnce(new Error('Phone number contains unsupported characters'))
      .mockResolvedValueOnce({ action: 'created', contactNameId: 'c3' });
    markDisabledEntraUsersInactiveMock.mockResolvedValue(2);
    const disabled = [{ entraTenantId: 'entra-tenant-111', entraObjectId: 'entra-object-off' }];

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      ...base,
      users: [buildUser('a'), buildUser('b'), buildUser('c')],
      disabledIdentities: disabled,
    });

    expect(createContactForEntraUserMock).toHaveBeenCalledTimes(3);
    expect(result.counters.created).toBe(2);
    expect(result.counters.failed).toBe(1);
    expect(result.userIssues).toEqual([
      {
        severity: 'failure',
        stage: 'create',
        entraObjectId: 'entra-object-b',
        userPrincipalName: 'b@example.com',
        displayName: 'User b',
        contactNameId: null,
        message: 'Phone number contains unsupported characters',
      },
    ]);
    // Inactivation after the loop still runs.
    expect(markDisabledEntraUsersInactiveMock).toHaveBeenCalledTimes(1);
    expect(result.counters.inactivated).toBe(2);
  });

  it('T004: a link failure is recorded at the link stage and not counted as linked', async () => {
    resetAll();
    findContactMatchesByEmailMock.mockResolvedValue(matched('existing'));
    linkExistingMatchedContactMock
      .mockRejectedValueOnce(new Error('link boom'))
      .mockResolvedValueOnce({ action: 'linked', fieldsUpdated: false, contactNameId: 'existing' });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({ ...base, users: [buildUser('a'), buildUser('b')] });

    expect(result.counters).toMatchObject({ linked: 1, failed: 1, created: 0 });
    expect(result.userIssues).toHaveLength(1);
    expect(result.userIssues[0]).toMatchObject({
      severity: 'failure',
      stage: 'link',
      entraObjectId: 'entra-object-a',
      contactNameId: null,
      message: 'link boom',
    });
  });

  it('T004: a match failure is recorded at the match stage', async () => {
    resetAll();
    findContactMatchesByEmailMock
      .mockRejectedValueOnce('lookup exploded')
      .mockResolvedValueOnce([]);
    createContactForEntraUserMock.mockResolvedValue({ action: 'created', contactNameId: 'c2' });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({ ...base, users: [buildUser('a'), buildUser('b')] });

    expect(result.counters).toMatchObject({ created: 1, failed: 1 });
    expect(result.userIssues[0]).toMatchObject({ stage: 'match', message: 'lookup exploded' });
  });

  it('T004: a portal failure after the contact write carries contactNameId and the link is still counted', async () => {
    resetAll();
    findContactMatchesByEmailMock.mockResolvedValue(matched('existing'));
    linkExistingMatchedContactMock.mockResolvedValue({ action: 'linked', fieldsUpdated: false, contactNameId: 'existing' });
    evaluateClientPortalProvisioningEligibilityMock.mockReturnValue({ eligible: true });
    handleEligibleClientPortalProvisioningMock.mockRejectedValueOnce(new Error('portal boom'));

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      ...base,
      users: [{ ...buildUser('a'), mobilePhone: '+14165551234;ext=12345678901' }],
      fieldSyncConfig: { phone: true },
    });

    expect(result.counters).toMatchObject({ linked: 1, failed: 1 });
    // The phone notice recorded before the throw survives alongside the failure.
    expect(result.userIssues).toEqual([
      expect.objectContaining({ severity: 'notice', stage: 'link', field: 'phone_numbers', contactNameId: 'existing' }),
      expect.objectContaining({ severity: 'failure', stage: 'link', contactNameId: 'existing', message: 'portal boom' }),
    ]);
  });

  it('T005: an over-long extension on a created user yields one phone notice and no failure', async () => {
    resetAll();
    findContactMatchesByEmailMock.mockResolvedValue([]);
    createContactForEntraUserMock.mockResolvedValue({ action: 'created', contactNameId: 'c1' });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      ...base,
      users: [{ ...buildUser('a'), mobilePhone: '+14165551234;ext=12345678901' }],
    });

    expect(result.counters).toMatchObject({ created: 1, failed: 0 });
    expect(result.userIssues).toEqual([
      expect.objectContaining({
        severity: 'notice',
        stage: 'create',
        field: 'phone_numbers',
        contactNameId: 'c1',
        entraObjectId: 'entra-object-a',
      }),
    ]);
  });

  it('F023: dry-run preview uses stable Entra identity before email matching on rename and avoids false create', async () => {
    resetAll();
    findExistingLinkedContactForClientMock.mockResolvedValueOnce({
      contactNameId: 'contact-stable',
      clientId: 'client-555',
      email: 'old@example.com',
      fullName: 'Stable User',
      isInactive: false,
    });
    previewLinkedContactChangeMock.mockResolvedValueOnce({
      alreadyLinked: true,
      fieldsWouldChange: true,
    });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      ...base,
      dryRun: true,
      fieldSyncConfig: { email: true },
      users: [{ ...buildUser('renamed'), email: 'new@example.com', userPrincipalName: 'new@example.com' }],
    });

    expect(findContactMatchesByEmailMock).not.toHaveBeenCalled();
    expect(result.counters).toMatchObject({ created: 0, linked: 1, updated: 1, ambiguous: 0 });
    expect(result.preview).toEqual([
      expect.objectContaining({ bucket: 'link', entraObjectId: 'entra-object-renamed' }),
    ]);
  });

  it('does not count a reused existing contact returned as action=linked from createContactForEntraUser as created', async () => {
    resetAll();
    findContactMatchesByEmailMock.mockResolvedValueOnce([]);
    createContactForEntraUserMock.mockResolvedValueOnce({
      action: 'linked',
      fieldsUpdated: true,
      recovered: false,
      contactNameId: 'contact-reused',
    });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      ...base,
      fieldSyncConfig: { email: true },
      users: [buildUser('reused')],
    });

    expect(result.counters).toMatchObject({ created: 0, linked: 1, updated: 1, failed: 0 });
  });
});

describe('executeEntraSync production mapping guard propagation', () => {
  const guardBase = {
    tenantId: 'tenant-guard',
    clientId: 'client-guard',
    managedTenantId: 'managed-guard',
    mappingId: 'mapping-guard',
    expectedMappingRevision: 7,
  };

  function resetGuardMocks(): void {
    findExistingLinkedContactForClientMock.mockReset();
    findExistingLinkedContactForClientMock.mockResolvedValue(null);
    findContactMatchesByEmailMock.mockReset();
    queueAmbiguousContactMatchMock.mockReset().mockResolvedValue({ action: 'ambiguous', queueItemId: 'q-1' });
    linkExistingMatchedContactMock.mockReset().mockResolvedValue({
      action: 'linked',
      fieldsUpdated: false,
      recovered: false,
      contactNameId: 'contact-guard',
    });
    createContactForEntraUserMock.mockReset().mockResolvedValue({
      action: 'created',
      contactNameId: 'contact-guard',
    });
    reactivateExcludedEntraContactMock.mockReset().mockResolvedValue(false);
    reactivateDisabledSharedMailboxContactMock.mockReset().mockResolvedValue(false);
    resetPortalProvisioningMocks();
  }

  it('forwards mappingId and expectedMappingRevision into link and create writes', async () => {
    resetGuardMocks();
    findContactMatchesByEmailMock
      .mockResolvedValueOnce([
        {
          contactNameId: 'contact-guard',
          clientId: 'client-guard',
          email: 'linked-guard@example.com',
          fullName: 'Linked Guard',
          isInactive: false,
        },
      ])
      .mockResolvedValueOnce([]);

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      ...guardBase,
      users: [buildUser('linked-guard'), buildUser('created-guard')],
    });

    expect(result.counters).toMatchObject({ linked: 1, created: 1, failed: 0 });
    expect(linkExistingMatchedContactMock).toHaveBeenCalledWith(
      'tenant-guard',
      'client-guard',
      expect.objectContaining({ contactNameId: 'contact-guard' }),
      expect.objectContaining({ entraObjectId: 'entra-object-linked-guard' }),
      undefined,
      {
        managedTenantId: 'managed-guard',
        mappingId: 'mapping-guard',
        expectedMappingRevision: 7,
      }
    );
    expect(createContactForEntraUserMock).toHaveBeenCalledWith(
      'tenant-guard',
      'client-guard',
      expect.objectContaining({ entraObjectId: 'entra-object-created-guard' }),
      undefined,
      {
        managedTenantId: 'managed-guard',
        mappingId: 'mapping-guard',
        expectedMappingRevision: 7,
      }
    );
  });

  it('stores mappingId and mapping revision expectations on ambiguous queue items', async () => {
    resetGuardMocks();
    findContactMatchesByEmailMock.mockResolvedValueOnce([
      { contactNameId: 'c1', clientId: 'client-guard', email: 'dup@example.com', fullName: 'C1', isInactive: false },
      { contactNameId: 'c2', clientId: 'client-guard', email: 'dup@example.com', fullName: 'C2', isInactive: false },
    ]);

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({ ...guardBase, users: [buildUser('dup')] });

    expect(result.counters).toMatchObject({ ambiguous: 1, failed: 0 });
    expect(queueAmbiguousContactMatchMock).toHaveBeenCalledWith(
      'tenant-guard',
      'client-guard',
      'managed-guard',
      expect.objectContaining({ entraObjectId: 'entra-object-dup' }),
      expect.any(Array),
      { mappingId: 'mapping-guard', mappingRevision: 7 }
    );
  });

  it('F032: never carries over clientPortalEntitlement.isMember evaluated for a different groupId', async () => {
    resetGuardMocks();
    findContactMatchesByEmailMock.mockResolvedValueOnce([
      { contactNameId: 'contact-bleed', clientId: 'client-guard', email: 'bleed@example.com', fullName: 'Bleed User', isInactive: false },
    ]);
    linkExistingMatchedContactMock.mockResolvedValueOnce({ contactNameId: 'contact-bleed', fieldsUpdated: false, recovered: false });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    await executeEntraSync({
      ...guardBase,
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'group-client-b',
        membershipMode: 'transitive',
        defaultRoleName: 'User',
      },
      users: [
        {
          ...buildUser('bleed'),
          clientPortalEntitlement: {
            groupId: 'group-client-a',
            membershipMode: 'transitive',
            isMember: true,
          },
        },
      ],
    });

    expect(evaluateClientPortalProvisioningEligibilityMock).toHaveBeenCalledWith(
      expect.objectContaining({
        clientPortalEntitlement: {
          groupId: 'group-client-b',
          membershipMode: 'transitive',
          isMember: null,
        },
      }),
      expect.objectContaining({ groupId: 'group-client-b' })
    );
  });

  it('F032: preserves clientPortalEntitlement.isMember when normalized groupId and membershipMode match', async () => {
    resetGuardMocks();
    findContactMatchesByEmailMock.mockResolvedValueOnce([
      { contactNameId: 'contact-match', clientId: 'client-guard', email: 'match@example.com', fullName: 'Match User', isInactive: false },
    ]);
    linkExistingMatchedContactMock.mockResolvedValueOnce({ contactNameId: 'contact-match', fieldsUpdated: false, recovered: false });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    await executeEntraSync({
      ...guardBase,
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'GROUP-CLIENT-B',
        membershipMode: 'transitive',
        defaultRoleName: 'User',
      },
      users: [
        {
          ...buildUser('match'),
          clientPortalEntitlement: {
            groupId: 'group-client-b',
            membershipMode: 'transitive',
            isMember: true,
          },
        },
      ],
    });

    expect(evaluateClientPortalProvisioningEligibilityMock).toHaveBeenCalledWith(
      expect.objectContaining({
        clientPortalEntitlement: {
          groupId: 'GROUP-CLIENT-B',
          membershipMode: 'transitive',
          isMember: true,
        },
      }),
      expect.objectContaining({ groupId: 'GROUP-CLIENT-B' })
    );
  });
});

describe('executeEntraSync excluded-contact reactivation forwarding', () => {
  const base = {
    tenantId: 'tenant-excl-fwd',
    clientId: 'client-excl-fwd',
    managedTenantId: 'managed-excl-fwd',
  };

  function resetForwardingMocks(): void {
    findExistingLinkedContactForClientMock.mockReset().mockResolvedValue(null);
    findContactMatchesByEmailMock.mockReset().mockResolvedValue([]);
    queueAmbiguousContactMatchMock.mockReset();
    linkExistingMatchedContactMock.mockReset().mockResolvedValue({
      action: 'linked',
      fieldsUpdated: false,
      recovered: false,
      contactNameId: 'contact-linked-excl',
    });
    createContactForEntraUserMock.mockReset().mockResolvedValue({
      action: 'linked',
      fieldsUpdated: false,
      recovered: false,
      contactNameId: 'contact-created-linked-excl',
    });
    previewLinkedContactChangeMock.mockReset().mockResolvedValue({
      alreadyLinked: true,
      fieldsWouldChange: false,
    });
    reactivateExcludedEntraContactMock.mockReset().mockResolvedValue(false);
    reactivateDisabledSharedMailboxContactMock.mockReset().mockResolvedValue(false);
    resetPortalProvisioningMocks();
  }

  it('forwards userWithEntitlement (accountEnabled, mailboxKind) to reactivateExcludedEntraContact across dry-run, live link, and create-returned-linked paths', async () => {
    const disabledSharedUser: EntraSyncUser = {
      ...buildUser('disabled-shared-excl'),
      accountEnabled: false,
      mailboxKind: 'shared',
    };
    const matchedContact = {
      contactNameId: 'contact-linked-excl',
      clientId: base.clientId,
      email: disabledSharedUser.email,
      fullName: 'Disabled Shared Excl',
      isInactive: true,
    };
    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');

    // 1. Dry-run matched contact path
    resetForwardingMocks();
    findExistingLinkedContactForClientMock.mockResolvedValueOnce(matchedContact);
    const dryRunResult = await executeEntraSync({
      ...base,
      dryRun: true,
      users: [disabledSharedUser],
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'grp-entitle',
        membershipMode: 'transitive',
      },
    });
    expect(dryRunResult.counters).toMatchObject({ linked: 1, updated: 0, failed: 0 });
    expect(dryRunResult.preview).toEqual([
      expect.objectContaining({ bucket: 'no_change', entraObjectId: disabledSharedUser.entraObjectId }),
    ]);
    expect(reactivateExcludedEntraContactMock).toHaveBeenCalledTimes(1);
    expect(reactivateExcludedEntraContactMock).toHaveBeenCalledWith(
      base.tenantId,
      base.clientId,
      'contact-linked-excl',
      true,
      expect.objectContaining({
        entraObjectId: disabledSharedUser.entraObjectId,
        accountEnabled: false,
        mailboxKind: 'shared',
        clientPortalEntitlement: {
          groupId: 'grp-entitle',
          membershipMode: 'transitive',
          isMember: null,
        },
      })
    );

    // 2. Live matched/same-owner link path
    resetForwardingMocks();
    findExistingLinkedContactForClientMock.mockResolvedValueOnce(matchedContact);
    const liveLinkResult = await executeEntraSync({
      ...base,
      dryRun: false,
      users: [disabledSharedUser],
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'grp-entitle',
        membershipMode: 'transitive',
      },
    });
    expect(liveLinkResult.counters).toMatchObject({ linked: 1, updated: 0, failed: 0 });
    expect(reactivateExcludedEntraContactMock).toHaveBeenCalledTimes(1);
    expect(reactivateExcludedEntraContactMock).toHaveBeenCalledWith(
      base.tenantId,
      base.clientId,
      'contact-linked-excl',
      false,
      expect.objectContaining({
        entraObjectId: disabledSharedUser.entraObjectId,
        accountEnabled: false,
        mailboxKind: 'shared',
        clientPortalEntitlement: {
          groupId: 'grp-entitle',
          membershipMode: 'transitive',
          isMember: null,
        },
      })
    );

    // 3. Live createContactForEntraUser action === 'linked' path
    resetForwardingMocks();
    const liveCreateLinkedResult = await executeEntraSync({
      ...base,
      dryRun: false,
      users: [disabledSharedUser],
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'grp-entitle',
        membershipMode: 'transitive',
      },
    });
    expect(liveCreateLinkedResult.counters).toMatchObject({ linked: 1, created: 0, updated: 0, failed: 0 });
    expect(reactivateExcludedEntraContactMock).toHaveBeenCalledTimes(1);
    expect(reactivateExcludedEntraContactMock).toHaveBeenCalledWith(
      base.tenantId,
      base.clientId,
      'contact-created-linked-excl',
      false,
      expect.objectContaining({
        entraObjectId: disabledSharedUser.entraObjectId,
        accountEnabled: false,
        mailboxKind: 'shared',
        clientPortalEntitlement: {
          groupId: 'grp-entitle',
          membershipMode: 'transitive',
          isMember: null,
        },
      })
    );
  });
});
