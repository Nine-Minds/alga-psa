import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb, withSavepoint, withTransaction } from '@alga-psa/db';
import { mainStreamThreadSql } from '@alga-psa/shared/lib/commentAudience';
import { EMPTY_CONVERSATION_EDITOR_CONTENT } from './limits';
import { isConversationUuid, resolveConversationAccess } from './access';
import { assertConversationPostable } from './conversations';
import { ConversationError } from './errors';
import { isTicketConversationsOpen, requireTicketConversations } from './gate';
import { prepareConversationMessageFiles } from './messageFiles';
import { publishConversationMessage } from './messages';
import type { ConversationFileStorage, PublicationManifestEntry } from './files/types';
import { publishShareFiles } from './shareFiles';
import { ConversationFileError } from './files/errors';
import { recordConversationShare, shareProvenance } from './shareLineage';
import { holdConversationTicket } from './shareMessageAccess';
import type {
  ConsumePreparedConversationDraftInput, ConversationActor, ConversationDraft, ConversationDraftPayload, ConversationMessagePublication,
  ConversationOwnerRef, DraftExtensionValue, PublishConversationDraftInput, SaveConversationDraftInput,
} from './types';

type Db = Knex | Knex.Transaction;

interface DraftRow {
  revision: number;
  provenance: unknown;
  content: string | null;
  parent_comment_id: string | null;
  selected_files: string[] | null;
  extension_fields: Record<string, DraftExtensionValue> | null;
  consumed_revision: number | null;
  consumed_comment_id: string | null;
  updated_at: Date;
}

// On globalThis: the edition registers at boot, which may load a different copy of this module than
// the server action that saves a draft.
const EXTENSION_FIELDS = Symbol.for('alga-psa.conversations.draftExtensionFields');
const extensionFields: Map<string, (value: unknown) => boolean> =
  ((globalThis as unknown as Record<symbol, Map<string, (value: unknown) => boolean> | undefined>)[EXTENSION_FIELDS] ??= new Map());

/** Extensions register their own payload validators on the server. */
export function registerConversationDraftExtensionField(name: string, validate: (value: unknown) => boolean): void {
  extensionFields.set(name, validate);
}

function assertRevision(revision: unknown): asserts revision is number {
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0 || revision > 2147483647) {
    throw new ConversationError('INVALID_CONVERSATION_DRAFT');
  }
}

async function authorize(db: Db, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string | null) {
  if (![owner?.tenant, owner?.ownerId, actor?.tenant, actor?.userId].every(isConversationUuid) ||
      actor.tenant.toLowerCase() !== owner.tenant.toLowerCase()) {
    throw new ConversationError('CONVERSATION_NOT_FOUND');
  }
  if (conversationId !== null) {
    const destination = await assertConversationPostable(db, actor, owner, conversationId);
    if (!destination.kind.audiences.includes(destination.conversation.audience)) {
      throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
    }
    return destination.kind;
  }

  // Preparing a main-stream draft is also available on admitted tenants with no named conversation yet.
  if (!await isTicketConversationsOpen(owner.tenant, 'serve')) await requireTicketConversations(owner.tenant, 'start');
  const access = await resolveConversationAccess(owner, actor, { db });
  if (access.status === 'unsupported') throw new ConversationError('CONVERSATION_NOT_SUPPORTED');
  if (access.status !== 'allowed') throw new ConversationError('CONVERSATION_NOT_FOUND');
  if (!access.canWrite) throw new ConversationError('CONVERSATION_FORBIDDEN');
  return null;
}

function destinationKey(actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string | null) {
  return { owner_type: owner.ownerType, owner_id: owner.ownerId, author_id: actor.userId, conversation_id: conversationId };
}

function drafts(db: Db, owner: ConversationOwnerRef) {
  return tenantDb(db, owner.tenant).table('conversation_drafts');
}

/** Only call with conversation IDs already authorized for this actor and owner. */
export async function activeDraftDestinations(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef, readableIds: string[],
): Promise<Set<string>> {
  const rows: Array<{ conversation_id: string }> = await drafts(db, owner)
    .where({ owner_type: owner.ownerType, owner_id: owner.ownerId, author_id: actor.userId })
    .whereIn('conversation_id', readableIds)
    .whereNotNull('content')
    .select('conversation_id');
  return new Set(rows.map(({ conversation_id }) => conversation_id));
}

