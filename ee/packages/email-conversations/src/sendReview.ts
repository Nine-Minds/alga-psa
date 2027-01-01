import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { z } from 'zod';
import { tenantDb, withSavepoint, withTransaction } from '@alga-psa/db';
import {
  assertConversationPostable, bindReviewedConversationPublisher, ConversationError, isConversationUuid,
  lockConversationDraftRevision, requireTicketConversations,
  type ConversationActor, type ConversationDraftPayload,
  type ConversationMessagePublication, type ConversationOwnerRef,
} from '@alga-psa/conversations/server';
import { EMPTY_CONVERSATION_EDITOR_CONTENT } from '@alga-psa/conversations';
import {
  assertPublishableSource, assertConversationFilePath, CONVERSATION_FILE_MAX_COUNT, CONVERSATION_FILE_OWNER_TYPE,
  ConversationFileError, lockPreparedSharedCopies, prepareConversationFilePublication, resolveReadableFile, sha256Hex,
  type ConversationFileRow, type ConversationFileStorage, type ConversationFileSummary,
} from '@alga-psa/conversations/files';
import { EmailConversationError } from './errors';
import { sharedEmailKindDefinition } from './kindSlot';
import { CHANNELS } from './storage';

export const OPERATIONS = 'email_conversation_send_operations';
export const EMAIL_RECIPIENTS_DRAFT_FIELD = 'emailRecipients';

const address = z.email().max(254);
const recipients = z.strictObject({ to: address.array().min(1), cc: address.array() });
// A draft autosaves while its recipients are still being chosen. Review requires a To.
const draftRecipients = z.strictObject({ to: address.array(), cc: address.array() });
const uuid = z.string().refine(isConversationUuid).transform((id) => id.toLowerCase());
const revision = z.number().int().min(1).max(2147483646);
const prepareInput = z.strictObject({ conversationId: uuid, revision });
const confirmInput = z.strictObject({ operationId: uuid, envelopeHash: z.string().regex(/^[0-9a-f]{64}$/), revision: revision.optional() });

export function validateEmailRecipients(value: unknown): boolean {
  return draftRecipients.safeParse(value).success;
}

export interface EmailConversationEnvelope {
  version: 1;
  mailboxId: string;
  transport: string;
  microsoftProviderId: string | null;
  from: { email: string; name?: string };
  to: string[];
  cc: string[];
  subject: string;
  bodyText: string;
  parentCommentId: string | null;
  files: ConversationFileSummary[];
}

/** JSONB may reorder keys. Canonical field order and explicit optional values make this
 * verifiable after a database round trip. Arrays retain the reviewed recipient and file order. */
export function hashEmailConversationEnvelope(envelope: EmailConversationEnvelope): string {
  const { version, mailboxId, transport, microsoftProviderId, from, to, cc, subject, bodyText, parentCommentId, files } = envelope;
  return sha256Hex(JSON.stringify([
    version, mailboxId, transport, microsoftProviderId, from.email, from.name ?? null, to, cc, subject, bodyText,
    parentCommentId, files.map(({ fileId, fileName, mimeType, size, contentHash }) => [fileId, fileName, mimeType, size, contentHash]),
  ]));
}

export interface EmailConversationSendReview {
  operationId: string;
  revision: number;
  envelope: EmailConversationEnvelope;
  envelopeHash: string;
}

export type ConfirmEmailConversationSendResult =
  | ({ status: 'confirmed' } & ConversationMessagePublication)
  | { status: 'new_review_required' };

export interface Operation {
  operation_id: string;
  author_id: string;
  updated_at: Date;
  conversation_id: string;
  envelope_hash: string;
  reviewed_envelope: EmailConversationEnvelope;
  draft_revision: number;
  state: 'reviewed' | 'pending' | 'sending' | 'sent' | 'failed' | 'superseded';
  outcome_unknown: boolean;
  failure_code: string | null;
  resend_provider_id: string | null;
  resend_email_id: string | null;
  resend_wire_check_at: Date | null;
  comment_id: string | null;
  thread_id: string | null;
  /** The operation that published the message and its files. Null: this one. */
  published_operation_id: string | null;
  attempt: number;
  decided_by: string | null;
  decided_at: Date | null;
}

