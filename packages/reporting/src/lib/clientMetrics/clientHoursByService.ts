import type { Knex } from 'knex';
import { Temporal } from '@js-temporal/polyfill';
import { commercialTimeEntrySql } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';

/**
 * Hours one client's work consumed, grouped by service.
 *
 * Extracted from the client portal's `getClientHoursByService` so the portal's
 * "Hours by Service" card and the client service summary report count the same
 * entries: time logged against the client's tickets, interactions and
 * project tasks. The portal action now delegates here, so the
 * two can never drift apart.
 *
 * One deliberate correction on the way across: the project-task branch matched
 * `work_item_type` against 'project task', a value the column's check
 * constraint forbids, so every hour logged against a project task was dropped.
 * Both callers now count it, which is what each of them already claims to show.
 */
export interface ClientHoursByServiceRow {
  /** Null for time logged without a service (the column is nullable). */
  service_id: string | null;
  service_name: string | null;
  service_type_id?: string | null;
  service_type_name?: string | null;
  /** Billable minutes in the window. */
  billable_minutes: number;
  /** Worked minutes in the window (end_time - start_time), billable or not. */
  worked_minutes: number;
}

export interface ClientHoursByServiceOptions {
  startDate: string;
  endDate: string;
  /** Calendar days use the viewer's zone. Timestamp inputs keep their explicit bounds. */
  timeZone?: string;
  endExclusive?: boolean;
  groupByServiceType?: boolean;
  /**
   * The portal card has always counted only entries with billable minutes.
   * The summary report counts every MSP entry so "hours logged" means what it says,
   * with the billable share broken out beside it.
   */
  billableOnly?: boolean;
  /**
   * `time_entries.service_id` is nullable, so an inner join to the catalogue
   * silently drops time that was logged without a service. The portal's
   * "Hours by Service" card has always been a per-service breakdown and keeps
   * that behaviour; the summary report asks for the unattached time too (as a
   * row with a null service) so its "hours logged" total is all the hours
   * worked, not just the catalogued ones.
   */
  includeUnassigned?: boolean;
  narrowTimeEntries?: (query: Knex.QueryBuilder) => void;
}

function toMinutes(value: unknown): number {
  const parsed = typeof value === 'string' ? Number.parseFloat(value) : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function zonedDayStart(day: string, timeZone: string, addDays = 0): Date {
  const date = Temporal.PlainDate.from(day).add({ days: addDays });
  return new Date(date.toZonedDateTime(timeZone).epochMilliseconds);
}

export async function queryClientHoursByService(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  options: ClientHoursByServiceOptions,
): Promise<ClientHoursByServiceRow[]> {
  const {
    startDate,
    endDate,
    groupByServiceType = false,
    billableOnly = true,
    includeUnassigned = false,
  } = options;
  const scopedDb = tenantDb(conn, tenant);

  const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
  const zone = options.timeZone ?? 'UTC';
  const calendarEnd = dateOnly.test(endDate);
  const timeEntriesQuery = scopedDb.table('time_entries')
    .whereRaw(commercialTimeEntrySql('time_entries'))
    .where('start_time', '>=', dateOnly.test(startDate) ? zonedDayStart(startDate, zone) : startDate)
    .where('start_time', options.endExclusive || calendarEnd ? '<' : '<=',
      calendarEnd ? zonedDayStart(endDate, zone, options.endExclusive ? 0 : 1) : endDate);

  options.narrowTimeEntries?.(timeEntriesQuery);

  if (billableOnly) {
    timeEntriesQuery.where('time_entries.billable_duration', '>', 0);
  }

  // Time reaches a client through a ticket, interaction or project task;
  // there is no client column on time_entries to filter on directly.
  const interactions = scopedDb.table('interactions').select('interaction_id').where({ client_id: clientId });
  const ticketClientSubquery = scopedDb.table('tickets')
    .select('ticket_id')
    .where({ client_id: clientId });

  const projectTaskClientSubquery = scopedDb.table('project_tasks')
    .select('project_tasks.task_id')
    .where('projects.client_id', '=', clientId);
  scopedDb.tenantJoin(projectTaskClientSubquery, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
  scopedDb.tenantJoin(projectTaskClientSubquery, 'projects', 'project_phases.project_id', 'projects.project_id');

  timeEntriesQuery.where(function () {
    this.where(function () {
      this.whereRaw('LOWER(work_item_type) = ?', ['ticket'])
        .whereIn('work_item_id', ticketClientSubquery);
    }).orWhere(function () {
      this.where('work_item_type', 'interaction').whereIn('work_item_id', interactions);
    }).orWhere(function () {
      // 'project_task' is the only spelling the column can hold: every writer
      // uses it and the time_entries check constraint allows nothing else.
      // The portal card asked for 'project task' and so silently counted no
      // project work at all.
      this.whereRaw('LOWER(work_item_type) = ?', ['project_task'])
        .whereIn('work_item_id', projectTaskClientSubquery);
    });
  });

  scopedDb.tenantJoin(timeEntriesQuery, 'service_catalog as sc', 'time_entries.service_id', 'sc.service_id', {
    type: includeUnassigned ? 'left' : 'inner',
  });
  scopedDb.tenantJoin(timeEntriesQuery, 'service_types as st', 'sc.custom_service_type_id', 'st.id', { type: 'left' });

  const groupByColumn = groupByServiceType ? 'st.name' : 'sc.service_name';

  timeEntriesQuery
    .select(
      'sc.service_id',
      'sc.service_name',
      'sc.custom_service_type_id as service_type_id',
      conn.raw('st.name as service_type_name'),
      conn.raw('COALESCE(SUM(time_entries.billable_duration), 0) as billable_minutes'),
      conn.raw(
        'COALESCE(SUM(GREATEST(EXTRACT(EPOCH FROM (time_entries.end_time - time_entries.start_time)) / 60, 0)), 0) as worked_minutes',
      ),
    )
    .groupBy('sc.service_id', 'sc.service_name', 'sc.custom_service_type_id', 'st.name', groupByColumn)
    .orderBy(groupByColumn);

  const rows: any[] = await timeEntriesQuery;

  return rows.map((row) => ({
    service_id: row.service_id,
    service_name: row.service_name,
    service_type_id: row.service_type_id,
    service_type_name: row.service_type_name,
    billable_minutes: toMinutes(row.billable_minutes),
    worked_minutes: toMinutes(row.worked_minutes),
  }));
}
