import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL } from '@alga-psa/auth/lib/sso/microsoftOAuthLinkIdentity';

const findUserByEmailMock = vi.fn();
const findUsersByEmailAndTypeMock = vi.fn();
const findUserByEmailTenantAndTypeMock = vi.fn();
const queueEntraPortalConflictWithDbMock = vi.fn();

const dbState = vi.hoisted(() => ({
  clientUsersByEmailRows: [] as Array<Record<string, unknown>>,
  userByIdRow: undefined as Record<string, unknown> | undefined,
  contactsRow: undefined as Record<string, unknown> | undefined,
  authAccountByProviderRow: undefined as Record<string, unknown> | undefined,
  authAccountByUserRow: undefined as Record<string, unknown> | undefined,
  entraLinkByIdentityRows: [] as Array<Record<string, unknown>>,
  entraLinkByContactRow: undefined as Record<string, unknown> | undefined,
  entraClientMappingsRows: [] as Array<Record<string, unknown>>,
  managedTenantRow: undefined as Record<string, unknown> | undefined,
  tenantSettingsRow: undefined as Record<string, unknown> | undefined,
  userAuthAccountsRawFilters: [] as Array<{ sql: string; bindings: unknown[] }>,
  throwOnTable: undefined as string | undefined,
}));

vi.mock('@ee/lib/integrations/entra/reconciliationQueueService', () => ({
  queueEntraPortalConflictWithDb: (...args: unknown[]) => queueEntraPortalConflictWithDbMock(...args),
}));

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => {
    return (table: string) => {
      const filters: Record<string, unknown> = {};
      const chain: any = {
        select: () => chain,
        whereRaw: () => chain,
        andWhereRaw: (sql: string, bindings?: unknown[]) => {
          if (table === 'user_auth_accounts') {
            dbState.userAuthAccountsRawFilters.push({ sql, bindings: bindings ?? [] });
          }
          return chain;
        },
        where: (arg: unknown) => {
          if (arg && typeof arg === 'object') {
            Object.assign(filters, arg);
          }
          return chain;
        },
        limit: async () => {
          if (dbState.throwOnTable === table) {
            throw new Error(`simulated db failure on ${table}`);
          }
          if (table === 'users') {
            return dbState.clientUsersByEmailRows;
          }
          if (table === 'entra_contact_links') {
            return dbState.entraLinkByIdentityRows;
          }
          return [];
        },
        first: async () => {
          if (dbState.throwOnTable === table) {
            throw new Error(`simulated db failure on ${table}`);
          }
          if (table === 'users') {
            return dbState.userByIdRow;
          }
          if (table === 'contacts') {
            return dbState.contactsRow;
          }
          if (table === 'user_auth_accounts') {
            if ('user_id' in filters) {
              return dbState.authAccountByUserRow;
            }
            return dbState.authAccountByProviderRow;
          }
          if (table === 'entra_contact_links') {
            if ('contact_name_id' in filters) {
              return dbState.entraLinkByContactRow;
            }
            return dbState.entraLinkByIdentityRows[0];
          }
          if (table === 'entra_client_tenant_mappings') {
            return dbState.entraClientMappingsRows.find((row) => {
              if ('client_id' in filters && row.client_id !== filters.client_id) {
                return false;
              }
              if ('is_active' in filters && Boolean(row.is_active) !== Boolean(filters.is_active)) {
                return false;
              }
              return true;
            });
          }
          if (table === 'entra_managed_tenants') {
            return dbState.managedTenantRow;
          }
          if (table === 'tenant_settings') {
            return dbState.tenantSettingsRow;
          }
          return undefined;
        },
      };
      return chain;
    };
  },
}));

vi.mock('@alga-psa/db/models/user', () => ({
  default: {
    findUserByEmail: (...args: unknown[]) => findUserByEmailMock(...args),
    findUsersByEmailAndType: (...args: unknown[]) => findUsersByEmailAndTypeMock(...args),
    findUserByEmailTenantAndType: (...args: unknown[]) => findUserByEmailTenantAndTypeMock(...args),
  },
}));

