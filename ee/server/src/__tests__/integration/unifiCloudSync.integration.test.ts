import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '@main-test-utils/dbConfig';
import { POST } from '../../../../../server/src/app/api/v1/integrations/rmm/[provider]/sync/route';
import {
  credentialApiKeySecretName,
  credentialLocalUrlSecretName,
  LEGACY_API_KEY_SECRET,
} from '../../lib/integrations/unifi/credentials/credentialStore';
import { UniFiFleetClient } from '../../lib/integrations/unifi/fleetClient';
import { loadMappedSites, runUniFiFullSync, runUniFiScopeSync } from '../../lib/integrations/unifi/sync/syncEngine';
import { createUniFiClient } from '../../lib/integrations/unifi/unifiApiClient';

const fixture = vi.hoisted(() => ({
  tenant: '',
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

// Authenticate a synthetic PSA caller and share the fixture transaction with
// the route. The trigger, UniFi strategy, engine and API error handler stay real.
vi.mock('server/src/lib/services/apiKeyServiceForApi', () => ({
  ApiKeyServiceForApi: { validateApiKeyAnyTenant: async () => ({ tenant: fixture.tenant, user_id: 'fixture-user' }) },
}));
vi.mock('@alga-psa/users/actions', () => ({
  findUserByIdForApi: async () => ({ tenant: fixture.tenant, user_id: 'fixture-user', user_type: 'internal' }),
}));
vi.mock('server/src/lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: async () => null }));
vi.mock('server/src/lib/productAccess', () => ({ getTenantProduct: async () => 'psa' }));
vi.mock('@alga-psa/licensing/lifecycle', () => ({ isCoManagedAwaitingAcceptanceLazily: async () => false }));
vi.mock('server/src/lib/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal() as typeof import('../../../../../server/src/lib/db')),
  createTenantKnex: async () => ({ knex: fixture.trx, tenant: fixture.tenant }),
}));
vi.mock('@alga-psa/jobs/handlers/rmmAlertPollingHandlers', async () => {
  const { uniFiDeviceSyncStrategy } = await import('../../lib/integrations/unifi/sync/deviceSyncStrategy');
  return {
    ensureRmmDeviceSyncStrategies: async () => undefined,
    getRmmDeviceSyncStrategy: () => uniFiDeviceSyncStrategy,
  };
});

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

// The local controller simulator. The client rejects loopback controller URLs, so
// it listens on the Docker bridge address.
const LOCAL_URL = 'http://172.17.0.1:18794';
const LOCAL_KEY = 'fixture-local';
const LOCAL_SCOPE = 'local:site-hq-0001';

let simulator: ChildProcess | undefined;
let controller: ChildProcess | undefined;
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

async function simulateController(path: string, body?: Record<string, unknown>) {
  const response = await fetch(`${LOCAL_URL}/__sim/${path}`, {
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(5000),
  });
  expect(response.ok).toBe(true);
  return response.json();
}

async function addLocalController() {
  const id = randomUUID();
  await trx('unifi_credentials').insert({
    tenant: args.tenant,
    integration_id: args.integrationId,
    credential_id: id,
    label: 'controller',
    mode: 'local',
    local_host_id: 'local',
    created_at: new Date(10_000),
  });
  fixture.secrets.set(credentialApiKeySecretName(id), LOCAL_KEY);
  fixture.secrets.set(credentialLocalUrlSecretName(id), LOCAL_URL);
  return id;
}

/** Starts a simulator script and returns the URL it reports once it is listening. */
async function startSimulator(file: string, env: Record<string, string>) {
  const script = fileURLToPath(new URL(`../../../../../tools/smoke-sim/unifi-sim/${file}`, import.meta.url));
  const child = spawn(process.execPath, [script], {
    env: { NODE_ENV: 'test', ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout! });
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(5000) }),
      once(child, 'exit', { signal: AbortSignal.timeout(5000) }).then(([code]) => {
        throw new Error(`${file} exited during startup (${code})`);
      }),
    ]);
    const match = /listening on (http:\/\/[\d.]+:\d+)/.exec(line);
    if (!match) throw new Error(`Unexpected ${file} startup message`);
    return { child, url: match[1] };
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    lines.close();
  }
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

