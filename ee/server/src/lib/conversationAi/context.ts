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

export interface ConversationAiRequest {
  /** Identity taken from the authenticated server session. */
  actor: ConversationActor;
  ticketId: string;
  output: ConversationAiOutput;
  candidateCommentIds: readonly string[];
}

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
}

export interface ConversationAiSnapshot {
  outputFingerprint: string;
  sources: { commentId: string; fingerprint: string }[];
}

export interface LoadedConversationAiContext {
  sources: ConversationAiSource[];
  snapshot: ConversationAiSnapshot;
}

const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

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
  trx: Knex.Transaction, { actor, ticketId, output, candidateCommentIds }: ConversationAiRequest,
): Promise<LoadedConversationAiContext | null> {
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

  const ids = [...new Set(candidateCommentIds.filter(isConversationUuid).map(id => id.toLowerCase()))];
  if (!ids.length) return { sources: [], snapshot };

  const query = db.table('comments as c').where('c.ticket_id', ticketId).whereIn('c.comment_id', ids)
    .where('c.publish_state', 'published').whereNull('c.deleted_at');
  db.tenantJoin(query, 'comment_threads as t', 't.thread_id', 'c.thread_id');
  db.tenantJoin(query, 'comments as root', 'root.comment_id', 't.root_comment_id', {
    on: join => join.andOn('root.thread_id', '=', 't.thread_id'),
  });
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

    sources.push({ commentId, text: row.note });
    snapshot.sources.push({ commentId, fingerprint: fingerprint([row, conversation]) });
  }
  return { sources, snapshot };
}
