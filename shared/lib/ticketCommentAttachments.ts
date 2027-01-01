import type { Knex } from 'knex';
import type { IUser } from '@alga-psa/types';
import { tenantDb, getConnection, registerAfterCommit } from '@alga-psa/db';
import { withCurrentWriteOrigin } from '@alga-psa/db/writeOrigin';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { createProjectActionDecider } from '@alga-psa/authorization/projectRecordAuthorization';
import { randomUUID } from 'node:crypto';
import { resolveTicketEventActor, scrubLegacyTicketIdActor, ticketEventActorFields } from '@alga-psa/event-schemas';
import { canReadTicket, canWriteTicket } from '@alga-psa/authorization/portal/ticketAccess.server';
import { COMMENT_UPLOAD_URL_PATTERN, commentAudienceVisibleSql, admitCommentAudienceReader, resolveCommentAudienceForRead, admitInternalReaderAudienceSql, isKnownStaffReader, mainStreamCommentSql, mainStreamThreadSql } from './commentAudience';
import { retainedCommentAuthorLabel } from './tickets/retainedCommentAuthor';
import { isContentAudienceVisible } from './contentAudience';
import { resolveContactBoardRestriction } from '../models/contactGroupMembership';

type Connection = Knex | Knex.Transaction;

type CommentPublisher = (event: any, options?: { eventId: string; strict: boolean }) => Promise<void>;

/** Author identity a comment row carries; enough to name the sender of an inbound email. */
export interface CommentAuthorSource {
  contact_id?: string | null;
  user_id?: string | null;
  actor_display_name?: string | null;
  actor_organization_name?: string | null;
  metadata?: unknown;
}

function commentEmailMetadata(metadata: unknown): Record<string, unknown> | null {
  const parsed = typeof metadata === 'string' ? (() => { try { return JSON.parse(metadata); } catch { return null; } })() : metadata;
  const email = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).email : null;
  return email && typeof email === 'object' ? email as Record<string, unknown> : null;
}

/**
 * The single display rule for a comment's author. Inbound email comments often
 * match no contact and no user; name the actual sender rather than a placeholder.
 */
