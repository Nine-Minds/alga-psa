import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '@main-test-utils/dbConfig';
import {
  credentialApiKeySecretName,
  LEGACY_API_KEY_SECRET,
} from '../../lib/integrations/unifi/credentials/credentialStore';
import { uniFiDeviceSyncStrategy } from '../../lib/integrations/unifi/sync/deviceSyncStrategy';
import { runUniFiFullSync, runUniFiScopeSync } from '../../lib/integrations/unifi/sync/syncEngine';
import { createUniFiClient } from '../../lib/integrations/unifi/unifiApiClient';

const fixture = vi.hoisted(() => ({
  trx: undefined as Knex.Transaction | undefined,
  secrets: new Map<string, string>(),
  publishEvent: vi.fn(async (_event: Record<string, unknown>) => undefined),
}));

// Reuse the suite's transaction in production factories. Use only synthetic keys
// and capture events locally so the suite needs no secret store or Redis.
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal() as typeof import('@alga-psa/db')),
  createTenantKnex: async () => ({ knex: fixture.trx }),
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => fixture.trx }));
vi.mock('@alga-psa/core/secrets', async (importOriginal) => ({
  ...(await importOriginal() as typeof import('@alga-psa/core/secrets')),
  getSecretProviderInstance: async () => ({
    getAppSecret: async () => undefined,
    getTenantSecret: async (_tenant: string, name: string) => fixture.secrets.get(name),
    setTenantSecret: async (_tenant: string, name: string, value: string) => { fixture.secrets.set(name, value); },
  }),
}));
vi.mock('@alga-psa/workflow-streams', () => ({
  getRedisStreamClient: () => ({ publishEvent: fixture.publishEvent }),
}));

const HOSTS = {
  independent: 'host-indep-emerald',
  north: 'host-fab-north-01',
  south: 'host-fab-south-01',
};
const SCOPES = {
  independent: `${HOSTS.independent}:site-ec-001`,
  north: `${HOSTS.north}:site-gk-001`,
  south: `${HOSTS.south}:site-qd-001`,
};
const KEYS = {
  independent: 'fixture-independent',
  north: 'fixture-north',
  south: 'fixture-south',
};

let simulator: ChildProcess | undefined;
let baseUrl: string;
let db: Knex | undefined;
let trx: Knex.Transaction;
let args: { tenant: string; integrationId: string };

async function simulate(path: string, body?: Record<string, unknown>) {
  const response = await fetch(`${baseUrl}/__sim/${path}`, {
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(5000),
  });
  expect(response.ok).toBe(true);
  return response.json();
}

async function addKey(label: keyof typeof KEYS, options: { adopt?: boolean; key?: string } = {}) {
  const id = randomUUID();
  await trx('unifi_credentials').insert({
    tenant: args.tenant,
    integration_id: args.integrationId,
    credential_id: id,
    label,
    mode: 'site_manager',
    adopts_legacy_secret: options.adopt ?? false,
    // PostgreSQL now() is stable within a transaction, so set a distinct order.
    created_at: new Date(Object.keys(KEYS).indexOf(label) * 1000),
  });
  const key = options.key ?? (options.adopt ? undefined : KEYS[label]);
  if (key) fixture.secrets.set(credentialApiKeySecretName(id), key);
  return id;
}

async function scopeSync() {
  return runUniFiScopeSync(args, { knex: trx, client: await createUniFiClient(args.tenant) });
}

async function fullSync() {
  return runUniFiFullSync(args, { knex: trx, client: await createUniFiClient(args.tenant) });
}

async function mapDiscoveredSites() {
  for (const scope of Object.values(SCOPES)) {
    const clientId = randomUUID();
    await trx('clients').insert({ tenant: args.tenant, client_id: clientId, client_name: scope });
    await trx('rmm_organization_mappings').where({ tenant: args.tenant, external_organization_id: scope })
      .update({ client_id: clientId });
  }
}

function assets() {
  return trx('assets').where({ tenant: args.tenant })
    .select('asset_id', 'client_id', 'rmm_device_id', 'rmm_organization_id', 'status', 'agent_status')
    .orderBy('rmm_device_id');
}

function integration() {
  return trx('rmm_integrations').where({ tenant: args.tenant }).first();
}

