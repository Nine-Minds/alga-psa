import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  deniedPermissions: [] as string[], mapping: undefined as any, allowed: true, scopeAllowed: true, tier: vi.fn(), query: vi.fn(), getSecret: vi.fn(), setSecret: vi.fn(), build: vi.fn(), discover: vi.fn(), sync: vi.fn(), list: vi.fn(), batch: vi.fn(),
  version: '2026-11-25 12:00:00.123456+00', updateCount: 1, writes: [] as any[], filters: [] as any[], existing: undefined as any,
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (handler: any) => handler,
  getApiKeyUserOverride: () => undefined,
  hasPermission: async (_user: unknown, resource: string, operation: string) =>
    h.allowed && !h.deniedPermissions.includes(`${resource}:${operation}`),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async (_user: unknown, resource: string, operation: string) => h.allowed && !h.deniedPermissions.includes(`${resource}:${operation}`) }));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: h.tier }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => ({ getTenantSecret: h.getSecret, setTenantSecret: h.setSecret }) }));
vi.mock('@alga-psa/shared/rmm/moveRmmOrganizationAssets', () => ({
  moveRmmOrganizationAssets: vi.fn(),
  findRmmOrganizationAssetIds: async () => [],
}));
// The client/asset-scope kernel is infrastructure (see OPAQUE_PATH in
// readAuthorizationCoverage.contract.test.ts); these actions' own tests cover
// the hasPermission boundary, not the kernel's own scope narrowing.
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({ createClientScopeContext: async () => ({ permits: async () => h.allowed }) }));
vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  createAssetReadContext: async () => ({
    subject: {}, requestCache: {},
    authorizationKernel: { authorizeResource: async () => ({ allowed: h.allowed && h.scopeAllowed }) },
  }),
  isAssetActionAllowed: async () => h.allowed,
  isAssetClientReadAllowed: async () => h.allowed,
  isAssetClientActionAllowed: async () => h.allowed,
}));
vi.mock('../../../../lib/integrations/xcitium/service', () => ({ buildXcitiumClient: h.build, discoverXcitiumCompanies: h.discover, syncXcitiumCompany: h.sync, listXcitiumCompanyDevices: h.list, syncXcitiumDeviceBatch: h.batch }));
vi.mock('@alga-psa/db', () => {
  const knex: any = { fn: { now: () => 'now' }, raw: vi.fn() };
  knex.transaction = async (fn: any) => fn(knex);
  return { createTenantKnex: async () => ({ knex }), registerAfterCommit: vi.fn(), withTransaction: async (conn: any, cb: (tx: any) => Promise<any>) => conn.transaction(cb), tenantDb: (_knex: unknown, tenant: string) => ({ table: (table: string) => {
    h.query(tenant, table);
    const query: any = {
      where: (filter: any) => { h.filters.push({ tenant, table, filter }); return query; },
      forUpdate: () => query,
      first: async () => table === 'rmm_integrations' ? h.existing : table === 'rmm_organization_mappings' ? h.mapping
        : table === 'clients' ? { client_id: 'client-a' } : undefined,
      select: () => query, orderBy: async () => [],
      insert: (patch: any) => { h.writes.push({ tenant, table, patch }); return query; },
      update: async (patch: any) => {
        h.writes.push({ tenant, table, patch });
        // PostgreSQL compares the full timestamp, unlike the Date returned by pg.
        if (table === 'rmm_integrations' && patch.is_active === true
          && !h.filters.some(entry => entry.filter.updated_at === h.version)) return 0;
        return h.updateCount;
      },
      onConflict: () => query, merge: async () => undefined,
    };
    return query;
  } }) };
});
import { getXcitiumSettings, saveXcitiumConfiguration, testXcitiumConnection, syncXcitiumCompanies, syncXcitiumDevices,
  updateXcitiumMapping, disconnectXcitium, listXcitiumDevices, importXcitiumDevices } from '../../../../lib/actions/integrations/xcitiumActions';
const user = { user_id: 'actor' };
const context = { tenant: 'tenant-a' };
// withAuth is replaced with its authenticated callback for these tests.
const invoke = (action: unknown, ...args: unknown[]) => (action as any)(user, context, ...args);
beforeEach(() => { vi.clearAllMocks(); h.allowed = true; h.scopeAllowed = true; h.deniedPermissions = []; h.mapping = undefined; h.updateCount = 1; h.writes = []; h.filters = []; h.existing = undefined; h.getSecret.mockResolvedValue('STORED-SECRET'); h.build.mockReset().mockResolvedValue({ knex: { fn: { now: () => 'now' } }, integration: { integration_id: 'integration', instance_url: 'https://example-msp.itsm-us1.comodo.com', updated_at: new Date('2026-11-25T12:00:00.123Z'), configuration_version: h.version }, client: { listCompanies: async () => [] } }); h.list.mockReset().mockResolvedValue({ clientId: null, devices: [] }); });

