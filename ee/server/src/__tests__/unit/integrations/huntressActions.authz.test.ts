import { beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT = 'tenant-huntress-authz';
const currentUserRef: { value: Record<string, unknown> } = { value: {} };

const mocks = vi.hoisted(() => ({
  hasPermission: vi.fn(),
  assertTierAccess: vi.fn(),
  createTenantKnex: vi.fn(),
  tenantDb: vi.fn(),
  getSecretProviderInstance: vi.fn(),
  huntressClient: vi.fn(),
  createHuntressClient: vi.fn(),
  syncHuntressOrganizations: vi.fn(),
  pollHuntressIncidents: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (handler: (...args: unknown[]) => Promise<unknown>) =>
    async (...args: unknown[]) =>
      handler(currentUserRef.value, { tenant: TENANT }, ...args),
  hasPermission: mocks.hasPermission,
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({
  assertTierAccess: mocks.assertTierAccess,
}));
vi.mock('@/lib/db', () => ({ createTenantKnex: mocks.createTenantKnex }));
vi.mock('@alga-psa/db', () => ({ tenantDb: mocks.tenantDb, withTransaction: vi.fn() }));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: mocks.getSecretProviderInstance,
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@ee/lib/integrations/huntress/huntressClient', () => ({
  HUNTRESS_DEFAULT_BASE_URL: 'https://api.huntress.io',
  HUNTRESS_API_KEY_SECRET: 'huntress_api_key',
  HUNTRESS_API_SECRET_SECRET: 'huntress_api_secret',
  HuntressClient: mocks.huntressClient,
  createHuntressClient: mocks.createHuntressClient,
}));
vi.mock('@ee/lib/integrations/huntress/organizations/orgSync', () => ({
  syncHuntressOrganizations: mocks.syncHuntressOrganizations,
}));
vi.mock('@ee/lib/integrations/huntress/incidents/incidentPoller', () => ({
  pollHuntressIncidents: mocks.pollHuntressIncidents,
}));

const actions = await import('@ee/lib/actions/integrations/huntressActions');

type Operation = 'read' | 'update';
const CASES: Array<[keyof typeof actions, Operation, unknown[]]> = [
  ['connectHuntress', 'update', [{ apiKey: 'key', apiSecret: 'secret' }]],
  ['getHuntressConnectionStatus', 'read', []],
  ['updateHuntressSettings', 'update', [{ autoCloseTickets: false }]],
  ['disconnectHuntressIntegration', 'update', []],
  ['syncHuntressOrganizationMappings', 'update', []],
  ['getHuntressOrganizationMappings', 'read', []],
  ['updateHuntressOrganizationMapping', 'update', ['mapping-1', { client_id: null }]],
  ['getHuntressRoutingOptions', 'read', []],
  ['runHuntressPollNow', 'update', []],
];
const READS = CASES.filter(([, operation]) => operation === 'read');
const MUTATIONS = CASES.filter(([, operation]) => operation === 'update');

const invoke = (name: keyof typeof actions, args: unknown[]) =>
  (actions[name] as (...a: unknown[]) => Promise<unknown>)(...args);

/** Everything a refused caller must never reach. */
const PROTECTED = [
  'assertTierAccess',
  'createTenantKnex',
  'tenantDb',
  'getSecretProviderInstance',
  'huntressClient',
  'createHuntressClient',
  'syncHuntressOrganizations',
  'pollHuntressIncidents',
] as const;

function expectNothingReached() {
  for (const name of PROTECTED) {
    expect(mocks[name], `${name} must not be called`).not.toHaveBeenCalled();
  }
}

/** An empty database: every query resolves to nothing. */
function emptyTable() {
  const builder: Record<string, any> = {};
  for (const method of ['where', 'whereNull', 'whereIn', 'select', 'orderBy', 'count', 'update']) {
    builder[method] = vi.fn(() => builder);
  }
  builder.first = vi.fn(async () => undefined);
  builder.insert = vi.fn(() => ({ returning: async () => [{ integration_id: 'int-1' }] }));
  builder.then = (resolve: (rows: unknown[]) => unknown) => resolve([]);
  return builder;
}

function grant(...granted: string[]) {
  mocks.hasPermission.mockImplementation(async (_user, resource, operation) =>
    granted.includes(`${resource}:${operation}`)
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  currentUserRef.value = { user_id: 'msp-1', tenant: TENANT, user_type: 'internal' };
  mocks.createTenantKnex.mockResolvedValue({ knex: { fn: { now: () => 'now' } } });
  mocks.tenantDb.mockReturnValue({ table: () => emptyTable(), tenantJoin: vi.fn() });
  mocks.getSecretProviderInstance.mockResolvedValue({
    setTenantSecret: vi.fn(),
    getTenantSecret: vi.fn(),
    deleteTenantSecret: vi.fn(),
  });
  mocks.huntressClient.mockImplementation(function () {
    return { getAccount: async () => ({ name: 'MSP', subdomain: 'msp' }) };
  });
});

describe('Huntress server action authorization', () => {
  it('covers every exported action', () => {
    expect(Object.keys(actions).sort()).toEqual(CASES.map(([name]) => name).sort());
  });

  it.each(CASES)('refuses a client portal user: %s', async (name, _operation, args) => {
    currentUserRef.value = { user_id: 'portal-1', tenant: TENANT, user_type: 'client' };
    // The default portal Admin role holds settings:update in production.
    grant('settings:read', 'settings:update');

    await expect(invoke(name, args)).rejects.toThrow(
      'Huntress integration actions are restricted to MSP users.'
    );
    expect(mocks.hasPermission).not.toHaveBeenCalled();
    expectNothingReached();
  });

  it.each([undefined, null, 'unknown'])('fails closed for user_type=%s', async (userType) => {
    currentUserRef.value = { user_id: 'odd-1', tenant: TENANT, user_type: userType };
    grant('system_settings:read', 'system_settings:update');

    await expect(invoke('getHuntressConnectionStatus', [])).rejects.toThrow('restricted to MSP users');
    expectNothingReached();
  });

  it.each(CASES)(
    'refuses an MSP user without system_settings: %s',
    async (name, operation, args) => {
      grant('settings:read', 'settings:update');

      await expect(invoke(name, args)).rejects.toThrow('You do not have permission');
      expect(mocks.hasPermission).toHaveBeenCalledWith(
        currentUserRef.value,
        'system_settings',
        operation
      );
      expectNothingReached();
    }
  );

  it.each(READS)('system_settings:read allows the read %s', async (name, _operation, args) => {
    grant('system_settings:read');

    await invoke(name, args);
    expect(mocks.createTenantKnex).toHaveBeenCalled();
  });

  it.each(MUTATIONS)('system_settings:read does not allow %s', async (name, _operation, args) => {
    grant('system_settings:read');

    await expect(invoke(name, args)).rejects.toThrow('You do not have permission');
    expectNothingReached();
  });

  it.each(MUTATIONS)('system_settings:update allows %s', async (name, _operation, args) => {
    grant('system_settings:update');

    await invoke(name, args);
    expect(mocks.createTenantKnex).toHaveBeenCalled();
  });
});
