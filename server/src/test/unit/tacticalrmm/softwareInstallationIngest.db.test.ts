import axios, { type AxiosInstance } from 'axios';
import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceTestDbConnection } from '../../../../../packages/db/test-utils/workspaceConnection';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import corpus from '../../../../../docs/plans/software-installation-evidence/raw-fixtures.json';

const upstream = vi.hoisted(() => ({
  fetchSoftware: vi.fn(),
  tacticalRequests: [] as string[],
  tacticalStatus: 200,
  tacticalRows: undefined as unknown[] | undefined,
  tacticalAgents: undefined as unknown[] | undefined,
  dattoClient: undefined as { listDeviceSoftware: (uid: string) => Promise<any[]> } | undefined,
  allowAssetPermission: true,
  authorizeMutation: vi.fn(),
}));
let trx: Knex.Transaction;
let tenant: string;
let assetId: string;
let softwareId: string;
let db: Knex;

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => fn,
  hasPermission: async () => upstream.allowAssetPermission,
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async (_user: unknown, resource: string) => resource !== 'asset' || upstream.allowAssetPermission,
}));
vi.mock('@alga-psa/authorization/assetReadAuthorization', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/authorization/assetReadAuthorization')>(),
  createAssetReadContext: async () => ({
    subject: {},
    requestCache: {},
    authorizationKernel: {
      authorizeResource: async () => ({ allowed: true }),
      authorizeMutation: upstream.authorizeMutation,
    },
  }),
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: async () => {} }));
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
vi.mock('@ee/lib/integrations/ninjaone/ninjaOneClient', () => ({
  createNinjaOneClient: async () => ({ getDeviceSoftware: upstream.fetchSoftware }),
}));
vi.mock('@ee/lib/integrations/datto/buildClient', () => ({
  buildDattoClientForTenant: async () => upstream.dattoClient ?? ({ listDeviceSoftware: upstream.fetchSoftware }),
}));
import logger from '@alga-psa/core/logger';
import {
  asSoftwareWriteError,
  SOFTWARE_CHANGES_PAUSED_MESSAGE as PAUSED,
  syncAssetSoftwareList,
} from '@alga-psa/shared/rmm/softwareInventory';
import { syncDeviceSoftware, syncSoftwareInventory } from '@ee/lib/integrations/ninjaone/sync/softwareSync';
import { DattoRmmClient } from '@ee/lib/integrations/datto/dattoApiClient';
import { runDattoRmmSoftwareIngest } from '@ee/lib/integrations/datto/softwareIngest';
import { ingestDattoRmmSoftwareInventory } from '@ee/lib/actions/integrations/dattoRmmActions';
import { ingestTacticalRmmSoftwareInventory } from '@alga-psa/integrations/actions/integrations/tacticalRmmActions';
import {
  getClientSoftwareSummary,
  markAssetSoftwareUninstalled,
  replaceAssetSoftware,
  upsertAssetSoftwareEntry,
} from '@alga-psa/assets/actions/softwareActions';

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
  upstream.tacticalRows = undefined;
  upstream.tacticalAgents = undefined;
  upstream.dattoClient = undefined;
  upstream.allowAssetPermission = true;
  upstream.authorizeMutation.mockReset().mockResolvedValue({ allowed: true });
  vi.spyOn(axios, 'create').mockReturnValue({
    request: async ({ url }: { url: string }) => {
      upstream.tacticalRequests.push(url);
      if (url === '/software/') {
        return { status: upstream.tacticalStatus, data: upstream.tacticalRows ?? [{ agent: 7, software: await upstream.fetchSoftware() }] };
      }
      if (url === '/beta/v1/agent/') {
        return { status: 200, data: upstream.tacticalAgents ?? [{ id: 7, agent_id: 'example-device' }] };
      }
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
});
afterAll(async () => { await db?.destroy(); });


it.each(['tactical', 'datto'] as const)('enforces RBAC and effective asset update access for %s ingestion', async provider => {
  const action = provider === 'tactical' ? ingestTacticalRmmSoftwareInventory : ingestDattoRmmSoftwareInventory;
  const ingest = () => (action as any)({ user_id: randomUUID(), user_type: 'internal' }, { tenant });
  const before = await installs();
  upstream.fetchSoftware.mockResolvedValue([{ name: 'Example Runtime', version: '2.0' }]);

  upstream.allowAssetPermission = false;
  expect(await ingest()).toMatchObject({ success: false, error: 'Forbidden' });
  expect(upstream.authorizeMutation).not.toHaveBeenCalled();

  upstream.allowAssetPermission = true;
  upstream.authorizeMutation.mockResolvedValue({ allowed: false });
  expect(await ingest()).toMatchObject({ success: true, items_processed: 0, items_updated: 0 });
  const { client_id } = await trx('assets').where({ tenant, asset_id: assetId }).first();
  expect(upstream.authorizeMutation).toHaveBeenCalledWith(expect.objectContaining({
    resource: { type: 'asset', action: 'update', id: assetId },
    record: expect.objectContaining({ clientId: client_id }),
  }));
  expect(upstream.tacticalRequests).toEqual([]);
  expect(upstream.fetchSoftware).not.toHaveBeenCalled();
  expect(await installs()).toEqual(before);
  expect((await trx('assets').where({ tenant, asset_id: assetId }).first()).software_inventory_observed_at).toBeNull();

  upstream.authorizeMutation.mockResolvedValue({ allowed: true });
  expect(await ingest()).toMatchObject({ success: true, items_processed: 1, items_updated: 1 });
  expect((await installs()).filter(row => row.is_current).map(row => row.version)).toEqual(['2.0']);
});

function ingestProvider(provider: 'ninjaone' | 'tactical') {
  return provider === 'ninjaone'
    ? syncSoftwareInventory(tenant, randomUUID(), { trackChanges: true })
    : (ingestTacticalRmmSoftwareInventory as any)({ user_id: 'fixture' }, { tenant });
}

it('resolves a punctuated NinjaOne title for manual Add without merging other titles or publishers', async () => {
  const title = { name: 'Tool (x64)', publisher: 'Example Org' };
  const user = { user_id: 'fixture', user_type: 'internal' };
  const add = (version: string, entry = title): ReturnType<typeof upsertAssetSoftwareEntry> =>
    Reflect.apply(upsertAssetSoftwareEntry, undefined, [
      user, { tenant }, assetId, { ...entry, intent: 'add', version, install_path: '', architecture: '' },
    ]);
  const catalog = () => trx('software_catalog').where({ tenant }).orderBy('software_id');
  const history = () => trx('asset_history').where({ tenant, asset_id: assetId }).orderBy('history_id');
  // Start with an empty catalog so NinjaOne creates the title itself.
  await trx('software_catalog').where({ tenant, software_id: softwareId }).delete();
  upstream.fetchSoftware.mockResolvedValue([{
    ...title, version: '1', location: '', architecture: '', size: 42, installDate: '2026-11-01',
  }]);
  expect(await ingestProvider('ninjaone')).toMatchObject({ success: true });
  const beforeCatalog = await catalog();
  const before = await installs();
  const beforeHistory = await history();
  expect(beforeCatalog).toMatchObject([{ ...title, normalized_name: 'tool (x64)' }]);
  const [provider] = before;
  expect(before).toMatchObject([{
    inventory_source: 'ninjaone', is_current: true, version: '1', install_path: null, architecture: null,
    size_bytes: '42', install_date: expect.any(Date),
  }]);

  expect(await add('1')).toEqual({ software_id: provider.software_id, installed: false });
  expect(await installs()).toEqual(before);
  expect(await catalog()).toEqual(beforeCatalog);
  expect(await history()).toEqual(beforeHistory);

  expect(await add('2')).toEqual({ software_id: provider.software_id, installed: true });
  const two = await installs();
  expect(two).toHaveLength(2);
  expect(two[0]).toEqual(provider);
  expect(two[1]).toMatchObject({
    software_id: provider.software_id, version: '2', inventory_source: 'manual', is_current: true,
  });
  expect(two[1].install_id).not.toBe(provider.install_id);
  const { client_id } = await trx('assets').where({ tenant, asset_id: assetId }).first('client_id');
  for (const page of [1, 'all']) {
    expect(await Reflect.apply(getClientSoftwareSummary, undefined, [user, { tenant }, { clientId: client_id, page }]))
      .toMatchObject({
        total: 1,
        rows: [{
          software_id: provider.software_id, title: title.name, versions: ['1', '2'],
          asset_count: 1, install_count: 2, assets: [{ asset_id: assetId }],
        }],
      });
  }

  for (const distinct of [{ ...title, publisher: 'Other Org' }, { ...title, name: 'Tool x64' }]) {
    const result = await add('1', distinct);
    expect(result).toEqual({ software_id: expect.any(String), installed: true });
    expect(result).not.toMatchObject({ software_id: provider.software_id });
  }
  expect(await catalog()).toHaveLength(3);
  // The exact display name still wins after the stripped key is in use.
  expect(await add('1')).toEqual({ software_id: provider.software_id, installed: false });

  await trx('software_catalog').where({ tenant, normalized_name: 'tool x64', publisher: title.publisher })
    .update({ name: title.name });
  const ambiguousCatalog = await catalog();
  const ambiguousInstalls = await installs();
  expect(await add('3')).toMatchObject({ actionError: 'Multiple catalog titles match this name and publisher' });
  expect(await catalog()).toEqual(ambiguousCatalog);
  expect(await installs()).toEqual(ambiguousInstalls);
});

it('keeps a punctuated manual title separate from an earlier unpunctuated NinjaOne title', async () => {
  const plain = { name: 'Tool x64', publisher: 'Example Org' };
  const punctuated = { ...plain, name: 'Tool (x64)' };
  const user = { user_id: 'fixture', user_type: 'internal' };
  const add = (title: typeof plain, version: string): ReturnType<typeof upsertAssetSoftwareEntry> =>
    Reflect.apply(upsertAssetSoftwareEntry, undefined, [user, { tenant }, assetId, { ...title, intent: 'add', version }]);

  await trx('software_catalog').where({ tenant, software_id: softwareId }).delete();
  upstream.fetchSoftware.mockResolvedValue([{ ...plain, version: '1' }]);
  expect(await ingestProvider('ninjaone')).toMatchObject({ success: true });
  const [provider] = await installs();
  expect(provider).toMatchObject({ version: '1', inventory_source: 'ninjaone' });

  const firstAdd = await add(punctuated, '1');
  const catalog = await trx('software_catalog').where({ tenant }).orderBy('normalized_name');
  expect(catalog).toMatchObject([
    { ...punctuated, normalized_name: 'tool (x64)' },
    { ...plain, normalized_name: 'tool x64', software_id: provider.software_id },
  ]);
  const punctuatedId = catalog[0].software_id;
  expect(punctuatedId).not.toBe(provider.software_id);
  expect(firstAdd).toEqual({ software_id: punctuatedId, installed: true });

  for (const [title, id] of [[punctuated, punctuatedId], [plain, provider.software_id]] as const) {
    expect(await add(title, '1')).toEqual({ software_id: id, installed: false });
    expect(await add(title, '2')).toEqual({ software_id: id, installed: true });
    expect(await add(title, '2')).toEqual({ software_id: id, installed: false });
  }

  const rows = await installs();
  expect(rows.filter(row => row.software_id === provider.software_id)).toMatchObject([
    provider, { version: '2', inventory_source: 'manual', is_current: true },
  ]);
  expect(rows.filter(row => row.software_id === punctuatedId)).toMatchObject([
    { version: '1', inventory_source: 'manual', is_current: true },
    { version: '2', inventory_source: 'manual', is_current: true },
  ]);
  expect(await trx('software_catalog').where({ tenant }).orderBy('normalized_name')).toEqual(catalog);
});

it.each(['tactical', 'manual'] as const)('rejects a plain-name Add when a %s title owns its only catalog key', async source => {
  const punctuated = { name: 'Tool (x64)', publisher: 'Example Org', version: '1' };
  const plain = { ...punctuated, name: 'Tool x64' };
  const user = { user_id: 'fixture', user_type: 'internal' };
  const add = (entry: typeof plain): ReturnType<typeof upsertAssetSoftwareEntry> =>
    Reflect.apply(upsertAssetSoftwareEntry, undefined, [user, { tenant }, assetId, { ...entry, intent: 'add' }]);

  await trx('software_catalog').where({ tenant, software_id: softwareId }).delete();
  if (source === 'tactical') {
    upstream.fetchSoftware.mockResolvedValue([punctuated]);
    expect(await ingestProvider('tactical')).toMatchObject({ success: true });
  } else {
    expect(await add(punctuated)).toMatchObject({ installed: true });
  }

  const snapshot = async () => ({
    catalog: await trx('software_catalog').where({ tenant }).orderBy('software_id'),
    installs: await installs().orderBy('install_id'),
    history: await trx('asset_history').where({ tenant, asset_id: assetId }).orderBy('history_id'),
    asset: await trx('assets').where({ tenant, asset_id: assetId }).first(),
  });
  const before = await snapshot();
  expect(before.catalog).toMatchObject([{
    name: punctuated.name, publisher: punctuated.publisher, normalized_name: 'tool x64',
  }]);
  const [original] = before.catalog;
  expect(before.installs).toMatchObject([{
    software_id: original.software_id, version: '1', is_current: true,
    inventory_source: source === 'tactical' ? 'tacticalrmm' : 'manual',
  }]);

  for (const version of ['1', '2']) {
    expect(await add({ ...plain, version })).toMatchObject({
      actionError: 'Software catalog key is already used by another title',
    });
    expect(await snapshot()).toEqual(before);
  }
  expect(await add(punctuated)).toEqual({ software_id: original.software_id, installed: false });
});

describe.each(['ninjaone', 'tactical'] as const)('%s software ingest', provider => {
  const ingest = () => ingestProvider(provider);
  const source = provider === 'tactical' ? 'tacticalrmm' : provider;

  describe('manual mutations after provider ingestion', () => {
    const user = { user_id: 'fixture', user_type: 'internal' };
    const title = { name: 'Example Runtime', publisher: 'Example Org' };
    // The auth mock exposes the authenticated callback signature.
    const upsert = (entry: Parameters<typeof upsertAssetSoftwareEntry>[1]): ReturnType<typeof upsertAssetSoftwareEntry> =>
      Reflect.apply(upsertAssetSoftwareEntry, undefined, [user, { tenant }, assetId, entry]);
    const add = (version: string) => upsert({ ...title, intent: 'add', version, install_path: '', architecture: '' });
    const edit = (installId: string, version: string) => upsert({ software_id: softwareId, install_id: installId, version });
    const history = () => trx('asset_history').where({ tenant, asset_id: assetId });
    const summary = async (): ReturnType<typeof getClientSoftwareSummary> => {
      const { client_id } = await trx('assets').where({ tenant, asset_id: assetId }).first('client_id');
      return Reflect.apply(getClientSoftwareSummary, undefined, [user, { tenant }, { clientId: client_id }]);
    };

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(snapshotAt(1));
      const one = corpus.find(row => row.provider === provider && row.device === 'windows-server' && row.sequence === 1)?.items?.[0];
      if (!one) throw new Error(`Missing version-only fixture for ${provider}`);
      const [legacy] = await installs();
      upstream.fetchSoftware.mockResolvedValue([one]);
      expect(await ingest()).toMatchObject({ success: true });
      expect(await installs()).toMatchObject([{
        software_id: softwareId, install_id: legacy.install_id, first_seen_at: legacy.first_seen_at,
        inventory_source: source, version: '1.0', install_path: null, architecture: null, is_current: true,
      }]);
      vi.setSystemTime(snapshotAt(2));
    });

    it('returns a duplicate Add without changing the provider installation or count', async () => {
      const before = await installs();
      const beforeHistory = await history();

      expect(await add(' 1.0 ')).toEqual({ software_id: softwareId, installed: false });
      expect(await installs()).toEqual(before);
      expect(await history()).toEqual(beforeHistory);
      expect(await summary()).toMatchObject({
        total: 1, rows: [{ software_id: softwareId, asset_count: 1, install_count: 1, versions: ['1.0'] }],
      });
    });

    it('rejects conflicting targeted Edits in both directions and preserves distinct installs', async () => {
      const [original] = await installs();
      expect(await add('2.0')).toEqual({ software_id: softwareId, installed: true });
      const before = await installs();
      expect(before).toHaveLength(2);
      const [providerRow, manual] = before;
      expect(providerRow).toEqual(original);
      expect(manual).toMatchObject({
        software_id: softwareId, inventory_source: 'manual', version: '2.0',
        install_path: null, architecture: null, is_current: true,
      });
      expect(manual.install_id).not.toBe(providerRow.install_id);
      const beforeHistory = await history();
      const conflict = { actionError: 'Another installation already has these identity fields' };

      expect(await edit(providerRow.install_id, '2.0')).toMatchObject(conflict);
      expect(await installs()).toEqual(before);
      expect(await history()).toEqual(beforeHistory);
      expect(await edit(manual.install_id, '1.0')).toMatchObject(conflict);
      expect(await installs()).toEqual(before);
      expect(await history()).toEqual(beforeHistory);

      vi.setSystemTime(snapshotAt(3));
      expect(await edit(manual.install_id, '3.0')).toEqual({ software_id: softwareId, installed: false });
      const [unchanged, edited] = await installs();
      expect(unchanged).toEqual(providerRow);
      expect(edited.install_key).not.toBe(manual.install_key);
      expect(edited).toEqual({
        ...manual, version: '3.0', install_key: edited.install_key, last_seen_at: snapshotAt(3),
        installation_write_toggle: !manual.installation_write_toggle,
      });
      expect(await history()).toEqual(beforeHistory);
      expect(await summary()).toMatchObject({
        total: 1, rows: [{ software_id: softwareId, asset_count: 1, install_count: 2, versions: ['1.0', '3.0'] }],
      });

      vi.setSystemTime(snapshotAt(4));
      expect(await edit(providerRow.install_id, '1.0')).toEqual({ software_id: softwareId, installed: false });
      const [selfEdited] = await installs();
      expect(selfEdited).toEqual({
        ...providerRow, last_seen_at: snapshotAt(4), installation_write_toggle: !providerRow.installation_write_toggle,
      });

      vi.setSystemTime(snapshotAt(5));
      const other = provider === 'ninjaone' ? 'tactical' : 'ninjaone';
      expect(await ingestProvider(other)).toMatchObject({ success: true });
      const switched = await installs();
      expect(switched).toHaveLength(3);
      const [otherRow] = switched.filter(row => row.is_current);
      expect(switched.filter(row => row.is_current)).toHaveLength(1);
      expect(otherRow).toMatchObject({
        software_id: softwareId, version: '1.0', inventory_source: other === 'tactical' ? 'tacticalrmm' : other,
      });
      expect(otherRow.install_id).not.toBe(providerRow.install_id);
      for (const row of [selfEdited, edited]) {
        expect(switched.find(sibling => sibling.install_id === row.install_id)).toEqual({
          ...row, is_current: false, uninstalled_at: snapshotAt(5), installation_write_toggle: !row.installation_write_toggle,
        });
      }

      vi.setSystemTime(snapshotAt(6));
      expect(await ingest()).toMatchObject({ success: true });
      const returned = await installs();
      expect(returned).toHaveLength(3);
      expect(returned.filter(row => row.is_current)).toMatchObject([{
        install_id: providerRow.install_id, inventory_source: source, install_key: providerRow.install_key,
        first_seen_at: providerRow.first_seen_at, last_installed_at: snapshotAt(6), uninstalled_at: null,
      }]);
      expect(returned.find(row => row.install_id === otherRow.install_id)).toMatchObject({
        is_current: false, install_key: otherRow.install_key, uninstalled_at: snapshotAt(6),
      });
    });
  });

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
    expect(await installs()).toEqual(first.map(row => ({
      ...row, last_seen_at: snapshotAt(1), installation_write_toggle: !row.installation_write_toggle,
    })));

    vi.setSystemTime(snapshotAt(2));
    upstream.fetchSoftware.mockResolvedValue([{}]);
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
  expect((await installs()).find(row => row.is_current)).toEqual({
    ...first, last_seen_at: snapshotAt(2), installation_write_toggle: !first.installation_write_toggle,
  });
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
  await trx('asset_software').where({ tenant, asset_id: assetId })
    .update({ install_path: '/conflicting/path', installation_write_toggle: trx.raw('NOT installation_write_toggle') });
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
    install_key: result === first ? expect.stringMatching(/^v1:[0-9a-f]{64}$/) : `legacy:${result.targetEntityId}`,
    version: '1.0',
    is_current: false,
  }))));
});

