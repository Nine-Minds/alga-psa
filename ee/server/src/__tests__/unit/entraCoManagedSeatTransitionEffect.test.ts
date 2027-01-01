import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CoManagedSeatInvitationError,
  listCoManagedSeatContactAuthorityGuards,
} from '@alga-psa/co-managed';
import {
  ENTRA_CO_MANAGED_CONTACT_AUTHORITY_GUARD_NAME,
  ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
  buildEntraCoManagedSeatEffectDedupeKey,
  createEntraCoManagedSeatTransitionEffectHandler,
  doesEntraTransitionEndCoManagedAuthority,
  findLiveCoManagedSeatAssignmentsForSourceContact,
  hasEntraCoManagedContactAuthorityInTrx,
  reconcileCoManagedSeatsForSourceContactWithDb,
  registerEntraCoManagedContactAuthorityGuard,
  type LiveCoManagedSeatAssignmentForContact,
} from '@ee/lib/integrations/entra/sync/coManagedSeatTransitionEffect';
import {
  EntraTransitionEffectRegistry,
  defaultEntraTransitionEffectRegistry,
  registerEntraCoManagedSeatTransitionEffect,
  type EntraPersistedTransitionEffect,
  type EntraTransitionEffectPlanContext,
} from '@ee/lib/integrations/entra/sync/transitionEffectsLedger';
import type { EntraSyncUser } from '@ee/lib/integrations/entra/sync/types';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

const dryRunMocks = vi.hoisted(() => ({
  findExistingLinkedContactForClientMock: vi.fn().mockResolvedValue(null),
  findContactMatchesByEmailMock: vi.fn().mockResolvedValue([]),
  previewLinkedContactChangeMock: vi.fn().mockResolvedValue({ alreadyLinked: false, fieldsWouldChange: false }),
  reactivateExcludedEntraContactMock: vi.fn().mockResolvedValue(false),
  reactivateDisabledSharedMailboxContactMock: vi.fn().mockResolvedValue(false),
  markDisabledEntraUsersInactiveMock: vi.fn().mockResolvedValue(1),
  markDeletedEntraUsersInactiveMock: vi.fn().mockResolvedValue(1),
  markExcludedEntraUsersInactiveMock: vi.fn().mockResolvedValue(1),
  selectLinkedEntraIdentitiesMock: vi.fn().mockResolvedValue([]),
  selectDeactivatableExcludedEntraIdentitiesMock: vi.fn().mockResolvedValue([]),
  excludeForeignOwnedEntraIdentitiesMock: vi.fn(
    async (_tenantId: string, _clientId: string, refs: unknown[]) => refs
  ),
  excludeSharedMailboxEntraIdentitiesMock: vi.fn(
    async (_tenantId: string, _clientId: string, refs: unknown[]) => refs
  ),
  previewEntraContactTransferDestinationMock: vi.fn().mockResolvedValue({ bucket: 'create', willReactivate: false }),
  previewEntraContactReturnMock: vi.fn().mockResolvedValue({ willReactivate: true, fieldsWouldChange: false }),
  previewLiveCoManagedSeatAssignmentsForContactsMock: vi.fn(
    async () => new Map<string, LiveCoManagedSeatAssignmentForContact[]>()
  ),
  previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock: vi.fn(async () => ({
    count: 0,
    items: [],
  })),
}));

vi.mock('@ee/lib/integrations/entra/sync/contactMatcher', () => ({
  findExistingLinkedContactForClient: dryRunMocks.findExistingLinkedContactForClientMock,
  findContactMatchesByEmail: dryRunMocks.findContactMatchesByEmailMock,
}));

vi.mock('@ee/lib/integrations/entra/sync/contactReconciler', () => ({
  queueAmbiguousContactMatch: vi.fn(),
  linkExistingMatchedContact: vi.fn(),
  createContactForEntraUser: vi.fn(),
  previewLinkedContactChange: dryRunMocks.previewLinkedContactChangeMock,
  previewEmailOwnershipForCreate: vi.fn().mockResolvedValue({ kind: 'free' }),
  reactivateExcludedEntraContact: dryRunMocks.reactivateExcludedEntraContactMock,
  reactivateDisabledSharedMailboxContact: dryRunMocks.reactivateDisabledSharedMailboxContactMock,
}));

vi.mock('@ee/lib/integrations/entra/sync/disableHandler', () => ({
  excludeForeignOwnedEntraIdentities: dryRunMocks.excludeForeignOwnedEntraIdentitiesMock,
  excludeSharedMailboxEntraIdentities: dryRunMocks.excludeSharedMailboxEntraIdentitiesMock,
  markDisabledEntraUsersInactive: dryRunMocks.markDisabledEntraUsersInactiveMock,
  markDeletedEntraUsersInactive: dryRunMocks.markDeletedEntraUsersInactiveMock,
  markExcludedEntraUsersInactive: dryRunMocks.markExcludedEntraUsersInactiveMock,
  selectLinkedEntraIdentities: dryRunMocks.selectLinkedEntraIdentitiesMock,
  selectDeactivatableExcludedEntraIdentities: dryRunMocks.selectDeactivatableExcludedEntraIdentitiesMock,
}));

vi.mock('@ee/lib/integrations/entra/sync/contactTransferCommand', () => ({
  previewEntraContactTransferDestination: dryRunMocks.previewEntraContactTransferDestinationMock,
}));

vi.mock('@ee/lib/integrations/entra/sync/contactLifecycleTransitions', () => ({
  applyEntraContactDeparture: vi.fn(),
  applyEntraContactExclusion: vi.fn(),
  applyEntraContactReturn: vi.fn(),
  previewEntraContactReturn: dryRunMocks.previewEntraContactReturnMock,
}));

vi.mock('@ee/lib/integrations/entra/sync/coManagedSeatTransitionEffect', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    previewLiveCoManagedSeatAssignmentsForContacts:
      dryRunMocks.previewLiveCoManagedSeatAssignmentsForContactsMock,
  };
});

vi.mock('@ee/lib/integrations/entra/sync/legacyCoManagedSeatReview', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    previewSuspectLegacyCoManagedSeatReviewsForCandidates:
      dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock,
  };
});

const EMPTY_MATCHED_CRITERIA = {
  legacyUnrestricted: false,
  groupIds: [] as string[],
  mailDomains: [] as string[],
  upnSuffixes: [] as string[],
  departments: [] as string[],
  companyNames: [] as string[],
};

