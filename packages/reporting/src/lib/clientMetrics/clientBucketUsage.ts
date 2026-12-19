import type { Knex } from 'knex';
import { remainingBucketMinutes } from './readBucketPeriod';
import { readClientBucketPools } from './readClientBucketPools';

/**
 * Current bucket configuration and stored totals for the billing period containing
 * a calendar day. This does not reconstruct a historical balance: both the
 * allowance and whole-period usage are mutable. The portal card delegates here.
 */
export interface ClientBucketUsageRow {
  contract_line_id: string;
  contract_line_name: string;
  service_id: string;
  service_name: string;
  /** Pool name, else line and service; empty when the pool has neither. */
  display_label: string;
  covers_all_services: boolean;
  total_minutes: number;
  minutes_used: number;
  rolled_over_minutes: number;
  remaining_minutes: number;
  period_start?: string;
  period_end?: string;
  percentage_used: number;
  percentage_remaining: number;
  hours_total: number;
  hours_used: number;
  hours_remaining: number;
}

function toNumber(value: unknown): number {
  const parsed = typeof value === 'string' ? Number.parseFloat(value) : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toDayString(value: unknown): string | undefined {
  if (!value) return undefined;
  if (value instanceof Date) return value.toISOString().split('T')[0];
  return String(value).slice(0, 10);
}

export async function queryClientBucketUsage(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  asOfDate: string,
): Promise<ClientBucketUsageRow[]> {
  const rows = await readClientBucketPools(conn, tenant, clientId, asOfDate);

  return rows.map((row) => {
    const totalMinutes = toNumber(row.total_minutes);
    const minutesUsed = toNumber(row.minutes_used);
    const rolledOverMinutes = toNumber(row.rolled_over_minutes);
    const remainingMinutes = remainingBucketMinutes(totalMinutes, rolledOverMinutes, minutesUsed);
    // Empty names are rendered with translated fallback text by the surfaces.
    const serviceName = row.service_name ? String(row.service_name) : '';
    const displayLabel = row.bucket_name
      ? String(row.bucket_name)
      : serviceName ? [row.contract_line_name, serviceName].filter(Boolean).join(' - ') : '';

    const totalWithRollover = totalMinutes + rolledOverMinutes;
    const percentageUsed = totalWithRollover > 0 ? (minutesUsed / totalWithRollover) * 100 : 0;
    const percentageRemaining = totalWithRollover > 0 ? (remainingMinutes / totalWithRollover) * 100 : 0;

    return {
      contract_line_id: row.contract_line_id,
      contract_line_name: row.contract_line_name,
      service_id: row.service_id ?? row.bucket_id,
      service_name: serviceName,
      display_label: displayLabel,
      covers_all_services: Boolean(row.covers_all_services),
      total_minutes: totalMinutes,
      minutes_used: minutesUsed,
      rolled_over_minutes: rolledOverMinutes,
      remaining_minutes: remainingMinutes,
      period_start: toDayString(row.period_start),
      period_end: toDayString(row.period_end),
      percentage_used: Math.round(percentageUsed * 100) / 100,
      percentage_remaining: Math.round(percentageRemaining * 100) / 100,
      hours_total: Math.round((totalWithRollover / 60) * 100) / 100,
      hours_used: Math.round((minutesUsed / 60) * 100) / 100,
      hours_remaining: Math.round((remainingMinutes / 60) * 100) / 100,
    };
  });
}
