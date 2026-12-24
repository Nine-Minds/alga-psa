import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import { calculateBucketUsageRecord } from '@alga-psa/shared/billingClients/bucketUsageService';
import { reconcileTotals, type Measure } from './reconcileTotals';
import type { ContractUsageTotals } from '../types';
import type { ApplierContext } from './context';

/** What clients have used and what they have left: the numbers an admin checks against the source first. */
const MEASURES = {
  bucket_usage: { by: ['bucket_package_record_id'], scale: 2,
    sums: { periods: [], used: ['minutes_used'], overage: ['overage_minutes'], rolledOver: ['rolled_over_minutes'] } },
  hour_blocks: { by: ['organization_package_record_id', 'state'], sums: { blocks: [], purchased: ['total_minutes'], remaining: ['remaining_minutes'] } },
  prepaid_block_issuances: { by: ['contract_line_package_record_id', 'state'], sums: { purchases: [], minutes: ['block_minutes'], price: ['price_minor'] } },
  usage_period_totals: { by: ['contract_line_package_record_id', 'service_package_record_id', 'state'], sums: { periods: [], quantity: ['quantity'] } },
  discounts: { by: ['kind', 'active'], sums: { discounts: [] } },
} as const satisfies Partial<Record<AmpWorkspaceEntity, Measure>>;
type Measured = keyof typeof MEASURES;

/** Throws when a total differs. Undefined when the package has none of these records. */
export async function reconcileContractUsage(trx: Knex.Transaction, context: ApplierContext, counts: Readonly<Record<string, number>>,
  compared: { entity?: string; payload?: unknown }): Promise<ContractUsageTotals | undefined> {
  if (!Object.keys(MEASURES).some(entity => counts[entity])) return undefined;
  const { restored } = await reconcileTotals(trx, context, MEASURES, counts, compared);
  const sum = (entity: Measured, name: string, states?: readonly string[]) => [...restored[entity].values()]
    .filter(({ by }) => !states || states.includes(by.state!)).reduce((total, { sums }) => total + sums[name], 0n);
  const minutes = (name: string) => String(Number(sum('bucket_usage', name)) / 100);
  return {
    buckets: { used: minutes('used'), overage: minutes('overage'), rolledOver: minutes('rolledOver'),
      periodsOffHistory: counts.bucket_usage ? await periodsOffHistory(trx, context) : 0 },
    // What is left on an expired or voided block is not a balance.
    prepaid: { purchased: String(sum('hour_blocks', 'purchased', ['active', 'pending', 'expired'])), remaining: String(sum('hour_blocks', 'remaining', ['active', 'pending'])),
      scheduled: Number(sum('prepaid_block_issuances', 'purchases', ['scheduled'])) },
    usage: { recorded: String(sum('usage_period_totals', 'quantity', ['recorded'])), billed: String(sum('usage_period_totals', 'quantity', ['billed'])) },
    discounts: Number(sum('discounts', 'discounts')),
  };
}

/**
 * Bucket periods whose minutes are not what their time and usage entries add up to. The source has
 * them too, and the import copies them. The nightly job recalculates the period that is running; a past one
 * stays as it is, because a changed entry only adds or takes away its own minutes.
 */
async function periodsOffHistory(trx: Knex.Transaction, { tenant, migrationJobId }: ApplierContext): Promise<number> {
  const own = tenantDb(trx, tenant);
  const periods = await own.table('bucket_usage').whereIn('usage_id', own.table('migration_identity_mappings')
    .where({ migration_job_id: migrationJobId, entity_type: 'bucket_usage' }).select('target_entity_id')).select('usage_id', 'minutes_used', 'overage_minutes');
  const hundredths = (value: unknown) => Math.round(Number(value) * 100);
  let off = 0;
  for (const { usage_id, minutes_used, overage_minutes } of periods) {
    // A period that cannot be calculated, for example with an unknown time zone, does not stop an import.
    const calculated = await calculateBucketUsageRecord(trx, usage_id, tenant).catch(() => null);
    if (hundredths(calculated?.minutesUsed) !== hundredths(minutes_used) || hundredths(calculated?.overageMinutes) !== hundredths(overage_minutes)) off += 1;
  }
  return off;
}
