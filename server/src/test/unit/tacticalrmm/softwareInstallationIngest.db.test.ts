import axios, { type AxiosInstance } from 'axios';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceTestDbConnection } from '../../../../../packages/db/test-utils/workspaceConnection';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import corpus from '../../../../../docs/plans/software-installation-evidence/raw-fixtures.json';

const upstream = vi.hoisted(() => ({
  fetchSoftware: vi.fn(),
  tacticalRequests: [] as string[],
  tacticalStatus: 200,
  dattoClient: undefined as { listDeviceSoftware: (uid: string) => Promise<any[]> } | undefined,
}));
let trx: Knex.Transaction;
let tenant: string;
let assetId: string;
let softwareId: string;
let db: Knex;
let deletionConnection: Knex | undefined;

vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => fn }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({ getTenantSecret: async () => 'fixture-key' })),
}));
vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: trx, tenant }),
}));
vi.mock('@/lib/db', () => ({ createTenantKnex: async () => ({ knex: trx }) }));
vi.mock('@alga-psa/assets/actions/assetActions', () => ({ createAsset: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn() }));
vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => deletionConnection ?? trx,
  refreshAdminConnection: async () => deletionConnection ?? trx,
}));
vi.mock('@temporalio/activity', () => ({
  Context: { current: () => ({ log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }) },
}));
const upload = vi.hoisted(() => vi.fn());
vi.mock('@ee/lib/storage/s3-client', () => ({ getBucket: () => 'fixture-bucket', putObject: upload }));
vi.mock('@ee/lib/storage/s3-client.js', () => ({ getBucket: () => 'fixture-bucket', putObject: upload }));
vi.mock('@ee/lib/integrations/ninjaone/ninjaOneClient', () => ({
  createNinjaOneClient: async () => ({ getDeviceSoftware: upstream.fetchSoftware }),
}));
vi.mock('@ee/lib/integrations/datto/buildClient', () => ({
  buildDattoClientForTenant: async () => upstream.dattoClient ?? ({ listDeviceSoftware: upstream.fetchSoftware }),
}));
import { syncAssetSoftwareList } from '@alga-psa/shared/rmm/softwareInventory';
import { syncDeviceSoftware, syncSoftwareInventory } from '@ee/lib/integrations/ninjaone/sync/softwareSync';
import { DattoRmmClient } from '@ee/lib/integrations/datto/dattoApiClient';
import { runDattoRmmSoftwareIngest } from '@ee/lib/integrations/datto/softwareIngest';
import { ingestTacticalRmmSoftwareInventory } from '@alga-psa/integrations/actions/integrations/tacticalRmmActions';

const firstSeen = new Date('2025-01-01T00:00:00Z');
const snapshotAt = (minute: number) => new Date(Date.UTC(2026, 11, 28, 0, minute));
const installs = () => trx('asset_software').where({ tenant, asset_id: assetId }).orderBy('version');