const currentVersions = async () => (await installs()).filter(row => row.is_current).map(row => row.version);
const namelessWarnings = (warn: { mock: { calls: unknown[][] } }) =>
  warn.mock.calls.filter(([message]) => String(message).includes('without a name'));

async function ingestOnce(provider: 'ninjaone' | 'tactical' | 'datto'): Promise<{ failed: number }> {
  if (provider === 'ninjaone') return { failed: (await syncSoftwareInventory(tenant, randomUUID())).assetsFailed };
  if (provider === 'datto') return { failed: (await runDattoRmmSoftwareIngest({ tenant, force: true })).items_failed! };
  return { failed: (await ingestProvider('tactical')).items_failed };
}

it.each(['ninjaone', 'tactical', 'datto'] as const)('leaves nameless programs out of a %s list and keeps the list when none is named', async provider => {
  const warn = vi.spyOn(logger, 'warn');
  upstream.fetchSoftware.mockResolvedValue([
    { name: 'Example Runtime', publisher: 'Example Org', version: '2.0' },
    { name: '', version: '7' }, { version: '8' }, { name: '   ', version: '9' },
  ]);
  expect(await ingestOnce(provider)).toEqual({ failed: 0 });
  expect(await currentVersions()).toEqual(['2.0']);
  expect((await installs()).map(row => row.version)).not.toEqual(expect.arrayContaining(['7', '8', '9']));
  expect(namelessWarnings(warn)).toEqual([[expect.any(String), { assetId, count: 3 }]]);

  const stored = await installs();
  upstream.fetchSoftware.mockResolvedValue([{ name: '' }, { version: '8' }]);
  expect(await ingestOnce(provider)).toEqual({ failed: 1 });
  expect(await installs()).toEqual(stored);

  upstream.fetchSoftware.mockResolvedValue([]);
  expect(await ingestOnce(provider)).toEqual({ failed: 0 });
  expect(await currentVersions()).toEqual([]);
});

