import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { getConversation, isConversationUuid, type Conversation } from '@alga-psa/conversations/server';
import type { IComment } from '@alga-psa/types';
import './registerTicketConversationAccess';

/** Resolve and lock a named message inside the mutation transaction. The caller still
 * applies the ordinary rules for its operation. Missing and unreadable IDs return nothing. */
export async function resolveNamedCommentMutationTarget(
  trx: Knex.Transaction,
  tenant: string,
  user: { user_id: string },
  commentId: string,
): Promise<{ comment: IComment; conversation: Conversation } | undefined> {
  if (!isConversationUuid(commentId)) return;
  const db = tenantDb(trx, tenant);
  const query = db.table('comments as c').where({
    'c.comment_id': commentId,
    'c.is_internal': true,
    'c.publish_state': 'published',
  }).whereNull('c.deleted_at');
  const target = await db.tenantJoin(query, 'comment_threads as t', 'c.thread_id', 't.thread_id', {
    on: (join) => join.andOn('c.ticket_id', '=', 't.ticket_id'),
  }).where('t.is_internal', true).whereNotNull('t.conversation_id')
    .forUpdate('c')
    .first<IComment & { conversation_id: string; thread_audience: string | null }>(
      'c.*', 't.conversation_id', 't.collaboration_audience as thread_audience',
    );
  if (!target?.ticket_id) return;

  const { conversation_id, thread_audience, ...comment } = target;
  const conversation = await getConversation(trx, { tenant, userId: user.user_id },
    { tenant, ownerType: 'ticket', ownerId: target.ticket_id }, conversation_id);
  if (conversation && conversation.audience === thread_audience) return { comment, conversation };
}