beforeEach(async () => {
  db ??= createWorkspaceTestDbConnection();
  trx = await db.transaction();
  tenant = randomUUID();
  const clientId = randomUUID();
  assetId = randomUUID();
  softwareId = randomUUID();
  upstream.fetchSoftware.mockReset();
  upstream.tacticalRequests.length = 0;
  upstream.tacticalStatus = 200;
  upstream.dattoClient = undefined;
  vi.spyOn(axios, 'create').mockReturnValue({
    request: async ({ url }: { url: string }) => {
      upstream.tacticalRequests.push(url);
      if (url === '/software/') {
        return { status: upstream.tacticalStatus, data: [{ agent: 7, software: await upstream.fetchSoftware() }] };
      }
      if (url === '/beta/v1/agent/') return { status: 200, data: [{ id: 7, agent_id: 'example-device' }] };
      throw new Error(`Unexpected Tactical request: ${url}`);
    },
  } as AxiosInstance);
  await trx('tenants').insert({ tenant, client_name: 'Software fixture', email: `${tenant}@example.invalid`, product_code: 'psa' });
  await trx('clients').insert({
    tenant, client_id: clientId, client_name: 'Software fixture', billing_cycle: 'monthly',
    billing_email: `${tenant}@example.invalid`,
  });
  await insertTestAssets(trx, {
    tenant, asset_id: assetId, client_id: clientId, name: 'Fixture workstation',
    asset_type: 'workstation', asset_tag: 'Software-01', status: 'active',
    rmm_provider: 'ninjaone', rmm_device_id: '7',
  });
  await trx('workstation_assets').insert({ tenant, asset_id: assetId }).onConflict().ignore();
  await trx('rmm_integrations').insert({ tenant, provider: 'tacticalrmm', instance_url: 'https://tactical.example.invalid' });
  await trx('tenant_external_entity_mappings').insert(['tacticalrmm', 'datto'].map(integration_type => ({
    tenant, integration_type, alga_entity_type: 'asset', alga_entity_id: assetId,
    external_entity_id: 'example-device', metadata: { lastAuditDate: '1' },
  })));
  await trx('software_catalog').insert({
    tenant, software_id: softwareId, name: 'Example Runtime', normalized_name: 'example runtime', publisher: 'Example Org',
  });
  await trx('asset_software').insert({
    tenant, asset_id: assetId, software_id: softwareId, version: '1.0',
    install_key: 'legacy', first_seen_at: firstSeen, last_seen_at: firstSeen, size_bytes: 257,
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (trx && !trx.isCompleted()) await trx.rollback();
  deletionConnection = undefined;
});
afterAll(async () => { await db?.destroy(); });

describe.each(['ninjaone', 'tactical'] as const)('%s software ingest', provider => {
  const ingest = () => provider === 'ninjaone'
    ? syncSoftwareInventory(tenant, randomUUID(), { trackChanges: true })
    : (ingestTacticalRmmSoftwareInventory as any)({ user_id: 'fixture' }, { tenant });

  it('preserves both installs through reorder, repeats, failure, removal and reactivation', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(snapshotAt(0));
    const fixture = corpus.find(row => row.provider === provider && row.device === 'windows-server' && row.sequence === 1)!;
    const [one, two] = fixture.items!;
    const legacyId = (await installs())[0].install_id;
    upstream.fetchSoftware.mockResolvedValue([one, two]);
    expect(await ingest()).toMatchObject({ success: true });
    const first = await installs();
    expect(first).toHaveLength(2);
    expect(first.map(row => [row.software_id, row.version, row.is_current])).toEqual([
      [softwareId, '1.0', true], [softwareId, '2.0', true],
    ]);
    expect(first[0]).toMatchObject({ install_id: legacyId, first_seen_at: firstSeen, size_bytes: '257' });
    if (provider === 'tactical') expect(upstream.tacticalRequests).toEqual(['/software/', '/beta/v1/agent/']);

    vi.setSystemTime(snapshotAt(1));
    upstream.fetchSoftware.mockResolvedValue([two, one, two]);
    expect(await ingest()).toMatchObject(provider === 'ninjaone'
      ? { softwareInstalled: 0, softwareUninstalled: 0 }
      : { items_created: 0, items_updated: 1 });
    expect(await installs()).toEqual(first.map(row => ({ ...row, last_seen_at: snapshotAt(1) })));

    vi.setSystemTime(snapshotAt(2));
    upstream.fetchSoftware.mockResolvedValue([one, {}]);
    expect(await ingest()).toMatchObject(provider === 'ninjaone' ? { assetsFailed: 1 } : { items_failed: 1 });
    expect((await installs()).every(row => row.is_current)).toBe(true);

    vi.setSystemTime(snapshotAt(3));
    upstream.fetchSoftware.mockResolvedValue([two]);
    await ingest();
    expect(await installs()).toMatchObject([
      { install_id: legacyId, is_current: false, uninstalled_at: snapshotAt(3), version: '1.0' },
      { install_id: first[1].install_id, is_current: true, version: '2.0' },
    ]);

    vi.setSystemTime(snapshotAt(4));
    upstream.fetchSoftware.mockResolvedValue([one, two]);
    if (provider === 'ninjaone') expect(await syncDeviceSoftware(tenant, assetId)).toMatchObject({ success: true, installed: 1 });
    else expect(await ingest()).toMatchObject({ items_created: 1 });
    expect(await installs()).toMatchObject([
      { install_id: legacyId, is_current: true, uninstalled_at: null, first_seen_at: firstSeen, last_installed_at: snapshotAt(4) },
      { install_id: first[1].install_id, is_current: true, version: '2.0' },
    ]);
    if (provider === 'ninjaone') {
      const history = await trx('asset_history').where({ tenant, asset_id: assetId, change_type: 'software_update' }).orderBy('changed_at');
      expect(history.map(row => row.changes.uninstalled)).toEqual([0, 1]);
      expect(history[1].changes.uninstalled_ids).toEqual([legacyId]);
      const extension = await trx('workstation_assets').where({ tenant, asset_id: assetId }).first();
      expect(extension.installed_software.map((row: any) => row.version).sort()).toEqual(['1.0', '2.0']);
    }

    vi.setSystemTime(snapshotAt(5));
    upstream.fetchSoftware.mockResolvedValue([]);
    await ingest();
    expect((await installs()).every(row => !row.is_current)).toBe(true);
  });

  it('preserves same-version path and reported architecture distinctions from raw payloads', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(snapshotAt(0));
    const find = (device: string) => corpus.find(row =>
      row.provider === provider && row.device === device && row.sequence === 1)!.items!;
    const paths = find('windows-desktop');
    const architectures = find('linux-server');
    upstream.fetchSoftware.mockResolvedValue([...paths, ...architectures]);
    expect(await ingest()).toMatchObject({ success: true });
    const current = (await installs()).filter(row => row.is_current);
    expect(current).toHaveLength(4);
    expect(current.every(row => row.version === '1.0')).toBe(true);
    expect(current.filter(row => row.architecture === null)).toHaveLength(2);
    expect(new Set(current.map(row => row.install_path))).toHaveProperty('size', 3);
    expect(current.filter(row => row.install_path === '/opt/example').map(row => row.architecture).sort())
      .toEqual(['amd64', 'arm64']);
  });
});