function requireActive(row: DraftRow | undefined, revision: number): DraftRow & { content: string } {
  if (!row || row.revision !== revision || row.content === null) {
    throw new ConversationError('CONVERSATION_DRAFT_CONFLICT');
  }
  return row as DraftRow & { content: string };
}

const CLEARED_PAYLOAD = {
  content: null, parent_comment_id: null, selected_files: null, extension_fields: null, provenance: null,
};

function nextRevision(revision: number) {
  return { revision: revision + 1, updated_at: new Date() };
}

function draftPayload(row: DraftRow & { content: string }): ConversationDraftPayload {
  return {
    content: row.content, parentCommentId: row.parent_comment_id, selectedFileIds: row.selected_files ?? [],
    extensionFields: row.extension_fields ?? {},
  };
}

/**
 * For a kind-owned transaction that has already established publication authority. Of the selected
 * files, `shared` are the copies a share prepared for this draft and `attachmentIds` the rest;
 * `publishConversationMessage` and its bound writers take them apart the same way.
 */
export async function lockConversationDraftRevision(
  trx: Knex.Transaction, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string, revision: number,
) {
  assertRevision(revision);
  const draft = () => drafts(trx, owner).where(destinationKey(actor, owner, conversationId));
  const row = requireActive(await draft().forUpdate().first(), revision);
  const { shared, attachmentIds } = await draftFileSelection(trx, owner, row);
  const origin = shareProvenance(row.provenance);
  return {
    payload: draftPayload(row),
    shared,
    attachmentIds,
    /** In the transaction that published `commentId`: records where shared content came from. */
    async consume(commentId: string) {
      if (origin) await recordConversationShare(trx, owner, commentId, conversationId, origin, Boolean(shared));
      // Named drafts record the consumed revision in their message publication receipt.
      const count = await draft().where({ revision }).update({ ...CLEARED_PAYLOAD, ...nextRevision(revision) });
      if (count !== 1) throw new ConversationError('CONVERSATION_DRAFT_CONFLICT');
    },
  };
}

export async function getConversationDraft(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string | null,
  options?: { includeContentFormat: boolean },
): Promise<ConversationDraft> {
  await authorize(db, actor, owner, conversationId);
  const row: DraftRow | undefined = await drafts(db, owner).where(destinationKey(actor, owner, conversationId)).first();
  return {
    revision: row?.revision ?? 0,
    ...(options?.includeContentFormat && row && row.content !== null &&
      (row.provenance as { preparedRevision?: number } | null)?.preparedRevision === row.revision
      ? { contentFormat: 'plain-text' as const } : {}),
    payload: row?.content != null ? draftPayload({ ...row, content: row.content }) : null,
  };
}

/** Names of the author's selected share copies while they are still private to the draft. */
export async function describePreparedConversationDraftFiles(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string, fileIds: string[],
) {
  if (!fileIds.length) return [];
  await authorize(db, actor, owner, conversationId);
  const row: DraftRow | undefined = await drafts(db, owner).where(destinationKey(actor, owner, conversationId)).first();
  const operationId = shareProvenance(row?.provenance)?.fileOperationId;
  const selected = row?.selected_files?.filter(id => fileIds.includes(id)) ?? [];
  if (!operationId || !selected.length) return [];
  const scoped = tenantDb(db, owner.tenant);
  const ownerScope = { owner_type: 'conversation', owner_id: conversationId, conversation_id: conversationId, actor_user_id: actor.userId };
  const receipt = await scoped.table('conversation_file_publications')
    .where({ ...ownerScope, operation_id: operationId, status: 'prepared' }).first('operation_id');
  if (!receipt) return [];
  const files = await scoped.table('conversation_files')
    .where({ ...ownerScope, publication_operation_id: operationId, status: 'ready' })
    .whereIn('file_id', selected).whereNull('discarded_at').whereNull('purged_at')
    .select('file_id', 'file_name', 'file_size');
  return files.map(file => ({ fileId: file.file_id as string, fileName: file.file_name as string, size: Number(file.file_size) }));
}

/**
 * Holds the selected files until the save commits, so file cleanup skips them, and refuses one it
 * already discarded. A row cleanup holds first is read again after it commits, which needs READ
 * COMMITTED. Lock order: the draft row, then files by id. Ids without a file row are accepted.
 */
