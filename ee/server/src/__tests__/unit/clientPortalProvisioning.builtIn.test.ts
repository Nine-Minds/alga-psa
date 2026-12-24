import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL } from '@alga-psa/auth/lib/sso/microsoftOAuthLinkIdentity';
import type { EntraSyncUser } from '@ee/lib/integrations/entra/sync/types';

const createTenantKnexMock = vi.fn();
const runWithTenantMock = vi.fn();
const upsertOAuthAccountLinkMock = vi.fn();
const hashPasswordMock = vi.fn();

/**
 * Provisioning resolves the role of a new portal account through
 * resolveInitialPortalRoleId and writes it through addUserRoles, both from
 * @alga-psa/db: the resolver uses the configured default role, regardless of
 * the contact's invitation pre-mark. The write carries flag sync, so the
 * assigned role wins from the first write (alga-2026-0003347).
 *
 * Both are faked here against the fixtures below, mirroring their contracts —
 * the real decision table is pinned in
 * packages/db/src/lib/clientPortalAdminFlag.test.ts and the real write in
 * userRoleWrites.test.ts. What this suite checks is which role provisioning
 * ends up assigning, and that it asks the shared resolver rather than looking a
 * role up itself (the harness has no `roles` table at all).
 */
const userRoleWrites = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  replacements: [] as Array<{ tenant: string; userId: string; roleIds: string[] }>,
}));
const portalRoleFixture = vi.hoisted(() => ({
  adminRoleId: null as string | null,
  defaultRoleId: null as string | null,
  preMarkedContactIds: [] as string[],
  resolverCalls: [] as Array<{ tenant: string; contactId: string; defaultRoleName?: string }>,
  linkSyncs: [] as Array<{ tenant: string; userId: string; previousContactId: string | null }>,
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('@alga-psa/db')),
  assertClientPortalContactAvailable: vi.fn(async () => undefined),
  addUserRoles: vi.fn(async (_trx: unknown, tenant: string, userId: string, roleIds: string[]) => {
    const rows = roleIds.map((roleId) => ({ tenant, user_id: userId, role_id: roleId }));
    userRoleWrites.rows.push(...rows);
    return rows;
  }),
  setUserRoles: vi.fn(async (_trx: unknown, tenant: string, userId: string, roleIds: string[]) => {
    userRoleWrites.replacements.push({ tenant, userId, roleIds: [...roleIds] });
  }),
  resolveInitialPortalRoleId: vi.fn(async (
    _trx: unknown,
    tenant: string,
    contactId: string,
    defaultRoleName?: string
  ) => {
    portalRoleFixture.resolverCalls.push({ tenant, contactId, defaultRoleName });
    return portalRoleFixture.preMarkedContactIds.includes(contactId)
      ? portalRoleFixture.adminRoleId ?? portalRoleFixture.defaultRoleId
      : portalRoleFixture.defaultRoleId;
  }),
  syncContactClientAdminFlagsForUserLinkChange: vi.fn(async (
    _trx: unknown,
    tenant: string,
    userId: string,
    previousContactId: string | null
  ) => {
    portalRoleFixture.linkSyncs.push({ tenant, userId, previousContactId });
  }),
}));

vi.mock('@/lib/db', () => ({
  createTenantKnex: createTenantKnexMock,
  runWithTenant: runWithTenantMock,
}));

vi.mock('@ee/lib/auth/oauthAccountLinks', () => ({
  upsertOAuthAccountLink: upsertOAuthAccountLinkMock,
  OAuthAccountLinkConflictError: class OAuthAccountLinkConflictError extends Error {},
}));

vi.mock('@alga-psa/core/encryption', () => ({
  hashPassword: hashPasswordMock,
}));

function buildUser(overrides: Partial<EntraSyncUser> = {}): EntraSyncUser {
  return {
    entraTenantId: 'entra-tenant-201',
    entraObjectId: 'entra-object-201',
    userPrincipalName: 'user201@example.com',
    email: 'user201@example.com',
    displayName: 'User 201',
    givenName: 'User',
    surname: 'TwoZeroOne',
    accountEnabled: true,
    jobTitle: null,
    mobilePhone: null,
    businessPhones: [],
    raw: {},
    ...overrides,
  };
}

