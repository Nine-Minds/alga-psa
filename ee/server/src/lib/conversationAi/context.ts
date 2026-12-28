import '@alga-psa/co-managed/seatAuthority';
import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isTicketConversationsProAvailable } from '@alga-psa/licensing';
import {
  CONVERSATION_AUDIENCES, isConversationUuid, isTicketConversationsOpen, type ConversationActor,
} from '@alga-psa/conversations/server';
import { nativeTicketConversationAccess } from '@alga-psa/tickets/lib/conversations/ticketAccessProvider';
import { toTicketAuthorizationRecord } from '@alga-psa/authorization/ticketRecordAuthorization';
import {
  isContentAudienceVisible, type ContentAudience, type ContentAudienceOwner, type ContentAudienceReader,
} from '@alga-psa/shared/lib/contentAudience';
import { resolveCommentAudienceForRead } from '@alga-psa/shared/lib/commentAudience';

export type ConversationAiOutput =
  | { kind: 'conversation'; conversationId: string }
  // Reserve for a prepared draft whose publication destination is the ticket's public stream.
  | { kind: 'ticket_stream' };

export type ConversationAiSelection =
  | { candidateCommentIds: readonly string[] }
  | { sourceConversationId: string | null };

export interface ConversationAiCoordinates {
  /** Identity taken from the authenticated server session. */
  actor: ConversationActor;
  ticketId: string;
  output: ConversationAiOutput;
}

export type ConversationAiRequest = ConversationAiCoordinates & ConversationAiSelection;

interface ConversationRow {
  conversation_id: string;
  kind: string;
  audience: (typeof CONVERSATION_AUDIENCES)[number];
  revision: number;
  status: string;
  created_at: Date;
  updated_at: Date;
}

interface SourceRow {
  comment_id: string;
  note: string | null;
  thread_id: string;
  root_comment_id: string;
  parent_comment_id: string | null;
  conversation_id: string | null;
  collaboration_audience: string | null;
  is_internal: boolean;
  root_is_internal: boolean;
  comment_is_internal: boolean;
  created_at: Date;
  updated_at: Date | null;
}

export interface ConversationAiSource {
  commentId: string;
  text: string;
  threadId?: string;
  rootCommentId?: string;
  parentCommentId?: string | null;
  createdAt?: Date;
}

export interface ConversationAiSnapshot {
  outputFingerprint: string;
  sources: { commentId: string; fingerprint: string }[];
}

export interface LoadedConversationAiContext {
  sources: ConversationAiSource[];
  snapshot: ConversationAiSnapshot;
}

const MAX_SOURCE_MESSAGES = 512;
export const MAX_SYNTHESIS_MESSAGE_BYTES = 10_000;

export const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function isNamedAudience(audience: ConversationRow['audience']): boolean {
  return CONVERSATION_AUDIENCES.includes(audience);
}

/**
 * Both sides have the same native ticket authorization boundary. These are the
 * possible reader organizations on that ticket, including those with no current
 * members. Record RBAC and scope only narrow these classes. The shared predicate
 * decides which of them can read each audience.
 */
function outputReaders(owner: ContentAudienceOwner, audience: ContentAudience, output: ConversationAiOutput) {
  const readers: ContentAudienceReader[] = [{ kind: 'staff', tenant: owner.tenant }];
  if (owner.clientId) readers.push({ kind: 'seat', tenant: owner.tenant, clientId: owner.clientId });
  if (output.kind === 'ticket_stream') readers.push({ kind: 'requester', tenant: owner.tenant });
  return readers.filter(reader => isContentAudienceVisible(audience, owner, reader));
}

