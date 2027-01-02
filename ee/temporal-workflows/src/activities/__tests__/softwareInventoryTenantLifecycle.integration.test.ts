import { randomUUID } from 'node:crypto';
import { afterAll, expect, it, vi } from 'vitest';
import { destroyAdminConnection, getAdminConnection } from '@alga-psa/db/admin';
import { syncAssetSoftwareList } from '@alga-psa/shared/rmm/softwareInventory';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import { exportTenantData as exportFromServer } from '@ee/lib/tenant-management/tenant-export';
import { exportTenantData as exportFromTemporal } from '../tenant-export-activities';
import { deleteTenantData } from '../tenant-deletion-activities';

vi.mock('@temporalio/activity', () => ({
  Context: { current: () => ({ log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }) },
}));
const upload = vi.hoisted(() => vi.fn());
vi.mock('@ee/lib/storage/s3-client', () => ({ getBucket: () => 'fixture-bucket', putObject: upload }));
vi.mock('@ee/lib/storage/s3-client.js', () => ({ getBucket: () => 'fixture-bucket', putObject: upload }));

afterAll(async () => { await destroyAdminConnection(); });

it('exports current and inactive installs through both exporters and deletes only the requested tenant', async () => {
  const db = await getAdminConnection();
  const tenant = randomUUID();
  const otherTenant = randomUUID();
  const assetId = randomUUID();
  const title = { name: 'Example Runtime', publisher: 'Example Org' };
  const installs = (owner: string) => db('asset_software').where({ tenant: owner, asset_id: assetId }).orderBy('version');

  try {
    const { softwareId, installations } = await db.transaction(async trx => {
      for (const owner of [tenant, otherTenant]) {
        const clientId = randomUUID();
        await trx('tenants').insert({ tenant: owner, client_name: 'Software fixture', email: `${owner}@example.invalid`, product_code: 'psa' });
        await trx('clients').insert({ tenant: owner, client_id: clientId, client_name: 'Software fixture' });
        await insertTestAssets(trx, {
          tenant: owner, asset_id: assetId, client_id: clientId, name: 'Fixture workstation',
          asset_type: 'workstation', asset_tag: 'Software-01', status: 'active',
        });
      }
      const current = { ...title, version: '2.0', architecture: 'arm64' };
      await syncAssetSoftwareList(trx, tenant, assetId, [{ ...title, version: '1.0', architecture: 'amd64' }, current],
        new Date('2026-01-01T00:00:00Z'));
      await syncAssetSoftwareList(trx, tenant, assetId, [current], new Date('2026-01-02T00:00:00Z'));
      const installations = await trx('asset_software').where({ tenant, asset_id: assetId }).orderBy('version');
      const softwareId = installations[0].software_id;
      const catalog = await trx('software_catalog').where({ tenant, software_id: softwareId }).first();
      await trx('software_catalog').insert({ ...catalog, tenant: otherTenant });
      await trx('asset_software').insert({ ...installations[0], tenant: otherTenant });
      return { softwareId, installations };
    });

    expect(installations.map(row => row.is_current)).toEqual([false, true]);
    const neighbor = await installs(otherTenant);
    expect(neighbor).toHaveLength(1);
    for (const exportTenant of [exportFromServer, exportFromTemporal]) {
      upload.mockClear();
      expect(await exportTenant({ tenantId: tenant, requestedBy: randomUUID() })).toMatchObject({ success: true });
      expect(upload).toHaveBeenCalledOnce();
      const [, bytes] = upload.mock.lastCall!;
      const { tables } = JSON.parse(Buffer.from(bytes).toString());
      expect(tables.software_catalog).toMatchObject([{ tenant, software_id: softwareId }]);
      expect(tables.asset_software).toHaveLength(2);
      expect(tables.asset_software).toEqual(expect.arrayContaining(installations.map(row => expect.objectContaining({
        tenant, install_id: row.install_id, is_current: row.is_current, install_key: row.install_key, architecture: row.architecture,
      }))));
    }
    const result = await deleteTenantData(tenant, randomUUID());
    expect(result.success, JSON.stringify(result.tableErrors ?? result.error)).toBe(true);
    expect(await installs(tenant)).toEqual([]);
    expect(await db('software_catalog').where({ tenant, software_id: softwareId })).toEqual([]);
    expect(await installs(otherTenant)).toEqual(neighbor);
  } finally {
    for (const owner of [tenant, otherTenant]) {
      if (await db('tenants').where({ tenant: owner }).first()) await deleteTenantData(owner, randomUUID());
    }
  }
}, 60_000);
