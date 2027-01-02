// Rows the upgrade-order gate writes between the baseline schema and the PR
// migrations, so a migration that depends on the table being empty is tested
// against an install that already has data.

const TENANT = '0a7a0000-0000-4000-8000-000000000001';
const CLIENT = '0a7a0000-0000-4000-8000-000000000002';
const ASSET = '0a7a0000-0000-4000-8000-000000000003';
const SOFTWARE = '0a7a0000-0000-4000-8000-000000000004';

// 20270101000000_preserve_software_installations switches keys by itself when
// asset_software is empty. One installation keeps it on the staged path.
// Once that migration is in the baseline, asset_software has NOT NULL
// install_key with no default after auto-cutover; supplying install_key: 'legacy'
// satisfies both staged (asset_software_legacy_writers_check) and post-cutover schemas.
export async function seedExistingSoftwareInstall(db) {
  await db.transaction(async trx => {
    const hasInstallKey = await trx.schema.hasColumn('asset_software', 'install_key');
    await trx('tenants').insert({
      tenant: TENANT, client_name: 'Upgrade fixture', email: 'upgrade-fixture@example.invalid', product_code: 'psa',
    });
    await trx('clients').insert({ tenant: TENANT, client_id: CLIENT, client_name: 'Upgrade fixture' });
    await trx('assets').insert({
      tenant: TENANT, asset_id: ASSET, client_id: CLIENT, asset_tag: 'UPGRADE-1',
      name: 'Upgrade fixture workstation', status: 'active', asset_type: 'workstation',
    });
    await trx('software_catalog').insert({
      tenant: TENANT, software_id: SOFTWARE, name: 'Upgrade Fixture Tool', normalized_name: 'upgrade fixture tool',
    });
    await trx('asset_software').insert({
      tenant: TENANT,
      asset_id: ASSET,
      software_id: SOFTWARE,
      version: '1.0',
      ...(hasInstallKey ? { install_key: 'legacy' } : {}),
    });
  });
}
