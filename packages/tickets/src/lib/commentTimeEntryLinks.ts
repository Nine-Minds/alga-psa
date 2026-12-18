import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth/rbac';
import { workedMinutes } from '@alga-psa/core';
import { resolveSeatViewerOperationalOnly } from '@alga-psa/shared/lib/humanWork/seatTimeScope';
import { isMspPrincipalUserType, type IComment, type IUser } from '@alga-psa/types';

/**
 * Adds the time logged with each comment, for MSP readers who may read time entries. Clients never
 * get it, and neither does a seat technician limited to operational time. A ticket with no linked
 * time costs one statement.
 */
export async function attachCommentTimeEntries<T extends Pick<IComment, 'comment_id'>>(
  trx: Knex | Knex.Transaction,
  tenant: string,
  user: IUser,
  ticketId: string,
  comments: T[],
): Promise<T[]> {
  if (comments.length === 0 || !isMspPrincipalUserType(user.user_type)) return comments;

  const scopedDb = tenantDb(trx, tenant);
  const query = scopedDb.table('comment_time_entries');
  scopedDb.tenantJoin(query, 'time_entries', 'comment_time_entries.entry_id', 'time_entries.entry_id');
  const rows: Array<{ comment_id: string; entry_id: string; start_time: Date; end_time: Date }> = await query
    .where({ 'time_entries.work_item_type': 'ticket', 'time_entries.work_item_id': ticketId })
    .orderBy('time_entries.start_time', 'asc')
    .select('comment_time_entries.comment_id', 'time_entries.entry_id', 'time_entries.start_time', 'time_entries.end_time');

  if (rows.length === 0) return comments;
  if (!await hasPermission(user, 'time_entry', 'read', trx)) return comments;
  if (await resolveSeatViewerOperationalOnly(trx, tenant, user, ticketId)) return comments;

  const byComment = new Map<string, NonNullable<IComment['time_entries']>>();
  for (const row of rows) {
    const linked = byComment.get(row.comment_id) ?? [];
    linked.push({ entry_id: row.entry_id, minutes: workedMinutes(row) });
    byComment.set(row.comment_id, linked);
  }
  return comments.map((comment) => {
    const linked = comment.comment_id ? byComment.get(comment.comment_id) : undefined;
    return linked ? { ...comment, time_entries: linked } : comment;
  });
}
