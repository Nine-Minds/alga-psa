import type { Knex } from 'knex';
import { Temporal } from '@js-temporal/polyfill';
import { tenantDb } from '@alga-psa/db';
import { computePoolContributionsByService, calculatePeriod, resolveRecordedUsageWindow } from '@alga-psa/shared/billingClients/bucketUsageService';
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
  const poolsQuery = db.table('bucket_usage as bu').where('bu.client_id', clientId)
    .where('bu.period_start', '<=', bounds.toDay).where('bu.period_end', '>=', bounds.fromDay);
  db.tenantJoin(poolsQuery, 'contract_line_buckets as b', 'bu.bucket_id', 'b.bucket_id');
  db.tenantJoin(poolsQuery, 'contract_lines as cl', 'b.contract_line_id', 'cl.contract_line_id');
  const pools = await poolsQuery.select('bu.*', 'b.total_minutes', 'b.bucket_name', 'b.covers_all_services', 'cl.contract_line_name');
  // Usage rows are lazy. Discover configured allowances too, deriving missing
  // windows with the same read-only cadence resolver as billing. Retained rows
  // remain authoritative (including expired contracts and legacy windows).
  const configuredQuery = db.table('client_contracts as cc').where('cc.client_id', clientId)
    .where('cc.is_active', true).where('cc.start_date', '<=', bounds.toDay)
    .where(function () { this.whereNull('cc.end_date').orWhere('cc.end_date', '>=', bounds.fromDay); });
  db.tenantJoin(configuredQuery, 'contract_lines as cl', 'cc.contract_id', 'cl.contract_id');
  db.tenantJoin(configuredQuery, 'contract_line_buckets as b', 'cl.contract_line_id', 'b.contract_line_id');
  const configured = await configuredQuery.select('b.*', 'cl.contract_line_name', 'cc.start_date', 'cc.end_date');
  const nextDay = (value: string): string => {
    const date = new Date(`${value}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + 1);
    return day(date);
  };
  for (const allowance of configured) {
    let cursor = [bounds.fromDay, day(allowance.start_date)].sort().at(-1)!;
    const lastDay = allowance.end_date ? [bounds.toDay, day(allowance.end_date)].sort()[0] : bounds.toDay;
    while (cursor <= lastDay) {
      const recorded = pools.find((pool) => pool.bucket_id === allowance.bucket_id
        && day(pool.period_start) <= cursor && day(pool.period_end) >= cursor);
      if (recorded) {
        cursor = nextDay(day(recorded.period_end));
        continue;
      }
      const period = await calculatePeriod(conn, tenant, clientId, allowance.contract_line_id, cursor);
      if (!period) break;
      const resolved = await resolveRecordedUsageWindow(db, tenant, allowance.bucket_id,
        Temporal.PlainDate.from(cursor), period, period.storedFrequencyWindow);
      const periodStart = resolved.reuse ? day(resolved.reuse.period_start) : resolved.window.periodStart.toString();
      const periodEnd = resolved.reuse ? day(resolved.reuse.period_end) : resolved.window.periodEnd.toString();
      if (periodEnd < cursor) throw new Error('Bucket period does not advance');
      // Match billing's base-minus-consumption rollover. Only a retained,
      // adjacent ledger row earns carry; never invent usage history or carry
      // rolled-in minutes forward again. Read outside the report range too.
      const previous = !resolved.reuse && allowance.allow_rollover
        ? await db.table('bucket_usage').where({ client_id: clientId, bucket_id: allowance.bucket_id,
          period_end: Temporal.PlainDate.from(periodStart).subtract({ days: 1 }).toString() })
          .orderBy('period_start', 'desc').first()
        : undefined;
      pools.push({ ...allowance,
        ...(resolved.reuse ?? { usage_id: `${allowance.bucket_id}:${periodStart}`,
          period_start: periodStart, period_end: periodEnd,
          rolled_over_minutes: previous ? Math.max(0, Number(allowance.total_minutes) - Number(previous.minutes_used)) : 0 }),
      });
      cursor = nextDay(periodEnd);
    }
  }
  const result: ClientServiceSummaryBucket[] = [];
  for (const pool of pools) {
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
    const used = await sum(from, until);
    const usedBefore = await sum(start, from);
    result.push({
      bucketKey: `pool:${pool.usage_id}`, label: pool.bucket_name || pool.contract_line_name || '', serviceName: '',
      purchasedHours: hours(Number(pool.total_minutes)), usedHours: hours(used),
      rolloverHours: hours(Number(pool.rolled_over_minutes)),
      remainingHours: hours(Math.max(0, Number(pool.total_minutes) + Number(pool.rolled_over_minutes) - usedBefore - used)),
      periodStart: day(pool.period_start), periodEnd: day(pool.period_end),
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