function setupKnexHarness(params: {
  existingContactUsers?: Array<{
    user_id: string;
    email: string;
    is_inactive?: boolean;
    client_portal_entra_metadata?: Record<string, unknown> | null;
  }>;
  emailMatches?: Array<{
    user_id: string;
    email?: string;
    contact_id: string | null;
    is_inactive?: boolean;
    client_portal_entra_metadata?: Record<string, unknown> | null;
  }>;
  releasedTransferMatches?: Array<{
    user_id: string;
    email?: string;
    contact_id: string | null;
    is_inactive?: boolean;
    client_portal_entra_metadata?: Record<string, unknown> | null;
  }>;
  existingUserRoleIds?: string[];
  nonDestinationBillingProfileIds?: string[];
  emailConflictUserId?: string | null;
  existingMicrosoftLinkUserId?: string | null;
  existingUserMicrosoftAccountId?: string | null;
  roleIdForDefaultRole?: string | null;
  roleIdForClientAdminRole?: string | null;
  preMarkedContactIds?: string[];
}) {
  const updates: Array<Record<string, unknown>> = [];
  const inserts: Array<Record<string, unknown>> = [];
  const revokedSessionsForUserIds: string[] = [];
  const clearedOttsForUserIds: string[] = [];
  const clearedBillingProfileIds: string[] = [];
  const userRoleInserts = userRoleWrites.rows;
  const userRoleReplacements = userRoleWrites.replacements;
  userRoleInserts.length = 0;
  userRoleReplacements.length = 0;

  portalRoleFixture.defaultRoleId = params.roleIdForDefaultRole ?? null;
  portalRoleFixture.adminRoleId = params.roleIdForClientAdminRole ?? null;
  portalRoleFixture.preMarkedContactIds = params.preMarkedContactIds ?? [];
  portalRoleFixture.resolverCalls.length = 0;
  portalRoleFixture.linkSyncs.length = 0;

  // Existing users retain a role by default (matching steady-state lifecycle
  // deactivation such as T134/F055); tests simulating post-S10-block reactivation
  // pass `existingUserRoleIds: []`.
  const existingUserRoleIds = params.existingUserRoleIds ?? ['role-existing-default'];

  const usersWhereMock = vi.fn((filter?: Record<string, unknown>) => {
    const isByUserIdLookup = Boolean(filter && typeof filter.user_id === 'string');
    const selectOrderByMock = vi.fn(async () => {
      if (isByUserIdLookup) {
        const targetId = String(filter?.user_id ?? '');
        const found = (params.releasedTransferMatches ?? []).filter(
          (row) => row.user_id === targetId
        );
        return found;
      }
      return params.existingContactUsers ?? [];
    });
    const emailConflictFirstMock = vi.fn(async () =>
      params.emailConflictUserId ? { user_id: params.emailConflictUserId } : undefined
    );
    const chain: any = {
      select: vi.fn(() => ({
        orderBy: selectOrderByMock,
      })),
      andWhereRaw: vi.fn((sql: string) => {
        const isProvenanceLookup =
          typeof sql === 'string' && sql.includes('transferred_out');
        return {
          select: vi.fn(() => ({
            orderBy: vi.fn(async () =>
              isProvenanceLookup
                ? (params.releasedTransferMatches ?? [])
                : (params.emailMatches ?? [])
            ),
          })),
          first: vi.fn(async () =>
            params.emailConflictUserId ? { user_id: params.emailConflictUserId } : undefined
          ),
          whereNot: vi.fn((_field: string, value: string) => ({
            first: vi.fn(async () =>
              params.emailConflictUserId && params.emailConflictUserId !== value
                ? emailConflictFirstMock()
                : undefined
            ),
          })),
        };
      }),
      update: vi.fn(async (payload: Record<string, unknown>) => {
        updates.push(payload);
        return 1;
      }),
    };
    return chain;
  });

  const usersInsertMock = vi.fn((payload: Record<string, unknown>) => {
    inserts.push(payload);
    return {
      returning: vi.fn(async () => [{ user_id: 'created-user-201' }]),
    };
  });

  const trxFn: any = vi.fn((table: string) => {
    if (table !== 'users') {
      throw new Error(`Unexpected table ${table}`);
    }
    return {
      where: usersWhereMock,
      insert: usersInsertMock,
    };
  });
  const userAuthAccountsRawFilters: Array<{ sql: string; bindings: unknown[] }> = [];
  const userAuthAccountsWhereMock = vi.fn((filter?: Record<string, unknown>) => {
    let excludedUserId: string | null = null;
    const isByUserIdLookup = Boolean(filter && 'user_id' in filter);
    const chain: any = {
      where: vi.fn(() => chain),
      andWhereRaw: vi.fn((sql: string, bindings: unknown[]) => {
        userAuthAccountsRawFilters.push({ sql, bindings });
        return chain;
      }),
      whereNot: vi.fn((_field: string, value: string) => {
        excludedUserId = value;
        return chain;
      }),
      first: vi.fn(async () => {
        if (isByUserIdLookup) {
          return params.existingUserMicrosoftAccountId
            ? { provider_account_id: params.existingUserMicrosoftAccountId }
            : undefined;
        }
        return params.existingMicrosoftLinkUserId &&
          params.existingMicrosoftLinkUserId !== excludedUserId
          ? { user_id: params.existingMicrosoftLinkUserId }
          : undefined;
      }),
    };
    return chain;
  });
  trxFn.mockImplementation((table: string) => {
    if (table === 'users') {
      return {
        where: usersWhereMock,
        insert: usersInsertMock,
      };
    }
    if (table === 'user_auth_accounts') {
      return {
        where: userAuthAccountsWhereMock,
      };
    }
    if (table === 'user_roles') {
      const chain: any = {
        where: vi.fn(() => chain),
        first: vi.fn(async () =>
          existingUserRoleIds.length > 0 ? { role_id: existingUserRoleIds[0] } : undefined
        ),
      };
      return chain;
    }
    if (table === 'sessions') {
      let currentUserId = '';
      const chain: any = {
        where: vi.fn((filter: Record<string, unknown>) => {
          if (typeof filter?.user_id === 'string') {
            currentUserId = filter.user_id;
          }
          return chain;
        }),
        whereNull: vi.fn(() => chain),
        update: vi.fn(() => chain),
        returning: vi.fn(async () => {
          revokedSessionsForUserIds.push(currentUserId);
          return [{ session_id: `sess-${currentUserId}` }];
        }),
      };
      return chain;
    }
    if (table === 'portal_domain_session_otts') {
      let currentUserId = '';
      const chain: any = {
        where: vi.fn((filter: Record<string, unknown>) => {
          if (typeof filter?.user_id === 'string') {
            currentUserId = filter.user_id;
          }
          return chain;
        }),
        whereNull: vi.fn(() => chain),
        del: vi.fn(async () => {
          clearedOttsForUserIds.push(currentUserId);
          return 1;
        }),
      };
      return chain;
    }
    if (table === 'password_reset_tokens') {
      const chain: any = {
        where: vi.fn(() => chain),
        whereNull: vi.fn(() => chain),
        select: vi.fn(async () => []),
        update: vi.fn(async () => 0),
      };
      return chain;
    }
    if (table === 'client_portal_user_billing_profiles as access') {
      const chain: any = {
        where: vi.fn(() => chain),
        whereNot: vi.fn(() => chain),
        join: vi.fn(() => chain),
        select: vi.fn(() => chain),
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve(
            (params.nonDestinationBillingProfileIds ?? []).map((id) => ({
              billing_profile_id: id,
            }))
          ).then(resolve),
      };
      return chain;
    }
    if (table === 'client_portal_user_billing_profiles') {
      const chain: any = {
        where: vi.fn(() => chain),
        whereIn: vi.fn((_col: string, ids: string[]) => {
          clearedBillingProfileIds.push(...ids);
          return chain;
        }),
        del: vi.fn(async () => clearedBillingProfileIds.length),
      };
      return chain;
    }
    // No `roles` table on purpose: the role of a new portal account is
    // resolved through the shared resolver using the configured default.
    // A direct role lookup here would fail.
    throw new Error(`Unexpected table ${table}`);
  });

  // Stands in for knex.transaction(): the role write refuses to run outside one.
  trxFn.isTransaction = true;
  trxFn.fn = { now: vi.fn(() => 'db-now') };
  trxFn.raw = vi.fn((value: string) => value);

  createTenantKnexMock.mockResolvedValue({
    knex: {
      transaction: vi.fn(async (cb: (trx: any) => Promise<unknown>) => cb(trxFn)),
    },
  });

  return {
    updates,
    inserts,
    userRoleInserts,
    userRoleReplacements,
    userAuthAccountsRawFilters,
    revokedSessionsForUserIds,
    clearedOttsForUserIds,
    clearedBillingProfileIds,
  };
}