async function holdSelectedFiles(trx: Knex.Transaction, owner: ConversationOwnerRef, fileIds: readonly string[]) {
  if (!fileIds.length) return;
  const files: Array<{ discarded_at: Date | null; purged_at: Date | null }> = await tenantDb(trx, owner.tenant)
    .table('conversation_files').whereIn('file_id', [...fileIds]).orderBy('file_id').forShare()
    .select('discarded_at', 'purged_at');
  if (files.some((file) => file.discarded_at || file.purged_at)) throw new ConversationFileError('FILE_NOT_FOUND');
}

/** The destination index arbitrates revision-zero writes. Updates compare and advance in one statement. */
async function writeDraftRevision(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string | null,
  expectedRevision: number, payload: {
    content: string | null;
    parent_comment_id: string | null;
    selected_files: string | null;
    extension_fields: string | null;
    provenance?: string | null;
  }, requireEmpty = false, selectedFileIds: readonly string[] = [],
): Promise<number> {
  return db.transaction(async (trx) => {
    await authorize(trx, actor, owner, conversationId);
    const key = destinationKey(actor, owner, conversationId);
    const update = { ...payload, ...nextRevision(expectedRevision) };
    if (expectedRevision === 0) {
      const [saved] = await drafts(trx, owner).insert({
        ...key, ...update, tenant: owner.tenant, draft_id: randomUUID(), created_at: update.updated_at,
      }).onConflict(['tenant', 'owner_type', 'owner_id', 'author_id', 'conversation_id']).ignore().returning('revision');
      if (!saved) throw new ConversationError('CONVERSATION_DRAFT_CONFLICT');
    } else {
      const current = drafts(trx, owner).where(key).where('revision', expectedRevision);
      if (requireEmpty) current.whereNull('content');
      const updated = await current.update(update);
      if (updated !== 1) throw new ConversationError('CONVERSATION_DRAFT_CONFLICT');
    }
    await holdSelectedFiles(trx, owner, selectedFileIds);
    // The unique check, update or file lock can wait for a competing writer.
    await authorize(trx, actor, owner, conversationId);
    return update.revision;
  });
}

export async function saveConversationDraft(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string | null,
  input: SaveConversationDraftInput,
): Promise<number> {
  return saveDraft(db, actor, owner, conversationId, input);
}

/** Server-authored provenance stays outside the ordinary draft payload. */
export async function savePreparedConversationDraft(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string | null,
  input: { content: string; expectedRevision: number; confirmedReplacementRevision?: number; selectedFileIds?: string[] },
  provenance: Readonly<Record<string, DraftExtensionValue>>,
): Promise<number> {
  return saveDraft(db, actor, owner, conversationId, {
    expectedRevision: input.expectedRevision,
    payload: { content: input.content, parentCommentId: null, selectedFileIds: input.selectedFileIds ?? [], extensionFields: {} },
  }, {
    provenance: JSON.stringify({ ...provenance, preparedRevision: input.expectedRevision + 1 }),
    requireEmpty: input.confirmedReplacementRevision !== input.expectedRevision,
  });
}

async function saveDraft(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string | null,
  input: SaveConversationDraftInput, prepared?: { provenance: string; requireEmpty: boolean },
): Promise<number> {
  assertRevision(input?.expectedRevision);
  const payload = input?.payload;
  if (!payload || typeof payload.content !== 'string' || payload.content.includes('\0') ||
      /\p{Surrogate}/u.test(payload.content) ||
      (payload.parentCommentId !== null && !isConversationUuid(payload.parentCommentId)) ||
      !Array.isArray(payload.selectedFileIds) || !Array.from(payload.selectedFileIds).every(isConversationUuid) ||
      !payload.extensionFields || typeof payload.extensionFields !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(payload.extensionFields)) ||
      Object.entries(payload.extensionFields).some(([name, value]) => !extensionFields.get(name)?.(value))) {
    throw new ConversationError('INVALID_CONVERSATION_DRAFT');
  }

  return writeDraftRevision(db, actor, owner, conversationId, input.expectedRevision, {
    content: payload.content,
    parent_comment_id: payload.parentCommentId, selected_files: JSON.stringify(payload.selectedFileIds),
    extension_fields: JSON.stringify(payload.extensionFields),
    ...(prepared && { provenance: prepared.provenance }),
  }, prepared?.requireEmpty, payload.selectedFileIds);
}