describe('OAuth profile mapping user boundaries', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111';
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.clientUsersByEmailRows = [];
    dbState.userByIdRow = undefined;
    dbState.contactsRow = undefined;
    dbState.authAccountByProviderRow = undefined;
    dbState.authAccountByUserRow = undefined;
    dbState.entraLinkByIdentityRows = [];
    dbState.entraLinkByContactRow = undefined;
    dbState.entraClientMappingsRows = [];
    dbState.managedTenantRow = undefined;
    dbState.tenantSettingsRow = undefined;
    dbState.userAuthAccountsRawFilters = [];
    dbState.throwOnTable = undefined;
  });

  it('T005: authenticates only active tenant-scoped client users when user_type=client is requested', async () => {
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce({
      user_id: 'user-1',
      email: 'client@example.com',
      username: 'client1',
      first_name: 'Client',
      last_name: 'User',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-1',
      client_id: 'client-1',
    });

    const { mapOAuthProfileToExtendedUser } = await import('../../../lib/auth/ssoProviders');
    const mapped = await mapOAuthProfileToExtendedUser({
      provider: 'google',
      email: 'client@example.com',
      profile: {},
      tenantHint: tenantId,
      userTypeHint: 'client',
    });

    expect(mapped.user_type).toBe('client');
    expect(mapped.tenant).toBe(tenantId);
    expect(findUserByEmailMock).not.toHaveBeenCalled();
    expect(findUsersByEmailAndTypeMock).not.toHaveBeenCalled();
  });

  it('T005: rejects internal users for client portal OAuth mode', async () => {
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce({
      user_id: 'user-2',
      email: 'internal@example.com',
      username: 'internal',
      first_name: 'Internal',
      last_name: 'User',
      user_type: 'internal',
      tenant: tenantId,
      is_inactive: false,
    });

    const { isOAuthMappingFailure, mapOAuthProfileToExtendedUser } = await import(
      '../../../lib/auth/ssoProviders'
    );
    const mapped = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'internal@example.com',
      profile: {},
      tenantHint: tenantId,
      userTypeHint: 'client',
    });

    expect(isOAuthMappingFailure(mapped)).toBe(true);
    expect(mapped.authFailure).toMatchObject({
      code: 'user_type_mismatch',
      providerEmail: 'internal@example.com',
      userType: 'client',
    });
    expect(mapped.id).toBe('');
  });

  it('authenticates internal users through a type-scoped lookup', async () => {
    findUsersByEmailAndTypeMock.mockResolvedValueOnce([{
      user_id: 'user-3',
      email: 'internal@example.com',
      username: 'internal',
      first_name: 'Internal',
      last_name: 'User',
      user_type: 'internal',
      tenant: tenantId,
      is_inactive: false,
    }]);

    const { mapOAuthProfileToExtendedUser } = await import('../../../lib/auth/ssoProviders');
    const mapped = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'internal@example.com',
      profile: {},
    });

    expect(mapped.user_type).toBe('internal');
    expect(findUsersByEmailAndTypeMock).toHaveBeenCalledWith('internal@example.com', 'internal');
    expect(findUserByEmailMock).not.toHaveBeenCalled();
  });

  it('rejects a client record returned during internal OAuth mode', async () => {
    findUsersByEmailAndTypeMock.mockResolvedValueOnce([{
      user_id: 'user-4',
      email: 'client@example.com',
      username: 'client',
      first_name: 'Client',
      last_name: 'User',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-2',
      client_id: 'client-2',
    }]);

    const { isOAuthMappingFailure, mapOAuthProfileToExtendedUser } = await import(
      '../../../lib/auth/ssoProviders'
    );
    const mapped = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'client@example.com',
      profile: {},
    });

    expect(isOAuthMappingFailure(mapped)).toBe(true);
    expect(mapped.authFailure).toMatchObject({
      code: 'user_type_mismatch',
      providerEmail: 'client@example.com',
      userType: 'internal',
    });
    expect(mapped.id).toBe('');
  });

  it('F033: resolves effective clientId and contactId from contacts table for Microsoft client portal sign-in', async () => {
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce({
      user_id: 'portal-user-a',
      email: 'alice@alpha.test',
      username: 'alice@alpha.test',
      first_name: 'Alice',
      last_name: 'Alpha',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-alpha-1',
      client_portal_entra_metadata: {
        managed: true,
        clientId: 'client-alpha',
        entraTenantId: 'entra-tid-shared',
        entraObjectId: 'oid-alice',
      },
    });
    dbState.contactsRow = {
      contact_name_id: 'contact-alpha-1',
      client_id: 'client-alpha',
      is_inactive: false,
    };
    dbState.authAccountByUserRow = {
      user_id: 'portal-user-a',
      provider_account_id: 'oid-alice',
    };
    dbState.entraLinkByIdentityRows = [
      {
        link_id: 'link-1',
        client_id: 'client-alpha',
        contact_name_id: 'contact-alpha-1',
        entra_tenant_id: 'entra-tid-shared',
        entra_object_id: 'oid-alice',
      },
    ];
    dbState.entraLinkByContactRow = dbState.entraLinkByIdentityRows[0];

    const { isOAuthMappingFailure, mapOAuthProfileToExtendedUser } = await import(
      '../../../lib/auth/ssoProviders'
    );
    const mapped = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'alice@alpha.test',
      profile: { oid: 'OID-ALICE', tid: 'ENTRA-TID-SHARED' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });

    expect(isOAuthMappingFailure(mapped)).toBe(false);
    expect(mapped).toMatchObject({
      id: 'portal-user-a',
      tenant: tenantId,
      user_type: 'client',
      clientId: 'client-alpha',
      contactId: 'contact-alpha-1',
    });
    expect(queueEntraPortalConflictWithDbMock).not.toHaveBeenCalled();
  });

  it('F033: denies client portal Microsoft sign-in when contact is missing, inactive, or lacks client_id', async () => {
    const { isOAuthMappingFailure, mapOAuthProfileToExtendedUser } = await import(
      '../../../lib/auth/ssoProviders'
    );

    // 1. User missing contact_id
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce({
      user_id: 'portal-no-contact',
      email: 'orphan@alpha.test',
      username: 'orphan@alpha.test',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: null,
    });
    const missingContactId = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'orphan@alpha.test',
      profile: { oid: 'oid-1', tid: 'tid-1' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(missingContactId)).toBe(true);
    expect(missingContactId.authFailure?.code).toBe('no_matching_user');

    // 2. Contact is inactive
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce({
      user_id: 'portal-inactive-contact',
      email: 'inactive-c@alpha.test',
      username: 'inactive-c@alpha.test',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-inactive',
    });
    dbState.contactsRow = {
      contact_name_id: 'contact-inactive',
      client_id: 'client-alpha',
      is_inactive: true,
    };
    const inactiveContact = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'inactive-c@alpha.test',
      profile: { oid: 'oid-2', tid: 'tid-1' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(inactiveContact)).toBe(true);
    expect(inactiveContact.authFailure?.code).toBe('inactive_user');

    // 3. Contact has null client_id
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce({
      user_id: 'portal-no-client',
      email: 'noclient@alpha.test',
      username: 'noclient@alpha.test',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-no-client',
    });
    dbState.contactsRow = {
      contact_name_id: 'contact-no-client',
      client_id: null,
      is_inactive: false,
    };
    const noClient = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'noclient@alpha.test',
      profile: { oid: 'oid-3', tid: 'tid-1' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(noClient)).toBe(true);
    expect(noClient.authFailure?.code).toBe('no_matching_user');
  });

  it('F033/F035: rejects Microsoft sign-in and queues conflict when oid is linked to another user or user is linked to another oid', async () => {
    const { isOAuthMappingFailure, mapOAuthProfileToExtendedUser } = await import(
      '../../../lib/auth/ssoProviders'
    );

    // Reverse conflict: oid belongs to internal tech user
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce({
      user_id: 'portal-user-a',
      email: 'shared@example.com',
      username: 'shared@example.com',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-alpha-1',
    });
    dbState.contactsRow = {
      contact_name_id: 'contact-alpha-1',
      client_id: 'client-alpha',
      is_inactive: false,
    };
    dbState.authAccountByProviderRow = {
      user_id: 'internal-tech-user',
      provider_account_id: 'oid-shared-tech',
    };
    dbState.managedTenantRow = {
      managed_tenant_id: 'managed-shared',
      entra_tenant_id: 'entra-tid-shared',
    };

    const reverseConflict = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'shared@example.com',
      profile: { oid: 'oid-shared-tech', tid: 'entra-tid-shared' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });

    expect(isOAuthMappingFailure(reverseConflict)).toBe(true);
    expect(reverseConflict.authFailure?.code).toBe('no_matching_user');
    expect(queueEntraPortalConflictWithDbMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId,
        managedTenantId: 'managed-shared',
        clientId: 'client-alpha',
        contactNameId: 'contact-alpha-1',
        entraObjectId: 'oid-shared-tech',
        conflictType: 'oauth_link_conflict',
        source: 'microsoft_sign_in',
      })
    );

    // Forward conflict: portal user is already linked to a different genuine GUID oid
    queueEntraPortalConflictWithDbMock.mockClear();
    dbState.authAccountByProviderRow = undefined;
    dbState.authAccountByUserRow = {
      user_id: 'portal-user-a',
      provider_account_id: '11111111-2222-4333-8444-555555555555',
    };
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce({
      user_id: 'portal-user-a',
      email: 'shared@example.com',
      username: 'shared@example.com',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-alpha-1',
    });

    const forwardConflict = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'shared@example.com',
      profile: { oid: '66666666-7777-4888-8999-aaaaaaaaaaaa', tid: 'entra-tid-shared' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });

    expect(isOAuthMappingFailure(forwardConflict)).toBe(true);
    expect(forwardConflict.authFailure?.code).toBe('no_matching_user');
    expect(queueEntraPortalConflictWithDbMock).toHaveBeenCalledTimes(1);
  });

  it('F033/F035: rejects client portal Microsoft sign-in when canonical Entra link targets a sibling client or is ambiguous without tid', async () => {
    const { isOAuthMappingFailure, mapOAuthProfileToExtendedUser } = await import(
      '../../../lib/auth/ssoProviders'
    );

    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce({
      user_id: 'portal-user-a',
      email: 'bob@shared.test',
      username: 'bob@shared.test',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-alpha-1',
    });
    dbState.contactsRow = {
      contact_name_id: 'contact-alpha-1',
      client_id: 'client-alpha',
      is_inactive: false,
    };
    dbState.entraLinkByIdentityRows = [
      {
        link_id: 'link-beta',
        client_id: 'client-beta',
        contact_name_id: 'contact-beta-1',
        entra_tenant_id: 'entra-tid-shared',
        entra_object_id: 'oid-bob',
      },
    ];

    const siblingConflict = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'bob@shared.test',
      profile: { oid: 'oid-bob', tid: 'entra-tid-shared' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });

    expect(isOAuthMappingFailure(siblingConflict)).toBe(true);
    expect(siblingConflict.authFailure?.code).toBe('no_matching_user');
    expect(queueEntraPortalConflictWithDbMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        conflictType: 'sign_in_conflict',
        source: 'microsoft_sign_in',
      })
    );

    // Ambiguous active links when tid is absent
    queueEntraPortalConflictWithDbMock.mockClear();
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce({
      user_id: 'portal-user-a',
      email: 'bob@shared.test',
      username: 'bob@shared.test',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-alpha-1',
    });
    dbState.entraLinkByIdentityRows = [
      {
        link_id: 'link-1',
        client_id: 'client-alpha',
        contact_name_id: 'contact-alpha-1',
        entra_tenant_id: 'tid-1',
        entra_object_id: 'oid-bob',
      },
      {
        link_id: 'link-2',
        client_id: 'client-beta',
        contact_name_id: 'contact-beta-1',
        entra_tenant_id: 'tid-2',
        entra_object_id: 'oid-bob',
      },
    ];

    const ambiguousWithoutTid = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'bob@shared.test',
      profile: { oid: 'oid-bob' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });

    expect(isOAuthMappingFailure(ambiguousWithoutTid)).toBe(true);
    expect(ambiguousWithoutTid.authFailure?.code).toBe('no_matching_user');
  });

  it('F035: rejects internal Microsoft sign-in when presenting oid belongs to another user or conflicts with existing link', async () => {
    const { isOAuthMappingFailure, mapOAuthProfileToExtendedUser } = await import(
      '../../../lib/auth/ssoProviders'
    );

    findUsersByEmailAndTypeMock.mockResolvedValueOnce([{
      user_id: 'internal-tech-1',
      email: 'tech@example.com',
      username: 'tech@example.com',
      user_type: 'internal',
      tenant: tenantId,
      is_inactive: false,
    }]);
    dbState.authAccountByProviderRow = {
      user_id: 'portal-user-other',
      provider_account_id: 'oid-conflict',
    };

    const rejected = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'tech@example.com',
      profile: { oid: 'oid-conflict', tid: 'entra-tid-1' },
    });

    expect(isOAuthMappingFailure(rejected)).toBe(true);
    expect(rejected.authFailure).toMatchObject({
      code: 'no_matching_user',
      userType: 'internal',
    });
  });

  it('S9/F035: rejects Microsoft client-portal sign-in and queues email_conflict when duplicate client users share the email', async () => {
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce({
      user_id: 'portal-dup-1',
      email: 'dup@alpha.test',
      username: 'dup@alpha.test',
      first_name: 'Dup',
      last_name: 'One',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-dup-1',
      client_portal_entra_metadata: {
        managed: true,
        clientId: 'client-alpha',
        managedTenantId: 'managed-shared',
        entraTenantId: 'entra-tid-shared',
        entraObjectId: 'oid-dup',
      },
    });
    dbState.clientUsersByEmailRows = [
      { user_id: 'portal-dup-1', contact_id: 'contact-dup-1' },
      { user_id: 'portal-dup-2', contact_id: 'contact-dup-2' },
    ];
    dbState.contactsRow = {
      contact_name_id: 'contact-dup-1',
      client_id: 'client-alpha',
      is_inactive: false,
    };

    const { isOAuthMappingFailure, mapOAuthProfileToExtendedUser } = await import(
      '../../../lib/auth/ssoProviders'
    );
    const mapped = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'dup@alpha.test',
      profile: { oid: 'oid-dup', tid: 'entra-tid-shared' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });

    expect(isOAuthMappingFailure(mapped)).toBe(true);
    expect(mapped.authFailure).toEqual({
      code: 'no_matching_user',
      providerEmail: 'dup@alpha.test',
      userType: 'client',
    });
    expect(queueEntraPortalConflictWithDbMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId,
        managedTenantId: 'managed-shared',
        clientId: 'client-alpha',
        entraTenantId: 'entra-tid-shared',
        entraObjectId: 'oid-dup',
        email: 'dup@alpha.test',
        conflictType: 'email_conflict',
        source: 'microsoft_sign_in',
      })
    );
  });

  it('S9/SECURITY: rejects missing oid in mapper, defers unbound autoLinkClient gate to signIn callback so signed linking can run, and verifies canonical entra_contact_links', async () => {
    const {
      hasVerifiedCanonicalEntraContactLink,
      isOAuthMappingFailure,
      mapOAuthProfileToExtendedUser,
    } = await import('../../../lib/auth/ssoProviders');

    // 1. Unbound client-portal user with valid oid and zero conflicts passes the mapper so
    //    `callbacks.signIn` / `ensureOAuthAccountLink` can evaluate signed link authorization
    //    (and still fails closed when neither signed link, canonical link, nor autoLinkClient applies).
    const unboundUserRow = {
      user_id: 'portal-unbound-1',
      email: 'unbound@alpha.test',
      username: 'unbound@alpha.test',
      first_name: 'Unbound',
      last_name: 'User',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-unbound-1',
    };
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce(unboundUserRow);
    dbState.userByIdRow = unboundUserRow;
    dbState.contactsRow = {
      contact_name_id: 'contact-unbound-1',
      client_id: 'client-alpha',
      is_inactive: false,
    };
    dbState.tenantSettingsRow = {
      settings: { sso: { autoLinkClient: false } },
    };

    const unboundResult = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'unbound@alpha.test',
      profile: { oid: 'oid-unbound', tid: 'entra-tid-shared' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });

    expect(isOAuthMappingFailure(unboundResult)).toBe(false);
    expect(unboundResult).toMatchObject({
      id: 'portal-unbound-1',
      clientId: 'client-alpha',
      contactId: 'contact-unbound-1',
    });
    await expect(
      hasVerifiedCanonicalEntraContactLink({
        tenant: tenantId,
        userId: 'portal-unbound-1',
        microsoftObjectId: 'oid-unbound',
        microsoftTenantId: 'entra-tid-shared',
      })
    ).resolves.toBe(false);

    // 2. Microsoft client-portal profile missing `oid` must fail closed in the mapper even if autoLinkClient is enabled.
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce({
      user_id: 'portal-no-oid',
      email: 'nooid@alpha.test',
      username: 'nooid@alpha.test',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-unbound-1',
    });
    dbState.tenantSettingsRow = {
      settings: { sso: { autoLinkClient: true } },
    };

    const missingOidResult = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'nooid@alpha.test',
      profile: { tid: 'entra-tid-shared' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });

    expect(isOAuthMappingFailure(missingOidResult)).toBe(true);
    expect(missingOidResult.authFailure?.code).toBe('no_matching_user');

    // 3. When autoLinkClient is explicitly enabled and no conflicts exist, sign-in is permitted.
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce({
      user_id: 'portal-autolink-1',
      email: 'autolink@alpha.test',
      username: 'autolink@alpha.test',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-unbound-1',
    });
    dbState.tenantSettingsRow = {
      settings: { sso: { autoLinkClient: true } },
    };

    const autoLinkAllowed = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'autolink@alpha.test',
      profile: { oid: 'oid-autolink', tid: 'entra-tid-shared' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });

    expect(isOAuthMappingFailure(autoLinkAllowed)).toBe(false);
    expect(autoLinkAllowed).toMatchObject({
      id: 'portal-autolink-1',
      clientId: 'client-alpha',
      contactId: 'contact-unbound-1',
    });

    // 4. Verified canonical entra_contact_links alone (consistent with resolved client/contact) passes both mapper and canonical verifier.
    const canonicalUserRow = {
      user_id: 'portal-canonical-1',
      email: 'canonical@alpha.test',
      username: 'canonical@alpha.test',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-unbound-1',
    };
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce(canonicalUserRow);
    dbState.userByIdRow = canonicalUserRow;
    dbState.tenantSettingsRow = {
      settings: { sso: { autoLinkClient: false } },
    };
    dbState.entraLinkByIdentityRows = [
      {
        link_id: 'link-canonical-1',
        client_id: 'client-alpha',
        contact_name_id: 'contact-unbound-1',
        entra_tenant_id: 'entra-tid-shared',
        entra_object_id: 'oid-canonical',
      },
    ];
    dbState.entraLinkByContactRow = dbState.entraLinkByIdentityRows[0];

    const canonicalAllowed = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'canonical@alpha.test',
      profile: { oid: 'OID-CANONICAL', tid: 'ENTRA-TID-SHARED' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });

    expect(isOAuthMappingFailure(canonicalAllowed)).toBe(false);
    expect(canonicalAllowed).toMatchObject({
      id: 'portal-canonical-1',
      clientId: 'client-alpha',
      contactId: 'contact-unbound-1',
    });
    await expect(
      hasVerifiedCanonicalEntraContactLink({
        tenant: tenantId,
        userId: 'portal-canonical-1',
        microsoftObjectId: 'OID-CANONICAL',
        microsoftTenantId: 'ENTRA-TID-SHARED',
      })
    ).resolves.toBe(true);

    // Mismatched canonical link client fails closed to false.
    dbState.entraLinkByIdentityRows = [
      {
        link_id: 'link-canonical-mismatch',
        client_id: 'client-beta',
        contact_name_id: 'contact-unbound-1',
        entra_tenant_id: 'entra-tid-shared',
        entra_object_id: 'oid-canonical',
      },
    ];
    dbState.entraLinkByContactRow = dbState.entraLinkByIdentityRows[0];
    await expect(
      hasVerifiedCanonicalEntraContactLink({
        tenant: tenantId,
        userId: 'portal-canonical-1',
        microsoftObjectId: 'OID-CANONICAL',
        microsoftTenantId: 'ENTRA-TID-SHARED',
      })
    ).resolves.toBe(false);
  });

  it('S9/Option B: canUseUnmappedMicrosoftClientPortalContinuity classifies mapped, retired, metadata-bound, linked, malformed, and error states fail-closed', async () => {
    const { canUseUnmappedMicrosoftClientPortalContinuity } = await import(
      '../../../lib/auth/ssoProviders'
    );

    const baseUser = {
      user_id: 'portal-optb-1',
      email: 'optb@standalone.test',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-optb-1',
      client_portal_entra_metadata: null,
    };
    const baseContact = {
      contact_name_id: 'contact-optb-1',
      client_id: 'client-optb',
      is_inactive: false,
    };

    const resetBase = () => {
      dbState.userByIdRow = { ...baseUser };
      dbState.contactsRow = { ...baseContact };
      dbState.clientUsersByEmailRows = [{ user_id: 'portal-optb-1' }];
      dbState.entraClientMappingsRows = [];
      dbState.entraLinkByContactRow = undefined;
      dbState.authAccountByUserRow = undefined;
      dbState.throwOnTable = undefined;
    };

    // 1. Clean unmapped, unlinked client -> true
    resetBase();
    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
    ).resolves.toBe(true);

    // 2. Active mapping_state='mapped' -> false
    resetBase();
    dbState.entraClientMappingsRows = [
      {
        mapping_id: 'map-1',
        client_id: 'client-optb',
        mapping_state: 'mapped',
        is_active: true,
        client_portal_entra_provisioning_mode: 'built_in',
      },
    ];
    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
    ).resolves.toBe(false);

    // 3. Active mapping_state='mapped' with client_portal_entra_provisioning_mode='disabled' -> false
    resetBase();
    dbState.entraClientMappingsRows = [
      {
        mapping_id: 'map-disabled',
        client_id: 'client-optb',
        mapping_state: 'mapped',
        is_active: true,
        client_portal_entra_provisioning_mode: 'disabled',
      },
    ];
    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
    ).resolves.toBe(false);

    // 4. Pending needs_review row bound to client -> false
    resetBase();
    dbState.entraClientMappingsRows = [
      {
        mapping_id: 'map-review',
        client_id: 'client-optb',
        mapping_state: 'needs_review',
        is_active: true,
      },
    ];
    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
    ).resolves.toBe(false);

    // 5. Retired mapping (is_active=false) -> true
    resetBase();
    dbState.entraClientMappingsRows = [
      {
        mapping_id: 'map-retired',
        client_id: 'client-optb',
        mapping_state: 'mapped',
        is_active: false,
      },
    ];
    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
    ).resolves.toBe(true);

    // 6. Active rows bound to client_id fail closed regardless of mapping_state; active placeholder rows with client_id=null remain unmapped (true)
    for (const state of ['unmapped', 'skipped', 'skip_for_now']) {
      resetBase();
      dbState.entraClientMappingsRows = [
        {
          mapping_id: `map-${state}`,
          client_id: 'client-optb',
          mapping_state: state,
          is_active: true,
        },
      ];
      await expect(
        canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
      ).resolves.toBe(false);

      resetBase();
      dbState.entraClientMappingsRows = [
        {
          mapping_id: `map-placeholder-${state}`,
          client_id: null,
          mapping_state: state,
          is_active: true,
        },
      ];
      await expect(
        canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
      ).resolves.toBe(true);
    }

    // 7. client_portal_entra_metadata bindings -> false
    for (const boundMeta of [
      { managed: true },
      { clientId: 'client-optb' },
      { mappingId: 'map-old' },
      { managedTenantId: 'mt-1' },
      { entraTenantId: 'tid-1' },
      { entraObjectId: 'oid-1' },
    ]) {
      resetBase();
      dbState.userByIdRow = { ...baseUser, client_portal_entra_metadata: boundMeta };
      await expect(
        canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
      ).resolves.toBe(false);
    }

    // 8. Malformed / non-object metadata -> false (fail closed)
    for (const malformedMeta of ['', '   ', '{not-valid-json', '[]', '123', ['bad'], 42, true]) {
      resetBase();
      dbState.userByIdRow = { ...baseUser, client_portal_entra_metadata: malformedMeta };
      await expect(
        canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
      ).resolves.toBe(false);
    }

    // 9. Missing contact, inactive contact, missing client_id, duplicate client email -> false
    resetBase();
    dbState.contactsRow = undefined;
    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
    ).resolves.toBe(false);

    resetBase();
    dbState.contactsRow = { ...baseContact, is_inactive: true };
    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
    ).resolves.toBe(false);

    resetBase();
    dbState.contactsRow = { ...baseContact, client_id: null };
    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
    ).resolves.toBe(false);

    resetBase();
    dbState.clientUsersByEmailRows = [
      { user_id: 'portal-optb-1' },
      { user_id: 'portal-optb-dup' },
    ];
    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
    ).resolves.toBe(false);

    // 10. Active entra_contact_links on contact -> false
    resetBase();
    dbState.entraLinkByContactRow = { link_id: 'active-link-1' };
    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
    ).resolves.toBe(false);

    // 11. Existing Microsoft user_auth_accounts row with genuine GUID oid -> false
    resetBase();
    dbState.authAccountByUserRow = {
      user_id: 'portal-optb-1',
      provider_account_id: '11111111-2222-4333-8444-555555555555',
    };
    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
    ).resolves.toBe(false);

    // 12. DB lookup throw -> false
    resetBase();
    dbState.throwOnTable = 'entra_client_tenant_mappings';
    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({ tenant: tenantId, userId: 'portal-optb-1' })
    ).resolves.toBe(false);
  });

  it('S9/Option B: mapOAuthProfileToExtendedUser missing-oid guard fails closed for mapped, metadata-bound, or already-linked users and allows unmapped unlinked continuity when autoLinkClient is off', async () => {
    const { isOAuthMappingFailure, mapOAuthProfileToExtendedUser } = await import(
      '../../../lib/auth/ssoProviders'
    );

    const baseUser = {
      user_id: 'portal-missing-oid-1',
      email: 'no-oid@standalone.test',
      username: 'no-oid@standalone.test',
      first_name: 'No',
      last_name: 'Oid',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-missing-oid-1',
    };

    const resetMissingOidState = () => {
      dbState.contactsRow = {
        contact_name_id: 'contact-missing-oid-1',
        client_id: 'client-standalone',
        is_inactive: false,
      };
      dbState.clientUsersByEmailRows = [{ user_id: 'portal-missing-oid-1' }];
      dbState.entraClientMappingsRows = [];
      dbState.entraLinkByContactRow = undefined;
      dbState.authAccountByUserRow = undefined;
      dbState.tenantSettingsRow = { settings: { sso: { autoLinkClient: false } } };
      dbState.throwOnTable = undefined;
    };

    // 1. Mapped client + missing oid -> rejected fail-closed.
    resetMissingOidState();
    dbState.entraClientMappingsRows = [
      {
        mapping_id: 'map-active',
        client_id: 'client-standalone',
        mapping_state: 'mapped',
        is_active: true,
      },
    ];
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce(baseUser);
    const mappedMissingOid = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'no-oid@standalone.test',
      profile: { tid: 'entra-tid-1' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(mappedMissingOid)).toBe(true);
    expect(mappedMissingOid.authFailure?.code).toBe('no_matching_user');

    // 2. Metadata-bound user on unmapped client + missing oid -> rejected fail-closed.
    resetMissingOidState();
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce({
      ...baseUser,
      client_portal_entra_metadata: { managed: true, entraObjectId: 'oid-bound' },
    });
    const metadataBoundMissingOid = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'no-oid@standalone.test',
      profile: { tid: 'entra-tid-1' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(metadataBoundMissingOid)).toBe(true);
    expect(metadataBoundMissingOid.authFailure?.code).toBe('no_matching_user');

    // 3. Already-linked user (existing Microsoft user_auth_accounts row with genuine GUID oid) + missing oid -> rejected fail-closed.
    resetMissingOidState();
    dbState.authAccountByUserRow = {
      user_id: 'portal-missing-oid-1',
      provider_account_id: '22222222-3333-4444-8555-666666666666',
    };
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce(baseUser);
    const alreadyLinkedMissingOid = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'no-oid@standalone.test',
      profile: { tid: 'entra-tid-1' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(alreadyLinkedMissingOid)).toBe(true);
    expect(alreadyLinkedMissingOid.authFailure?.code).toBe('no_matching_user');

    // 4. Unmapped, unlinked user + autoLinkClient=false + missing oid -> allowed for read-only Option B continuity.
    resetMissingOidState();
    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce(baseUser);
    const unmappedContinuityMissingOid = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'no-oid@standalone.test',
      profile: { tid: 'entra-tid-ext' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(unmappedContinuityMissingOid)).toBe(false);
    expect(unmappedContinuityMissingOid).toMatchObject({
      id: 'portal-missing-oid-1',
      clientId: 'client-standalone',
      contactId: 'contact-missing-oid-1',
    });
  });

  it('S9/legacy-placeholder: treats stored Microsoft provider_account_id matching own user_id as unlinked while still blocking real conflicts', async () => {
    const {
      canUseUnmappedMicrosoftClientPortalContinuity,
      isOAuthMappingFailure,
      mapOAuthProfileToExtendedUser,
    } = await import('../../../lib/auth/ssoProviders');

    // 1. Internal user with legacy placeholder (mixed-case/trimmed) -> sign-in succeeds, no conflict queued.
    findUsersByEmailAndTypeMock.mockResolvedValueOnce([
      {
        user_id: 'internal-legacy-1',
        email: 'legacy-tech@example.com',
        username: 'legacy-tech@example.com',
        first_name: 'Legacy',
        last_name: 'Tech',
        user_type: 'internal',
        tenant: tenantId,
        is_inactive: false,
      },
    ]);
    dbState.authAccountByUserRow = {
      user_id: 'internal-legacy-1',
      provider_account_id: '  INTERNAL-LEGACY-1  ',
    };
    dbState.authAccountByProviderRow = undefined;

    const internalLegacyResult = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'legacy-tech@example.com',
      profile: { oid: 'oid-real-internal', tid: 'entra-tid-1' },
    });
    expect(isOAuthMappingFailure(internalLegacyResult)).toBe(false);
    expect(internalLegacyResult).toMatchObject({
      id: 'internal-legacy-1',
      user_type: 'internal',
      tenant: tenantId,
    });
    expect(queueEntraPortalConflictWithDbMock).not.toHaveBeenCalled();

    // 2. Unmapped client-portal user with legacy placeholder -> Option B continuity returns true, and sign-in succeeds both with oid and without oid.
    const unmappedClientUser = {
      user_id: 'portal-legacy-unmapped-1',
      email: 'legacy-unmapped@standalone.test',
      username: 'legacy-unmapped@standalone.test',
      first_name: 'Legacy',
      last_name: 'Client',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-legacy-unmapped-1',
      client_portal_entra_metadata: null,
    };
    dbState.userByIdRow = unmappedClientUser;
    dbState.contactsRow = {
      contact_name_id: 'contact-legacy-unmapped-1',
      client_id: 'client-legacy-unmapped',
      is_inactive: false,
    };
    dbState.clientUsersByEmailRows = [{ user_id: 'portal-legacy-unmapped-1' }];
    dbState.entraClientMappingsRows = [];
    dbState.entraLinkByContactRow = undefined;
    dbState.entraLinkByIdentityRows = [];
    dbState.authAccountByProviderRow = undefined;
    dbState.authAccountByUserRow = {
      user_id: 'portal-legacy-unmapped-1',
      provider_account_id: 'PORTAL-LEGACY-UNMAPPED-1',
    };
    dbState.tenantSettingsRow = { settings: { sso: { autoLinkClient: false } } };

    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({
        tenant: tenantId,
        userId: 'portal-legacy-unmapped-1',
      })
    ).resolves.toBe(true);

    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce(unmappedClientUser);
    const clientWithOid = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'legacy-unmapped@standalone.test',
      profile: { oid: 'oid-real-client', tid: 'entra-tid-ext' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(clientWithOid)).toBe(false);
    expect(clientWithOid).toMatchObject({
      id: 'portal-legacy-unmapped-1',
      clientId: 'client-legacy-unmapped',
      contactId: 'contact-legacy-unmapped-1',
    });
    expect(queueEntraPortalConflictWithDbMock).not.toHaveBeenCalled();

    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce(unmappedClientUser);
    const clientMissingOid = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'legacy-unmapped@standalone.test',
      profile: { tid: 'entra-tid-ext' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(clientMissingOid)).toBe(false);
    expect(clientMissingOid).toMatchObject({
      id: 'portal-legacy-unmapped-1',
      clientId: 'client-legacy-unmapped',
      contactId: 'contact-legacy-unmapped-1',
    });

    // 3. Mapped client-portal user with legacy placeholder -> continuity still fails closed (false) and missing-oid fails closed.
    dbState.entraClientMappingsRows = [
      {
        mapping_id: 'map-active-legacy',
        client_id: 'client-legacy-unmapped',
        mapping_state: 'mapped',
        is_active: true,
      },
    ];
    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({
        tenant: tenantId,
        userId: 'portal-legacy-unmapped-1',
      })
    ).resolves.toBe(false);

    findUserByEmailTenantAndTypeMock.mockResolvedValueOnce(unmappedClientUser);
    const mappedMissingOid = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'legacy-unmapped@standalone.test',
      profile: { tid: 'entra-tid-1' },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(mappedMissingOid)).toBe(true);
    expect(mappedMissingOid.authFailure?.code).toBe('no_matching_user');

    // 4. Genuine different GUID oid stored on internal user -> still refused and queues oauth_link_conflict.
    dbState.entraClientMappingsRows = [];
    dbState.authAccountByUserRow = {
      user_id: 'internal-legacy-1',
      provider_account_id: '33333333-4444-4555-8666-777777777777',
    };
    findUsersByEmailAndTypeMock.mockResolvedValueOnce([
      {
        user_id: 'internal-legacy-1',
        email: 'legacy-tech@example.com',
        username: 'legacy-tech@example.com',
        user_type: 'internal',
        tenant: tenantId,
        is_inactive: false,
      },
    ]);
    const genuineConflict = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'legacy-tech@example.com',
      profile: { oid: '44444444-5555-4666-8777-888888888888', tid: 'entra-tid-1' },
    });
    expect(isOAuthMappingFailure(genuineConflict)).toBe(true);
    expect(genuineConflict.authFailure?.code).toBe('no_matching_user');
    expect(queueEntraPortalConflictWithDbMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        conflictType: 'oauth_link_conflict',
        entraObjectId: '44444444-5555-4666-8777-888888888888',
      })
    );

    // 5. Presenting oid already linked to another user -> still refused even if current user has legacy placeholder.
    queueEntraPortalConflictWithDbMock.mockClear();
    dbState.authAccountByUserRow = {
      user_id: 'internal-legacy-1',
      provider_account_id: 'internal-legacy-1',
    };
    dbState.authAccountByProviderRow = {
      user_id: 'other-user-99',
      provider_account_id: 'oid-owned-by-other',
    };
    findUsersByEmailAndTypeMock.mockResolvedValueOnce([
      {
        user_id: 'internal-legacy-1',
        email: 'legacy-tech@example.com',
        username: 'legacy-tech@example.com',
        user_type: 'internal',
        tenant: tenantId,
        is_inactive: false,
      },
    ]);
    const reverseConflict = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'legacy-tech@example.com',
      profile: { oid: 'oid-owned-by-other', tid: 'entra-tid-1' },
    });
    expect(isOAuthMappingFailure(reverseConflict)).toBe(true);
    expect(reverseConflict.authFailure?.code).toBe('no_matching_user');
    expect(queueEntraPortalConflictWithDbMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        conflictType: 'oauth_link_conflict',
        entraObjectId: 'oid-owned-by-other',
      })
    );
  });

  it('S9/bulk-sso-placeholder: allows internal user with bulk-SSO email placeholder in user_auth_accounts to sign in without conflict', async () => {
    const { isOAuthMappingFailure, mapOAuthProfileToExtendedUser } = await import(
      '../../../lib/auth/ssoProviders'
    );

    findUsersByEmailAndTypeMock.mockResolvedValueOnce([
      {
        user_id: 'internal-bulk-alice',
        email: 'alice@contoso.com',
        username: 'alice@contoso.com',
        first_name: 'Alice',
        last_name: 'Bulk',
        user_type: 'internal',
        tenant: tenantId,
        is_inactive: false,
      },
    ]);
    dbState.authAccountByUserRow = {
      user_id: 'internal-bulk-alice',
      provider_account_id: 'alice@contoso.com',
    };
    dbState.authAccountByProviderRow = undefined;

    const mapped = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'alice@contoso.com',
      profile: {
        oid: '11111111-2222-4333-8444-555555555555',
        tid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      },
    });

    expect(isOAuthMappingFailure(mapped)).toBe(false);
    expect(mapped).toMatchObject({
      id: 'internal-bulk-alice',
      email: 'alice@contoso.com',
      user_type: 'internal',
      tenant: tenantId,
    });
    expect(queueEntraPortalConflictWithDbMock).not.toHaveBeenCalled();

    // Stored email placeholder belonging to a different email than the presenting account:
    // - Presenting the stale placeholder email fails normal user resolution (no_matching_user).
    findUsersByEmailAndTypeMock.mockResolvedValueOnce([]);
    const staleEmailAttempt = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'old-alice@contoso.com',
      profile: {
        oid: '11111111-2222-4333-8444-555555555555',
        tid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      },
    });
    expect(isOAuthMappingFailure(staleEmailAttempt)).toBe(true);
    expect(staleEmailAttempt.authFailure?.code).toBe('no_matching_user');

    // - Presenting the Alga user's real email with a different stored placeholder email still blocks reverse OID conflicts.
    findUsersByEmailAndTypeMock.mockResolvedValueOnce([
      {
        user_id: 'internal-bulk-alice',
        email: 'alice@contoso.com',
        username: 'alice@contoso.com',
        first_name: 'Alice',
        last_name: 'Bulk',
        user_type: 'internal',
        tenant: tenantId,
        is_inactive: false,
      },
    ]);
    dbState.authAccountByUserRow = {
      user_id: 'internal-bulk-alice',
      provider_account_id: 'old-alice@contoso.com',
    };
    dbState.authAccountByProviderRow = {
      user_id: 'other-owner-user',
      provider_account_id: '99999999-8888-4777-8666-555555555555',
    };
    const reverseBlocked = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'alice@contoso.com',
      profile: {
        oid: '\t99999999-8888-4777-8666-555555555555\n',
        tid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      },
    });
    expect(isOAuthMappingFailure(reverseBlocked)).toBe(true);
    expect(reverseBlocked.authFailure?.code).toBe('no_matching_user');
    expect(dbState.userAuthAccountsRawFilters).toContainEqual({
      sql: MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL,
      bindings: ['99999999-8888-4777-8666-555555555555'],
    });

    // Mapped client-portal user holding an email placeholder still fails Option B continuity closed.
    const { canUseUnmappedMicrosoftClientPortalContinuity } = await import(
      '../../../lib/auth/ssoProviders'
    );
    dbState.userByIdRow = {
      user_id: 'portal-mapped-email-ph',
      email: 'client@alpha.test',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-mapped-email-ph',
      client_portal_entra_metadata: null,
    };
    dbState.contactsRow = {
      contact_name_id: 'contact-mapped-email-ph',
      client_id: 'client-mapped-email-ph',
      is_inactive: false,
    };
    dbState.clientUsersByEmailRows = [{ user_id: 'portal-mapped-email-ph' }];
    dbState.entraClientMappingsRows = [
      {
        mapping_id: 'map-email-ph',
        client_id: 'client-mapped-email-ph',
        mapping_state: 'mapped',
        is_active: true,
      },
    ];
    dbState.entraLinkByContactRow = undefined;
    dbState.authAccountByProviderRow = undefined;
    dbState.authAccountByUserRow = {
      user_id: 'portal-mapped-email-ph',
      provider_account_id: 'client@alpha.test',
    };
    await expect(
      canUseUnmappedMicrosoftClientPortalContinuity({
        tenant: tenantId,
        userId: 'portal-mapped-email-ph',
      })
    ).resolves.toBe(false);
  });

  it('S10: denies Microsoft client-portal sign-in while canonical entra_contact_links is in pending_reconciliation without queueing a permanent conflict', async () => {
    const {
      hasVerifiedCanonicalEntraContactLink,
      isOAuthMappingFailure,
      mapOAuthProfileToExtendedUser,
    } = await import('../../../lib/auth/ssoProviders');

    const tenantId = '11111111-1111-4111-8111-111111111111';
    const pendingUser = {
      user_id: 'portal-pending-transfer-1',
      email: 'alice.pending@shared.test',
      username: 'alice.pending@shared.test',
      user_type: 'client',
      tenant: tenantId,
      is_inactive: false,
      contact_id: 'contact-a-1',
      client_portal_entra_metadata: {
        managed: true,
        clientId: 'client-a',
        entraTenantId: 'entra-dir-s10',
        entraObjectId: 'obj-pending-alice',
      },
    };
    findUserByEmailTenantAndTypeMock.mockResolvedValue(pendingUser);
    dbState.userByIdRow = pendingUser;
    dbState.contactsRow = {
      contact_name_id: 'contact-a-1',
      client_id: 'client-a',
      is_inactive: false,
    };
    dbState.clientUsersByEmailRows = [{ user_id: 'portal-pending-transfer-1' }];
    dbState.authAccountByProviderRow = undefined;
    dbState.authAccountByUserRow = {
      user_id: 'portal-pending-transfer-1',
      provider_account_id: 'obj-pending-alice',
    };
    dbState.entraLinkByIdentityRows = [
      {
        link_id: 'link-pending-1',
        client_id: 'client-b',
        contact_name_id: 'contact-b-1',
        entra_tenant_id: 'entra-dir-s10',
        entra_object_id: 'obj-pending-alice',
        is_active: false,
        link_status: 'pending_reconciliation',
      },
    ];
    dbState.entraLinkByContactRow = undefined;

    const mapped = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'alice.pending@shared.test',
      profile: {
        oid: 'obj-pending-alice',
        tid: 'entra-dir-s10',
        preferred_username: 'alice.pending@shared.test',
      },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });

    expect(isOAuthMappingFailure(mapped)).toBe(true);
    expect(mapped.authFailure?.code).toBe('inactive_user');
    expect(queueEntraPortalConflictWithDbMock).not.toHaveBeenCalled();

    await expect(
      hasVerifiedCanonicalEntraContactLink({
        tenant: tenantId,
        userId: 'portal-pending-transfer-1',
        microsoftObjectId: 'obj-pending-alice',
        microsoftTenantId: 'entra-dir-s10',
      })
    ).resolves.toBe(false);
  });
});
