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
  name: string;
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

interface AdmittedSource extends ConversationAiSource {
  threadId: string;
  createdAt: Date;
  fingerprint: string;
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

export async function admitConversationAiDestination(
  trx: Knex.Transaction, { actor, ticketId, output }: ConversationAiCoordinates, lockForPublication = false,
) {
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
  const ticketQuery = db.table('tickets').where('ticket_id', ticketId);
  if (lockForPublication) ticketQuery.forShare();
  const ticket = await ticketQuery.first(
    'ticket_id', 'client_id', 'board_id', 'entered_by', 'assigned_to', 'assigned_team_id',
    'billing_profile_id', 'contact_name_id', 'contact_group_id', 'attributes', 'entered_at',
  );
  if (!ticket || ticket.client_id !== access.ownerClientId) return null;
  const owner = { tenant, clientId: access.ownerClientId };
  const conversations = () => db.table<ConversationRow>('conversations')
    .where('owner_type', 'ticket').where('owner_id', ticketId)
    .select('conversation_id', 'kind', 'audience', 'revision', 'status', 'created_at', 'updated_at', 'name');

  let destination: ConversationRow | undefined;
  let audience: ContentAudience = 'requester';
  if (output.kind === 'conversation') {
    const destinationQuery = conversations().where('conversation_id', output.conversationId);
    // Publication increments attention_version for the question.
    if (lockForPublication) destinationQuery.forNoKeyUpdate();
    destination = await destinationQuery.first();
    if (!destination || destination.kind !== 'internal' || !isNamedAudience(destination.audience)) return null;
    audience = destination.audience;
  }
  if (!isContentAudienceVisible(audience, owner, access.reader)) return null;
  const readers = outputReaders(owner, audience, output);
  if (!readers.length) return null;
  const outputFingerprint = fingerprint([
    tenant, userId, access.reader, toTicketAuthorizationRecord(ticket), ticket.entered_at,
    output.kind, destination, audience, readers,
  ]);
  const visibleToAll = (sourceAudience: ContentAudience) =>
    isContentAudienceVisible(sourceAudience, owner, access.reader) &&
    readers.every(reader => isContentAudienceVisible(sourceAudience, owner, reader));

  return { db, conversations, visibleToAll, outputFingerprint };
}

type Admission = NonNullable<Awaited<ReturnType<typeof admitConversationAiDestination>>>;
type SourceSelection =
  | { commentIds: readonly string[]; lockForPublication: boolean; whole?: boolean }
  | { conversations: ConversationRow[] };

async function eligibleConversations(admission: Admission): Promise<ConversationRow[]> {
  return (await admission.conversations().orderBy(['name', 'conversation_id']))
    .filter(row => isNamedAudience(row.audience) && admission.visibleToAll(row.audience));
}

export async function discoverConversationAiSources(trx: Knex.Transaction, destination: ConversationAiCoordinates) {
  const admission = await admitConversationAiDestination(trx, destination);
  if (!admission) return null;
  return (await eligibleConversations(admission)).map(row => ({
    conversationId: row.conversation_id, name: row.name,
    audience: row.audience, createdAt: new Date(row.created_at).toISOString(),
  }));
}

async function readConversationAiSources(
  admission: Admission, ticketId: string, selection: SourceSelection,
): Promise<AdmittedSource[]> {
  const { db, conversations, visibleToAll } = admission;
  const query = db.table('comments as c').where('c.ticket_id', ticketId)
    .where('c.publish_state', 'published').whereNull('c.deleted_at');
  if ('commentIds' in selection) {
    query.whereIn('c.comment_id', selection.commentIds);
    if (selection.whole) query.whereRaw('octet_length(c.note) <= ?', [MAX_SYNTHESIS_MESSAGE_BYTES]);
    // Prevent edits, deletion and thread audience changes between the completion
    // snapshot and publication. A concurrent update after the snapshot aborts the run.
    if (selection.lockForPublication) query.forShare('c', 't', 'root');
  } else {
    query.whereIn('t.conversation_id', selection.conversations.map(row => row.conversation_id));
  }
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
  const namedQuery = conversations().whereIn('conversation_id', namedIds);
  if ('commentIds' in selection && selection.lockForPublication) namedQuery.forShare();
  const namedRows = 'conversations' in selection ? selection.conversations : namedIds.length ? await namedQuery : [];
  const named = new Map(namedRows.map(row => [row.conversation_id, row]));
  const byId = new Map(rows.map(row => [row.comment_id, row]));
  const ids = 'commentIds' in selection ? selection.commentIds : byId.keys();
  const sources: AdmittedSource[] = [];

  for (const commentId of ids) {
    const row = byId.get(commentId);
    if (!row || typeof row.note !== 'string') continue;
    const conversation = row.conversation_id ? named.get(row.conversation_id) : undefined;
    // Match the named reader's thread and message visibility before applying audience permissions.
    if (row.conversation_id && (!conversation || !isNamedAudience(conversation.audience) ||
        row.collaboration_audience !== conversation.audience || !row.is_internal || !row.comment_is_internal ||
        !visibleToAll(conversation.audience))) continue;
    if (!visibleToAll(resolveCommentAudienceForRead(row))) continue;

    sources.push({
      commentId, text: row.note, threadId: row.thread_id, createdAt: row.created_at,
      rootCommentId: row.root_comment_id, parentCommentId: row.parent_comment_id,
      fingerprint: fingerprint([row, conversation]),
    });
  }
  return sources;
}

function snapshotContext(
  outputFingerprint: string, sources: AdmittedSource[], modelSources = sources, whole = false,
): LoadedConversationAiContext {
  return {
    sources: modelSources.map(({ commentId, text, threadId, rootCommentId, parentCommentId, createdAt }) => ({
      commentId, text, ...(whole && { threadId, rootCommentId, parentCommentId, createdAt }),
    })),
    snapshot: {
      outputFingerprint,
      sources: sources.map(({ commentId, fingerprint }) => ({ commentId, fingerprint })),
    },
  };
}

/** Read a coherent database snapshot. The caller uses a fresh transaction at each boundary. */
export async function loadConversationAiContext(
  trx: Knex.Transaction, input: ConversationAiRequest, lockForPublication = false,
): Promise<LoadedConversationAiContext | null> {
  const admission = await admitConversationAiDestination(trx, input, lockForPublication);
  if (!admission) return null;
  const whole = 'sourceConversationId' in input;
  const { db } = admission;
  const { ticketId } = input;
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
  const sources = ids.length
    ? await readConversationAiSources(admission, ticketId, { commentIds: ids, lockForPublication, whole })
    : [];
  if (whole && sources.length !== ids.length) return null;
  return snapshotContext(admission.outputFingerprint, sources, sources, whole);
}

export async function loadAskAiContext(
  trx: Knex.Transaction, destination: ConversationAiCoordinates, selection: readonly string[] | undefined, budget: number,
): Promise<{ context: LoadedConversationAiContext; omittedThreads: number; omittedMessages: number } | null> {
  const admission = await admitConversationAiDestination(trx, destination);
  if (!admission) return null;
  const eligible = await eligibleConversations(admission);
  const selectedIds = selection && new Set(selection);
  const conversations = selectedIds ? eligible.filter(row => selectedIds.has(row.conversation_id)) : eligible;
  if (!conversations.length || (selection && conversations.length !== selection.length)) return null;

  const sources = await readConversationAiSources(admission, destination.ticketId, { conversations });
  // Only admitted messages contribute to recency. The first occurrence of a
  // thread in this ordering is its newest message. UUIDs break timestamp ties.
  sources.sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime() ||
    left.threadId.localeCompare(right.threadId) || left.commentId.localeCompare(right.commentId));
  const threads = new Map<string, AdmittedSource[]>();
  for (const source of sources) {
    const thread = threads.get(source.threadId) ?? [];
    thread.push(source);
    threads.set(source.threadId, thread);
  }

  // Count the UTF-8 bytes of the exact JSON sources array including its brackets
  // and commas. Skip whole threads that do not fit, then consider older ones.
  let used = 2;
  let omittedThreads = 0;
  let omittedMessages = 0;
  const included: AdmittedSource[] = [];
  for (const thread of threads.values()) {
    const bytes = thread.reduce((sum, { commentId, text }) =>
      sum + Buffer.byteLength(JSON.stringify({ commentId, text })) + 1, 0);
    const total = used + bytes - (included.length ? 0 : 1);
    if (total > budget) {
      omittedThreads++;
      omittedMessages += thread.length;
      continue;
    }
    used = total;
    included.push(...thread.reverse());
  }

  // Skipped messages still contribute to the published omission notice.
  return { context: snapshotContext(admission.outputFingerprint, sources, included), omittedThreads, omittedMessages };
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