/** Bound when used, from the definition any copy of this package registered. */
function reviewedPublisher() {
  const definition = sharedEmailKindDefinition();
  if (!definition) throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
  return bindReviewedConversationPublisher(definition);
}

export async function sendActor(input: ConversationActor): Promise<ConversationActor> {
  if (!sharedEmailKindDefinition()) throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
  if (![input?.tenant, input?.userId].every(isConversationUuid)) throw new ConversationError('CONVERSATION_NOT_FOUND');
  const actor = { ...input, tenant: input.tenant.toLowerCase(), userId: input.userId.toLowerCase() };
  await requireTicketConversations(actor.tenant, 'serve');
  return actor;
}

/** Take the ticket lock before the conversation (the ticket deletion path takes them in this order).
 * The conversation lock also serializes confirmation with the writer's attention version update. */
export async function lockDestination(trx: Knex.Transaction, actor: ConversationActor, conversationId: string) {
  const scoped = tenantDb(trx, actor.tenant);
  const destination = () => scoped.table('conversations').where({
    conversation_id: conversationId, owner_type: 'ticket', kind: 'email',
  });
  const ref = await destination().first('owner_id');
  if (!ref) throw new ConversationError('CONVERSATION_NOT_FOUND');
  const owner: ConversationOwnerRef = { tenant: actor.tenant, ownerId: ref.owner_id, ownerType: 'ticket' };
  const ticket = await scoped.table('tickets').where({ ticket_id: owner.ownerId }).forShare().first('ticket_id');
  const conversation = ticket && await destination().where({ owner_id: owner.ownerId }).forUpdate().first('conversation_id');
  if (!conversation) throw new ConversationError('CONVERSATION_NOT_FOUND');
  const user = await scoped.table('users').where({ user_id: actor.userId }).forShare().first('user_id');
  if (!user) throw new ConversationError('CONVERSATION_NOT_FOUND');
  await requireStaff(trx, actor, owner, conversationId);
  return owner;
}

async function requireStaff(trx: Knex.Transaction, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string) {
  const { conversation, kind, reader } = await assertConversationPostable(trx, actor, owner, conversationId);
  if (kind.kind !== 'email' || kind.publish !== 'reviewed_send' || !kind.audiences.includes(conversation.audience)) {
    throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
  }
  if (reader.kind !== 'staff' || reader.tenant !== owner.tenant) throw new ConversationError('CONVERSATION_FORBIDDEN');
}

async function resolveChannel(trx: Knex.Transaction, tenant: string, conversationId: string) {
  const channel = await tenantDb(trx, tenant).table(CHANNELS).where({ conversation_id: conversationId })
    .forShare().first('mailbox_id', 'subject');
  if (!channel) throw new EmailConversationError('EMAIL_MAILBOX_UNAVAILABLE');
  return { mailboxId: channel.mailbox_id as string, subject: channel.subject as string };
}

function fileIdsOf(draft: ConversationDraftPayload) {
  const ids = uuid.array().max(CONVERSATION_FILE_MAX_COUNT).safeParse(draft.selectedFileIds);
  if (!ids.success || new Set(ids.data).size !== ids.data.length) throw new ConversationFileError('INVALID_FILE');
  return ids.data;
}

async function readFileSummary(row: ConversationFileRow, storage: ConversationFileStorage): Promise<ConversationFileSummary> {
  assertConversationFilePath(row);
  let bytes: Uint8Array;
  try {
    bytes = await storage.download(row.storage_path);
  } catch (error) {
    if (error instanceof Error && (error.message === 'File not found' || error.name === 'NoSuchKey' ||
        (error.cause instanceof Error && error.cause.name === 'NoSuchKey') ||
        ('code' in error && ['ENOENT', 'NOT_FOUND', 'NoSuchKey'].includes(String(error.code))))) {
      throw new ConversationFileError('FILE_NOT_FOUND');
    }
    throw error;
  }
  const contentHash = sha256Hex(bytes);
  if (bytes.length !== Number(row.file_size) || contentHash !== row.content_hash) {
    throw new ConversationFileError('FILE_CONTENT_MISMATCH');
  }
  return { fileId: row.file_id, fileName: row.file_name, mimeType: row.mime_type, size: bytes.length, contentHash };
}

