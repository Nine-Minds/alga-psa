import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL } from '@alga-psa/auth/lib/sso/microsoftOAuthLinkIdentity';

const createTenantKnexMock = vi.fn();
const runWithTenantMock = vi.fn();
const verifyTokenMock = vi.fn();
const markTokenAsUsedMock = vi.fn();
const cleanupExpiredTokensMock = vi.fn();

/**
 * alga-2026-0003347. Two decisions of the setup path are recorded here:
 *
 * - the role a new portal account is created with comes from the contact's
 *   portal-admin pre-mark (resolveInitialPortalRoleId), and it is written in the
 *   same transaction as the account, so a role that cannot be resolved rolls the
 *   account back instead of leaving an account with no role at all;
 * - relinking an orphaned account to a live contact changes users.contact_id
 *   without writing a role, so the flag of the contact it now points at is
 *   re-derived from the roles that account already holds.
 *
 * Both helpers are faked against these fixtures, mirroring their contracts; the
 * real decision table lives in packages/db/src/lib/clientPortalAdminFlag.test.ts.
 */
const portalRoleFixture = vi.hoisted(() => ({
  initialRoleId: 'client-user-role' as string | null,
  roleWrites: [] as Array<{ tenant: string; userId: string; roleIds: string[] }>,
  resolverCalls: [] as Array<{ tenant: string; contactId: string }>,
  linkSyncs: [] as Array<{ tenant: string; userId: string; previousContactId: string | null }>,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: createTenantKnexMock,
  runWithTenant: runWithTenantMock,
  getTenantSlugForTenant: vi.fn(),
  lockClientPortalMutations: vi.fn(async () => {}),
  assertClientPortalContactAvailable: vi.fn(async () => {}),
  // The action reaches tables through tenantDb; the harness below still models
  // the raw knex surface, so scope resolution is a pass-through here.
  tenantDb: (conn: any) => ({
    table: (tableName: string) => conn(tableName),
    unscoped: (tableName: string) => conn(tableName),
    tenantJoin: (query: any) => query,
  }),
  withTransaction: async (conn: any, callback: (trx: any) => Promise<unknown>) => conn.transaction(callback),
  resolveInitialPortalRoleId: vi.fn(async (_trx: unknown, tenant: string, contactId: string) => {
    portalRoleFixture.resolverCalls.push({ tenant, contactId });
    return portalRoleFixture.initialRoleId;
  }),
  addUserRoles: vi.fn(async (_trx: unknown, tenant: string, userId: string, roleIds: string[]) => {
    portalRoleFixture.roleWrites.push({ tenant, userId, roleIds });
    return roleIds.map((role_id) => ({ tenant, user_id: userId, role_id }));
  }),
  syncContactClientAdminFlagsForUserLinkChange: vi.fn(async (
    _trx: unknown,
    tenant: string,
    userId: string,
    previousContactId: string | null
  ) => {
    portalRoleFixture.linkSyncs.push({ tenant, userId, previousContactId });
  }),
  UserPreferences: {
    upsert: vi.fn(),
  },
}));

vi.mock('@alga-psa/tenancy/server', () => ({
  getTenantPortalBaseUrl: vi.fn(async () => 'https://portal.test'),
}), { virtual: true });

vi.mock('../../../../../packages/portal-shared/src/services/PortalInvitationService', () => ({
  PortalInvitationService: {
    verifyToken: verifyTokenMock,
    verifyTokenForCompletion: async (_trx: unknown, _tenant: string, _contactId: string, token: string) => {
      const verified = await verifyTokenMock(token);
      return { ...verified, invitation: { ...verified.invitation, token } };
    },
    markTokenAsUsed: markTokenAsUsedMock,
    cleanupExpiredTokens: cleanupExpiredTokensMock,
  },
}));

vi.mock('@alga-psa/email', () => ({
  getSystemEmailService: vi.fn(),
  TenantEmailService: vi.fn(),
  sendPortalInvitationEmail: vi.fn(),
}), { virtual: true });

