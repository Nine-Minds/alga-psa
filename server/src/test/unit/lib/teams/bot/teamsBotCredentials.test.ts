import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Resolver contract (T002-T006). The database and secret store are faked at the
 * `@alga-psa/db` / `@alga-psa/core/secrets` seam the resolver imports, so the
 * precedence rules, the tenant scoping and the "zero reads in env mode"
 * guarantee are all observable without a live database.
 */

const hoisted = vi.hoisted(() => {
  interface IntegrationRow {
    tenant: string;
    selected_profile_id: string | null;
    install_status: string;
  }
  interface ProfileRow {
    tenant: string;
    profile_id: string;
    client_id: string | null;
    tenant_id: string | null;
    client_secret_ref: string | null;
    is_archived: boolean;
  }

  const state = {
    integrations: [] as IntegrationRow[],
    profiles: [] as ProfileRow[],
    secrets: new Map<string, string>(),
    tableReads: 0,
    secretReads: 0,
    adminConnections: 0,
  };

  function rowsFor(table: string, tenant: string): Array<Record<string, unknown>> {
    if (table.startsWith('teams_integrations')) {
      return state.integrations.filter((row) => row.tenant === tenant) as unknown as Array<Record<string, unknown>>;
    }
    if (table.startsWith('microsoft_profiles')) {
      return state.profiles.filter((row) => row.tenant === tenant) as unknown as Array<Record<string, unknown>>;
    }
    throw new Error(`Unexpected table: ${table}`);
  }

  function buildQuery(table: string, tenant: string) {
    state.tableReads += 1;
    const filters: Record<string, unknown> = {};
    const chain: any = {
      where: (criteria: Record<string, unknown>) => {
        Object.assign(filters, criteria);
        return chain;
      },
      first: async () =>
        rowsFor(table, tenant).find((row) =>
          Object.entries(filters).every(([key, value]) => row[key] === value)
        ),
    };
    return chain;
  }

  return {
    state,
    getAdminConnectionMock: vi.fn(async () => {
      state.adminConnections += 1;
      return {} as unknown;
    }),
    tenantDbMock: vi.fn((_conn: unknown, tenant: string) => ({
      table: (table: string) => buildQuery(table, tenant),
    })),
    getTenantSecretMock: vi.fn(async (tenant: string, ref: string) => {
      state.secretReads += 1;
      return state.secrets.get(`${tenant}:${ref}`) ?? null;
    }),
  };
});

vi.mock('@alga-psa/db', () => ({
  getAdminConnection: hoisted.getAdminConnectionMock,
  tenantDb: hoisted.tenantDbMock,
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({ getTenantSecret: hoisted.getTenantSecretMock }),
}));

import {
  isBotConnectorConfigured,
  readBotCredentialsFromEnv,
  resetTeamsBotCredentialsCacheForTests,
  resolveBotCredentials,
  evictProfileBotCredentials,
} from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotCredentials';

const TENANT_A = '11111111-1111-1111-1111-111111111111';
const TENANT_B = '22222222-2222-2222-2222-222222222222';

function seedReadyProfileTenant(tenant: string, overrides: Record<string, unknown> = {}) {
  hoisted.state.integrations.push({
    tenant,
    selected_profile_id: `profile-${tenant}`,
    install_status: 'active',
    ...(overrides.integration as Record<string, unknown> | undefined),
  } as any);
  hoisted.state.profiles.push({
    tenant,
    profile_id: `profile-${tenant}`,
    client_id: `client-${tenant}`,
    tenant_id: `directory-${tenant}`,
    client_secret_ref: `secret-ref-${tenant}`,
    is_archived: false,
    ...(overrides.profile as Record<string, unknown> | undefined),
  } as any);
  hoisted.state.secrets.set(`${tenant}:secret-ref-${tenant}`, `secret-${tenant}`);
}

function readCounts() {
  return { tableReads: hoisted.state.tableReads, secretReads: hoisted.state.secretReads };
}

