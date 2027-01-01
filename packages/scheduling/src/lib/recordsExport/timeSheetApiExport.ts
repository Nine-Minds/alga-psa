import { z } from 'zod';
import { hasPermission } from '@alga-psa/auth/rbac';
import { subjectFromServiceContext } from '@alga-psa/authorization/rest/serviceContextSubject';
import { tenantDb, type ServiceContext } from '@alga-psa/db';
import { apiRecordsContent } from '@alga-psa/shared/lib/recordsExport/apiRecords';
import {
  RecordsExportRefusedError,
  recordsExportBatches,
  type RecordsExportDefinition,
} from '@alga-psa/shared/lib/recordsExport/definition';
import { resolveTimeEntryReadScope } from '../timeEntryAuthorizationSql';
import { resolveTimeSheetReadScope } from '../timeSheetReadScope';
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

/** `GET /api/v1/time-sheets/export`: every sheet the caller may read; the entries counted and listed are those they may read. */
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
    const project = (row: Record<string, any>) =>
      fields?.length ? Object.fromEntries(fields.map((field) => [field, Object.hasOwn(row, field) ? row[field] : undefined])) : row;
    const content = (batches: AsyncIterable<Array<Record<string, any>>>) =>
      apiRecordsContent(format, batches, { fields: fields?.length ? fields : undefined });

    // Authorization is resolved before provider selection, as for every other time sheet read.
    const readScope = await resolveTimeSheetReadScope(trx, context, hasPermission);
    const delegated = await delegateRest({ tenant, userId: user.user_id }, 'sheets', 'exportTimeSheets', [filters, context], async () => readScope);
    if (delegated.handled) {
      const dateOf = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value ?? '')).slice(0, 10);
      const rows = (delegated.value as Array<Record<string, any>>).filter((row) => {
        if (filters.approval_statuses?.length && !filters.approval_statuses.includes(row.approval_status)) return false;
        if (filters.user_ids?.length && !filters.user_ids.includes(row.user_id)) return false;
        if (filters.period_ids?.length && !filters.period_ids.includes(row.period_id)) return false;
        if (filters.date_from && (row.period_start == null || dateOf(row.period_start) < filters.date_from.slice(0, 10))) return false;
        if (filters.date_to && (row.period_end == null || dateOf(row.period_end) > filters.date_to.slice(0, 10))) return false;
        return true;
      }).map(({ time_entries, comments, ...base }) => project({
        ...base,
        ...(filters.include_time_entries ? { time_entries: time_entries ?? [] } : {}),
        ...(filters.include_comments ? { comments: comments ?? [] } : {}),
      }));
      return content((async function* () { yield rows; })());
    }
    const entryScope = await resolveTimeEntryReadScope(trx, tenant, subjectFromServiceContext(context));

    const sheets = () => {
      const query = db.table('time_sheets');
      db.tenantJoin(query, 'time_periods', 'time_sheets.period_id', 'time_periods.period_id', { type: 'left' });
      return query.orderBy('time_periods.start_date', 'desc').orderBy('time_sheets.id');
    };
    const matching = sheets();
    if (readScope.subjectUserIds !== null) matching.whereIn('time_sheets.user_id', readScope.subjectUserIds);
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

    const bySheet = (children: Array<Record<string, any>>) => {
      const grouped = new Map<string, Array<Record<string, any>>>();
      for (const child of children) grouped.set(child.time_sheet_id, [...grouped.get(child.time_sheet_id) ?? [], child]);
      return grouped;
    };

    return content(recordsExportBatches(ids, async (batch) => {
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
      // A sheet lists its owner's entries only, as `GET /api/v1/time-sheets/:id/entries` does.
      const owners = new Map(rows.map((sheet) => [sheet.id, sheet.user_id]));
      const entries = filters.include_time_entries
        ? bySheet((await entriesOf(batch)).filter((entry: Record<string, any>) => entry.user_id === owners.get(entry.time_sheet_id)))
        : null;
      const comments = filters.include_comments ? bySheet(await commentsOf(batch)) : null;
      return rows.map((sheet) => {
        return project({
          ...sheet,
          ...(entries ? { time_entries: entries.get(sheet.id) ?? [] } : {}),
          ...(comments ? { comments: comments.get(sheet.id) ?? [] } : {}),
        });
      });
    }, SHEETS_PER_BATCH));
  },
};
