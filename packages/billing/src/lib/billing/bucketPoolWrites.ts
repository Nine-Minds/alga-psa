import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import type { BucketPoolInput, BucketPoolMemberInput } from '../../actions/bucketPoolActions';
import { assertContractLineHasNoPrepaidBlock } from '../../services/prepaidBlockConfigService';

/**
 * Create a bucket pool inside an existing transaction (used by the wizard's
 * submission path and other transaction-aware writers).
 *
 * @returns the created pool's bucket_id
 */
export async function createBucketPoolInTransaction(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  pool: BucketPoolInput,
  members: BucketPoolMemberInput[],
): Promise<string> {
  const coversAllServices = pool.covers_all_services ?? false;
  if (!coversAllServices && members.length === 0) {
    throw new Error('Cannot create a member-scoped bucket pool without at least one service.');
  }

  const bucketId = pool.bucket_id ?? uuidv4();
  await insertBucketPool(trx, tenant, contractLineId, bucketId, pool, coversAllServices);

  for (const member of members) {
    await insertBucketPoolMember(trx, tenant, contractLineId, bucketId, member);
  }

  return bucketId;
}

async function insertBucketPool(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  bucketId: string,
  pool: BucketPoolInput,
  coversAllServices: boolean,
): Promise<void> {
  // A Prepaid Block line carries no bucket pools (plan D1).
  await assertContractLineHasNoPrepaidBlock(trx, tenant, contractLineId);
  const db = tenantDb(trx, tenant);

  // At most one catch-all per line is enforced by the schema; surface a clear
  // message here too.
  if (coversAllServices) {
    const existingCatchAll = await db.table('contract_line_buckets')
      .where({ tenant, contract_line_id: contractLineId, covers_all_services: true })
      .first('bucket_id');
    if (existingCatchAll && existingCatchAll.bucket_id !== bucketId) {
      throw new Error('Cannot create a second catch-all bucket pool for this line.');
    }
  }

  await db.table('contract_line_buckets').insert({
    tenant,
    bucket_id: bucketId,
    contract_line_id: contractLineId,
    bucket_name: pool.bucket_name ?? null,
    total_minutes: Math.max(0, Math.round(pool.total_minutes)),
    overage_rate: Math.max(0, Math.round(pool.overage_rate)),
    allow_rollover: pool.allow_rollover,
    billing_period: pool.billing_period ?? 'monthly',
    after_hours_multiplier: pool.after_hours_multiplier ?? null,
    business_hours_schedule_id: pool.business_hours_schedule_id ?? null,
    covers_all_services: coversAllServices,
  });
}

export async function insertBucketPoolMember(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  bucketId: string,
  member: BucketPoolMemberInput,
): Promise<void> {
  await assertContractLineHasNoPrepaidBlock(trx, tenant, contractLineId);
  const db = tenantDb(trx, tenant);

  // One bucket per (line, service) is enforced by the schema; surface a clear
  // message here too.
  const existingMember = await db.table('contract_line_bucket_services')
    .where({ tenant, contract_line_id: contractLineId, service_id: member.service_id })
    .first('bucket_id');
  if (existingMember && existingMember.bucket_id !== bucketId) {
    throw new Error(`Cannot attach service to this pool: it already belongs to another pool on this line.`);
  }

  await db.table('contract_line_bucket_services')
    .insert({
      tenant,
      bucket_id: bucketId,
      service_id: member.service_id,
      contract_line_id: contractLineId,
      burn_multiplier: member.burn_multiplier > 0 ? member.burn_multiplier : 1,
    })
    .onConflict(['tenant', 'bucket_id', 'service_id'])
    .merge({ burn_multiplier: member.burn_multiplier > 0 ? member.burn_multiplier : 1 });
}