function stubEnvCredentials() {
  vi.stubEnv('TEAMS_BOT_APP_ID', 'env-bot-app');
  vi.stubEnv('TEAMS_BOT_APP_TENANT_ID', 'env-bot-directory');
  vi.stubEnv('TEAMS_BOT_APP_PASSWORD', 'env-bot-secret');
}

describe('teamsBotCredentials resolver', () => {
  beforeEach(() => {
    hoisted.state.integrations = [];
    hoisted.state.profiles = [];
    hoisted.state.secrets = new Map();
    hoisted.state.tableReads = 0;
    hoisted.state.secretReads = 0;
    hoisted.state.adminConnections = 0;
    resetTeamsBotCredentialsCacheForTests();
    vi.stubEnv('TEAMS_BOT_APP_ID', '');
    vi.stubEnv('TEAMS_BOT_APP_TENANT_ID', '');
    vi.stubEnv('TEAMS_BOT_APP_PASSWORD', '');
    vi.stubEnv('DEPLOYMENT_PROFILE', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('T002: all three variables win with source env and touch neither database nor secret store, in both capability modes', async () => {
    stubEnvCredentials();
    seedReadyProfileTenant(TENANT_A);

    for (const profile of ['', 'appliance']) {
      vi.stubEnv('DEPLOYMENT_PROFILE', profile);
      resetTeamsBotCredentialsCacheForTests();

      await expect(resolveBotCredentials(TENANT_A)).resolves.toEqual({
        appId: 'env-bot-app',
        tenantId: 'env-bot-directory',
        password: 'env-bot-secret',
        source: 'env',
      });
    }

    expect(readCounts()).toEqual({ tableReads: 0, secretReads: 0 });
    expect(hoisted.state.adminConnections).toBe(0);
  });

  it('T003: hosted capability with the variables unset resolves null even for a complete profile', async () => {
    seedReadyProfileTenant(TENANT_A);

    await expect(resolveBotCredentials(TENANT_A)).resolves.toBeNull();
    await expect(isBotConnectorConfigured(TENANT_A)).resolves.toBe(false);
    expect(readCounts()).toEqual({ tableReads: 0, secretReads: 0 });
  });

  it('T004: one or two of three variables counts as unset and never mixes with profile values', async () => {
    vi.stubEnv('DEPLOYMENT_PROFILE', 'appliance');
    seedReadyProfileTenant(TENANT_A);

    for (const partial of [
      { TEAMS_BOT_APP_ID: 'env-bot-app' },
      { TEAMS_BOT_APP_ID: 'env-bot-app', TEAMS_BOT_APP_TENANT_ID: 'env-bot-directory' },
      { TEAMS_BOT_APP_PASSWORD: 'env-bot-secret' },
    ]) {
      vi.stubEnv('TEAMS_BOT_APP_ID', partial.TEAMS_BOT_APP_ID ?? '');
      vi.stubEnv('TEAMS_BOT_APP_TENANT_ID', partial.TEAMS_BOT_APP_TENANT_ID ?? '');
      vi.stubEnv('TEAMS_BOT_APP_PASSWORD', partial.TEAMS_BOT_APP_PASSWORD ?? '');
      resetTeamsBotCredentialsCacheForTests();

      expect(readBotCredentialsFromEnv()).toBeNull();
      await expect(resolveBotCredentials(TENANT_A)).resolves.toEqual({
        appId: `client-${TENANT_A}`,
        tenantId: `directory-${TENANT_A}`,
        password: `secret-${TENANT_A}`,
        source: 'profile',
      });
    }
  });

  it('T004: a partially set environment is logged once, not per call', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('TEAMS_BOT_APP_ID', 'env-bot-app');

    readBotCredentialsFromEnv();
    readBotCredentialsFromEnv();
    readBotCredentialsFromEnv();

    expect(warn.mock.calls.filter((call) => String(call[0]).includes('partially set'))).toHaveLength(1);
  });

  it('T005: appliance capability resolves the selected profile client id, directory id and stored secret', async () => {
    vi.stubEnv('DEPLOYMENT_PROFILE', 'appliance');
    seedReadyProfileTenant(TENANT_A);

    await expect(resolveBotCredentials(TENANT_A)).resolves.toEqual({
      appId: `client-${TENANT_A}`,
      tenantId: `directory-${TENANT_A}`,
      password: `secret-${TENANT_A}`,
      source: 'profile',
    });
    await expect(isBotConnectorConfigured(TENANT_A)).resolves.toBe(true);
  });

  it('T005: a resolved profile is cached per tenant and re-read after eviction', async () => {
    vi.stubEnv('DEPLOYMENT_PROFILE', 'appliance');
    seedReadyProfileTenant(TENANT_A);

    await resolveBotCredentials(TENANT_A);
    const afterFirst = readCounts();
    await resolveBotCredentials(TENANT_A);
    expect(readCounts()).toEqual(afterFirst);

    // A rotated secret is picked up on the next resolution after eviction, with
    // no restart involved.
    hoisted.state.secrets.set(`${TENANT_A}:secret-ref-${TENANT_A}`, 'rotated-secret');
    evictProfileBotCredentials(TENANT_A);
    await expect(resolveBotCredentials(TENANT_A)).resolves.toMatchObject({
      password: 'rotated-secret',
      source: 'profile',
    });
    expect(readCounts().secretReads).toBeGreaterThan(afterFirst.secretReads);
  });

  it('T006: resolves null for a missing tenant, missing row, not_configured status, missing or archived profile, and a missing secret', async () => {
    vi.stubEnv('DEPLOYMENT_PROFILE', 'appliance');

    // No tenant at all.
    await expect(resolveBotCredentials(null)).resolves.toBeNull();
    await expect(resolveBotCredentials('   ')).resolves.toBeNull();

    // No teams_integrations row.
    await expect(resolveBotCredentials(TENANT_A)).resolves.toBeNull();

    // install_status not_configured.
    resetTeamsBotCredentialsCacheForTests();
    seedReadyProfileTenant(TENANT_A, { integration: { install_status: 'not_configured' } });
    await expect(resolveBotCredentials(TENANT_A)).resolves.toBeNull();

    // Selected profile missing.
    resetTeamsBotCredentialsCacheForTests();
    hoisted.state.profiles = [];
    await expect(resolveBotCredentials(TENANT_A)).resolves.toBeNull();

    // Archived profile.
    resetTeamsBotCredentialsCacheForTests();
    hoisted.state.integrations = [];
    hoisted.state.profiles = [];
    seedReadyProfileTenant(TENANT_B, { profile: { is_archived: true } });
    await expect(resolveBotCredentials(TENANT_B)).resolves.toBeNull();

    // Secret missing from the store.
    resetTeamsBotCredentialsCacheForTests();
    hoisted.state.integrations = [];
    hoisted.state.profiles = [];
    seedReadyProfileTenant(TENANT_A);
    hoisted.state.secrets.delete(`${TENANT_A}:secret-ref-${TENANT_A}`);
    await expect(resolveBotCredentials(TENANT_A)).resolves.toBeNull();
  });

  it('T022: an unresolved profile is never cached, so a supplied secret resolves on the next read', async () => {
    vi.stubEnv('DEPLOYMENT_PROFILE', 'appliance');
    seedReadyProfileTenant(TENANT_A);
    hoisted.state.secrets.delete(`${TENANT_A}:secret-ref-${TENANT_A}`);

    await expect(resolveBotCredentials(TENANT_A)).resolves.toBeNull();

    // The admin supplies the missing client secret. Editing a Microsoft profile
    // evicts nothing, so the banner and the senders would stay wrong for the
    // whole TTL if "nothing resolved" were cached.
    hoisted.state.secrets.set(`${TENANT_A}:secret-ref-${TENANT_A}`, `secret-${TENANT_A}`);
    await expect(resolveBotCredentials(TENANT_A)).resolves.toMatchObject({
      password: `secret-${TENANT_A}`,
      source: 'profile',
    });
  });

  it('T022: fresh reads bypass a cached profile and refresh it for later cached reads', async () => {
    vi.stubEnv('DEPLOYMENT_PROFILE', 'appliance');
    seedReadyProfileTenant(TENANT_A);

    await expect(resolveBotCredentials(TENANT_A)).resolves.toMatchObject({
      password: `secret-${TENANT_A}`,
    });
    const afterFirst = readCounts();

    // Secret rotated in the profile, nothing evicted: this is exactly the state
    // an admin is in when they click Validate seconds after the edit.
    hoisted.state.secrets.set(`${TENANT_A}:secret-ref-${TENANT_A}`, 'rotated-secret');
    await expect(resolveBotCredentials(TENANT_A)).resolves.toMatchObject({
      password: `secret-${TENANT_A}`,
    });
    expect(readCounts()).toEqual(afterFirst);

    await expect(resolveBotCredentials(TENANT_A, { fresh: true })).resolves.toMatchObject({
      password: 'rotated-secret',
      source: 'profile',
    });
    expect(readCounts().secretReads).toBeGreaterThan(afterFirst.secretReads);

    // The fresh read refreshed the cache, so the send path stops serving the
    // secret Microsoft has already rejected.
    await expect(resolveBotCredentials(TENANT_A)).resolves.toMatchObject({
      password: 'rotated-secret',
    });
    await expect(isBotConnectorConfigured(TENANT_A, { fresh: true })).resolves.toBe(true);
  });

  it("T006: install_pending still resolves, so setup validation works before activation", async () => {
    vi.stubEnv('DEPLOYMENT_PROFILE', 'appliance');
    seedReadyProfileTenant(TENANT_A, { integration: { install_status: 'install_pending' } });

    await expect(resolveBotCredentials(TENANT_A)).resolves.toMatchObject({ source: 'profile' });
  });

  it('T024: not_configured resolves only for a caller that asks for it, and is never cached', async () => {
    vi.stubEnv('DEPLOYMENT_PROFILE', 'appliance');
    // The state the guided wizard runs in: a complete profile is selected but
    // Teams has not been activated (or was just deactivated).
    seedReadyProfileTenant(TENANT_A, { integration: { install_status: 'not_configured' } });

    await expect(resolveBotCredentials(TENANT_A)).resolves.toBeNull();

    // Setup validation asks about the profile, not the install state, so it
    // gets the credentials and can report what Microsoft says about them.
    await expect(
      resolveBotCredentials(TENANT_A, { fresh: true, includeUnconfigured: true })
    ).resolves.toEqual({
      appId: `client-${TENANT_A}`,
      tenantId: `directory-${TENANT_A}`,
      password: `secret-${TENANT_A}`,
      source: 'profile',
    });

    // Senders stay closed: the admin-facing read must not seed the cache they
    // share.
    await expect(resolveBotCredentials(TENANT_A)).resolves.toBeNull();
    await expect(isBotConnectorConfigured(TENANT_A)).resolves.toBe(false);
  });

  it("T006: never returns another tenant's profile", async () => {
    vi.stubEnv('DEPLOYMENT_PROFILE', 'appliance');
    seedReadyProfileTenant(TENANT_A);
    seedReadyProfileTenant(TENANT_B);

    await expect(resolveBotCredentials(TENANT_A)).resolves.toMatchObject({
      appId: `client-${TENANT_A}`,
      password: `secret-${TENANT_A}`,
    });
    await expect(resolveBotCredentials(TENANT_B)).resolves.toMatchObject({
      appId: `client-${TENANT_B}`,
      password: `secret-${TENANT_B}`,
    });
    expect(hoisted.tenantDbMock.mock.calls.map((call) => call[1])).toEqual(
      expect.arrayContaining([TENANT_A, TENANT_B])
    );
  });
});
