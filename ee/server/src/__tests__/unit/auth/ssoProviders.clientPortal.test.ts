import { beforeEach, describe, expect, it, vi } from 'vitest';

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
  managedTenantRow: undefined as Record<string, unknown> | undefined,
  tenantSettingsRow: undefined as Record<string, unknown> | undefined,
}));

vi.mock('@ee/lib/integrations/entra/reconciliationQueueService', () => ({
  queueEntraPortalConflictWithDb: (...args: unknown[]) => queueEntraPortalConflictWithDbMock(...args),
}));

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => {
    return (table: string) => {
      const filters: Record<string, unknown> = {};
      const rawClauses: Array<{ sql: string; bindings?: unknown[] }> = [];
      const chain: any = {
        select: () => chain,
        whereRaw: (sql: string, bindings?: unknown[]) => {
          rawClauses.push({ sql, bindings });
          return chain;
        },
        andWhereRaw: (sql: string, bindings?: unknown[]) => {
          rawClauses.push({ sql, bindings });
          return chain;
        },
        where: (arg: unknown) => {
          if (arg && typeof arg === 'object') {
            Object.assign(filters, arg);
          }
          return chain;
        },
        limit: async () => {
          if (table === 'users') {
            return dbState.clientUsersByEmailRows;
          }
          if (table === 'entra_contact_links') {
            return dbState.entraLinkByIdentityRows;
          }
          return [];
        },
        first: async () => {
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
    dbState.managedTenantRow = undefined;
    dbState.tenantSettingsRow = undefined;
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

    // Forward conflict: portal user is already linked to a different oid
    queueEntraPortalConflictWithDbMock.mockClear();
    dbState.authAccountByProviderRow = undefined;
    dbState.authAccountByUserRow = {
      user_id: 'portal-user-a',
      provider_account_id: 'oid-original',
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
      profile: { oid: 'oid-spoofed', tid: 'entra-tid-shared' },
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
});
