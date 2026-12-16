import type { Knex } from 'knex';
import { Temporal } from '@js-temporal/polyfill';
import { tenantDb } from '@alga-psa/db';
import { calculatePeriod, resolveRecordedUsageWindow } from '@alga-psa/shared/billingClients/bucketUsageService';

interface Allowance {
  bucket_id: string;
  contract_line_id: string;
  total_minutes: number | string;
  allow_rollover: boolean;
}

// Billing cards use a signed balance to distinguish overage from exhaustion.
export function remainingBucketMinutes(base: number | string, rollover: number | string, used: number): number {
  return Number(base) + Number(rollover) - used;
}

/** Resolve a lazy ledger window without creating usage on a report or card read. */
export async function readBucketPeriod(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  allowance: Allowance,
  day: string,
  historicalAssignmentId?: string,
) {
  const period = await calculatePeriod(conn, tenant, clientId, allowance.contract_line_id, day, historicalAssignmentId);
  if (!period) return null;
  const db = tenantDb(conn, tenant);
  const resolved = await resolveRecordedUsageWindow(db, tenant, allowance.bucket_id,
    Temporal.PlainDate.from(day), period, period.storedFrequencyWindow, clientId);
  if (resolved.reuse) return resolved.reuse;

  // Only a retained adjacent ledger earns carry. Never compound rolled-in minutes.
  const { periodStart, periodEnd } = resolved.window;
  const previous = allowance.allow_rollover
    ? await db.table('bucket_usage').where({
      client_id: clientId, bucket_id: allowance.bucket_id,
      period_end: periodStart.subtract({ days: 1 }).toString(),
    }).orderBy('period_start', 'desc').first()
    : undefined;
  return {
    inferred: true,
    usage_id: `${allowance.bucket_id}:${periodStart}`,
    period_start: periodStart.toString(),
    period_end: periodEnd.toString(),
    minutes_used: 0,
    rolled_over_minutes: previous ? Math.max(0, Number(allowance.total_minutes) - Number(previous.minutes_used)) : 0,
  };
}
