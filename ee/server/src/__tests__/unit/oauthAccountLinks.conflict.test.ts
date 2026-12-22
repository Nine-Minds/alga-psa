import { beforeEach, describe, expect, it, vi } from 'vitest';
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
  existingUserProviderAccountId?: string | null
) {
  const rawMock = vi.fn(async () => undefined);
  const reverseRawFilters: Array<{ sql: string; bindings: unknown[] }> = [];
  const insertMock = vi.fn(() => ({
    onConflict: vi.fn(() => ({
      merge: vi.fn(async () => undefined),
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
          return existingUserProviderAccountId
            ? { provider_account_id: existingUserProviderAccountId }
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
  return { knex: tableMock, insertMock, rawMock, reverseRawFilters };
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
        if (sql.includes('lower(provider_account_id)') && typeof bindings?.[0] === 'string') {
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
              String(record.provider_account_id ?? '').toLowerCase() === lowerProviderAccountId)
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
    const harness = buildKnexHarness(null, 'existing-other-oid');
    getAdminConnectionMock.mockResolvedValue(harness.knex);

    const { upsertOAuthAccountLink, OAuthAccountLinkConflictError } = await import(
      '@ee/lib/auth/oauthAccountLinks'
    );

    await expect(
      upsertOAuthAccountLink({
        tenant: 'tenant-1',
        userId: 'target-user',
        provider: 'microsoft',
        providerAccountId: 'incoming-new-oid',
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
      sql: 'lower(provider_account_id) = ?',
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
});