const fileOwner = (conversationId: string) => ({
  ownerType: CONVERSATION_FILE_OWNER_TYPE, ownerId: conversationId, conversationId,
});

type LockedDraft = Awaited<ReturnType<typeof lockConversationDraftRevision>>;

async function resolveEnvelope(
  trx: Knex.Transaction, actor: ConversationActor, conversationId: string,
  channel: Pick<EmailConversationEnvelope, 'mailboxId' | 'transport' | 'microsoftProviderId' | 'from' | 'subject'>,
  locked: LockedDraft, storage: ConversationFileStorage,
): Promise<EmailConversationEnvelope> {
  const draft = locked.payload;
  const parsed = recipients.safeParse(draft.extensionFields[EMAIL_RECIPIENTS_DRAFT_FIELD]);
  if (!parsed.success || Object.keys(draft.extensionFields).some((name) => name !== EMAIL_RECIPIENTS_DRAFT_FIELD)) {
    throw new EmailConversationError('EMAIL_RECIPIENTS_INVALID');
  }
  if (!channel.subject.trim() || /[\r\n\0\p{Surrogate}]/u.test(channel.subject)) {
    throw new EmailConversationError('EMAIL_SUBJECT_INVALID');
  }
  // The empty rich-text document is the editor's "nothing", never an email body.
  if (!draft.content.trim() || draft.content === EMPTY_CONVERSATION_EDITOR_CONTENT ||
      /[\0\p{Surrogate}]/u.test(draft.content)) {
    throw new EmailConversationError('EMAIL_BODY_INVALID');
  }

  // A share's copies stay unreadable until they are published, so they are read under the
  // authority that publishes them. Uploads are read as their author reads them.
  const shared = new Map((locked.shared
    ? await lockPreparedSharedCopies(trx, actor, locked.shared.operationId, locked.shared.fileIds)
    : []).map((row) => [row.file_id, row]));
  const files: ConversationFileSummary[] = [];
  for (const id of fileIdsOf(draft)) {
    const row = shared.get(id) ?? await resolveReadableFile(trx, actor, id, { lock: true });
    assertPublishableSource(fileOwner(conversationId), row);
    files.push(await readFileSummary(row, storage));
  }
  const { mailboxId, transport, microsoftProviderId, from, subject } = channel;
  return {
    version: 1, mailboxId, transport, microsoftProviderId, from, to: parsed.data.to, cc: parsed.data.cc,
    subject, bodyText: draft.content, parentCommentId: draft.parentCommentId, files,
  };
}

/** Server-only. Actor comes from the authenticated session. The email draft body is plain text.
 * To and Cc are explicit saved draft fields. From and subject come from the bound channel. */
