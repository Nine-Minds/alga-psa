import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

const hoisted = vi.hoisted(() => ({
  setUserRolesMock: vi.fn(),
  syncContactClientAdminFlagsForUserLinkChangeMock: vi.fn(),
  assertClientPortalContactAvailableMock: vi.fn(),
  lockClientPortalMutationsMock: vi.fn(),
  resolveInitialPortalRoleIdMock: vi.fn(),
  upsertOAuthAccountLinkMock: vi.fn(),
  publishWorkflowEventMock: vi.fn(),
  queuePortalConflictMock: vi.fn(),
  revokeAllSessionsMock: vi.fn(),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('@alga-psa/db');
  return {
    ...actual,
    lockClientPortalMutations: hoisted.lockClientPortalMutationsMock,
    assertClientPortalContactAvailable: hoisted.assertClientPortalContactAvailableMock,
    resolveInitialPortalRoleId: hoisted.resolveInitialPortalRoleIdMock,
    setUserRoles: hoisted.setUserRolesMock,
    syncContactClientAdminFlagsForUserLinkChange:
      hoisted.syncContactClientAdminFlagsForUserLinkChangeMock,
  };
});

vi.mock('@ee/lib/auth/oauthAccountLinks', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('@ee/lib/auth/oauthAccountLinks');
  return {
    ...actual,
    upsertOAuthAccountLink: hoisted.upsertOAuthAccountLinkMock,
  };
});

import {
  ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
  buildEntraClientPortalEffectDedupeKey,
  buildPortalTransitionUserSnapshot,
  createEntraClientPortalTransitionEffectHandler,
  doesEntraTransitionRequirePortalBlock,
  doesEntraTransitionRequirePortalEnable,
  entraClientPortalTransitionEffectHandler,
  executeDestinationClientPortalEnableWithDb,
  executeSourceClientPortalBlockWithDb,
  hasPendingSourcePortalCleanupInTrx,
  type EntraPortalTransitionUserSnapshot,
} from '@ee/lib/integrations/entra/sync/clientPortalTransitionEffect';
import type { ResolvedMappingClientPortalPolicy } from '@ee/lib/integrations/entra/sync/clientPortalEntitlementResolution';
import {
  EntraTransitionEffectRegistry,
  defaultEntraTransitionEffectRegistry,
  drainPendingEntraTransitionEffectsWithDb,
  registerEntraClientPortalTransitionEffect,
  type EntraTransitionEffectPlanContext,
} from '@ee/lib/integrations/entra/sync/transitionEffectsLedger';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const MANAGED_TENANT_ID = '22222222-2222-4222-8222-222222222222';
const ENTRA_TENANT_ID = 'entra-dir-s10';
const ENTRA_OBJECT_ID = 'obj-alice-s10';
const TRANSITION_ID = '33333333-3333-4333-8333-333333333333';
const CLIENT_A = '44444444-4444-4444-8444-444444444444';
const CLIENT_B = '55555555-5555-4555-8555-555555555555';
const CONTACT_A = '66666666-6666-4666-8666-666666666666';
const CONTACT_B = '77777777-7777-4777-8777-777777777777';
const MAPPING_A = '88888888-8888-4888-8888-888888888888';
const MAPPING_B = '99999999-9999-4999-8999-999999999999';

function makePolicy(
  overrides: Partial<ResolvedMappingClientPortalPolicy> = {}
): ResolvedMappingClientPortalPolicy {
  return {
    provisioningMode: 'built_in',
    provisioningModeOverride: 'built_in',
    entitlementGroupId: 'grp-portal-b',
    entitlementMembershipMode: 'transitive',
    defaultRoleName: 'User',
    defaultRoleNameOverride: 'User',
    workflowTarget: null,
    workflowConfig: null,
    ...overrides,
  };
}

function makeUserSnapshot(
  overrides: Partial<EntraPortalTransitionUserSnapshot> = {}
): EntraPortalTransitionUserSnapshot {
  return {
    entraTenantId: ENTRA_TENANT_ID,
    entraObjectId: ENTRA_OBJECT_ID,
    userPrincipalName: 'alice@shared.test',
    email: 'alice@shared.test',
    displayName: 'Alice Example',
    givenName: 'Alice',
    surname: 'Example',
    accountEnabled: true,
    mailboxKind: null,
    clientPortalEntitlement: {
      groupId: 'grp-portal-b',
      membershipMode: 'transitive',
      isMember: true,
    },
    ...overrides,
  };
}

function makePlanContext(
  overrides: Partial<EntraTransitionEffectPlanContext> = {}
): EntraTransitionEffectPlanContext {
  return {
    tenantId: TENANT_ID,
    managedTenantId: MANAGED_TENANT_ID,
    entraTenantId: ENTRA_TENANT_ID,
    entraObjectId: ENTRA_OBJECT_ID,
    transitionKind: 'transfer',
    transitionId: TRANSITION_ID,
    linkId: 'link-1',
    sourceClientId: CLIENT_A,
    sourceContactNameId: CONTACT_A,
    sourceMappingId: MAPPING_A,
    destinationClientId: CLIENT_B,
    destinationContactNameId: CONTACT_B,
    destinationMappingId: MAPPING_B,
    sourceDeactivated: true,
    reason: 'ownership_transfer',
    metadata: {
      user: makeUserSnapshot(),
      destinationPortalPolicy: makePolicy(),
    },
    ...overrides,
  };
}

