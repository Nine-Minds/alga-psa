/**
 * What a client caller may still change: a comment they can see right now.
 *
 * The check holds row locks to the end of the caller's transaction, so a thread
 * cannot be made private between the check and the write. Lock order matches the
 * audience commands: ticket, thread, then comments.
 *
 * The ticket is taken only FOR KEY SHARE, the lock a foreign-key check takes.
 * Co-managed commands hold their ticket FOR UPDATE before the thread, so taking
 * it after the thread would deadlock on our first insert that references the
 * ticket. Native replies update the ticket after the thread; KEY SHARE does not
 * conflict with that update.
 *
 * Comment rows are taken with NOWAIT. A staff reply in flight holds a key-share
 * lock on its parent and then updates the thread; waiting for the parent while
 * holding the thread would deadlock with it, and Postgres could abort the reply
 * rather than us. So on a refusal everything taken here is released (savepoint),
 * and the locks are taken again.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { commentAudienceVisibleSql, mainStreamThreadSql } from '@alga-psa/shared/lib/commentAudience';
import type { IComment } from '@alga-psa/types';
import { isUuidShaped } from '@alga-psa/validation';
import { applyTicketVisibilityFilter, getClientContactVisibilityContext } from './clientPortalVisibility.server';

const LOCK_NOT_AVAILABLE = '55P03';
const LOCK_ATTEMPTS = 10;

/** `reason` is 'ticket' only for the caller's own visible comment on a ticket they may no longer act on. */
export class PortalCommentRefusedError extends Error {
  constructor(readonly reason: 'comment' | 'ticket' = 'comment') {
    super('Comment not found or not authorized');
    this.name = 'PortalCommentRefusedError';
  }
}

/**
 * Lock the ticket's key and a comment thread, then whatever `lockRows` takes with NOWAIT inside it.
 * `lockThread` is 'update' for a reply, whose insert may take that strength on
 * the thread anyway; an edit or delete leaves key-share locks alone.
 */
export async function lockThreadThenRows(
  trx: Knex.Transaction,
  tenant: string,
  { ticketId, threadId }: { ticketId: string; threadId: string },
  lockThread: 'update' | 'no key update',
  lockRows: (savepoint: Knex.Transaction, thread: { root_comment_id: string } | undefined) => Promise<void>,
): Promise<void> {
  await tenantDb(trx, tenant).table('tickets').where({ ticket_id: ticketId }).forKeyShare().first('ticket_id');
  for (let attempt = 1; ; attempt++) {
    try {
      await trx.transaction(async (savepoint) => {
        const query = tenantDb(savepoint, tenant).table('comment_threads').where({ thread_id: threadId });
        const thread = await (lockThread === 'update' ? query.forUpdate() : query.forNoKeyUpdate())
          .first('root_comment_id');
        await lockRows(savepoint, thread);
      });
      return;
    } catch (error) {
      if ((error as { code?: string }).code !== LOCK_NOT_AVAILABLE || attempt >= LOCK_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(10 * 2 ** attempt, 250)));
    }
  }
}

/**
 * The comment, if the requester can see it: published, not deleted, outside a
 * named conversation, and requester audience on thread, root and comment alike.
 * Run it as its own statement after the locks, so it reads what they protect.
 */
export function requesterVisibleCommentQuery(trx: Knex.Transaction, tenant: string, commentId: string) {
  const db = tenantDb(trx, tenant);
  const query = db.table('comments as c');
  db.tenantJoin(query, 'comment_threads as thread', 'c.thread_id', 'thread.thread_id');
  db.tenantJoin(query, 'comments as root', 'root.comment_id', 'thread.root_comment_id');
  return query
    .where({ 'c.comment_id': commentId, 'c.publish_state': 'published' })
    .whereNull('c.deleted_at')
    .whereRaw('?', [mainStreamThreadSql(trx, 'thread')])
    .whereRaw('?? = ??', ['thread.ticket_id', 'c.ticket_id'])
    .whereRaw('?? = ??', ['root.ticket_id', 'c.ticket_id'])
    .whereRaw('?', [commentAudienceVisibleSql(trx, { kind: 'requester', tenant }, { thread: 'thread', root: 'root', comment: 'c', ownerTenant: 'c.tenant' })]);
}

/**
 * Lock a client caller's own comment for an edit or delete and return it, or
 * throw PortalCommentRefusedError. RBAC stays with the caller.
 */
export async function lockPortalCommentForMutation(
  trx: Knex.Transaction,
  input: { tenant: string; userId: string; contactId: string | null | undefined; commentId: string; operation: 'edit' | 'delete' },
): Promise<IComment> {
  const { tenant, userId, contactId, commentId, operation } = input;
  if (!trx.isTransaction) throw new Error('A portal comment change requires the caller transaction');
  if (!contactId || !isUuidShaped(commentId)) throw new PortalCommentRefusedError();
  const db = tenantDb(trx, tenant);

  // Only finds the rows to lock; nothing is decided from this read.
  const located = await db.table('comments').where({ comment_id: commentId }).first('ticket_id', 'thread_id');
  if (!located?.ticket_id) throw new PortalCommentRefusedError();

  await lockThreadThenRows(trx, tenant, { ticketId: located.ticket_id, threadId: located.thread_id }, 'no key update', async (savepoint, thread) => {
    if (!thread) return;
    const scoped = tenantDb(savepoint, tenant);
    // FOR UPDATE for edits too: attachment reconciliation takes it on the edited comment.
    await scoped.table('comments').whereIn('comment_id', [thread.root_comment_id, commentId])
      .orderBy('comment_id').forUpdate().noWait().select('comment_id');
    // Deleting a root nobody replied to deletes its thread row as well.
    if (operation === 'delete' && thread.root_comment_id === commentId
      && !await scoped.table('comments').where({ parent_comment_id: commentId }).first('comment_id')) {
      await scoped.table('comment_threads').where({ thread_id: located.thread_id }).forUpdate().noWait().first('thread_id');
    }
  });

  const comment: IComment | undefined = await requesterVisibleCommentQuery(trx, tenant, commentId)
    .where({ 'c.thread_id': located.thread_id, 'c.user_id': userId, 'c.is_system_generated': false })
    .whereNull('c.actor_reference_id')
    .whereNull('c.actor_display_name')
    .first('c.*');
  if (!comment) throw new PortalCommentRefusedError();

  const visibility = await getClientContactVisibilityContext(trx, tenant, contactId);
  const ticket = await db.table('tickets as t')
    .where({ 't.ticket_id': comment.ticket_id, 't.client_id': visibility.clientId })
    .modify((query: Knex.QueryBuilder) => {
      // Without `sharedWorkspaceTickets`: a shared-workspace colleague may read, not change.
      applyTicketVisibilityFilter(query, visibility, { boardColumn: 't.board_id', contactColumn: 't.contact_name_id', billingProfileColumn: 't.billing_profile_id', watchListColumn: 't.attributes', contactGroupColumn: 't.contact_group_id' });
    })
    .first('t.ticket_id');
  if (!ticket) throw new PortalCommentRefusedError('ticket');

  return comment;
}