export async function prepareEmailConversationSend(
  db: Knex, actorInput: ConversationActor, input: z.input<typeof prepareInput>, storage: ConversationFileStorage,
): Promise<EmailConversationSendReview> {
  if (db.isTransaction) throw new Error('Email review preparation requires a database connection');
  const { conversationId, revision } = prepareInput.parse(input);
  const actor = await sendActor(actorInput);
  const operationId = randomUUID();
  const { resolveMailboxSender, validateMailboxReadiness } = await import('./mailbox');

  // The file engine reserves and uploads copies outside the message transaction. Establish
  // authority before staging, then reacquire it and read the named revision before recording review.
  const fileIds = await withTransaction(db, async (trx) => {
    const owner = await lockDestination(trx, actor, conversationId);
    const channel = await resolveChannel(trx, actor.tenant, conversationId);
    const sender = await resolveMailboxSender(trx, actor.tenant, channel.mailboxId);
    await validateMailboxReadiness(trx, actor.tenant, sender, 'configuration');
    const { payload, attachmentIds } = await lockConversationDraftRevision(trx, actor, owner, conversationId, revision);
    fileIdsOf(payload);
    return attachmentIds;
  });
  const staged = fileIds.length
    ? await prepareConversationFilePublication(db, actor, fileOwner(conversationId), operationId, fileIds, storage)
    : null;

  return withTransaction(db, async (trx) => {
    const owner = await lockDestination(trx, actor, conversationId);
    const channel = await resolveChannel(trx, actor.tenant, conversationId);
    const sender = await resolveMailboxSender(trx, actor.tenant, channel.mailboxId);
    const mailbox = await validateMailboxReadiness(trx, actor.tenant, sender, 'configuration');
    const draft = await lockConversationDraftRevision(trx, actor, owner, conversationId, revision);
    const envelope = await resolveEnvelope(trx, actor, conversationId, { ...channel, ...mailbox }, draft, storage);
    const stagedFiles = staged?.manifest ?? [];
    const attachments = envelope.files.filter(({ fileId }) => draft.attachmentIds.includes(fileId));
    if (attachments.length !== stagedFiles.length || attachments.some((file, index) => {
      const stagedFile = stagedFiles[index];
      return file.fileId !== stagedFile.sourceFileId || file.contentHash !== stagedFile.contentHash ||
        file.fileName !== stagedFile.fileName || file.size !== stagedFile.size;
    })) throw new ConversationFileError('FILE_CONTENT_MISMATCH');

    await requireStaff(trx, actor, owner, conversationId);
    const serialized = JSON.stringify(envelope);
    const envelopeHash = hashEmailConversationEnvelope(envelope);
    const now = new Date();
    await tenantDb(trx, actor.tenant).table(OPERATIONS).insert({
      tenant: actor.tenant, operation_id: operationId, conversation_id: conversationId, author_id: actor.userId,
      draft_revision: revision, reviewed_envelope: serialized, envelope_hash: envelopeHash, state: 'reviewed',
      created_at: now, updated_at: now,
    });
    return { operationId, revision, envelope, envelopeHash };
  });
}

function requiresNewReview(error: unknown): boolean {
  return error instanceof ConversationFileError ||
    (error instanceof ConversationError && error.code === 'CONVERSATION_DRAFT_CONFLICT') ||
    (error instanceof EmailConversationError &&
      ['EMAIL_RECIPIENTS_INVALID', 'EMAIL_SUBJECT_INVALID', 'EMAIL_BODY_INVALID'].includes(error.code));
}

