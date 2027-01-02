/**
 * Per-viewer attention and the Done state. Every entry point applies the `serve` gate, the owner
 * access provider and the audience predicate. Reading, acknowledging and following need read
 * access; Done and reopen need write access. None of them touches the owning record.
 */
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { isConversationUuid } from './access';
import { changeConversationStatus, participantRow, PARTICIPANT_KEY } from './attention';
import { listConversations, requireReadableConversation } from './conversations';
import { activeDraftDestinations } from './drafts';
import { ConversationError } from './errors';
import type {
  Conversation, ConversationActor, ConversationAttention, ConversationFollowState, ConversationOwnerRef,
  ConversationStatus,
} from './types';

type Db = Knex | Knex.Transaction;

const sameTenant = (actor: ConversationActor, owner: ConversationOwnerRef) =>
  typeof actor?.tenant === 'string' && typeof owner?.tenant === 'string' &&
  actor.tenant.toLowerCase() === owner.tenant.toLowerCase();

async function requireViewable(db: Db, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string) {
  if (!sameTenant(actor, owner)) throw new ConversationError('CONVERSATION_NOT_FOUND');
  return requireReadableConversation(db, actor, owner, conversationId);
}

/** Counts per conversation in one statement. Own and deleted messages are not unread. */
async function unreadCounts(db: Db, actor: ConversationActor, owner: ConversationOwnerRef,
  conversationIds: string[]): Promise<Map<string, number>> {
  const scoped = tenantDb(db, owner.tenant);
  const events = scoped.table('conversation_message_events as event').whereIn('event.conversation_id', conversationIds);
  // Only what the conversation displays: see the ticket action that reads its messages.
  const displayed = scoped.tenantJoin(events, 'comments as message', 'event.comment_id', 'message.comment_id');
  const rows: Array<{ conversation_id: string; unread: string }> = await scoped
    .tenantJoin(displayed, 'conversation_participants as viewer', 'event.conversation_id', 'viewer.conversation_id', {
      type: 'left',
      on: (join) => join.andOnVal('viewer.user_id', '=', actor.userId),
    })
    .where({ 'message.ticket_id': owner.ownerId, 'message.publish_state': 'published', 'message.is_internal': true })
    .whereNull('message.deleted_at')
    .whereRaw('event.author_id IS DISTINCT FROM ?::uuid', [actor.userId])
    .whereRaw('event.position > COALESCE(viewer.read_position, 0)')
    .groupBy('event.conversation_id')
    .select('event.conversation_id')
    .count('* as unread');
  return new Map(rows.map((row) => [row.conversation_id, Number(row.unread)]));
}

/**
 * The viewer's state for every conversation they can read on an owner, oldest conversation first.
 * A fixed number of statements however many conversations there are. Empty when the viewer may
 * see nothing.
 */
export async function listConversationAttention(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef,
): Promise<ConversationAttention[]> {
  if (!sameTenant(actor, owner)) return [];
  const conversations = await listConversations(db, actor, owner);
  if (conversations.length === 0) return [];
  const ids = conversations.map((conversation) => conversation.conversationId);
  const participants: Array<{ conversation_id: string; read_position: number; follow_state: ConversationFollowState }> =
    await tenantDb(db, owner.tenant).table('conversation_participants')
      .where('user_id', actor.userId).whereIn('conversation_id', ids)
      .select('conversation_id', 'read_position', 'follow_state');
  const mine = new Map(participants.map((row) => [row.conversation_id, row]));
  const [unread, activeDrafts] = await Promise.all([
    unreadCounts(db, actor, owner, ids),
    activeDraftDestinations(db, actor, owner, ids),
  ]);
  return conversations.map(({ conversationId, status }) => ({
    conversationId, status,
    unreadCount: unread.get(conversationId) ?? 0,
    hasDraft: activeDrafts.has(conversationId),
    readPosition: mine.get(conversationId)?.read_position ?? 0,
    follow: mine.get(conversationId)?.follow_state ?? 'default',
  }));
}

/**
 * Marks read up to the newest of the messages the caller displayed. There is deliberately no
 * "latest" form: a message that arrived after the screen loaded stays unread. Ids that are not
 * events of this conversation are ignored without saying so. The position never moves back.
 */
export async function acknowledgeConversationMessages(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string,
  commentIds: readonly string[],
): Promise<void> {
  const { conversation } = await requireViewable(db, actor, owner, conversationId);
  const displayed = Array.isArray(commentIds) ? commentIds.filter(isConversationUuid) : [];
  if (displayed.length === 0) return;

  const scoped = tenantDb(db, conversation.tenant);
  const seen = await scoped.table('conversation_message_events')
    .where('conversation_id', conversation.conversationId)
    .whereRaw('comment_id = ANY(?::uuid[])', [displayed])
    .max('position as position')
    .first() as { position: number | null } | undefined;
  if (seen?.position == null) return;

  const now = new Date();
  await scoped.table('conversation_participants')
    .insert({
      ...participantRow({ ...conversation, userId: actor.userId }, now),
      read_position: seen.position,
    })
    .onConflict(PARTICIPANT_KEY)
    .merge({ read_position: seen.position, updated_at: now })
    .where('conversation_participants.read_position', '<', seen.position);
}

/** An explicit choice. Only `following: true` turns an earlier unfollow back on. */
export async function setConversationFollowing(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string, following: boolean,
): Promise<void> {
  const { conversation } = await requireViewable(db, actor, owner, conversationId);
  if (typeof following !== 'boolean') throw new ConversationError('INVALID_CONVERSATION');
  const follow_state: ConversationFollowState = following ? 'on' : 'off';
  const now = new Date();
  await tenantDb(db, conversation.tenant).table('conversation_participants')
    .insert({ ...participantRow({ ...conversation, userId: actor.userId }, now), follow_state })
    .onConflict(PARTICIPANT_KEY)
    .merge({ follow_state, updated_at: now });
}

/**
 * Marks a conversation Done or reopens it. Repeating either is harmless: `revision` moves only
 * when the status does. A conversation whose kind the tenant cannot use is read-only here too.
 */
export async function setConversationStatus(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string, status: ConversationStatus,
): Promise<Conversation> {
  return withTransaction(db as Knex, async (trx) => {
    const { conversation, canWrite } = await requireViewable(trx, actor, owner, conversationId);
    if (!canWrite) throw new ConversationError('CONVERSATION_FORBIDDEN');
    if (!conversation.kindRegistered) throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
    if (!conversation.canPost) throw new ConversationError('CONVERSATION_FORBIDDEN');
    if (status !== 'open' && status !== 'done') throw new ConversationError('INVALID_CONVERSATION');
    await changeConversationStatus(trx, conversation.tenant, conversation.conversationId, status, new Date());
    return (await requireViewable(trx, actor, owner, conversationId)).conversation;
  });
}