it('reads flat Tactical rows as one program each and rejects a row that has no name field', async () => {
  const warn = vi.spyOn(logger, 'warn');
  upstream.tacticalRows = [{ agent: 7, name: 'Example Runtime', version: '2.0' }, { agent: 7, name: '', version: '9' }];
  expect(await ingestOnce('tactical')).toEqual({ failed: 0 });
  expect(await currentVersions()).toContain('2.0');
  expect(namelessWarnings(warn)).toEqual([[expect.any(String), { assetId, count: 1 }]]);

  const stored = await installs();
  upstream.tacticalRows = [{ agent: 7, name: 'Example Runtime', version: '3.0' }, { agent: 7 }];
  expect(await ingestOnce('tactical')).toEqual({ failed: 1 });
  expect(await installs()).toEqual(stored);
});

describe('blank RMM version preservation', () => {
  const title = { name: 'Example Runtime', publisher: 'Example Org' };

  it('preserves stored version on blank/null/whitespace RMM reports without NinjaOne history churn', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(snapshotAt(1));
    upstream.fetchSoftware.mockResolvedValue([{ ...title, version: '1.0' }]);
    expect(await syncSoftwareInventory(tenant, randomUUID(), { trackChanges: true })).toMatchObject({
      success: true, softwareInstalled: 0, softwareUninstalled: 0,
    });
    const [initial] = await installs();
    expect(initial).toMatchObject({
      inventory_source: 'ninjaone', version: '1.0', is_current: true, first_seen_at: firstSeen,
    });
    const historyBefore = await trx('asset_history').where({ tenant, asset_id: assetId });

    for (const [minute, blankVersion] of [[2, null], [3, ''], [4, '   ']] as const) {
      vi.setSystemTime(snapshotAt(minute));
      upstream.fetchSoftware.mockResolvedValue([{ ...title, version: blankVersion }]);
      expect(await syncSoftwareInventory(tenant, randomUUID(), { trackChanges: true })).toMatchObject({
        success: true, softwareInstalled: 0, softwareUninstalled: 0,
      });
      const rows = await installs();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        install_id: initial.install_id,
        install_key: initial.install_key,
        inventory_source: 'ninjaone',
        version: '1.0',
        first_seen_at: firstSeen,
        last_seen_at: snapshotAt(minute),
        is_current: true,
        uninstalled_at: null,
      });
    }
    expect(await trx('asset_history').where({ tenant, asset_id: assetId })).toEqual(historyBefore);

    // Cross-provider isolation: a different provider reporting a blank version does not steal install_id.
    const crossProvider = await syncAssetSoftwareList(trx, tenant, assetId, [{ ...title, version: null }], snapshotAt(5), {
      source: 'tacticalrmm',
    });
    expect(crossProvider).toMatchObject({ installed: 1, uninstalled: 1, total_current: 1 });
    const afterSwitch = await installs();
    const current = afterSwitch.find(row => row.is_current);
    expect(current).toMatchObject({ inventory_source: 'tacticalrmm', version: null, is_current: true });
    expect(current.install_id).not.toBe(initial.install_id);
  });

  it('preserves a single current migrated/unbound installation version on blank RMM version', async () => {
    const [legacy] = await installs();
    expect(legacy).toMatchObject({ install_key: 'legacy', inventory_source: null, version: '1.0', is_current: true });

    const stats = await syncAssetSoftwareList(trx, tenant, assetId, [{ ...title, version: null }], snapshotAt(1), {
      source: 'tacticalrmm',
    });
    expect(stats).toMatchObject({ applied: true, installed: 0, uninstalled: 0, total_current: 1 });
    const rows = await installs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      install_id: legacy.install_id,
      inventory_source: 'tacticalrmm',
      version: '1.0',
      first_seen_at: firstSeen,
      last_seen_at: snapshotAt(1),
      is_current: true,
      uninstalled_at: null,
    });
  });

  it('scopes blank-version preservation by remaining identity criteria (install_path and architecture)', async () => {
    await syncAssetSoftwareList(trx, tenant, assetId, [
      { ...title, version: '1.0', installPath: '/opt/a', architecture: 'x64' },
      { ...title, version: '2.0', installPath: '/opt/b', architecture: 'x64' },
    ], snapshotAt(1), { source: 'ninjaone' });
    const before = (await installs()).filter(row => row.is_current);
    const copyA = before.find(row => row.install_path === '/opt/a')!;
    const copyB = before.find(row => row.install_path === '/opt/b')!;

    // Blank version carrying /opt/a unambiguously preserves copyA's 1.0 while leaving copyB intact.
    const preserved = await syncAssetSoftwareList(trx, tenant, assetId, [
      { ...title, version: null, installPath: '/opt/a', architecture: 'x64' },
      { ...title, version: '2.0', installPath: '/opt/b', architecture: 'x64' },
    ], snapshotAt(2), { source: 'ninjaone' });
    expect(preserved).toMatchObject({ installed: 0, uninstalled: 0, total_current: 2 });
    const currentAfterPreserve = (await installs()).filter(row => row.is_current);
    expect(currentAfterPreserve.find(row => row.install_path === '/opt/a')).toMatchObject({
      install_id: copyA.install_id, version: '1.0', last_seen_at: snapshotAt(2), is_current: true,
    });
    expect(currentAfterPreserve.find(row => row.install_path === '/opt/b')).toMatchObject({
      install_id: copyB.install_id, version: '2.0', last_seen_at: snapshotAt(2), is_current: true,
    });

    // Blank version with a different path does not match either existing row.
    const differentPath = await syncAssetSoftwareList(trx, tenant, assetId, [
      { ...title, version: null, installPath: '/opt/c', architecture: 'x64' },
    ], snapshotAt(3), { source: 'ninjaone' });
    expect(differentPath).toMatchObject({ installed: 1, uninstalled: 2, total_current: 1 });
    const currentAfterDiff = (await installs()).filter(row => row.is_current);
    expect(currentAfterDiff).toMatchObject([{
      version: null, install_path: '/opt/c', architecture: 'x64', is_current: true,
    }]);
    expect([copyA.install_id, copyB.install_id]).not.toContain(currentAfterDiff[0].install_id);
  });

  it('does not collapse or guess a version when multiple current installs share remaining identity criteria', async () => {
    await syncAssetSoftwareList(trx, tenant, assetId, [
      { ...title, version: '1.0' },
      { ...title, version: '2.0' },
    ], snapshotAt(1), { source: 'ninjaone' });
    const beforeCurrent = (await installs()).filter(row => row.is_current);
    expect(beforeCurrent.map(row => row.version)).toEqual(['1.0', '2.0']);

    const stats = await syncAssetSoftwareList(trx, tenant, assetId, [
      { ...title, version: null },
    ], snapshotAt(2), { source: 'ninjaone' });
    expect(stats).toMatchObject({ installed: 1, uninstalled: 2, total_current: 1 });
    const rows = await installs();
    expect(rows.filter(row => row.is_current)).toMatchObject([{ version: null, is_current: true }]);
    for (const prev of beforeCurrent) {
      expect(rows.find(row => row.install_id === prev.install_id)).toMatchObject({ is_current: false, version: prev.version });
    }
  });

  it.each([false, true])('keeps versioned and blank-version siblings independent of order (reversed: %s)', async reversed => {
    await syncAssetSoftwareList(trx, tenant, assetId, [{ ...title, version: '1.0' }], snapshotAt(1), { source: 'datto' });
    const [existingOne] = (await installs()).filter(row => row.is_current);

    const snapshot = reversed
      ? [{ ...title, version: null }, { ...title, version: '1.0' }]
      : [{ ...title, version: '1.0' }, { ...title, version: null }];
    const stats = await syncAssetSoftwareList(trx, tenant, assetId, snapshot, snapshotAt(2), { source: 'datto' });
    expect(stats).toMatchObject({ installed: 1, uninstalled: 0, total_current: 2 });
    const current = (await installs()).filter(row => row.is_current);
    expect(current.map(row => row.version)).toEqual(['1.0', null]);
    expect(current.find(row => row.version === '1.0')?.install_id).toBe(existingOne.install_id);
    expect(current.find(row => row.version === null)?.install_id).not.toBe(existingOne.install_id);
  });

  it('does not let an inactive null-version row preempt preserving a unique current versioned row', async () => {
    // Seed both 1.0 and null, then remove null so it becomes historical/inactive while 1.0 stays current.
    await syncAssetSoftwareList(trx, tenant, assetId, [
      { ...title, version: '1.0' },
      { ...title, version: null },
    ], snapshotAt(1), { source: 'ninjaone' });
    await syncAssetSoftwareList(trx, tenant, assetId, [
      { ...title, version: '1.0' },
    ], snapshotAt(2), { source: 'ninjaone' });
    const before = await installs();
    const currentVersioned = before.find(row => row.version === '1.0' && row.is_current)!;
    const inactiveNull = before.find(row => row.version === null && !row.is_current)!;
    expect(currentVersioned).toBeDefined();
    expect(inactiveNull).toBeDefined();

    // Now provider reports only blank version: must preserve 1.0 rather than reactivating inactive null.
    const stats = await syncAssetSoftwareList(trx, tenant, assetId, [
      { ...title, version: null },
    ], snapshotAt(3), { source: 'ninjaone' });
    expect(stats).toMatchObject({ installed: 0, uninstalled: 0, total_current: 1 });
    const after = await installs();
    expect(after.find(row => row.install_id === currentVersioned.install_id)).toMatchObject({
      version: '1.0', is_current: true, last_seen_at: snapshotAt(3),
    });
    expect(after.find(row => row.install_id === inactiveNull.install_id)).toMatchObject({
      version: null, is_current: false,
    });
  });
});

