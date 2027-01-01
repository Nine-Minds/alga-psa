import { z } from 'zod';
import { tenantDb, type ServiceContext } from '@alga-psa/db';
import { apiRecordsContent } from '@alga-psa/shared/lib/recordsExport/apiRecords';
import {
  RecordsExportRefusedError,
  recordsExportBatches,
  type RecordsExportDefinition,
} from '@alga-psa/shared/lib/recordsExport/definition';
import { DURATION_HOURS, filtersHiddenTimeField, resolveRestTimeEntryReadScope } from '../timeEntryRestRead';
import { delegateRest } from '../timeSource/registry';

const paramsSchema = z.object({
  user_id: z.string().optional(),
  work_item_id: z.string().optional(),
  work_item_type: z.string().optional(),
  service_id: z.string().optional(),
  approval_status: z.string().optional(),
  is_billable: z.boolean().optional(),
  date_from: z.string().optional(),
  date_to: z.string().optional(),
  start_time_from: z.string().optional(),
  start_time_to: z.string().optional(),
});
type TimeEntryExportParams = z.infer<typeof paramsSchema>;

const COLUMNS = ['Date', 'User', 'Work Item', 'Service', 'Start Time', 'End Time', 'Duration (Hours)', 'Billable', 'Notes', 'Approval Status'];

function csvEntry(entry: Record<string, any>): Record<string, unknown> {
  const at = (value: unknown, text: 'toLocaleDateString' | 'toLocaleTimeString') => (value ? new Date(value as string)[text]() : '');
  return {
    Date: at(entry.start_time, 'toLocaleDateString'),
    User: entry.user_name,
    'Work Item': entry.work_item_title || 'N/A',
    Service: entry.service_name || 'N/A',
    'Start Time': at(entry.start_time, 'toLocaleTimeString'),
    'End Time': at(entry.end_time, 'toLocaleTimeString'),
    'Duration (Hours)': entry.duration_hours,
    Billable: entry.is_billable ? 'Yes' : 'No',
    Notes: entry.notes,
    'Approval Status': entry.approval_status,
  };
}

/** `GET /api/v1/time-entries/export`: the entries the caller may read, newest first. */
export const timeEntryApiExport: RecordsExportDefinition = {
  source: 'api.time_entries',
  origin: 'api',
  resource: 'time_entry',
  formats: ['csv', 'json'],
  parseParams(raw) {
    const params = paramsSchema.safeParse(raw);
    if (!params.success) throw new RecordsExportRefusedError('INVALID', 'The time entry filters are not valid.');
    return params.data;
  },
  fileName: () => 'time-entries',
  async open({ trx, tenant, user, apiKeyId, params, format }) {
    const filters = params as TimeEntryExportParams;
    const context: ServiceContext = { tenant, userId: user.user_id, user, apiKeyId };
    const content = async (batches: AsyncIterable<Array<Record<string, any>>>) => (format === 'json' ? apiRecordsContent(format, batches) : {
      columns: COLUMNS.map((name) => ({ key: name, header: name })),
      rows: (async function* () { for await (const entries of batches) yield entries.map(csvEntry); })(),
    });

    // Time-source seam: a registered non-native source may own this call, and then also its authorization.
    const delegated = await delegateRest({ tenant, userId: user.user_id }, 'entries', 'exportTimeEntries', [{ ...filters, format: 'json' }, context]);
    if (delegated.handled) return content((async function* () { yield delegated.value; })());

    const readScope = await resolveRestTimeEntryReadScope(trx, context);
    if (filtersHiddenTimeField(readScope, filters)) {
      throw new RecordsExportRefusedError('PERMISSION_DENIED', 'Permission denied: Cannot filter by restricted time fields');
    }
    const db = tenantDb(trx, tenant);
    const matching = db.table('time_entries').orderBy('time_entries.start_time', 'desc').orderBy('time_entries.entry_id');
    for (const column of ['user_id', 'work_item_id', 'work_item_type', 'service_id', 'approval_status'] as const) {
      if (filters[column]) matching.where(`time_entries.${column}`, filters[column]);
    }
    if (filters.is_billable !== undefined) matching.where('time_entries.billable_duration', filters.is_billable ? '>' : '=', 0);
    if (filters.date_from) matching.where('time_entries.work_date', '>=', filters.date_from);
    if (filters.date_to) matching.where('time_entries.work_date', '<=', filters.date_to);
    if (filters.start_time_from) matching.where('time_entries.start_time', '>=', filters.start_time_from);
    if (filters.start_time_to) matching.where('time_entries.start_time', '<=', filters.start_time_to);
    readScope.apply(matching);
    const ids: string[] = await matching.pluck('time_entries.entry_id');

    return content(recordsExportBatches(ids, async (batch) => {
      const query = db.table('time_entries').whereIn('time_entries.entry_id', batch);
      db.tenantJoin(query, 'users', 'time_entries.user_id', 'users.user_id', { type: 'left' });
      db.tenantJoin(query, 'service_catalog', 'time_entries.service_id', 'service_catalog.service_id', { type: 'left' });
      db.tenantJoin(query, 'tickets', 'time_entries.work_item_id', 'tickets.ticket_id', {
        type: 'left', on: (join) => join.andOn('time_entries.work_item_type', '=', trx.raw('?', ['ticket'])),
      });
      db.tenantJoin(query, 'project_tasks', 'time_entries.work_item_id', 'project_tasks.task_id', {
        type: 'left', on: (join) => join.andOn('time_entries.work_item_type', '=', trx.raw('?', ['project_task'])),
      });
      const entries: Array<Record<string, any>> = await query
        .select(
          'time_entries.*',
          // A DATE is a calendar day; the driver would make it an instant in the time zone of this process.
          trx.raw("to_char(time_entries.work_date, 'YYYY-MM-DD') as work_date"),
          trx.raw(`CONCAT(users.first_name, ' ', users.last_name) as user_name`),
          'service_catalog.service_name',
          trx.raw('CASE WHEN tickets.ticket_id IS NOT NULL THEN tickets.title ELSE project_tasks.task_name END as work_item_title'),
          trx.raw(DURATION_HOURS),
          trx.raw('COALESCE(time_entries.billable_duration, 0) > 0 as is_billable'),
        )
        .orderBy('time_entries.start_time', 'desc').orderBy('time_entries.entry_id');
      return readScope.projectRows(entries);
    }));
  },
};
