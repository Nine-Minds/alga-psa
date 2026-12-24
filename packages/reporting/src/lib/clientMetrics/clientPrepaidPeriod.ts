import type { Knex } from 'knex';
import { readBucketPeriod, remainingBucketMinutes } from './readBucketPeriod';
import { tenantDb } from '@alga-psa/db';
import { computePoolContributionsByService } from '@alga-psa/shared/billingClients/bucketUsageService';
import { blockOwnerAtDate } from '@alga-psa/shared/billingClients/hourBlockService';
import type { ClientServiceSummaryBucket, ClientServiceSummaryWindowBounds } from '../../actions/report-actions/clientServiceSummary';

const day = (value: Date | string): string => value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
const hours = (minutes: number): number => Math.round(minutes / 60 * 100) / 100;

/** Usage belongs to the work date, not the purchase date or today's balance.
 * Retained period rows also cover expired/disabled contracts. For partial
 * periods reuse billing's weighted draw calculation; never prorate totals.
 */
export async function queryClientPrepaidPeriod(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  bounds: ClientServiceSummaryWindowBounds,
): Promise<ClientServiceSummaryBucket[]> {
  const db = tenantDb(conn, tenant);
  // Ledger dates are inclusive UTC days. A viewer's final calendar day
  // can extend into the next UTC month, even into the next allowance.
  const firstDay = day(bounds.from);
  const finalDay = day(new Date(bounds.to.getTime() - 1));
  const poolsQuery = db.table('bucket_usage as bu').where('bu.client_id', clientId)
    .where('bu.period_start', '<=', finalDay).where('bu.period_end', '>=', firstDay);
  db.tenantJoin(poolsQuery, 'contract_line_buckets as b', 'bu.bucket_id', 'b.bucket_id');
  db.tenantJoin(poolsQuery, 'contract_lines as cl', 'b.contract_line_id', 'cl.contract_line_id');
  const pools = await poolsQuery.select('bu.*', 'b.total_minutes', 'b.bucket_name', 'b.covers_all_services', 'cl.contract_line_name');
  // Usage rows are lazy. Discover configured allowances too, deriving missing
  // windows with the same read-only cadence resolver as billing. Retained rows
  // remain authoritative (including expired contracts and legacy windows).
  const configuredQuery = db.table('client_contracts as cc').where('cc.client_id', clientId)
    .where('cc.start_date', '<=', finalDay)
    .where(function () {
      this.where('cc.is_active', true).orWhere(function () {
        this.where('cc.is_active', false).whereNot('ct.status', 'draft');
      });
    })
    .where(function () { this.whereNull('cc.end_date').orWhere('cc.end_date', '>=', firstDay); });
  db.tenantJoin(configuredQuery, 'contracts as ct', 'cc.contract_id', 'ct.contract_id');
  db.tenantJoin(configuredQuery, 'contract_lines as cl', 'cc.contract_id', 'cl.contract_id');
  db.tenantJoin(configuredQuery, 'contract_line_buckets as b', 'cl.contract_line_id', 'b.contract_line_id');
  const configured = await configuredQuery.select('b.*', 'cl.contract_line_name', 'cc.start_date', 'cc.end_date',
    'cc.client_contract_id', 'cc.is_active', 'cc.updated_at as assignment_updated_at',
    'cl.is_active as line_is_active', 'cl.updated_at as line_updated_at');
  const shiftDay = (value: string, days: number): string => {
    const date = new Date(`${value}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return day(date);
  };
  const nextDay = (value: string): string => shiftDay(value, 1);
  const previousDay = (value: string): string => shiftDay(value, -1);
  for (const allowance of configured) {
    let cursor = [firstDay, day(allowance.start_date)].sort().at(-1)!;
    // Termination stamps updated_at but can leave end_date open or in the
    // future. Bound inferred periods by the last known assignment change.
    const limits = [finalDay];
    if (allowance.end_date) limits.push(day(allowance.end_date));
    if (!allowance.is_active) {
      if (allowance.assignment_updated_at) limits.push(day(allowance.assignment_updated_at));
      else if (!allowance.end_date) continue;
    }
    // A removed line earns no allowance after its removal; its recorded periods stay above.
    if (allowance.line_is_active === false && allowance.line_updated_at) limits.push(day(allowance.line_updated_at));
    const lastDay = limits.sort()[0];
    while (cursor <= lastDay) {
      const recorded = pools.find((pool) => pool.bucket_id === allowance.bucket_id
        && day(pool.period_start) <= cursor && day(pool.period_end) >= cursor);
      if (recorded) {
        cursor = nextDay(day(recorded.period_end));
        continue;
      }
      const period = await readBucketPeriod(conn, tenant, clientId, allowance, cursor, allowance.client_contract_id);
      if (!period) {
        // Keep the purchased allowance, but never guess its balance. The gap
        // runs to the next retained period, which is still reported normally.
        const nextStart = pools.filter((pool) => pool.bucket_id === allowance.bucket_id)
          .map((pool) => day(pool.period_start)).filter((start) => start > cursor).sort()[0];
        const gapEnd = nextStart && nextStart <= lastDay ? previousDay(nextStart) : lastDay;
        pools.push({ ...allowance, unresolved: true, usage_id: `${allowance.bucket_id}:${cursor}`,
          period_start: cursor, period_end: gapEnd });
        cursor = nextDay(gapEnd);
        continue;
      }
      const periodEnd = day(period.period_end);
      if (periodEnd < cursor) throw new Error('Bucket period does not advance');
      pools.push({ ...allowance, ...period });
      cursor = nextDay(periodEnd);
    }
  }
  // Use the same deterministic first member as both billing cards.
  const members = db.table('contract_line_bucket_services as m')
    .whereIn('m.bucket_id', [...new Set(pools.map(pool => pool.bucket_id))]);
  db.tenantJoin(members, 'service_catalog as sc', 'm.service_id', 'sc.service_id');
  const serviceNames = new Map<string, string>();
  for (const member of await members.select('m.bucket_id', 'sc.service_name').orderBy('m.service_id')) {
    if (!serviceNames.has(member.bucket_id)) serviceNames.set(member.bucket_id, member.service_name);
  }

  const result: ClientServiceSummaryBucket[] = [];
  for (const pool of pools) {
    const serviceName = serviceNames.get(pool.bucket_id) ?? '';
    const identity = {
      bucketKey: `pool:${pool.usage_id}`,
      label: pool.bucket_name || [pool.contract_line_name, serviceName].filter(Boolean).join(' - '),
      serviceName,
      purchasedHours: hours(Number(pool.total_minutes)),
      periodStart: day(pool.period_start), periodEnd: day(pool.period_end),
    };
    if (pool.unresolved) {
      result.push({ ...identity, usedHours: null, remainingHours: null, rolloverHours: pool.allow_rollover ? null : 0 });
      continue;
    }
    // Bucket ledger dates use UTC day boundaries in the billing calculator.
    const start = new Date(`${day(pool.period_start)}T00:00:00Z`);
    const end = new Date(`${day(pool.period_end)}T00:00:00Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    const until = new Date(Math.min(end.getTime(), bounds.to.getTime()));
    const from = new Date(Math.max(start.getTime(), bounds.from.getTime()));
    const sum = async (periodStart: Date, periodEndExclusive: Date) => {
      if (periodStart >= periodEndExclusive) return 0;
      const contributions = await computePoolContributionsByService(conn, tenant, {
        clientId, bucketId: pool.bucket_id, contractLineId: pool.contract_line_id,
        coversAllServices: pool.covers_all_services, periodStart, periodEndExclusive,
      });
      return contributions.reduce((total, entry) => total + entry.weightedMinutes, 0);
    };
    // Whole periods use the ledger even after source detail is removed.
    // Split a retained period only if the reconstructed draws reconcile.
    // At the ledger end the closing balance is known even if the split isn't.
    const recorded = Number(pool.minutes_used);
    let used: number | null = recorded;
    let cumulative: number | null = recorded;
    if (pool.inferred || from > start || until < end) {
      const before = await sum(start, from);
      used = await sum(from, until);
      cumulative = before + used;
      const after = pool.inferred ? 0 : await sum(until, end);
      if (!pool.inferred && Math.abs(cumulative + after - recorded) > 0.000001) {
        used = null;
        cumulative = until.getTime() === end.getTime() ? recorded : null;
      }
    }
    result.push({
      ...identity,
      usedHours: used === null ? null : hours(used),
      rolloverHours: hours(Number(pool.rolled_over_minutes)),
      remainingHours: cumulative === null ? null
        : hours(Math.max(0, remainingBucketMinutes(pool.total_minutes, pool.rolled_over_minutes, cumulative))),
    });
  }

  const blocksQuery = db.table('hour_blocks as hb').where('hb.client_id', clientId)
    .whereNotNull('hb.purchased_at').where('hb.purchased_at', '<', bounds.to)
    .where(function () { this.whereNull('hb.valid_from').orWhere('hb.valid_from', '<=', bounds.toDay); })
    .where(function () { this.whereNull('hb.expiration_date').orWhere('hb.expiration_date', '>=', bounds.fromDay); })
    .where(function () { this.whereNull('hb.voided_at').orWhere('hb.voided_at', '>=', bounds.from); });
  db.tenantJoin(blocksQuery, 'service_catalog as sc', 'hb.service_id', 'sc.service_id', { type: 'left' });
  blocksQuery.leftJoin('contract_lines as cl', function () {
    this.on('cl.tenant', '=', 'hb.tenant').andOn('cl.contract_line_id', '=', blockOwnerAtDate(conn, tenant, bounds.toDay, 'contract_line_id'));
  });
  db.tenantJoin(blocksQuery, 'contracts as ct', 'cl.contract_id', 'ct.contract_id', { type: 'left' });
  const blocks = await blocksQuery.select('hb.*', 'sc.service_name', 'ct.contract_name');
  for (const block of blocks) {
    const allocations = db.table('hour_block_time_allocations as a').where('a.block_id', block.block_id);
    db.tenantJoin(allocations, 'time_entries as te', 'a.time_entry_id', 'te.entry_id');
    const [usage] = await allocations.where('te.start_time', '<', bounds.to).select(
      conn.raw('COALESCE(SUM(a.minutes), 0) as total'),
      conn.raw('COALESCE(SUM(a.minutes) FILTER (WHERE te.start_time >= ?), 0) as period', [bounds.from]),
    );
    const audits = await db.table('hour_block_audit').where('block_id', block.block_id)
      .where('created_at', '<', bounds.to).select('type', 'minutes_delta', 'metadata');
    const adjustments = audits.filter((a) => a.type === 'adjustment').reduce((sum, a) => {
      const delta = Number(a.minutes_delta ?? 0);
      // The adjustment writer clamps a debit at the then-remaining balance.
      const previous = a.metadata?.previous_remaining_minutes;
      return sum + (previous == null ? delta : Math.max(-Number(previous), delta));
    }, 0);
    const expired = audits.some((a) => ['manual_expiration', 'auto_expiration', 'contract_end_expiration', 'void'].includes(a.type))
      || (block.expiration_date && day(block.expiration_date) < bounds.toDay)
      || (block.voided_at && new Date(block.voided_at) < bounds.to);
    result.push({
      bucketKey: `block:${block.block_id}`,
      label: [block.contract_name, block.service_name].filter(Boolean).join(' - '), serviceName: block.service_name ?? '',
      purchasedHours: hours(Number(block.total_minutes)), usedHours: hours(Number(usage.period)), rolloverHours: 0,
      remainingHours: expired ? 0 : hours(Math.max(0, Number(block.total_minutes) + adjustments - Number(usage.total))),
      periodStart: block.valid_from ? day(block.valid_from) : day(block.purchased_at),
      periodEnd: block.expiration_date ? day(block.expiration_date) : null,
    });
  }
  return result;
}