it('ignores unmapped Tactical RMM agents without creating catalog or installation rows', async () => {
  upstream.tacticalAgents = [
    { id: 7, agent_id: 'example-device' },
    { id: 99, agent_id: 'unmapped-device' },
  ];
  upstream.tacticalRows = [
    { agent: 7, software: [{ name: 'Mapped Utility', version: '1.0', publisher: 'Mapped Org' }] },
    { agent: 99, software: [{ name: 'Unmapped PK Tool', version: '2.0', publisher: 'Ghost Org' }] },
    { agent_id: 'unmapped-direct-agent', software: [{ name: 'Unmapped Direct Tool', version: '3.0', publisher: 'Ghost Org' }] },
    { agent: 888, software: [{ name: 'Unmapped Unknown PK Tool', version: '4.0', publisher: 'Ghost Org' }] },
  ];
  const ingest = () => (ingestTacticalRmmSoftwareInventory as any)({ user_id: 'fixture' }, { tenant });
  expect(await ingest()).toMatchObject({
    success: true, items_processed: 1, items_created: 1, items_updated: 1, items_failed: 0,
  });

  const catalogNames = (await trx('software_catalog').where({ tenant }).select('name')).map(row => row.name);
  expect(catalogNames).toContain('Mapped Utility');
  expect(catalogNames).not.toEqual(expect.arrayContaining([
    'Unmapped PK Tool', 'Unmapped Direct Tool', 'Unmapped Unknown PK Tool',
  ]));

  const currentDetails = await trx('v_asset_software_details')
    .where({ tenant, is_current: true })
    .select('asset_id', 'software_name', 'version');
  expect(currentDetails).toEqual([{ asset_id: assetId, software_name: 'Mapped Utility', version: '1.0' }]);
});