/** Confirms the saved review exactly once. No delivery occurs here. */
export async function confirmEmailConversationSend(
  db: Knex, actorInput: ConversationActor, input: z.input<typeof confirmInput>, storage: ConversationFileStorage,
): Promise<ConfirmEmailConversationSendResult> {
  const { operationId, envelopeHash, revision } = confirmInput.parse(input);
  const actor = await sendActor(actorInput);
  const publish = reviewedPublisher();
  const confirm = async (trx: Knex.Transaction): Promise<ConfirmEmailConversationSendResult> => {
    const authorOperations = () => tenantDb(trx, actor.tenant).table<Operation>(OPERATIONS)
      .where({ author_id: actor.userId });
    const operation = () => authorOperations().where({ operation_id: operationId });
    const ref = await operation().first('conversation_id');
    if (!ref) throw new ConversationError('CONVERSATION_NOT_FOUND');
    const conversationId = ref.conversation_id;
    const owner = await lockDestination(trx, actor, conversationId);
    // Ticket -> conversation -> operation -> channel/mailbox -> draft -> source files ->
    // publication receipt and copies. Replay has the same authority checks before it returns.
    const current = await operation().where({ conversation_id: conversationId }).forUpdate().first();
    if (!current) throw new ConversationError('CONVERSATION_NOT_FOUND');
    await requireStaff(trx, actor, owner, conversationId);
    if (current.envelope_hash !== envelopeHash || (revision !== undefined && current.draft_revision !== revision)) {
      throw new ConversationError('CONVERSATION_OPERATION_CONFLICT');
    }
    if (current.comment_id && current.thread_id) {
      return { status: 'confirmed', commentId: current.comment_id, threadId: current.thread_id };
    }
    if (current.state === 'superseded') return { status: 'new_review_required' };
    if (current.state !== 'reviewed' || current.outcome_unknown) throw new ConversationError('CONVERSATION_OPERATION_CONFLICT');

    const supersede = async () => {
      // Preparation and confirmation both lock the destination before writing
      // operations, so no sibling can be inserted or confirmed during invalidation.
      await authorOperations()
        .where({ conversation_id: conversationId, state: 'reviewed' })
        .where('draft_revision', '<=', current.draft_revision)
        .update({ state: 'superseded', updated_at: new Date() });
      return { status: 'new_review_required' } as const;
    };
    const { resolveMailboxSender, validateMailboxReadiness } = await import('./mailbox');
    const channel = await resolveChannel(trx, actor.tenant, conversationId);
    const reviewed = current.reviewed_envelope;
    if (channel.mailboxId !== reviewed.mailboxId || channel.subject !== reviewed.subject) return supersede();
    const sender = await resolveMailboxSender(trx, actor.tenant, channel.mailboxId);
    // Missing settings or transport block publication in beforeWrite. Reuse the
    // reviewed transport for comparison and check the current sender and binding.
    const transport = sender.transport ?? reviewed.transport;
    const microsoftProviderId = transport === 'microsoft' ? sender.boundMicrosoftProviderId : null;
    if (sender.from.email !== reviewed.from.email || sender.from.name !== reviewed.from.name ||
        transport !== reviewed.transport || microsoftProviderId !== reviewed.microsoftProviderId) return supersede();

    let draft: LockedDraft;
    let publication: ConversationMessagePublication;
    try {
      draft = await lockConversationDraftRevision(trx, actor, owner, conversationId, current.draft_revision);
      const identity = { ...channel, from: sender.from, transport, microsoftProviderId };
      const envelope = await resolveEnvelope(trx, actor, conversationId, identity, draft, storage);
      if (hashEmailConversationEnvelope(envelope) !== envelopeHash ||
          hashEmailConversationEnvelope(current.reviewed_envelope) !== envelopeHash) return supersede();

      await requireStaff(trx, actor, owner, conversationId);
      publication = await publish(trx, actor, owner, conversationId, {
        operationId, content: envelope.bodyText, fileIds: envelope.files.map(({ fileId }) => fileId),
      }, envelope.parentCommentId, current.draft_revision, {
        envelopeHash,
        async verifyCopy(sourceFileId, copy) {
          const source = envelope.files.find(({ fileId }) => fileId === sourceFileId);
          const actual = await readFileSummary(copy, storage);
          if (!source || copy.conversation_id !== conversationId || actual.fileName !== source.fileName ||
              actual.mimeType !== source.mimeType || actual.size !== source.size || actual.contentHash !== source.contentHash) {
            throw new ConversationFileError('FILE_CONTENT_MISMATCH');
          }
        },
        async beforeWrite(writeTrx) {
          // A readiness failure rolls back the writer savepoint, including the
          // file publication. Content failures reach supersede before this check.
          await validateMailboxReadiness(writeTrx, actor.tenant, sender, 'configuration');
        },
      }, draft.shared);
    } catch (error) {
      if (requiresNewReview(error)) return supersede();
      throw error;
    }
    // Copy verification can wait on storage. Check authority again before committing any writes.
    await requireStaff(trx, actor, owner, conversationId);
    await draft.consume(publication.commentId);
    await operation().update({
      state: 'pending', comment_id: publication.commentId, thread_id: publication.threadId, updated_at: new Date(),
    });
    return { status: 'confirmed', ...publication };
  };
  return db.isTransaction ? withSavepoint(db as Knex.Transaction, confirm) : withTransaction(db, confirm);
}