it('keeps mixed-language Tactical titles separate and stable across replay', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const ingest = () => (ingestTacticalRmmSoftwareInventory as any)({ user_id: 'fixture' }, { tenant });
  const inventory = [
    { name: 'Acme', version: '1' },
    { name: 'ソフトウェア', version: '1' },
    { name: 'ソフト 管理', version: '1' },
    { name: '画像 編集', version: '1' },
  ];
  vi.setSystemTime(snapshotAt(1));
  upstream.fetchSoftware.mockResolvedValue(inventory);
  expect(await ingest()).toMatchObject({ success: true, items_created: inventory.length });
  const before = await trx('v_asset_software_details').where({ tenant, asset_id: assetId, is_current: true })
    .select('software_name', 'software_id', 'install_id').orderBy('software_name');
  expect(new Set(before.map(row => row.software_name))).toEqual(new Set(inventory.map(item => item.name)));
  expect(new Set(before.map(row => row.software_id)).size).toBe(inventory.length);

  vi.setSystemTime(snapshotAt(2));
  upstream.fetchSoftware.mockResolvedValue([...inventory].reverse());
  expect(await ingest()).toMatchObject({ success: true, items_created: 0 });
  expect(await trx('v_asset_software_details').where({ tenant, asset_id: assetId, is_current: true })
    .select('software_name', 'software_id', 'install_id').orderBy('software_name')).toEqual(before);
});