it('deduplicates catalog entries whose titles differ only in case and whitespace', async () => {
  const publisher = 'Google LLC';
  await syncAssetSoftwareList(trx, tenant, assetId, [
    { name: 'Google Chrome', publisher, version: '120.0' },
    { name: '  google   chrome  ', publisher, version: '121.0' },
    { name: 'GOOGLE CHROME', publisher, version: '122.0' },
  ], snapshotAt(1), { source: 'tacticalrmm' });

  const catalogAfterBatch = await trx('software_catalog').where({ tenant, publisher });
  expect(catalogAfterBatch).toHaveLength(1);
  const chromeId = catalogAfterBatch[0].software_id;

  const firstInstalls = (await installs()).filter(row => row.is_current);
  expect(firstInstalls).toHaveLength(3);
  expect(new Set(firstInstalls.map(row => row.software_id))).toEqual(new Set([chromeId]));

  // Subsequent sync with another case/spacing variant reuses the same catalog entry.
  await syncAssetSoftwareList(trx, tenant, assetId, [
    { name: '  GoOgLe    ChRoMe ', publisher, version: '123.0' },
  ], snapshotAt(2), { source: 'tacticalrmm' });
  expect(await trx('software_catalog').where({ tenant, publisher })).toHaveLength(1);
  expect((await installs()).filter(row => row.is_current)).toMatchObject([
    { software_id: chromeId, version: '123.0', is_current: true },
  ]);
});

