import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { resolveCommentAudienceForRead, type AudienceRow } from '@alga-psa/shared/lib/commentAudience';
import { isContentAudienceVisible } from '@alga-psa/shared/lib/contentAudience';
import { isConversationUuid, resolveConversationAccess } from './access';
import { getConversation } from './conversations';
import { ConversationError } from './errors';
import { isTicketConversationsOpen } from './gate';
import type { ConversationActor, ConversationOwnerRef } from './types';

type Db = Knex | Knex.Transaction;

export function isShareTicket(actor: ConversationActor, owner: ConversationOwnerRef): boolean {
  return owner?.ownerType === 'ticket' &&
    [owner.tenant, owner.ownerId, actor?.tenant, actor?.userId].every(isConversationUuid) &&
    actor.tenant.toLowerCase() === owner.tenant.toLowerCase();
}

/** Ticket deletion locks the owner before deleting draft, comment and file rows. */
export async function holdConversationTicket(trx: Knex.Transaction, owner: ConversationOwnerRef): Promise<void> {
  if (owner.ownerType !== 'ticket') return;
  const ticket = await tenantDb(trx, owner.tenant).table('tickets').where('ticket_id', owner.ownerId)
    .forKeyShare().first('ticket_id');
  if (!ticket) throw new ConversationError('CONVERSATION_NOT_FOUND');
}

interface MessageRow extends AudienceRow {
  comment_id: string;
  conversation_id: string | null;
  note: string;
  revision: Date;
}

/** Resolves the stream from the persisted thread. The ticket and thread joins pin replies too. */
export async function readShareMessage(db: Db, actor: ConversationActor, owner: ConversationOwnerRef, commentId: string) {
  if (!isShareTicket(actor, owner) || !isConversationUuid(commentId)) return null;
  if (!await isTicketConversationsOpen(owner.tenant, 'serve') &&
      !await isTicketConversationsOpen(owner.tenant, 'start')) return null;
  // A published message's audience is independent of the reader's ability to update its ticket.
  const access = await resolveConversationAccess(owner, actor, { db, readOnly: true });
  if (access.status !== 'allowed') return null;

  const scoped = tenantDb(db, owner.tenant);
  const messages = scoped.table('comments as message').where({
    'message.ticket_id': owner.ownerId, 'message.comment_id': commentId, 'message.publish_state': 'published',
  }).whereNull('message.deleted_at');
  scoped.tenantJoin(messages, 'comment_threads as thread', 'message.thread_id', 'thread.thread_id', {
    on: join => join.andOn('message.ticket_id', '=', 'thread.ticket_id'),
  });
  scoped.tenantJoin(messages, 'comments as root', 'thread.root_comment_id', 'root.comment_id', {
    on: join => join.andOn('thread.thread_id', '=', 'root.thread_id').andOn('thread.ticket_id', '=', 'root.ticket_id'),
  });
  const row: MessageRow | undefined = await messages.first(
    'message.comment_id', 'thread.conversation_id', 'message.note',
    db.raw('COALESCE(message.updated_at, message.created_at) AS revision'),
    'thread.is_internal', 'thread.collaboration_audience',
    'root.is_internal as root_is_internal', 'message.is_internal as comment_is_internal',
  );
  if (!row || !isContentAudienceVisible(resolveCommentAudienceForRead(row),
    { tenant: owner.tenant, clientId: access.ownerClientId }, access.reader)) return null;

  if (row.conversation_id !== null) {
    const conversation = await getConversation(db, actor, owner, row.conversation_id, { readOnly: true });
    if (!conversation || conversation.audience !== row.collaboration_audience) return null;
  }
  return row;
}