describe('clientPortalProvisioning built-in mutations', () => {
  beforeEach(() => {
    vi.resetModules();
    createTenantKnexMock.mockReset();
    runWithTenantMock.mockReset();
    upsertOAuthAccountLinkMock.mockReset();
    hashPasswordMock.mockReset();
    runWithTenantMock.mockImplementation(async (_tenant: string, fn: () => Promise<unknown>) => fn());
    upsertOAuthAccountLinkMock.mockResolvedValue(undefined);
    hashPasswordMock.mockResolvedValue('hashed-unusable-sso-password');
  });

  it('T122/F041/F046: uses existing client portal user linked to reconciled contact and upserts Microsoft OAuth link', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [{ user_id: 'existing-user-201', email: 'user201@example.com' }],
      emailMatches: [],
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-201',
        clientId: 'client-201',
        managedTenantId: 'managed-201',
        contactNameId: 'contact-201',
        defaultRoleName: 'User',
      },
      buildUser()
    );

    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-201',
        userId: 'existing-user-201',
        provider: 'microsoft',
        providerAccountId: 'entra-object-201',
      }),
      expect.any(Function)
    );
    expect(harness.updates[0]).toMatchObject({
      is_inactive: 'is_inactive',
      client_portal_entra_metadata: expect.objectContaining({
        managed: true,
        entraTenantId: 'entra-tenant-201',
        entraObjectId: 'entra-object-201',
      }),
    });
  });

  it('T123/F042: safely links an existing tenant client user by email when it has no conflicting contact linkage', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [{ user_id: 'email-user-202', contact_id: null }],
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-202',
        clientId: 'client-202',
        managedTenantId: 'managed-202',
        contactNameId: 'contact-202',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: 'entra-object-202', email: 'user202@example.com', userPrincipalName: 'user202@example.com' })
    );

    expect(harness.updates).toHaveLength(1);
    expect(harness.updates[0]).toMatchObject({
      contact_id: 'contact-202',
      email: 'user202@example.com',
      username: 'user202@example.com',
      is_inactive: 'is_inactive',
      client_portal_entra_metadata: expect.objectContaining({
        managed: true,
        managedTenantId: 'managed-202',
        entraObjectId: 'entra-object-202',
      }),
    });
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'email-user-202', providerAccountId: 'entra-object-202' }),
      expect.any(Function)
    );
  });

  it('T124/F043/F044/F045: creates a client portal user for entitled reconciled contact when no existing user is found', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [],
      roleIdForDefaultRole: 'role-user-203',
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-203',
        clientId: 'client-203',
        managedTenantId: 'managed-203',
        contactNameId: 'contact-203',
        defaultRoleName: 'User',
      },
      buildUser({
        entraObjectId: 'entra-object-203',
        email: 'user203@example.com',
        userPrincipalName: 'user203@example.com',
      })
    );

    expect(harness.inserts).toHaveLength(1);
    expect(harness.inserts[0]).toMatchObject({
      tenant: 'tenant-203',
      user_type: 'client',
      contact_id: 'contact-203',
      email: 'user203@example.com',
      username: 'user203@example.com',
      hashed_password: 'hashed-unusable-sso-password',
      is_inactive: false,
      client_portal_entra_metadata: expect.objectContaining({
        managed: true,
        managedTenantId: 'managed-203',
        entraTenantId: 'entra-tenant-201',
      }),
    });
    expect(hashPasswordMock).toHaveBeenCalledTimes(1);
    expect(harness.userRoleInserts).toEqual([
      {
        tenant: 'tenant-203',
        user_id: 'created-user-201',
        role_id: 'role-user-203',
      },
    ]);
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'created-user-201', providerAccountId: 'entra-object-203' }),
      expect.any(Function)
    );
  });

  it('T129/F049: returns conflict skip when multiple client portal users already map to the reconciled contact', async () => {
    setupKnexHarness({
      existingContactUsers: [
        { user_id: 'user-a', email: 'dup@example.com' },
        { user_id: 'user-b', email: 'dup@example.com' },
      ],
      emailMatches: [],
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const result = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-204',
        clientId: 'client-204',
        managedTenantId: 'managed-204',
        contactNameId: 'contact-204',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: 'entra-object-204' })
    );

    expect(result).toEqual({ outcome: 'skipped_conflict', reason: 'contact_conflict' });
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('T130/F049: returns conflict skip when Microsoft account link already belongs to another user', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [{ user_id: 'contact-user-205', email: 'user205@example.com' }],
      emailMatches: [],
      existingMicrosoftLinkUserId: 'different-user-205',
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const result = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-205',
        clientId: 'client-205',
        managedTenantId: 'managed-205',
        contactNameId: 'contact-205',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: 'entra-object-205', email: 'user205@example.com' })
    );

    expect(result).toEqual({ outcome: 'skipped_conflict', reason: 'oauth_link_conflict' });
    expect(harness.updates).toEqual([]);
    expect(harness.inserts).toEqual([]);
    expect(harness.userRoleInserts).toEqual([]);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('skips existing contact-linked portal user update when the target email belongs to another tenant user', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [{ user_id: 'contact-user-208', email: 'old208@example.com' }],
      emailMatches: [],
      emailConflictUserId: 'other-user-208',
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const result = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-208',
        clientId: 'client-208',
        managedTenantId: 'managed-208',
        contactNameId: 'contact-208',
        defaultRoleName: 'User',
      },
      buildUser({
        entraObjectId: 'entra-object-208',
        email: 'new208@example.com',
        userPrincipalName: 'new208@example.com',
      })
    );

    expect(result).toEqual({ outcome: 'skipped_conflict', reason: 'email_conflict' });
    expect(harness.updates).toEqual([]);
    expect(harness.inserts).toEqual([]);
    expect(harness.userRoleInserts).toEqual([]);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('skips new portal user provisioning when the target email belongs to another tenant user', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [],
      emailConflictUserId: 'internal-user-209',
      roleIdForDefaultRole: 'role-user-209',
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const result = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-209',
        clientId: 'client-209',
        managedTenantId: 'managed-209',
        contactNameId: 'contact-209',
        defaultRoleName: 'User',
      },
      buildUser({
        entraObjectId: 'entra-object-209',
        email: 'internal209@example.com',
        userPrincipalName: 'internal209@example.com',
      })
    );

    expect(result).toEqual({ outcome: 'skipped_conflict', reason: 'email_conflict' });
    expect(harness.updates).toEqual([]);
    expect(harness.inserts).toEqual([]);
    expect(harness.userRoleInserts).toEqual([]);
    expect(hashPasswordMock).not.toHaveBeenCalled();
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('T134/F055: reactivates lifecycle-deactivated Entra-managed portal users when entitlement returns', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [{
        user_id: 'managed-inactive-206',
        email: 'user206@example.com',
        is_inactive: true,
        client_portal_entra_metadata: {
          managed: true,
          lifecycle: { state: 'deactivated', owner: 'entra_sync', reason: 'missing_entitlement' },
        },
      }],
      emailMatches: [],
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-206',
        clientId: 'client-206',
        managedTenantId: 'managed-206',
        contactNameId: 'contact-206',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: 'entra-object-206', email: 'user206@example.com' })
    );

    expect(harness.updates[0]).toMatchObject({
      is_inactive: false,
      client_portal_entra_metadata: expect.objectContaining({
        lifecycle: expect.objectContaining({
          state: 'active',
          owner: 'entra_sync',
          reason: 'entitlement_restored',
        }),
      }),
    });
    expect(harness.userRoleInserts).toHaveLength(0);
  });

  it('T135/F053: does not reactivate manually deactivated portal users during entitlement return', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [{
        user_id: 'manual-inactive-207',
        email: 'user207@example.com',
        is_inactive: true,
        client_portal_entra_metadata: {
          managed: true,
          lifecycle: { state: 'deactivated', owner: 'manual', reason: 'staff_action' },
        },
      }],
      emailMatches: [],
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-207',
        clientId: 'client-207',
        managedTenantId: 'managed-207',
        contactNameId: 'contact-207',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: 'entra-object-207', email: 'user207@example.com' })
    );

    expect(harness.updates[0]).toMatchObject({
      is_inactive: 'is_inactive',
    });
  });

  it('T021/F063/F064/F065: assigns configured default role only for newly created users', async () => {
    const createHarness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [],
      roleIdForDefaultRole: 'role-admin-entra',
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-221',
        clientId: 'client-221',
        managedTenantId: 'managed-221',
        contactNameId: 'contact-221',
        defaultRoleName: 'Admin',
      },
      buildUser({
        entraObjectId: 'entra-object-221',
        email: 'user221@example.com',
        userPrincipalName: 'user221@example.com',
      })
    );
    expect(createHarness.userRoleInserts).toEqual([
      {
        tenant: 'tenant-221',
        user_id: 'created-user-201',
        role_id: 'role-admin-entra',
      },
    ]);

    const existingHarness = setupKnexHarness({
      existingContactUsers: [{ user_id: 'existing-user-221', email: 'user221@example.com' }],
      emailMatches: [],
      roleIdForDefaultRole: 'role-user-entra',
    });
    await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-221',
        clientId: 'client-221',
        managedTenantId: 'managed-221',
        contactNameId: 'contact-221',
        defaultRoleName: 'User',
      },
      buildUser({
        entraObjectId: 'entra-object-221',
        email: 'user221@example.com',
        userPrincipalName: 'user221@example.com',
      })
    );
    expect(existingHarness.userRoleInserts).toHaveLength(0);
  });

  // alga-2026-0003347: the role an account is created with decides the linked
  // contact's portal-admin flag from the moment the account exists, so the
  // configured default must win over a pre-mark. The flag is derived from the role.
  it('uses the configured User role even for a pre-marked contact', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [],
      roleIdForDefaultRole: 'role-user-preseed',
      roleIdForClientAdminRole: 'role-admin-preseed',
      preMarkedContactIds: ['contact-preseed'],
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-preseed',
        clientId: 'client-preseed',
        managedTenantId: 'managed-preseed',
        contactNameId: 'contact-preseed',
        defaultRoleName: 'User',
      },
      buildUser({
        entraObjectId: 'entra-object-preseed',
        email: 'preseed@example.com',
        userPrincipalName: 'preseed@example.com',
      })
    );

    // No invitation pre-mark is consulted; provisioning uses its configured default.
    expect(portalRoleFixture.resolverCalls).toEqual([
      { tenant: 'tenant-preseed', contactId: null, defaultRoleName: 'User' },
    ]);
    // The configured role goes through addUserRoles; its flag derivation clears the pre-seed.
    expect(harness.userRoleInserts).toEqual([
      { tenant: 'tenant-preseed', user_id: 'created-user-201', role_id: 'role-user-preseed' },
    ]);
    // No contacts write of its own: the flag is derived, never set here.
    expect(harness.updates.some((update) => 'is_client_admin' in update)).toBe(false);
  });

  it('creates the account of an unmarked contact with the configured default role', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [],
      roleIdForDefaultRole: 'role-user-plain',
      roleIdForClientAdminRole: 'role-admin-plain',
      preMarkedContactIds: [],
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-plain',
        clientId: 'client-plain',
        managedTenantId: 'managed-plain',
        contactNameId: 'contact-plain',
        defaultRoleName: 'User',
      },
      buildUser({
        entraObjectId: 'entra-object-plain',
        email: 'plain@example.com',
        userPrincipalName: 'plain@example.com',
      })
    );

    expect(harness.userRoleInserts).toEqual([
      { tenant: 'tenant-plain', user_id: 'created-user-201', role_id: 'role-user-plain' },
    ]);
    expect(harness.updates.some((update) => 'is_client_admin' in update)).toBe(false);
  });

  // Adopting an existing by-email account for this contact changes
  // users.contact_id and writes no role, so the flag of the contact it now
  // points at has to be re-derived from the roles that account already holds.
  it('re-derives the contact portal-admin flag when it adopts an existing account', async () => {
    setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [{ user_id: 'email-user-link', contact_id: null }],
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-link',
        clientId: 'client-link',
        managedTenantId: 'managed-link',
        contactNameId: 'contact-link',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: 'entra-object-link', email: 'link@example.com', userPrincipalName: 'link@example.com' })
    );

    expect(portalRoleFixture.linkSyncs).toEqual([
      { tenant: 'tenant-link', userId: 'email-user-link', previousContactId: null },
    ]);
  });

  it('skips new portal user provisioning when configured default role does not exist', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [],
      roleIdForDefaultRole: null,
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const result = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-role-missing',
        clientId: 'client-role-missing',
        managedTenantId: 'managed-role-missing',
        contactNameId: 'contact-role-missing',
        defaultRoleName: 'Missing Role',
      },
      buildUser({
        entraObjectId: 'entra-object-role-missing',
        email: 'role-missing@example.com',
        userPrincipalName: 'role-missing@example.com',
      })
    );

    expect(result).toEqual({ outcome: 'skipped_conflict', reason: 'role_conflict' });
    expect(harness.inserts).toEqual([]);
    expect(harness.userRoleInserts).toEqual([]);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('F032/F035: persists owning clientId and mappingId in metadata and OAuth link metadata', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [],
      roleIdForDefaultRole: 'role-user-s9',
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const result = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-s9',
        clientId: 'client-alpha',
        managedTenantId: 'managed-shared',
        mappingId: 'mapping-alpha',
        contactNameId: 'contact-alpha',
        defaultRoleName: 'User',
      },
      buildUser({
        entraObjectId: 'entra-obj-alpha',
        email: 'alpha@example.com',
        userPrincipalName: 'alpha@example.com',
        clientPortalEntitlement: {
          groupId: 'group-alpha',
          membershipMode: 'transitive',
          isMember: true,
        },
      })
    );

    expect(result).toEqual({ outcome: 'provisioned' });
    expect(harness.inserts[0]).toMatchObject({
      client_portal_entra_metadata: expect.objectContaining({
        managed: true,
        clientId: 'client-alpha',
        mappingId: 'mapping-alpha',
        managedTenantId: 'managed-shared',
        entraObjectId: 'entra-obj-alpha',
      }),
    });
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-s9',
        provider: 'microsoft',
        providerAccountId: 'entra-obj-alpha',
        metadata: expect.objectContaining({
          source: 'entra_sync',
          clientId: 'client-alpha',
          mappingId: 'mapping-alpha',
          entitlementGroupId: 'group-alpha',
        }),
      }),
      expect.any(Function)
    );
  });

  it('F035: returns oauth_link_conflict before mutating when resolved portal user is already linked to a different Microsoft oid', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [{ user_id: 'portal-user-existing', email: 'user@example.com' }],
      emailMatches: [],
      existingUserMicrosoftAccountId: '11111111-2222-4333-8444-555555555555',
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const result = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-s9',
        clientId: 'client-alpha',
        managedTenantId: 'managed-shared',
        mappingId: 'mapping-alpha',
        contactNameId: 'contact-alpha',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: '66666666-7777-4888-8999-aaaaaaaaaaaa', email: 'user@example.com' })
    );

    expect(result).toEqual({ outcome: 'skipped_conflict', reason: 'oauth_link_conflict' });
    expect(harness.updates).toEqual([]);
    expect(harness.inserts).toEqual([]);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('F035: refuses unlinked-by-email adoption when orphaned portal user carries conflicting Entra clientId or objectId metadata', async () => {
    const conflictingClientHarness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [{
        user_id: 'orphan-sibling-user',
        email: 'orphan@example.com',
        contact_id: null,
        client_portal_entra_metadata: {
          managed: true,
          clientId: 'client-sibling-other',
          entraTenantId: 'entra-tenant-201',
          entraObjectId: 'entra-obj-orphan',
        },
      }],
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const clientConflict = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-s9',
        clientId: 'client-alpha',
        managedTenantId: 'managed-shared',
        contactNameId: 'contact-alpha',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: 'entra-obj-orphan', email: 'orphan@example.com' })
    );

    expect(clientConflict).toEqual({ outcome: 'skipped_conflict', reason: 'email_conflict' });
    expect(conflictingClientHarness.updates).toEqual([]);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    const conflictingObjectHarness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [{
        user_id: 'orphan-other-oid-user',
        email: 'orphan@example.com',
        contact_id: null,
        client_portal_entra_metadata: {
          managed: true,
          clientId: 'client-alpha',
          entraTenantId: 'entra-tenant-201',
          entraObjectId: 'entra-obj-different',
        },
      }],
    });

    const oidConflict = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-s9',
        clientId: 'client-alpha',
        managedTenantId: 'managed-shared',
        contactNameId: 'contact-alpha',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: 'entra-obj-expected', email: 'orphan@example.com' })
    );

    expect(oidConflict).toEqual({ outcome: 'skipped_conflict', reason: 'oauth_link_conflict' });
    expect(conflictingObjectHarness.updates).toEqual([]);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S9/F035: performs case-insensitive reverse Microsoft OAuth link lookup for mixed-case Entra object IDs', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [],
      existingMicrosoftLinkUserId: 'other-user-mixed-case',
      roleIdForDefaultRole: 'role-user-s9',
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const result = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-s9',
        clientId: 'client-alpha',
        managedTenantId: 'managed-shared',
        contactNameId: 'contact-alpha',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: '\tENTRA-OBJ-MIXED-CASE\n', email: 'mixed@example.com' })
    );

    expect(result).toEqual({ outcome: 'skipped_conflict', reason: 'oauth_link_conflict' });
    expect(harness.userAuthAccountsRawFilters).toContainEqual({
      sql: MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL,
      bindings: ['entra-obj-mixed-case'],
    });
    expect(harness.inserts).toEqual([]);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S9/legacy-placeholder: upgrades an existing portal user holding a legacy Microsoft user_id placeholder in place', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [{ user_id: 'portal-user-legacy', email: 'legacy@example.com' }],
      emailMatches: [],
      existingUserMicrosoftAccountId: '  PORTAL-USER-LEGACY  ',
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const result = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-s9',
        clientId: 'client-alpha',
        managedTenantId: 'managed-shared',
        mappingId: 'mapping-alpha',
        contactNameId: 'contact-alpha',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: 'entra-oid-real-upgrade', email: 'legacy@example.com' })
    );

    expect(result).toEqual({ outcome: 'provisioned' });
    expect(harness.updates).toHaveLength(1);
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-s9',
        userId: 'portal-user-legacy',
        provider: 'microsoft',
        providerAccountId: 'entra-oid-real-upgrade',
      }),
      expect.any(Function)
    );
  });

  it('S9/legacy-placeholder: still rejects reverse oauth_link_conflict when a placeholder-holding user targets an entraObjectId owned by another user', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [{ user_id: 'portal-user-legacy', email: 'legacy@example.com' }],
      emailMatches: [],
      existingUserMicrosoftAccountId: '  PORTAL-USER-LEGACY  ',
      existingMicrosoftLinkUserId: 'other-user-owning-oid',
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const result = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-s9',
        clientId: 'client-alpha',
        managedTenantId: 'managed-shared',
        mappingId: 'mapping-alpha',
        contactNameId: 'contact-alpha',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: 'entra-oid-owned-by-other', email: 'legacy@example.com' })
    );

    expect(result).toEqual({ outcome: 'skipped_conflict', reason: 'oauth_link_conflict' });
    expect(harness.updates).toEqual([]);
    expect(harness.inserts).toEqual([]);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S10 Defect 1: restores configured default portal role when reactivating an Entra-deactivated user whose roles were cleared by S10 block', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [{
        user_id: 'departed-user-s10',
        email: 'returned@example.com',
        is_inactive: true,
        client_portal_entra_metadata: {
          managed: true,
          clientId: 'client-alpha',
          entraTenantId: 'entra-tenant-201',
          entraObjectId: 'entra-obj-returned',
          lifecycle: { state: 'deactivated', owner: 'entra_sync', reason: 'disabled_upstream' },
        },
      }],
      emailMatches: [],
      existingUserRoleIds: [],
      roleIdForDefaultRole: 'role-user-default',
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const result = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-s10',
        clientId: 'client-alpha',
        managedTenantId: 'managed-shared',
        mappingId: 'mapping-alpha',
        contactNameId: 'contact-alpha',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: 'entra-obj-returned', email: 'returned@example.com' })
    );

    expect(result).toEqual({ outcome: 'provisioned' });
    expect(portalRoleFixture.resolverCalls).toEqual([
      { tenant: 'tenant-s10', contactId: null, defaultRoleName: 'User' },
    ]);
    expect(harness.updates).toHaveLength(1);
    expect(harness.updates[0]).toMatchObject({
      is_inactive: false,
      client_portal_entra_metadata: expect.objectContaining({
        clientId: 'client-alpha',
        mappingId: 'mapping-alpha',
        lifecycle: expect.objectContaining({
          state: 'active',
          owner: 'entra_sync',
          reason: 'entitlement_restored',
        }),
      }),
    });
    expect(harness.userRoleInserts).toEqual([
      { tenant: 'tenant-s10', user_id: 'departed-user-s10', role_id: 'role-user-default' },
    ]);
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledTimes(1);
  });

  it('S10 Defect 1: returns role_conflict with zero mutation when reactivating a zero-role user whose defaultRoleName cannot be resolved', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [{
        user_id: 'departed-user-bad-role',
        email: 'badrole@example.com',
        is_inactive: true,
        client_portal_entra_metadata: {
          managed: true,
          clientId: 'client-alpha',
          entraTenantId: 'entra-tenant-201',
          entraObjectId: 'entra-obj-bad-role',
          lifecycle: { state: 'deactivated', owner: 'entra_sync', reason: 'excluded_by_filter' },
        },
      }],
      emailMatches: [],
      existingUserRoleIds: [],
      roleIdForDefaultRole: null,
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const result = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-s10',
        clientId: 'client-alpha',
        managedTenantId: 'managed-shared',
        mappingId: 'mapping-alpha',
        contactNameId: 'contact-alpha',
        defaultRoleName: 'Missing Role',
      },
      buildUser({ entraObjectId: 'entra-obj-bad-role', email: 'badrole@example.com' })
    );

    expect(result).toEqual({ outcome: 'skipped_conflict', reason: 'role_conflict' });
    expect(harness.updates).toEqual([]);
    expect(harness.userRoleInserts).toEqual([]);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S10 Defect 2: claims and re-binds a verified released transferred-out user on late destination entitlement (same email)', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [{
        user_id: 'transferred-user-b',
        email: 'moved@example.com',
        contact_id: null,
        is_inactive: true,
        client_portal_entra_metadata: {
          managed: true,
          clientId: null,
          mappingId: null,
          entraTenantId: 'entra-tenant-201',
          entraObjectId: 'entra-obj-moved',
          transferredOutFromClientId: 'client-alpha',
          transferredOutFromContactId: 'contact-alpha',
          lifecycle: { state: 'deactivated', owner: 'entra_sync', reason: 'transferred_out' },
        },
      }],
      nonDestinationBillingProfileIds: ['bp-stale-client-a'],
      roleIdForDefaultRole: 'role-client-b-user',
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const result = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-s10',
        clientId: 'client-beta',
        managedTenantId: 'managed-shared',
        mappingId: 'mapping-beta',
        contactNameId: 'contact-beta',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: 'entra-obj-moved', email: 'moved@example.com' })
    );

    expect(result).toEqual({ outcome: 'provisioned' });
    expect(harness.revokedSessionsForUserIds).toEqual(['transferred-user-b']);
    expect(harness.clearedOttsForUserIds).toEqual(['transferred-user-b']);
    expect(harness.clearedBillingProfileIds).toEqual(['bp-stale-client-a']);
    expect(harness.updates).toHaveLength(1);
    expect(harness.updates[0]).toMatchObject({
      contact_id: 'contact-beta',
      is_inactive: false,
      email: 'moved@example.com',
      client_portal_entra_metadata: expect.objectContaining({
        managed: true,
        clientId: 'client-beta',
        mappingId: 'mapping-beta',
        lifecycle: expect.objectContaining({
          state: 'active',
          owner: 'entra_sync',
          reason: 'transfer_entitled',
        }),
      }),
    });
    expect(harness.userRoleReplacements).toEqual([
      { tenant: 'tenant-s10', userId: 'transferred-user-b', roleIds: ['role-client-b-user'] },
    ]);
    expect(portalRoleFixture.linkSyncs).toEqual([
      { tenant: 'tenant-s10', userId: 'transferred-user-b', previousContactId: null },
    ]);
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-s10',
        userId: 'transferred-user-b',
        provider: 'microsoft',
        providerAccountId: 'entra-obj-moved',
        metadata: expect.objectContaining({
          clientId: 'client-beta',
          mappingId: 'mapping-beta',
        }),
      }),
      expect.any(Function)
    );
  });

  it('S10 Defect 2: claims and re-binds a verified released transferred-out user even after an email rename between transfer and late entitlement', async () => {
    const harness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [],
      releasedTransferMatches: [{
        user_id: 'transferred-renamed-user',
        email: 'old.name@example.com',
        contact_id: null,
        is_inactive: true,
        client_portal_entra_metadata: {
          managed: true,
          clientId: null,
          mappingId: null,
          entraTenantId: 'entra-tenant-201',
          entraObjectId: 'entra-obj-renamed',
          transferredOutFromClientId: 'client-alpha',
          lifecycle: { state: 'deactivated', owner: 'entra_sync', reason: 'transferred_out' },
        },
      }],
      existingUserMicrosoftAccountId: 'entra-obj-renamed',
      existingMicrosoftLinkUserId: 'transferred-renamed-user',
      roleIdForDefaultRole: 'role-client-b-approver',
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const result = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-s10',
        clientId: 'client-beta',
        managedTenantId: 'managed-shared',
        mappingId: 'mapping-beta',
        contactNameId: 'contact-beta',
        defaultRoleName: 'Approver',
      },
      buildUser({
        entraObjectId: 'entra-obj-renamed',
        email: 'new.name@example.com',
        userPrincipalName: 'new.name@example.com',
      })
    );

    expect(result).toEqual({ outcome: 'provisioned' });
    expect(harness.updates[0]).toMatchObject({
      contact_id: 'contact-beta',
      email: 'new.name@example.com',
      username: 'new.name@example.com',
      is_inactive: false,
    });
    expect(harness.userRoleReplacements).toEqual([
      { tenant: 'tenant-s10', userId: 'transferred-renamed-user', roleIds: ['role-client-b-approver'] },
    ]);
  });

  it('S10 Defect 2: rejects late adoption with role_conflict or email_conflict before any mutation', async () => {
    const roleConflictHarness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [{
        user_id: 'transferred-user-role-fail',
        email: 'moved@example.com',
        contact_id: null,
        is_inactive: true,
        client_portal_entra_metadata: {
          managed: true,
          clientId: null,
          entraTenantId: 'entra-tenant-201',
          entraObjectId: 'entra-obj-moved',
          lifecycle: { state: 'deactivated', owner: 'entra_sync', reason: 'transferred_out' },
        },
      }],
      roleIdForDefaultRole: null,
    });

    const { handleEligibleClientPortalProvisioning } = await import('@ee/lib/integrations/entra/sync/clientPortalProvisioning');
    const roleConflictRes = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-s10',
        clientId: 'client-beta',
        managedTenantId: 'managed-shared',
        mappingId: 'mapping-beta',
        contactNameId: 'contact-beta',
        defaultRoleName: 'Nonexistent Role',
      },
      buildUser({ entraObjectId: 'entra-obj-moved', email: 'moved@example.com' })
    );
    expect(roleConflictRes).toEqual({ outcome: 'skipped_conflict', reason: 'role_conflict' });
    expect(roleConflictHarness.updates).toEqual([]);
    expect(roleConflictHarness.revokedSessionsForUserIds).toEqual([]);
    expect(roleConflictHarness.userRoleReplacements).toEqual([]);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    const emailConflictHarness = setupKnexHarness({
      existingContactUsers: [],
      emailMatches: [],
      releasedTransferMatches: [{
        user_id: 'transferred-user-email-collide',
        email: 'old@example.com',
        contact_id: null,
        is_inactive: true,
        client_portal_entra_metadata: {
          managed: true,
          clientId: null,
          entraTenantId: 'entra-tenant-201',
          entraObjectId: 'entra-obj-collide',
          lifecycle: { state: 'deactivated', owner: 'entra_sync', reason: 'transferred_out' },
        },
      }],
      emailConflictUserId: 'internal-tech-owner',
      roleIdForDefaultRole: 'role-client-b-user',
    });

    const emailConflictRes = await handleEligibleClientPortalProvisioning(
      {
        tenantId: 'tenant-s10',
        clientId: 'client-beta',
        managedTenantId: 'managed-shared',
        mappingId: 'mapping-beta',
        contactNameId: 'contact-beta',
        defaultRoleName: 'User',
      },
      buildUser({ entraObjectId: 'entra-obj-collide', email: 'tech@example.com' })
    );
    expect(emailConflictRes).toEqual({ outcome: 'skipped_conflict', reason: 'email_conflict' });
    expect(emailConflictHarness.updates).toEqual([]);
    expect(emailConflictHarness.userRoleReplacements).toEqual([]);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });
});