describe('between the migration and the operator switch', () => {
  const user = { user_id: 'fixture', user_type: 'internal' };
  const act = (action: unknown, ...args: unknown[]) => Reflect.apply(action as Function, undefined, [user, { tenant }, ...args]);

  // Only the schema owner can put the staging constraint back. Each case rolls it back with its data.
  beforeAll(async () => {
    await db?.destroy();
    db = knex({ client: 'pg', connection: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: process.env.DB_PASSWORD_ADMIN,
      database: process.env.DB_NAME_SERVER || process.env.TEST_DB_NAME,
    }, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    await trx.raw(`ALTER TABLE asset_software ADD CONSTRAINT asset_software_legacy_writers_check
      CHECK (install_key = 'legacy' AND NOT installation_write_toggle AND inventory_source IS NULL) NOT VALID`);
  });

  /** A refused write aborts its transaction, so each one runs on a savepoint of its own. */
  async function isolated<T>(work: () => Promise<T>): Promise<T> {
    const outer = trx;
    const savepoint = await outer.transaction();
    trx = savepoint;
    try {
      return await work();
    } finally {
      trx = outer;
      await savepoint.rollback();
    }
  }

  it.each([
    ['add', () => act(upsertAssetSoftwareEntry, assetId, { intent: 'add', name: 'Another Tool', version: '1' })],
    ['edit', async () => act(upsertAssetSoftwareEntry, assetId, { software_id: softwareId, install_id: (await installs())[0].install_id, version: '9' })],
    ['remove', async () => act(markAssetSoftwareUninstalled, assetId, softwareId, (await installs())[0].install_id)],
    ['replace', () => act(replaceAssetSoftware, assetId, [{ name: 'Another Tool', version: '1' }])],
  ] as const)('answers a manual %s with the pause message', async (_change, change) => {
    expect(await isolated(() => change())).toMatchObject({
      actionError: PAUSED, messageKey: 'msp/assets:errors.asset.softwareChangesPaused',
    });
  });

  it('answers each provider ingest with the pause message', async () => {
    upstream.fetchSoftware.mockResolvedValue([{ name: 'Example Runtime', version: '2.0' }]);

    const ninja = await isolated(() => syncSoftwareInventory(tenant, randomUUID()));
    expect(ninja).toMatchObject({ assetsFailed: 1, errors: [expect.stringContaining(PAUSED)] });
    expect(await isolated(() => syncDeviceSoftware(tenant, assetId))).toEqual({ success: false, error: PAUSED });
    for (const ingest of [ingestTacticalRmmSoftwareInventory, ingestDattoRmmSoftwareInventory]) {
      expect(await isolated(() => act(ingest, { force: true }))).toMatchObject({
        success: false, error: PAUSED, messageKey: 'msp/assets:errors.asset.softwareChangesPaused',
      });
    }
  });

  it('leaves other check violations alone', () => {
    const other = Object.assign(new Error('other'), { code: '23514', constraint: 'asset_software_other_check' });
    expect(asSoftwareWriteError(other)).toBe(other);
    const sharded = Object.assign(new Error('shard'), { code: '23514', constraint: 'asset_software_legacy_writers_check_102008' });
    expect(asSoftwareWriteError(sharded)).toMatchObject({ name: 'SoftwareChangesPausedError', message: PAUSED });
  });
});
