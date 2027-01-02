import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { assertServiceEligibleForContractLine, resolveContractLineServiceConfig } from './contractLineServiceConfigPolicy';

/** Complete a copied or implicitly attached membership in its writer's transaction. */
export async function ensureContractLineServiceConfiguration(
  trx: Knex | Knex.Transaction,
  tenant: string,
  contractLineId: string,
  serviceId: string,
  hourlyOverride?: number | null,
): Promise<string> {
  const db = tenantDb(trx, tenant);
  const identity = { contract_line_id: contractLineId, service_id: serviceId };
  const existing = await db.table('contract_line_service_configuration').where(identity).first('config_id');
  if (existing) return existing.config_id;

  const [line, service] = await Promise.all([
    db.table('contract_lines').where({ contract_line_id: contractLineId }).first(),
    db.table('service_catalog').where({ service_id: serviceId }).first(),
  ]);
  if (!line || !service) throw new Error('The contract line or catalog service no longer exists.');
  // Existing copied membership can reference an inactive service. Its item kind
  // still has to be compatible with the target line.
  assertServiceEligibleForContractLine({ item_kind: service.item_kind }, line.contract_line_type);
  const { configurationType } = resolveContractLineServiceConfig(
    line.contract_line_type, undefined, service, { hourly_rate: hourlyOverride }, 'catalog',
  );
  let usagePoolOnly = false;
  if (configurationType === 'Usage') {
    const pools = db.table('contract_line_buckets as pool');
    db.tenantJoin(pools, 'contract_line_bucket_services as member', 'pool.bucket_id', 'member.bucket_id', {
      type: 'left',
      on(join) {
        join.andOn('pool.contract_line_id', '=', 'member.contract_line_id');
      },
    });
    usagePoolOnly = Boolean(await pools.where('pool.contract_line_id', contractLineId)
      .where(function () {
        this.where('pool.covers_all_services', true).orWhere('member.service_id', serviceId);
      }).first('pool.bucket_id'));
  }
  const [{ config_id }] = await db.table('contract_line_service_configuration')
    .insert({
      tenant, ...identity, configuration_type: configurationType,
      ...(usagePoolOnly ? { usage_pool_only: true } : {}),
      // Legacy Bucket terms belong to the existing line pools.
      ...(configurationType === 'Bucket' ? { bucket_membership_only: true } : {}),
    })
    .returning<{ config_id: string }[]>('config_id');

  if (configurationType === 'Hourly') {
    // Preserve the fallback terms of membership-only hourly services.
    await db.table('contract_line_service_hourly_configs').insert({
      tenant, config_id, hourly_rate: hourlyOverride ?? null, hourly_rate_explicit_zero: hourlyOverride === 0, minimum_billable_time: 0, round_up_to_nearest: 0,
    });
  } else if (configurationType === 'Fixed') {
    await db.table('contract_line_service_fixed_config').insert({ tenant, config_id, pricing_basis: 'bundle' });
  } else if (configurationType === 'Usage') {
    await db.table('contract_line_service_usage_config').insert({ tenant, config_id });
  }
  return config_id;
}

/** Complete a legacy Bucket template member in the caller's billing transaction. */
export async function ensureTemplateBucketMembershipConfiguration(
  trx: Knex | Knex.Transaction,
  tenant: string,
  templateLineId: string,
  serviceId: string,
): Promise<string> {
  const identity = { template_line_id: templateLineId, service_id: serviceId };
  const configurations = () => tenantDb(trx, tenant).table('contract_template_line_service_configuration');
  const existing = await configurations().where(identity).first('config_id');
  if (existing) return existing.config_id;
  const [{ config_id }] = await configurations()
    .insert({ tenant, ...identity, configuration_type: 'Bucket', bucket_membership_only: true })
    .returning<{ config_id: string }[]>('config_id');
  return config_id;
}