/** Read a coherent database snapshot. The caller uses a fresh transaction at each boundary. */
export async function loadConversationAiContext(
  trx: Knex.Transaction, input: ConversationAiRequest,
): Promise<LoadedConversationAiContext | null> {
  const { actor, ticketId, output } = input;
  const { tenant, userId } = actor;
  if (![tenant, userId, ticketId].every(isConversationUuid) || actor.apiKeyId != null ||
      (output.kind !== 'ticket_stream' && (output.kind !== 'conversation' || !isConversationUuid(output.conversationId)))) {
    return null;
  }
  if (!await isTicketConversationsOpen(tenant, 'serve')) return null;

  // Native only, even if a shared-ticket conversation provider gets registered later.
  const access = await nativeTicketConversationAccess(trx, { tenant, ownerType: 'ticket', ownerId: ticketId }, actor);
  if (access.status !== 'allowed' || !access.canWrite || !await isTicketConversationsProAvailable(tenant)) return null;

  const db = tenantDb(trx, tenant);
  const ticket = await db.table('tickets').where('ticket_id', ticketId).first(
    'ticket_id', 'client_id', 'board_id', 'entered_by', 'assigned_to', 'assigned_team_id',
    'billing_profile_id', 'contact_name_id', 'contact_group_id', 'attributes', 'entered_at',
  );
  if (!ticket || ticket.client_id !== access.ownerClientId) return null;
  const owner = { tenant, clientId: access.ownerClientId };
  const conversations = () => db.table<ConversationRow>('conversations')
    .where('owner_type', 'ticket').where('owner_id', ticketId)
    .select('conversation_id', 'kind', 'audience', 'revision', 'status', 'created_at', 'updated_at');

  let destination: ConversationRow | undefined;
  let audience: ContentAudience = 'requester';
  if (output.kind === 'conversation') {
    destination = await conversations().where('conversation_id', output.conversationId).first();
    if (!destination || destination.kind !== 'internal' || !isNamedAudience(destination.audience)) return null;
    audience = destination.audience;
  }
  if (!isContentAudienceVisible(audience, owner, access.reader)) return null;
  const readers = outputReaders(owner, audience, output);
  if (!readers.length) return null;
  const snapshot: ConversationAiSnapshot = {
    outputFingerprint: fingerprint([
      tenant, userId, access.reader, toTicketAuthorizationRecord(ticket), ticket.entered_at,
      output.kind, destination, audience, readers,
    ]),
    sources: [],
  };

  const whole = 'sourceConversationId' in input;
  let ids: string[];
  if (whole) {
    const { sourceConversationId } = input;
    if (sourceConversationId !== null && !isConversationUuid(sourceConversationId)) return null;
    const membership = db.table('comments as c').where('c.ticket_id', ticketId)
      .where('c.publish_state', 'published').whereNull('c.deleted_at');
    db.tenantJoin(membership, 'comment_threads as t', 't.thread_id', 'c.thread_id');
    // Enumerate membership without any audience, root-visibility or body filters.
    const members: { comment_id: string }[] = await membership.where({
      't.ticket_id': ticketId, 't.conversation_id': sourceConversationId,
    }).orderBy(['c.created_at', 'c.comment_id']).limit(MAX_SOURCE_MESSAGES + 1).select('c.comment_id');
    if (members.length > MAX_SOURCE_MESSAGES) return null;
    ids = members.map(row => row.comment_id);
  } else {
    ids = [...new Set(input.candidateCommentIds.filter(isConversationUuid).map(id => id.toLowerCase()))];
  }
  if (!ids.length) return { sources: [], snapshot };

  const query = db.table('comments as c').where('c.ticket_id', ticketId).whereIn('c.comment_id', ids)
    .where('c.publish_state', 'published').whereNull('c.deleted_at');
  db.tenantJoin(query, 'comment_threads as t', 't.thread_id', 'c.thread_id');
  db.tenantJoin(query, 'comments as root', 'root.comment_id', 't.root_comment_id', {
    on: join => join.andOn('root.thread_id', '=', 't.thread_id'),
  });
  if (whole) query.whereRaw('octet_length(c.note) <= ?', [MAX_SYNTHESIS_MESSAGE_BYTES]);
  const rows: SourceRow[] = await query.where({
    't.ticket_id': ticketId, 'root.ticket_id': ticketId, 'root.publish_state': 'published',
  }).whereNull('root.deleted_at').select({
    comment_id: 'c.comment_id', note: 'c.note', thread_id: 'c.thread_id', parent_comment_id: 'c.parent_comment_id',
    root_comment_id: 't.root_comment_id', conversation_id: 't.conversation_id',
    collaboration_audience: 't.collaboration_audience', is_internal: 't.is_internal',
    root_is_internal: 'root.is_internal', comment_is_internal: 'c.is_internal',
    created_at: 'c.created_at', updated_at: 'c.updated_at',
  });

  const namedIds = [...new Set(rows.flatMap(row => row.conversation_id ? [row.conversation_id] : []))];
  const namedRows = namedIds.length ? await conversations().whereIn('conversation_id', namedIds) : [];
  const named = new Map(namedRows.map(row => [row.conversation_id, row]));
  const byId = new Map(rows.map(row => [row.comment_id, row]));
  const sources: ConversationAiSource[] = [];

  for (const commentId of ids) {
    const row = byId.get(commentId);
    if (!row || typeof row.note !== 'string') continue;
    const commentAudience = resolveCommentAudienceForRead(row);
    const conversation = row.conversation_id ? named.get(row.conversation_id) : undefined;
    if (row.conversation_id && (!conversation || !isNamedAudience(conversation.audience))) continue;

    const visible = (reader: ContentAudienceReader) =>
      isContentAudienceVisible(commentAudience, owner, reader) &&
      (!conversation || isContentAudienceVisible(conversation.audience, owner, reader));
    if (!visible(access.reader) || !readers.every(visible)) continue;

    sources.push({
      commentId, text: row.note,
      ...(whole && {
        threadId: row.thread_id, rootCommentId: row.root_comment_id,
        parentCommentId: row.parent_comment_id, createdAt: row.created_at,
      }),
    });
    snapshot.sources.push({ commentId, fingerprint: fingerprint([row, conversation]) });
  }
  if (whole && sources.length !== ids.length) return null;
  return { sources, snapshot };
}

/** Fence source edits and membership changes until the prepared draft commits. */
export async function lockWholeConversationSnapshot(
  trx: Knex.Transaction, { actor, ticketId, output, sourceConversationId }: ConversationAiCoordinates & {
    sourceConversationId: string | null;
  },
): Promise<void> {
  const db = tenantDb(trx, actor.tenant);
  // Both comment and thread inserts take a foreign-key lock on the ticket.
  await db.table('tickets').where('ticket_id', ticketId).forUpdate().select('ticket_id');
  await db.table('users').where('user_id', actor.userId).forShare().select('user_id');
  const conversationIds = [sourceConversationId, output.kind === 'conversation' ? output.conversationId : null]
    .filter(id => id !== null);
  await db.table('conversations').where('owner_type', 'ticket').where('owner_id', ticketId)
    .whereIn('conversation_id', conversationIds).orderBy('conversation_id').forShare().select('conversation_id');
  // Thread membership is immutable. A conflicting foreign-key lock also
  // prevents another comment from moving into a source thread during completion.
  const threads: { thread_id: string }[] = await db.table('comment_threads')
    .where({ ticket_id: ticketId, conversation_id: sourceConversationId })
    .orderBy('thread_id').forUpdate().select('thread_id');
  // Include unpublished/deleted rows, which could become visible through an update.
  await db.table('comments').where('ticket_id', ticketId)
    .whereIn('thread_id', threads.map(thread => thread.thread_id))
    .orderBy('comment_id').forShare().select('comment_id');
}