describe('Xcitium authenticated actions', () => {
  it.each([undefined, {}, { id: 10 }, { id: 10, uuid: 'invalid' }])('refuses unbounded device imports at the server action boundary', async selection => {
    const result = await invoke(syncXcitiumDevices, '11111111-1111-4111-8111-111111111111', selection);
    expect(result).toMatchObject({ success: false });
    expect(h.sync).not.toHaveBeenCalled();
  });
  it('passes the explicit normalized identity to the sync service', async () => {
    const mappingId = '11111111-1111-4111-8111-111111111111';
    await invoke(syncXcitiumDevices, mappingId, { id: 10, uuid: '{ABCDEF12-ABCD-4BCD-8BCD-ABCDEF123456}' });
    expect(h.sync).toHaveBeenCalledWith('tenant-a', mappingId, 'actor', { id: 10, uuid: 'abcdef12-abcd-4bcd-8bcd-abcdef123456' });
  });
  it('returns only token presence, never the secret', async () => {
    const result = await invoke(getXcitiumSettings);
    expect(result).toMatchObject({ success: true, data: { hasToken: true } });
    expect(JSON.stringify(result)).not.toContain('STORED-SECRET');
    expect(h.getSecret).toHaveBeenCalledWith('tenant-a', 'xcitium_api_token');
    expect(h.query).toHaveBeenCalledWith('tenant-a', 'rmm_integrations');
  });
  it.each([getXcitiumSettings, saveXcitiumConfiguration, testXcitiumConnection, syncXcitiumCompanies,
    syncXcitiumDevices, updateXcitiumMapping, disconnectXcitium, listXcitiumDevices, importXcitiumDevices])('denies unauthorized actions before any database, secret or API access', async action => {
    h.allowed = false;
    expect(await invoke(action)).toEqual({ success: false, error: 'Forbidden' });
    expect(h.query).not.toHaveBeenCalled(); expect(h.getSecret).not.toHaveBeenCalled();
    expect(h.build).not.toHaveBeenCalled(); expect(h.discover).not.toHaveBeenCalled(); expect(h.sync).not.toHaveBeenCalled();
    expect(h.tier).toHaveBeenCalled();
  });
  it('saves credentials without making an API call or activating background work', async () => {
    const result = await invoke(saveXcitiumConfiguration, { instanceUrl: 'example-msp.itsm-us1.comodo.com', token: 'NEW-SYNTHETIC-TOKEN' });
    expect(result.success).toBe(true);
    expect(h.setSecret).toHaveBeenCalledWith('tenant-a', 'xcitium_api_token', 'NEW-SYNTHETIC-TOKEN');
    const write = h.writes[0].patch;
    expect(write).toMatchObject({ tenant: 'tenant-a', provider: 'xcitium', is_active: false });
    expect(JSON.parse(write.settings)).toMatchObject({ deviceSync: { enabled: false }, alertPolling: { enabled: false } });
    expect(JSON.stringify(h.writes)).not.toContain('NEW-SYNTHETIC-TOKEN');
    expect(h.build).not.toHaveBeenCalled(); expect(h.sync).not.toHaveBeenCalled();
  });
  it('keeps the saved token when the field is blank', async () => {
    expect((await invoke(saveXcitiumConfiguration, { instanceUrl: 'example-msp.itsm-us1.comodo.com', token: '' })).success).toBe(true);
    expect(h.setSecret).not.toHaveBeenCalled();
  });
  it('rejects arbitrary credential destinations before reading or writing secrets', async () => {
    expect((await invoke(saveXcitiumConfiguration, { instanceUrl: 'https://attacker.example', token: 'test' })).success).toBe(false);
    expect(h.getSecret).not.toHaveBeenCalled(); expect(h.setSecret).not.toHaveBeenCalled();
  });
  it('sanitizes unknown errors', async () => {
    h.build.mockRejectedValue(new Error('STORED-SECRET customer payload'));
    expect(await invoke(testXcitiumConnection)).toEqual({ success: false, error: 'The Xcitium operation failed. Please try again.' });
  });
  it('removes the tenant credential without deleting imported assets', async () => {
    expect((await invoke(disconnectXcitium)).success).toBe(true);
    expect(h.setSecret).toHaveBeenCalledWith('tenant-a', 'xcitium_api_token', null);
    expect(h.writes).toEqual([{ tenant: 'tenant-a', table: 'rmm_integrations', patch: { is_active: false, connected_at: null, updated_at: 'now' } }]);
    expect(h.filters).toContainEqual({ tenant: 'tenant-a', table: 'rmm_integrations', filter: { provider: 'xcitium' } });
  });
});