describe('S10 clientPortalTransitionEffect — registration, planning, dedupe keys, and lock-free prechecks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.lockClientPortalMutationsMock.mockResolvedValue(undefined);
    hoisted.assertClientPortalContactAvailableMock.mockResolvedValue(undefined);
    hoisted.resolveInitialPortalRoleIdMock.mockResolvedValue('role-dest-user');
    hoisted.setUserRolesMock.mockResolvedValue(undefined);
    hoisted.syncContactClientAdminFlagsForUserLinkChangeMock.mockResolvedValue(undefined);
    hoisted.upsertOAuthAccountLinkMock.mockResolvedValue(undefined);
    hoisted.publishWorkflowEventMock.mockResolvedValue('ENTRA_PORTAL_ACCESS_ELIGIBLE');
    hoisted.queuePortalConflictMock.mockResolvedValue({
      queueItemId: 'q-conflict-1',
      action: 'inserted',
    });
    hoisted.revokeAllSessionsMock.mockResolvedValue(1);
  });

  it('auto-registers on defaultEntraTransitionEffectRegistry and supports idempotent registration helper', () => {
    expect(
      defaultEntraTransitionEffectRegistry.has(ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE)
    ).toBe(true);
    expect(
      registerEntraClientPortalTransitionEffect(defaultEntraTransitionEffectRegistry)
    ).toBe(false);

    const freshRegistry = new EntraTransitionEffectRegistry();
    expect(registerEntraClientPortalTransitionEffect(freshRegistry)).toBe(true);
    expect(registerEntraClientPortalTransitionEffect(freshRegistry)).toBe(false);
    expect(freshRegistry.listEffectTypes()).toEqual([ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE]);
  });

  it('applies exact triggering matrix for block and enable phases', () => {
    // Transfer ALWAYS requires block, even when sourceDeactivated is false
    expect(
      doesEntraTransitionRequirePortalBlock({
        transitionKind: 'transfer',
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        sourceDeactivated: false,
      })
    ).toBe(true);
    expect(
      doesEntraTransitionRequirePortalBlock({
        transitionKind: 'transfer',
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        sourceDeactivated: true,
      })
    ).toBe(true);

    // Departure requires sourceDeactivated === true
    expect(
      doesEntraTransitionRequirePortalBlock({
        transitionKind: 'departure',
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        sourceDeactivated: true,
      })
    ).toBe(true);
    expect(
      doesEntraTransitionRequirePortalBlock({
        transitionKind: 'departure',
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        sourceDeactivated: false,
      })
    ).toBe(false);

    // Exclusion requires sourceDeactivated === true (never retained exclusions)
    expect(
      doesEntraTransitionRequirePortalBlock({
        transitionKind: 'exclusion',
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        sourceDeactivated: true,
      })
    ).toBe(true);
    expect(
      doesEntraTransitionRequirePortalBlock({
        transitionKind: 'exclusion',
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        sourceDeactivated: false,
      })
    ).toBe(false);

    // Non-authority-ending kinds and missing source identifiers never trigger block
    for (const kind of ['join', 'same_owner', 'return'] as const) {
      expect(
        doesEntraTransitionRequirePortalBlock({
          transitionKind: kind,
          sourceClientId: CLIENT_A,
          sourceContactNameId: CONTACT_A,
          sourceDeactivated: true,
        })
      ).toBe(false);
    }
    expect(
      doesEntraTransitionRequirePortalBlock({
        transitionKind: 'transfer',
        sourceClientId: null,
        sourceContactNameId: CONTACT_A,
        sourceDeactivated: true,
      })
    ).toBe(false);

    // Enable phase: transfers only with evaluated destination policy
    expect(doesEntraTransitionRequirePortalEnable(makePlanContext())).toBe(true);
    expect(
      doesEntraTransitionRequirePortalEnable(
        makePlanContext({
          metadata: {
            user: makeUserSnapshot({
              clientPortalEntitlement: {
                groupId: 'grp-portal-b',
                membershipMode: 'transitive',
                isMember: false,
              },
            }),
            destinationPortalPolicy: makePolicy({ provisioningMode: 'built_in' }),
          },
        })
      )
    ).toBe(false);
    expect(
      doesEntraTransitionRequirePortalEnable(
        makePlanContext({
          metadata: {
            user: makeUserSnapshot(),
            destinationPortalPolicy: makePolicy({ provisioningMode: 'disabled' }),
          },
        })
      )
    ).toBe(false);
    expect(
      doesEntraTransitionRequirePortalEnable(
        makePlanContext({
          metadata: {
            user: makeUserSnapshot({ mailboxKind: 'shared' }),
            destinationPortalPolicy: makePolicy({ provisioningMode: 'built_in' }),
          },
        })
      )
    ).toBe(false);
    expect(
      doesEntraTransitionRequirePortalEnable(
        makePlanContext({
          metadata: {
            user: makeUserSnapshot({
              clientPortalEntitlement: {
                groupId: 'grp-wf-b',
                membershipMode: 'transitive',
                isMember: false,
              },
            }),
            destinationPortalPolicy: makePolicy({
              provisioningMode: 'workflow_managed',
              entitlementGroupId: 'grp-wf-b',
              workflowTarget: 'wf-client-b',
            }),
          },
        })
      )
    ).toBe(true);
    expect(
      doesEntraTransitionRequirePortalEnable(makePlanContext({ transitionKind: 'departure' }))
    ).toBe(false);
    expect(
      doesEntraTransitionRequirePortalEnable(
        makePlanContext({ metadata: { user: makeUserSnapshot() } })
      )
    ).toBe(false);
  });

  it('builds deterministic phase-scoped dedupe keys including legacySyncRunReplay', () => {
    const ctx = makePlanContext();
    expect(buildEntraClientPortalEffectDedupeKey(ctx, 'block')).toBe(
      `${ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE}:block:transition:${TRANSITION_ID}`
    );
    expect(buildEntraClientPortalEffectDedupeKey(ctx, 'enable')).toBe(
      `${ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE}:enable:transition:${TRANSITION_ID}`
    );

    const legacyCtx = makePlanContext({
      transitionKind: 'departure',
      transitionId: null,
      syncRunId: 'run-legacy-9',
      metadata: { legacySyncRunReplay: true },
    });
    expect(buildEntraClientPortalEffectDedupeKey(legacyCtx, 'block')).toBe(
      `${ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE}:block:legacy_sync_run:run-legacy-9:departure:${ENTRA_TENANT_ID}:${ENTRA_OBJECT_ID}:${CLIENT_A}:${CONTACT_A}`
    );

    const fallbackCtx = makePlanContext({ transitionId: null });
    expect(buildEntraClientPortalEffectDedupeKey(fallbackCtx, 'block')).toBe(
      `${ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE}:block:transfer:${ENTRA_TENANT_ID}:${ENTRA_OBJECT_ID}:${CLIENT_A}:${CONTACT_A}`
    );
    expect(buildEntraClientPortalEffectDedupeKey(fallbackCtx, 'enable')).toBe(
      `${ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE}:enable:transfer:${ENTRA_TENANT_ID}:${ENTRA_OBJECT_ID}:${CLIENT_A}:${CONTACT_A}:${CLIENT_B}:${CONTACT_B}`
    );
  });

  it('planInTrx emits zero ledger rows for non-portal contacts and performs strictly read-only queries (zero row locks)', async () => {
    const lockAttempts: string[] = [];
    const trx: any = Object.assign(
      vi.fn((table: string) => {
        const chain: any = {
          where: vi.fn(() => chain),
          whereIn: vi.fn(() => chain),
          whereNull: vi.fn(() => chain),
          andWhereRaw: vi.fn(() => chain),
          join: vi.fn(() => chain),
          select: vi.fn(() => chain),
          first: vi.fn(async () => undefined),
          forUpdate: vi.fn(() => {
            lockAttempts.push(`${table}:forUpdate`);
            return chain;
          }),
          forShare: vi.fn(() => {
            lockAttempts.push(`${table}:forShare`);
            return chain;
          }),
          then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
        };
        return withTenantScope(chain);
      }),
      { isTransaction: true }
    );

    const planned = await entraClientPortalTransitionEffectHandler.planInTrx!(
      trx,
      makePlanContext({
        metadata: {
          user: makeUserSnapshot(),
          destinationPortalPolicy: makePolicy({ provisioningMode: 'disabled' }),
        },
      })
    );
    expect(planned).toEqual([]);
    expect(lockAttempts).toEqual([]);
  });

  it('planInTrx plans both block and enable on transfer when source has portal user and destination is entitled', async () => {
    const handler = createEntraClientPortalTransitionEffectHandler({
      findSourcePortalUsers: async () => [
        {
          userId: 'portal-user-1',
          email: 'alice@shared.test',
          contactId: CONTACT_A,
          isInactive: false,
          metadata: { managed: true, clientId: CLIENT_A },
        },
      ],
      hasSourcePortalCleanupWork: async () => true,
    });

    const planned = await handler.planInTrx!({} as any, makePlanContext());
    expect(planned).toHaveLength(2);
    expect(planned.map((p) => p.phase)).toEqual(['block', 'enable']);
    expect(planned[0].dedupeKey).toContain(':block:');
    expect(planned[1].dedupeKey).toContain(':enable:');
  });

  it('buildPortalTransitionUserSnapshot extracts clean serializable identity and entitlement fields', () => {
    const snapshot = buildPortalTransitionUserSnapshot({
      entraTenantId: ENTRA_TENANT_ID,
      entraObjectId: ENTRA_OBJECT_ID,
      userPrincipalName: 'alice@shared.test',
      email: 'alice@shared.test',
      displayName: 'Alice',
      givenName: 'Alice',
      surname: 'Smith',
      accountEnabled: true,
      mailboxKind: null,
      clientPortalEntitlement: {
        groupId: 'grp-1',
        membershipMode: 'direct',
        isMember: true,
      },
    });
    expect(snapshot).toEqual({
      entraTenantId: ENTRA_TENANT_ID,
      entraObjectId: ENTRA_OBJECT_ID,
      userPrincipalName: 'alice@shared.test',
      email: 'alice@shared.test',
      displayName: 'Alice',
      givenName: 'Alice',
      surname: 'Smith',
      accountEnabled: true,
      mailboxKind: null,
      clientPortalEntitlement: {
        groupId: 'grp-1',
        membershipMode: 'direct',
        isMember: true,
      },
    });
  });
});

