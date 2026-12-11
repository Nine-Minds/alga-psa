import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * T017: the CE-side "is the bot configured" predicate — which drives the Teams
 * settings banner and the shell integration-health alert — must agree with the
 * EE runtime resolver across every case, without importing EE code.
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
    getAdminConnectionMock: vi.fn(async () => ({}) as unknown),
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
  isBotConnectorConfiguredFromEnv,
  resolveTeamsBotConnectorStatus,
  teamsBotCredentialSource,
} from '@alga-psa/integrations/lib/teamsBotConnector';
import {
  resetTeamsBotCredentialsCacheForTests,
  resolveBotCredentials,
} from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotCredentials';

const TENANT = '11111111-1111-1111-1111-111111111111';
const FAKE_KNEX = {} as any;

function seedProfile(overrides: { integration?: Record<string, unknown>; profile?: Record<string, unknown> } = {}) {
  hoisted.state.integrations.push({
    tenant: TENANT,
    selected_profile_id: 'profile-1',
    install_status: 'active',
    ...overrides.integration,
  } as any);
  hoisted.state.profiles.push({
    tenant: TENANT,
    profile_id: 'profile-1',
    client_id: 'client-1',
    tenant_id: 'directory-1',
    client_secret_ref: 'secret-ref-1',
    is_archived: false,
    ...overrides.profile,
  } as any);
  hoisted.state.secrets.set(`${TENANT}:secret-ref-1`, 'profile-secret-1');
}

async function eeConfigured(): Promise<boolean> {
  resetTeamsBotCredentialsCacheForTests();
  return (await resolveBotCredentials(TENANT)) !== null;
}

async function ceConfigured(): Promise<boolean> {
  return (await resolveTeamsBotConnectorStatus({ knex: FAKE_KNEX, tenant: TENANT })).configured;
}

describe('CE bot-configured predicate parity with the EE resolver', () => {
  beforeEach(() => {
    hoisted.state.integrations = [];
    hoisted.state.profiles = [];
    hoisted.state.secrets = new Map();
    hoisted.state.tableReads = 0;
    hoisted.state.secretReads = 0;
    resetTeamsBotCredentialsCacheForTests();
    vi.stubEnv('TEAMS_BOT_APP_ID', '');
    vi.stubEnv('TEAMS_BOT_APP_TENANT_ID', '');
    vi.stubEnv('TEAMS_BOT_APP_PASSWORD', '');
    vi.stubEnv('DEPLOYMENT_PROFILE', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('T017: reports the deployment credential source from the profile only', () => {
    expect(teamsBotCredentialSource()).toBe('env');
    vi.stubEnv('DEPLOYMENT_PROFILE', 'appliance');
    expect(teamsBotCredentialSource()).toBe('env_then_profile');
  });

  it('T017: environment variables set -> configured in both modes, with no database or secret reads', async () => {
    vi.stubEnv('TEAMS_BOT_APP_ID', 'env-bot-app');
    vi.stubEnv('TEAMS_BOT_APP_TENANT_ID', 'env-bot-directory');
    vi.stubEnv('TEAMS_BOT_APP_PASSWORD', 'env-bot-secret');
    seedProfile();

    for (const profile of ['', 'appliance']) {
      vi.stubEnv('DEPLOYMENT_PROFILE', profile);
      expect(isBotConnectorConfiguredFromEnv()).toBe(true);
      await expect(ceConfigured()).resolves.toBe(true);
      await expect(eeConfigured()).resolves.toBe(true);
    }

    expect(hoisted.state.tableReads).toBe(0);
    expect(hoisted.state.secretReads).toBe(0);
  });

  it('T017: hosted with the variables unset -> not configured, even with a complete profile', async () => {
    seedProfile();

    await expect(ceConfigured()).resolves.toBe(false);
    await expect(eeConfigured()).resolves.toBe(false);
    expect(hoisted.state.tableReads).toBe(0);
  });

  it('T017: appliance with a complete profile -> configured on both sides', async () => {
    vi.stubEnv('DEPLOYMENT_PROFILE', 'appliance');
    seedProfile();

    await expect(ceConfigured()).resolves.toBe(true);
    await expect(eeConfigured()).resolves.toBe(true);
  });

  it('T017: appliance with an incomplete profile -> not configured on both sides', async () => {
    vi.stubEnv('DEPLOYMENT_PROFILE', 'appliance');

    const incompleteCases: Array<{
      label: string;
      seed: () => void;
    }> = [
      { label: 'no integration row', seed: () => {} },
      {
        label: 'not_configured status',
        seed: () => seedProfile({ integration: { install_status: 'not_configured' } }),
      },
      {
        label: 'no selected profile',
        seed: () => seedProfile({ integration: { selected_profile_id: null } }),
      },
      { label: 'archived profile', seed: () => seedProfile({ profile: { is_archived: true } }) },
      { label: 'no client id', seed: () => seedProfile({ profile: { client_id: null } }) },
      { label: 'no directory id', seed: () => seedProfile({ profile: { tenant_id: null } }) },
      {
        label: 'no stored client secret',
        seed: () => {
          seedProfile();
          hoisted.state.secrets.clear();
        },
      },
    ];

    for (const testCase of incompleteCases) {
      hoisted.state.integrations = [];
      hoisted.state.profiles = [];
      hoisted.state.secrets = new Map();
      testCase.seed();

      await expect(ceConfigured(), testCase.label).resolves.toBe(false);
      await expect(eeConfigured(), testCase.label).resolves.toBe(false);
    }
  });

  it('T017: one or two of the three variables counts as none of them', async () => {
    vi.stubEnv('TEAMS_BOT_APP_ID', 'env-bot-app');
    vi.stubEnv('TEAMS_BOT_APP_TENANT_ID', 'env-bot-directory');

    expect(isBotConnectorConfiguredFromEnv()).toBe(false);
    await expect(ceConfigured()).resolves.toBe(false);
    await expect(eeConfigured()).resolves.toBe(false);
  });
});