export async function resolveCommentAuthorDisplay(conn: Connection, tenant: string, comment: CommentAuthorSource): Promise<string> {
  const db = tenantDb(conn, tenant);
  if (comment.contact_id) {
    const contact = await db.table('contacts').select('full_name').where({ contact_name_id: comment.contact_id }).first();
    if (contact?.full_name) return contact.full_name;
  }
  if (comment.user_id) {
    const user = await db.table('users').select('first_name', 'last_name').where({ user_id: comment.user_id }).first();
    const name = user ? `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() : '';
    if (name) return name;
  }
  // A retained writer (an imported comment's original author) has neither a
  // user nor a contact; the attribution carried on the row names them.
  const retained = retainedCommentAuthorLabel(comment);
  if (retained) return retained;
  const email = commentEmailMetadata(comment.metadata);
  for (const key of ['fromName', 'fromAddress', 'matchedAddress'] as const) {
    const value = email?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return 'System';
}

/** Reuse the scheduled publication outbox columns for immediate comments, including raw transactions. */
export async function persistCommentPublication(trx: Knex.Transaction, event: any, publish?: CommentPublisher): Promise<void> {
  if (!trx.isTransaction) throw new Error('Comment publication intent requires a transaction');
  const { tenantId, commentId = event.payload.comment?.id } = event.payload;
  const db = tenantDb(trx, tenantId);
  const comment = await db.table('comments').where({ comment_id: commentId }).forUpdate().first();
  if (!comment || comment.deleted_at || comment.publish_state !== 'published') return;
  const eventId = comment.scheduled_publish_event_id || randomUUID();
  await db.table('comments').where({ comment_id: commentId }).update({
    scheduled_publish_event_id: eventId,
    comment_publication_payload: comment.comment_publication_payload || JSON.stringify(withCurrentWriteOrigin({ ...event.payload, commentId })),
  });
  if (publish) registerAfterCommit(trx, async () => {
    await dispatchCommentPublication(await getConnection(tenantId), tenantId, commentId, publish);
  }, `comment-publication:${commentId}`);
}

/**
 * What a scheduled comment stores for the job that publishes it: the whole event where the thread
 * is labelled, otherwise only the origin of this write. The rest is then built at publish time.
 */
export function scheduledCommentPublicationColumns(payload: object = {}): { comment_publication_payload?: string } {
  const stored = withCurrentWriteOrigin(payload);
  return Object.keys(stored).length > 0 ? { comment_publication_payload: JSON.stringify(stored) } : {};
}

export async function dispatchCommentPublication(conn: Connection, tenant: string, commentId: string, publish: CommentPublisher): Promise<void> {
  const db = tenantDb(conn, tenant);
  // A named conversation never publishes a ticket comment event.
  const comment = await db.table('comments').where({ comment_id: commentId, publish_state: 'published' })
    .whereRaw('?', [mainStreamCommentSql(conn as Knex, 'comments')])
    .whereNull('deleted_at').whereNull('scheduled_publish_dispatched_at').first();
  if (!comment?.scheduled_publish_event_id || !comment.comment_publication_payload) return;
  // Intents persisted before ticket events stopped using the ticket id as the actor
  // carry userId/actorUserId === ticketId. Heal them (a narrow data fix, not a schema rule).
  const payload = scrubLegacyTicketIdActor(comment.comment_publication_payload);
  const { userId: persistedUserId, actorType: persistedActorType, actorUserId: _u, actorContactId: _c, actorReference: persistedReference, ...persisted } = payload;
  // Intents persisted before the producer-side fix can be missing the author
  // identity the event schema requires. Heal them here from the comment row so
  // they publish instead of failing validation on every reconcile pass.
  const author = payload.comment?.author ?? await resolveCommentAuthorDisplay(conn, tenant, comment);
  // Identity comes from the persisted real user, else the comment row. No ticket-id fallback.
  // A qualified (foreign) author has no local user row; keep its persisted collaborator reference.
  const actor = persistedActorType === 'COLLABORATOR' && persistedReference
    ? { actorType: 'COLLABORATOR' as const, actorReference: persistedReference }
    : resolveTicketEventActor({ userId: persistedUserId ?? comment.user_id, contactId: comment.contact_id });
  await publish({ eventType: 'TICKET_COMMENT_ADDED', payload: { ...persisted,
    ...ticketEventActorFields(actor),
    // The persisted audience (set only on shared-work threads) survives into the published
    // event; a non-requester audience can never be republished as public.
    comment: { ...payload.comment, content: comment.note,
      isInternal: payload.comment?.audience && payload.comment.audience !== 'requester' ? true : comment.is_internal, author },
  } }, { eventId: comment.scheduled_publish_event_id, strict: true });
  await db.table('comments').where({ comment_id: commentId, scheduled_publish_event_id: comment.scheduled_publish_event_id })
    .whereNull('scheduled_publish_dispatched_at').update({ scheduled_publish_dispatched_at: conn.fn.now() });
}

/** The boards a portal user's contact groups limit them to; null = not limited, empty = no board. */
export async function resolvePortalUserBoardRestriction(conn: Connection, tenant: string, userId: string): Promise<string[] | null> {
  const db = tenantDb(conn, tenant);
  const query = db.table('users as u');
  db.tenantJoin(query, 'contacts as c', 'c.contact_name_id', 'u.contact_id');
  const contact = await query.where('u.user_id', userId).first('c.contact_name_id', 'c.client_id') as
    { contact_name_id: string; client_id: string | null } | undefined;
  return contact ? resolveContactBoardRestriction(conn, tenant, contact) : [];
}

/**
 * Apply before DISTINCT, pagination and counts; other document associations cannot bypass this gate.
 * `boardIds` comes from `resolvePortalUserBoardRestriction`: resolved up front so the filter carries a
 * literal list instead of one more correlated subquery for Citus to push down.
 */
export function applyPublicCommentAttachmentFilter(query: Knex.QueryBuilder, conn: Connection, tenant: string, userId: string, boardIds: string[] | null, alias = 'd') {
  const db = tenantDb(conn, tenant);
  const managed = db.table('ticket_comment_attachments as ca').select('ca.attachment_id')
    .whereRaw('?? = ??', ['ca.document_id', `${alias}.document_id`]);
  const publicRows = managed.clone().where('ca.state', 'attached');
  db.tenantJoin(publicRows, 'comments as cc', 'cc.comment_id', 'ca.comment_id');
  db.tenantJoin(publicRows, 'comment_threads as ct', 'ct.thread_id', 'cc.thread_id');
  publicRows.whereRaw('?', [mainStreamThreadSql(conn as Knex, 'ct')]);
  db.tenantJoin(publicRows, 'tickets as tk', 'tk.ticket_id', 'ca.ticket_id');
  db.tenantJoin(publicRows, 'contacts as cp', 'cp.client_id', 'tk.client_id');
  db.tenantJoin(publicRows, 'users as cu', 'cu.contact_id', 'cp.contact_name_id');
  publicRows.whereRaw('?? = ??', ['cc.ticket_id', 'ca.ticket_id']).whereRaw('?? = ??', ['ct.ticket_id', 'ca.ticket_id'])
    .where({ 'cc.publish_state': 'published', 'cc.is_internal': false, 'ct.is_internal': false,
      'cu.user_id': userId, 'cu.user_type': 'client', 'cu.is_inactive': false }).whereNull('cc.deleted_at');
  if (boardIds !== null) publicRows.whereIn('tk.board_id', boardIds);
  return query.where(builder => builder.whereNotExists(managed).orWhereExists(publicRows));
}
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** Only server upload URLs are claim candidates; ordinary links never adopt documents. */
export function commentAttachmentFileIds(note: unknown): string[] {
  if (typeof note !== 'string') return [];
  const matches = note.matchAll(new RegExp(`${COMMENT_UPLOAD_URL_PATTERN.prefix}(${UUID})${COMMENT_UPLOAD_URL_PATTERN.suffix}`, 'gi'));
  return [...new Set(Array.from(matches, match => match[1].toLowerCase()))];
}

/** Thin adapters over the canonical record-scope ticket predicates; see portal/ticketAccess.server. */
export const canAccessAttachmentTicket = (conn: Connection, tenant: string, userId: string, ticketId: string): Promise<boolean> =>
  canReadTicket(conn, tenant, userId, ticketId, { allowServiceRequestSubmissionLink: true });

/** Write-side gate: attaching, uploading and reconciling need the ticket's update scope, not just read. */
export const canWriteAttachmentTicket = (conn: Connection, tenant: string, userId: string, ticketId: string): Promise<boolean> =>
  canWriteTicket(conn, tenant, userId, ticketId, { allowServiceRequestSubmissionLink: true });

export async function isPublicAttachmentComment(conn: Connection, tenant: string, commentId: string, ticketId: string): Promise<boolean> {
  const db = tenantDb(conn, tenant);
  const comment = await db.table('comments').where({ comment_id: commentId, ticket_id: ticketId }).first();
  if (!comment || comment.deleted_at || comment.is_internal || comment.publish_state !== 'published') return false;
  const thread = await db.table('comment_threads').where({ thread_id: comment.thread_id, ticket_id: ticketId })
    .whereRaw('?', [mainStreamThreadSql(conn as Knex, 'comment_threads')]).first();
  return Boolean(thread && !thread.is_internal);
}

/** Must run inside the comment transaction. Row locks serialize competing claims. */
export async function reconcileCommentAttachments(trx: Connection, tenant: string, commentId: string, actorId: string): Promise<void> {
  if (!trx.isTransaction) throw new Error('Attachment reconciliation requires the comment transaction');
  const db = tenantDb(trx, tenant);
  const comment = await db.table('comments').where({ comment_id: commentId }).forUpdate().first();
  if (!comment) throw new Error('Attachment comment not found');
  const fileIds = commentAttachmentFileIds(comment.note);
  const docs = fileIds.length ? await db.table('documents').whereIn('file_id', fileIds).select('document_id') : [];
  const documentIds = docs.map(d => d.document_id);
  const rows = await db.table('ticket_comment_attachments').where(builder => {
    builder.where('comment_id', commentId);
    if (documentIds.length) builder.orWhereIn('document_id', documentIds);
  }).orderBy('attachment_id').forUpdate();
  if (!rows.length) return;
  if (!await canWriteAttachmentTicket(trx, tenant, actorId, comment.ticket_id)) throw new Error('Attachment ticket access denied');
  for (const row of rows) {
    const retained = documentIds.includes(row.document_id) && !comment.deleted_at && comment.publish_state !== 'canceled';
    if (retained) {
      if (row.ticket_id !== comment.ticket_id || (row.comment_id && row.comment_id !== commentId)) {
        throw new Error('Attachment belongs to another ticket or comment');
      }
      if (!row.comment_id && (row.state !== 'draft' || row.created_by !== actorId || new Date(row.expires_at).getTime() <= Date.now())) {
        throw new Error('Attachment draft is expired or belongs to another user');
      }
      await db.table('ticket_comment_attachments').where({ attachment_id: row.attachment_id }).update({ comment_id: commentId, state: 'attached' });
      await db.table('comment_attachment_drafts').where({ entity_type: 'ticket', entity_id: row.ticket_id, document_id: row.document_id })
        .update({ comment_id: commentId, state: 'attached' });
    } else if (row.comment_id === commentId) {
      await db.table('ticket_comment_attachments').where({ attachment_id: row.attachment_id }).update({ state: 'removed' });
      await db.table('comment_attachment_drafts').where({ entity_type: 'ticket', entity_id: row.ticket_id, document_id: row.document_id })
        .update({ state: 'removed' });
    }
  }
}

/**
 * The user an attachment is read for: their id, or the user row the request loaded. The row lets
 * a client user and an internal user no seat assignment binds (`isKnownStaffReader`) pass the
 * unmapped-document check with no statement; a bare id is always checked.
 */
export type AttachmentReader = string | { user_id: string; user_type?: string; seat_reader?: boolean | null };

/** An additional gate, never an alternative to existing document authorization. */
export async function canReadCommentAttachment(
  conn: Connection, tenant: string, reader: AttachmentReader, documentId: string,
  ticketAccess?: Map<string, Promise<boolean>>,
  { allowSubmissionLink = true } = {},
): Promise<boolean> {
  const userId = typeof reader === 'string' ? reader : reader.user_id;
  const db = tenantDb(conn, tenant);
  const scopedDraft = await db.table('comment_attachment_drafts').where({ document_id: documentId }).first();
  if (scopedDraft?.entity_type === 'project_task') {
    if (scopedDraft.state === 'draft') {
      return scopedDraft.created_by === userId && new Date(scopedDraft.expires_at).getTime() > Date.now();
    }
    if (scopedDraft.state !== 'attached' || !scopedDraft.comment_id) return false;
    const comment = await db.table('project_task_comments as c')
      .where({ 'c.task_comment_id': scopedDraft.comment_id, 'c.task_id': scopedDraft.entity_id })
      .whereNull('c.deleted_at')
      .first('c.task_comment_id', 'c.thread_id');
    if (!comment) return false;
    const thread = await db.table('comment_threads').where({ thread_id: comment.thread_id, project_task_id: scopedDraft.entity_id })
      .whereNull('ticket_id').first('collaboration_audience', 'is_internal');
    if (!thread) return false;
    const user = await db.table('users').where({ user_id: userId }).first();
    if (!user) return false;
    const readerAudience = await admitCommentAudienceReader(conn, tenant, {
      userId,
      userType: user.user_type,
      seatReader: user.seat_reader,
    });
    if (!readerAudience) return false;
    const task = await db.table('project_tasks as pt')
      .where({ 'pt.task_id': scopedDraft.entity_id })
      .modify(query => db.tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id'))
      .modify(query => db.tenantJoin(query, 'projects as p', 'pp.project_id', 'p.project_id'))
      .first('p.project_id', 'p.client_id', 'p.assigned_to');
    if (!task) return false;
    const authorizationUser = typeof reader === 'string'
      ? null
      : { ...user, ...reader, tenant, user_id: userId, user_type: user.user_type } as IUser;
    if (!authorizationUser || !await hasPermission(authorizationUser, 'project_task', 'read', conn)) return false;
    // LEVERAGE: pattern project-record-read — Project task comment reads and document retrieval must make the same parent-project decision.
    const decideProject = await createProjectActionDecider(conn, tenant, authorizationUser, 'read');
    if (!(await decideProject(task)).allowed) return false;
    const audience = resolveCommentAudienceForRead(thread);
    return isContentAudienceVisible(audience, { tenant, clientId: task.client_id }, readerAudience);
  }
  const row = await db.table('ticket_comment_attachments').where({ document_id: documentId }).first();
  if (!row) {
    // No attachment row: an ordinary Documents upload keeps its original policy, except that an
    // internal reader also needs every comment that names the file in its note (a legacy inline
    // image) to be visible to them. Other readers are not decided here, and neither is an
    // internal user known to be staff.
    if (typeof reader !== 'string' && ((reader.user_type !== undefined && reader.user_type !== 'internal') || isKnownStaffReader(reader))) return true;
    const audience = admitInternalReaderAudienceSql(conn, tenant, userId);
    if (!audience) return true;
    const found = await db.table('users').where({ user_id: userId, user_type: 'internal' })
      .first(conn.raw('(?) as document_visible', [audience.documentVisible(conn.raw('?::uuid', [documentId]))]));
    return !found || found.document_visible === true;
  }
  // Callers filtering many attachments share one decision per ticket.
  let access = ticketAccess?.get(row.ticket_id);
  if (!access) {
    access = allowSubmissionLink
      ? canAccessAttachmentTicket(conn, tenant, userId, row.ticket_id)
      : canReadTicket(conn, tenant, userId, row.ticket_id);
    ticketAccess?.set(row.ticket_id, access);
  }
  if (!await access) return false;
  const user = await db.table('users').where({ user_id: userId }).first();
  if (row.state === 'draft') return row.created_by === userId && new Date(row.expires_at).getTime() > Date.now();
  if (row.state !== 'attached' || !row.comment_id) return false;
  // An internal reader also needs the parent comment's audience: MSP staff read every audience, a
  // seat technician only what their organization may. Decided in the comment read itself.
  // `null` for an internal user means the row just read says no seat assignment binds them: staff.
  const audience = user?.user_type === 'internal' ? admitInternalReaderAudienceSql(conn, tenant, user) : null;
  const comment = await db.table('comments').where({ comment_id: row.comment_id, ticket_id: row.ticket_id })
    .whereRaw('?', [mainStreamCommentSql(conn as Knex, 'comments')])
    .first('comments.*', ...(audience ? [
      conn.raw('(?) as audience_visible', [audience.commentVisible('comments.comment_id')]),
      // Every owner, not only this row's comment: the same rule the activity list applies.
      conn.raw('(?) as document_visible', [audience.documentVisible(conn.raw('?::uuid', [documentId]))]),
    ] : []));
  if (!comment || comment.deleted_at || comment.publish_state === 'canceled') return false;
  if (audience) return comment.audience_visible === true && comment.document_visible === true;
  if (user?.user_type === 'internal') return true;
  if (!user || user.is_inactive || !await isPublicAttachmentComment(conn, tenant, row.comment_id, row.ticket_id)) return false;
  if (!await db.table('documents').where({ document_id: documentId, is_client_visible: true }).first('document_id')) return false;
  const query = db.table('comments as c').where({ 'c.comment_id': row.comment_id, 'c.ticket_id': row.ticket_id });
  db.tenantJoin(query, 'comment_threads as ct', 'ct.thread_id', 'c.thread_id');
  db.tenantJoin(query, 'comments as rc', 'rc.comment_id', 'ct.root_comment_id', { type: 'left' });
  return Boolean(await query
    // Citus rejects this comparison inside the outer join. The requester audience needs a root row anyway.
    .whereRaw('?? = ??', ['rc.ticket_id', 'c.ticket_id'])
    .whereRaw('?', [mainStreamThreadSql(conn, 'ct')])
    .whereRaw('?', [
      commentAudienceVisibleSql(conn, { kind: 'requester', tenant }, { thread: 'ct', root: 'rc', comment: 'c', ownerTenant: 'c.tenant' }),
    ]).first('c.comment_id'));
}

function commentAttachmentRows(conn: Connection, tenant: string, ticketId: string, commentId: string) {
  const db = tenantDb(conn, tenant);
  const query = db.table('ticket_comment_attachments as a').where({ 'a.ticket_id': ticketId, 'a.comment_id': commentId, 'a.state': 'attached' });
  db.tenantJoin(query, 'documents as d', 'a.document_id', 'd.document_id');
  return query.select('d.document_id', 'd.file_id', 'd.document_name', 'd.mime_type', 'd.file_size').orderBy('a.attachment_id');
}

export async function listPublishedCommentAttachments(conn: Connection, tenant: string, ticketId: string, commentId: string) {
  if (!await isPublicAttachmentComment(conn, tenant, commentId, ticketId)) return [];
  return commentAttachmentRows(conn, tenant, ticketId, commentId);
}

/**
 * The attached files of one comment for a mail recipient the caller has already admitted to that
 * comment's audience. A public comment lists exactly what `listPublishedCommentAttachments` does;
 * an internal note lists its files only for an internal reader, because staff who are sent the
 * note are sent its files. Drafts and removed rows are never listed either way.
 */
export async function listAudienceCommentAttachments(
  conn: Connection, tenant: string, ticketId: string, commentId: string, options: { internalReader?: boolean } = {},
) {
  if (!options.internalReader) return listPublishedCommentAttachments(conn, tenant, ticketId, commentId);
  const comment = await tenantDb(conn, tenant).table('comments').where({ comment_id: commentId, ticket_id: ticketId })
    .whereRaw('?', [mainStreamCommentSql(conn as Knex, 'comments')]).first();
  if (!comment || comment.deleted_at || comment.publish_state !== 'published') return [];
  return commentAttachmentRows(conn, tenant, ticketId, commentId);
}

/** Tombstone abandoned uploads; leave documents, associations and shared storage intact. */
export async function expireCommentAttachmentDrafts(conn: Connection, tenant: string): Promise<number> {
  const legacyCount = await tenantDb(conn, tenant).table('ticket_comment_attachments')
    .where({ state: 'draft' }).where('expires_at', '<=', new Date()).update({ state: 'removed' });
  await tenantDb(conn, tenant).table('comment_attachment_drafts')
    .whereIn('entity_type', ['ticket', 'project_task']).where({ state: 'draft' })
    .where('expires_at', '<=', new Date()).update({ state: 'removed' });
  return legacyCount;
}

export async function filterReadableCommentAttachments<T extends { document_id: string }>(conn: Connection, tenant: string, reader: AttachmentReader, documents: T[]): Promise<T[]> {
  const ticketAccess = new Map<string, Promise<boolean>>();
  const allowed = await Promise.all(documents.map(doc => canReadCommentAttachment(conn, tenant, reader, doc.document_id, ticketAccess)));
  return documents.filter((_, index) => allowed[index]);
}

export async function withdrawCommentAttachments(conn: Connection, tenant: string, commentId: string) {
  if (!conn.isTransaction) throw new Error('Attachment withdrawal requires the comment transaction');
  const db = tenantDb(conn, tenant);
  const withdrawn = await db.table('ticket_comment_attachments').where({ comment_id: commentId })
    .update({ state: 'removed' }).returning('document_id');
  if (!withdrawn.length) return;

  await db.table('comment_attachment_drafts').where({ entity_type: 'ticket' })
    .whereIn('document_id', withdrawn.map(row => row.document_id)).update({ state: 'removed' });
}
