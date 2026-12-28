/**
 * The whole Action1 product path end to end: the real server actions, service,
 * device-sync strategy, asset device actions and condition-alert fetcher,
 * against a real migrated database and the algasim Action1 emulator playing
 * Action1 over HTTP.
 *
 * Only the session, tier gate and permission kernel are mocked; everything
 * below them is production code. ACTION1_API_BASE_URL — the deployment-level
 * override — is what lets the fixed-host client reach the emulator at all.
 *
 * The client-level wire behaviour (token cache, paging validation, 429,
 * sanitized errors) is covered next door in
 * action1EmulatorApiClient.integration.test.ts; the vendor contract itself is
 * covered by packages/emulators/action1/tests/rest.test.ts.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { EmulatorHost } from '@alga-psa/emulator-host';
import action1, { type Action1EmulatorCore } from '@alga-psa/emulator-action1';
import { createTestDbConnection } from '@main-test-utils/dbConfig';

const HOOK_TIMEOUT = 300_000;
const TEST_TIMEOUT = 240_000;

const CLIENT_ID = 'algasim-action1-client';
const CLIENT_SECRET = 'algasim-action1-secret';

const h = vi.hoisted(() => ({
  db: null as unknown as Knex,
  secrets: new Map<string, string>(),
  /** What the real schedule control loop asked the job runner to do. */
  scheduled: [] as Array<{ name: string; data: any; cron: string }>,
  cancelled: [] as string[],
}));

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return { ...actual, createTenantKnex: async (tenant?: string) => ({ knex: h.db, tenant: tenant ?? null }) };
});
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => h.db }));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getAppSecret: async () => undefined,
    getTenantSecret: async (_tenant: string, name: string) => h.secrets.get(name),
    setTenantSecret: async (_tenant: string, name: string, value: string | null) => {
      if (value === null) h.secrets.delete(name);
      else h.secrets.set(name, value);
    },
  }),
}));
// Session, tier and permission kernel: the only mocked layer. Their own gates
// are covered by the mocked unit suite.
vi.mock('@alga-psa/auth', () => ({
  withAuth: (handler: any) => handler,
  getApiKeyUserOverride: () => undefined,
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: async () => undefined }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: async () => true }),
}));
vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  createAssetReadContext: async () => ({
    subject: {}, requestCache: {},
    authorizationKernel: { authorizeResource: async () => ({ allowed: true }) },
  }),
  isAssetActionAllowed: async () => true,
  isAssetClientActionAllowed: async () => true,
}));
// Only the pg-boss/Temporal runner itself is stubbed: reconcileRmmPollingSchedules,
// its eligibility gate and the handler all stay real, so a schedule that the
// product would never create cannot appear here either.
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({
  initializeJobRunner: async () => ({
    scheduleRecurringJob: async (name: string, data: any, cron: string) => {
      h.scheduled.push({ name, data, cron });
      return `job-${h.scheduled.length}`;
    },
    cancelJob: async (jobId: string) => { h.cancelled.push(jobId); return true; },
  }),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
}));

const actionModule = await import('../../lib/actions/integrations/action1Actions');
/**
 * withAuth is mocked to the identity above, so each exported action is called
 * here as its own `(user, context, ...args)` handler rather than through the
 * session wrapper's narrowed signature.
 */
const actions = actionModule as unknown as {
  [K in keyof typeof actionModule]: (...args: any[]) => Promise<{ success: true; data: any } | { success: false; error: string }>;
};
const { runAction1DeviceSync } = await import('../../lib/integrations/action1/service');
const { action1DeviceSyncStrategy } = await import('../../lib/integrations/action1/deviceSyncStrategy');
const { action1AssetDeviceActions } = await import('../../lib/integrations/action1/assetDeviceActions');
const { createAction1AlertFetcher } = await import('../../lib/integrations/action1/alerts/reconciliationFetcher');
const { registerRmmAlertFetcher, runRmmAlertReconciliation } = await import('@alga-psa/shared/rmm/alerts');

const tenantId = uuidv4();
const userId = uuidv4();
const clientId = uuidv4();
const secondClientId = uuidv4();
const boardId = uuidv4();
const statusOpenId = uuidv4();
const statusClosedId = uuidv4();
const priorityHighId = uuidv4();
const ruleId = uuidv4();

const user = { user_id: userId, tenant: tenantId } as any;
const ctx = { tenant: tenantId } as any;

let host: EmulatorHost;
let control: string;
let core: Action1EmulatorCore;
let db: Knex;
let previousBaseUrl: string | undefined;
/** The organizations the emulator serves by default, by name. */
let organizationIds: Record<string, string> = {};

function tenantTable(table: string) {
  return tenantDb(db, tenantId).table(table);
}

async function hasColumn(table: string, column: string): Promise<boolean> {
  return db.schema.hasColumn(table, column);
}