export async function discardConversationDraft(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string | null, expectedRevision: number,
): Promise<number> {
  assertRevision(expectedRevision);
  // An initial discard also fences an in-flight first autosave.
  return writeDraftRevision(db, actor, owner, conversationId, expectedRevision, CLEARED_PAYLOAD);
}

async function firstDraftPublication(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string, input: PublishConversationDraftInput,
): Promise<ConversationMessagePublication | null> {
  const first = await tenantDb(db, owner.tenant).table('conversation_message_publications').where({
    ...destinationKey(actor, owner, conversationId), operation_id: input.operationId,
  }).first('draft_revision', 'comment_id', 'thread_id');
  if (!first) return null;
  if (first.draft_revision !== input.revision) throw new ConversationError('CONVERSATION_OPERATION_CONFLICT');
  if (!first.thread_id) throw new Error('Conversation publication receipt is incomplete');
  return { commentId: first.comment_id, threadId: first.thread_id };
}

/** Split the saved selection between the prepared share copies and ordinary attachments. */
async function draftFileSelection(db: Db, owner: ConversationOwnerRef, draft: DraftRow) {
  const operationId = shareProvenance(draft.provenance)?.fileOperationId;
  const fileIds = (draft.selected_files ?? []).map(id => id.toLowerCase());
  if (!operationId || !fileIds.length) return { attachmentIds: fileIds };
  const receipt: { manifest: string | PublicationManifestEntry[] } | undefined = await tenantDb(db, owner.tenant)
    .table('conversation_file_publications').where({ operation_id: operationId }).first('manifest');
  if (!receipt) return { attachmentIds: fileIds };
  const manifest: PublicationManifestEntry[] = typeof receipt.manifest === 'string'
    ? JSON.parse(receipt.manifest) : receipt.manifest;
  const copied = new Set(manifest.map(file => file.fileId));
  const sharedIds = fileIds.filter(id => copied.has(id));
  return {
    shared: sharedIds.length ? { operationId, fileIds: sharedIds } : undefined,
    attachmentIds: fileIds.filter(id => !copied.has(id)),
  };
}

/**
 * Copies the selected files of the requested revision before the publish transaction opens. A
 * revision is never reused, so the transaction's revision check also pins the files copied here.
 * A published operation is left to the transaction's replay: its draft no longer names any file.
 */
async function prepareDraftFiles(
  db: Knex, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string,
  input: PublishConversationDraftInput, storage: ConversationFileStorage,
): Promise<void> {
  await authorize(db, actor, owner, conversationId);
  const row: DraftRow | undefined = await drafts(db, owner).where(destinationKey(actor, owner, conversationId)).first();
  if (!row || row.revision !== input.revision || row.content === null || !row.selected_files?.length) return;
  const { attachmentIds } = await draftFileSelection(db, owner, row);
  if (!attachmentIds.length) return;
  await prepareConversationMessageFiles(db, actor, owner, conversationId,
    { operationId: input.operationId, content: row.content, fileIds: attachmentIds }, storage);
}

/**
 * Publishes the stored revision, with its selected files. `storage` copies those files and is
 * only used outside a transaction: a caller holding one prepares them beforehand with
 * `prepareConversationMessageFiles`.
 */
