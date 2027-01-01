import type { Knex } from 'knex';
import { z } from 'zod';
import { subjectFromServiceContext } from '@alga-psa/authorization/rest/serviceContextSubject';
import { tenantDb, type ServiceContext } from '@alga-psa/db';
import { apiRecordsContent } from '@alga-psa/shared/lib/recordsExport/apiRecords';
import {
  RecordsExportRefusedError,
  recordsExportBatches,
  type RecordsExportDefinition,
} from '@alga-psa/shared/lib/recordsExport/definition';
import { resolveTimeEntryReadScope } from '../timeEntryAuthorizationSql';
import { toApiTimeSheetRow } from '../timeSheetApiRow';
import { delegateRest } from '../timeSource/registry';

/** A sheet can carry a week of entries, so fewer sheets than rows make a batch. */
const SHEETS_PER_BATCH = 100;

const paramsSchema = z.object({
  approval_statuses: z.array(z.string()).optional(),
  user_ids: z.array(z.string()).optional(),
  period_ids: z.array(z.string()).optional(),
  date_from: z.string().optional(),
  date_to: z.string().optional(),
  include_time_entries: z.boolean().optional(),
  include_comments: z.boolean().optional(),
  fields: z.array(z.string()).optional(),
});
type TimeSheetExportParams = z.infer<typeof paramsSchema>;

/** `GET /api/v1/time-sheets/export`: every sheet; the entries on it, counted and listed, are those the caller may read. */
export const timeSheetApiExport: RecordsExportDefinition = {
  source: 'api.time_sheets',
  origin: 'api',
  resource: 'time_sheet',
  formats: ['csv', 'json'],
  parseParams(raw) {
    const params = paramsSchema.safeParse(raw);
    if (!params.success) throw new RecordsExportRefusedError('INVALID', 'The time sheet filters are not valid.');
    return params.data;
  },
  fileName: () => 'time-sheets',
  async open({ trx, tenant, user, apiKeyId, params, format }) {
    const filters = params as TimeSheetExportParams;
    const fields = filters.fields?.filter(Boolean);
    const db = tenantDb(trx, tenant);
    const context: ServiceContext = { tenant, userId: user.user_id, user, apiKeyId };
    const entryScope = await resolveTimeEntryReadScope(trx, tenant, subjectFromServiceContext(context));

    const sheets = () => {
      const query = db.table('time_sheets');
      db.tenantJoin(query, 'time_periods', 'time_sheets.period_id', 'time_periods.period_id', { type: 'left' });
      return query.orderBy('time_periods.start_date', 'desc').orderBy('time_sheets.id');
    };
    const matching = sheets();
    if (filters.approval_statuses?.length) matching.whereIn('time_sheets.approval_status', filters.approval_statuses);
    if (filters.user_ids?.length) matching.whereIn('time_sheets.user_id', filters.user_ids);
    if (filters.period_ids?.length) matching.whereIn('time_sheets.period_id', filters.period_ids);
    if (filters.date_from) matching.where('time_periods.start_date', '>=', filters.date_from);
    if (filters.date_to) matching.where('time_periods.end_date', '<=', filters.date_to);
    const ids: string[] = await matching.pluck('time_sheets.id');

    const entryAggregate = (expression: string) => {
      const entries = db.table('time_entries').where('time_entries.time_sheet_id', trx.raw('time_sheets.id'));
      entryScope.apply(entries);
      return entries.select(trx.raw(expression)).toQuery();
    };
    /** What hangs on each sheet. A registered non-native time source may own a sheet; the rest is read in one query. */
    const perSheet = async (method: string, batch: string[], native: (sheetIds: string[]) => Knex.QueryBuilder) => {
      const bySheet = new Map<string, unknown[]>();
      const own: string[] = [];
      for (const id of batch) {
        const delegated = await delegateRest({ tenant, userId: user.user_id }, 'sheets', method, [id, context]);
        bySheet.set(id, delegated.handled ? delegated.value : []);
        if (!delegated.handled) own.push(id);
      }
      for (const row of own.length ? await native(own) : []) bySheet.get(row.time_sheet_id)!.push(row);
      return bySheet;
    };
    const entriesOf = (sheetIds: string[]) => {
      const query = db.table('time_entries').whereIn('time_entries.time_sheet_id', sheetIds);
      entryScope.apply(query);
      return query.select('time_entries.*', trx.raw("to_char(time_entries.work_date, 'YYYY-MM-DD') as work_date")).orderBy('time_entries.start_time');
    };
    const commentsOf = (sheetIds: string[]) => {
      const query = db.table('time_sheet_comments').whereIn('time_sheet_comments.time_sheet_id', sheetIds);
      db.tenantJoin(query, 'users', 'time_sheet_comments.user_id', 'users.user_id', { type: 'left' });
      return query
        .select('time_sheet_comments.*', trx.raw(`CONCAT(users.first_name, ' ', users.last_name) as user_name`))
        .orderBy('time_sheet_comments.created_at', 'desc');
    };

    return apiRecordsContent(format, recordsExportBatches(ids, async (batch) => {
      const query = sheets().whereIn('time_sheets.id', batch);
      db.tenantJoin(query, 'users', 'time_sheets.user_id', 'users.user_id', { type: 'left' });
      db.tenantJoin(query, 'users as approvers', 'time_sheets.approved_by', 'approvers.user_id', { type: 'left' });
      const rows: Array<Record<string, any>> = (await query.select(
        'time_sheets.*',
        trx.raw(`CONCAT(users.first_name, ' ', users.last_name) as user_name`),
        trx.raw(`CONCAT(approvers.first_name, ' ', approvers.last_name) as approver_name`),
        'time_periods.start_date as period_start',
        'time_periods.end_date as period_end',
        trx.raw(`(${entryAggregate('SUM(billable_duration) / 60.0')}) as total_hours`),
        trx.raw(`(${entryAggregate('SUM(CASE WHEN billable_duration > 0 THEN billable_duration ELSE 0 END) / 60.0')}) as billable_hours`),
        trx.raw(`(${entryAggregate('COUNT(*)')}) as entry_count`),
      )).map(toApiTimeSheetRow);
      const entries = filters.include_time_entries ? await perSheet('getTimeSheetEntries', batch, entriesOf) : null;
      const comments = filters.include_comments ? await perSheet('getTimeSheetComments', batch, commentsOf) : null;
      return rows.map((sheet) => {
        const row: Record<string, any> = {
          ...sheet,
          ...(entries ? { time_entries: entries.get(sheet.id) } : {}),
          ...(comments ? { comments: comments.get(sheet.id) } : {}),
        };
        return fields?.length ? Object.fromEntries(fields.map((field) => [field, Object.hasOwn(row, field) ? row[field] : undefined])) : row;
      });
    }, SHEETS_PER_BATCH), { fields: fields?.length ? fields : undefined });
  },
};
