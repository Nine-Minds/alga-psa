import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL } from '@alga-psa/auth/lib/sso/microsoftOAuthLinkIdentity';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

const getAdminConnectionMock = vi.fn();

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: () => getAdminConnectionMock(),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

function buildKnexHarness(
  conflictingUserId?: string | null,
  existingUserProviderAccountId?: string | null,
  existingUserMetadata?: unknown
) {
  const rawMock = vi.fn(async () => undefined);
  const reverseRawFilters: Array<{ sql: string; bindings: unknown[] }> = [];
  const mergeMock = vi.fn(async () => undefined);
  const insertMock = vi.fn(() => ({
    onConflict: vi.fn(() => ({
      merge: mergeMock,
    })),
  }));

  const tableMock: any = vi.fn(() => {
    let whereFilter: Record<string, unknown> = {};
    let excludedUserId: string | null = null;
    const chain: any = {
      where: vi.fn((filter: Record<string, unknown>) => {
        whereFilter = { ...whereFilter, ...filter };
        return chain;
      }),
      andWhereRaw: vi.fn((sql: string, bindings: unknown[]) => {
        reverseRawFilters.push({ sql, bindings });
        return chain;
      }),
      whereNot: vi.fn((_field: string, value: string) => {
        excludedUserId = value;
        return chain;
      }),
      first: vi.fn(async () => {
        if ('user_id' in whereFilter) {
          return existingUserProviderAccountId || existingUserMetadata !== undefined
            ? {
                provider_account_id: existingUserProviderAccountId ?? undefined,
                metadata: existingUserMetadata,
              }
            : undefined;
        }
        return conflictingUserId && conflictingUserId !== excludedUserId
          ? { user_id: conflictingUserId }
          : undefined;
      }),
      insert: insertMock,
    };
    return chain;
  });
  tableMock.fn = { now: vi.fn(() => 'db-now') };
  tableMock.raw = rawMock;
  tableMock.transaction = vi.fn(async (callback: (trx: any) => Promise<unknown>) => callback(tableMock));
  return { knex: tableMock, insertMock, mergeMock, rawMock, reverseRawFilters };
}

function buildFindHarness(records: Array<Record<string, unknown>>) {
  const filters: Record<string, unknown> = {};
  let lowerProviderAccountId: string | null = null;
  const tableMock: any = vi.fn(() => {
    const chain: any = {
      where: vi.fn((nextFilters: Record<string, unknown>) => {
        Object.assign(filters, nextFilters);
        return chain;
      }),
      andWhere: vi.fn((nextFilters: Record<string, unknown>) => {
        Object.assign(filters, nextFilters);
        return chain;
      }),
      andWhereRaw: vi.fn((sql: string, bindings: unknown[]) => {
        if (sql === MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL && typeof bindings?.[0] === 'string') {
          lowerProviderAccountId = bindings[0];
        }
        return chain;
      }),
      orderBy: vi.fn(() => chain),
      // The tenant no longer arrives as one of this query's own filters — the
      // tenantDb facade applies it — so it is matched from the recorded scope.
      first: vi.fn(async () =>
        records.find(
          (record) =>
            (chain.scopedTenant === null || record.tenant === chain.scopedTenant) &&
            Object.entries(filters).every(([key, value]) => record[key] === value) &&
            (lowerProviderAccountId === null ||
              String(record.provider_account_id ?? '').trim().toLowerCase() === lowerProviderAccountId)
        )
      ),
    };
    return withTenantScope(chain);
  });
  return { knex: tableMock };
}

