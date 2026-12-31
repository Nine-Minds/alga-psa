import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { readBucketPeriod } from './readBucketPeriod';

/** One row per active bucket pool of a client and recorded (or inferred) period containing the day. */
export async function readClientBucketPools(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  asOfDate: string,
): Promise<any[]> {
  const scopedDb = tenantDb(conn, tenant);

  // Keep each query tenant-routed. Citus cannot plan the former combined
  // COALESCE join and correlated first-member subquery on the upgrade
  // topology. Resolve those relationships from client-scoped tenant result sets.
  // These reads retain the connection's default isolation; concurrent edits
  // can become visible between queries, unlike a single-statement snapshot.
  const assignments = await scopedDb.table('client_contracts')
    .where({ client_id: clientId, is_active: true })
    .andWhere('start_date', '<=', asOfDate)
    .andWhere(function() { this.whereNull('end_date').orWhere('end_date', '>=', asOfDate); })
    .select('contract_id');
  const contractIds = [...new Set(assignments.map((row: any) => row.contract_id).filter(Boolean))];
  if (!contractIds.length) return [];
  const contracts = await scopedDb.table('contracts').whereIn('contract_id', contractIds).select('contract_id');
  const lines = await scopedDb.table('contract_lines').whereIn('contract_id', contracts.map((row: any) => row.contract_id))
    .where('is_active', true)
    .select('contract_id', 'contract_line_id', 'contract_line_name');
  if (!lines.length) return [];
  const pools = await scopedDb.table('contract_line_buckets').whereIn('contract_line_id', lines.map((row: any) => row.contract_line_id))
    .select('bucket_id', 'contract_line_id', 'bucket_name', 'covers_all_services', 'total_minutes', 'allow_rollover');
  if (!pools.length) return [];
  const bucketIds = pools.map((row: any) => row.bucket_id);
  const members = await scopedDb.table('contract_line_bucket_services').whereIn('bucket_id', bucketIds)
    .orderBy('service_id').select('bucket_id', 'service_id');
  const services = members.length ? await scopedDb.table('service_catalog')
    .whereIn('service_id', members.map((row: any) => row.service_id)).select('service_id', 'service_name') : [];
  const usage = await scopedDb.table('bucket_usage').where({ client_id: clientId }).whereIn('bucket_id', bucketIds)
    .andWhere('period_start', '<=', asOfDate).andWhere('period_end', '>=', asOfDate)
    .select('bucket_id', 'minutes_used', 'rolled_over_minutes', 'period_start', 'period_end');
  const groupBy = (rows: any[], key: string) => {
    const grouped = new Map<string, any[]>();
    for (const row of rows) {
      const group = grouped.get(row[key]) ?? [];
      group.push(row);
      grouped.set(row[key], group);
    }
    return grouped;
  };
  const linesByContract = groupBy(lines, 'contract_id');
  const poolsByLine = groupBy(pools, 'contract_line_id');
  const membersByPool = groupBy(members, 'bucket_id');
  const usageByPool = groupBy(usage, 'bucket_id');
  const servicesById = new Map(services.map((row: any) => [row.service_id, row]));
  const rawResults: any[] = [];
  // Preserve the previous join's assignment and matching-period multiplicity,
  // including zero-use pools and the first member's deterministic label.
  for (const assignment of assignments) {
    for (const line of linesByContract.get(assignment.contract_id) ?? []) {
      for (const pool of poolsByLine.get(line.contract_line_id) ?? []) {
        const member = membersByPool.get(pool.bucket_id)?.[0];
        const service = servicesById.get(member?.service_id);
        const periods = usageByPool.get(pool.bucket_id) ?? [];
        if (!periods.length) {
          const period = await readBucketPeriod(conn, tenant, clientId, pool, asOfDate);
          periods.push(period ?? { minutes_used: 0, rolled_over_minutes: 0 });
        }
        for (const period of periods) {
          rawResults.push({
            ...line, ...pool, ...period,
            minutes_used: period.minutes_used ?? 0,
            rolled_over_minutes: period.rolled_over_minutes ?? 0,
            service_id: member?.service_id, service_name: service?.service_name,
          });
        }
      }
    }
  }
  return rawResults;
}