vi.mock('@alga-psa/auth', () => ({
  hasPermission: vi.fn(async () => true),
  withAuth: (fn: unknown) => fn,
}));

vi.mock('@alga-psa/core', () => ({
  isValidEmail: () => true,
}));

vi.mock('@alga-psa/core/encryption', () => ({
  hashPassword: async (password: string) => `hashed:${password}`,
}), { virtual: true });

interface EmailOwner {
  user_id: string;
  user_type: string | null;
  contact_id: string | null;
  username?: string | null;
  linked_contact_id: string | null;
}

interface OAuthLinkRow {
  user_id: string;
  provider: string;
  provider_account_id: string;
  metadata?: Record<string, unknown>;
}

function buildKnexHarness(params: {
  existingContactUser?: { user_id: string; username?: string | null } | null;
  emailOwner?: EmailOwner | null;
  createdUserId?: string;
  oauthLinks?: OAuthLinkRow[];
}) {
  const transactionMock = vi.fn();
  const preferenceInserts: Array<Record<string, unknown>> = [];
  const operationLog: string[] = [];
  const oauthReverseRawFilters: Array<{ sql: string; bindings: unknown[] }> = [];
  const oauthMergeMock = vi.fn(async (values: Record<string, unknown>) => {
    operationLog.push('oauth:merge');
    return values;
  });
  const oauthInsertMock = vi.fn((values: Record<string, unknown>) => {
    operationLog.push('oauth:insert');
    return {
      onConflict: vi.fn(() => ({
        merge: oauthMergeMock,
      })),
    };
  });
  const usersInsertMock = vi.fn((values: Record<string, unknown>) => {
    operationLog.push('users:insert');
    return {
      returning: vi.fn(async () => [{ ...values, user_id: params.createdUserId ?? 'created-user-1' }]),
    };
  });
  const usersUpdateMock = vi.fn(async () => {
    operationLog.push('users:update');
    return 1;
  });

  const knexMock: any = vi.fn((table: string) => {
    if (table === 'contacts') {
      return {
        select: () => knexMock(table),
        where: vi.fn(() => ({
          first: vi.fn(async () => ({ ...contactPayload, contact_kind: 'person' })),
        })),
      };
    }

    if (table === 'user_preferences') {
      return {
        insert: vi.fn(async (values: Record<string, unknown>) => {
          preferenceInserts.push(values);
          return 1;
        }),
      };
    }

    if (table === 'user_auth_accounts') {
      let whereFilter: Record<string, unknown> = {};
      let lowerProviderAccountId: string | null = null;
      let excludedUserId: string | null = null;
      const chain: any = {
        where: vi.fn((conditions: Record<string, unknown>) => {
          whereFilter = { ...whereFilter, ...conditions };
          return chain;
        }),
        andWhereRaw: vi.fn((sql: string, bindings: unknown[]) => {
          oauthReverseRawFilters.push({ sql, bindings });
          if (sql === MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL && typeof bindings?.[0] === 'string') {
            lowerProviderAccountId = bindings[0];
          }
          return chain;
        }),
        whereNot: vi.fn((_field: string, value: string) => {
          excludedUserId = value;
          return chain;
        }),
        first: vi.fn(async () => {
          const rows = params.oauthLinks ?? [];
          return rows.find((row) => {
            if (whereFilter.provider && row.provider !== whereFilter.provider) {
              return false;
            }
            if (whereFilter.user_id && row.user_id !== whereFilter.user_id) {
              return false;
            }
            if (
              whereFilter.provider_account_id &&
              row.provider_account_id !== whereFilter.provider_account_id
            ) {
              return false;
            }
            if (
              lowerProviderAccountId !== null &&
              row.provider_account_id.trim().toLowerCase() !== lowerProviderAccountId
            ) {
              return false;
            }
            if (excludedUserId !== null && row.user_id === excludedUserId) {
              return false;
            }
            return true;
          });
        }),
        insert: oauthInsertMock,
      };
      return chain;
    }

    if (table === 'users') {
      return {
        where: vi.fn((conditions: Record<string, unknown>) => ({
          first: vi.fn(async () =>
            conditions.contact_id ? params.existingContactUser ?? undefined : undefined
          ),
          update: (values: Record<string, unknown>) => usersUpdateMock(conditions, values),
        })),
        insert: usersInsertMock,
      };
    }

    // The email-owner probe: users left-joined to contacts, so a deleted contact
    // shows up as linked_contact_id = null.
    if (table === 'users as u') {
      return {
        whereRaw: vi.fn(() => ({
          select: vi.fn(() => ({
            first: vi.fn(() => Promise.resolve(params.emailOwner ?? undefined)),
          })),
        })),
      };
    }

    throw new Error(`Unexpected table ${table}`);
  });
  transactionMock.mockImplementation(async (callback: (trx: any) => Promise<unknown>) => callback(knexMock));
  knexMock.transaction = transactionMock;
  knexMock.raw = vi.fn((sql: string, bindings?: unknown[]) => {
    if (sql.includes('pg_advisory_xact_lock')) {
      operationLog.push(`lock:${String(bindings?.[0] ?? '')}:${String(bindings?.[1] ?? '')}`);
    }
    return { sql, bindings };
  });

  return {
    knexMock,
    transactionMock,
    usersInsertMock,
    usersUpdateMock,
    oauthInsertMock,
    oauthMergeMock,
    oauthReverseRawFilters,
    operationLog,
    preferenceInserts,
  };
}

