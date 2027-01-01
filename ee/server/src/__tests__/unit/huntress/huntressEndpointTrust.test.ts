/**
 * No caller input or stored value may direct a Huntress request, or the Basic
 * credentials it carries, to an untrusted origin. Real axios client, real
 * loopback servers: the hostile one must receive nothing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startLoopbackServer, type LoopbackServer } from './loopbackServer';

const TENANT = 'tenant-huntress-endpoint';
const RECONNECT = 'Huntress endpoint is not trusted. Disconnect and reconnect Huntress.';

const state = vi.hoisted(() => ({
  row: undefined as Record<string, unknown> | undefined,
  getTenantSecret: vi.fn(),
  setTenantSecret: vi.fn(),
  syncedWith: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (handler: (...args: unknown[]) => Promise<unknown>) =>
    async (...args: unknown[]) =>
      handler({ user_id: 'msp-1', user_type: 'internal' }, { tenant: TENANT }, ...args),
  hasPermission: async () => true,
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: async () => undefined }));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getTenantSecret: state.getTenantSecret,
    setTenantSecret: state.setTenantSecret,
  }),
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/db', () => ({
  createTenantKnex: async () => ({ knex: { fn: { now: () => 'now' } } }),
}));
vi.mock('@alga-psa/db', () => ({
  withTransaction: vi.fn(),
  tenantDb: () => ({
    table: (name: string) => {
      const builder: Record<string, any> = {};
      builder.where = () => builder;
      builder.select = async () => [];
      builder.first = async () => (name === 'rmm_integrations' ? state.row : undefined);
      builder.update = async (changes: Record<string, unknown>) => {
        state.row = { ...state.row, ...changes };
      };
      builder.insert = (values: Record<string, unknown>) => {
        state.row = { integration_id: 'int-1', ...values };
        return { returning: async () => [{ integration_id: 'int-1' }] };
      };
      return builder;
    },
  }),
}));
// The initial organization sync issues a real request through the client it is given.
vi.mock('@ee/lib/integrations/huntress/organizations/orgSync', () => ({
  syncHuntressOrganizations: async (
    _knex: unknown,
    _tenant: string,
    _integrationId: string,
    client: { listOrganizations: () => Promise<unknown> }
  ) => {
    await client.listOrganizations();
    state.syncedWith();
    return { created: 0, autoMatched: 0 };
  },
}));

const { connectHuntress, syncHuntressOrganizationMappings } = await import(
  '@ee/lib/actions/integrations/huntressActions'
);
const { HuntressClient, createHuntressClient } = await import(
  '@ee/lib/integrations/huntress/huntressClient'
);

let hostile: LoopbackServer;
let trusted: LoopbackServer;

beforeEach(async () => {
  hostile = await startLoopbackServer();
  trusted = await startLoopbackServer();
  state.row = undefined;
  state.syncedWith.mockReset();
  state.setTenantSecret.mockReset();
  state.getTenantSecret.mockReset();
  state.getTenantSecret.mockImplementation(async (_tenant: string, name: string) => `value-of-${name}`);
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('HUNTRESS_API_BASE_URL', trusted.url);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all([hostile.close(), trusted.close()]);
});

const connect = (extra: Record<string, unknown> = {}) =>
  connectHuntress({ apiKey: 'key', apiSecret: 'secret', ...extra } as never);

describe('connectHuntress endpoint', () => {
  it('ignores a caller-supplied baseUrl and uses and stores only the trusted origin', async () => {
    const result = await connect({ baseUrl: hostile.url });

    expect(hostile.requests).toEqual([]);
    expect(result).toEqual({ success: true, accountName: 'MSP' });
    expect(trusted.requests.map((r) => r.path.split('?')[0])).toEqual(['/v1/account', '/v1/organizations']);
    expect(state.syncedWith).toHaveBeenCalled();
    expect(state.row?.instance_url).toBe(trusted.url);
  });

  it('fails before any request or secret write when the server override is refused', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_ENV', 'production');

    const result = await connect();

    expect(trusted.requests).toEqual([]);
    expect(state.setTenantSecret).not.toHaveBeenCalled();
    expect(state.row).toBeUndefined();
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('HUNTRESS_API_BASE_URL') });
  });
});

describe('createHuntressClient stored URL', () => {
  it('refuses an untrusted stored URL without reading secrets or sending anything', async () => {
    state.row = { instance_url: hostile.url };

    const outcome = await createHuntressClient(TENANT)
      .then((client) => client!.getAccount())
      .then(
        () => 'sent',
        (error: Error) => error.message
      );

    expect(hostile.requests).toEqual([]);
    expect(state.getTenantSecret).not.toHaveBeenCalled();
    expect(outcome).toBe(RECONNECT);
  });

  it.each([null, 'https://api.huntress.io', 'https://api.huntress.io/'])(
    'accepts a stored URL of %s for the vendor origin',
    async (stored) => {
      vi.stubEnv('HUNTRESS_API_BASE_URL', '');
      state.row = { instance_url: stored };

      const client = await createHuntressClient(TENANT);

      expect((client as any).http.defaults.baseURL).toBe('https://api.huntress.io');
    }
  );

  it('records the reconnect message on the row when a manual sync meets an untrusted URL', async () => {
    state.row = { integration_id: 'int-1', is_active: true, instance_url: hostile.url };

    const result = await syncHuntressOrganizationMappings().catch((error: Error) => error);

    expect(hostile.requests).toEqual([]);
    expect(state.getTenantSecret).not.toHaveBeenCalled();
    expect(result).toEqual({ success: false, error: RECONNECT });
    expect(state.row).toMatchObject({ sync_status: 'error', sync_error: RECONNECT });
  });
});

describe('HuntressClient redirects', () => {
  it('does not follow a redirect to another server', async () => {
    const redirecting = await startLoopbackServer((res) => {
      res.writeHead(302, { location: `${hostile.url}/v1/account` });
      res.end();
    });
    try {
      const client = new HuntressClient({ apiKey: 'key', apiSecret: 'secret', baseUrl: redirecting.url });

      const outcome = await client.getAccount().then(
        () => 'followed',
        () => 'refused'
      );

      expect(redirecting.requests).toHaveLength(1);
      expect(hostile.requests).toEqual([]);
      expect(outcome).toBe('refused');
    } finally {
      await redirecting.close();
    }
  });
});
