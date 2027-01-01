import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { v4 as uuidv4 } from 'uuid';
import { assertBundledServiceRatesAreBilled } from '@alga-psa/shared/billingClients/bundledServiceRateRule';
import type { BucketOverlayInput } from '../../actions/bucketOverlayActions';
import { assertContractLineHasNoPrepaidBlock } from '../../services/prepaidBlockConfigService';
import { authorizeConfigurationUpsert, findLiveBucketOverlayMember } from './contractLineMembership';

export async function upsertBucketOverlayInTransaction(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  contractLineId: string,
  serviceId: string,
  overlay: BucketOverlayInput,
  quantity?: number | null,
  customRate?: number | null
): Promise<string> {
  await authorizeConfigurationUpsert(trx, tenant, user, contractLineId, {
    serviceId,
    bucketOverlay: true,
    mergeLiveMembership: true,
  });
  return writeBucketOverlayInTransaction(trx, tenant, contractLineId, serviceId, overlay, quantity, customRate);
}

/** Write the overlay after its caller authorizes the configuration and any membership merge under lock. */
export async function writeBucketOverlayInTransaction(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  serviceId: string,
  overlay: BucketOverlayInput,
  quantity?: number | null,
  customRate?: number | null,
  mode: 'membership' | 'configuration' = 'membership',
): Promise<string> {
  if (overlay.total_minutes == null || overlay.overage_rate == null) {
    throw new Error('Cannot upsert bucket overlay without total_minutes and overage_rate.');
  }

  const normalizedTotal = Math.max(0, Math.round(overlay.total_minutes));
  const normalizedOverage = Math.max(0, Math.round(overlay.overage_rate));
  const billingPeriod = overlay.billing_period ?? 'monthly';

  const db = tenantDb(trx, tenant);

  // Refusal path: if this service already belongs to a multi-member pool,
  // writing an overlay here would silently split the pool.
  const member = await findLiveBucketOverlayMember(trx, tenant, contractLineId, serviceId);

  if (member?.bucket_id) {
    const memberCountRow = await db.table('contract_line_bucket_services')
      .where({ tenant, bucket_id: member.bucket_id })
      .count<{ count: string }>('* as count')
      .first();
    const memberCount = Number(memberCountRow?.count ?? 0);
    if (memberCount > 1) {
      throw new Error('Cannot edit bucket overlay: this service is part of a shared bucket pool with other services. Edit the pool instead.');
    }

    // Single-member pool: update its totals.
    await db.table('contract_line_buckets')
      .where({ tenant, bucket_id: member.bucket_id })
      .update({
        total_minutes: normalizedTotal,
        overage_rate: normalizedOverage,
        allow_rollover: overlay.allow_rollover ?? false,
        billing_period: billingPeriod,
        updated_at: trx.fn.now(),
      });
    return member.bucket_id;
  }

  // No pool yet: create a member-scoped single-member 1x pool. A Prepaid Block
  // line carries no bucket pools (plan D1).
  await assertContractLineHasNoPrepaidBlock(trx, tenant, contractLineId);
  const bucketId = uuidv4();
  await db.table('contract_line_buckets').insert({
    tenant,
    bucket_id: bucketId,
    contract_line_id: contractLineId,
    bucket_name: null,
    total_minutes: normalizedTotal,
    overage_rate: normalizedOverage,
    allow_rollover: overlay.allow_rollover ?? false,
    billing_period: billingPeriod,
    after_hours_multiplier: null,
    business_hours_schedule_id: null,
    covers_all_services: false,
  });
  await db.table('contract_line_bucket_services').insert({
    tenant,
    bucket_id: bucketId,
    service_id: serviceId,
    contract_line_id: contractLineId,
    burn_multiplier: 1,
  });

  // Keep the legacy service record in sync so hourly/usage configs on the
  // (line, service) pair keep their quantity/custom_rate.
  const storedService = await db.table('contract_line_services')
    .where({ contract_line_id: contractLineId, service_id: serviceId })
    .first('custom_rate');
  const membership = db.table('contract_line_services')
    .insert({
      tenant,
      contract_line_id: contractLineId,
      service_id: serviceId,
      quantity: quantity ?? null,
      custom_rate: customRate ?? null,
    })
    .onConflict(['tenant', 'contract_line_id', 'service_id']);
  if (mode === 'configuration') {
    await membership.ignore();
  } else {
    await membership.merge({ quantity: quantity ?? null, custom_rate: customRate ?? null });
  }
  if (customRate != null && (storedService?.custom_rate == null || Number(storedService.custom_rate) !== Number(customRate))) {
    await assertBundledServiceRatesAreBilled(trx, tenant, contractLineId, [serviceId]);
  }

  return bucketId;
}

export async function deleteBucketOverlayInTransaction(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  serviceId: string
): Promise<void> {
  const db = tenantDb(trx, tenant);

  const member = await db.table('contract_line_bucket_services')
    .where({ tenant, contract_line_id: contractLineId, service_id: serviceId })
    .first<{ bucket_id: string }>('bucket_id');

  if (!member?.bucket_id) {
    return; // No pool membership to remove
  }

  // Remove this member.
  await db.table('contract_line_bucket_services')
    .where({ tenant, bucket_id: member.bucket_id, service_id: serviceId })
    .delete();

  // If the pool has no members left, delete it too — unless it has usage
  // history, in which case the bucket_usage RESTRICT FK would abort (a legacy
  // flag-off regression: deleting an overlay always succeeded). Keep the pool
  // row dormant instead; its history stays intact.
  const memberCountRow = await db.table('contract_line_bucket_services')
    .where({ tenant, bucket_id: member.bucket_id })
    .count<{ count: string }>('* as count')
    .first();
  const memberCount = Number(memberCountRow?.count ?? 0);
  if (memberCount === 0) {
    const usageCountRow = await db.table('bucket_usage')
      .where({ tenant, bucket_id: member.bucket_id })
      .count<{ count: string }>('* as count')
      .first();
    if (Number(usageCountRow?.count ?? 0) === 0) {
      await db.table('contract_line_buckets')
        .where({ tenant, bucket_id: member.bucket_id })
        .delete();
    }
  }
}
