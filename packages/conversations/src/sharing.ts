import type { Knex } from 'knex';
import { v5 as uuidv5 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { flattenBlockContentToPlainText } from '@alga-psa/formatting/blocknoteUtils';
import { htmlToVisibleText } from '@alga-psa/shared/lib/email/replyParser';
import { isConversationUuid } from './access';
import { getConversationDraft, savePreparedConversationDraft } from './drafts';
import { ConversationError } from './errors';
import { prepareSharedFilePublication } from './files/publication';
import { sha256Hex, type ConversationFileSnapshot } from './files/snapshot';
import type { ConversationFileStorage } from './files/types';
import { CONVERSATION_FILE_MAX_COUNT } from './limits';
import { shareFileOwner, snapshotShareFile } from './shareFiles';
import type { ConversationShareProvenance } from './shareLineage';
import { holdConversationTicket, isShareTicket, readShareMessage } from './shareMessageAccess';
import type { ConversationActor, ConversationOwnerRef } from './types';

export interface PrepareConversationShareInput {
  sourceCommentId: string;
  destinationConversationId: string | null;
  expectedRevision: number;
  confirmedReplacementRevision?: number;
  selectedFileIds?: readonly string[];
}

const blockNoteTypes = new Set([
  'paragraph', 'heading', 'table', 'numberedListItem', 'bulletListItem', 'checkListItem',
  'quote', 'toggleListItem', 'codeBlock', 'image', 'video', 'audio', 'file',
]);

function isRichTextNodeList(value: unknown): boolean {
  return Array.isArray(value) && value.every(node =>
    node && typeof node === 'object' && !Array.isArray(node) && typeof node.type === 'string');
}

function isBlockNoteBlock(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { type, content, props, children } = value as Record<string, unknown>;
  if (type === 'divider' || type === 'horizontalRule') {
    return content == null || isRichTextNodeList(content);
  }
  return typeof type === 'string' && blockNoteTypes.has(type) &&
    (typeof content === 'string' || isRichTextNodeList(content) || isRichTextNodeList(children) ||
      (type === 'table' && Array.isArray((content as { rows?: unknown } | null)?.rows)) ||
      (['image', 'video', 'audio', 'file'].includes(type) && typeof (props as { url?: unknown } | null)?.url === 'string'));
}

function visibleShareText(note: string): string {
  if (/^\s*[\[{]/.test(note)) {
    try {
      const parsed: unknown = JSON.parse(note);
      const doc = parsed as { type?: unknown; content?: unknown } | null;
      const richText = Array.isArray(parsed)
        ? parsed.length > 0 && parsed.every(isBlockNoteBlock)
        : (doc?.type === 'doc' && isRichTextNodeList(doc.content)) || isBlockNoteBlock(parsed);
      return richText ? flattenBlockContentToPlainText(parsed) : note;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // A leading bracket is also valid in an ordinary message.
    }
  }
  const html = /<!--|<!doctype\s+html\b|<\/?(?:a|article|b|blockquote|br|code|del|div|em|h[1-6]|hr|i|img|li|mark|ol|p|pre|s|script|section|span|strong|style|sub|sup|table|tbody|td|th|tr|u|ul)(?=[\s/>])[^>]*>/i;
  return html.test(note) ? htmlToVisibleText(note) : note;
}

/** Starts a separate, editable draft. Only the final CAS can replace an existing revision. */
export async function prepareConversationShare(db: Knex, actor: ConversationActor, owner: ConversationOwnerRef,
  input: PrepareConversationShareInput, storage?: ConversationFileStorage): Promise<number> {
  if (!isShareTicket(actor, owner) || !isConversationUuid(input?.sourceCommentId)) {
    throw new ConversationError('CONVERSATION_NOT_FOUND');
  }
  const { expectedRevision, confirmedReplacementRevision } = input;
  const destination = input.destinationConversationId;
  const selection = input.selectedFileIds ?? [];
  if ((destination !== null && !isConversationUuid(destination)) || !Number.isInteger(expectedRevision) ||
      expectedRevision < 0 || expectedRevision >= 2147483647 ||
      !Array.isArray(selection) || selection.length > CONVERSATION_FILE_MAX_COUNT ||
      !Array.from(selection).every(isConversationUuid)) throw new ConversationError('INVALID_CONVERSATION_DRAFT');
  const ids = selection.map(id => id.toLowerCase());
  if (new Set(ids).size !== ids.length) throw new ConversationError('INVALID_CONVERSATION_DRAFT');

  const source = await readShareMessage(db, actor, owner, input.sourceCommentId);
  if (!source) throw new ConversationError('CONVERSATION_NOT_FOUND');
  const existing = await getConversationDraft(db, actor, owner, destination);
  if (existing.revision !== expectedRevision || (existing.payload && confirmedReplacementRevision !== expectedRevision)) {
    throw new ConversationError('CONVERSATION_DRAFT_CONFLICT');
  }
  const note = source.note ?? '';
  // Upload links and data URLs are transport details. Selected files take a separate path.
  const content = visibleShareText(note)
    .replace(/(?:https?:\/\/[^\s<>"']+)?\/api\/(?:documents\/(?:view|download)|conversation-files)\/[^\s<>"')]+/gi, '')
    .replace(/\bdata:(?:[\w!#$&.+^_-]+\/[\w!#$&.+^_-]+)?(?:;[\w!#$&.+^_-]+=[^;,\s<>"']+)*(?:;base64)?,[^\s<>"']*/gi, '')
    .trim();
  const origin: ConversationShareProvenance = {
    kind: 'conversation-share-v1', sourceCommentId: source.comment_id, sourceConversationId: source.conversation_id,
    sourceRevision: new Date(source.revision).toISOString(), sourceContentHash: sha256Hex(note), fileOperationId: null,
  };

  let copies: string[] = [];
  if (ids.length) {
    const fileStorage = storage ?? (await import('./files/storage')).createConversationFileStorage(owner.tenant);
    // Validate every file before reserving or uploading any destination copy.
    const snapshots = new Map<string, ConversationFileSnapshot>();
    for (const id of ids) snapshots.set(id, await snapshotShareFile(db, actor, owner, source, id, fileStorage));
    // Matching attempts share a reservation. Expired reservations advance to a new operation ID.
    const operationId = uuidv5(JSON.stringify([actor.userId, owner.ownerId, destination, expectedRevision, origin,
      [...snapshots].map(([id, file]) => [id, file.contentHash, file.fileName, file.mimeType])]), owner.tenant);
    const receipt = await prepareSharedFilePublication(db, actor, shareFileOwner(owner, destination), operationId, snapshots, fileStorage);
    origin.fileOperationId = receipt.operationId;
    copies = receipt.manifest.map(file => file.fileId);
  }

  return db.transaction(async trx => {
    await holdConversationTicket(trx, owner);
    const current = await readShareMessage(trx, actor, owner, source.comment_id);
    if (!current || current.conversation_id !== source.conversation_id) throw new ConversationError('CONVERSATION_NOT_FOUND');
    if (new Date(current.revision).toISOString() !== origin.sourceRevision || sha256Hex(current.note ?? '') !== origin.sourceContentHash) {
      throw new ConversationError('CONVERSATION_DRAFT_CONFLICT');
    }
    const revision = await savePreparedConversationDraft(trx, actor, owner, destination, {
      content, expectedRevision, confirmedReplacementRevision, selectedFileIds: copies,
    }, { ...origin });
    if (origin.fileOperationId) {
      const receipt = await tenantDb(trx, owner.tenant).table('conversation_file_publications')
        .where({ operation_id: origin.fileOperationId, status: 'prepared' }).forUpdate().first('operation_id');
      if (!receipt) throw new ConversationError('CONVERSATION_DRAFT_CONFLICT');
    }
    return revision;
  });
}