it.each(['tactical', 'datto first page', 'datto continuation'])(
  'preserves inventory, freshness and audit state after HTTP 206 from %s',
  async provider => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const isTactical = provider === 'tactical';
    const ingest = () => isTactical
      ? (ingestTacticalRmmSoftwareInventory as any)({ user_id: 'fixture' }, { tenant })
      : runDattoRmmSoftwareIngest({ tenant, force: true });
    const inventory = [{ name: 'Example Runtime', version: '1.0' }, { name: 'Example Runtime', version: '2.0' }];
    const nextPageUrl = 'https://merlot-api.centrastage.net/api/v2/audit/device/example-device/software?page=2';
    const request = vi.fn().mockResolvedValue({ status: 200, data: { software: inventory } });
    upstream.dattoClient = new DattoRmmClient({
      baseUrl: 'https://merlot-api.centrastage.net',
      apiKey: 'fixture-api-key',
      apiSecret: 'fixture-api-secret',
      http: { request } as unknown as AxiosInstance,
      tokenStore: { get: async () => ({ token: 'fixture-token', expiresAt: snapshotAt(90).getTime() }), set: async () => {} },
    });
    vi.setSystemTime(snapshotAt(1));
    upstream.fetchSoftware.mockResolvedValue(inventory);
    expect(await ingest()).toMatchObject({ success: true, items_updated: 1 });
    const original = await installs();
    expect(original.filter(row => row.is_current)).toHaveLength(2);
    const asset = () => trx('assets').where({ tenant, asset_id: assetId }).first('software_inventory_observed_at');
    const audit = () => trx('tenant_external_entity_mappings').where({
      tenant, integration_type: 'datto',
    }).first('metadata');
    const tacticalSync = () => trx('rmm_integrations').where({ tenant, provider: 'tacticalrmm' }).first('last_sync_at');
    if (!isTactical) {
      await trx('tenant_external_entity_mappings').where({ tenant, integration_type: 'datto' })
        .update({ metadata: { lastAuditDate: '2', softwareIngestedAuditDate: '1' } });
    }
    const before = await Promise.all([asset(), audit(), tacticalSync()]);

    vi.setSystemTime(snapshotAt(2));
    upstream.tacticalStatus = 206;
    upstream.fetchSoftware.mockResolvedValue([inventory[0]]);
    request.mockReset();
    if (provider === 'datto continuation') {
      request.mockResolvedValueOnce({
        status: 200, data: { software: [inventory[0]], pageDetails: { nextPageUrl } },
      });
    }
    request.mockResolvedValueOnce({
      status: 206, data: { software: provider === 'datto continuation' ? [] : [inventory[0]] },
    });
    expect(await ingest()).toMatchObject(isTactical
      ? { success: false, error: expect.stringContaining('Incomplete') }
      : { items_failed: 1, items_updated: 0, errors: [expect.stringContaining('Incomplete')] });
    expect(await installs()).toEqual(original);
    expect(await Promise.all([asset(), audit(), tacticalSync()])).toEqual(before);
    if (provider === 'datto continuation') expect(request).toHaveBeenCalledTimes(2);
  },
);

it('keeps ambiguous legacy metadata historical and fences incomplete and older snapshots', async () => {
  const legacyId = (await installs())[0].install_id;
  const name = 'Example Runtime';
  const publisher = 'Example Org';
  const before = await syncAssetSoftwareList(trx, tenant, assetId, [
    { name, publisher, version: '1.0', installPath: '/opt/example', architecture: 'x64' },
    { name, publisher, version: '1.0', installPath: '/opt/example', architecture: 'arm64' },
  ], snapshotAt(10), { source: 'ninjaone' });
  expect(before).toMatchObject({ installed: 2, uninstalled: 1, total_current: 2 });
  const rows = await installs();
  expect(rows.find(row => row.install_id === legacyId)).toMatchObject({ is_current: false, size_bytes: '257', install_key: 'legacy' });
  expect(rows.filter(row => row.is_current).map(row => row.size_bytes)).toEqual([null, null]);
  expect(await syncAssetSoftwareList(trx, tenant, assetId, [], snapshotAt(11), { complete: false })).toMatchObject({ applied: false });
  expect(await syncAssetSoftwareList(trx, tenant, assetId, [], snapshotAt(9))).toMatchObject({ applied: false });
  expect(await installs()).toEqual(rows);
});