describe('UniFi Site Manager over HTTP', () => {
  beforeAll(async () => {
    db = await createTestDbConnection({ recreate: false });
    const script = fileURLToPath(new URL('../../../../../tools/smoke-sim/unifi-sim/unifi-site-manager-sim.mjs', import.meta.url));
    simulator = spawn(process.execPath, [script], {
      env: {
        NODE_ENV: 'test', SIM_HOST: '127.0.0.1', SIM_PORT: '0', SIM_PAGE_SIZE_CAP: '1',
        SIM_KEY_INDEPENDENT: KEYS.independent, SIM_KEY_NORTH: KEYS.north, SIM_KEY_SOUTH: KEYS.south,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const lines = createInterface({ input: simulator.stdout! });
    try {
      const [line] = await Promise.race([
        once(lines, 'line', { signal: AbortSignal.timeout(5000) }),
        once(simulator, 'exit', { signal: AbortSignal.timeout(5000) }).then(([code]) => {
          throw new Error(`Site Manager simulator exited during startup (${code})`);
        }),
      ]);
      const match = /^unifi-site-manager-sim listening on (http:\/\/127\.0\.0\.1:\d+)$/.exec(line);
      if (!match) throw new Error('Unexpected Site Manager simulator startup message');
      baseUrl = match[1];
    } finally {
      lines.close();
    }
  });

  afterAll(async () => {
    if (simulator?.kill()) await once(simulator, 'exit');
    await db?.destroy();
  });

  beforeEach(async () => {
    vi.stubEnv('UNIFI_SITE_MANAGER_BASE_URL', baseUrl);
    await simulate('reset', {});
    fixture.secrets.clear();
    fixture.publishEvent.mockClear();
    args = { tenant: randomUUID(), integrationId: randomUUID() };
    fixture.trx = trx = await db!.transaction();
    await trx.raw("select set_config('app.current_tenant', ?, true)", [args.tenant]);
    await trx('tenants').insert({ tenant: args.tenant, client_name: 'UniFi Cloud Test', email: `${args.tenant}@example.test` });
    await trx('rmm_integrations').insert({
      tenant: args.tenant, integration_id: args.integrationId,
      provider: 'unifi', is_active: true, settings: { connectionMode: 'site_manager' },
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fixture.trx?.rollback();
    fixture.trx = undefined;
  });

  it('adopts the legacy key only if the credential has no scoped key', async () => {
    const credentialId = await addKey('independent', { adopt: true });
    fixture.secrets.set(LEGACY_API_KEY_SECRET, KEYS.independent);
    expect(await scopeSync()).toMatchObject({ success: true, items_created: 1, items_failed: 2 });
    expect(fixture.secrets.get(credentialApiKeySecretName(credentialId))).toBe(KEYS.independent);
    const credential = () => trx('unifi_credentials').where({ tenant: args.tenant, credential_id: credentialId });
    expect(await credential().first()).toMatchObject({ adopts_legacy_secret: false, status: 'active' });

    // When both exist, the scoped key wins even on a row still marked for adoption.
    await credential().update({ adopts_legacy_secret: true });
    fixture.secrets.set(LEGACY_API_KEY_SECRET, KEYS.north);
    expect(await scopeSync()).toMatchObject({ success: true, items_created: 0, items_updated: 1 });
    const requests = await simulate('log');
    expect(new Set(requests.map((request: { key: string }) => request.key))).toEqual(new Set(['independent']));
  });

  it('discovers and persists multiple consoles, then reconciles the same devices through a repeated full scan', async () => {
    await addKey('independent');
    const north = await addKey('north');
    await addKey('south');
    expect(await scopeSync()).toMatchObject({ success: true, items_created: 3, items_failed: 0 });
    expect(await scopeSync()).toMatchObject({ success: true, items_created: 0, items_updated: 3 });
    expect(await trx('rmm_organization_mappings').where({ tenant: args.tenant }).select('external_organization_id', 'metadata'))
      .toEqual(expect.arrayContaining(Object.values(SCOPES).map((scope) => {
        const [hostId, siteId] = scope.split(':');
        return expect.objectContaining({ external_organization_id: scope, metadata: expect.objectContaining({ hostId, siteId }) });
      })));
    expect(await trx('unifi_console_routes').where({ tenant: args.tenant, host_id: HOSTS.north }).first())
      .toMatchObject({ state: 'routed', credential_id: north });
    await mapDiscoveredSites();
    expect(await fullSync()).toMatchObject({ success: true, items_created: 5, items_failed: 0 });
    const original = await assets();
    const mappings = await trx('rmm_organization_mappings').where({ tenant: args.tenant });
    const expectedDevices = [
      ['sm-ec-ap', SCOPES.independent], ['sm-ec-gw', SCOPES.independent],
      ['sm-gk-gw', SCOPES.north], ['sm-gk-sw', SCOPES.north], ['sm-qd-gw', SCOPES.south],
    ];
    expect(original).toEqual(expectedDevices.map(([device, scope]) => expect.objectContaining({
      rmm_device_id: device, rmm_organization_id: scope,
      client_id: mappings.find((mapping) => mapping.external_organization_id === scope)?.client_id,
    })));
    await simulate('device', { hostId: HOSTS.north, siteId: 'site-gk-001', id: 'sm-gk-sw', state: 'OFFLINE' });
    // Even a future cursor must re-read every mapped site.
    await expect(uniFiDeviceSyncStrategy.syncDevicesIncremental({
      tenantId: args.tenant, integrationId: args.integrationId, since: new Date('2100-01-01'),
    })).resolves.toEqual({ devicesProcessed: 5 });
    expect(await assets()).toEqual(original.map((row) => row.rmm_device_id === 'sm-gk-sw' ? { ...row, agent_status: 'offline' } : row));
    expect(await integration()).toMatchObject({ sync_status: 'completed', last_full_sync_at: expect.any(Date) });
    const log = await simulate('log');
    const northSites = log.filter((row: { path: string }) => row.path.includes(`/${HOSTS.north}/`) && row.path.includes('/sites?'));
    expect(northSites.slice(0, 2)).toMatchObject([{ key: 'independent', status: 403 }, { key: 'north', status: 200 }]);
    expect(log).toEqual(expect.arrayContaining([expect.objectContaining({ path: expect.stringContaining('nextToken=1'), status: 200 })]));
  });

  it('continues authorized sync and preserves inventory after an entire console or a later page is denied', async () => {
    await addKey('independent');
    await addKey('north');
    await addKey('south');
    await scopeSync();
    await mapDiscoveredSites();
    expect(await fullSync()).toMatchObject({ success: true, items_created: 5 });
    const before = await assets();
    const mappings = await trx('rmm_organization_mappings').where({ tenant: args.tenant }).orderBy('mapping_id').pluck('mapping_id');
    await trx('rmm_integrations').where({ tenant: args.tenant }).update({ last_full_sync_at: new Date('2000-01-01') });

    await simulate('deny', { hostId: HOSTS.south, denied: true });
    await simulate('deny', { hostId: HOSTS.north, denied: true, deviceOffset: 1 });
    expect(await scopeSync()).toMatchObject({
      success: true, items_updated: 2, items_failed: 1,
      unreachableConsoles: [expect.objectContaining({ hostId: HOSTS.south })],
    });
    expect(await trx('rmm_organization_mappings').where({ tenant: args.tenant }).orderBy('mapping_id').pluck('mapping_id')).toEqual(mappings);
    await simulate('device', { hostId: HOSTS.independent, siteId: 'site-ec-001', id: 'sm-ec-ap', state: 'OFFLINE' });
    expect(await fullSync()).toMatchObject({ success: false, items_updated: 2, items_failed: 2 });
    expect(await assets()).toEqual(before.map((row) => row.rmm_device_id === 'sm-ec-ap' ? { ...row, agent_status: 'offline' } : row));
    expect(await integration()).toMatchObject({ sync_status: 'error', last_full_sync_at: new Date('2000-01-01') });
    expect(await simulate('log')).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'north', path: expect.stringContaining('/devices?offset=1'), status: 403 }),
      expect.objectContaining({ key: 'south', path: expect.stringContaining(`/${HOSTS.south}/`), status: 403 }),
    ]));
    const retained = await assets();
    await simulate('deny', { hostId: HOSTS.independent, denied: true });
    fixture.publishEvent.mockClear();
    await expect(fullSync()).rejects.toMatchObject({ kind: 'console_forbidden', status: 403 });
    expect(await assets()).toEqual(retained);
    expect(fixture.publishEvent.mock.calls.map(([event]) => event.event_type)).toEqual(['RMM_SYNC_STARTED', 'RMM_SYNC_FAILED']);
  });

  it('rejects discovery when all listed consoles deny access without marking the key revoked', async () => {
    await addKey('independent');
    await simulate('deny', { hostId: HOSTS.independent, denied: true });
    await expect(scopeSync()).rejects.toThrow('Unable to list UniFi sites');
    expect(await integration()).toMatchObject({ sync_status: 'error', last_sync_at: null });
    expect(await trx('unifi_credentials').where({ tenant: args.tenant }).first()).toMatchObject({ status: 'active' });
    expect(await trx('rmm_organization_mappings').where({ tenant: args.tenant })).toEqual([]);
    expect(fixture.publishEvent.mock.calls.map(([event]) => event.event_type)).toEqual(['RMM_SYNC_STARTED', 'RMM_SYNC_FAILED']);
  });

  it('fails on invalid credentials even when a usable legacy key exists', async () => {
    await addKey('independent', { adopt: true, key: 'unrecognized-fixture' });
    fixture.secrets.set(LEGACY_API_KEY_SECRET, KEYS.independent);
    await expect(scopeSync()).rejects.toMatchObject({ kind: 'auth' });
    expect(await integration()).toMatchObject({
      sync_status: 'error', last_sync_at: null, settings: { reconnectRequired: true },
    });
    expect(await trx('unifi_credentials').where({ tenant: args.tenant }).first()).toMatchObject({ status: 'reconnect_required' });
    expect(await simulate('log')).toEqual([expect.objectContaining({ key: 'unknown', path: expect.stringMatching(/^\/v1\/hosts\?/), status: 401 })]);
  });
});