describe('upsertOAuthAccountLink conflict detection', () => {
  beforeEach(() => {
    vi.resetModules();
    getAdminConnectionMock.mockReset();
  });

  it('rejects linking a provider account already linked to a different user before upsert', async () => {
    const harness = buildKnexHarness('different-user');
    getAdminConnectionMock.mockResolvedValue(harness.knex);

    const { upsertOAuthAccountLink, OAuthAccountLinkConflictError } = await import(
      '@ee/lib/auth/oauthAccountLinks'
    );

    await expect(
      upsertOAuthAccountLink({
        tenant: 'tenant-1',
        userId: 'target-user',
        provider: 'microsoft',
        providerAccountId: 'entra-object-1',
      })
    ).rejects.toBeInstanceOf(OAuthAccountLinkConflictError);

    expect(harness.insertMock).not.toHaveBeenCalled();
    expect(harness.rawMock).toHaveBeenCalledWith(
      'select pg_advisory_xact_lock(hashtext(?), hashtext(?))',
      ['oauth_account_link', 'tenant-1:microsoft:entra-object-1']
    );
  });

  it('allows refreshing the link when the provider account is only linked to the same user', async () => {
    const harness = buildKnexHarness('target-user');
    getAdminConnectionMock.mockResolvedValue(harness.knex);

    const { upsertOAuthAccountLink } = await import('@ee/lib/auth/oauthAccountLinks');

    await upsertOAuthAccountLink({
      tenant: 'tenant-1',
      userId: 'target-user',
      provider: 'microsoft',
      providerAccountId: 'entra-object-1',
    });

    expect(harness.insertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-1',
        user_id: 'target-user',
        provider: 'microsoft',
        provider_account_id: 'entra-object-1',
      })
    );
  });

  it('F035: rejects silently overwriting a user already linked to a different Microsoft provider_account_id', async () => {
    const harness = buildKnexHarness(null, '11111111-2222-4333-8444-555555555555');
    getAdminConnectionMock.mockResolvedValue(harness.knex);

    const { upsertOAuthAccountLink, OAuthAccountLinkConflictError } = await import(
      '@ee/lib/auth/oauthAccountLinks'
    );

    await expect(
      upsertOAuthAccountLink({
        tenant: 'tenant-1',
        userId: 'target-user',
        provider: 'microsoft',
        providerAccountId: '66666666-7777-4888-8999-aaaaaaaaaaaa',
      })
    ).rejects.toBeInstanceOf(OAuthAccountLinkConflictError);

    expect(harness.insertMock).not.toHaveBeenCalled();
  });

  it('finds provider account links within the requested tenant', async () => {
    const harness = buildFindHarness([
      {
        tenant: 'tenant-1',
        user_id: 'other-tenant-user',
        provider: 'microsoft',
        provider_account_id: 'entra-object-1',
      },
      {
        tenant: 'tenant-2',
        user_id: 'current-tenant-user',
        provider: 'microsoft',
        provider_account_id: 'entra-object-1',
      },
    ]);
    getAdminConnectionMock.mockResolvedValue(harness.knex);

    const { findOAuthAccountLink } = await import('@ee/lib/auth/oauthAccountLinks');

    await expect(
      findOAuthAccountLink('microsoft', 'entra-object-1', 'tenant-2')
    ).resolves.toEqual(
      expect.objectContaining({
        tenant: 'tenant-2',
        user_id: 'current-tenant-user',
      })
    );
  });

  it('S9: normalizes Microsoft provider_account_id case-insensitively in reverse conflict checks, advisory lock key, and findOAuthAccountLink', async () => {
    const harness = buildKnexHarness('different-user');
    getAdminConnectionMock.mockResolvedValue(harness.knex);

    const { upsertOAuthAccountLink, findOAuthAccountLink, OAuthAccountLinkConflictError } =
      await import('@ee/lib/auth/oauthAccountLinks');

    await expect(
      upsertOAuthAccountLink({
        tenant: 'tenant-1',
        userId: 'target-user',
        provider: 'microsoft',
        providerAccountId: 'ENTRA-OBJECT-MIXED',
      })
    ).rejects.toBeInstanceOf(OAuthAccountLinkConflictError);

    expect(harness.insertMock).not.toHaveBeenCalled();
    expect(harness.rawMock).toHaveBeenCalledWith(
      'select pg_advisory_xact_lock(hashtext(?), hashtext(?))',
      ['oauth_account_link', 'tenant-1:microsoft:entra-object-mixed']
    );
    expect(harness.reverseRawFilters).toContainEqual({
      sql: MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL,
      bindings: ['entra-object-mixed'],
    });

    const findHarness = buildFindHarness([
      {
        tenant: 'tenant-2',
        user_id: 'current-tenant-user',
        provider: 'microsoft',
        provider_account_id: 'entra-object-mixed',
      },
    ]);
    getAdminConnectionMock.mockResolvedValue(findHarness.knex);

    await expect(
      findOAuthAccountLink('microsoft', 'ENTRA-OBJECT-MIXED', 'tenant-2')
    ).resolves.toEqual(
      expect.objectContaining({
        tenant: 'tenant-2',
        user_id: 'current-tenant-user',
      })
    );
  });

  it('S9: preserves existing OAuth ownership metadata on subsequent sign-in upsert (object and JSON-string)', async () => {
    const existingMetadata = {
      source: 'entra_sync',
      clientId: 'client-alpha',
      mappingId: 'mapping-alpha',
      managedTenantId: 'managed-tenant-1',
      entraTenantId: 'entra-tid-1',
      entitlementGroupId: 'grp-alpha',
      entitlementMembershipMode: 'direct',
    };
    const harness = buildKnexHarness(null, 'entra-object-1', existingMetadata);
    getAdminConnectionMock.mockResolvedValue(harness.knex);

    const { upsertOAuthAccountLink } = await import('@ee/lib/auth/oauthAccountLinks');

    await upsertOAuthAccountLink({
      tenant: 'tenant-1',
      userId: 'target-user',
      provider: 'microsoft',
      providerAccountId: 'entra-object-1',
      providerEmail: 'alice@alpha.test',
      metadata: {
        linkMode: 'login',
        linkNonce: undefined,
        clientId: undefined,
      },
    });

    expect(harness.mergeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          source: 'entra_sync',
          clientId: 'client-alpha',
          mappingId: 'mapping-alpha',
          managedTenantId: 'managed-tenant-1',
          entraTenantId: 'entra-tid-1',
          entitlementGroupId: 'grp-alpha',
          entitlementMembershipMode: 'direct',
          linkMode: 'login',
        }),
      })
    );

    // JSON-string metadata stored in DB is also parsed and preserved, while explicit incoming fields update.
    const stringHarness = buildKnexHarness(
      null,
      'entra-object-1',
      JSON.stringify({ clientId: 'client-alpha', mappingId: 'mapping-old', source: 'entra_sync' })
    );
    getAdminConnectionMock.mockResolvedValue(stringHarness.knex);

    await upsertOAuthAccountLink({
      tenant: 'tenant-1',
      userId: 'target-user',
      provider: 'microsoft',
      providerAccountId: 'entra-object-1',
      metadata: {
        mappingId: 'mapping-new',
        linkMode: 'login',
      },
    });

    expect(stringHarness.mergeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          source: 'entra_sync',
          clientId: 'client-alpha',
          mappingId: 'mapping-new',
          linkMode: 'login',
        }),
      })
    );
  });

  it('S9/scope: scopes forward-direction link guard to Microsoft so Google link updates remain unaffected while reverse conflicts stay blocked', async () => {
    const googleForwardHarness = buildKnexHarness(null, 'google-sub-old');
    getAdminConnectionMock.mockResolvedValue(googleForwardHarness.knex);

    const { upsertOAuthAccountLink, OAuthAccountLinkConflictError } = await import(
      '@ee/lib/auth/oauthAccountLinks'
    );

    await expect(
      upsertOAuthAccountLink({
        tenant: 'tenant-1',
        userId: 'target-user',
        provider: 'google',
        providerAccountId: 'google-sub-new',
      })
    ).resolves.toBeUndefined();
    expect(googleForwardHarness.insertMock).toHaveBeenCalledTimes(1);

    // Reverse conflict (another user already owns the Google providerAccountId) remains blocked.
    const googleReverseHarness = buildKnexHarness('other-user', null);
    getAdminConnectionMock.mockResolvedValue(googleReverseHarness.knex);

    await expect(
      upsertOAuthAccountLink({
        tenant: 'tenant-1',
        userId: 'target-user',
        provider: 'google',
        providerAccountId: 'google-sub-owned-by-other',
      })
    ).rejects.toBeInstanceOf(OAuthAccountLinkConflictError);
    expect(googleReverseHarness.insertMock).not.toHaveBeenCalled();
  });

  it('S9/legacy-placeholder: upgrades a stored Microsoft placeholder equal to user_id (case-insensitive/trimmed) to the real oid while still blocking real conflicts', async () => {
    const placeholderHarness = buildKnexHarness(null, '  TARGET-USER  ', {
      linkMode: 'login',
      legacyNote: 'kept',
    });
    getAdminConnectionMock.mockResolvedValue(placeholderHarness.knex);

    const { upsertOAuthAccountLink, OAuthAccountLinkConflictError } = await import(
      '@ee/lib/auth/oauthAccountLinks'
    );

    await expect(
      upsertOAuthAccountLink({
        tenant: 'tenant-1',
        userId: 'target-user',
        provider: 'microsoft',
        providerAccountId: 'oid-upgraded-real',
        providerEmail: 'user@example.com',
        metadata: { linkMode: 'link' },
      })
    ).resolves.toBeUndefined();

    expect(placeholderHarness.insertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-1',
        user_id: 'target-user',
        provider: 'microsoft',
        provider_account_id: 'oid-upgraded-real',
      })
    );
    expect(placeholderHarness.mergeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider_account_id: 'oid-upgraded-real',
        metadata: expect.objectContaining({
          legacyNote: 'kept',
          linkMode: 'link',
        }),
      })
    );

    // Bulk-SSO email placeholder upgrades in place to the real GUID oid while preserving metadata.
    const emailPlaceholderHarness = buildKnexHarness(null, 'alice@contoso.com', {
      source: 'bulk-assignment',
    });
    getAdminConnectionMock.mockResolvedValue(emailPlaceholderHarness.knex);

    await expect(
      upsertOAuthAccountLink({
        tenant: 'tenant-1',
        userId: 'target-user',
        provider: 'microsoft',
        providerAccountId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        providerEmail: 'alice@contoso.com',
        metadata: { linkMode: 'auto-link' },
      })
    ).resolves.toBeUndefined();
    expect(emailPlaceholderHarness.mergeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider_account_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        metadata: expect.objectContaining({
          source: 'bulk-assignment',
          linkMode: 'auto-link',
        }),
      })
    );

    // Reverse conflict still throws even when target user holds a legacy placeholder.
    const reverseWithPlaceholderHarness = buildKnexHarness('other-user', 'target-user');
    getAdminConnectionMock.mockResolvedValue(reverseWithPlaceholderHarness.knex);

    await expect(
      upsertOAuthAccountLink({
        tenant: 'tenant-1',
        userId: 'target-user',
        provider: 'microsoft',
        providerAccountId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
      })
    ).rejects.toBeInstanceOf(OAuthAccountLinkConflictError);
    expect(reverseWithPlaceholderHarness.insertMock).not.toHaveBeenCalled();

    // Genuine different stored GUID oid still throws OAuthAccountLinkConflictError.
    const genuineDifferentHarness = buildKnexHarness(
      null,
      '11111111-2222-4333-8444-555555555555'
    );
    getAdminConnectionMock.mockResolvedValue(genuineDifferentHarness.knex);

    await expect(
      upsertOAuthAccountLink({
        tenant: 'tenant-1',
        userId: 'target-user',
        provider: 'microsoft',
        providerAccountId: '66666666-7777-4888-8999-aaaaaaaaaaaa',
      })
    ).rejects.toBeInstanceOf(OAuthAccountLinkConflictError);
    expect(genuineDifferentHarness.insertMock).not.toHaveBeenCalled();
  });

  it('S9/concurrency: acquires user-slot advisory lock before provider-account lock and opens a transaction for non-transactional connections while joining existing transactions', async () => {
    const { upsertOAuthAccountLink } = await import('@ee/lib/auth/oauthAccountLinks');

    // 1. Explicit non-transactional Knex pool (`isTransaction` unset): opens a transaction and acquires locks in strict order.
    const poolHarness = buildKnexHarness(null, '  TARGET-USER  ');
    await expect(
      upsertOAuthAccountLink(
        {
          tenant: 'tenant-1',
          userId: '  TARGET-USER  ',
          provider: 'microsoft',
          providerAccountId: 'OID-REAL-1',
        },
        poolHarness.knex
      )
    ).resolves.toBeUndefined();

    expect(poolHarness.knex.transaction).toHaveBeenCalledTimes(1);
    expect(poolHarness.rawMock.mock.calls).toEqual([
      [
        'select pg_advisory_xact_lock(hashtext(?), hashtext(?))',
        ['oauth_account_link_user', 'tenant-1:microsoft:target-user'],
      ],
      [
        'select pg_advisory_xact_lock(hashtext(?), hashtext(?))',
        ['oauth_account_link', 'tenant-1:microsoft:oid-real-1'],
      ],
    ]);

    // 2. Existing Knex transaction (`isTransaction = true`): joins directly without starting a nested transaction while preserving lock order.
    const trxHarness = buildKnexHarness(null, 'target-user');
    trxHarness.knex.isTransaction = true;
    await expect(
      upsertOAuthAccountLink(
        {
          tenant: 'tenant-1',
          userId: 'target-user',
          provider: 'microsoft',
          providerAccountId: 'OID-REAL-2',
        },
        trxHarness.knex
      )
    ).resolves.toBeUndefined();

    expect(trxHarness.knex.transaction).not.toHaveBeenCalled();
    expect(trxHarness.rawMock.mock.calls).toEqual([
      [
        'select pg_advisory_xact_lock(hashtext(?), hashtext(?))',
        ['oauth_account_link_user', 'tenant-1:microsoft:target-user'],
      ],
      [
        'select pg_advisory_xact_lock(hashtext(?), hashtext(?))',
        ['oauth_account_link', 'tenant-1:microsoft:oid-real-2'],
      ],
    ]);
  });

  it('S9/whitespace-oid: persists trimmed and lowercased Microsoft OIDs and catches whitespace-padded stored/incoming reverse conflicts', async () => {
    const canonicalOid = '11111111-2222-4333-8444-555555555555';
    const paddedMixedOid = `  ${canonicalOid.toUpperCase()}  `;

    // 1. Persistence normalizes padded mixed-case Microsoft OIDs in both insert and merge.
    const writeHarness = buildKnexHarness(null, null);
    getAdminConnectionMock.mockResolvedValue(writeHarness.knex);

    const { upsertOAuthAccountLink, findOAuthAccountLink, OAuthAccountLinkConflictError } =
      await import('@ee/lib/auth/oauthAccountLinks');

    await upsertOAuthAccountLink({
      tenant: 'tenant-1',
      userId: 'target-user',
      provider: 'microsoft',
      providerAccountId: paddedMixedOid,
      providerEmail: 'alice@contoso.com',
    });

    expect(writeHarness.insertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'microsoft',
        provider_account_id: canonicalOid,
      })
    );
    expect(writeHarness.mergeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider_account_id: canonicalOid,
      })
    );
    expect(writeHarness.reverseRawFilters).toContainEqual({
      sql: MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL,
      bindings: [canonicalOid],
    });

    // 2. Reverse conflict catches padded incoming OID (including tab/newline padding) with full whitespace SQL predicate.
    const tabNewlineMixedOid = `\t${canonicalOid.toUpperCase()}\n`;
    const conflictHarness = buildKnexHarness('different-owner');
    getAdminConnectionMock.mockResolvedValue(conflictHarness.knex);

    await expect(
      upsertOAuthAccountLink({
        tenant: 'tenant-1',
        userId: 'target-user',
        provider: 'microsoft',
        providerAccountId: tabNewlineMixedOid,
      })
    ).rejects.toBeInstanceOf(OAuthAccountLinkConflictError);
    expect(conflictHarness.reverseRawFilters).toContainEqual({
      sql: MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL,
      bindings: [canonicalOid],
    });
    expect(conflictHarness.insertMock).not.toHaveBeenCalled();

    // 3. findOAuthAccountLink matches a tab/newline-padded mixed-case stored Microsoft OID.
    const findHarness = buildFindHarness([
      {
        tenant: 'tenant-1',
        user_id: 'padded-owner-user',
        provider: 'microsoft',
        provider_account_id: tabNewlineMixedOid,
      },
    ]);
    getAdminConnectionMock.mockResolvedValue(findHarness.knex);

    await expect(
      findOAuthAccountLink('microsoft', canonicalOid, 'tenant-1')
    ).resolves.toEqual(
      expect.objectContaining({
        tenant: 'tenant-1',
        user_id: 'padded-owner-user',
      })
    );
  });
});
