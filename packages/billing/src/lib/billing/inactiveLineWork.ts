import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IInactiveLineWorkNotice } from '@alga-psa/types';
import { describeLineTime, findWindow, loadInvoiceClaimedWindows, loadUnbilledLineTime, startDay } from './lateHourlyTime';

/**
 * Billable work that is assigned to an inactive contract line and was never
 * invoiced. Removing a line cancels its uninvoiced service periods, so nothing
 * bills this work until the line is active again; it is listed so the operator
 * knows. Work the line never charged for is left out: time and usage of
 * fixed-fee services, minutes a prepaid block covers, time on a fixed-price
 * project, and bucket hours of a period that was invoiced.
 */
export async function findUnbilledWorkOnInactiveLines(
  knex: Knex,
  tenant: string,
  options: { clientId?: string } = {},
): Promise<IInactiveLineWorkNotice[]> {
  const db = tenantDb(knex, tenant);
  const loadUsage = (
    table: 'usage_tracking' | 'usage_period_totals',
    columns: { id: string; line: string; dateSql: string },
  ): Knex.QueryBuilder => {
    const query = db.table<any>(`${table} as work`);
    db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_line_id', `work.${columns.line}`);
    db.tenantJoin(query, 'service_catalog as sc', 'sc.service_id', 'work.service_id', { type: 'left' });
    db.tenantJoin(query, 'clients as c', 'c.client_id', 'work.client_id', { type: 'left' });
    query.whereRaw('cl.is_active IS NOT TRUE').where('work.quantity', '>', 0);
    if (options.clientId) query.where('work.client_id', options.clientId);
    return query.select(
      `work.${columns.id} as record_id`,
      `work.${columns.line} as contract_line_id`,
      knex.raw(`to_char(${columns.dateSql}, 'YYYY-MM-DD') as work_date`),
      'work.service_id',
      'work.client_id',
      'work.quantity',
      'c.client_name',
      'cl.contract_line_name',
      'cl.contract_line_type',
      'sc.service_name',
      'sc.unit_of_measure',
    );
  };
  const [time, records, totals] = await Promise.all([
    loadUnbilledLineTime(knex, tenant, { ...options, lineIsActive: false }),
    loadUsage('usage_tracking', { id: 'usage_id', line: 'contract_line_id', dateSql: "work.usage_date AT TIME ZONE 'UTC'" })
      .where('work.invoiced', false),
    loadUsage('usage_period_totals', { id: 'period_total_id', line: 'client_contract_line_id', dateSql: 'work.period_start' })
      .where('work.lifecycle_state', 'recorded'),
  ]);
  const usage = [...records, ...totals] as any[];
  const lineIds = [...new Set([...time, ...usage].map((row) => row.contract_line_id as string))];
  if (lineIds.length === 0) return [];

  const configurations = await db.table('contract_line_service_configuration')
    .whereIn('contract_line_id', lineIds)
    .select('contract_line_id', 'service_id', 'configuration_type');
  const charges = (row: any, type: 'Hourly' | 'Usage'): boolean =>
    row.contract_line_type === type || configurations.some((config: any) => config.configuration_type === type
      && config.contract_line_id === row.contract_line_id && config.service_id === row.service_id);

  const notices: IInactiveLineWorkNotice[] = [];
  const add = (row: any, work: Pick<IInactiveLineWorkNotice,
    'kind' | 'recordId' | 'workItemLabel' | 'technicianName' | 'workDate' | 'quantity' | 'unitOfMeasure'>) =>
    notices.push({
      ...work,
      clientId: row.client_id,
      clientName: row.client_name ?? null,
      contractLineId: row.contract_line_id,
      contractLineName: row.contract_line_name ?? null,
      serviceName: row.service_name ?? null,
      disposition: 'line_inactive',
    });

  if (time.length > 0) {
    const allocations = await db.table('hour_block_time_allocations')
      .whereIn('time_entry_id', time.map((entry) => entry.entry_id))
      .groupBy('time_entry_id')
      .select('time_entry_id')
      .sum({ minutes: 'minutes' });
    const prepaid = new Map(allocations.map((row: any) => [row.time_entry_id, Number(row.minutes)]));
    const fixedPriceProjects = new Set(await db.table('project_billing_configs')
      .where('billing_model', 'fixed_price')
      .whereIn('project_id', [...new Set(time.map((entry) => entry.project_id).filter(Boolean))])
      .pluck('project_id'));
    const poolQuery = db.table('contract_line_buckets as b');
    db.tenantJoin(poolQuery, 'contract_line_bucket_services as s', 's.bucket_id', 'b.bucket_id', { type: 'left' });
    const pools = await poolQuery.whereIn('b.contract_line_id', lineIds)
      .select('b.contract_line_id', 'b.covers_all_services', 's.service_id');
    const windows = await loadInvoiceClaimedWindows(knex, tenant, lineIds);

    for (const entry of time) {
      const pooled = pools.some((pool: any) => pool.contract_line_id === entry.contract_line_id
        && (pool.covers_all_services || pool.service_id === entry.service_id));
      const charged = pooled
        ? !findWindow(windows.get(entry.contract_line_id) ?? [], entry.start_time)
        : charges(entry, 'Hourly');
      const minutes = Number(entry.billable_duration) - (prepaid.get(entry.entry_id) ?? 0);
      if (!charged || minutes <= 0 || fixedPriceProjects.has(entry.project_id)) continue;
      add(entry, {
        kind: 'time', recordId: entry.entry_id, ...describeLineTime(entry),
        workDate: startDay(entry.start_time), quantity: minutes, unitOfMeasure: null,
      });
    }
  }
  for (const row of usage) {
    if (!charges(row, 'Usage')) continue;
    add(row, {
      kind: 'usage', recordId: row.record_id, workItemLabel: null, technicianName: null,
      workDate: row.work_date, quantity: Number(row.quantity), unitOfMeasure: row.unit_of_measure ?? null,
    });
  }
  return notices.sort((a, b) =>
    (a.clientName ?? '').localeCompare(b.clientName ?? '') || a.workDate.localeCompare(b.workDate));
}
