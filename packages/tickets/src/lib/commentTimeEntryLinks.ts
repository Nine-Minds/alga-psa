import type { Knex } from 'knex';
import { isMspPrincipalUserType, type IComment, type IUser } from '@alga-psa/types';
import { getCommentTimeEntryReader } from './commentTimeEntryHooks';

/**
 * Adds the time logged with each comment, for MSP readers. Clients never get it. Scheduling's reader
 * decides which entries this reader may see; with none registered, no time is shown.
 */
export async function attachCommentTimeEntries<T extends Pick<IComment, 'comment_id'>>(
  trx: Knex | Knex.Transaction,
  tenant: string,
  user: IUser,
  ticketId: string,
  comments: T[],
): Promise<T[]> {
  const readTimeEntries = getCommentTimeEntryReader();
  if (!readTimeEntries || comments.length === 0 || !isMspPrincipalUserType(user.user_type)) return comments;

  const byComment = new Map<string, NonNullable<IComment['time_entries']>>();
  for (const { comment_id, entry_id, minutes } of await readTimeEntries(trx, { tenant, user, ticketId })) {
    byComment.set(comment_id, [...(byComment.get(comment_id) ?? []), { entry_id, minutes }]);
  }
  return comments.map((comment) => {
    const linked = comment.comment_id ? byComment.get(comment.comment_id) : undefined;
    return linked ? { ...comment, time_entries: linked } : comment;
  });
}