export async function publishConversationDraft(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string, input: PublishConversationDraftInput,
  storage?: ConversationFileStorage,
): Promise<ConversationMessagePublication> {
  assertRevision(input?.revision);
  if (!isConversationUuid(conversationId) || !isConversationUuid(input?.operationId)) {
    throw new ConversationError('INVALID_CONVERSATION_DRAFT');
  }

  if (storage && !db.isTransaction) {
    try {
      await prepareDraftFiles(db as Knex, actor, owner, conversationId, input, storage);
    } catch (error) {
      // A concurrent retry may have published while this one was copying.
      await authorize(db, actor, owner, conversationId);
      if (!await firstDraftPublication(db, actor, owner, conversationId, input)) throw error;
    }
  }

  const write = async (trx: Knex.Transaction): Promise<ConversationMessagePublication> => {
    await authorize(trx, actor, owner, conversationId);
    await holdConversationTicket(trx, owner);
    const key = destinationKey(actor, owner, conversationId);
    const row: DraftRow | undefined = await drafts(trx, owner).where(key).forUpdate().first();
    // A concurrent publication can clear the row while we wait. Resolve current authority
    // and inspect its immutable receipt before requiring an active revision.
    const kind = await authorize(trx, actor, owner, conversationId);
    if (kind?.kind !== 'internal' || kind.publish !== 'post') {
      throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
    }
    const first = await firstDraftPublication(trx, actor, owner, conversationId, input);
    if (first) return first;

    const draft = requireActive(row, input.revision);
    const origin = shareProvenance(draft.provenance);
    const fileIds = draft.selected_files ?? [];
    const { shared } = await draftFileSelection(trx, owner, draft);
    const content = origin && fileIds.length > 0 && draft.content.trim() === ''
      ? EMPTY_CONVERSATION_EDITOR_CONTENT : draft.content;
    const publication = await publishConversationMessage(trx, actor, owner, conversationId, {
      operationId: input.operationId, content, fileIds,
    }, draft.parent_comment_id, draft.revision, shared);
    if (origin) await recordConversationShare(trx, owner, publication.commentId, conversationId, origin, Boolean(shared));
    await drafts(trx, owner).where(key).update({ ...CLEARED_PAYLOAD, ...nextRevision(draft.revision) });
    return publication;
  };
  return db.isTransaction ? withSavepoint(db as Knex.Transaction, write) : withTransaction(db, write);
}

export async function consumePreparedConversationDraft(
  db: Db, actor: ConversationActor, owner: ConversationOwnerRef, input: ConsumePreparedConversationDraftInput,
): Promise<void> {
  assertRevision(input?.revision);
  if (!isConversationUuid(input?.commentId)) throw new ConversationError('INVALID_CONVERSATION_DRAFT');

  return db.transaction(async (trx) => {
    await authorize(trx, actor, owner, null);
    if (owner.ownerType !== 'ticket') throw new ConversationError('CONVERSATION_NOT_SUPPORTED');
    await holdConversationTicket(trx, owner);
    const key = destinationKey(actor, owner, null);
    const row: DraftRow | undefined = await drafts(trx, owner).where(key).forUpdate().first();
    await authorize(trx, actor, owner, null);
    const commentId = input.commentId.toLowerCase();
    if (row?.consumed_revision === input.revision && row.consumed_comment_id === commentId) return;
    const draft = requireActive(row, input.revision);
    if (draft.consumed_comment_id === commentId) throw new ConversationError('CONVERSATION_DRAFT_COMMENT_NOT_FOUND');

    const scoped = tenantDb(trx, owner.tenant);
    // The native editor can serialize or edit the prepared text before publishing.
    // Match the published comment by its identity, author, destination, reply target and age.
    const comments = scoped.table('comments as message').where({
      'message.ticket_id': owner.ownerId, 'message.comment_id': commentId, 'message.user_id': actor.userId,
      'message.author_type': 'internal', 'message.publish_state': 'published', 'message.is_system_generated': false,
      'message.parent_comment_id': draft.parent_comment_id,
    }).whereNull('message.deleted_at').where('message.created_at', '>=', draft.updated_at);
    const comment = await scoped.tenantJoin(comments, 'comment_threads as thread', 'message.thread_id', 'thread.thread_id', {
      on: (join) => join.andOn('message.ticket_id', '=', 'thread.ticket_id'),
    }).where(mainStreamThreadSql(trx, 'thread')).forShare('message').first('message.comment_id');
    if (!comment) throw new ConversationError('CONVERSATION_DRAFT_COMMENT_NOT_FOUND');
    const origin = shareProvenance(draft.provenance);
    if (origin) {
      const fileIds = draft.selected_files ?? [];
      if (fileIds.length) {
        if (!origin.fileOperationId) throw new ConversationError('INVALID_CONVERSATION_DRAFT');
        await publishShareFiles(trx, actor, owner, null, origin.fileOperationId, fileIds);
      }
      await recordConversationShare(trx, owner, commentId, null, origin, fileIds.length > 0);
    }

    await drafts(trx, owner).where(key).update({
      ...CLEARED_PAYLOAD, ...nextRevision(draft.revision), consumed_revision: draft.revision, consumed_comment_id: commentId,
    });
  });
}