it('resolves conflicting non-identity metadata the same way on a reordered snapshot', async () => {
  const identity = { name: 'Example Runtime', publisher: 'Example Org', version: '2.0', installPath: '/opt/example' };
  const observations = [
    { ...identity, size_bytes: 1024 },
    { ...identity, size_bytes: 2048, install_date: '2026-09-03' },
  ];
  const options = { source: 'ninjaone' } as const;
  expect(await syncAssetSoftwareList(trx, tenant, assetId, observations, snapshotAt(1), options))
    .toMatchObject({ installed: 1, conflictingObservations: 1 });
  const first = (await installs()).find(row => row.is_current);
  expect(first).toMatchObject({ size_bytes: '1024' });
  expect(await syncAssetSoftwareList(trx, tenant, assetId, [...observations].reverse(), snapshotAt(2), options))
    .toMatchObject({ installed: 0, uninstalled: 0, conflictingObservations: 1 });
  expect((await installs()).find(row => row.is_current)).toEqual({ ...first, last_seen_at: snapshotAt(2) });
});

it('uses the latest complete source without assigning one source the other source’s installation ID', async () => {
  const list = [{ name: 'Example Runtime', publisher: 'Example Org', version: '1.0' }];
  await syncAssetSoftwareList(trx, tenant, assetId, list, snapshotAt(1), { source: 'ninjaone' });
  const ninja = (await installs())[0];
  expect(await syncAssetSoftwareList(trx, tenant, assetId, list, snapshotAt(2), { source: 'tacticalrmm' }))
    .toMatchObject({ installed: 1, uninstalled: 1, total_current: 1 });
  const tactical = (await installs()).find(row => row.is_current);
  expect(tactical.install_id).not.toBe(ninja.install_id);
  await syncAssetSoftwareList(trx, tenant, assetId, list, snapshotAt(3), { source: 'ninjaone' });
  expect((await installs()).find(row => row.is_current)).toMatchObject({ install_id: ninja.install_id, first_seen_at: firstSeen });
});

it('ingests a complete Datto listing and commits its audit stamp with the inventory', async () => {
  upstream.fetchSoftware.mockResolvedValue([{ name: 'Example Runtime', version: '1.0' }, { name: 'Example Runtime', version: null }]);
  expect(await runDattoRmmSoftwareIngest({ tenant })).toMatchObject({ success: true, items_created: 2, items_updated: 1 });
  const current = (await installs()).filter(row => row.is_current);
  expect(current.map(row => row.version)).toEqual(['1.0', null]);
  expect(current.every(row => row.inventory_source === 'datto')).toBe(true);
  const mapping = await trx('tenant_external_entity_mappings').where({ tenant, integration_type: 'datto' }).first();
  expect(mapping.metadata.softwareIngestedAuditDate).toBe('1');
});

it('aborts a digest match when the stored tuple differs', async () => {
  const list = [{ name: 'Example Runtime', publisher: 'Example Org', version: '1.0', installPath: '/real/path' }];
  const options = { source: 'ninjaone' } as const;
  await syncAssetSoftwareList(trx, tenant, assetId, list, snapshotAt(1), options);
  await trx('asset_software').where({ tenant, asset_id: assetId }).update({ install_path: '/conflicting/path' });
  const preimage = await installs();
  await expect(syncAssetSoftwareList(trx, tenant, assetId, list, snapshotAt(2), options))
    .rejects.toThrow('Software installation key matches a different identity tuple');
  expect(await installs()).toEqual(preimage);
});