const contactPayload = {
  contact_name_id: 'contact-1',
  full_name: 'Client Contact',
  email: 'Client@example.com',
};

describe('completePortalSetup', () => {
  beforeEach(() => {
    vi.resetModules();
    createTenantKnexMock.mockReset();
    runWithTenantMock.mockReset();
    verifyTokenMock.mockReset();
    markTokenAsUsedMock.mockReset().mockResolvedValue(true);
    cleanupExpiredTokensMock.mockReset();
    runWithTenantMock.mockImplementation(async (_tenant: string, fn: () => Promise<unknown>) => fn());
    portalRoleFixture.initialRoleId = 'client-user-role';
    portalRoleFixture.roleWrites.length = 0;
    portalRoleFixture.resolverCalls.length = 0;
    portalRoleFixture.linkSyncs.length = 0;
  });

  it('returns a controlled duplicate-user result when invitation contact email is already used in the tenant', async () => {
    const harness = buildKnexHarness({
      existingContactUser: null,
      emailOwner: {
        user_id: 'internal-user-1',
        user_type: 'internal',
        contact_id: null,
        linked_contact_id: null,
      },
    });
    createTenantKnexMock.mockResolvedValue({
      knex: harness.knexMock,
      tenant: 'tenant-1',
    });
    verifyTokenMock.mockResolvedValue({
      valid: true,
      tenant: 'tenant-1',
      contact: contactPayload,
      invitation: {
        metadata: {
          entraPrelink: {
            provider: 'microsoft',
            providerAccountId: 'entra-object-1',
          },
        },
      },
    });

    const { completePortalSetup } = await import(
      '../../../../../packages/portal-shared/src/actions/portalInvitationActions'
    );
    const result = await completePortalSetup('token-1');

    expect(result).toEqual({
      success: false,
      error: 'An account already exists for this email address. Sign in instead, or reset your password from the sign-in page.',
      errorCode: 'PORTAL_USER_ALREADY_EXISTS',
    });
    expect(harness.transactionMock).toHaveBeenCalledOnce();
    expect(harness.usersInsertMock).not.toHaveBeenCalled();
    expect(markTokenAsUsedMock).not.toHaveBeenCalled();
  });

  it('relinks a portal account orphaned by a contact delete and sets the new password', async () => {
    const harness = buildKnexHarness({
      existingContactUser: null,
      emailOwner: {
        user_id: 'orphan-user-1',
        user_type: 'client',
        // The contact this account pointed at was hard-deleted, so the left join
        // produced no contact row.
        contact_id: 'deleted-contact',
        username: 'client@example.com',
        linked_contact_id: null,
      },
    });
    harness.transactionMock.mockImplementation(async (callback: (trx: any) => Promise<unknown>) =>
      callback(harness.knexMock)
    );
    createTenantKnexMock.mockResolvedValue({
      knex: harness.knexMock,
      tenant: 'tenant-1',
    });
    markTokenAsUsedMock.mockResolvedValue(true);
    verifyTokenMock.mockResolvedValue({
      valid: true,
      tenant: 'tenant-1',
      contact: contactPayload,
      invitation: { metadata: {} },
    });

    const { completePortalSetup } = await import(
      '../../../../../packages/portal-shared/src/actions/portalInvitationActions'
    );
    const result = await completePortalSetup('token-1', 'ruby-slippers-1');

    expect(result).toMatchObject({
      success: true,
      userId: 'orphan-user-1',
      username: 'client@example.com',
    });
    expect(harness.usersInsertMock).not.toHaveBeenCalled();
    expect(harness.usersUpdateMock).toHaveBeenCalledWith(
      { user_id: 'orphan-user-1' },
      expect.objectContaining({ contact_id: 'contact-1' })
    );
    expect(harness.usersUpdateMock).toHaveBeenCalledWith(
      { user_id: 'orphan-user-1', contact_id: 'contact-1' },
      expect.objectContaining({ hashed_password: 'hashed:ruby-slippers-1', is_inactive: false })
    );
    expect(markTokenAsUsedMock).toHaveBeenCalledWith(expect.any(Function), 'tenant-1', expect.objectContaining({ token: 'token-1' }));
    // The relink moved users.contact_id without writing a role, so the flag of
    // the contact it now points at is re-derived from the roles the adopted
    // account already holds (alga-2026-0003347).
    expect(portalRoleFixture.linkSyncs).toEqual([
      { tenant: 'tenant-1', userId: 'orphan-user-1', previousContactId: null },
    ]);
  });

  it('assigns the role resolved from the contact pre-mark in the account transaction', async () => {
    const harness = buildKnexHarness({ existingContactUser: null, emailOwner: null, createdUserId: 'new-user-1' });
    harness.transactionMock.mockImplementation(async (callback: (trx: any) => Promise<unknown>) =>
      callback(harness.knexMock)
    );
    createTenantKnexMock.mockResolvedValue({ knex: harness.knexMock, tenant: 'tenant-1' });
    markTokenAsUsedMock.mockResolvedValue(true);
    verifyTokenMock.mockResolvedValue({
      valid: true,
      tenant: 'tenant-1',
      contact: contactPayload,
      invitation: { metadata: {} },
    });
    portalRoleFixture.initialRoleId = 'client-admin-role';

    const { completePortalSetup } = await import(
      '../../../../../packages/portal-shared/src/actions/portalInvitationActions'
    );
    const result = await completePortalSetup('token-1', 'ruby-slippers-2');

    expect(result).toMatchObject({ success: true, userId: 'new-user-1' });
    expect(portalRoleFixture.resolverCalls).toEqual([{ tenant: 'tenant-1', contactId: 'contact-1' }]);
    expect(portalRoleFixture.roleWrites).toEqual([
      { tenant: 'tenant-1', userId: 'new-user-1', roleIds: ['client-admin-role'] },
    ]);
  });

  it('returns a translatable code when manual creation cannot resolve a portal role', async () => {
    const harness = buildKnexHarness({});
    harness.transactionMock.mockImplementation(async (callback: (trx: any) => Promise<unknown>) => callback(harness.knexMock));
    createTenantKnexMock.mockResolvedValue({ knex: harness.knexMock, tenant: 'tenant-1' });
    portalRoleFixture.initialRoleId = null;

    const { createClientPortalUser } = await import(
      '../../../../../packages/portal-shared/src/actions/portalInvitationActions'
    );
    const result = await (createClientPortalUser as any)(
      { user_id: 'actor', user_type: 'internal' }, { tenant: 'tenant-1' },
      { contactId: 'contact-1', password: 'ruby-slippers-3' }
    );

    expect(result).toMatchObject({ success: false, errorCode: 'PORTAL_ROLE_NOT_CONFIGURED' });
    expect(harness.usersInsertMock).toHaveBeenCalledOnce();
    expect(portalRoleFixture.roleWrites).toEqual([]);
    expect(harness.preferenceInserts).toEqual([]);
  });

  it('fails the setup when no portal role can be resolved, instead of creating a role-less account', async () => {
    const harness = buildKnexHarness({ existingContactUser: null, emailOwner: null, createdUserId: 'new-user-2' });
    // A real transaction rolls the user insert back when the callback throws;
    // here the rejection is what proves the failure is not swallowed.
    harness.transactionMock.mockImplementation(async (callback: (trx: any) => Promise<unknown>) =>
      callback(harness.knexMock)
    );
    createTenantKnexMock.mockResolvedValue({ knex: harness.knexMock, tenant: 'tenant-1' });
    markTokenAsUsedMock.mockResolvedValue(true);
    verifyTokenMock.mockResolvedValue({
      valid: true,
      tenant: 'tenant-1',
      contact: contactPayload,
      invitation: { metadata: {} },
    });
    portalRoleFixture.initialRoleId = null;

    const { completePortalSetup } = await import(
      '../../../../../packages/portal-shared/src/actions/portalInvitationActions'
    );
    const result = await completePortalSetup('token-1', 'ruby-slippers-3');

    expect(result).toMatchObject({ success: false, errorCode: 'CREATE_USER_FAILED' });
    expect(portalRoleFixture.roleWrites).toEqual([]);
    // The account creation was rolled back with the failure, and the
    // invitation token is still unused, so the link can be used again.
    expect(markTokenAsUsedMock).not.toHaveBeenCalled();
  });

  it('S9: refuses forward Microsoft OAuth conflict on existing user, locks user-slot before provider-account, and leaves DB and token untouched', async () => {
    const existingOid = '11111111-2222-4333-8444-555555555555';
    const otherOid = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    const harness = buildKnexHarness({
      existingContactUser: { user_id: '  Existing-User-1  ', username: 'client@example.com' },
      oauthLinks: [
        {
          user_id: '  Existing-User-1  ',
          provider: 'microsoft',
          provider_account_id: existingOid,
        },
      ],
    });
    harness.transactionMock.mockImplementation(async (callback: (trx: any) => Promise<unknown>) =>
      callback(harness.knexMock)
    );
    createTenantKnexMock.mockResolvedValue({ knex: harness.knexMock, tenant: 'tenant-1' });
    markTokenAsUsedMock.mockResolvedValue(true);
    verifyTokenMock.mockResolvedValue({
      valid: true,
      tenant: 'tenant-1',
      contact: contactPayload,
      invitation: {
        metadata: {
          entraPrelink: {
            provider: 'microsoft',
            providerAccountId: `  ${otherOid.toUpperCase()}  `,
          },
        },
      },
    });

    const { completePortalSetup } = await import(
      '../../../../../packages/portal-shared/src/actions/portalInvitationActions'
    );
    const result = await completePortalSetup('token-forward-conflict');

    expect(result).toEqual({
      success: false,
      error: 'This portal user is already linked to a different Microsoft account',
      errorCode: 'SETUP_FAILED',
    });
    expect(
      harness.knexMock.raw.mock.calls.filter(([sql]: [string]) =>
        sql.includes('pg_advisory_xact_lock')
      )
    ).toEqual([
      [
        'select pg_advisory_xact_lock(hashtext(?), hashtext(?))',
        ['oauth_account_link_user', 'tenant-1:microsoft:existing-user-1'],
      ],
      [
        'select pg_advisory_xact_lock(hashtext(?), hashtext(?))',
        ['oauth_account_link', `tenant-1:microsoft:${otherOid}`],
      ],
    ]);
    expect(harness.oauthInsertMock).not.toHaveBeenCalled();
    expect(harness.oauthMergeMock).not.toHaveBeenCalled();
    expect(harness.usersUpdateMock).not.toHaveBeenCalled();
    expect(markTokenAsUsedMock).not.toHaveBeenCalled();
  });

  it('S9: upgrades a legacy user_id Microsoft placeholder on existing user cleanly after acquiring locks in user-slot -> provider-account order', async () => {
    const harness = buildKnexHarness({
      existingContactUser: { user_id: 'existing-user-legacy', username: 'client@example.com' },
      oauthLinks: [
        {
          user_id: 'existing-user-legacy',
          provider: 'microsoft',
          provider_account_id: '  EXISTING-USER-LEGACY  ',
        },
      ],
    });
    harness.transactionMock.mockImplementation(async (callback: (trx: any) => Promise<unknown>) =>
      callback(harness.knexMock)
    );
    createTenantKnexMock.mockResolvedValue({ knex: harness.knexMock, tenant: 'tenant-1' });
    markTokenAsUsedMock.mockResolvedValue(true);
    verifyTokenMock.mockResolvedValue({
      valid: true,
      tenant: 'tenant-1',
      contact: contactPayload,
      invitation: {
        metadata: {
          entraPrelink: {
            provider: 'microsoft',
            providerAccountId: '  Oid-Real-New  ',
          },
        },
      },
    });

    const { completePortalSetup } = await import(
      '../../../../../packages/portal-shared/src/actions/portalInvitationActions'
    );
    const result = await completePortalSetup('token-legacy-upgrade');

    expect(result).toMatchObject({
      success: true,
      userId: 'existing-user-legacy',
    });
    expect(harness.operationLog).toEqual([
      'lock:oauth_account_link_user:tenant-1:microsoft:existing-user-legacy',
      'lock:oauth_account_link:tenant-1:microsoft:oid-real-new',
      'users:update',
      'oauth:insert',
      'oauth:merge',
    ]);
    expect(harness.oauthInsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-1',
        user_id: 'existing-user-legacy',
        provider: 'microsoft',
        provider_account_id: 'oid-real-new',
      })
    );
    expect(harness.oauthMergeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider_account_id: 'oid-real-new',
      })
    );
    expect(harness.oauthMergeMock.mock.calls[0][0]).not.toHaveProperty('metadata');
    expect(markTokenAsUsedMock).toHaveBeenCalledWith(expect.any(Function), 'tenant-1', expect.objectContaining({ token: 'token-legacy-upgrade' }));
  });

  it('S9: allows idempotent same-OID refresh on existing user regardless of casing', async () => {
    const harness = buildKnexHarness({
      existingContactUser: { user_id: 'existing-user-same', username: 'client@example.com' },
      oauthLinks: [
        {
          user_id: 'existing-user-same',
          provider: 'microsoft',
          provider_account_id: 'oid-same-case',
        },
      ],
    });
    harness.transactionMock.mockImplementation(async (callback: (trx: any) => Promise<unknown>) =>
      callback(harness.knexMock)
    );
    createTenantKnexMock.mockResolvedValue({ knex: harness.knexMock, tenant: 'tenant-1' });
    markTokenAsUsedMock.mockResolvedValue(true);
    verifyTokenMock.mockResolvedValue({
      valid: true,
      tenant: 'tenant-1',
      contact: contactPayload,
      invitation: {
        metadata: {
          entraPrelink: {
            provider: 'microsoft',
            providerAccountId: '  OID-SAME-CASE  ',
          },
        },
      },
    });

    const { completePortalSetup } = await import(
      '../../../../../packages/portal-shared/src/actions/portalInvitationActions'
    );
    const result = await completePortalSetup('token-same-oid');

    expect(result).toMatchObject({
      success: true,
      userId: 'existing-user-same',
    });
    expect(harness.operationLog.slice(0, 2)).toEqual([
      'lock:oauth_account_link_user:tenant-1:microsoft:existing-user-same',
      'lock:oauth_account_link:tenant-1:microsoft:oid-same-case',
    ]);
    expect(harness.oauthMergeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider_account_id: 'oid-same-case',
      })
    );
    expect(markTokenAsUsedMock).toHaveBeenCalledWith(expect.any(Function), 'tenant-1', expect.objectContaining({ token: 'token-same-oid' }));
  });

  it('S9: refuses case-insensitive reverse Microsoft OAuth conflict on existing-user path without mutating users or token', async () => {
    const harness = buildKnexHarness({
      existingContactUser: { user_id: 'existing-user-rev', username: 'client@example.com' },
      oauthLinks: [
        {
          user_id: 'other-user-owner',
          provider: 'microsoft',
          provider_account_id: '\tOID-OWNED-BY-OTHER\n',
        },
      ],
    });
    harness.transactionMock.mockImplementation(async (callback: (trx: any) => Promise<unknown>) =>
      callback(harness.knexMock)
    );
    createTenantKnexMock.mockResolvedValue({ knex: harness.knexMock, tenant: 'tenant-1' });
    markTokenAsUsedMock.mockResolvedValue(true);
    verifyTokenMock.mockResolvedValue({
      valid: true,
      tenant: 'tenant-1',
      contact: contactPayload,
      invitation: {
        metadata: {
          entraPrelink: {
            provider: 'microsoft',
            providerAccountId: '\tOID-OWNED-BY-OTHER\n',
          },
        },
      },
    });

    const { completePortalSetup } = await import(
      '../../../../../packages/portal-shared/src/actions/portalInvitationActions'
    );
    const result = await completePortalSetup('token-reverse-existing');

    expect(result).toEqual({
      success: false,
      error: 'This Microsoft account is already linked to another portal user',
      errorCode: 'SETUP_FAILED',
    });
    expect(harness.oauthReverseRawFilters).toContainEqual({
      sql: MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL,
      bindings: ['oid-owned-by-other'],
    });
    expect(harness.operationLog).toEqual([
      'lock:oauth_account_link_user:tenant-1:microsoft:existing-user-rev',
      'lock:oauth_account_link:tenant-1:microsoft:oid-owned-by-other',
    ]);
    expect(harness.usersUpdateMock).not.toHaveBeenCalled();
    expect(harness.oauthInsertMock).not.toHaveBeenCalled();
    expect(markTokenAsUsedMock).not.toHaveBeenCalled();
  });

  it('S9: acquires user-slot before provider-account lock after creating user on new-user path, and refuses mixed-case reverse conflict cleanly', async () => {
    const conflictHarness = buildKnexHarness({
      existingContactUser: null,
      emailOwner: null,
      createdUserId: 'New-User-Conflict',
      oauthLinks: [
        {
          user_id: 'other-user-owner',
          provider: 'microsoft',
          provider_account_id: 'oid-taken-new',
        },
      ],
    });
    conflictHarness.transactionMock.mockImplementation(
      async (callback: (trx: any) => Promise<unknown>) => callback(conflictHarness.knexMock)
    );
    createTenantKnexMock.mockResolvedValue({ knex: conflictHarness.knexMock, tenant: 'tenant-1' });
    markTokenAsUsedMock.mockResolvedValue(true);
    verifyTokenMock.mockResolvedValue({
      valid: true,
      tenant: 'tenant-1',
      contact: contactPayload,
      invitation: {
        metadata: {
          entraPrelink: {
            provider: 'microsoft',
            providerAccountId: '  OID-TAKEN-NEW  ',
          },
        },
      },
    });

    const { completePortalSetup } = await import(
      '../../../../../packages/portal-shared/src/actions/portalInvitationActions'
    );
    const conflictResult = await completePortalSetup('token-reverse-new');

    expect(conflictResult).toEqual({
      success: false,
      error: 'This Microsoft account is already linked to another portal user',
      errorCode: 'SETUP_FAILED',
    });
    expect(conflictHarness.operationLog).toEqual([
      'users:insert',
      'lock:oauth_account_link_user:tenant-1:microsoft:new-user-conflict',
      'lock:oauth_account_link:tenant-1:microsoft:oid-taken-new',
    ]);
    expect(conflictHarness.oauthReverseRawFilters).toContainEqual({
      sql: MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL,
      bindings: ['oid-taken-new'],
    });
    expect(portalRoleFixture.roleWrites).toEqual([]);
    expect(conflictHarness.oauthInsertMock).not.toHaveBeenCalled();
    expect(markTokenAsUsedMock).not.toHaveBeenCalled();

    // Happy path on new-user setup preserves user-create -> user-slot lock -> provider-account lock -> role -> oauth upsert.
    const successHarness = buildKnexHarness({
      existingContactUser: null,
      emailOwner: null,
      createdUserId: 'New-User-Success',
      oauthLinks: [],
    });
    successHarness.transactionMock.mockImplementation(
      async (callback: (trx: any) => Promise<unknown>) => callback(successHarness.knexMock)
    );
    createTenantKnexMock.mockResolvedValue({ knex: successHarness.knexMock, tenant: 'tenant-1' });
    verifyTokenMock.mockResolvedValue({
      valid: true,
      tenant: 'tenant-1',
      contact: contactPayload,
      invitation: {
        metadata: {
          entraPrelink: {
            provider: 'microsoft',
            providerAccountId: '  Oid-Fresh-New  ',
          },
        },
      },
    });

    const successResult = await completePortalSetup('token-fresh-new');

    expect(successResult).toMatchObject({
      success: true,
      userId: 'New-User-Success',
    });
    expect(successHarness.operationLog).toEqual([
      'users:insert',
      'lock:oauth_account_link_user:tenant-1:microsoft:new-user-success',
      'lock:oauth_account_link:tenant-1:microsoft:oid-fresh-new',
      'oauth:insert',
      'oauth:merge',
    ]);
    expect(portalRoleFixture.roleWrites).toEqual([
      { tenant: 'tenant-1', userId: 'New-User-Success', roleIds: ['client-user-role'] },
    ]);
    expect(successHarness.oauthInsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'New-User-Success',
        provider: 'microsoft',
        provider_account_id: 'oid-fresh-new',
      })
    );
    expect(markTokenAsUsedMock).toHaveBeenCalledWith(expect.any(Function), 'tenant-1', expect.objectContaining({ token: 'token-fresh-new' }));
  });

  it('S9: rejects a whitespace-only Microsoft prelink when no password is provided without mutating state', async () => {
    const harness = buildKnexHarness({
      existingContactUser: null,
      emailOwner: null,
      createdUserId: 'should-not-be-created',
    });
    harness.transactionMock.mockImplementation(
      async (callback: (trx: any) => Promise<unknown>) => callback(harness.knexMock)
    );
    createTenantKnexMock.mockResolvedValue({ knex: harness.knexMock, tenant: 'tenant-1' });
    markTokenAsUsedMock.mockResolvedValue(true);
    verifyTokenMock.mockResolvedValue({
      valid: true,
      tenant: 'tenant-1',
      contact: contactPayload,
      invitation: {
        metadata: {
          entraPrelink: {
            provider: 'microsoft',
            providerAccountId: '   ',
          },
        },
      },
    });

    const { completePortalSetup } = await import(
      '../../../../../packages/portal-shared/src/actions/portalInvitationActions'
    );
    const result = await completePortalSetup('token-blank-prelink');

    expect(result).toEqual({
      success: false,
      error: 'Token and password are required',
      errorCode: 'TOKEN_AND_PASSWORD_REQUIRED',
    });
    expect(harness.transactionMock).toHaveBeenCalledOnce();
    expect(harness.usersInsertMock).not.toHaveBeenCalled();
    expect(harness.usersUpdateMock).not.toHaveBeenCalled();
    expect(harness.oauthInsertMock).not.toHaveBeenCalled();
    expect(harness.oauthMergeMock).not.toHaveBeenCalled();
    expect(markTokenAsUsedMock).not.toHaveBeenCalled();
    expect(portalRoleFixture.roleWrites).toEqual([]);
  });
});