describe('S10 clientPortalTransitionEffect — block-phase and enable-phase execution & idempotency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.lockClientPortalMutationsMock.mockResolvedValue(undefined);
    hoisted.assertClientPortalContactAvailableMock.mockResolvedValue(undefined);
    hoisted.resolveInitialPortalRoleIdMock.mockResolvedValue('role-client-b');
    hoisted.setUserRolesMock.mockResolvedValue(undefined);
    hoisted.syncContactClientAdminFlagsForUserLinkChangeMock.mockResolvedValue(undefined);
    hoisted.upsertOAuthAccountLinkMock.mockResolvedValue(undefined);
    hoisted.publishWorkflowEventMock.mockResolvedValue('ENTRA_PORTAL_ACCESS_REMOVED');
    hoisted.queuePortalConflictMock.mockResolvedValue({
      queueItemId: 'q-conflict-1',
      action: 'inserted',
    });
    hoisted.revokeAllSessionsMock.mockResolvedValue(2);
  });

  it('block phase revokes sessions via UserSession, purges OTTs, clears source billing profiles & roles, deactivates user, and emits source workflow removal', async () => {
    const userUpdates: Array<Record<string, unknown>> = [];
    const deletedProfileIds: string[] = [];
    const clearedOttUsers: string[] = [];

    const trx: any = Object.assign(
      vi.fn((table: string) => {
        if (table === 'portal_domain_session_otts') {
          let uid = '';
          const chain: any = {
            where: vi.fn((f: Record<string, unknown>) => {
              if (typeof f?.user_id === 'string') uid = f.user_id;
              return chain;
            }),
            whereNull: vi.fn(() => chain),
            del: vi.fn(async () => {
              clearedOttUsers.push(uid);
              return 1;
            }),
          };
          return withTenantScope(chain);
        }
        if (table === 'portal_invitations') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereNull: vi.fn(() => chain),
            select: vi.fn(async () => [{ invitation_id: 'inv-a-1', metadata: { invited_by: 'admin' } }]),
            update: vi.fn(async () => 1),
          };
          return withTenantScope(chain);
        }
        if (table === 'password_reset_tokens') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereNull: vi.fn(() => chain),
            select: vi.fn(async () => [{ token_id: 'prt-a-1', metadata: { password_fingerprint: 'fp1' } }]),
            update: vi.fn(async () => 1),
          };
          return withTenantScope(chain);
        }
        if (table === 'client_portal_user_billing_profiles as access') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereNot: vi.fn(() => chain),
            join: vi.fn(() => chain),
            select: vi.fn(() => chain),
            then: (resolve: (v: unknown) => unknown) =>
              Promise.resolve([{ billing_profile_id: 'bp-client-a-1' }]).then(resolve),
          };
          return withTenantScope(chain);
        }
        if (table === 'client_portal_user_billing_profiles') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereIn: vi.fn((_col: string, ids: string[]) => {
              deletedProfileIds.push(...ids);
              return chain;
            }),
            del: vi.fn(async () => deletedProfileIds.length),
          };
          return withTenantScope(chain);
        }
        if (table === 'users') {
          const chain: any = {
            where: vi.fn(() => chain),
            update: vi.fn(async (patch: Record<string, unknown>) => {
              userUpdates.push(patch);
              return 1;
            }),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      }),
      {
        isTransaction: true,
        fn: { now: vi.fn(() => 'db-now') },
        raw: vi.fn((sql: string, bindings?: unknown[]) => ({ sql, bindings })),
      }
    );

    const knex: any = {
      transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) => cb(trx)),
    };

    const result = await executeSourceClientPortalBlockWithDb(
      knex,
      {
        tenantId: TENANT_ID,
        managedTenantId: MANAGED_TENANT_ID,
        entraTenantId: ENTRA_TENANT_ID,
        entraObjectId: ENTRA_OBJECT_ID,
        transitionKind: 'transfer',
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        sourceMappingId: MAPPING_A,
        reason: 'transferred_out',
        syncRunId: 'run-1',
        sourcePortalPolicy: makePolicy({
          provisioningMode: 'workflow_managed',
          entitlementGroupId: 'grp-wf-a',
          workflowTarget: 'wf-client-a',
          workflowConfig: { route: 'remove-a' },
        }),
        user: makeUserSnapshot(),
      },
      {
        findSourcePortalUsers: async () => [
          {
            userId: 'portal-user-a',
            email: 'alice@shared.test',
            contactId: CONTACT_A,
            isInactive: false,
            metadata: { managed: true, clientId: CLIENT_A },
          },
        ],
        revokeAllSessionsForUser: hoisted.revokeAllSessionsMock,
        publishWorkflowManagedPortalEvent: hoisted.publishWorkflowEventMock,
      }
    );

    expect(result).toEqual({
      matchedUserIds: ['portal-user-a'],
      sessionsRevoked: 2,
      ottsCleared: 1,
      passwordResetTokensInvalidated: 1,
      invitationsRevoked: 1,
      billingProfilesCleared: 1,
      workflowEventPublished: 'ENTRA_PORTAL_ACCESS_REMOVED',
    });
    expect(hoisted.revokeAllSessionsMock).toHaveBeenCalledWith(TENANT_ID, 'portal-user-a', trx);
    expect(clearedOttUsers).toEqual(['portal-user-a']);
    expect(deletedProfileIds).toEqual(['bp-client-a-1']);
    expect(hoisted.setUserRolesMock).toHaveBeenCalledWith(trx, TENANT_ID, 'portal-user-a', []);
    expect(userUpdates).toHaveLength(1);
    expect(userUpdates[0].is_inactive).toBe(true);
    expect(userUpdates[0].contact_id).toBeNull();
    const writtenMetaRaw = userUpdates[0].client_portal_entra_metadata as { bindings: [string] };
    expect(JSON.parse(writtenMetaRaw.bindings[0])).toMatchObject({
      managed: true,
      clientId: null,
      mappingId: null,
      entraTenantId: ENTRA_TENANT_ID,
      entraObjectId: ENTRA_OBJECT_ID,
      transferredOutFromClientId: CLIENT_A,
      transferredOutFromContactId: CONTACT_A,
      lifecycle: expect.objectContaining({
        state: 'deactivated',
        owner: 'entra_sync',
        reason: 'transferred_out',
      }),
    });
    expect(hoisted.syncContactClientAdminFlagsForUserLinkChangeMock).toHaveBeenCalledWith(
      trx,
      TENANT_ID,
      'portal-user-a',
      CONTACT_A
    );
    expect(hoisted.publishWorkflowEventMock).toHaveBeenCalledTimes(1);
    expect(hoisted.publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: CLIENT_A,
        mappingId: MAPPING_A,
        contactNameId: CONTACT_A,
        workflowTarget: 'wf-client-a',
      }),
      expect.objectContaining({
        clientPortalEntitlement: expect.objectContaining({
          groupId: 'grp-wf-a',
          isMember: false,
        }),
      })
    );
  });

  it('enable phase keeps access disabled when destination policy is disabled, unentitled, account disabled, or shared mailbox', async () => {
    const trxStub: any = { isTransaction: true, fn: { now: vi.fn(() => 'db-now') } };
    const knex: any = {
      transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) => cb(trxStub)),
    };

    const disabledRes = await executeDestinationClientPortalEnableWithDb(
      knex,
      {
        tenantId: TENANT_ID,
        managedTenantId: MANAGED_TENANT_ID,
        entraTenantId: ENTRA_TENANT_ID,
        entraObjectId: ENTRA_OBJECT_ID,
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        destinationClientId: CLIENT_B,
        destinationContactNameId: CONTACT_B,
        destinationMappingId: MAPPING_B,
        syncRunId: null,
        destinationPortalPolicy: makePolicy({ provisioningMode: 'built_in' }),
        user: makeUserSnapshot(),
      },
      {
        resolveMappingPortalPolicy: async () => makePolicy({ provisioningMode: 'disabled' }),
      }
    );
    expect(disabledRes).toEqual({ outcome: 'denied', reason: 'mode_disabled' });

    const unentitledRes = await executeDestinationClientPortalEnableWithDb(
      knex,
      {
        tenantId: TENANT_ID,
        managedTenantId: MANAGED_TENANT_ID,
        entraTenantId: ENTRA_TENANT_ID,
        entraObjectId: ENTRA_OBJECT_ID,
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        destinationClientId: CLIENT_B,
        destinationContactNameId: CONTACT_B,
        destinationMappingId: MAPPING_B,
        syncRunId: null,
        user: makeUserSnapshot({
          clientPortalEntitlement: {
            groupId: 'grp-portal-b',
            membershipMode: 'transitive',
            isMember: false,
          },
        }),
      },
      {
        resolveMappingPortalPolicy: async () => makePolicy({ provisioningMode: 'built_in' }),
      }
    );
    expect(unentitledRes).toEqual({ outcome: 'denied', reason: 'missing_entitlement' });

    const sharedKnex: any = { transaction: vi.fn() };
    const sharedRes = await executeDestinationClientPortalEnableWithDb(sharedKnex, {
      tenantId: TENANT_ID,
      managedTenantId: MANAGED_TENANT_ID,
      entraTenantId: ENTRA_TENANT_ID,
      entraObjectId: ENTRA_OBJECT_ID,
      sourceClientId: CLIENT_A,
      sourceContactNameId: CONTACT_A,
      destinationClientId: CLIENT_B,
      destinationContactNameId: CONTACT_B,
      destinationMappingId: MAPPING_B,
      syncRunId: null,
      user: makeUserSnapshot({ mailboxKind: 'shared' }),
    });
    expect(sharedRes).toEqual({ outcome: 'denied', reason: 'shared_mailbox' });
    expect(sharedKnex.transaction).not.toHaveBeenCalled();
  });

  it('enable phase publishes workflow event with destination config for workflow_managed destination', async () => {
    hoisted.publishWorkflowEventMock.mockResolvedValue('ENTRA_PORTAL_ACCESS_ELIGIBLE');
    const trxStub: any = { isTransaction: true, fn: { now: vi.fn(() => 'db-now') } };
    const knex: any = {
      transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) => cb(trxStub)),
    };

    const res = await executeDestinationClientPortalEnableWithDb(
      knex,
      {
        tenantId: TENANT_ID,
        managedTenantId: MANAGED_TENANT_ID,
        entraTenantId: ENTRA_TENANT_ID,
        entraObjectId: ENTRA_OBJECT_ID,
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        destinationClientId: CLIENT_B,
        destinationContactNameId: CONTACT_B,
        destinationMappingId: MAPPING_B,
        syncRunId: 'run-wf-2',
        user: makeUserSnapshot({
          clientPortalEntitlement: {
            groupId: 'grp-wf-b',
            membershipMode: 'transitive',
            isMember: true,
          },
        }),
      },
      {
        resolveMappingPortalPolicy: async () =>
          makePolicy({
            provisioningMode: 'workflow_managed',
            entitlementGroupId: 'grp-wf-b',
            defaultRoleName: 'Admin',
            workflowTarget: 'wf-client-b-target',
            workflowConfig: { channel: 'client-b-onboarding' },
          }),
        publishWorkflowManagedPortalEvent: hoisted.publishWorkflowEventMock,
      }
    );

    expect(res).toEqual({
      outcome: 'workflow_published',
      workflowEventPublished: 'ENTRA_PORTAL_ACCESS_ELIGIBLE',
    });
    expect(hoisted.publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: CLIENT_B,
        mappingId: MAPPING_B,
        contactNameId: CONTACT_B,
        defaultRoleName: 'Admin',
        workflowTarget: 'wf-client-b-target',
        workflowConfig: { channel: 'client-b-onboarding' },
      }),
      expect.objectContaining({
        clientPortalEntitlement: expect.objectContaining({
          groupId: 'grp-wf-b',
          isMember: true,
        }),
      })
    );
  });

  it('enable phase routes internal-user email or OAuth conflicts to reconciliation queue without mutating internal accounts', async () => {
    const userUpdates: unknown[] = [];

    const makeConflictTrx = (mode: 'internal_oauth' | 'internal_email' | 'role_missing') => {
      const trx: any = Object.assign(
        vi.fn((table: string) => {
          if (table === 'users') {
            let whereObj: Record<string, unknown> = {};
            let isEmailRaw = false;
            const chain: any = {
              where: vi.fn((f: Record<string, unknown>) => {
                whereObj = { ...whereObj, ...f };
                return chain;
              }),
              whereRaw: vi.fn(() => {
                isEmailRaw = true;
                return chain;
              }),
              whereNot: vi.fn(() => chain),
              orderBy: vi.fn(() => chain),
              select: vi.fn(async () => []),
              first: vi.fn(async () => {
                if (isEmailRaw && mode === 'internal_email') {
                  return { user_id: 'internal-tech-1' };
                }
                return undefined;
              }),
              update: vi.fn(async (p: unknown) => {
                userUpdates.push(p);
                return 1;
              }),
            };
            return withTenantScope(chain);
          }
          if (table === 'user_auth_accounts as ua') {
            const chain: any = {
              where: vi.fn(() => chain),
              andWhereRaw: vi.fn(() => chain),
              join: vi.fn(() => chain),
              select: vi.fn(() => chain),
              then: (resolve: (v: unknown) => unknown) =>
                Promise.resolve(
                  mode === 'internal_oauth'
                    ? [
                        {
                          user_id: 'internal-tech-1',
                          provider_account_id: ENTRA_OBJECT_ID,
                          user_type: 'internal',
                        },
                      ]
                    : []
                ).then(resolve),
            };
            return withTenantScope(chain);
          }
          if (table === 'user_auth_accounts') {
            const chain: any = {
              where: vi.fn(() => chain),
              first: vi.fn(async () => undefined),
            };
            return withTenantScope(chain);
          }
          throw new Error(`Unexpected table ${table}`);
        }),
        {
          isTransaction: true,
          fn: { now: vi.fn(() => 'db-now') },
          raw: vi.fn((sql: string, bindings?: unknown[]) => ({ sql, bindings })),
        }
      );
      return {
        transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) => cb(trx)),
      };
    };

    // 1. OAuth link owned by internal technician -> oauth_link_conflict
    const oauthRes = await executeDestinationClientPortalEnableWithDb(
      makeConflictTrx('internal_oauth') as any,
      {
        tenantId: TENANT_ID,
        managedTenantId: MANAGED_TENANT_ID,
        entraTenantId: ENTRA_TENANT_ID,
        entraObjectId: ENTRA_OBJECT_ID,
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        destinationClientId: CLIENT_B,
        destinationContactNameId: CONTACT_B,
        destinationMappingId: MAPPING_B,
        syncRunId: null,
        destinationPortalPolicy: makePolicy(),
        user: makeUserSnapshot(),
      },
      {
        findSourcePortalUsers: async () => [],
        resolveMappingPortalPolicy: async () => makePolicy(),
        queuePortalConflict: hoisted.queuePortalConflictMock,
      }
    );
    expect(oauthRes).toEqual({
      outcome: 'skipped_conflict',
      conflictReason: 'oauth_link_conflict',
    });

    // 2. Email owned by internal technician -> email_conflict
    const emailRes = await executeDestinationClientPortalEnableWithDb(
      makeConflictTrx('internal_email') as any,
      {
        tenantId: TENANT_ID,
        managedTenantId: MANAGED_TENANT_ID,
        entraTenantId: ENTRA_TENANT_ID,
        entraObjectId: ENTRA_OBJECT_ID,
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        destinationClientId: CLIENT_B,
        destinationContactNameId: CONTACT_B,
        destinationMappingId: MAPPING_B,
        syncRunId: null,
        destinationPortalPolicy: makePolicy(),
        user: makeUserSnapshot(),
      },
      {
        findSourcePortalUsers: async () => [],
        resolveMappingPortalPolicy: async () => makePolicy(),
        queuePortalConflict: hoisted.queuePortalConflictMock,
      }
    );
    expect(emailRes).toEqual({
      outcome: 'skipped_conflict',
      conflictReason: 'email_conflict',
    });

    // 3. Unresolvable destination role -> role_conflict
    hoisted.resolveInitialPortalRoleIdMock.mockResolvedValueOnce(null);
    const roleRes = await executeDestinationClientPortalEnableWithDb(
      makeConflictTrx('role_missing') as any,
      {
        tenantId: TENANT_ID,
        managedTenantId: MANAGED_TENANT_ID,
        entraTenantId: ENTRA_TENANT_ID,
        entraObjectId: ENTRA_OBJECT_ID,
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        destinationClientId: CLIENT_B,
        destinationContactNameId: CONTACT_B,
        destinationMappingId: MAPPING_B,
        syncRunId: null,
        destinationPortalPolicy: makePolicy({ defaultRoleName: 'Nonexistent Role' }),
        user: makeUserSnapshot(),
      },
      {
        findSourcePortalUsers: async () => [],
        resolveMappingPortalPolicy: async () =>
          makePolicy({ defaultRoleName: 'Nonexistent Role' }),
        queuePortalConflict: hoisted.queuePortalConflictMock,
      }
    );
    expect(roleRes).toEqual({
      outcome: 'skipped_conflict',
      conflictReason: 'role_conflict',
    });

    expect(userUpdates).toEqual([]);
    expect(hoisted.setUserRolesMock).not.toHaveBeenCalled();
    expect(hoisted.queuePortalConflictMock).toHaveBeenCalledTimes(3);
  });

  it('failure recovery: block failure prevents enable execution and keeps link pending; enable failure converges on replay', async () => {
    const events: string[] = [];
    let failBlockOnce = true;
    let failEnableOnce = true;

    const effects: Array<Record<string, unknown>> = [
      {
        effect_id: 'eff-block-1',
        tenant: TENANT_ID,
        transition_id: TRANSITION_ID,
        link_id: 'link-1',
        managed_tenant_id: MANAGED_TENANT_ID,
        entra_tenant_id: ENTRA_TENANT_ID,
        entra_object_id: ENTRA_OBJECT_ID,
        transition_kind: 'transfer',
        effect_type: ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
        phase: 'block',
        dedupe_key: `${ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE}:block:transition:${TRANSITION_ID}`,
        source_client_id: CLIENT_A,
        source_contact_name_id: CONTACT_A,
        source_mapping_id: MAPPING_A,
        destination_client_id: CLIENT_B,
        destination_contact_name_id: CONTACT_B,
        destination_mapping_id: MAPPING_B,
        payload: { sourceClientId: CLIENT_A, sourceContactNameId: CONTACT_A },
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        next_attempt_at: null,
        last_attempted_at: null,
        completed_at: null,
        last_error: null,
        last_error_code: null,
        created_at: '2026-12-23T10:00:00.000Z',
        updated_at: '2026-12-23T10:00:00.000Z',
      },
      {
        effect_id: 'eff-enable-1',
        tenant: TENANT_ID,
        transition_id: TRANSITION_ID,
        link_id: 'link-1',
        managed_tenant_id: MANAGED_TENANT_ID,
        entra_tenant_id: ENTRA_TENANT_ID,
        entra_object_id: ENTRA_OBJECT_ID,
        transition_kind: 'transfer',
        effect_type: ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
        phase: 'enable',
        dedupe_key: `${ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE}:enable:transition:${TRANSITION_ID}`,
        source_client_id: CLIENT_A,
        source_contact_name_id: CONTACT_A,
        source_mapping_id: MAPPING_A,
        destination_client_id: CLIENT_B,
        destination_contact_name_id: CONTACT_B,
        destination_mapping_id: MAPPING_B,
        payload: {
          destinationClientId: CLIENT_B,
          destinationContactNameId: CONTACT_B,
          destinationMappingId: MAPPING_B,
          destinationPortalPolicy: makePolicy(),
          user: makeUserSnapshot(),
        },
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        next_attempt_at: null,
        last_attempted_at: null,
        completed_at: null,
        last_error: null,
        last_error_code: null,
        created_at: '2026-12-23T10:00:01.000Z',
        updated_at: '2026-12-23T10:00:01.000Z',
      },
    ];

    const linkState = {
      link_id: 'link-1',
      tenant: TENANT_ID,
      client_id: CLIENT_B,
      contact_name_id: CONTACT_B,
      entra_tenant_id: ENTRA_TENANT_ID,
      entra_object_id: ENTRA_OBJECT_ID,
      is_active: false,
      link_status: 'pending_reconciliation',
      metadata: { pendingReconciliationTransitionId: TRANSITION_ID },
    };

    const makeConn = (): any => {
      const fn: any = vi.fn((table: string) => {
        if (table === 'entra_managed_tenants') {
          const chain: any = {
            where: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            forShare: vi.fn(() => chain),
            first: vi.fn(async () => ({
              managed_tenant_id: MANAGED_TENANT_ID,
              entra_tenant_id: ENTRA_TENANT_ID,
            })),
          };
          return withTenantScope(chain);
        }
        if (table === 'entra_client_tenant_mappings') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereNotNull: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            forShare: vi.fn(() => chain),
            select: vi.fn(async () => [
              {
                mapping_id: MAPPING_B,
                client_id: CLIENT_B,
                revision: 1,
                is_active: true,
                mapping_state: 'mapped',
              },
            ]),
          };
          return withTenantScope(chain);
        }
        if (table === 'entra_transition_pending_effects') {
          let filters: Record<string, unknown> = {};
          let statusIn: string[] | null = null;
          const chain: any = {
            where: vi.fn((f: Record<string, unknown>) => {
              filters = { ...filters, ...f };
              return chain;
            }),
            andWhere: vi.fn((col: string, val: unknown) => {
              filters[col] = val;
              return chain;
            }),
            whereIn: vi.fn((col: string, vals: string[]) => {
              if (col === 'status') statusIn = vals;
              return chain;
            }),
            orderBy: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            forUpdate: vi.fn(() => chain),
            select: vi.fn(async () =>
              effects.filter((row) => {
                if (statusIn && !statusIn.includes(String(row.status))) return false;
                for (const [k, v] of Object.entries(filters)) {
                  if (row[k] !== v) return false;
                }
                return true;
              })
            ),
            first: vi.fn(async () =>
              effects.find((row) => {
                if (statusIn && !statusIn.includes(String(row.status))) return false;
                for (const [k, v] of Object.entries(filters)) {
                  if (row[k] !== v) return false;
                }
                return true;
              })
            ),
            update: vi.fn(async (patch: Record<string, unknown>) => {
              const target = effects.find((row) => {
                for (const [k, v] of Object.entries(filters)) {
                  if (row[k] !== v) return false;
                }
                return true;
              });
              if (!target) return 0;
              Object.assign(target, patch);
              return 1;
            }),
          };
          return withTenantScope(chain);
        }
        if (table === 'entra_contact_links') {
          let filters: Record<string, unknown> = {};
          const chain: any = {
            where: vi.fn((f: Record<string, unknown>) => {
              filters = { ...filters, ...f };
              return chain;
            }),
            andWhere: vi.fn((col: string, val: unknown) => {
              filters[col] = val;
              return chain;
            }),
            forUpdate: vi.fn(() => chain),
            select: vi.fn(async () =>
              linkState.link_status === 'pending_reconciliation' ? [linkState] : []
            ),
            first: vi.fn(async () => {
              if (filters.is_active === true) {
                return linkState.is_active ? linkState : undefined;
              }
              return linkState;
            }),
            update: vi.fn(async (patch: Record<string, unknown>) => {
              Object.assign(linkState, patch);
              return 1;
            }),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      });
      fn.isTransaction = true;
      fn.raw = vi.fn(async () => ({ rows: [] }));
      fn.fn = { now: vi.fn(() => 'db-now') };
      fn.transaction = vi.fn(async (cb: (tx: any) => Promise<unknown>) => cb(fn));
      return fn;
    };

    const registry = new EntraTransitionEffectRegistry();
    registry.register({
      effectType: ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
      plan: () => [],
      execute: async (effect) => {
        if (effect.phase === 'block') {
          events.push('block');
          if (failBlockOnce) {
            failBlockOnce = false;
            throw new Error('transient block failure');
          }
          return;
        }
        events.push('enable');
        if (failEnableOnce) {
          failEnableOnce = false;
          throw new Error('transient enable failure');
        }
      },
    });

    const knex = makeConn();

    // Drain 1: block fails -> enable MUST NOT run, link stays pending_reconciliation
    const drain1 = await drainPendingEntraTransitionEffectsWithDb(knex, {
      tenantId: TENANT_ID,
      managedTenantId: MANAGED_TENANT_ID,
      registry,
      ignoreBackoff: true,
    });
    expect(drain1.failed).toBe(1);
    expect(drain1.blockedByIncompleteBlockPhase).toBe(1);
    expect(drain1.linksPromoted).toBe(0);
    expect(events).toEqual(['block']);
    expect(linkState.is_active).toBe(false);
    expect(linkState.link_status).toBe('pending_reconciliation');

    // Drain 2: block succeeds -> enable runs and fails -> source stays blocked, link still pending
    const drain2 = await drainPendingEntraTransitionEffectsWithDb(knex, {
      tenantId: TENANT_ID,
      managedTenantId: MANAGED_TENANT_ID,
      registry,
      ignoreBackoff: true,
    });
    expect(drain2.completed).toBe(1);
    expect(drain2.failed).toBe(1);
    expect(drain2.linksPromoted).toBe(0);
    expect(events).toEqual(['block', 'block', 'enable']);
    expect(linkState.is_active).toBe(false);
    expect(linkState.link_status).toBe('pending_reconciliation');

    // Drain 3: enable succeeds -> link promotes to active (block never re-runs!)
    const drain3 = await drainPendingEntraTransitionEffectsWithDb(knex, {
      tenantId: TENANT_ID,
      managedTenantId: MANAGED_TENANT_ID,
      registry,
      ignoreBackoff: true,
    });
    expect(drain3.completed).toBe(1);
    expect(drain3.failed).toBe(0);
    expect(drain3.linksPromoted).toBe(1);
    expect(events).toEqual(['block', 'block', 'enable', 'enable']);
    expect(linkState.is_active).toBe(true);
    expect(linkState.link_status).toBe('active');
  });

  it('S10 Defect 1: departure and exclusion blocks preserve same-client billing-profile restrictions and keep contact attached; hasPendingSourcePortalCleanupInTrx aligns per transitionKind', async () => {
    for (const transitionKind of ['departure', 'exclusion'] as const) {
      vi.clearAllMocks();
      hoisted.lockClientPortalMutationsMock.mockResolvedValue(undefined);
      hoisted.setUserRolesMock.mockResolvedValue(undefined);
      hoisted.revokeAllSessionsMock.mockResolvedValue(1);

      const userUpdates: Array<Record<string, unknown>> = [];
      let billingProfilesTouched = false;

      const trx: any = Object.assign(
        vi.fn((table: string) => {
          if (table === 'portal_domain_session_otts') {
            const chain: any = {
              where: vi.fn(() => chain),
              whereNull: vi.fn(() => chain),
              del: vi.fn(async () => 1),
            };
            return withTenantScope(chain);
          }
          if (table === 'portal_invitations' || table === 'password_reset_tokens') {
            const chain: any = {
              where: vi.fn(() => chain),
              whereNull: vi.fn(() => chain),
              select: vi.fn(async () => []),
              update: vi.fn(async () => 0),
            };
            return withTenantScope(chain);
          }
          if (table.startsWith('client_portal_user_billing_profiles')) {
            billingProfilesTouched = true;
            throw new Error('Should not clear billing profiles on departure/exclusion');
          }
          if (table === 'users') {
            const chain: any = {
              where: vi.fn(() => chain),
              update: vi.fn(async (patch: Record<string, unknown>) => {
                userUpdates.push(patch);
                return 1;
              }),
            };
            return withTenantScope(chain);
          }
          throw new Error(`Unexpected table ${table}`);
        }),
        {
          isTransaction: true,
          fn: { now: vi.fn(() => 'db-now') },
          raw: vi.fn((sql: string, bindings?: unknown[]) => ({ sql, bindings })),
        }
      );

      const result = await executeSourceClientPortalBlockWithDb(
        { transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) => cb(trx)) } as any,
        {
          tenantId: TENANT_ID,
          managedTenantId: MANAGED_TENANT_ID,
          entraTenantId: ENTRA_TENANT_ID,
          entraObjectId: ENTRA_OBJECT_ID,
          transitionKind,
          sourceClientId: CLIENT_A,
          sourceContactNameId: CONTACT_A,
          sourceMappingId: MAPPING_A,
          reason: transitionKind === 'departure' ? 'disabled_upstream' : 'excluded_by_filter',
          syncRunId: null,
          sourcePortalPolicy: makePolicy({ provisioningMode: 'built_in' }),
          user: makeUserSnapshot(),
        },
        {
          findSourcePortalUsers: async () => [
            {
              userId: 'portal-user-a',
              email: 'alice@shared.test',
              contactId: CONTACT_A,
              isInactive: false,
              metadata: { managed: true, clientId: CLIENT_A },
            },
          ],
          revokeAllSessionsForUser: hoisted.revokeAllSessionsMock,
        }
      );

      expect(result.billingProfilesCleared).toBe(0);
      expect(billingProfilesTouched).toBe(false);
      expect(hoisted.setUserRolesMock).toHaveBeenCalledWith(trx, TENANT_ID, 'portal-user-a', []);
      expect(hoisted.syncContactClientAdminFlagsForUserLinkChangeMock).not.toHaveBeenCalled();
      expect(userUpdates).toHaveLength(1);
      expect(userUpdates[0].is_inactive).toBe(true);
      expect('contact_id' in userUpdates[0]).toBe(false);
    }

    // hasPendingSourcePortalCleanupInTrx returns false for already-blocked departure/exclusion
    // even when same-client billing-profile restrictions exist, but returns true for transfer.
    const checkConn: any = Object.assign(
      vi.fn((table: string) => {
        if (
          table === 'sessions' ||
          table === 'portal_domain_session_otts' ||
          table === 'password_reset_tokens' ||
          table === 'portal_invitations' ||
          table === 'user_roles'
        ) {
          const chain: any = {
            where: vi.fn(() => chain),
            whereIn: vi.fn(() => chain),
            whereNull: vi.fn(() => chain),
            first: vi.fn(async () => undefined),
          };
          return withTenantScope(chain);
        }
        if (table === 'client_portal_user_billing_profiles as access') {
          const chain: any = {
            whereIn: vi.fn(() => chain),
            where: vi.fn(() => chain),
            join: vi.fn(() => chain),
            first: vi.fn(() => chain),
            then: (resolve: (v: unknown) => unknown) =>
              Promise.resolve({ billing_profile_id: 'bp-client-a-1' }).then(resolve),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      }),
      { isTransaction: true }
    );

    const alreadyBlockedDepartedUser = [
      {
        userId: 'portal-user-a',
        email: 'alice@shared.test',
        contactId: CONTACT_A,
        isInactive: true,
        metadata: { managed: true, clientId: CLIENT_A },
      },
    ];
    expect(
      await hasPendingSourcePortalCleanupInTrx(checkConn, {
        tenantId: TENANT_ID,
        sourceClientId: CLIENT_A,
        users: alreadyBlockedDepartedUser,
        transitionKind: 'departure',
      })
    ).toBe(false);
    expect(
      await hasPendingSourcePortalCleanupInTrx(checkConn, {
        tenantId: TENANT_ID,
        sourceClientId: CLIENT_A,
        users: alreadyBlockedDepartedUser,
        transitionKind: 'exclusion',
      })
    ).toBe(false);
    expect(
      await hasPendingSourcePortalCleanupInTrx(checkConn, {
        tenantId: TENANT_ID,
        sourceClientId: CLIENT_A,
        users: alreadyBlockedDepartedUser,
        transitionKind: 'transfer',
      })
    ).toBe(true);
  });

  it('S10 Defect 2: enable phase cleanly rebinds a released transferred-out user (both OAuth-linked and non-OAuth-linked) and strips stale transferredOutFrom metadata', async () => {
    for (const mode of ['oauth_linked', 'non_oauth_linked'] as const) {
      vi.clearAllMocks();
      hoisted.lockClientPortalMutationsMock.mockResolvedValue(undefined);
      hoisted.assertClientPortalContactAvailableMock.mockResolvedValue(undefined);
      hoisted.resolveInitialPortalRoleIdMock.mockResolvedValue('role-dest-user');
      hoisted.setUserRolesMock.mockResolvedValue(undefined);
      hoisted.syncContactClientAdminFlagsForUserLinkChangeMock.mockResolvedValue(undefined);
      hoisted.upsertOAuthAccountLinkMock.mockResolvedValue(undefined);
      hoisted.revokeAllSessionsMock.mockResolvedValue(0);

      const userUpdates: Array<Record<string, unknown>> = [];
      const releasedMetadata = {
        managed: true,
        clientId: null,
        mappingId: null,
        entraTenantId: ENTRA_TENANT_ID,
        entraObjectId: ENTRA_OBJECT_ID,
        transferredOutFromClientId: CLIENT_A,
        transferredOutFromContactId: CONTACT_A,
        lifecycle: { state: 'deactivated', owner: 'entra_sync', reason: 'transferred_out' },
      };

      const trx: any = Object.assign(
        vi.fn((table: string) => {
          if (table === 'users') {
            const chain: any = {
              where: vi.fn(() => chain),
              whereRaw: vi.fn(() => chain),
              whereNot: vi.fn(() => chain),
              orderBy: vi.fn(() => chain),
              select: vi.fn(async () => []),
              first: vi.fn(async () => undefined),
              update: vi.fn(async (patch: Record<string, unknown>) => {
                userUpdates.push(patch);
                return 1;
              }),
            };
            return withTenantScope(chain);
          }
          if (table === 'user_auth_accounts as ua') {
            const chain: any = {
              where: vi.fn(() => chain),
              andWhereRaw: vi.fn(() => chain),
              join: vi.fn(() => chain),
              select: vi.fn(() => chain),
              then: (resolve: (v: unknown) => unknown) =>
                Promise.resolve(
                  mode === 'oauth_linked'
                    ? [
                        {
                          user_id: 'portal-user-released',
                          provider_account_id: ENTRA_OBJECT_ID,
                          user_type: 'client',
                          email: 'alice@shared.test',
                          contact_id: null,
                          is_inactive: true,
                          client_portal_entra_metadata: releasedMetadata,
                        },
                      ]
                    : []
                ).then(resolve),
            };
            return withTenantScope(chain);
          }
          if (table === 'user_auth_accounts') {
            const chain: any = {
              where: vi.fn(() => chain),
              first: vi.fn(async () =>
                mode === 'oauth_linked' ? { provider_account_id: ENTRA_OBJECT_ID } : undefined
              ),
            };
            return withTenantScope(chain);
          }
          if (table === 'portal_domain_session_otts') {
            const chain: any = {
              where: vi.fn(() => chain),
              whereNull: vi.fn(() => chain),
              del: vi.fn(async () => 0),
            };
            return withTenantScope(chain);
          }
          if (table === 'password_reset_tokens') {
            const chain: any = {
              where: vi.fn(() => chain),
              whereNull: vi.fn(() => chain),
              select: vi.fn(async () => []),
              update: vi.fn(async () => 0),
            };
            return withTenantScope(chain);
          }
          if (table === 'client_portal_user_billing_profiles as access') {
            const chain: any = {
              where: vi.fn(() => chain),
              whereNot: vi.fn(() => chain),
              join: vi.fn(() => chain),
              select: vi.fn(() => chain),
              then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
            };
            return withTenantScope(chain);
          }
          throw new Error(`Unexpected table ${table}`);
        }),
        {
          isTransaction: true,
          fn: { now: vi.fn(() => 'db-now') },
          raw: vi.fn((sql: string, bindings?: unknown[]) => ({ sql, bindings })),
        }
      );

      let receivedIncludeReleasedFlag: boolean | undefined;
      const result = await executeDestinationClientPortalEnableWithDb(
        { transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) => cb(trx)) } as any,
        {
          tenantId: TENANT_ID,
          managedTenantId: MANAGED_TENANT_ID,
          entraTenantId: ENTRA_TENANT_ID,
          entraObjectId: ENTRA_OBJECT_ID,
          sourceClientId: CLIENT_A,
          sourceContactNameId: CONTACT_A,
          destinationClientId: CLIENT_B,
          destinationContactNameId: CONTACT_B,
          destinationMappingId: MAPPING_B,
          syncRunId: null,
          destinationPortalPolicy: makePolicy(),
          user: makeUserSnapshot(),
        },
        {
          findSourcePortalUsers: async (_conn, p) => {
            receivedIncludeReleasedFlag = p.includeReleasedTransferUsers;
            return mode === 'non_oauth_linked'
              ? [
                  {
                    userId: 'portal-user-released',
                    email: 'alice@shared.test',
                    contactId: null,
                    isInactive: true,
                    metadata: releasedMetadata,
                  },
                ]
              : [];
          },
          resolveMappingPortalPolicy: async () => makePolicy(),
          revokeAllSessionsForUser: hoisted.revokeAllSessionsMock,
        }
      );

      expect(receivedIncludeReleasedFlag).toBe(true);
      expect(result).toEqual({
        outcome: 'enabled',
        userId: 'portal-user-released',
        reboundExistingUser: true,
        billingProfilesCleared: 0,
      });
      expect(hoisted.setUserRolesMock).toHaveBeenCalledWith(
        trx,
        TENANT_ID,
        'portal-user-released',
        ['role-dest-user']
      );
      const finalUpdateMetaRaw = userUpdates.at(-1)!.client_portal_entra_metadata as {
        bindings: [string];
      };
      const finalMeta = JSON.parse(finalUpdateMetaRaw.bindings[0]);
      expect(finalMeta).toMatchObject({
        managed: true,
        clientId: CLIENT_B,
        mappingId: MAPPING_B,
      });
      expect(finalMeta.transferredOutFromClientId).toBeUndefined();
      expect(finalMeta.transferredOutFromContactId).toBeUndefined();
    }
  });

  it('S10 Repair Item 1: provisioningMode=disabled preserves manually invited users on departure/exclusion while still blocking Entra-managed users and cross-client transfers', async () => {
    const manuallyInvitedUser = {
      userId: 'manual-user-1',
      email: 'manual@shared.test',
      contactId: CONTACT_A,
      isInactive: false,
      metadata: {},
    };
    const entraManagedUser = {
      userId: 'managed-user-1',
      email: 'managed@shared.test',
      contactId: CONTACT_A,
      isInactive: false,
      metadata: { managed: true, clientId: CLIENT_A },
    };

    const disabledPolicy = makePolicy({ provisioningMode: 'disabled', entitlementGroupId: null });
    const noOpenInvitesTrx: any = Object.assign(
      vi.fn((table: string) => {
        if (table === 'portal_invitations' || table === 'password_reset_tokens') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereIn: vi.fn(() => chain),
            whereNull: vi.fn(() => chain),
            first: vi.fn(async () => undefined),
            select: vi.fn(async () => []),
            update: vi.fn(async () => 0),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      }),
      { isTransaction: true, fn: { now: vi.fn(() => 'db-now') } }
    );

    const manualHandler = createEntraClientPortalTransitionEffectHandler({
      findSourcePortalUsers: async () => [manuallyInvitedUser],
      resolveMappingPortalPolicy: async () => disabledPolicy,
    });

    // Departure & exclusion in disabled mapping -> zero block effects planned for manually invited user
    for (const transitionKind of ['departure', 'exclusion'] as const) {
      const planned = await manualHandler.planInTrx!(
        noOpenInvitesTrx,
        makePlanContext({
          transitionKind,
          destinationClientId: null,
          destinationContactNameId: null,
          destinationMappingId: null,
          sourceDeactivated: true,
          metadata: { user: makeUserSnapshot() },
        })
      );
      expect(planned).toEqual([]);

      // Direct block execution enforces the same boundary: zero role/session/user writes
      const directBlock = await executeSourceClientPortalBlockWithDb(
        { transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) => cb(noOpenInvitesTrx)) } as any,
        {
          tenantId: TENANT_ID,
          managedTenantId: MANAGED_TENANT_ID,
          entraTenantId: ENTRA_TENANT_ID,
          entraObjectId: ENTRA_OBJECT_ID,
          transitionKind,
          sourceClientId: CLIENT_A,
          sourceContactNameId: CONTACT_A,
          sourceMappingId: MAPPING_A,
          reason: transitionKind === 'departure' ? 'disabled_upstream' : 'excluded_by_filter',
          syncRunId: null,
          user: makeUserSnapshot(),
        },
        {
          findSourcePortalUsers: async () => [manuallyInvitedUser],
          resolveMappingPortalPolicy: async () => disabledPolicy,
          revokeAllSessionsForUser: hoisted.revokeAllSessionsMock,
        }
      );
      expect(directBlock.matchedUserIds).toEqual([]);
      expect(hoisted.revokeAllSessionsMock).not.toHaveBeenCalled();
      expect(hoisted.setUserRolesMock).not.toHaveBeenCalled();
    }

    // Entra-managed user in disabled mapping on departure -> still plans block
    const managedHandler = createEntraClientPortalTransitionEffectHandler({
      findSourcePortalUsers: async () => [entraManagedUser],
      resolveMappingPortalPolicy: async () => disabledPolicy,
    });
    const managedPlanned = await managedHandler.planInTrx!(
      noOpenInvitesTrx,
      makePlanContext({
        transitionKind: 'departure',
        destinationClientId: null,
        destinationContactNameId: null,
        destinationMappingId: null,
        sourceDeactivated: true,
        metadata: { user: makeUserSnapshot() },
      })
    );
    expect(managedPlanned.map((p) => p.phase)).toEqual(['block']);

    // Cross-client transfer A -> B even when Client A is disabled -> still plans block for manually invited user
    const transferPlanned = await manualHandler.planInTrx!(
      noOpenInvitesTrx,
      makePlanContext({
        transitionKind: 'transfer',
        metadata: {
          user: makeUserSnapshot(),
          sourcePortalPolicy: disabledPolicy,
          destinationPortalPolicy: disabledPolicy,
        },
      })
    );
    expect(transferPlanned.map((p) => p.phase)).toEqual(['block']);
  });

  it('S10 Repair Item 2c: post-commit workflow-event publish error in block phase does not fail or repeat the committed block effect', async () => {
    const trx: any = Object.assign(
      vi.fn((table: string) => {
        if (table === 'portal_invitations' || table === 'password_reset_tokens') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereNull: vi.fn(() => chain),
            select: vi.fn(async () => []),
            update: vi.fn(async () => 0),
          };
          return withTenantScope(chain);
        }
        if (table === 'portal_domain_session_otts') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereNull: vi.fn(() => chain),
            del: vi.fn(async () => 1),
          };
          return withTenantScope(chain);
        }
        if (table === 'client_portal_user_billing_profiles as access') {
          const chain: any = {
            where: vi.fn(() => chain),
            join: vi.fn(() => chain),
            select: vi.fn(() => chain),
            then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
          };
          return withTenantScope(chain);
        }
        if (table === 'users') {
          const chain: any = {
            where: vi.fn(() => chain),
            update: vi.fn(async () => 1),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      }),
      {
        isTransaction: true,
        fn: { now: vi.fn(() => 'db-now') },
        raw: vi.fn((sql: string, bindings?: unknown[]) => ({ sql, bindings })),
      }
    );

    const publishThrows = vi.fn(async () => {
      throw new Error('Unknown event type ENTRA_PORTAL_ACCESS_REMOVED (alga-2026-0002675)');
    });

    const result = await executeSourceClientPortalBlockWithDb(
      { transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) => cb(trx)) } as any,
      {
        tenantId: TENANT_ID,
        managedTenantId: MANAGED_TENANT_ID,
        entraTenantId: ENTRA_TENANT_ID,
        entraObjectId: ENTRA_OBJECT_ID,
        transitionKind: 'transfer',
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        sourceMappingId: MAPPING_A,
        reason: 'transferred_out',
        syncRunId: 'run-wf-err',
        sourcePortalPolicy: makePolicy({
          provisioningMode: 'workflow_managed',
          entitlementGroupId: 'grp-wf-a',
        }),
        user: makeUserSnapshot(),
      },
      {
        findSourcePortalUsers: async () => [
          {
            userId: 'portal-user-a',
            email: 'alice@shared.test',
            contactId: CONTACT_A,
            isInactive: false,
            metadata: { managed: true, clientId: CLIENT_A },
          },
        ],
        revokeAllSessionsForUser: hoisted.revokeAllSessionsMock,
        publishWorkflowManagedPortalEvent: publishThrows,
      }
    );

    expect(publishThrows).toHaveBeenCalledTimes(1);
    expect(result.matchedUserIds).toEqual(['portal-user-a']);
    expect(result.sessionsRevoked).toBe(2);
    expect(result.workflowEventPublished).toBeNull();
    expect(result.workflowEventPublishError).toContain('alga-2026-0002675');
  });

  it('S10 Repair Item 4: enable phase re-reads live mapping & policy and refuses stale payload when policy disabled, group changed, or mapping inactive/retargeted', async () => {
    const trxStub: any = { isTransaction: true, fn: { now: vi.fn(() => 'db-now') } };
    const knex: any = {
      transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) => cb(trxStub)),
    };

    const capturedScopes: Array<Record<string, unknown> | undefined> = [];

    // 1. Stale payload says built_in/grp-portal-b, live DB mapping is now disabled -> denied
    const resDisabled = await executeDestinationClientPortalEnableWithDb(
      knex,
      {
        tenantId: TENANT_ID,
        managedTenantId: MANAGED_TENANT_ID,
        entraTenantId: ENTRA_TENANT_ID,
        entraObjectId: ENTRA_OBJECT_ID,
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        destinationClientId: CLIENT_B,
        destinationContactNameId: CONTACT_B,
        destinationMappingId: MAPPING_B,
        syncRunId: null,
        destinationPortalPolicy: makePolicy({ provisioningMode: 'built_in', entitlementGroupId: 'grp-portal-b' }),
        user: makeUserSnapshot(),
      },
      {
        resolveMappingPortalPolicy: async (_conn, _tenantId, _mappingId, scope) => {
          capturedScopes.push(scope as Record<string, unknown> | undefined);
          return makePolicy({ provisioningMode: 'disabled', entitlementGroupId: null });
        },
      }
    );
    expect(resDisabled).toEqual({ outcome: 'denied', reason: 'mode_disabled' });
    expect(capturedScopes[0]).toEqual({
      requireActive: true,
      expectedClientId: CLIENT_B,
      expectedManagedTenantId: MANAGED_TENANT_ID,
    });

    // 2. Stale payload says grp-portal-b, live DB mapping changed entitlement group to grp-new -> denied
    const resGroupChanged = await executeDestinationClientPortalEnableWithDb(
      knex,
      {
        tenantId: TENANT_ID,
        managedTenantId: MANAGED_TENANT_ID,
        entraTenantId: ENTRA_TENANT_ID,
        entraObjectId: ENTRA_OBJECT_ID,
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        destinationClientId: CLIENT_B,
        destinationContactNameId: CONTACT_B,
        destinationMappingId: MAPPING_B,
        syncRunId: null,
        destinationPortalPolicy: makePolicy({ provisioningMode: 'built_in', entitlementGroupId: 'grp-portal-b' }),
        user: makeUserSnapshot(),
      },
      {
        resolveMappingPortalPolicy: async () =>
          makePolicy({ provisioningMode: 'built_in', entitlementGroupId: 'grp-new-b' }),
      }
    );
    expect(resGroupChanged).toEqual({ outcome: 'denied', reason: 'missing_entitlement' });

    // 3. Live destination mapping unmapped (is_active=false) or retargeted -> resolver returns null -> denied
    const resInactive = await executeDestinationClientPortalEnableWithDb(
      knex,
      {
        tenantId: TENANT_ID,
        managedTenantId: MANAGED_TENANT_ID,
        entraTenantId: ENTRA_TENANT_ID,
        entraObjectId: ENTRA_OBJECT_ID,
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        destinationClientId: CLIENT_B,
        destinationContactNameId: CONTACT_B,
        destinationMappingId: MAPPING_B,
        syncRunId: null,
        destinationPortalPolicy: makePolicy({ provisioningMode: 'built_in', entitlementGroupId: 'grp-portal-b' }),
        user: makeUserSnapshot(),
      },
      {
        resolveMappingPortalPolicy: async () => null,
      }
    );
    expect(resInactive).toEqual({ outcome: 'denied', reason: 'inactive_mapping' });
    expect(hoisted.setUserRolesMock).not.toHaveBeenCalled();
    expect(hoisted.upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S10 Repair Item 5: detects and revokes unused portal_invitations (even with zero users) and unused password_reset_tokens', async () => {
    // 1. Precheck detects unexpired unused portal_invitations even when users=[]
    const invCheckConn: any = Object.assign(
      vi.fn((table: string) => {
        if (table === 'portal_invitations') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereNull: vi.fn(() => chain),
            first: vi.fn(async () => ({ invitation_id: 'inv-pending-1' })),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      }),
      { isTransaction: true, fn: { now: vi.fn(() => 'db-now') } }
    );
    expect(
      await hasPendingSourcePortalCleanupInTrx(invCheckConn, {
        tenantId: TENANT_ID,
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        users: [],
        transitionKind: 'transfer',
      })
    ).toBe(true);

    // 2. Precheck detects unexpired unused password_reset_tokens on an already-inactive user
    const prtCheckConn: any = Object.assign(
      vi.fn((table: string) => {
        if (table === 'sessions' || table === 'portal_domain_session_otts' || table === 'portal_invitations') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereIn: vi.fn(() => chain),
            whereNull: vi.fn(() => chain),
            first: vi.fn(async () => undefined),
          };
          return withTenantScope(chain);
        }
        if (table === 'password_reset_tokens') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereIn: vi.fn(() => chain),
            whereNull: vi.fn(() => chain),
            first: vi.fn(async () => ({ token_id: 'prt-pending-1' })),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      }),
      { isTransaction: true, fn: { now: vi.fn(() => 'db-now') } }
    );
    expect(
      await hasPendingSourcePortalCleanupInTrx(prtCheckConn, {
        tenantId: TENANT_ID,
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        users: [
          {
            userId: 'portal-user-a',
            email: 'alice@shared.test',
            contactId: CONTACT_A,
            isInactive: true,
            metadata: { managed: true, clientId: CLIENT_A },
          },
        ],
        transitionKind: 'departure',
      })
    ).toBe(true);

    // 3. Block revokes unused portal_invitations even when zero users exist
    const invitationUpdates: Array<Record<string, unknown>> = [];
    const invOnlyTrx: any = Object.assign(
      vi.fn((table: string) => {
        if (table === 'portal_invitations') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereNull: vi.fn(() => chain),
            select: vi.fn(async () => [{ invitation_id: 'inv-pending-1', metadata: { existing: 1 } }]),
            update: vi.fn(async (patch: Record<string, unknown>) => {
              invitationUpdates.push(patch);
              return 1;
            }),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      }),
      {
        isTransaction: true,
        fn: { now: vi.fn(() => 'db-now') },
        raw: vi.fn((sql: string, bindings?: unknown[]) => ({ sql, bindings })),
      }
    );

    const invBlockRes = await executeSourceClientPortalBlockWithDb(
      { transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) => cb(invOnlyTrx)) } as any,
      {
        tenantId: TENANT_ID,
        managedTenantId: MANAGED_TENANT_ID,
        entraTenantId: ENTRA_TENANT_ID,
        entraObjectId: ENTRA_OBJECT_ID,
        transitionKind: 'transfer',
        sourceClientId: CLIENT_A,
        sourceContactNameId: CONTACT_A,
        sourceMappingId: MAPPING_A,
        reason: 'transferred_out',
        syncRunId: null,
        sourcePortalPolicy: makePolicy({ provisioningMode: 'built_in' }),
        user: makeUserSnapshot(),
      },
      {
        findSourcePortalUsers: async () => [],
      }
    );

    expect(invBlockRes.matchedUserIds).toEqual([]);
    expect(invBlockRes.invitationsRevoked).toBe(1);
    expect(invitationUpdates).toHaveLength(1);
    const mergedInvMeta = JSON.parse(
      (invitationUpdates[0].metadata as { bindings: [string] }).bindings[0]
    );
    expect(mergedInvMeta).toMatchObject({
      existing: 1,
      revoked: true,
      revoked_reason: 'entra_transition_block',
      transition_kind: 'transfer',
    });
  });
});
