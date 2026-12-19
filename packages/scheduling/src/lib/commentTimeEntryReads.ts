import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth';
import { workedMinutes } from '@alga-psa/core';
import { operationalTimeEntriesOnly, type IUser } from '@alga-psa/types';
import { resolveSeatViewerOperationalOnly } from '@alga-psa/shared/lib/humanWork/seatTimeScope';
import { resolveTimeEntryReadScope } from './timeEntryAuthorizationSql';
import { createTimeEntryReadAuthorizer } from './timeEntryReadAuthorizer';

export interface ReadCommentTimeEntriesParams {
  tenant: string;
  user: IUser;
  ticketId: string;
}

export interface CommentTimeEntryLink {
  comment_id: string;
  entry_id: string;
  minutes: number;
}

type LinkRow = { comment_id: string; entry_id: string; user_id: string; start_time: Date; end_time: Date };

/** An entry whose time is hidden from the reader has no duration to show. */
const DURATION_FIELDS = ['entry_id', 'start_time', 'end_time', 'billable_duration'];

/**
 * The time logged with a ticket's comments, limited to the entries the ticket's Time list would show
 * this reader individually. A ticket with no linked time costs one statement.
 */
export async function readCommentTimeEntries(
  db: Knex | Knex.Transaction,
  { tenant, user, ticketId }: ReadCommentTimeEntriesParams,
): Promise<CommentTimeEntryLink[]> {
  const scopedDb = tenantDb(db, tenant);
  const linkedEntries = () => {
    const query = scopedDb.table('comment_time_entries');
    scopedDb.tenantJoin(query, 'time_entries', 'comment_time_entries.entry_id', 'time_entries.entry_id');
    return query.where({ 'time_entries.work_item_type': 'ticket', 'time_entries.work_item_id': ticketId });
  };

  if (!await linkedEntries().first('comment_time_entries.entry_id')) return [];
  if (!await hasPermission(user, 'time_entry', 'read', db)) return [];

  const query = linkedEntries();
  (await resolveTimeEntryReadScope(db, tenant, user)).apply(query);
  if (await resolveSeatViewerOperationalOnly(db, tenant, user, ticketId)) operationalTimeEntriesOnly(query);
  const rows: LinkRow[] = await query
    .orderBy('time_entries.start_time', 'asc')
    .select(
      'comment_time_entries.comment_id',
      'time_entries.entry_id',
      'time_entries.user_id',
      'time_entries.start_time',
      'time_entries.end_time',
    );
  if (rows.length === 0) return [];

  const authorizeEntry = await createTimeEntryReadAuthorizer(db, tenant, user);
  const visible: CommentTimeEntryLink[] = [];
  for (const row of rows) {
    const { allowed, redactedFields } = await authorizeEntry(row);
    if (!allowed || redactedFields.some((field) => DURATION_FIELDS.includes(field))) continue;
    visible.push({ comment_id: row.comment_id, entry_id: row.entry_id, minutes: workedMinutes(row) });
  }
  return visible;
}