it('imports portable installation rows independently even with identical version and path', async () => {
  const { WORKSPACE_APPLIERS } = await import('../../../../../packages/jobs/src/lib/migrations/apply/workspaceAppliers');
  const imported = WORKSPACE_APPLIERS.software_installations;
  const context = {
    tenant,
    columns: (handle: Knex, table: string) => handle(table).columnInfo(),
    resolveReference: async (_trx: Knex, target: string) => target === 'assets' ? assetId : softwareId,
  } as Parameters<typeof imported.apply>[1];
  const payload = {
    asset_package_record_id: 'asset', software_package_record_id: 'software',
    version: '1.0', path: '/opt/example', current: 0, removed_at: snapshotAt(1).toISOString(),
  };
  const first = await imported.apply(trx, context, payload);
  const second = await imported.apply(trx, context, payload);
  expect(first.targetEntityId).not.toBe(second.targetEntityId);
  expect(await installs()).toEqual(expect.arrayContaining([first, second].map(result => expect.objectContaining({
    install_id: result.targetEntityId,
    install_key: `legacy:${result.targetEntityId}`,
    version: '1.0',
    is_current: false,
  }))));
});

it('exports every install and catalog row from both entry points and deletes only the requested tenant', async () => {
  const otherTenant = randomUUID();
  const otherClientId = randomUUID();
  await trx('tenants').insert({
    tenant: otherTenant, client_name: 'Another tenant', email: `${otherTenant}@example.invalid`, product_code: 'psa',
  });
  await trx('clients').insert({ tenant: otherTenant, client_id: otherClientId, client_name: 'Another client' });
  await insertTestAssets(trx, {
    tenant: otherTenant, asset_id: assetId, client_id: otherClientId, name: 'Other device',
    asset_type: 'workstation', asset_tag: 'Software-01', status: 'active',
  });
  const catalog = await trx('software_catalog').where({ tenant, software_id: softwareId }).first();
  await trx('software_catalog').insert({ ...catalog, tenant: otherTenant });
  await syncAssetSoftwareList(trx, tenant, assetId, [
    { name: 'Example Runtime', publisher: 'Example Org', version: '1.0' },
    { name: 'Example Runtime', publisher: 'Example Org', version: '2.0' },
  ], snapshotAt(1));
  await syncAssetSoftwareList(trx, tenant, assetId, [
    { name: 'Example Runtime', publisher: 'Example Org', version: '2.0' },
  ], snapshotAt(2));
  const rows = await installs();
  await trx('asset_software').insert({ ...rows[0], tenant: otherTenant });
  const { exportTenantData: exportFromServer } = await import('@ee/lib/tenant-management/tenant-export');
  const { exportTenantData: exportFromTemporal } = await import(
    '../../../../../ee/temporal-workflows/src/activities/tenant-export-activities'
  );
  for (const exportTenant of [exportFromServer, exportFromTemporal]) {
    expect(await exportTenant({ tenantId: tenant, requestedBy: randomUUID() })).toMatchObject({ success: true });
    const [, bytes] = upload.mock.lastCall!;
    const { tables } = JSON.parse(Buffer.from(bytes).toString());
    expect(tables.software_catalog).toMatchObject([{ tenant, software_id: softwareId }]);
    expect(tables.asset_software).toHaveLength(2);
    expect(tables.asset_software).toEqual(expect.arrayContaining(rows.map(row => expect.objectContaining({
      tenant, install_id: row.install_id, is_current: row.is_current, install_key: row.install_key,
    }))));
  }

  const { deleteTenantData } = await import('../../../../../ee/temporal-workflows/src/activities/tenant-deletion-activities');
  await trx.commit();
  deletionConnection = db;
  try {
    const result = await deleteTenantData(tenant, randomUUID());
    expect(result.success, JSON.stringify(result.tableErrors ?? result.error)).toBe(true);
    expect(await db('asset_software').where({ tenant, asset_id: assetId })).toEqual([]);
    expect(await db('asset_software').where({ tenant: otherTenant, asset_id: assetId })).toHaveLength(1);
  } finally {
    await deleteTenantData(otherTenant, randomUUID());
  }
}, 30_000);