describe('Xcitium schedule activation', () => {
  it('activates an unchanged connection with microsecond precision without enabling a schedule', async () => {
    expect(await invoke(testXcitiumConnection)).toMatchObject({ success: true });
    expect(h.writes[0].patch).toEqual({ is_active: true, connected_at: 'now', updated_at: 'now' });
  });
  it('does not reactivate a connection changed or disconnected during the request', async () => {
    h.updateCount = 0;
    expect(await invoke(testXcitiumConnection)).toMatchObject({ success: false, error: expect.stringContaining('changed during') });
    expect(h.filters[0].filter.updated_at).toBe(h.version);
  });
});

describe('Xcitium browser actions', () => {
  const mappingId = '11111111-1111-4111-8111-111111111111';
  const clientId = '22222222-2222-4222-8222-222222222222';
  const device = { id: 10, uuid: 'abcdef12-abcd-4bcd-8bcd-abcdef123456' };
  it('lists only the requested tenant-scoped company', async () => {
    await invoke(listXcitiumDevices, mappingId);
    expect(h.list).toHaveBeenCalledWith('tenant-a', mappingId);
    expect(h.batch).not.toHaveBeenCalled();
  });
  it('passes verified selections and the displayed client to the batch importer', async () => {
    await invoke(importXcitiumDevices, { mappingId, clientId, devices: [device] });
    expect(h.batch).toHaveBeenCalledWith('tenant-a', mappingId, 'actor', [device], { expectedClientId: clientId });
  });
  it.each([{}, { devices: [] }, { devices: [device, device] }, { devices: [{ id: 10 }] }, { clientId: null, devices: [device] }])('rejects incomplete or unbounded imports', async input => {
    expect(await invoke(importXcitiumDevices, { mappingId, clientId, ...input })).toMatchObject({ success: false });
    expect(h.batch).not.toHaveBeenCalled();
  });
});

it('does not overwrite a mapping changed while the new-client form was open', async () => {
  h.existing = { integration_id: 'integration' };
  h.mapping = { client_id: '22222222-2222-4222-8222-222222222222' };
  const result = await invoke(updateXcitiumMapping, {
    mappingId: '11111111-1111-4111-8111-111111111111', clientId: '33333333-3333-4333-8333-333333333333', expectedClientId: null, assignByOwner: false,
  });
  expect(result).toMatchObject({ success: false, error: expect.stringContaining('mapping changed') });
  expect(h.writes).toEqual([]);
});
it('answers a mapping outside the caller scope like a missing one and writes nothing', async () => {
  h.existing = { integration_id: 'integration' };
  h.scopeAllowed = false;
  h.mapping = { client_id: null };
  const input = { mappingId: '11111111-1111-4111-8111-111111111111', clientId: '33333333-3333-4333-8333-333333333333', assignByOwner: false };
  const excluded = await invoke(updateXcitiumMapping, input);
  h.mapping = undefined;
  expect(excluded).toEqual({ success: false, error: 'Mapping not found' });
  expect(await invoke(updateXcitiumMapping, input)).toEqual(excluded);
  expect(h.writes).toEqual([]);
});
it.each(['asset:read', 'asset:create', 'asset:update'])('requires %s in addition to settings access', async permission => {
  h.deniedPermissions = [permission];
  const mappingId = '11111111-1111-4111-8111-111111111111';
  const result = permission === 'asset:read' ? await invoke(listXcitiumDevices, mappingId)
    : await invoke(importXcitiumDevices, { mappingId, clientId: mappingId, devices: [{ id: 10, uuid: mappingId }] });
  expect(result).toMatchObject({ success: false, error: expect.stringContaining('Permission denied') });
  expect(h.list).not.toHaveBeenCalled(); expect(h.batch).not.toHaveBeenCalled();
});