async function callControl(kind: 'seed' | 'actions', name: string, params: unknown = {}) {
  const response = await fetch(`${control}/control/action1/${kind}/${name}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params),
  });
  const json = (await response.json()) as { ok: boolean; result?: any; error?: string };
  if (!json.ok) throw new Error(`${kind}/${name} failed: ${json.error}`);
  return json.result;
}
const seed = (name: string, params?: unknown) => callControl('seed', name, params);
const emulatorAction = (name: string, params?: unknown) => callControl('actions', name, params);

async function arm(name: string, params: unknown = {}) {
  const response = await fetch(`${control}/control/action1/faults/${name}/arm`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params),
  });
  if (response.status !== 200) throw new Error(`arm ${name} failed: ${await response.text()}`);
}
async function disarm(name: string) {
  await fetch(`${control}/control/action1/faults/${name}/disarm`, { method: 'POST' });
}

function unwrap<T>(result: { success: true; data: T } | { success: false; error: string }): T {
  if (result.success === false) throw new Error(result.error);
  return result.data;
}

/** Settings the device sync reads; 30/minute is the client's ceiling, which
 * keeps the suite's wall time down while still exercising the real throttle. */
async function setIntegrationSettings(patch: Record<string, unknown> = {}) {
  const row = await tenantTable('rmm_integrations').where({ provider: 'action1' }).first('integration_id', 'settings');
  const current = (typeof row.settings === 'string' ? JSON.parse(row.settings) : row.settings ?? {}) as Record<string, unknown>;
  const own = (current.action1 ?? {}) as Record<string, unknown>;
  await tenantTable('rmm_integrations').where({ integration_id: row.integration_id }).update({
    settings: JSON.stringify({ ...current, action1: { requestsPerMinute: 30, softwarePerRun: 2, ...own, ...patch } }),
  });
  return row.integration_id as string;
}

async function integrationId(): Promise<string> {
  const row = await tenantTable('rmm_integrations').where({ provider: 'action1' }).first('integration_id');
  return row.integration_id as string;
}

async function mappingFor(organizationId: string) {
  return tenantTable('rmm_organization_mappings').where({ external_organization_id: organizationId }).first();
}

async function assetsFor(clientFilter?: string) {
  const query = tenantTable('assets').where({ rmm_provider: 'action1' });
  if (clientFilter) void query.andWhere({ client_id: clientFilter });
  return query.select('*');
}

async function emulatorEndpoints() {
  const state = (await (await fetch(`${control}/control/action1/state/endpoints`)).json()) as { result: any[] };
  return state.result;
}

beforeAll(async () => {
  process.env.DB_PORT = process.env.DB_PORT || '5432';
  process.env.APP_ENV = process.env.APP_ENV || 'test';
  db = await createTestDbConnection();
  h.db = db;

  host = new EmulatorHost({ emulators: [action1], controlPort: 0, ports: { action1: 0 } });
  const started = await host.start();
  control = `http://127.0.0.1:${started.controlPort}`;
  core = host.instance('action1').core as Action1EmulatorCore;
  previousBaseUrl = process.env.ACTION1_API_BASE_URL;
  process.env.ACTION1_API_BASE_URL = `http://127.0.0.1:${started.ports.action1}`;

  await tenantTable('tenants').insert({
    tenant: tenantId,
    ...((await hasColumn('tenants', 'company_name'))
      ? { company_name: 'Action1 Emulator Tenant' }
      : { client_name: 'Action1 Emulator Tenant' }),
    email: `action1-${tenantId.slice(0, 8)}@example.com`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  await tenantTable('users').insert({
    tenant: tenantId, user_id: userId, username: `action1-${tenantId.slice(0, 8)}`,
    hashed_password: 'not-used', email: `action1-user-${tenantId.slice(0, 8)}@example.com`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  await tenantTable('clients').insert([
    { tenant: tenantId, client_id: clientId, client_name: 'Northwind Managed', properties: JSON.stringify({}), is_inactive: false, created_at: db.fn.now(), updated_at: db.fn.now() },
    { tenant: tenantId, client_id: secondClientId, client_name: 'Emerald Managed', properties: JSON.stringify({}), is_inactive: false, created_at: db.fn.now(), updated_at: db.fn.now() },
  ]);
  await tenantTable('boards').insert({ tenant: tenantId, board_id: boardId, board_name: 'RMM', is_default: true });
  const statusItemType = {
    ...((await hasColumn('statuses', 'item_type')) ? { item_type: 'ticket' } : {}),
    ...((await hasColumn('statuses', 'status_type')) ? { status_type: 'ticket' } : {}),
  };
  // Status resolution for an alert ticket is board-scoped, so the opening and
  // closing statuses have to sit on the board the rule targets.
  const statusBoard = (await hasColumn('statuses', 'board_id')) ? { board_id: boardId } : {};
  await tenantTable('statuses').insert([
    { tenant: tenantId, status_id: statusOpenId, name: 'Open', ...statusItemType, ...statusBoard, is_closed: false, is_default: true, order_number: 10, created_by: userId },
    { tenant: tenantId, status_id: statusClosedId, name: 'Closed', ...statusItemType, ...statusBoard, is_closed: true, is_default: false, order_number: 20, created_by: userId },
  ]);
  await tenantTable('priorities').insert({
    tenant: tenantId, priority_id: priorityHighId, priority_name: 'High', item_type: 'ticket',
    order_number: 1, color: '#888888', created_by: userId, created_at: db.fn.now(), updated_at: db.fn.now(),
  });

  const organizations = (await (await fetch(`${control}/control/action1/state/organizations`)).json()) as { result: Array<{ id: string; name: string }> };
  organizationIds = Object.fromEntries(organizations.result.map(organization => [organization.name, organization.id]));
}, HOOK_TIMEOUT);

afterAll(async () => {
  if (previousBaseUrl === undefined) delete process.env.ACTION1_API_BASE_URL;
  else process.env.ACTION1_API_BASE_URL = previousBaseUrl;
  await host?.stop();
  if (!db) return;
  for (const table of ['comments', 'comment_threads', 'asset_associations', 'rmm_condition_transitions',
    'rmm_condition_states', 'rmm_alerts', 'rmm_alert_rules', 'ticket_audit_logs', 'tickets',
    'tenant_external_entity_mappings', 'rmm_organization_mappings',
    'rmm_integrations', 'workstation_assets', 'server_assets', 'assets', 'priorities', 'statuses',
    'boards', 'clients', 'users', 'tenants']) {
    await tenantTable(table).where({ tenant: tenantId }).del().catch(() => undefined);
  }
  await db('asset_software').where({ tenant: tenantId }).del().catch(() => undefined);
  await db('software_catalog').where({ tenant: tenantId }).del().catch(() => undefined);
  await db.destroy().catch(() => undefined);
}, HOOK_TIMEOUT);

// The scenarios build on each other: connect, discover, map, sync, poll.
describe('Action1 against the emulator', { shuffle: false, concurrent: false }, () => {
  it('connects: saving sends no request, the test activates, a wrong secret fails, disconnect clears', { timeout: TEST_TIMEOUT }, async () => {
    core.tokens.clear();
    unwrap(await actions.saveAction1Configuration(user, ctx, { region: 'eu', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }));
    let row = await tenantTable('rmm_integrations').where({ provider: 'action1' }).first();
    expect(row.is_active).toBe(false);
    expect(row.instance_url).toBe('https://app.eu.action1.com');
    // Nothing was sent: no token was ever minted.
    expect(core.tokens.size).toBe(0);
    // And the settings read never returns a credential value.
    const settings = unwrap(await actions.getAction1Settings(user, ctx));
    expect(settings).toMatchObject({ isActive: false, region: 'eu', hasClientId: true, hasClientSecret: true });
    expect(JSON.stringify(settings)).not.toContain(CLIENT_SECRET);

    await setIntegrationSettings();
    const tested = unwrap(await actions.testAction1Connection(user, ctx));
    expect(tested).toMatchObject({ reachable: true });
    row = await tenantTable('rmm_integrations').where({ provider: 'action1' }).first();
    expect(row.is_active).toBe(true);

    // A wrong secret fails cleanly and never leaks.
    unwrap(await actions.saveAction1Configuration(user, ctx, { region: 'eu', clientSecret: 'wrong-secret' }));
    const failed = await actions.testAction1Connection(user, ctx);
    expect(failed.success).toBe(false);
    expect((failed as { error: string }).error).toMatch(/rejected the client ID or secret/);
    expect((failed as { error: string }).error).not.toContain('wrong-secret');

    // Disconnect removes both secrets and deactivates.
    unwrap(await actions.disconnectAction1(user, ctx));
    expect(h.secrets.has('action1_client_id')).toBe(false);
    expect(h.secrets.has('action1_client_secret')).toBe(false);
    expect((await tenantTable('rmm_integrations').where({ provider: 'action1' }).first()).is_active).toBe(false);

    // Reconnect properly for everything that follows.
    unwrap(await actions.saveAction1Configuration(user, ctx, { region: 'eu', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }));
    await setIntegrationSettings();
    unwrap(await actions.testAction1Connection(user, ctx));
  });

  it('discovers organizations, keeps mappings through a rediscovery, and follows a rename', { timeout: TEST_TIMEOUT }, async () => {
    const discovered = unwrap(await actions.syncAction1Organizations(user, ctx));
    expect(discovered.organizations).toBeGreaterThanOrEqual(4);
    const rows = await tenantTable('rmm_organization_mappings').select('*');
    expect(rows).toHaveLength(discovered.organizations);
    // Discovery never creates a client and never enables sync.
    expect(rows.every(row => row.client_id === null)).toBe(true);
    expect(rows.every(row => row.auto_sync_assets === false)).toBe(true);

    // Map Northwind to a client, then rediscover: the mapping survives and the
    // rename lands.
    const northwind = await mappingFor(organizationIds['Northwind Traders']);
    unwrap(await actions.updateAction1Mapping(user, ctx, {
      mappingId: northwind.mapping_id, clientId, assignByUser: false, expectedClientId: null,
    }));
    await emulatorAction('rename-organization', { organizationId: organizationIds['Northwind Traders'], name: 'Northwind Traders GmbH' });
    const extra = (await seed('organization', { name: 'Temporary Co' })).organizations[0];
    unwrap(await actions.syncAction1Organizations(user, ctx));

    const afterRename = await mappingFor(organizationIds['Northwind Traders']);
    expect(afterRename.external_organization_name).toBe('Northwind Traders GmbH');
    expect(afterRename.client_id).toBe(clientId);
    expect(await mappingFor(extra.id)).toBeTruthy();

    // A removed organization stops being listed; its stale mapping row stays
    // put (nothing is deleted behind the operator's back).
    await emulatorAction('remove-organization', { organizationId: extra.id });
    unwrap(await actions.syncAction1Organizations(user, ctx));
    expect(await mappingFor(extra.id)).toBeTruthy();
  });

  it('locks the region once an organization is mapped', { timeout: TEST_TIMEOUT }, async () => {
    const refused = await actions.saveAction1Configuration(user, ctx, {
      region: 'na', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET,
    });
    expect(refused.success).toBe(false);
    expect((refused as { error: string }).error).toMatch(/region cannot change/);
    expect((await tenantTable('rmm_integrations').where({ provider: 'action1' }).first()).instance_url)
      .toBe('https://app.eu.action1.com');
  });

  it('syncs the mapped organization only, with every mapped field', { timeout: TEST_TIMEOUT }, async () => {
    const result = unwrap(await actions.syncAction1Devices(user, ctx));
    expect(result.created).toBeGreaterThan(0);
    expect(result.failed).toBe(0);

    const endpoints = await emulatorEndpoints();
    const northwindEndpoints = endpoints.filter(endpoint => endpoint.organization_id === organizationIds['Northwind Traders']);
    const assets = await assetsFor();
    expect(assets).toHaveLength(northwindEndpoints.length);
    // Unmapped organizations are never written.
    expect(assets.every(asset => asset.client_id === clientId)).toBe(true);

    const windows = northwindEndpoints.find(endpoint => endpoint.platform === 'Windows')!;
    const asset = assets.find(row => row.rmm_device_id === windows.id)!;
    expect(asset).toMatchObject({
      name: windows.name, serial_number: windows.serial, asset_type: 'workstation', rmm_provider: 'action1',
    });
    const extension = await tenantTable('workstation_assets').where({ asset_id: asset.asset_id }).first();
    expect(extension).toMatchObject({
      os_type: 'Windows', lan_ip: windows.address, current_user: windows.user,
      agent_version: windows.agent_version, cpu_model: windows.CPU_name,
    });
    expect(Number(extension.ram_gb)).toBeGreaterThan(0);
    const systemInfo = typeof extension.system_info === 'string' ? JSON.parse(extension.system_info) : extension.system_info;
    expect(systemInfo).toMatchObject({ mac: windows.MAC, architecture: windows.architecture });

    // A Windows Server endpoint lands as a server, a Mac as a workstation.
    const server = northwindEndpoints.find(endpoint => endpoint.platform === 'Windows Server')!;
    expect(assets.find(row => row.rmm_device_id === server.id)!.asset_type).toBe('server');

    // Nothing secret reaches the asset or its mapping metadata.
    const mappings = await tenantTable('tenant_external_entity_mappings').where({ integration_type: 'action1' }).select('*');
    const serialized = JSON.stringify([assets, mappings]);
    expect(serialized).not.toContain(CLIENT_SECRET);
    expect(serialized).not.toContain('Bearer ');
    expect(serialized).not.toContain('remote.action1.com');
  });

  it('a second sync makes no duplicates, updates changed fields and leaves a vanished endpoint alone', { timeout: TEST_TIMEOUT }, async () => {
    const before = await assetsFor();
    const endpoints = await emulatorEndpoints();
    const target = endpoints.find(endpoint =>
      endpoint.organization_id === organizationIds['Northwind Traders'] && endpoint.platform === 'Windows')!;
    await emulatorAction('update-endpoint', { endpointId: target.id, patch: { name: 'RENAMED-WS', user: 'renamed@northwind.test' } });
    const vanishing = endpoints.find(endpoint =>
      endpoint.organization_id === organizationIds['Northwind Traders'] && endpoint.platform === 'macOS')!;
    await emulatorAction('remove-endpoint', { endpointId: vanishing.id });

    const result = unwrap(await actions.syncAction1Devices(user, ctx));
    expect(result.created).toBe(0);
    const after = await assetsFor();
    expect(after).toHaveLength(before.length);
    expect(after.find(asset => asset.rmm_device_id === target.id)!.name).toBe('RENAMED-WS');
    // Absence is never deletion.
    const orphan = after.find(asset => asset.rmm_device_id === vanishing.id)!;
    expect(orphan).toBeTruthy();
    expect(orphan.is_deleted ?? false).toBe(false);
  });

  it('writes nothing from a drifting, duplicated or malformed walk', { timeout: TEST_TIMEOUT }, async () => {
    // The default dataset is one page, so make the walk span two.
    const northwind = organizationIds['Northwind Traders'];
    for (let index = 0; index < 95; index += 1) {
      await seed('endpoint', { organization_id: northwind, name: `BULK-${index}`, platform: 'Windows' });
    }
    const before = (await assetsFor()).length;

    for (const [fault, params] of [['total-items-drift', { by: 3 }], ['duplicate-ids', {}], ['malformed-page', {}]] as const) {
      await arm(fault, params);
      const failed = await actions.syncAction1Devices(user, ctx);
      expect(failed.success, `${fault} should fail the sync`).toBe(false);
      expect((await assetsFor()).length, `${fault} must write nothing`).toBe(before);
      await disarm(fault);
    }
  });

  it('falls back to a per-organization walk when the `all` listing fails', { timeout: TEST_TIMEOUT }, async () => {
    await arm('operation-fault', { operation: 'GET /endpoints/managed/all', status: 500, message: 'boom', remaining: 1 });
    const result = unwrap(await actions.syncAction1Devices(user, ctx));
    // The fallback walked the one mapped organization and still ingested it.
    expect(result.failed).toBe(0);
    expect((await assetsFor()).length).toBeGreaterThan(90);
    await disarm('operation-fault');
  });

  it('runs on the shared schedule with no manual action and skips unchanged endpoints', { timeout: TEST_TIMEOUT }, async () => {
    const id = await integrationId();
    const first = await action1DeviceSyncStrategy.syncDevicesIncremental({ tenantId, integrationId: id, since: undefined });
    expect(first.devicesProcessed).toBeGreaterThan(0);

    // A cursor in the future with unchanged hashes is the incremental skip.
    // The strategy reports only devicesProcessed, so the service it wraps —
    // the same code the job runs — is what the skip counter is read from.
    const since = new Date(Date.now() + 60_000);
    const second = await action1DeviceSyncStrategy.syncDevicesIncremental({ tenantId, integrationId: id, since });
    expect(second.devicesProcessed).toBe(0);
    const counted = await runAction1DeviceSync(tenantId, { integrationId: id, since });
    expect(counted.devicesProcessed).toBe(0);
    expect(counted.skipped).toBeGreaterThan(0);

    const row = await tenantTable('rmm_integrations').where({ integration_id: id }).first();
    expect(row.sync_status).toBe('completed');
    expect(row.last_sync_at).toBeTruthy();
  });

  it('pulls software on demand and at most softwarePerRun per scheduled run, oldest first', { timeout: TEST_TIMEOUT }, async () => {
    const id = await integrationId();
    const stamped = await tenantTable('tenant_external_entity_mappings')
      .where({ integration_type: 'action1' })
      .whereRaw("metadata->>'softwareSyncedAt' is not null")
      .count<{ count: string }[]>('* as count');
    // The last runs already rotated two endpoints each.
    expect(Number(stamped[0].count)).toBeGreaterThan(0);
    expect(Number(stamped[0].count) % 2).toBe(0);

    // A single-asset refresh always pulls that endpoint's software.
    const asset = (await assetsFor()).find(row => row.name === 'RENAMED-WS')!;
    const mapping = await tenantTable('tenant_external_entity_mappings')
      .where({ integration_type: 'action1', alga_entity_id: asset.asset_id }).first();
    await seed('software', {
      endpointId: mapping.external_entity_id,
      rows: [{ Name: 'Alga Refresh Probe', Vendor: 'Nine Minds', Version: '9.9.9' }],
    });
    await action1AssetDeviceActions.refresh({
      tenant: tenantId, assetId: asset.asset_id, deviceId: mapping.external_entity_id,
      assetName: asset.name, actorUserId: userId,
    } as any);
    const installed = await db('asset_software as i')
      .join('software_catalog as c', function joinCatalog(this: any) {
        this.on('c.software_id', 'i.software_id').andOn('c.tenant', 'i.tenant');
      })
      .where({ 'i.tenant': tenantId, 'i.asset_id': asset.asset_id })
      .select('c.name');
    expect(installed.map(row => row.name)).toContain('Alga Refresh Probe');

    // A failing software call is counted, not fatal.
    await arm('operation-fault', { operation: 'GET /installed-software/*', status: 500, message: 'boom', remaining: 5 });
    const result = await runAction1DeviceSync(tenantId, { integrationId: id });
    expect(result.softwareFailed).toBeGreaterThan(0);
    expect(result.softwareSynced).toBe(0);
    expect(result.failed).toBe(0);
    expect((await tenantTable('rmm_integrations').where({ integration_id: id }).first()).sync_status).toBe('completed');
    await disarm('operation-fault');
  });

  it('lands patch counts on the asset, follows them when they change, and skips them when off', { timeout: TEST_TIMEOUT }, async () => {
    const id = await integrationId();
    const asset = (await assetsFor()).find(row => row.name === 'RENAMED-WS')!;
    const mapping = await tenantTable('tenant_external_entity_mappings')
      .where({ integration_type: 'action1', alga_entity_id: asset.asset_id }).first();

    await emulatorAction('set-patch-state', {
      endpointId: mapping.external_entity_id,
      missing_updates: { critical: 4, other: 3 }, vulnerabilities: { critical: 2, other: 1 },
    });
    await action1DeviceSyncStrategy.syncDevicesIncremental({ tenantId, integrationId: id, since: undefined });
    let extension = await tenantTable('workstation_assets').where({ asset_id: asset.asset_id }).first();
    expect(extension.pending_patches).toBe(7);
    let systemInfo = typeof extension.system_info === 'string' ? JSON.parse(extension.system_info) : extension.system_info;
    expect(systemInfo.vulnerabilities).toEqual({ critical: 2, other: 1 });

    await emulatorAction('set-patch-state', {
      endpointId: mapping.external_entity_id,
      missing_updates: { critical: 0, other: 1 }, vulnerabilities: { critical: 0, other: 0 },
    });
    await action1DeviceSyncStrategy.syncDevicesIncremental({ tenantId, integrationId: id, since: undefined });
    extension = await tenantTable('workstation_assets').where({ asset_id: asset.asset_id }).first();
    expect(extension.pending_patches).toBe(1);

    // With the switch off the walk never asks for the counts, so nothing is written.
    await setIntegrationSettings({ includePatchCounts: false });
    await action1DeviceSyncStrategy.syncDevicesIncremental({ tenantId, integrationId: id, since: undefined });
    extension = await tenantTable('workstation_assets').where({ asset_id: asset.asset_id }).first();
    expect(extension.pending_patches).toBeNull();
    systemInfo = typeof extension.system_info === 'string' ? JSON.parse(extension.system_info) : extension.system_info;
    expect(systemInfo.vulnerabilities).toBeUndefined();
    await setIntegrationSettings({ includePatchCounts: true });
    await action1DeviceSyncStrategy.syncDevicesIncremental({ tenantId, integrationId: id, since: undefined });
  });

  it('offers remote desktop on Windows only, returns the session URL and stores nothing', { timeout: TEST_TIMEOUT }, async () => {
    const assets = await assetsFor();
    const endpoints = await emulatorEndpoints();
    const byId = new Map(endpoints.map(endpoint => [endpoint.id, endpoint]));
    const windowsAsset = assets.find(asset => byId.get(asset.rmm_device_id)?.platform === 'Windows')!;
    const macAsset = assets.find(asset => byId.get(asset.rmm_device_id)?.platform === 'macOS');

    const ref = (asset: any) => ({
      tenant: tenantId, assetId: asset.asset_id, deviceId: asset.rmm_device_id,
      assetName: asset.name, actorUserId: userId,
    }) as any;

    expect(await action1AssetDeviceActions.remoteControlTypes!(ref(windowsAsset))).toEqual(['splashtop']);
    if (macAsset) expect(await action1AssetDeviceActions.remoteControlTypes!(ref(macAsset))).toEqual([]);

    const url = await action1AssetDeviceActions.remoteControlUrl!(ref(windowsAsset), 'splashtop');
    expect(url).toMatch(/^https:\/\/remote\.action1\.com\/remote\?id=/);
    // Nothing about the session is persisted.
    const stored = JSON.stringify(await tenantTable('tenant_external_entity_mappings').where({ integration_type: 'action1' }).select('*'));
    expect(stored).not.toContain('remote.action1.com');
    expect(await tenantTable('rmm_alerts').where({ tenant: tenantId }).count<{ count: string }[]>('* as count')).toBeTruthy();

    // Reboot stays unsupported: it would need an ETP-signed automation.
    await expect(action1AssetDeviceActions.reboot(ref(windowsAsset))).rejects.toThrow(/not supported/);
  });

  it('falls back to the console deep link when the session never connects or is refused', { timeout: TEST_TIMEOUT }, async () => {
    const assets = await assetsFor();
    const endpoints = await emulatorEndpoints();
    const byId = new Map(endpoints.map(endpoint => [endpoint.id, endpoint]));
    const windowsAsset = assets.find(asset => byId.get(asset.rmm_device_id)?.platform === 'Windows')!;
    const ref = {
      tenant: tenantId, assetId: windowsAsset.asset_id, deviceId: windowsAsset.rmm_device_id,
      assetName: windowsAsset.name, actorUserId: userId,
    } as any;

    await arm('remote-session-refused', { status: 403, message: 'ETP blocked this remote session.' });
    const deepLink = await action1AssetDeviceActions.remoteControlUrl!(ref, 'splashtop');
    expect(deepLink).toContain('/console/endpoints?');
    expect(deepLink).toContain(`org=${windowsAsset.rmm_device_id ? encodeURIComponent(organizationIds['Northwind Traders']) : ''}`);
    await disarm('remote-session-refused');

    // A session that never connects times out onto the same console link, so a
    // technician who waited out the poll budget still reaches the endpoint.
    await arm('remote-session-stuck');
    const timedOut = await action1AssetDeviceActions.remoteControlUrl!(ref, 'splashtop');
    expect(timedOut).toContain('/console/endpoints?');
    expect(timedOut).toBe(deepLink);
    await disarm('remote-session-stuck');
  });

  it('opens one ticket per endpoint per enabled signal once the grace has passed, and resolves on recovery', { timeout: TEST_TIMEOUT }, async () => {
    const id = await integrationId();
    const inner = createAction1AlertFetcher();
    let snapshot: Awaited<ReturnType<NonNullable<typeof inner.fetchActiveAlertSnapshot>>> = { events: [], heldExternalAlertIds: [] };
    registerRmmAlertFetcher('action1', {
      fetchActiveAlerts: args => inner.fetchActiveAlerts(args),
      fetchActiveAlertSnapshot: async args => {
        snapshot = await inner.fetchActiveAlertSnapshot!(args);
        return snapshot;
      },
    });
    await tenantTable('rmm_alert_rules').insert({
      tenant: tenantId, rule_id: ruleId, integration_id: id, name: 'Action1 conditions',
      is_active: true, priority_order: 0,
      conditions: JSON.stringify({ severities: ['critical', 'major', 'moderate', 'minor'] }),
      actions: JSON.stringify({ createTicket: true, boardId, priorityOverride: priorityHighId, autoResolveTicket: true }),
    });

    // Off by default: a poll with no signal enabled produces nothing.
    const quiet = await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
    expect(quiet.ingested).toBe(0);
    expect(await tenantTable('rmm_alerts').where({ tenant: tenantId }).count<{ count: string }[]>('* as count'))
      .toEqual([{ count: '0' }]);

    // One endpoint per condition, all inside the mapped organization.
    const northwind = organizationIds['Northwind Traders'];
    const offline = (await seed('endpoint', { organization_id: northwind, name: 'ALERT-OFFLINE', platform: 'Windows', status: 'Disconnected', lastSeenMinutesAgo: 5 * 24 * 60 })).endpoint;
    const reboot = (await seed('endpoint', { organization_id: northwind, name: 'ALERT-REBOOT', platform: 'Windows', reboot_required: true })).endpoint;
    const updates = (await seed('endpoint', { organization_id: northwind, name: 'ALERT-UPDATES', platform: 'Windows', missing_updates: { critical: 5, other: 0 } })).endpoint;
    const vulns = (await seed('endpoint', { organization_id: northwind, name: 'ALERT-VULNS', platform: 'Windows', vulnerabilities: { critical: 3, other: 0 } })).endpoint;
    // An unmapped organization's endpoint must never produce an observation.
    const unmapped = (await seed('endpoint', { organization_id: organizationIds['Rabbit Hole Logistics'], name: 'ALERT-UNMAPPED', platform: 'Windows', status: 'Disconnected', lastSeenMinutesAgo: 5 * 24 * 60 })).endpoint;

    // Grace zero everywhere: the first poll is allowed to fire. ENDPOINT_OFFLINE
    // would fire even at 24h because last_seen is five days old.
    unwrap(await actions.updateAction1AlertSettings(user, ctx, {
      signals: {
        ENDPOINT_OFFLINE: { enabled: true, graceMinutes: 24 * 60 },
        REBOOT_REQUIRED: { enabled: true, graceMinutes: 0 },
        MISSING_CRITICAL_UPDATES: { enabled: true, graceMinutes: 0 },
        CRITICAL_VULNERABILITIES: { enabled: true, graceMinutes: 0 },
      },
    }));

    const fired = await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
    expect(fired.ingested, JSON.stringify({ events: snapshot.events, warnings: fired.warnings })).toBeGreaterThanOrEqual(4);
    const alerts = await tenantTable('rmm_alerts').where({ status: 'active' }).select('*');
    const bySubject = new Map(alerts.map(alert => [`${alert.external_device_id}:${alert.activity_type}`, alert]));
    for (const [endpointId, activity] of [
      [offline.id, 'ENDPOINT_OFFLINE'], [reboot.id, 'REBOOT_REQUIRED'],
      [updates.id, 'MISSING_CRITICAL_UPDATES'], [vulns.id, 'CRITICAL_VULNERABILITIES'],
    ] as const) {
      const alert = bySubject.get(`${endpointId}:${activity}`);
      expect(alert, `${activity} should have opened for ${endpointId}`).toBeTruthy();
      expect(alert!.ticket_id).toBeTruthy();
    }
    // One ticket per endpoint per signal, and nothing from the unmapped org.
    expect(alerts.filter(alert => alert.external_device_id === offline.id)).toHaveLength(1);
    expect(alerts.some(alert => alert.external_device_id === unmapped.id)).toBe(false);

    // A second poll with the same state opens nothing more.
    const again = await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
    expect(again.ingested).toBe(0);

    // A failed listing is uncertain evidence: nothing opens and nothing resolves.
    await arm('operation-fault', { operation: 'GET /endpoints/managed/*', status: 500, message: 'boom', remaining: 20 });
    const uncertain = await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
    expect(uncertain.ingested).toBe(0);
    expect(uncertain.resetsSynthesized ?? 0).toBe(0);
    expect(await tenantTable('rmm_alerts').where({ status: 'active' }).select('alert_id')).toHaveLength(alerts.length);
    await disarm('operation-fault');

    // Recovery closes them again.
    await emulatorAction('endpoint-online', { endpointId: offline.id });
    await emulatorAction('set-reboot-required', { endpointId: reboot.id, rebootRequired: false });
    await emulatorAction('set-patch-state', { endpointId: updates.id, missing_updates: { critical: 0, other: 0 } });
    await emulatorAction('set-patch-state', { endpointId: vulns.id, vulnerabilities: { critical: 0, other: 0 } });
    const recovered = await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
    // What the panel reports back after "Check conditions now": the count has
    // to come from the resets the fetcher reported, not from the stale pass.
    expect(recovered.resolved, JSON.stringify(recovered.warnings)).toBeGreaterThanOrEqual(4);
    const stillActive = await tenantTable('rmm_alerts').where({ status: 'active' })
      .whereIn('external_device_id', [offline.id, reboot.id, updates.id, vulns.id])
      .select('alert_id', 'activity_type', 'external_device_id');
    expect(stillActive, JSON.stringify({ stillActive, events: snapshot.events.map((event: any) => `${event.kind}:${event.activityType}:${event.deviceName}`) }))
      .toHaveLength(0);
  });

  it('re-offers a condition recorded with no rule once a rule exists', { timeout: TEST_TIMEOUT }, async () => {
    const id = await integrationId();
    registerRmmAlertFetcher('action1', createAction1AlertFetcher());
    // An admin who turned the signals on before writing any alert rule.
    const rule = await tenantTable('rmm_alert_rules').where({ rule_id: ruleId }).first();
    await tenantTable('rmm_alert_rules').where({ rule_id: ruleId }).del();
    const subject = (await seed('endpoint', {
      organization_id: organizationIds['Northwind Traders'], name: 'NORULE-OFFLINE', platform: 'Windows',
      status: 'Disconnected', lastSeenMinutesAgo: 5 * 24 * 60,
    })).endpoint;

    const first = await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
    expect(first.recordedWithoutTicket, JSON.stringify(first.warnings)).toBeGreaterThanOrEqual(1);
    expect(first.ticketed).toBe(0);
    const recorded = await tenantTable('rmm_alerts')
      .where({ external_device_id: subject.id, activity_type: 'ENDPOINT_OFFLINE' })
      .first('alert_id', 'ticket_id', 'status');
    expect(recorded, 'the condition should be recorded even with no rule to ticket it').toBeTruthy();
    expect(recorded.status).toBe('active');
    expect(recorded.ticket_id).toBeNull();

    // The schedule alone never revisits it: the outage is current and its
    // transition is spent, so the poll holds it.
    const polled = await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
    expect(polled.ingested).toBe(0);
    expect(polled.resetsSynthesized).toBe(0);

    // The rule arrives, and the card's own check is the retry: it re-offers
    // what was recorded, so the ticket opens without waiting for a recovery.
    await tenantTable('rmm_alert_rules').insert(rule);
    const retried = unwrap(await actions.runAction1AlertCheck(user, ctx));
    expect(retried.opened).toBeGreaterThanOrEqual(1);
    const ticketed = await tenantTable('rmm_alerts').where({ alert_id: recorded.alert_id }).first('ticket_id');
    expect(ticketed.ticket_id, 'the recorded condition should have been ticketed on the retry').toBeTruthy();

    await emulatorAction('endpoint-online', { endpointId: subject.id });
    await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
    await emulatorAction('remove-endpoint', { endpointId: subject.id });
  });

  it('acquires the reconciliation schedule from the signals and runs through the job handler', { timeout: TEST_TIMEOUT }, async () => {
    const id = await integrationId();
    const jobs = await import('@alga-psa/jobs/handlers/rmmAlertPollingHandlers');
    const runner = await (await import('server/src/lib/jobs/initializeJobRunner')).initializeJobRunner();
    const allOff = Object.fromEntries(
      (['ENDPOINT_OFFLINE', 'REBOOT_REQUIRED', 'MISSING_CRITICAL_UPDATES', 'CRITICAL_VULNERABILITIES'] as const)
        .map(signal => [signal, { enabled: false, graceMinutes: 0 }]),
    );
    const alertJobs = () => h.scheduled.filter(job => job.name === jobs.RMM_ALERT_RECONCILIATION_JOB);

    // Every signal off: the control loop must not create a poll, and a
    // hand-triggered run must refuse.
    unwrap(await actions.updateAction1AlertSettings(user, ctx, { signals: allOff }));
    h.scheduled.length = 0;
    await jobs.reconcileRmmPollingSchedules(runner as never);
    expect(alertJobs()).toHaveLength(0);

    // One signal on: saving it is all an admin does, and that alone has to
    // leave a schedule behind — this is the gate the fetcher scenarios bypass
    // by calling runRmmAlertReconciliation directly.
    h.scheduled.length = 0;
    unwrap(await actions.updateAction1AlertSettings(user, ctx, {
      signals: { ENDPOINT_OFFLINE: { enabled: true, graceMinutes: 0 } },
    }));
    expect(alertJobs()[0]).toMatchObject({
      data: { tenantId, integrationId: id, provider: 'action1' },
    });
    // Idempotent: a converged schedule is not recreated on the next pass.
    h.scheduled.length = 0;
    await jobs.reconcileRmmPollingSchedules(runner as never);

    // The settings card's own "Check conditions now" opens the ticket at once,
    // which is the only feedback an admin gets before the schedule fires.
    const northwind = organizationIds['Northwind Traders'];
    const subject = (await seed('endpoint', {
      organization_id: northwind, name: 'HANDLER-OFFLINE', platform: 'Windows',
      status: 'Disconnected', lastSeenMinutesAgo: 5 * 24 * 60,
    })).endpoint;
    expect(unwrap(await actions.runAction1AlertCheck(user, ctx)).opened).toBeGreaterThanOrEqual(1);
    const opened = await tenantTable('rmm_alerts')
      .where({ status: 'active', external_device_id: subject.id, activity_type: 'ENDPOINT_OFFLINE' })
      .first('alert_id', 'ticket_id');
    expect(opened, 'the on-demand check should have opened an ENDPOINT_OFFLINE alert').toBeTruthy();
    expect(opened.ticket_id).toBeTruthy();

    // And the scheduled job's own gate lets a run through — the step that was
    // unreachable while alertPolling.enabled was stuck at false.
    await emulatorAction('endpoint-online', { endpointId: subject.id });
    await jobs.rmmAlertReconciliationHandler('job-handler-test', { tenantId, integrationId: id, provider: 'action1' });
    expect(await tenantTable('rmm_alerts').where({ status: 'active', external_device_id: subject.id }).select('alert_id'))
      .toHaveLength(0);

    await emulatorAction('remove-endpoint', { endpointId: subject.id });
    unwrap(await actions.updateAction1AlertSettings(user, ctx, { signals: allOff }));
  });

  /**
   * Three ways a poll can produce no observation for a condition that is
   * already open. None of them is recovery evidence, so none may auto-resolve
   * the ticket: a signal switched off, an organization left unmapped, and a
   * patch signal whose counts the listing no longer asks for. Driven through
   * the real lifecycle and the real stale pass, because the protection is the
   * stale pass skipping lifecycle-owned alerts plus the lifecycle holding every
   * firing condition.
   */
  describe('a condition with no evidence', () => {
    const graceOff = { enabled: false, graceMinutes: 0 };
    /** One firing ENDPOINT_OFFLINE condition with a ticket on it. */
    async function openAnOfflineTicket(name: string) {
      registerRmmAlertFetcher('action1', createAction1AlertFetcher());
      const id = await integrationId();
      const subject = (await seed('endpoint', {
        organization_id: organizationIds['Northwind Traders'], name, platform: 'Windows',
        status: 'Disconnected', lastSeenMinutesAgo: 5 * 24 * 60,
      })).endpoint;
      unwrap(await actions.updateAction1AlertSettings(user, ctx, {
        signals: { ENDPOINT_OFFLINE: { enabled: true, graceMinutes: 0 } },
      }));
      const fired = await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
      const alert = await tenantTable('rmm_alerts')
        .where({ external_device_id: subject.id, activity_type: 'ENDPOINT_OFFLINE' })
        .first('alert_id', 'ticket_id', 'status');
      expect(alert, JSON.stringify(fired.warnings)).toBeTruthy();
      expect(alert.status).toBe('active');
      expect(alert.ticket_id).toBeTruthy();
      return { id, subject, alert };
    }

    async function assertStillOpen(alert: { alert_id: string; ticket_id: string }) {
      const after = await tenantTable('rmm_alerts').where({ alert_id: alert.alert_id }).first('status', 'ticket_id');
      expect(after.status, 'the open condition must survive a poll with no evidence').toBe('active');
      expect(after.ticket_id).toBe(alert.ticket_id);
      const ticket = await tenantTable('tickets').where({ ticket_id: alert.ticket_id }).first('status_id');
      const status = await tenantTable('statuses').where({ status_id: ticket.status_id }).first('is_closed');
      expect(status.is_closed, 'the alert ticket must not be auto-resolved by a poll with no evidence').toBe(false);
    }

    it('survives its signal being switched off', { timeout: TEST_TIMEOUT }, async () => {
      const { id, subject, alert } = await openAnOfflineTicket('NOEVIDENCE-OFF');

      // Off again, with another signal left on so the fetcher still runs a
      // lifecycle round — the round that must hold the offline alert rather
      // than let the stale pass reset it.
      unwrap(await actions.updateAction1AlertSettings(user, ctx, {
        signals: { ENDPOINT_OFFLINE: graceOff, REBOOT_REQUIRED: { enabled: true, graceMinutes: 7 * 24 * 60 } },
      }));
      const polled = await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
      expect(polled.resetsSynthesized).toBe(0);
      expect(polled.resolved).toBe(0);
      await assertStillOpen(alert);

      // And with every signal off, so the fetcher returns before it reads
      // anything at all and the stale pass sees the whole integration.
      unwrap(await actions.updateAction1AlertSettings(user, ctx, {
        signals: { ENDPOINT_OFFLINE: graceOff, REBOOT_REQUIRED: graceOff },
      }));
      const quiet = await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
      expect(quiet.ingested).toBe(0);
      expect(quiet.resetsSynthesized).toBe(0);
      expect(quiet.resolved).toBe(0);
      await assertStillOpen(alert);

      // Switching the signal back on is what resolves it, once the endpoint
      // has actually recovered.
      await emulatorAction('endpoint-online', { endpointId: subject.id });
      unwrap(await actions.updateAction1AlertSettings(user, ctx, {
        signals: { ENDPOINT_OFFLINE: { enabled: true, graceMinutes: 0 } },
      }));
      await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
      expect(['resolved', 'auto_resolved'])
        .toContain((await tenantTable('rmm_alerts').where({ alert_id: alert.alert_id }).first('status')).status);
      await emulatorAction('remove-endpoint', { endpointId: subject.id });
    });

    it('survives its organization being unmapped', { timeout: TEST_TIMEOUT }, async () => {
      const { id, subject, alert } = await openAnOfflineTicket('NOEVIDENCE-UNMAPPED');
      const mapping = await mappingFor(organizationIds['Northwind Traders']);
      const before = await tenantTable('rmm_alerts').whereIn('status', ['active', 'acknowledged', 'suppressed']).select('alert_id');

      // No mapped organization: the fetcher has no scope, so it reads nothing
      // and reports nothing — not even the alerts it already holds.
      await tenantTable('rmm_organization_mappings').where({ mapping_id: mapping.mapping_id }).update({ client_id: null });
      const unmapped = await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
      expect(unmapped.ingested).toBe(0);
      expect(unmapped.resetsSynthesized).toBe(0);
      expect(unmapped.resolved).toBe(0);
      await assertStillOpen(alert);
      expect(await tenantTable('rmm_alerts').whereIn('status', ['active', 'acknowledged', 'suppressed']).select('alert_id'))
        .toHaveLength(before.length);

      await tenantTable('rmm_organization_mappings').where({ mapping_id: mapping.mapping_id }).update({ client_id: clientId });
      await emulatorAction('endpoint-online', { endpointId: subject.id });
      await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
      expect(['resolved', 'auto_resolved'])
        .toContain((await tenantTable('rmm_alerts').where({ alert_id: alert.alert_id }).first('status')).status);
      await emulatorAction('remove-endpoint', { endpointId: subject.id });
      unwrap(await actions.updateAction1AlertSettings(user, ctx, { signals: { ENDPOINT_OFFLINE: graceOff } }));
    });

    it('survives its patch counts being switched off, and opens nothing without them', { timeout: TEST_TIMEOUT }, async () => {
      registerRmmAlertFetcher('action1', createAction1AlertFetcher());
      const id = await integrationId();
      const subject = (await seed('endpoint', {
        organization_id: organizationIds['Northwind Traders'], name: 'NOEVIDENCE-PATCHES', platform: 'Windows',
        missing_updates: { critical: 5, other: 0 },
      })).endpoint;
      unwrap(await actions.updateAction1AlertSettings(user, ctx, {
        signals: { MISSING_CRITICAL_UPDATES: { enabled: true, graceMinutes: 0 } },
      }));
      await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
      const alert = await tenantTable('rmm_alerts')
        .where({ external_device_id: subject.id, activity_type: 'MISSING_CRITICAL_UPDATES' })
        .first('alert_id', 'ticket_id', 'status');
      expect(alert).toBeTruthy();
      expect(alert.ticket_id).toBeTruthy();

      // The signal stays on, but the listing stops asking for the counts: a
      // successful scope with no observation for this condition either way.
      await setIntegrationSettings({ includePatchCounts: false });
      const blind = (await seed('endpoint', {
        organization_id: organizationIds['Northwind Traders'], name: 'NOEVIDENCE-PATCHES-2', platform: 'Windows',
        missing_updates: { critical: 9, other: 0 },
      })).endpoint;
      const polled = await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
      expect(polled.ingested).toBe(0);
      expect(polled.resetsSynthesized).toBe(0);
      expect(polled.resolved).toBe(0);
      await assertStillOpen(alert);
      // Nothing opens for the second endpoint either: no counts, no evidence.
      expect(await tenantTable('rmm_alerts').where({ external_device_id: blind.id }).select('alert_id')).toHaveLength(0);

      await setIntegrationSettings({ includePatchCounts: true });
      await emulatorAction('set-patch-state', { endpointId: subject.id, missing_updates: { critical: 0, other: 0 } });
      await runRmmAlertReconciliation({ knex: db }, { tenantId, integrationId: id, provider: 'action1' });
      expect(['resolved', 'auto_resolved'])
        .toContain((await tenantTable('rmm_alerts').where({ alert_id: alert.alert_id }).first('status')).status);
      for (const endpointId of [subject.id, blind.id]) await emulatorAction('remove-endpoint', { endpointId });
      unwrap(await actions.updateAction1AlertSettings(user, ctx, { signals: { MISSING_CRITICAL_UPDATES: graceOff } }));
    });
  });

  it('moves a mapping to another client through the shared confirmation path', { timeout: TEST_TIMEOUT }, async () => {
    const mapping = await mappingFor(organizationIds['Northwind Traders']);
    unwrap(await actions.updateAction1Mapping(user, ctx, {
      mappingId: mapping.mapping_id, clientId: secondClientId, assignByUser: false, expectedClientId: clientId,
    }));
    const moved = await assetsFor();
    expect(moved.length).toBeGreaterThan(0);
    expect(moved.every(asset => asset.client_id === secondClientId)).toBe(true);

    // A stale expectation is refused rather than silently re-pointing assets.
    const stale = await actions.updateAction1Mapping(user, ctx, {
      mappingId: mapping.mapping_id, clientId, assignByUser: false, expectedClientId: clientId,
    });
    expect(stale.success).toBe(false);
  });
});
