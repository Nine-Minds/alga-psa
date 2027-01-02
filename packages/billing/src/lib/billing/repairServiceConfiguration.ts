import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { lockTenantBilling } from './billingMutationLock';
import { isSupportedServiceConfigurationType } from './chargeResolution/registry';

const detailTables = [
  ['Fixed', 'contract_line_service_fixed_config'],
  ['Hourly', 'contract_line_service_hourly_configs'],
  ['Hourly', 'contract_line_service_hourly_config'],
  ['Usage', 'contract_line_service_usage_config'],
  ['Bucket', 'contract_line_service_bucket_config'],
] as const;

/** Repair only the discriminator, preserving the configuration ID and its terms. */
export async function repairServiceConfigurationInTransaction(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  configId: string,
): Promise<boolean> {
  await lockTenantBilling(trx, tenant);
  const db = tenantDb(trx, tenant);
  const where = { contract_line_id: contractLineId, config_id: configId };
  const config = await db.table('contract_line_service_configuration').where(where).forUpdate().first();
  if (!config || isSupportedServiceConfigurationType(config.configuration_type)) return false;

  const types = new Set<string>();
  for (const [type, table] of detailTables) {
    if (await db.table(table).where({ config_id: configId }).first('config_id')) {
      types.add(type);
    }
  }
  if (types.size !== 1) return false;
  const [configurationType] = types;
  if (configurationType === 'Bucket') {
    // The legacy Bucket detail alone cannot establish which live pool bills it.
    const pool = await db.table('contract_line_buckets')
      .where({ contract_line_id: contractLineId, bucket_id: configId })
      .first('bucket_id');
    if (!pool) return false;
  }

  const sibling = await db.table('contract_line_service_configuration')
    .where({
      contract_line_id: contractLineId,
      service_id: config.service_id,
      configuration_type: configurationType,
    })
    .first('config_id');
  if (sibling) return false;

  await db.table('contract_line_service_configuration').where(where).update({
    configuration_type: configurationType,
    updated_at: trx.fn.now(),
  });
  return true;
}