function makeSyncUser(seed: string): EntraSyncUser {
  return {
    entraTenantId: 'entra-dir-1',
    entraObjectId: `obj-${seed}`,
    userPrincipalName: `${seed}@contoso.test`,
    email: `${seed}@contoso.test`,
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

function makePlanContext(
  overrides: Partial<EntraTransitionEffectPlanContext> = {}
): EntraTransitionEffectPlanContext {
  return {
    tenantId: '11111111-1111-4111-8111-111111111111',
    managedTenantId: '22222222-2222-4222-8222-222222222222',
    entraTenantId: 'entra-dir-1',
    entraObjectId: 'obj-tech-1',
    transitionKind: 'transfer',
    transitionId: '33333333-3333-4333-8333-333333333333',
    linkId: '44444444-4444-4444-8444-444444444444',
    sourceClientId: '55555555-5555-4555-8555-555555555555',
    sourceContactNameId: '66666666-6666-4666-8666-666666666666',
    sourceMappingId: '77777777-7777-4777-8777-777777777777',
    destinationClientId: '88888888-8888-4888-8888-888888888888',
    destinationContactNameId: '99999999-9999-4999-8999-999999999999',
    destinationMappingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    sourceDeactivated: true,
    reason: 'ownership_transfer',
    snapshotId: 'snap-1',
    snapshotRevision: 'rev-1',
    syncRunId: 'run-1',
    ...overrides,
  };
}

function makePersistedEffect(
  overrides: Partial<EntraPersistedTransitionEffect> = {}
): EntraPersistedTransitionEffect {
  return {
    effectId: 'eff-1',
    tenantId: '11111111-1111-4111-8111-111111111111',
    transitionId: '33333333-3333-4333-8333-333333333333',
    linkId: '44444444-4444-4444-8444-444444444444',
    managedTenantId: '22222222-2222-4222-8222-222222222222',
    entraTenantId: 'entra-dir-1',
    entraObjectId: 'obj-tech-1',
    transitionKind: 'transfer',
    effectType: ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
    phase: 'block',
    dedupeKey: `${ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE}:transition:33333333-3333-4333-8333-333333333333`,
    sourceClientId: '55555555-5555-4555-8555-555555555555',
    sourceContactNameId: '66666666-6666-4666-8666-666666666666',
    sourceMappingId: '77777777-7777-4777-8777-777777777777',
    destinationClientId: '88888888-8888-4888-8888-888888888888',
    destinationContactNameId: '99999999-9999-4999-8999-999999999999',
    destinationMappingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    payload: {
      transitionKind: 'transfer',
      sourceClientId: '55555555-5555-4555-8555-555555555555',
      sourceContactNameId: '66666666-6666-4666-8666-666666666666',
      sourceDeactivated: true,
    },
    snapshotId: 'snap-1',
    snapshotRevision: 'rev-1',
    syncRunId: 'run-1',
    status: 'in_progress',
    attemptCount: 1,
    maxAttempts: 5,
    nextAttemptAt: null,
    lastAttemptedAt: '2026-12-22T00:00:00.000Z',
    completedAt: null,
    lastError: null,
    lastErrorCode: null,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    ...overrides,
  };
}

describe('S11 Co-managed seat transition effect handler (F036, F037, F039)', () => {
  it('is registered automatically on defaultEntraTransitionEffectRegistry and registration helper is idempotent', () => {
    expect(
      defaultEntraTransitionEffectRegistry.has(ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE)
    ).toBe(true);
    expect(registerEntraCoManagedSeatTransitionEffect(defaultEntraTransitionEffectRegistry)).toBe(
      false
    );

    const freshRegistry = new EntraTransitionEffectRegistry();
    expect(freshRegistry.size).toBe(0);
    expect(registerEntraCoManagedSeatTransitionEffect(freshRegistry)).toBe(true);
    expect(registerEntraCoManagedSeatTransitionEffect(freshRegistry)).toBe(false);
    expect(freshRegistry.listEffectTypes()).toEqual([
      ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
    ]);
  });

  it('plans block-phase effects strictly for authority-ending transitions across all transition kinds', () => {
    const handler = createEntraCoManagedSeatTransitionEffectHandler();

    // 1. Triggering transitions:
    // Departure with sourceDeactivated: true
    expect(
      doesEntraTransitionEndCoManagedAuthority(
        makePlanContext({ transitionKind: 'departure', sourceDeactivated: true })
      )
    ).toBe(true);
    const depPlanned = handler.plan(
      makePlanContext({ transitionKind: 'departure', sourceDeactivated: true })
    );
    expect(depPlanned).toHaveLength(1);
    expect(depPlanned[0]).toMatchObject({
      effectType: ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
      phase: 'block',
      dedupeKey: `${ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE}:transition:33333333-3333-4333-8333-333333333333`,
    });

    // Transfer away with sourceDeactivated: true
    expect(
      doesEntraTransitionEndCoManagedAuthority(
        makePlanContext({ transitionKind: 'transfer', sourceDeactivated: true })
      )
    ).toBe(true);
    expect(
      handler.plan(makePlanContext({ transitionKind: 'transfer', sourceDeactivated: true }))
    ).toHaveLength(1);

    // Transfer away with sourceDeactivated: false (MUST STILL TRIGGER!)
    expect(
      doesEntraTransitionEndCoManagedAuthority(
        makePlanContext({ transitionKind: 'transfer', sourceDeactivated: false })
      )
    ).toBe(true);
    const retainedSourceTransfer = handler.plan(
      makePlanContext({ transitionKind: 'transfer', sourceDeactivated: false })
    );
    expect(retainedSourceTransfer).toHaveLength(1);
    expect(retainedSourceTransfer[0].phase).toBe('block');
    expect(retainedSourceTransfer[0].payload?.sourceDeactivated).toBe(false);

    // Policy-driven exclusion deactivation (sourceDeactivated: true)
    expect(
      doesEntraTransitionEndCoManagedAuthority(
        makePlanContext({ transitionKind: 'exclusion', sourceDeactivated: true })
      )
    ).toBe(true);
    expect(
      handler.plan(makePlanContext({ transitionKind: 'exclusion', sourceDeactivated: true }))
    ).toHaveLength(1);

    // 2. Non-triggering transitions (F039):
    // Retained exclusion (sourceDeactivated: false)
    expect(
      doesEntraTransitionEndCoManagedAuthority(
        makePlanContext({ transitionKind: 'exclusion', sourceDeactivated: false })
      )
    ).toBe(false);
    expect(
      handler.plan(makePlanContext({ transitionKind: 'exclusion', sourceDeactivated: false }))
    ).toEqual([]);

    // Non-deactivated departure
    expect(
      doesEntraTransitionEndCoManagedAuthority(
        makePlanContext({ transitionKind: 'departure', sourceDeactivated: false })
      )
    ).toBe(false);
    expect(
      handler.plan(makePlanContext({ transitionKind: 'departure', sourceDeactivated: false }))
    ).toEqual([]);

    // Join, same_owner, return — NEVER create, assign, or restore
    for (const kind of ['join', 'same_owner', 'return'] as const) {
      expect(
        doesEntraTransitionEndCoManagedAuthority(
          makePlanContext({ transitionKind: kind, sourceDeactivated: true })
        )
      ).toBe(false);
      expect(
        handler.plan(makePlanContext({ transitionKind: kind, sourceDeactivated: true }))
      ).toEqual([]);
    }

    // Missing sourceClientId or sourceContactNameId
    expect(
      handler.plan(makePlanContext({ transitionKind: 'transfer', sourceClientId: null }))
    ).toEqual([]);
    expect(
      handler.plan(makePlanContext({ transitionKind: 'transfer', sourceContactNameId: '' }))
    ).toEqual([]);
  });

  it('builds deterministic dedupe keys scoped to transitionId with stable fallback when transitionId is absent', () => {
    const keyWithTransition = buildEntraCoManagedSeatEffectDedupeKey(
      makePlanContext({ transitionId: 'tr-abc-123' })
    );
    expect(keyWithTransition).toBe(
      `${ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE}:transition:tr-abc-123`
    );

    // A later transition gets a distinct transitionId -> distinct dedupeKey
    const keyLaterTransition = buildEntraCoManagedSeatEffectDedupeKey(
      makePlanContext({ transitionId: 'tr-def-456' })
    );
    expect(keyLaterTransition).not.toBe(keyWithTransition);

    // Fallback when transitionId is omitted
    const fallbackA = buildEntraCoManagedSeatEffectDedupeKey(
      makePlanContext({
        transitionId: null,
        entraTenantId: 'ENTRA-DIR-1',
        entraObjectId: 'OBJ-TECH-1',
      })
    );
    const fallbackB = buildEntraCoManagedSeatEffectDedupeKey(
      makePlanContext({
        transitionId: null,
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'obj-tech-1',
      })
    );
    expect(fallbackA).toBe(fallbackB);
    expect(fallbackA).toContain(':transfer:entra-dir-1:obj-tech-1:');
  });

  it('planInTrx skips DB for non-authority transitions, returns empty for non-seat contacts, and emits block effect when live seat exists without row locks', async () => {
    const findLiveAssignments = vi.fn<typeof findLiveCoManagedSeatAssignmentsForSourceContact>();
    const handler = createEntraCoManagedSeatTransitionEffectHandler({ findLiveAssignments });
    const registry = new EntraTransitionEffectRegistry();
    registry.register(handler);
    const fakeTrx = {} as any;

    // Non-authority-ending transition does NOT even hit the DB.
    const joinPlanned = await registry.planEffectsInTrx(
      fakeTrx,
      makePlanContext({ transitionKind: 'join', sourceDeactivated: false })
    );
    expect(joinPlanned).toEqual([]);
    expect(findLiveAssignments).not.toHaveBeenCalled();

    // Non-seat contact on a transfer -> returns [] (no spurious pending_reconciliation!)
    findLiveAssignments.mockResolvedValueOnce([]);
    const nonSeatTransfer = await registry.planEffectsInTrx(
      fakeTrx,
      makePlanContext({ transitionKind: 'transfer', sourceDeactivated: true })
    );
    expect(nonSeatTransfer).toEqual([]);
    expect(findLiveAssignments).toHaveBeenCalledTimes(1);

    // Contact holding a live invitation -> returns block effect
    findLiveAssignments.mockResolvedValueOnce([
      {
        assignmentId: 'asgn-1',
        arrangementId: 'arr-1',
        clientId: '55555555-5555-4555-8555-555555555555',
        contactId: '66666666-6666-4666-8666-666666666666',
        state: 'invited',
        userId: null,
        invitationId: 'inv-1',
      },
    ]);
    const seatTransfer = await registry.planEffectsInTrx(
      fakeTrx,
      makePlanContext({ transitionKind: 'transfer', sourceDeactivated: false })
    );
    expect(seatTransfer).toHaveLength(1);
    expect(seatTransfer[0]).toMatchObject({
      effectType: ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
      phase: 'block',
      payload: expect.objectContaining({
        sourceDeactivated: false,
        plannedAssignments: [
          { assignmentId: 'asgn-1', arrangementId: 'arr-1', state: 'invited' },
        ],
      }),
    });

    // Verify findLiveCoManagedSeatAssignmentsForSourceContact itself issues plain SELECT with tenantJoin and NO row locks
    const forUpdateSpy = vi.fn();
    const forShareSpy = vi.fn();
    const joinSpy = vi.fn();
    const whereNotNullSpy = vi.fn();
    const whereNotSpy = vi.fn();
    const knexSpy = vi.fn((table: string) => {
      expect(table).toBe('co_managed_seat_assignments as a');
      const chain: any = {
        where: vi.fn(() => chain),
        whereNot: vi.fn((...args: unknown[]) => {
          whereNotSpy(...args);
          return chain;
        }),
        whereNotNull: vi.fn((...args: unknown[]) => {
          whereNotNullSpy(...args);
          return chain;
        }),
        join: vi.fn((...args: unknown[]) => {
          joinSpy(...args);
          return chain;
        }),
        select: vi.fn(() => chain),
        orderBy: vi.fn(() => chain),
        forUpdate: forUpdateSpy,
        forShare: forShareSpy,
        then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
      };
      return withTenantScope(chain);
    }) as any;

    await findLiveCoManagedSeatAssignmentsForSourceContact(knexSpy, {
      tenantId: '11111111-1111-4111-8111-111111111111',
      sourceClientId: '55555555-5555-4555-8555-555555555555',
      sourceContactNameId: '66666666-6666-4666-8666-666666666666',
    });
    expect(forUpdateSpy).not.toHaveBeenCalled();
    expect(forShareSpy).not.toHaveBeenCalled();
    expect(joinSpy).toHaveBeenCalledTimes(1);
    expect(whereNotSpy).toHaveBeenCalledWith('a.state', 'revoked');
    expect(whereNotNullSpy).toHaveBeenCalledWith('a.contact_id');
  });

  it('dispatches invited -> revokeCoManagedSeatInvitation, active -> revokeCoManagedSeatAssignment, and handles ASSIGNMENT_NOT_PENDING concurrent acceptance fallback', async () => {
    const fakeKnex = {} as any;
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const sourceClientId = '55555555-5555-4555-8555-555555555555';
    const sourceContactNameId = '66666666-6666-4666-8666-666666666666';

    // 1. Invited assignment -> revokeCoManagedSeatInvitation
    const findLiveInvited = vi.fn(async () => [
      {
        assignmentId: 'asgn-inv-1',
        arrangementId: 'arr-1',
        clientId: sourceClientId,
        contactId: sourceContactNameId,
        state: 'invited' as const,
        userId: null,
        invitationId: 'inv-1',
      },
    ]);
    const revokeInvitation = vi.fn(async () => ({ revoked: true }));
    const revokeAssignment = vi.fn(async () => ({
      assignment_id: 'asgn-inv-1',
      arrangement_id: 'arr-1',
      user_id: 'usr-1',
      revoked: true,
      sessions_revoked: 2,
    }));

    const invResult = await reconcileCoManagedSeatsForSourceContactWithDb(
      fakeKnex,
      { tenantId, sourceClientId, sourceContactNameId },
      { findLiveAssignments: findLiveInvited, revokeInvitation, revokeAssignment }
    );
    expect(invResult).toMatchObject({
      matchedCount: 1,
      invitationsWithdrawn: 1,
      seatsRevoked: 0,
      alreadyEnded: 0,
    });
    expect(revokeInvitation).toHaveBeenCalledWith(fakeKnex, {
      sponsorTenant: tenantId,
      assignmentId: 'asgn-inv-1',
    });
    expect(revokeAssignment).not.toHaveBeenCalled();

    // 2. Concurrent acceptance race: invited -> ASSIGNMENT_NOT_PENDING -> fall through to revokeCoManagedSeatAssignment
    revokeInvitation.mockReset();
    revokeAssignment.mockReset();
    revokeInvitation.mockRejectedValueOnce(
      new CoManagedSeatInvitationError('ASSIGNMENT_NOT_PENDING')
    );
    revokeAssignment.mockResolvedValueOnce({
      assignment_id: 'asgn-inv-1',
      arrangement_id: 'arr-1',
      user_id: 'usr-1',
      revoked: true,
      sessions_revoked: 1,
    });

    const raceResult = await reconcileCoManagedSeatsForSourceContactWithDb(
      fakeKnex,
      { tenantId, sourceClientId, sourceContactNameId },
      { findLiveAssignments: findLiveInvited, revokeInvitation, revokeAssignment }
    );
    expect(raceResult).toMatchObject({
      matchedCount: 1,
      invitationsWithdrawn: 0,
      seatsRevoked: 1,
      alreadyEnded: 0,
      outcomes: [
        expect.objectContaining({
          assignmentId: 'asgn-inv-1',
          initialState: 'invited',
          action: 'revoke_seat',
          revoked: true,
          concurrentAcceptanceFallback: true,
          sessionsRevoked: 1,
        }),
      ],
    });
    expect(revokeAssignment).toHaveBeenCalledWith(fakeKnex, {
      sponsorTenant: tenantId,
      assignmentId: 'asgn-inv-1',
      arrangementId: 'arr-1',
    });

    // 3. Non-race errors rethrow cleanly without falling through
    revokeInvitation.mockReset();
    revokeAssignment.mockReset();
    revokeInvitation.mockRejectedValueOnce(new Error('transient connection reset'));
    await expect(
      reconcileCoManagedSeatsForSourceContactWithDb(
        fakeKnex,
        { tenantId, sourceClientId, sourceContactNameId },
        { findLiveAssignments: findLiveInvited, revokeInvitation, revokeAssignment }
      )
    ).rejects.toThrow('transient connection reset');
    expect(revokeAssignment).not.toHaveBeenCalled();

    // 4. Active seat -> revokeCoManagedSeatAssignment directly
    const findLiveActive = vi.fn(async () => [
      {
        assignmentId: 'asgn-act-1',
        arrangementId: 'arr-1',
        clientId: sourceClientId,
        contactId: sourceContactNameId,
        state: 'active' as const,
        userId: 'usr-act-1',
        invitationId: 'inv-act-1',
      },
    ]);
    revokeInvitation.mockReset();
    revokeAssignment.mockReset();
    revokeAssignment.mockResolvedValueOnce({
      assignment_id: 'asgn-act-1',
      arrangement_id: 'arr-1',
      user_id: 'usr-act-1',
      revoked: true,
      sessions_revoked: 3,
    });

    const actResult = await reconcileCoManagedSeatsForSourceContactWithDb(
      fakeKnex,
      { tenantId, sourceClientId, sourceContactNameId },
      { findLiveAssignments: findLiveActive, revokeInvitation, revokeAssignment }
    );
    expect(actResult).toMatchObject({
      matchedCount: 1,
      invitationsWithdrawn: 0,
      seatsRevoked: 1,
      alreadyEnded: 0,
    });
    expect(revokeInvitation).not.toHaveBeenCalled();
    expect(revokeAssignment).toHaveBeenCalledWith(fakeKnex, {
      sponsorTenant: tenantId,
      assignmentId: 'asgn-act-1',
      arrangementId: 'arr-1',
    });

    // 5. Idempotent replay when no live assignment remains (or revoked: false)
    const findLiveEmpty = vi.fn(async () => []);
    revokeInvitation.mockReset();
    revokeAssignment.mockReset();
    const handler = createEntraCoManagedSeatTransitionEffectHandler({
      findLiveAssignments: findLiveEmpty,
      revokeInvitation,
      revokeAssignment,
    });
    await handler.execute(makePersistedEffect(), { knex: fakeKnex, tenantId });
    expect(revokeInvitation).not.toHaveBeenCalled();
    expect(revokeAssignment).not.toHaveBeenCalled();

    // 6. Malformed effect missing sourceClientId fails fast
    await expect(
      handler.execute(
        makePersistedEffect({ sourceClientId: null, payload: {} }),
        { knex: fakeKnex, tenantId }
      )
    ).rejects.toThrow(/missing required sourceClientId or sourceContactNameId/);
  });
});

describe('S11 dry-run co-managed seat consequence reporting in executeEntraSync (zero writes)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dryRunMocks.findExistingLinkedContactForClientMock.mockResolvedValue(null);
    dryRunMocks.findContactMatchesByEmailMock.mockResolvedValue([]);
    dryRunMocks.previewLinkedContactChangeMock.mockResolvedValue({
      alreadyLinked: false,
      fieldsWouldChange: false,
    });
    dryRunMocks.reactivateExcludedEntraContactMock.mockResolvedValue(false);
    dryRunMocks.reactivateDisabledSharedMailboxContactMock.mockResolvedValue(false);
    dryRunMocks.selectLinkedEntraIdentitiesMock.mockResolvedValue([]);
    dryRunMocks.selectDeactivatableExcludedEntraIdentitiesMock.mockResolvedValue([]);
    dryRunMocks.previewEntraContactTransferDestinationMock.mockResolvedValue({
      bucket: 'create',
      willReactivate: false,
    });
    dryRunMocks.previewEntraContactReturnMock.mockResolvedValue({
      willReactivate: true,
      fieldsWouldChange: false,
    });
    dryRunMocks.previewLiveCoManagedSeatAssignmentsForContactsMock.mockResolvedValue(new Map());
    dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock.mockResolvedValue({
      count: 0,
      items: [],
    });
  });

  it('reports withdraw_invitation and revoke_seat across transfersOut (both deactivateSourceContact true and false), departures, and deactivatable exclusions, while omitting fields when no seat exists and never reporting on joins/returns/retained exclusions/safety brake', async () => {
    const tenantId = 'tenant-dry-1';
    const clientA = 'client-a';
    const clientB = 'client-b';

    const invitedAssignment: LiveCoManagedSeatAssignmentForContact = {
      assignmentId: 'asgn-invited',
      arrangementId: 'arr-a',
      clientId: clientA,
      contactId: 'contact-transfer-keep',
      state: 'invited',
      userId: null,
      invitationId: 'inv-1',
    };
    const activeTransferAssignment: LiveCoManagedSeatAssignmentForContact = {
      assignmentId: 'asgn-active-transfer',
      arrangementId: 'arr-a',
      clientId: clientA,
      contactId: 'contact-transfer-deact',
      state: 'active',
      userId: 'usr-1',
      invitationId: 'inv-2',
    };
    const activeDepAssignment: LiveCoManagedSeatAssignmentForContact = {
      assignmentId: 'asgn-active-dep',
      arrangementId: 'arr-a',
      clientId: clientA,
      contactId: 'contact-dep',
      state: 'active',
      userId: 'usr-2',
      invitationId: 'inv-3',
    };
    const invitedExclAssignment: LiveCoManagedSeatAssignmentForContact = {
      assignmentId: 'asgn-invited-excl',
      arrangementId: 'arr-a',
      clientId: clientA,
      contactId: 'contact-excl-deact',
      state: 'invited',
      userId: null,
      invitationId: 'inv-4',
    };

    const assignmentMap = new Map<string, LiveCoManagedSeatAssignmentForContact[]>([
      [invitedAssignment.contactId, [invitedAssignment]],
      [activeTransferAssignment.contactId, [activeTransferAssignment]],
      [activeDepAssignment.contactId, [activeDepAssignment]],
      [invitedExclAssignment.contactId, [invitedExclAssignment]],
    ]);

    dryRunMocks.previewLiveCoManagedSeatAssignmentsForContactsMock.mockImplementation(
      async (_t: string, _c: string, contactIds: readonly string[]) => {
        const subset = new Map<string, LiveCoManagedSeatAssignmentForContact[]>();
        for (const id of contactIds) {
          const found = assignmentMap.get(id);
          if (found) subset.set(id, found);
        }
        return subset;
      }
    );

    dryRunMocks.selectLinkedEntraIdentitiesMock.mockImplementation(
      async (_t: string, _c: string, refs: Array<{ entraObjectId: string }>) =>
        refs.map((ref) => ({
          identity: ref,
          linkedContactCount: 1,
          contactNameIds:
            ref.entraObjectId === 'obj-tx-deact'
              ? ['contact-transfer-deact']
              : ref.entraObjectId === 'obj-tx-plain'
                ? ['contact-transfer-plain']
                : ref.entraObjectId === 'obj-dep'
                  ? ['contact-dep']
                  : [],
        }))
    );

    dryRunMocks.selectDeactivatableExcludedEntraIdentitiesMock.mockImplementation(
      async (_t: string, _c: string, refs: Array<{ entraObjectId: string }>) =>
        refs.map((ref) => ({
          identity: ref,
          linkedContactCount: 1,
          contactNameIds:
            ref.entraObjectId === 'obj-excl-deact' ? ['contact-excl-deact'] : [],
        }))
    );

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId,
      clientId: clientA,
      managedTenantId: 'mt-1',
      dryRun: true,
      enabledSourceUserCount: 10,
      directoryEligibleUserCount: 5,
      users: [makeSyncUser('join-user')],
      returnTransitions: [
        {
          kind: 'return',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-return' },
          targetClientId: clientA,
          targetMappingId: 'map-a',
          targetMappingRevision: 1,
          owner: { clientId: clientA, mappingId: 'map-a', matchedCriteria: EMPTY_MATCHED_CRITERIA },
          priorLink: {
            linkId: 'link-ret',
            contactNameId: 'contact-return',
            clientId: clientA,
            entraTenantId: 'entra-dir-1',
            entraObjectId: 'obj-return',
            isActive: false,
            linkStatus: 'inactive',
          },
          user: makeSyncUser('return'),
        },
      ],
      transfersIn: [
        {
          kind: 'transfer',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-tx-in' },
          fromClientId: clientB,
          fromContactNameId: 'contact-b-in',
          fromLinkId: 'link-in',
          fromMappingId: 'map-b',
          fromMappingRevision: 1,
          deactivateSourceContact: true,
          toClientId: clientA,
          toMappingId: 'map-a',
          toMappingRevision: 1,
          targetClientId: clientA,
          targetMappingId: 'map-a',
          owner: { clientId: clientA, mappingId: 'map-a', matchedCriteria: EMPTY_MATCHED_CRITERIA },
          priorOwner: {
            linkId: 'link-in',
            contactNameId: 'contact-b-in',
            clientId: clientB,
            entraTenantId: 'entra-dir-1',
            entraObjectId: 'obj-tx-in',
            isActive: true,
            linkStatus: 'active',
          },
          user: makeSyncUser('tx-in'),
        },
      ],
      transfersOut: [
        // 1. Transfer with deactivateSourceContact: true + active seat
        {
          kind: 'transfer',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-tx-deact' },
          fromClientId: clientA,
          fromContactNameId: 'contact-transfer-deact',
          fromLinkId: 'link-tx-deact',
          fromMappingId: 'map-a',
          fromMappingRevision: 1,
          deactivateSourceContact: true,
          toClientId: clientB,
          toMappingId: 'map-b',
          toMappingRevision: 1,
          targetClientId: clientB,
          targetMappingId: 'map-b',
          owner: { clientId: clientB, mappingId: 'map-b', matchedCriteria: EMPTY_MATCHED_CRITERIA },
          priorOwner: {
            linkId: 'link-tx-deact',
            contactNameId: 'contact-transfer-deact',
            clientId: clientA,
            entraTenantId: 'entra-dir-1',
            entraObjectId: 'obj-tx-deact',
            isActive: true,
            linkStatus: 'active',
          },
          user: makeSyncUser('tx-deact'),
        },
        // 2. Transfer with deactivateSourceContact: true + NO seat (omits coManagedSeatConsequences)
        {
          kind: 'transfer',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-tx-plain' },
          fromClientId: clientA,
          fromContactNameId: 'contact-transfer-plain',
          fromLinkId: 'link-tx-plain',
          fromMappingId: 'map-a',
          fromMappingRevision: 1,
          deactivateSourceContact: true,
          toClientId: clientB,
          toMappingId: 'map-b',
          toMappingRevision: 1,
          targetClientId: clientB,
          targetMappingId: 'map-b',
          owner: { clientId: clientB, mappingId: 'map-b', matchedCriteria: EMPTY_MATCHED_CRITERIA },
          priorOwner: {
            linkId: 'link-tx-plain',
            contactNameId: 'contact-transfer-plain',
            clientId: clientA,
            entraTenantId: 'entra-dir-1',
            entraObjectId: 'obj-tx-plain',
            isActive: true,
            linkStatus: 'active',
          },
          user: makeSyncUser('tx-plain'),
        },
        // 3. Transfer with deactivateSourceContact: false + invited seat (MUST STILL REPORT!)
        {
          kind: 'transfer',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-tx-keep' },
          fromClientId: clientA,
          fromContactNameId: 'contact-transfer-keep',
          fromLinkId: 'link-tx-keep',
          fromMappingId: 'map-a',
          fromMappingRevision: 1,
          deactivateSourceContact: false,
          toClientId: clientB,
          toMappingId: 'map-b',
          toMappingRevision: 1,
          targetClientId: clientB,
          targetMappingId: 'map-b',
          owner: { clientId: clientB, mappingId: 'map-b', matchedCriteria: EMPTY_MATCHED_CRITERIA },
          priorOwner: {
            linkId: 'link-tx-keep',
            contactNameId: 'contact-transfer-keep',
            clientId: clientA,
            entraTenantId: 'entra-dir-1',
            entraObjectId: 'obj-tx-keep',
            isActive: true,
            linkStatus: 'active',
          },
          user: makeSyncUser('tx-keep'),
        },
      ],
      departureTransitions: [
        {
          kind: 'departure',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-dep' },
          departureReason: 'disabled',
          targetClientId: clientA,
          targetMappingId: 'map-a',
          targetMappingRevision: 1,
          priorOwner: {
            linkId: 'link-dep',
            contactNameId: 'contact-dep',
            clientId: clientA,
            entraTenantId: 'entra-dir-1',
            entraObjectId: 'obj-dep',
            isActive: true,
            linkStatus: 'active',
          },
          user: makeSyncUser('dep'),
        },
      ],
      exclusionTransitions: [
        // Policy-driven deactivation -> reports withdraw_invitation
        {
          kind: 'exclusion',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-excl-deact' },
          targetClientId: clientA,
          targetMappingId: 'map-a',
          targetMappingRevision: 1,
          priorOwner: {
            linkId: 'link-excl-deact',
            contactNameId: 'contact-excl-deact',
            clientId: clientA,
            entraTenantId: 'entra-dir-1',
            entraObjectId: 'obj-excl-deact',
            isActive: true,
            linkStatus: 'active',
          },
          unassignedReason: 'no_matching_rule',
          exclusionReason: 'no_matching_rule',
          priorMappingDeactivatePolicy: true,
          deactivateExcludedContacts: true,
          user: makeSyncUser('excl-deact'),
        },
        // Retained exclusion -> MUST NOT report revocation
        {
          kind: 'exclusion',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-excl-retain' },
          targetClientId: clientA,
          targetMappingId: 'map-a',
          targetMappingRevision: 1,
          priorOwner: {
            linkId: 'link-excl-retain',
            contactNameId: 'contact-transfer-deact', // even if contact holds an active seat!
            clientId: clientA,
            entraTenantId: 'entra-dir-1',
            entraObjectId: 'obj-excl-retain',
            isActive: true,
            linkStatus: 'active',
          },
          unassignedReason: 'no_matching_rule',
          exclusionReason: 'no_matching_rule',
          priorMappingDeactivatePolicy: false,
          deactivateExcludedContacts: false,
          user: makeSyncUser('excl-retain'),
        },
      ],
    });

    expect(result.coManagedSeatConsequences).toMatchObject({
      withdrawInvitationCount: 2,
      revokeSeatCount: 2,
      total: 4,
    });
    expect(
      result.coManagedSeatConsequences?.items.map((item) => ({
        entraObjectId: item.entraObjectId,
        action: item.action,
        transitionKind: item.transitionKind,
        reason: item.reason,
      }))
    ).toEqual([
      {
        entraObjectId: 'obj-tx-deact',
        action: 'revoke_seat',
        transitionKind: 'transfer',
        reason: 'transferred_out',
      },
      {
        entraObjectId: 'obj-tx-keep',
        action: 'withdraw_invitation',
        transitionKind: 'transfer',
        reason: 'transferred_out',
      },
      {
        entraObjectId: 'obj-dep',
        action: 'revoke_seat',
        transitionKind: 'departure',
        reason: 'disabled_upstream',
      },
      {
        entraObjectId: 'obj-excl-deact',
        action: 'withdraw_invitation',
        transitionKind: 'exclusion',
        reason: 'excluded_by_filter',
      },
    ]);

    // Transfer with deactivateSourceContact: false did NOT increment inactivated, yet surfaced consequence on preview
    expect(result.counters.inactivated).toBe(4); // tx-deact + tx-plain + dep + excl-deact (NOT tx-keep!)
    const txKeepPreview = result.preview?.find((p) => p.entraObjectId === 'obj-tx-keep');
    expect(txKeepPreview).toEqual({
      bucket: 'no_change',
      reason: 'transferred_out',
      entraObjectId: 'obj-tx-keep',
      displayName: 'User tx-keep',
      email: 'tx-keep@contoso.test',
      userPrincipalName: 'tx-keep@contoso.test',
      coManagedSeatConsequences: ['withdraw_invitation'],
    });

    // Plain transfer with no seat omits optional coManagedSeatConsequences property completely
    const txPlainPreview = result.preview?.find((p) => p.entraObjectId === 'obj-tx-plain');
    expect(txPlainPreview).toBeDefined();
    expect('coManagedSeatConsequences' in txPlainPreview!).toBe(false);

    // Join, return, and transfer-in omit coManagedSeatConsequences completely
    for (const id of ['obj-join-user', 'obj-return', 'obj-tx-in']) {
      const item = result.preview?.find((p) => p.entraObjectId === id);
      expect(item).toBeDefined();
      expect('coManagedSeatConsequences' in item!).toBe(false);
    }
  });

  it('suppresses exclusion co-managed consequences when everyUserExcluded safety brake triggers', async () => {
    dryRunMocks.selectDeactivatableExcludedEntraIdentitiesMock.mockResolvedValueOnce([
      {
        identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-brake' },
        linkedContactCount: 1,
        contactNameIds: ['contact-brake'],
      },
    ]);
    dryRunMocks.previewLiveCoManagedSeatAssignmentsForContactsMock.mockResolvedValue(
      new Map([
        [
          'contact-brake',
          [
            {
              assignmentId: 'asgn-brake',
              arrangementId: 'arr-1',
              clientId: 'client-a',
              contactId: 'contact-brake',
              state: 'active',
              userId: 'usr-brake',
              invitationId: 'inv-brake',
            },
          ],
        ],
      ])
    );

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId: 'tenant-brake',
      clientId: 'client-a',
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      enabledSourceUserCount: 5,
      directoryEligibleUserCount: 0,
      exclusionTransitions: [
        {
          kind: 'exclusion',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-brake' },
          targetClientId: 'client-a',
          targetMappingId: 'map-a',
          targetMappingRevision: 1,
          priorOwner: {
            linkId: 'link-brake',
            contactNameId: 'contact-brake',
            clientId: 'client-a',
            entraTenantId: 'entra-dir-1',
            entraObjectId: 'obj-brake',
            isActive: true,
            linkStatus: 'active',
          },
          unassignedReason: 'no_matching_rule',
          exclusionReason: 'no_matching_rule',
          priorMappingDeactivatePolicy: true,
          deactivateExcludedContacts: true,
          user: makeSyncUser('brake'),
        },
      ],
    });

    expect(result.warnings).toContain(
      'Excluded contacts were left active because the filter excludes every enabled user and linked contacts exist.'
    );
    expect(result.coManagedSeatConsequences).toEqual({
      withdrawInvitationCount: 0,
      revokeSeatCount: 0,
      total: 0,
      items: [],
    });
  });

  it('reports outgoing transfer seat consequence as no_change/transferred_out even if selectLinkedEntraIdentities skips a deactivating outgoing identity', async () => {
    const clientA = 'client-a';
    const clientB = 'client-b';

    // Simulate selectLinkedEntraIdentities skipping obj-skipped-seat (e.g. inactive contact row)
    // while real executeEntraContactTransferWithDb will still transfer and revoke the live seat.
    dryRunMocks.selectLinkedEntraIdentitiesMock.mockResolvedValueOnce([]);
    dryRunMocks.previewLiveCoManagedSeatAssignmentsForContactsMock.mockResolvedValueOnce(
      new Map([
        [
          'contact-skipped-seat',
          [
            {
              assignmentId: 'asgn-skipped',
              arrangementId: 'arr-a',
              clientId: clientA,
              contactId: 'contact-skipped-seat',
              state: 'active',
              userId: 'usr-skipped',
              invitationId: 'inv-skipped',
            },
          ],
        ],
      ])
    );

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId: 'tenant-skip-parity',
      clientId: clientA,
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      transfersOut: [
        {
          kind: 'transfer',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-skipped-seat' },
          fromClientId: clientA,
          fromContactNameId: 'contact-skipped-seat',
          fromLinkId: 'link-skipped-seat',
          fromMappingId: 'map-a',
          fromMappingRevision: 1,
          deactivateSourceContact: true,
          toClientId: clientB,
          toMappingId: 'map-b',
          toMappingRevision: 1,
          targetClientId: clientB,
          targetMappingId: 'map-b',
          owner: { clientId: clientB, mappingId: 'map-b', matchedCriteria: EMPTY_MATCHED_CRITERIA },
          priorOwner: {
            linkId: 'link-skipped-seat',
            contactNameId: 'contact-skipped-seat',
            clientId: clientA,
            entraTenantId: 'entra-dir-1',
            entraObjectId: 'obj-skipped-seat',
            isActive: true,
            linkStatus: 'active',
          },
          user: makeSyncUser('skipped-seat'),
        },
        // Outgoing transfer with no seat also skipped -> should NOT emit a spurious preview item
        {
          kind: 'transfer',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-skipped-noseat' },
          fromClientId: clientA,
          fromContactNameId: 'contact-skipped-noseat',
          fromLinkId: 'link-skipped-noseat',
          fromMappingId: 'map-a',
          fromMappingRevision: 1,
          deactivateSourceContact: true,
          toClientId: clientB,
          toMappingId: 'map-b',
          toMappingRevision: 1,
          targetClientId: clientB,
          targetMappingId: 'map-b',
          owner: { clientId: clientB, mappingId: 'map-b', matchedCriteria: EMPTY_MATCHED_CRITERIA },
          priorOwner: {
            linkId: 'link-skipped-noseat',
            contactNameId: 'contact-skipped-noseat',
            clientId: clientA,
            entraTenantId: 'entra-dir-1',
            entraObjectId: 'obj-skipped-noseat',
            isActive: true,
            linkStatus: 'active',
          },
          user: makeSyncUser('skipped-noseat'),
        },
      ],
    });

    expect(result.coManagedSeatConsequences).toMatchObject({
      withdrawInvitationCount: 0,
      revokeSeatCount: 1,
      total: 1,
      items: [
        expect.objectContaining({
          entraObjectId: 'obj-skipped-seat',
          action: 'revoke_seat',
          transitionKind: 'transfer',
          reason: 'transferred_out',
        }),
      ],
    });
    expect(result.preview).toEqual([
      {
        bucket: 'no_change',
        reason: 'transferred_out',
        entraObjectId: 'obj-skipped-seat',
        displayName: 'User skipped-seat',
        email: 'skipped-seat@contoso.test',
        userPrincipalName: 'skipped-seat@contoso.test',
        coManagedSeatConsequences: ['revoke_seat'],
      },
    ]);
  });

  it('forwards effectRegistry and syncRunId to legacy disableHandler calls on dryRun: false', async () => {
    const customRegistry = new EntraTransitionEffectRegistry();
    dryRunMocks.markDisabledEntraUsersInactiveMock.mockResolvedValueOnce(1);
    dryRunMocks.markDeletedEntraUsersInactiveMock.mockResolvedValueOnce(1);
    dryRunMocks.markExcludedEntraUsersInactiveMock.mockResolvedValueOnce(1);
    dryRunMocks.selectDeactivatableExcludedEntraIdentitiesMock.mockResolvedValueOnce([
      {
        identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-legacy-excl' },
        linkedContactCount: 1,
        contactNameIds: ['contact-legacy-excl'],
      },
    ]);

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    await executeEntraSync({
      tenantId: 'tenant-legacy-fwd',
      clientId: 'client-a',
      managedTenantId: 'mt-1',
      dryRun: false,
      users: [],
      enabledSourceUserCount: 5,
      directoryEligibleUserCount: 4,
      deactivateExcludedContacts: true,
      effectRegistry: customRegistry,
      syncRunId: 'run-legacy-123',
      disabledIdentities: [{ entraTenantId: 'entra-dir-1', entraObjectId: 'obj-legacy-dis' }],
      deletedIdentities: [{ entraTenantId: 'entra-dir-1', entraObjectId: 'obj-legacy-del' }],
      excludedIdentities: [
        {
          entraTenantId: 'entra-dir-1',
          entraObjectId: 'obj-legacy-excl',
          reason: 'no_matching_rule',
        },
      ],
    });

    expect(dryRunMocks.markDisabledEntraUsersInactiveMock).toHaveBeenCalledWith(
      'tenant-legacy-fwd',
      'client-a',
      [{ entraTenantId: 'entra-dir-1', entraObjectId: 'obj-legacy-dis' }],
      expect.objectContaining({
        effectRegistry: customRegistry,
        syncRunId: 'run-legacy-123',
      })
    );
    expect(dryRunMocks.markDeletedEntraUsersInactiveMock).toHaveBeenCalledWith(
      'tenant-legacy-fwd',
      'client-a',
      [{ entraTenantId: 'entra-dir-1', entraObjectId: 'obj-legacy-del' }],
      expect.objectContaining({
        effectRegistry: customRegistry,
        syncRunId: 'run-legacy-123',
      })
    );
    expect(dryRunMocks.markExcludedEntraUsersInactiveMock).toHaveBeenCalledWith(
      'tenant-legacy-fwd',
      'client-a',
      [
        {
          entraTenantId: 'entra-dir-1',
          entraObjectId: 'obj-legacy-excl',
          reason: 'no_matching_rule',
        },
      ],
      expect.objectContaining({
        effectRegistry: customRegistry,
        syncRunId: 'run-legacy-123',
      })
    );
  });

  it('forwards email, userPrincipalName, and displayName to legacy disableHandler calls on dryRun: false and includes disabledIdentities/deletedIdentities in legacyPreviewCandidates on dryRun: true', async () => {
    const disabledIdentity = {
      entraTenantId: 'entra-dir-1',
      entraObjectId: 'obj-legacy-dis-rich',
      email: 'dis.rich@contoso.test',
      userPrincipalName: 'dis.rich@contoso.test',
      displayName: 'Disabled Rich',
    };
    const deletedIdentity = {
      entraTenantId: 'entra-dir-1',
      entraObjectId: 'obj-legacy-del-rich',
      email: 'del.rich@contoso.test',
      userPrincipalName: 'del.rich@contoso.test',
      displayName: 'Deleted Rich',
    };

    // 1. Dry-run parity: disabledIdentities & deletedIdentities push departure candidates into legacyPreviewCandidates
    dryRunMocks.selectLinkedEntraIdentitiesMock
      .mockResolvedValueOnce([
        {
          identity: disabledIdentity,
          linkedContactCount: 1,
          contactNameIds: ['contact-dis-rich'],
        },
      ])
      .mockResolvedValueOnce([
        {
          identity: deletedIdentity,
          linkedContactCount: 1,
          contactNameIds: ['contact-del-rich'],
        },
      ]);
    dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock.mockResolvedValueOnce({
      count: 2,
      items: [
        {
          triggerKind: 'departure',
          entraObjectId: 'obj-legacy-dis-rich',
          displayName: 'Disabled Rich',
          email: 'dis.rich@contoso.test',
          userPrincipalName: 'dis.rich@contoso.test',
          clientId: 'client-a',
          clientName: 'Client Alpha',
          arrangementId: 'arr-a',
          assignmentId: 'asgn-dis-rich',
          assignmentState: 'active',
          matchedEmail: 'dis.rich@contoso.test',
          matchedSignal: 'user_email',
        },
        {
          triggerKind: 'departure',
          entraObjectId: 'obj-legacy-del-rich',
          displayName: 'Deleted Rich',
          email: 'del.rich@contoso.test',
          userPrincipalName: 'del.rich@contoso.test',
          clientId: 'client-a',
          clientName: 'Client Alpha',
          arrangementId: 'arr-a',
          assignmentId: 'asgn-del-rich',
          assignmentState: 'invited',
          matchedEmail: 'del.rich@contoso.test',
          matchedSignal: 'invitation_email',
        },
      ],
    });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const dryResult = await executeEntraSync({
      tenantId: 'tenant-legacy-rich',
      clientId: 'client-a',
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      disabledIdentities: [disabledIdentity],
      deletedIdentities: [deletedIdentity],
    });

    expect(dryRunMocks.markDisabledEntraUsersInactiveMock).not.toHaveBeenCalled();
    expect(dryRunMocks.markDeletedEntraUsersInactiveMock).not.toHaveBeenCalled();
    expect(
      dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock
    ).toHaveBeenCalledWith('tenant-legacy-rich', [
      {
        triggerKind: 'departure',
        entraObjectId: 'obj-legacy-dis-rich',
        displayName: 'Disabled Rich',
        email: 'dis.rich@contoso.test',
        userPrincipalName: 'dis.rich@contoso.test',
        clientIds: ['client-a'],
        contactNameIds: ['contact-dis-rich'],
      },
      {
        triggerKind: 'departure',
        entraObjectId: 'obj-legacy-del-rich',
        displayName: 'Deleted Rich',
        email: 'del.rich@contoso.test',
        userPrincipalName: 'del.rich@contoso.test',
        clientIds: ['client-a'],
        contactNameIds: ['contact-del-rich'],
      },
    ]);
    expect(dryResult.legacyCoManagedSeatReviews?.count).toBe(2);

    // 2. Live run: forwards email, userPrincipalName, and displayName to both disableHandler calls
    dryRunMocks.markDisabledEntraUsersInactiveMock.mockResolvedValueOnce(1);
    dryRunMocks.markDeletedEntraUsersInactiveMock.mockResolvedValueOnce(1);

    await executeEntraSync({
      tenantId: 'tenant-legacy-rich',
      clientId: 'client-a',
      managedTenantId: 'mt-1',
      dryRun: false,
      users: [],
      disabledIdentities: [disabledIdentity],
      deletedIdentities: [deletedIdentity],
    });

    expect(dryRunMocks.markDisabledEntraUsersInactiveMock).toHaveBeenCalledWith(
      'tenant-legacy-rich',
      'client-a',
      [disabledIdentity],
      expect.any(Object)
    );
    expect(dryRunMocks.markDeletedEntraUsersInactiveMock).toHaveBeenCalledWith(
      'tenant-legacy-rich',
      'client-a',
      [deletedIdentity],
      expect.any(Object)
    );
  });

  it('S12 (F038): dry-run surfaces unlinked departing identities for legacy seat review across planned and legacy paths while excluding linked shared mailboxes and keeping inactivated count at 0', async () => {
    dryRunMocks.selectLinkedEntraIdentitiesMock.mockReset();
    dryRunMocks.excludeSharedMailboxEntraIdentitiesMock.mockReset();
    dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock.mockReset();

    const unlinkedDisabledUser: EntraSyncUser = {
      entraTenantId: 'dir-single',
      entraObjectId: 'obj-unlinked-dis',
      displayName: 'Unlinked Departed',
      email: 'unlinked.dis@single.test',
      userPrincipalName: 'unlinked.dis@single.test',
      givenName: 'Unlinked',
      surname: 'Departed',
      accountEnabled: false,
      jobTitle: null,
      mobilePhone: null,
      businessPhones: [],
      raw: {},
    };
    const sharedMailboxUser: EntraSyncUser = {
      entraTenantId: 'dir-single',
      entraObjectId: 'obj-shared-mbx',
      displayName: 'Shared Mailbox',
      email: 'shared@single.test',
      userPrincipalName: 'shared@single.test',
      givenName: 'Shared',
      surname: 'Mailbox',
      accountEnabled: false,
      jobTitle: null,
      mobilePhone: null,
      businessPhones: [],
      raw: {},
    };

    // Planned departureTransitions dry-run: neither identity returned by selectLinkedEntraIdentities,
    // and obj-shared-mbx is filtered out by excludeSharedMailboxEntraIdentities.
    dryRunMocks.selectLinkedEntraIdentitiesMock.mockResolvedValueOnce([]);
    dryRunMocks.excludeSharedMailboxEntraIdentitiesMock.mockImplementationOnce(
      async (_tenantId: string, _clientId: string, refs: Array<{ entraObjectId: string }>) =>
        refs.filter((ref) => ref.entraObjectId !== 'obj-shared-mbx')
    );
    dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock.mockResolvedValueOnce({
      count: 1,
      items: [
        {
          action: 'manual_review_legacy_seat',
          assignmentId: 'asgn-unlinked-1',
          arrangementId: 'arr-single',
          clientId: 'client-single',
          currentState: 'active',
          triggerKind: 'departure',
          matchedEmail: 'unlinked.dis@single.test',
          matchedSignal: 'user_email',
          entraObjectId: 'obj-unlinked-dis',
          displayName: 'Unlinked Departed',
          email: 'unlinked.dis@single.test',
          userPrincipalName: 'unlinked.dis@single.test',
        },
      ],
    });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const plannedDry = await executeEntraSync({
      tenantId: 'tenant-single',
      clientId: 'client-single',
      managedTenantId: 'mt-single',
      dryRun: true,
      users: [],
      departureTransitions: [
        {
          kind: 'departure',
          identity: { entraTenantId: 'dir-single', entraObjectId: 'obj-unlinked-dis' },
          departureReason: 'disabled',
          targetClientId: 'client-single',
          targetMappingId: 'map-single',
          targetMappingRevision: 1,
          priorOwner: null,
          user: unlinkedDisabledUser,
        },
        {
          kind: 'departure',
          identity: { entraTenantId: 'dir-single', entraObjectId: 'obj-shared-mbx' },
          departureReason: 'disabled',
          targetClientId: 'client-single',
          targetMappingId: 'map-single',
          targetMappingRevision: 1,
          priorOwner: null,
          user: sharedMailboxUser,
        },
      ],
    });

    expect(plannedDry.counters.inactivated).toBe(0);
    expect(plannedDry.preview).toEqual([]);
    expect(plannedDry.legacyCoManagedSeatReviews?.count).toBe(1);
    expect(
      dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock
    ).toHaveBeenCalledWith('tenant-single', [
      {
        triggerKind: 'departure',
        entraObjectId: 'obj-unlinked-dis',
        displayName: 'Unlinked Departed',
        email: 'unlinked.dis@single.test',
        userPrincipalName: 'unlinked.dis@single.test',
        clientIds: ['client-single'],
        contactNameIds: [],
      },
    ]);

    // Legacy disabledIdentities + deletedIdentities dry-run with zero linked contacts
    dryRunMocks.selectLinkedEntraIdentitiesMock.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    dryRunMocks.excludeSharedMailboxEntraIdentitiesMock.mockImplementation(
      async (_tenantId: string, _clientId: string, refs: unknown[]) => refs
    );
    dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock.mockResolvedValueOnce({
      count: 2,
      items: [],
    });

    const legacyDry = await executeEntraSync({
      tenantId: 'tenant-single',
      clientId: 'client-single',
      managedTenantId: 'mt-single',
      dryRun: true,
      users: [],
      disabledIdentities: [
        {
          entraTenantId: 'dir-single',
          entraObjectId: 'obj-leg-dis-unlinked',
          displayName: 'Legacy Unlinked Dis',
          email: 'leg.dis@single.test',
          userPrincipalName: 'leg.dis@single.test',
        },
      ],
      deletedIdentities: [
        {
          entraTenantId: 'dir-single',
          entraObjectId: 'obj-leg-del-unlinked',
          displayName: 'Legacy Unlinked Del',
          email: 'leg.del@single.test',
          userPrincipalName: 'leg.del@single.test',
        },
      ],
    });

    expect(legacyDry.counters.inactivated).toBe(0);
    expect(legacyDry.preview).toEqual([]);
    expect(
      dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock
    ).toHaveBeenLastCalledWith('tenant-single', [
      {
        triggerKind: 'departure',
        entraObjectId: 'obj-leg-dis-unlinked',
        displayName: 'Legacy Unlinked Dis',
        email: 'leg.dis@single.test',
        userPrincipalName: 'leg.dis@single.test',
        clientIds: ['client-single'],
        contactNameIds: [],
      },
      {
        triggerKind: 'departure',
        entraObjectId: 'obj-leg-del-unlinked',
        displayName: 'Legacy Unlinked Del',
        email: 'leg.del@single.test',
        userPrincipalName: 'leg.del@single.test',
        clientIds: ['client-single'],
        contactNameIds: [],
      },
    ]);
  });

  it('deduplicates repeated transfersOut entries (both deactivateSourceContact true and false) without duplicate preview rows or double-counted coManagedSeatConsequences', async () => {
    const clientA = 'client-a';
    const clientB = 'client-b';

    const keepAssignment: LiveCoManagedSeatAssignmentForContact = {
      assignmentId: 'asgn-dup-keep',
      arrangementId: 'arr-a',
      clientId: clientA,
      contactId: 'contact-dup-keep',
      state: 'invited',
      userId: null,
      invitationId: 'inv-dup-keep',
    };
    const deactAssignment: LiveCoManagedSeatAssignmentForContact = {
      assignmentId: 'asgn-dup-deact',
      arrangementId: 'arr-a',
      clientId: clientA,
      contactId: 'contact-dup-deact',
      state: 'active',
      userId: 'usr-dup-deact',
      invitationId: 'inv-dup-deact',
    };

    dryRunMocks.previewLiveCoManagedSeatAssignmentsForContactsMock.mockResolvedValueOnce(
      new Map([
        [keepAssignment.contactId, [keepAssignment]],
        [deactAssignment.contactId, [deactAssignment]],
      ])
    );
    dryRunMocks.selectLinkedEntraIdentitiesMock.mockImplementationOnce(
      async (_t: string, _c: string, refs: Array<{ entraObjectId: string }>) =>
        refs.map((ref) => ({
          identity: ref,
          linkedContactCount: 1,
          contactNameIds: ['contact-dup-deact'],
        }))
    );

    const makeOutTransfer = (seed: string, contactId: string, deactivateSourceContact: boolean) => ({
      kind: 'transfer' as const,
      identity: { entraTenantId: 'entra-dir-1', entraObjectId: `obj-${seed}` },
      fromClientId: clientA,
      fromContactNameId: contactId,
      fromLinkId: `link-${seed}`,
      fromMappingId: 'map-a',
      fromMappingRevision: 1,
      deactivateSourceContact,
      toClientId: clientB,
      toMappingId: 'map-b',
      toMappingRevision: 1,
      targetClientId: clientB,
      targetMappingId: 'map-b',
      owner: { clientId: clientB, mappingId: 'map-b', matchedCriteria: EMPTY_MATCHED_CRITERIA },
      priorOwner: {
        linkId: `link-${seed}`,
        contactNameId: contactId,
        clientId: clientA,
        entraTenantId: 'entra-dir-1',
        entraObjectId: `obj-${seed}`,
        isActive: true,
        linkStatus: 'active' as const,
      },
      user: makeSyncUser(seed),
    });

    const keepTx = makeOutTransfer('dup-keep', 'contact-dup-keep', false);
    const deactTx = makeOutTransfer('dup-deact', 'contact-dup-deact', true);

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId: 'tenant-dedupe-out',
      clientId: clientA,
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      // Intentionally duplicate both outgoing transfers (mixed casing too)
      transfersOut: [
        keepTx,
        {
          ...keepTx,
          identity: { entraTenantId: 'ENTRA-DIR-1', entraObjectId: 'OBJ-DUP-KEEP' },
        },
        deactTx,
        {
          ...deactTx,
          identity: { entraTenantId: 'ENTRA-DIR-1', entraObjectId: 'OBJ-DUP-DEACT' },
        },
      ],
    });

    expect(dryRunMocks.previewEntraContactTransferDestinationMock).toHaveBeenCalledTimes(2);
    expect(result.counters.inactivated).toBe(1);
    expect(result.preview).toHaveLength(2);
    expect(result.preview?.filter((p) => p.entraObjectId === 'obj-dup-keep')).toHaveLength(1);
    expect(result.preview?.filter((p) => p.entraObjectId === 'obj-dup-deact')).toHaveLength(1);
    expect(result.coManagedSeatConsequences).toMatchObject({
      withdrawInvitationCount: 1,
      revokeSeatCount: 1,
      total: 2,
    });
  });

  it('suppresses mark_inactive, inactivated count, and coManagedSeatConsequences for outgoing transfers whose destination is ambiguous (needs_decision)', async () => {
    const clientA = 'client-a';
    const clientB = 'client-b';

    dryRunMocks.previewEntraContactTransferDestinationMock.mockResolvedValue({
      bucket: 'needs_decision',
      willReactivate: false,
    });
    dryRunMocks.previewLiveCoManagedSeatAssignmentsForContactsMock.mockResolvedValue(
      new Map([
        [
          'contact-ambig-deact',
          [
            {
              assignmentId: 'asgn-ambig-1',
              arrangementId: 'arr-a',
              clientId: clientA,
              contactId: 'contact-ambig-deact',
              state: 'active',
              userId: 'usr-ambig-1',
              invitationId: 'inv-ambig-1',
            },
          ],
        ],
        [
          'contact-ambig-keep',
          [
            {
              assignmentId: 'asgn-ambig-2',
              arrangementId: 'arr-a',
              clientId: clientA,
              contactId: 'contact-ambig-keep',
              state: 'invited',
              userId: null,
              invitationId: 'inv-ambig-2',
            },
          ],
        ],
      ])
    );

    const makeAmbigOut = (seed: string, contactId: string, deactivateSourceContact: boolean) => ({
      kind: 'transfer' as const,
      identity: { entraTenantId: 'entra-dir-1', entraObjectId: `obj-${seed}` },
      fromClientId: clientA,
      fromContactNameId: contactId,
      fromLinkId: `link-${seed}`,
      fromMappingId: 'map-a',
      fromMappingRevision: 1,
      deactivateSourceContact,
      toClientId: clientB,
      toMappingId: 'map-b',
      toMappingRevision: 1,
      targetClientId: clientB,
      targetMappingId: 'map-b',
      owner: { clientId: clientB, mappingId: 'map-b', matchedCriteria: EMPTY_MATCHED_CRITERIA },
      priorOwner: {
        linkId: `link-${seed}`,
        contactNameId: contactId,
        clientId: clientA,
        entraTenantId: 'entra-dir-1',
        entraObjectId: `obj-${seed}`,
        isActive: true,
        linkStatus: 'active' as const,
      },
      user: makeSyncUser(seed),
    });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId: 'tenant-ambig-out',
      clientId: clientA,
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      transfersOut: [
        makeAmbigOut('ambig-deact', 'contact-ambig-deact', true),
        makeAmbigOut('ambig-keep', 'contact-ambig-keep', false),
      ],
    });

    expect(dryRunMocks.selectLinkedEntraIdentitiesMock).not.toHaveBeenCalled();
    expect(dryRunMocks.previewLiveCoManagedSeatAssignmentsForContactsMock).not.toHaveBeenCalled();
    expect(result.counters.inactivated).toBe(0);
    expect(result.counters.ambiguous).toBe(2);
    expect(result.coManagedSeatConsequences).toEqual({
      withdrawInvitationCount: 0,
      revokeSeatCount: 0,
      total: 0,
      items: [],
    });
    expect(result.preview).toHaveLength(2);
    for (const item of result.preview ?? []) {
      expect(item.bucket).toBe('needs_decision');
      expect('coManagedSeatConsequences' in item).toBe(false);
    }
  });

  it('reports source-client co-managed revocation/withdrawal consequences on destination-scoped transfersIn dry runs, deduplicates repeats, and suppresses consequences when destination is ambiguous', async () => {
    const tenantId = 'tenant-dest-preview';
    const clientA = 'client-a';
    const clientB = 'client-b';

    const invitedFromA: LiveCoManagedSeatAssignmentForContact = {
      assignmentId: 'asgn-in-inv',
      arrangementId: 'arr-a',
      clientId: clientA,
      contactId: 'contact-a-inv',
      state: 'invited',
      userId: null,
      invitationId: 'inv-in-1',
    };
    const activeFromA: LiveCoManagedSeatAssignmentForContact = {
      assignmentId: 'asgn-in-act',
      arrangementId: 'arr-a',
      clientId: clientA,
      contactId: 'contact-a-act',
      state: 'active',
      userId: 'usr-in-act',
      invitationId: 'inv-in-2',
    };
    const ambigFromA: LiveCoManagedSeatAssignmentForContact = {
      assignmentId: 'asgn-in-ambig',
      arrangementId: 'arr-a',
      clientId: clientA,
      contactId: 'contact-a-ambig',
      state: 'active',
      userId: 'usr-in-ambig',
      invitationId: 'inv-in-3',
    };

    dryRunMocks.previewEntraContactTransferDestinationMock.mockImplementation(
      async ({ user }: { user: EntraSyncUser }) => {
        if (user.entraObjectId === 'obj-in-ambig') {
          return { bucket: 'needs_decision', willReactivate: false };
        }
        return { bucket: 'create', willReactivate: false };
      }
    );

    const byContact = new Map<string, LiveCoManagedSeatAssignmentForContact[]>([
      [invitedFromA.contactId, [invitedFromA]],
      [activeFromA.contactId, [activeFromA]],
      [ambigFromA.contactId, [ambigFromA]],
    ]);
    dryRunMocks.previewLiveCoManagedSeatAssignmentsForContactsMock.mockImplementation(
      async (_t: string, c: string, contactIds: readonly string[]) => {
        expect(c).toBe(clientA);
        const subset = new Map<string, LiveCoManagedSeatAssignmentForContact[]>();
        for (const id of contactIds) {
          const found = byContact.get(id);
          if (found) subset.set(id, found);
        }
        return subset;
      }
    );

    const makeInTransfer = (seed: string, fromContactId: string) => ({
      kind: 'transfer' as const,
      identity: { entraTenantId: 'entra-dir-1', entraObjectId: `obj-${seed}` },
      fromClientId: clientA,
      fromContactNameId: fromContactId,
      fromLinkId: `link-${seed}`,
      fromMappingId: 'map-a',
      fromMappingRevision: 1,
      deactivateSourceContact: false,
      toClientId: clientB,
      toMappingId: 'map-b',
      toMappingRevision: 1,
      targetClientId: clientB,
      targetMappingId: 'map-b',
      owner: { clientId: clientB, mappingId: 'map-b', matchedCriteria: EMPTY_MATCHED_CRITERIA },
      priorOwner: {
        linkId: `link-${seed}`,
        contactNameId: fromContactId,
        clientId: clientA,
        entraTenantId: 'entra-dir-1',
        entraObjectId: `obj-${seed}`,
        isActive: true,
        linkStatus: 'active' as const,
      },
      user: makeSyncUser(seed),
    });

    const invTransfer = makeInTransfer('in-inv', 'contact-a-inv');
    const actTransfer = makeInTransfer('in-act', 'contact-a-act');
    const ambigTransfer = makeInTransfer('in-ambig', 'contact-a-ambig');

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');
    const result = await executeEntraSync({
      tenantId,
      clientId: clientB,
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      transfersOut: [],
      transfersIn: [
        invTransfer,
        // Duplicate of invTransfer should be deduplicated
        { ...invTransfer, identity: { entraTenantId: 'ENTRA-DIR-1', entraObjectId: 'OBJ-IN-INV' } },
        actTransfer,
        ambigTransfer,
      ],
    });

    expect(result.counters.created).toBe(2);
    expect(result.counters.ambiguous).toBe(1);
    expect(result.coManagedSeatConsequences).toMatchObject({
      withdrawInvitationCount: 1,
      revokeSeatCount: 1,
      total: 2,
      items: [
        expect.objectContaining({
          action: 'withdraw_invitation',
          assignmentId: 'asgn-in-inv',
          clientId: clientA,
          contactNameId: 'contact-a-inv',
          transitionKind: 'transfer',
          reason: 'transferred_out',
          entraObjectId: 'obj-in-inv',
        }),
        expect.objectContaining({
          action: 'revoke_seat',
          assignmentId: 'asgn-in-act',
          clientId: clientA,
          contactNameId: 'contact-a-act',
          transitionKind: 'transfer',
          reason: 'transferred_out',
          entraObjectId: 'obj-in-act',
        }),
      ],
    });

    const invPreview = result.preview?.find((p) => p.entraObjectId === 'obj-in-inv');
    expect(invPreview).toMatchObject({
      bucket: 'create',
      coManagedSeatConsequences: ['withdraw_invitation'],
    });
    const actPreview = result.preview?.find((p) => p.entraObjectId === 'obj-in-act');
    expect(actPreview).toMatchObject({
      bucket: 'create',
      coManagedSeatConsequences: ['revoke_seat'],
    });
    const ambigPreview = result.preview?.find((p) => p.entraObjectId === 'obj-in-ambig');
    expect(ambigPreview).toBeDefined();
    expect(ambigPreview?.bucket).toBe('needs_decision');
    expect('coManagedSeatConsequences' in ambigPreview!).toBe(false);
  });

  it('Turn-2 Defect 1: contact-authority guard is auto-registered, executes strictly plain read-only SELECTs (never FOR UPDATE/FOR SHARE), refuses transferred-away contacts, and admits manual/active/returned/retained-excluded contacts', async () => {
    expect(listCoManagedSeatContactAuthorityGuards()).toContain(
      ENTRA_CO_MANAGED_CONTACT_AUTHORITY_GUARD_NAME
    );
    const unregister = registerEntraCoManagedContactAuthorityGuard();
    expect(typeof unregister).toBe('function');

    const runGuard = async (opts: {
      activeLink?: { link_id: string } | undefined;
      latestTransition?: Record<string, unknown> | undefined;
    }) => {
      const lockAttempts: string[] = [];
      const trx = vi.fn((table: string) => {
        const chain: any = {
          where: vi.fn((arg: unknown) => {
            if (typeof arg === 'function') {
              arg({
                where: vi.fn(() => ({ orWhere: vi.fn() })),
              });
            }
            return chain;
          }),
          orderBy: vi.fn(() => chain),
          forUpdate: vi.fn(() => {
            lockAttempts.push(`${table}:forUpdate`);
            return chain;
          }),
          forShare: vi.fn(() => {
            lockAttempts.push(`${table}:forShare`);
            return chain;
          }),
          forNoKeyUpdate: vi.fn(() => {
            lockAttempts.push(`${table}:forNoKeyUpdate`);
            return chain;
          }),
          first: vi.fn(async () =>
            table === 'entra_contact_links' ? opts.activeLink : opts.latestTransition
          ),
        };
        return withTenantScope(chain);
      }) as any;

      const admitted = await hasEntraCoManagedContactAuthorityInTrx(trx, {
        sponsorTenant: 'tenant-1',
        arrangementId: 'arr-1',
        clientId: 'client-a',
        contactId: 'contact-a',
        email: 'tech@shared.test',
      });
      return { admitted, lockAttempts };
    };

    // 1. Active canonical link on client-a -> admitted, zero row locks
    const activeCase = await runGuard({ activeLink: { link_id: 'link-1' } });
    expect(activeCase).toEqual({ admitted: true, lockAttempts: [] });

    // 2. Manual contact (no link, no transitions) -> admitted, zero row locks
    const manualCase = await runGuard({ activeLink: undefined, latestTransition: undefined });
    expect(manualCase).toEqual({ admitted: true, lockAttempts: [] });

    // 3. Retained source transferred away (no active link, latest transition is transfer out of client-a) -> REFUSED
    const transferredAwayCase = await runGuard({
      activeLink: undefined,
      latestTransition: {
        transition_kind: 'transfer',
        from_client_id: 'client-a',
        from_contact_name_id: 'contact-a',
        to_client_id: 'client-b',
        to_contact_name_id: 'contact-b',
      },
    });
    expect(transferredAwayCase).toEqual({ admitted: false, lockAttempts: [] });

    // 4. Authority restored via return/transfer back to (client-a, contact-a) -> admitted
    const returnedCase = await runGuard({
      activeLink: undefined,
      latestTransition: {
        transition_kind: 'transfer',
        from_client_id: 'client-b',
        from_contact_name_id: 'contact-b',
        to_client_id: 'client-a',
        to_contact_name_id: 'contact-a',
      },
    });
    expect(returnedCase).toEqual({ admitted: true, lockAttempts: [] });

    // 5. Retained exclusion (not a transfer away) -> admitted
    const retainedExclusionCase = await runGuard({
      activeLink: undefined,
      latestTransition: {
        transition_kind: 'exclusion',
        from_client_id: 'client-a',
        from_contact_name_id: 'contact-a',
        to_client_id: null,
        to_contact_name_id: null,
      },
    });
    expect(retainedExclusionCase).toEqual({ admitted: true, lockAttempts: [] });
  });

  it('Turn-2 Defect 3: buildEntraCoManagedSeatEffectDedupeKey derives deterministic syncRunId keys for legacy replays and distinct keys across runs', () => {
    const first = buildEntraCoManagedSeatEffectDedupeKey(
      makePlanContext({
        transitionId: '11111111-1111-4111-8111-111111111111',
        transitionKind: 'departure',
        syncRunId: 'run-legacy-1',
        metadata: { legacySyncRunReplay: true },
      })
    );
    const replaySameRunDifferentTransitionId = buildEntraCoManagedSeatEffectDedupeKey(
      makePlanContext({
        transitionId: '22222222-2222-4222-8222-222222222222',
        transitionKind: 'departure',
        syncRunId: 'run-legacy-1',
        metadata: { legacySyncRunReplay: true },
      })
    );
    const freshRun = buildEntraCoManagedSeatEffectDedupeKey(
      makePlanContext({
        transitionId: '33333333-3333-4333-8333-333333333333',
        transitionKind: 'departure',
        syncRunId: 'run-legacy-2',
        metadata: { legacySyncRunReplay: true },
      })
    );

    expect(replaySameRunDifferentTransitionId).toBe(first);
    expect(first).toContain(':legacy_sync_run:run-legacy-1:departure:');
    expect(freshRun).not.toBe(first);
  });

  it('Turn-2 Defect 4: deduplicates ambiguous transfer counters across directory-wide dry-run slices while preserving single-client preflight behavior', async () => {
    const clientA = 'client-a';
    const clientB = 'client-b';

    dryRunMocks.previewEntraContactTransferDestinationMock.mockResolvedValue({
      bucket: 'needs_decision',
      willReactivate: false,
    });

    const ambigTransfer = {
      kind: 'transfer' as const,
      identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-dir-ambig' },
      fromClientId: clientA,
      fromContactNameId: 'contact-a-ambig',
      fromLinkId: 'link-dir-ambig',
      fromMappingId: 'map-a',
      fromMappingRevision: 1,
      deactivateSourceContact: true,
      toClientId: clientB,
      toMappingId: 'map-b',
      toMappingRevision: 1,
      targetClientId: clientB,
      targetMappingId: 'map-b',
      owner: { clientId: clientB, mappingId: 'map-b', matchedCriteria: EMPTY_MATCHED_CRITERIA },
      priorOwner: {
        linkId: 'link-dir-ambig',
        contactNameId: 'contact-a-ambig',
        clientId: clientA,
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'obj-dir-ambig',
        isActive: true,
        linkStatus: 'active' as const,
      },
      user: makeSyncUser('dir-ambig'),
    };

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');

    // Directory-wide dry run (both A and B in dryRunDirectoryClientIds): destination B owns ambiguous=1, source A owns ambiguous=0
    const sliceA = await executeEntraSync({
      tenantId: 'tenant-dir-dry',
      clientId: clientA,
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      transfersOut: [ambigTransfer],
      dryRunDirectoryClientIds: [clientA, clientB],
    });
    const sliceB = await executeEntraSync({
      tenantId: 'tenant-dir-dry',
      clientId: clientB,
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      transfersIn: [ambigTransfer],
      dryRunDirectoryClientIds: [clientA, clientB],
    });

    expect(sliceA.counters.ambiguous).toBe(0);
    expect(sliceA.counters.inactivated).toBe(0);
    expect(sliceA.coManagedSeatConsequences?.total).toBe(0);
    expect(sliceA.preview?.[0]?.bucket).toBe('needs_decision');
    expect(sliceB.counters.ambiguous).toBe(1);
    expect(sliceA.counters.ambiguous + sliceB.counters.ambiguous).toBe(1);

    // Single-client preflight targeting Client A alone still reports ambiguous=1 on Client A
    const standaloneA = await executeEntraSync({
      tenantId: 'tenant-dir-dry',
      clientId: clientA,
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      transfersOut: [ambigTransfer],
    });
    expect(standaloneA.counters.ambiguous).toBe(1);
    expect(standaloneA.counters.inactivated).toBe(0);
    expect(standaloneA.coManagedSeatConsequences?.total).toBe(0);
  });

  it('Turn-2 Defect 5: blocked FOREIGN_OWNER destination preview suppresses linked/created/inactivated/ambiguous counters and emits zero coManagedSeatConsequences on both transfersIn and transfersOut', async () => {
    const clientA = 'client-a';
    const clientB = 'client-b';

    dryRunMocks.previewEntraContactTransferDestinationMock.mockResolvedValue({
      bucket: 'no_change',
      willReactivate: false,
      blocked: true,
      blockedCode: 'FOREIGN_OWNER',
      message: 'Destination contact contact-b in client client-b is already actively linked to another Entra identity.',
    });

    const foreignOwnerTx = {
      kind: 'transfer' as const,
      identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-foreign-block' },
      fromClientId: clientA,
      fromContactNameId: 'contact-a-seat',
      fromLinkId: 'link-foreign-block',
      fromMappingId: 'map-a',
      fromMappingRevision: 1,
      deactivateSourceContact: true,
      toClientId: clientB,
      toMappingId: 'map-b',
      toMappingRevision: 1,
      targetClientId: clientB,
      targetMappingId: 'map-b',
      owner: { clientId: clientB, mappingId: 'map-b', matchedCriteria: EMPTY_MATCHED_CRITERIA },
      priorOwner: {
        linkId: 'link-foreign-block',
        contactNameId: 'contact-a-seat',
        clientId: clientA,
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'obj-foreign-block',
        isActive: true,
        linkStatus: 'active' as const,
      },
      user: makeSyncUser('foreign-block'),
    };

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');

    const destPreviewResult = await executeEntraSync({
      tenantId: 'tenant-foreign-prev',
      clientId: clientB,
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      transfersIn: [foreignOwnerTx],
    });
    expect(dryRunMocks.previewEntraContactTransferDestinationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-foreign-prev',
        toClientId: clientB,
        actualLinkId: 'link-foreign-block',
      })
    );
    expect(dryRunMocks.previewLiveCoManagedSeatAssignmentsForContactsMock).not.toHaveBeenCalled();
    expect(destPreviewResult.counters).toMatchObject({
      created: 0,
      linked: 0,
      updated: 0,
      inactivated: 0,
      ambiguous: 0,
      failed: 1,
    });
    expect(destPreviewResult.coManagedSeatConsequences).toEqual({
      withdrawInvitationCount: 0,
      revokeSeatCount: 0,
      total: 0,
      items: [],
    });
    expect(destPreviewResult.userIssues).toEqual([
      expect.objectContaining({
        severity: 'failure',
        stage: 'link',
        entraObjectId: 'obj-foreign-block',
      }),
    ]);
    expect(destPreviewResult.warnings?.[0]).toContain('FOREIGN_OWNER');
    expect(destPreviewResult.preview).toEqual([
      expect.objectContaining({
        bucket: 'no_change',
        entraObjectId: 'obj-foreign-block',
      }),
    ]);
    expect('coManagedSeatConsequences' in (destPreviewResult.preview?.[0] ?? {})).toBe(false);

    const sourcePreviewResult = await executeEntraSync({
      tenantId: 'tenant-foreign-prev',
      clientId: clientA,
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      transfersOut: [foreignOwnerTx],
    });
    expect(dryRunMocks.selectLinkedEntraIdentitiesMock).not.toHaveBeenCalled();
    expect(dryRunMocks.previewLiveCoManagedSeatAssignmentsForContactsMock).not.toHaveBeenCalled();
    expect(sourcePreviewResult.counters).toMatchObject({
      created: 0,
      linked: 0,
      updated: 0,
      inactivated: 0,
      ambiguous: 0,
      failed: 1,
    });
    expect(sourcePreviewResult.coManagedSeatConsequences).toEqual({
      withdrawInvitationCount: 0,
      revokeSeatCount: 0,
      total: 0,
      items: [],
    });
    expect(sourcePreviewResult.warnings?.[0]).toContain('FOREIGN_OWNER');
    expect(sourcePreviewResult.preview?.[0]?.bucket).toBe('no_change');
  });

  it('Turn-3 Gap 1(b): fail-closed boot guard recovers into real EE coManagedSeatAuthorityRegistration on retry and enforces transferred-away refusal', async () => {
    const {
      evaluateCoManagedSeatContactAuthorityGuards,
      unregisterCoManagedSeatContactAuthorityGuard,
    } = await import('@alga-psa/co-managed/seatInvitationContactAuthority');
    const {
      CoManagedSeatContactAuthorityRegistrationError,
      registerEntraCoManagedContactAuthorityAtBoot,
    } = await import('@/lib/co-managed/entraContactAuthorityBoot');

    unregisterCoManagedSeatContactAuthorityGuard(ENTRA_CO_MANAGED_CONTACT_AUTHORITY_GUARD_NAME);
    try {
      const loadRegistration = vi
        .fn()
        .mockRejectedValueOnce(new Error('initial EE import failure'))
        .mockRejectedValueOnce(new Error('transient retry failure'))
        .mockImplementationOnce(
          () => import('@ee/lib/integrations/entra/sync/coManagedSeatAuthorityRegistration')
        );
      const logError = vi.fn();

      const bootResult = await registerEntraCoManagedContactAuthorityAtBoot({
        loadRegistration,
        logError,
      });
      expect(bootResult.failClosed).toBe(true);

      const transferredAwayTrx = vi.fn((table: string) => {
        const chain: any = {
          where: vi.fn((arg: unknown) => {
            if (typeof arg === 'function') {
              arg({ where: vi.fn(() => ({ orWhere: vi.fn() })) });
            }
            return chain;
          }),
          orderBy: vi.fn(() => chain),
          first: vi.fn(async () =>
            table === 'entra_contact_links'
              ? undefined
              : {
                  transition_kind: 'transfer',
                  from_client_id: 'client-a',
                  from_contact_name_id: 'contact-a',
                  to_client_id: 'client-b',
                  to_contact_name_id: 'contact-b',
                }
          ),
        };
        return withTenantScope(chain);
      }) as any;

      const ctx = {
        sponsorTenant: 'tenant-1',
        arrangementId: 'arr-1',
        clientId: 'client-a',
        contactId: 'contact-a',
        email: 'tech@shared.test',
      };

      // While retry still fails, evaluation MUST fail closed (never silently return true)
      await expect(
        evaluateCoManagedSeatContactAuthorityGuards(transferredAwayTrx, ctx)
      ).rejects.toBeInstanceOf(CoManagedSeatContactAuthorityRegistrationError);

      // Next retry loads the real EE registration module -> installs real guard -> refuses transferred-away contact!
      await expect(
        evaluateCoManagedSeatContactAuthorityGuards(transferredAwayTrx, ctx)
      ).resolves.toBe(false);
    } finally {
      registerEntraCoManagedContactAuthorityGuard();
    }
  });

  it('S12 audit fix #1: dry-run departures skip foreign-owned identities across departureTransitions, disabledIdentities, and deletedIdentities', async () => {
    dryRunMocks.selectLinkedEntraIdentitiesMock.mockReset().mockResolvedValue([]);
    dryRunMocks.excludeForeignOwnedEntraIdentitiesMock.mockReset().mockImplementation(
      async (_tenantId: string, _clientId: string, refs: Array<{ entraObjectId: string }>) =>
        refs.filter((ref) => !ref.entraObjectId.startsWith('obj-foreign-'))
    );
    dryRunMocks.excludeSharedMailboxEntraIdentitiesMock.mockReset().mockImplementation(
      async (_tenantId: string, _clientId: string, refs: unknown[]) => refs
    );
    dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock
      .mockReset()
      .mockResolvedValue({ count: 0, items: [] });

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');

    // 1. Planned departureTransitions
    await executeEntraSync({
      tenantId: 'tenant-s12-fix1',
      clientId: 'client-a',
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      departureTransitions: [
        {
          kind: 'departure',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-foreign-dis' },
          departureReason: 'disabled',
          targetClientId: 'client-a',
          targetMappingId: 'map-a',
          targetMappingRevision: 1,
          priorOwner: null,
          user: { ...makeSyncUser('foreign-dis'), entraObjectId: 'obj-foreign-dis', accountEnabled: false },
        },
        {
          kind: 'departure',
          identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-truly-unlinked-dis' },
          departureReason: 'disabled',
          targetClientId: 'client-a',
          targetMappingId: 'map-a',
          targetMappingRevision: 1,
          priorOwner: null,
          user: {
            ...makeSyncUser('truly-unlinked-dis'),
            entraObjectId: 'obj-truly-unlinked-dis',
            accountEnabled: false,
          },
        },
      ],
    });

    expect(
      dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock
    ).toHaveBeenCalledTimes(1);
    expect(
      dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock
    ).toHaveBeenLastCalledWith('tenant-s12-fix1', [
      expect.objectContaining({
        triggerKind: 'departure',
        entraObjectId: 'obj-truly-unlinked-dis',
        clientIds: ['client-a'],
        contactNameIds: [],
      }),
    ]);

    // 2. Legacy disabledIdentities + deletedIdentities (only foreign-owned -> preview helper not even called with candidates)
    dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock.mockClear();
    const legacyForeignOnly = await executeEntraSync({
      tenantId: 'tenant-s12-fix1',
      clientId: 'client-a',
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      disabledIdentities: [
        {
          entraTenantId: 'entra-dir-1',
          entraObjectId: 'obj-foreign-leg-dis',
          email: 'foreign.dis@shared.test',
          userPrincipalName: 'foreign.dis@shared.test',
        },
      ],
      deletedIdentities: [
        {
          entraTenantId: 'entra-dir-1',
          entraObjectId: 'obj-foreign-leg-del',
          email: 'foreign.del@shared.test',
          userPrincipalName: 'foreign.del@shared.test',
        },
      ],
    });
    expect(legacyForeignOnly.legacyCoManagedSeatReviews).toEqual({ count: 0, items: [] });
    expect(
      dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock
    ).not.toHaveBeenCalled();

    // Restore passthrough default
    dryRunMocks.excludeForeignOwnedEntraIdentitiesMock.mockImplementation(
      async (_tenantId: string, _clientId: string, refs: unknown[]) => refs
    );
  });

  it('S12 audit fix #4: both incoming and outgoing dry-run transfer previews forward destinationContactNameId alongside fromContactNameId for legacy seat review matching', async () => {
    dryRunMocks.selectLinkedEntraIdentitiesMock.mockReset().mockResolvedValue([]);
    dryRunMocks.previewLiveCoManagedSeatAssignmentsForContactsMock
      .mockReset()
      .mockResolvedValue(new Map());
    dryRunMocks.previewEntraContactTransferDestinationMock.mockReset().mockResolvedValue({
      bucket: 'link',
      willReactivate: false,
      destinationContactNameId: 'contact-dest-b',
    });
    dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock
      .mockReset()
      .mockResolvedValue({ count: 0, items: [] });

    const transfer = {
      kind: 'transfer' as const,
      identity: { entraTenantId: 'entra-dir-1', entraObjectId: 'obj-dest-upn-tx' },
      fromClientId: 'client-a',
      fromContactNameId: 'contact-src-a',
      fromLinkId: 'link-src-a',
      fromMappingId: 'map-a',
      fromMappingRevision: 1,
      deactivateSourceContact: true,
      toClientId: 'client-b',
      toMappingId: 'map-b',
      toMappingRevision: 1,
      targetClientId: 'client-b',
      targetMappingId: 'map-b',
      owner: { clientId: 'client-b', mappingId: 'map-b', matchedCriteria: EMPTY_MATCHED_CRITERIA },
      priorOwner: {
        linkId: 'link-src-a',
        contactNameId: 'contact-src-a',
        clientId: 'client-a',
        entraTenantId: 'entra-dir-1',
        entraObjectId: 'obj-dest-upn-tx',
        isActive: true,
        linkStatus: 'active' as const,
      },
      user: {
        ...makeSyncUser('dest-upn-tx'),
        entraObjectId: 'obj-dest-upn-tx',
        email: 'current.mail@shared.test',
        userPrincipalName: 'current.upn@shared.test',
      },
    };

    const { executeEntraSync } = await import('@ee/lib/integrations/entra/sync/syncEngine');

    // Incoming transfer preview (evaluated on client B)
    await executeEntraSync({
      tenantId: 'tenant-s12-fix4',
      clientId: 'client-b',
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      transfersIn: [transfer],
    });
    expect(
      dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock
    ).toHaveBeenLastCalledWith('tenant-s12-fix4', [
      expect.objectContaining({
        triggerKind: 'transfer',
        entraObjectId: 'obj-dest-upn-tx',
        clientIds: ['client-a', 'client-b'],
        contactNameIds: ['contact-src-a', 'contact-dest-b'],
      }),
    ]);

    // Outgoing transfer preview (evaluated on client A)
    dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock.mockClear();
    await executeEntraSync({
      tenantId: 'tenant-s12-fix4',
      clientId: 'client-a',
      managedTenantId: 'mt-1',
      dryRun: true,
      users: [],
      transfersOut: [transfer],
    });
    expect(
      dryRunMocks.previewSuspectLegacyCoManagedSeatReviewsForCandidatesMock
    ).toHaveBeenLastCalledWith('tenant-s12-fix4', [
      expect.objectContaining({
        triggerKind: 'transfer',
        entraObjectId: 'obj-dest-upn-tx',
        clientIds: ['client-a', 'client-b'],
        contactNameIds: ['contact-src-a', 'contact-dest-b'],
      }),
    ]);
  });
});