async function mapDiscoveredSites(scopes = Object.values(SCOPES)) {
  for (const scope of scopes) {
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

function deviceMappings() {
  return trx('tenant_external_entity_mappings')
    .where({ tenant: args.tenant, integration_type: 'unifi', alga_entity_type: 'asset' })
    // A failed poll still advances connectivityRequestedAt, which only orders later observations.
    .select('external_entity_id', 'alga_entity_id', 'sync_status', trx.raw("metadata - 'connectivityRequestedAt' as metadata"))
    .orderBy('external_entity_id');
}

function integration() {
  return trx('rmm_integrations').where({ tenant: args.tenant }).first();
}

async function triggerSync(syncType: 'full' | 'incremental' = 'full') {
  const response = await POST(
    new NextRequest('http://localhost/api/v1/integrations/rmm/unifi/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'fixture-psa-key' },
      body: JSON.stringify({ syncType }),
    }),
    { params: Promise.resolve({ provider: 'unifi' }) },
  );
  const result = { status: response.status, body: await response.json() };
  recordEvidence('response', result);
  return result;
}

function recordEvidence(label: string, value: unknown) {
  if (process.env.UNIFI_SYNC_TEST_EVIDENCE === '1') {
    console.info(`[UniFi test evidence] ${JSON.stringify({ label, value })}`);
  }
}

async function snapshot(label: string) {
  const { last_sync_at, last_full_sync_at, last_incremental_sync_at, sync_status } = await integration();
  const inventory = await assets();
  const timestamps = { last_sync_at, last_full_sync_at, last_incremental_sync_at };
  recordEvidence(label, { inventory, timestamps, sync_status });
  return { inventory, timestamps };
}

describe('UniFi Site Manager over HTTP', () => {
  beforeAll(async () => {
    db = await createTestDbConnection({ recreate: false });
    ({ child: simulator, url: baseUrl } = await startSimulator('unifi-site-manager-sim.mjs', {
      SIM_HOST: '127.0.0.1', SIM_PORT: '0', SIM_PAGE_SIZE_CAP: '1',
      SIM_KEY_INDEPENDENT: KEYS.independent, SIM_KEY_NORTH: KEYS.north, SIM_KEY_SOUTH: KEYS.south,
    }));
    const url = new URL(LOCAL_URL);
    ({ child: controller } = await startSimulator('unifi-controller-sim.mjs', {
      SIM_HOST: url.hostname, SIM_PORT: url.port, SIM_API_KEY: LOCAL_KEY,
    }));
  });

  afterAll(async () => {
    for (const child of [simulator, controller]) {
      if (child?.kill()) await once(child, 'exit');
    }
    await db?.destroy();
  });

  beforeEach(async () => {
    vi.stubEnv('UNIFI_SITE_MANAGER_BASE_URL', baseUrl);
    await simulate('reset', {});
    fixture.secrets.clear();
    fixture.publishEvent.mockClear();
    args = { tenant: randomUUID(), integrationId: randomUUID() };
    fixture.tenant = args.tenant;
    fixture.trx = trx = await db!.transaction();
    await trx.raw("select set_config('app.current_tenant', ?, true)", [args.tenant]);
    await trx('tenants').insert({ tenant: args.tenant, client_name: 'UniFi Cloud Test', email: `${args.tenant}@example.test` });
    await trx('rmm_integrations').insert({
      tenant: args.tenant, integration_id: args.integrationId,
      provider: 'unifi', is_active: true, settings: { connectionMode: 'site_manager' },
    });
  });

  it('returns 401 on last active key rejection and on retry before reconnect', async () => {
    await addKey('independent');
    const parked = await addKey('north');
    await scopeSync();
    await mapDiscoveredSites([SCOPES.independent]);
    expect(await triggerSync()).toMatchObject({ status: 200, body: { data: { devicesProcessed: 2 } } });
    // Distinct earlier values expose writes even with PostgreSQL transaction-stable now().
    const timestamps = {
      last_sync_at: new Date('2000-01-03T00:00:00Z'),
      last_full_sync_at: new Date('2000-01-01T00:00:00Z'),
      last_incremental_sync_at: new Date('2000-01-02T00:00:00Z'),
    };
    await trx('rmm_integrations').where({ tenant: args.tenant, integration_id: args.integrationId }).update(timestamps);
    const credentials = () => trx('unifi_credentials')
      .where({ tenant: args.tenant, integration_id: args.integrationId, mode: 'site_manager' });
    const readCredentialStates = () => credentials().select('label', 'status', 'last_error', 'last_checked_at').orderBy('label');
    await credentials().where({ credential_id: parked }).update({ status: 'reconnect_required' });
    await simulate('key', { key: 'independent', revoked: true });
    const before = await snapshot('before last active key rejection');
    const mappingsBefore = await deviceMappings();
    const credentialStatesBefore = await readCredentialStates();
    const requestsBefore = (await simulate('log')).length;
    recordEvidence('before last active key rejection mappings and credentials', {
      mappingsBefore, credentialStatesBefore, requestsBefore,
    });
    expect(before.timestamps).toEqual(timestamps);
    expect(before.inventory.map((row) => row.rmm_device_id)).toEqual(['sm-ec-ap', 'sm-ec-gw']);
    expect(mappingsBefore.map((row) => row.alga_entity_id)).toEqual(before.inventory.map((row) => row.asset_id));
    fixture.publishEvent.mockClear();

    const reconnectResponse = {
      status: 401,
      body: {
        error: {
          code: 'UNKNOWN_ERROR',
          message: 'UniFi rejected the API key. Create a new key and reconnect the integration.',
        },
      },
    };
    expect(await triggerSync('incremental')).toEqual(reconnectResponse);
    const requestsAfterRejection = await simulate('log');
    recordEvidence('rejected key HTTP exchanges', requestsAfterRejection.slice(requestsBefore));
    expect(requestsAfterRejection.slice(requestsBefore)).toEqual([
      expect.objectContaining({ key: 'independent', path: expect.stringContaining('/devices?'), status: 401 }),
    ]);
    const afterRejection = await snapshot('after last active key rejection, before retry');
    const mappingsAfterRejection = await deviceMappings();
    const credentialStatesAfterRejection = await readCredentialStates();
    recordEvidence('before retry mappings, credentials and provider count', {
      mappings: mappingsAfterRejection,
      credentials: credentialStatesAfterRejection,
      providerRequestCount: requestsAfterRejection.length,
    });
    expect(credentialStatesAfterRejection).toMatchObject([
      { label: 'independent', status: 'reconnect_required' },
      { label: 'north', status: 'reconnect_required' },
    ]);
    expect(afterRejection).toEqual(before);
    expect(mappingsAfterRejection).toEqual(mappingsBefore);
    expect(await integration()).toMatchObject({
      sync_status: 'error',
      settings: { reconnectRequired: true },
    });
    expect(fixture.publishEvent.mock.calls.map(([event]) => event.event_type)).toEqual(['RMM_SYNC_STARTED', 'RMM_SYNC_FAILED']);

    const retry = await triggerSync('incremental');
    const afterRetry = await snapshot('after retry without reconnection');
    const mappingsAfterRetry = await deviceMappings();
    const credentialStatesAfterRetry = await readCredentialStates();
    const requestsAfterRetry = await simulate('log');
    recordEvidence('after retry mappings, credentials and provider count', {
      mappings: mappingsAfterRetry,
      credentials: credentialStatesAfterRetry,
      providerRequestCount: requestsAfterRetry.length,
      providerRequestDelta: requestsAfterRetry.length - requestsAfterRejection.length,
    });

    expect(retry).toEqual(reconnectResponse);
    expect(requestsAfterRetry).toEqual(requestsAfterRejection);
    expect(afterRetry).toEqual(afterRejection);
    expect(mappingsAfterRetry).toEqual(mappingsAfterRejection);
    expect(credentialStatesAfterRetry).toEqual(credentialStatesAfterRejection);
  });

  it('syncs a mapped console through an active alternate after the first key is rejected', async () => {
    const rejected = await addKey('independent');
    const alternate = await addKey('north');
    await scopeSync();
    await mapDiscoveredSites([SCOPES.north]);
    const requestsBefore = (await simulate('log')).length;
    await simulate('key', { key: 'independent', revoked: true });

    expect(await triggerSync()).toMatchObject({
      status: 200,
      body: { data: { provider: 'unifi', syncType: 'full', devicesProcessed: 2 } },
    });
    const requests = (await simulate('log')).slice(requestsBefore);
    recordEvidence('alternate key HTTP exchanges', requests);
    expect(requests.slice(0, 2)).toMatchObject([
      { key: 'independent', path: expect.stringContaining('/devices?'), status: 401 },
      { key: 'north', path: expect.stringContaining('/devices?'), status: 200 },
    ]);
    expect((await snapshot('after alternate key sync')).inventory.map((row) => row.rmm_device_id))
      .toEqual(['sm-gk-gw', 'sm-gk-sw']);
    const credentials = () => trx('unifi_credentials').where({ tenant: args.tenant });
    expect(await credentials().where({ credential_id: rejected }).first()).toMatchObject({ status: 'reconnect_required' });
    expect(await credentials().where({ credential_id: alternate }).first()).toMatchObject({ status: 'active' });
  });

  it('returns 403 when the active key is denied and an unrelated key already requires reconnect', async () => {
    await addKey('independent');
    const parked = await addKey('north');
    await scopeSync();
    await mapDiscoveredSites([SCOPES.independent]);
    expect(await triggerSync()).toMatchObject({ status: 200, body: { data: { devicesProcessed: 2 } } });

    // Use earlier successful timestamps so an accidental write of PostgreSQL's
    // transaction-stable now() is visible even within this fixture transaction.
    const lastSuccess = new Date('2000-01-01T00:00:00Z');
    await trx('rmm_integrations').where({ tenant: args.tenant, integration_id: args.integrationId }).update({
      last_sync_at: lastSuccess,
      last_full_sync_at: lastSuccess,
      last_incremental_sync_at: lastSuccess,
    });
    const credentials = () => trx('unifi_credentials').where({ tenant: args.tenant, integration_id: args.integrationId });
    const readCredentialStates = () => credentials().select('label', 'status').orderBy('label');
    const before = await snapshot('before mixed-state console denial');
    const mappingsBefore = await deviceMappings();
    const credentialStatesBefore = await readCredentialStates();
    recordEvidence('before mixed-state console denial mappings and credentials', { mappingsBefore, credentialStatesBefore });
    expect(before.inventory.map((row) => row.rmm_device_id)).toEqual(['sm-ec-ap', 'sm-ec-gw']);
    expect(mappingsBefore.map((row) => row.alga_entity_id)).toEqual(before.inventory.map((row) => row.asset_id));
    expect(credentialStatesBefore).toEqual([
      { label: 'independent', status: 'active' },
      { label: 'north', status: 'active' },
    ]);

    await credentials().where({ credential_id: parked }).update({ status: 'reconnect_required' });
    await simulate('deny', { hostId: HOSTS.independent, denied: true });
    const requestsBefore = (await simulate('log')).length;
    fixture.publishEvent.mockClear();

    const response = await triggerSync('incremental');
    const requests = (await simulate('log')).slice(requestsBefore);
    const after = await snapshot('after mixed-state console denial');
    const mappingsAfter = await deviceMappings();
    const credentialStatesAfter = await readCredentialStates();
    recordEvidence('mixed-state console denial HTTP exchanges', requests);
    recordEvidence('after mixed-state console denial mappings and credentials', { mappingsAfter, credentialStatesAfter });

    expect(requests).toEqual([
      expect.objectContaining({
        key: 'independent',
        path: expect.stringMatching(`/consoles/${HOSTS.independent}/.*/sites/site-ec-001/devices\\?`),
        status: 403,
      }),
    ]);
    expect(credentialStatesAfter).toEqual([
      { label: 'independent', status: 'active' },
      { label: 'north', status: 'reconnect_required' },
    ]);
    expect(after.inventory).toEqual(before.inventory);
    expect(mappingsAfter).toEqual(mappingsBefore);
    expect(response).toEqual({
      status: 403,
      body: { error: { code: 'UNKNOWN_ERROR', message: expect.stringContaining('UniFi denied device discovery for every mapped site') } },
    });
    expect(after.timestamps).toEqual(before.timestamps);
    expect(await integration()).toMatchObject({ sync_status: 'error' });
    expect(fixture.publishEvent.mock.calls.map(([event]) => event.event_type)).toEqual(['RMM_SYNC_STARTED', 'RMM_SYNC_FAILED']);
  });

  it.each(['cloud', 'local'] as const)(
    'keeps a mapped local controller syncing after the last cloud key is rejected (%s site scanned first)',
    async (first) => {
      await addKey('independent');
      await addLocalController();
      await scopeSync();
      await mapDiscoveredSites([SCOPES.independent, LOCAL_SCOPE]);
      // loadMappedSites has no ORDER BY. Force a heap scan, where rewriting a row moves
      // it to the end, so each case can choose which site comes last.
      await trx.raw('set local enable_indexscan = off');
      await trx.raw('set local enable_indexonlyscan = off');
      await trx.raw('set local enable_bitmapscan = off');
      await trx('rmm_organization_mappings')
        .where({ tenant: args.tenant, external_organization_id: first === 'cloud' ? LOCAL_SCOPE : SCOPES.independent })
        .update({ updated_at: new Date() });
      const scanOrder = first === 'cloud' ? [SCOPES.independent, LOCAL_SCOPE] : [LOCAL_SCOPE, SCOPES.independent];
      expect((await loadMappedSites({ knex: trx } as never, args.tenant, args.integrationId)).map((site) => site.scopeKey))
        .toEqual(scanOrder);

      expect(await triggerSync()).toMatchObject({ status: 200, body: { data: { devicesProcessed: 5 } } });
      const timestamps = {
        last_sync_at: new Date('2000-01-03T00:00:00Z'),
        last_full_sync_at: new Date('2000-01-01T00:00:00Z'),
        last_incremental_sync_at: new Date('2000-01-02T00:00:00Z'),
      };
      await trx('rmm_integrations').where({ tenant: args.tenant }).update(timestamps);
      const cloudAssets = async () => (await assets()).filter((row) => row.rmm_device_id.startsWith('sm-'));
      const cloudMappings = async () => (await deviceMappings()).filter((row) => row.external_entity_id.startsWith('sm-'));
      const localGateway = async () => (await assets()).find((row) => row.rmm_device_id === 'dev-gw-0001');
      const before = { assets: await cloudAssets(), mappings: await cloudMappings() };
      expect(before.assets).toHaveLength(2);
      expect(await localGateway()).toMatchObject({ agent_status: 'online' });
      await snapshot(`mixed ${first}-first before rejection`);
      await simulate('key', { key: 'independent', revoked: true });
      const listDevices = vi.spyOn(UniFiFleetClient.prototype, 'listDevices');

      try {
        for (const [run, state] of [['rejection', 'OFFLINE'], ['retry', 'ONLINE']] as const) {
          await simulateController('device', { siteId: 'site-hq-0001', id: 'dev-gw-0001', state });
          const requestsBefore = (await simulate('log')).length;
          listDevices.mockClear();

          const response = await triggerSync('incremental');
          const after = await snapshot(`mixed ${first}-first after ${run}`);
          expect(response).toEqual({
            status: 500,
            body: { error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' } },
          });
          expect(listDevices.mock.calls.map(([site]) => `${site.hostId}:${site.siteId}`)).toEqual(scanOrder);
          const requests = (await simulate('log')).slice(requestsBefore);
          recordEvidence(`mixed ${first}-first ${run} cloud HTTP exchanges`, requests);
          expect(requests).toEqual(run === 'retry' ? [] : [expect.objectContaining({ status: 401 })]);
          expect(await localGateway()).toMatchObject({ agent_status: state.toLowerCase() });
          expect(await cloudAssets()).toEqual(before.assets);
          expect(await cloudMappings()).toEqual(before.mappings);
          expect(after.timestamps.last_incremental_sync_at).toEqual(timestamps.last_incremental_sync_at);
          expect(after.timestamps.last_full_sync_at).toEqual(timestamps.last_full_sync_at);
          expect(after.timestamps.last_sync_at).not.toEqual(timestamps.last_sync_at);
          expect(await integration()).toMatchObject({ sync_status: 'error' });
        }
      } finally {
        await simulateController('device', { siteId: 'site-hq-0001', id: 'dev-gw-0001', state: 'ONLINE' });
      }
    },
  );

  it('reports a missing stored key without calling UniFi or marking the console unreachable', async () => {
    const id = await addKey('independent');
    await scopeSync();
    await mapDiscoveredSites([SCOPES.independent]);
    expect(await triggerSync()).toMatchObject({ status: 200, body: { data: { devicesProcessed: 2 } } });
    const timestamps = {
      last_sync_at: new Date('2000-01-03T00:00:00Z'),
      last_full_sync_at: new Date('2000-01-01T00:00:00Z'),
      last_incremental_sync_at: new Date('2000-01-02T00:00:00Z'),
    };
    await trx('rmm_integrations').where({ tenant: args.tenant }).update(timestamps);
    const routes = () => trx('unifi_console_routes').where({ tenant: args.tenant }).orderBy('host_id');
    const routesBefore = await routes();
    const before = await snapshot('before missing key');
    const mappingsBefore = await deviceMappings();
    const requestsBefore = await simulate('log');
    fixture.secrets.delete(credentialApiKeySecretName(id));
    fixture.publishEvent.mockClear();

    const response = await triggerSync('incremental');
    const after = await snapshot('after missing key');
    recordEvidence('missing key routes', { routesBefore, routesAfter: await routes() });

    expect(response).toEqual({
      status: 500,
      body: { error: { code: 'UNKNOWN_ERROR', message: expect.stringContaining('stored UniFi API key is missing') } },
    });
    expect(await simulate('log')).toEqual(requestsBefore);
    expect(await routes()).toEqual(routesBefore);
    expect(after).toEqual(before);
    expect(await deviceMappings()).toEqual(mappingsBefore);
    expect(await integration()).toMatchObject({ sync_status: 'error' });
    expect(fixture.publishEvent.mock.calls.map(([event]) => event.event_type)).toEqual(['RMM_SYNC_STARTED', 'RMM_SYNC_FAILED']);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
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
    const original = (await snapshot('initial full scan')).inventory;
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
    const future = new Date('2100-01-01');
    await trx('rmm_integrations').where({ tenant: args.tenant }).update({ last_incremental_sync_at: future });
    const repeated = await triggerSync('incremental');
    expect(repeated).toEqual({
      status: 200,
      body: {
        data: {
          provider: 'unifi', syncType: 'incremental', devicesProcessed: 5,
          startedAt: expect.any(String), finishedAt: expect.any(String),
        },
      },
    });
    const after = await snapshot('repeated full scan with a future cursor');
    expect(after.inventory).toEqual(original.map((row) => row.rmm_device_id === 'sm-gk-sw' ? { ...row, agent_status: 'offline' } : row));
    expect(after.timestamps.last_incremental_sync_at).toEqual(new Date(repeated.body.data.startedAt));
    expect(await integration()).toMatchObject({ sync_status: 'completed', last_full_sync_at: expect.any(Date) });
    const log = await simulate('log');
    recordEvidence('site and device discovery HTTP exchanges', log);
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
    expect(await triggerSync()).toMatchObject({ status: 200, body: { data: { devicesProcessed: 5 } } });
    const mappings = await trx('rmm_organization_mappings').where({ tenant: args.tenant }).orderBy('mapping_id').pluck('mapping_id');
    await simulate('deny', { hostId: HOSTS.south, denied: true });
    await simulate('deny', { hostId: HOSTS.north, denied: true, deviceOffset: 1 });
    expect(await scopeSync()).toMatchObject({
      success: true, items_updated: 2, items_failed: 1,
      unreachableConsoles: [expect.objectContaining({ hostId: HOSTS.south })],
    });
    expect(await trx('rmm_organization_mappings').where({ tenant: args.tenant }).orderBy('mapping_id').pluck('mapping_id')).toEqual(mappings);
    const before = await snapshot('before console and later-page denial');
    await simulate('device', { hostId: HOSTS.independent, siteId: 'site-ec-001', id: 'sm-ec-ap', state: 'OFFLINE' });
    const requestsBefore = (await simulate('log')).length;
    expect(await triggerSync('incremental')).toEqual({
      status: 500,
      body: { error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' } },
    });
    const partial = await snapshot('after partial sync');
    expect(partial.inventory).toEqual(before.inventory.map((row) => row.rmm_device_id === 'sm-ec-ap' ? { ...row, agent_status: 'offline' } : row));
    expect(partial.timestamps.last_full_sync_at).toEqual(before.timestamps.last_full_sync_at);
    expect(partial.timestamps.last_incremental_sync_at).toEqual(before.timestamps.last_incremental_sync_at);
    expect(await integration()).toMatchObject({ sync_status: 'error' });
    const requests = (await simulate('log')).slice(requestsBefore);
    recordEvidence('partial sync HTTP exchanges', requests);
    expect(requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'north', path: expect.stringContaining('/devices?offset=0'), status: 200 }),
      expect.objectContaining({ key: 'north', path: expect.stringContaining('/devices?offset=1'), status: 403 }),
      expect.objectContaining({ key: 'south', path: expect.stringContaining(`/${HOSTS.south}/`), status: 403 }),
    ]));
    await simulate('deny', { hostId: HOSTS.independent, denied: true });
    fixture.publishEvent.mockClear();
    expect(await triggerSync()).toEqual({
      status: 403,
      body: { error: { code: 'UNKNOWN_ERROR', message: expect.stringContaining('UniFi denied device discovery for every mapped site') } },
    });
    expect(await snapshot('after total denial')).toEqual(partial);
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
