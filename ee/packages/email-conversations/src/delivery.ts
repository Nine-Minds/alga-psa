import { randomBytes, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isEnterprise } from '@alga-psa/core/features';
import { isTicketConversationsOpen } from '@alga-psa/conversations/server';
import {
  assertConversationFileBytes, CONVERSATION_FILE_OWNER_TYPE, publicationCopyId, resolveReadableFile, sha256Hex,
  type ConversationFileStorage,
} from '@alga-psa/conversations/files';
import { TenantEmailService } from '@alga-psa/email';
import { isTicketConversationsProAvailable } from '@alga-psa/licensing';
import { normalizeRfc822MessageId, TICKET_CONVERSATION_MESSAGE_ID_PREFIX } from '@alga-psa/shared/services/email/inboundEmailIdentity';
import { resolveMailboxSender, validateMailboxReadiness } from './mailbox';
import { hashEmailConversationEnvelope, OPERATIONS, type Operation } from './sendReview';
import { CHANNELS } from './storage';

const ROUTES = 'email_conversation_outbound_routes';
const ABANDONED_AFTER_MS = 15 * 60_000;
const BATCH_SIZE = 50;

type TransportResult = Awaited<ReturnType<TenantEmailService['sendPreparedEmailOnce']>>;
type FailureCode = Extract<TransportResult, { status: 'failed' }>['code']
  | 'review_integrity' | 'published_files_unavailable' | 'mailbox_changed';
export type EmailConversationDeliveryResult =
  | { status: 'unavailable' | 'refused' | 'pending' | 'sending' | 'unknown' | 'sent' }
  | { status: 'failed'; code: FailureCode | null };

function operations(db: Knex, tenant: string) {
  return tenantDb(db, tenant).table<Operation>(OPERATIONS);
}

function persistedResult(operation?: Operation): EmailConversationDeliveryResult {
  if (!operation || operation.state === 'reviewed' || operation.state === 'superseded') return { status: 'refused' };
  if (operation.outcome_unknown) return { status: 'unknown' };
  if (operation.state === 'failed') return { status: 'failed', code: operation.failure_code as FailureCode | null };
  return { status: operation.state };
}

function lockChannel(db: Knex.Transaction, tenant: string, conversationId: string) {
  return tenantDb(db, tenant).table(CHANNELS).where({ conversation_id: conversationId }).forUpdate()
    .first<{ mailbox_id: string; root_message_id: string | null; reference_chain: string[]; revision: number }>();
}

async function isAvailable(tenant: string): Promise<boolean> {
  return await isTicketConversationsOpen(tenant, 'serve') && await isTicketConversationsProAvailable(tenant);
}

async function setUnknown(db: Knex, tenant: string, operationId?: string) {
  const now = new Date();
  await operations(db, tenant).modify((query) => {
    if (operationId) query.where({ operation_id: operationId });
  }).where({ state: 'sending', outcome_unknown: false })
    .where('updated_at', '<', new Date(now.getTime() - ABANDONED_AFTER_MS))
    .update({ outcome_unknown: true, updated_at: now });
}

async function loadAttachments(db: Knex, tenant: string, operation: Operation, storage: ConversationFileStorage) {
  return Promise.all(operation.reviewed_envelope.files.map(async (file) => {
    const id = publicationCopyId(tenant, file.fileId, operation.operation_id);
    const row = await db.transaction((trx) => resolveReadableFile(trx, { tenant, userId: operation.author_id }, id));
    if (row.publication_operation_id !== operation.operation_id || row.source_file_id !== file.fileId ||
        row.owner_type !== CONVERSATION_FILE_OWNER_TYPE || row.owner_id !== operation.conversation_id ||
        row.conversation_id !== operation.conversation_id || row.file_name !== file.fileName || row.mime_type !== file.mimeType ||
        row.content_hash !== file.contentHash || Number(row.file_size) !== file.size) {
      throw new Error('Published email attachment differs from review');
    }
    const content = Buffer.from(await storage.download(row.storage_path));
    assertConversationFileBytes(content, file);
    return { filename: file.fileName, contentType: file.mimeType, content };
  }));
}

function issuedMessageId(from: string): string {
  return `${TICKET_CONVERSATION_MESSAGE_ID_PREFIX}${randomUUID()}@${from.split('@').at(-1)!.toLowerCase()}`;
}

function wireMessageId(raw: string | undefined, issued: string): string {
  const id = normalizeRfc822MessageId(raw);
  return id && /^[^\s<>@:\x00-\x1f\x7f]+@[a-z0-9.-]+$/.test(id) && id.length <= 998 ? id : issued;
}

/** The operation is the delivery ledger. Only a committed pending row can claim.
 * The channel lock allows one in-flight transport per mail thread. An unknown
 * predecessor holds the thread until reconciled, so a follow-up cannot fork it. */
export async function deliverEmailConversationSend(
  db: Knex, tenant: string, operationId: string, storage: ConversationFileStorage,
): Promise<EmailConversationDeliveryResult> {
  if (db.isTransaction) throw new Error('Email delivery requires a database connection');
  if (!isEnterprise) return { status: 'unavailable' };

  const read = () => operations(db, tenant).where({ operation_id: operationId }).first();
  const candidate = await read();
  if (candidate?.state === 'sending') {
    await setUnknown(db, tenant, operationId);
    return persistedResult(await read());
  }
  if (candidate?.state !== 'pending' || candidate.outcome_unknown) return persistedResult(candidate);
  if (!await isAvailable(tenant)) return { status: 'unavailable' };

  const claim = await db.transaction(async (trx) => {
    const channel = await lockChannel(trx, tenant, candidate.conversation_id);
    if (!channel) return;
    const scoped = operations(trx, tenant);
    if (await scoped.where({ conversation_id: candidate.conversation_id, state: 'sending' }).first('operation_id')) return;
    const [operation] = await operations(trx, tenant).where({
      operation_id: operationId, state: 'pending', outcome_unknown: false,
    }).update({ state: 'sending', updated_at: new Date() }).returning('*');
    if (!operation) return;
    return { operation, channel };
  });
  if (!claim) return persistedResult(await read());

  const { channel, operation } = claim;
  const envelope = operation.reviewed_envelope;
  const key = { operation_id: operationId, conversation_id: operation.conversation_id };
  const active = (connection: Knex) => operations(connection, tenant).where({ ...key, state: 'sending' });
  const fail = async (code: FailureCode): Promise<EmailConversationDeliveryResult> => {
    await db.transaction(async (trx) => {
      if (!await lockChannel(trx, tenant, operation.conversation_id)) return;
      await tenantDb(trx, tenant).table(ROUTES).where(key).delete();
      await active(trx).update({ state: 'failed', outcome_unknown: false, failure_code: code, updated_at: new Date() });
    });
    return { status: 'failed', code };
  };

  let envelopeHash: string;
  try {
    envelopeHash = hashEmailConversationEnvelope(envelope);
  } catch {
    return fail('review_integrity');
  }
  if (envelope.version !== 1 || envelopeHash !== operation.envelope_hash || envelope.mailboxId !== channel.mailbox_id) {
    return fail('review_integrity');
  }

  let attachments: Awaited<ReturnType<typeof loadAttachments>>;
  try {
    attachments = await loadAttachments(db, tenant, operation, storage);
  } catch {
    return fail('published_files_unavailable');
  }

  const replyToken = `tc1:${randomBytes(32).toString('hex')}`;
  const issued = issuedMessageId(envelope.from.email);
  const route = {
    tenant, ...key, mailbox_id: channel.mailbox_id, message_id: issued,
    issued: true, reply_token_hash: sha256Hex(replyToken),
  };

  const prepared = await db.transaction(async (trx) => {
    const current = await lockChannel(trx, tenant, operation.conversation_id);
    if (!current || !await active(trx).where({ outcome_unknown: false }).first('operation_id')) {
      return { status: 'lost' } as const;
    }
    if (current.mailbox_id !== channel.mailbox_id) return { status: 'changed' } as const;
    const sender = await resolveMailboxSender(trx, tenant, channel.mailbox_id).catch(() => null);
    if (!sender?.settings) return { status: 'changed' } as const;
    const identity = await validateMailboxReadiness(trx, tenant, sender, 'delivery').catch(() => null);
    if (!identity || identity.from.email !== envelope.from.email || identity.from.name !== envelope.from.name ||
        identity.transport !== envelope.transport || identity.microsoftProviderId !== envelope.microsoftProviderId) {
      return { status: 'changed' } as const;
    }
    // Commit the issued Message-ID and token hash before making the message available to transport.
    // A crash after acceptance still leaves both match keys, including when the relay rewrites the ID.
    const now = new Date();
    await tenantDb(trx, tenant).table(ROUTES).insert({ ...route, created_at: now });
    await active(trx).update({ updated_at: now });
    return { status: 'ready', settings: sender.settings, chain: current.reference_chain } as const;
  });
  if (prepared.status === 'lost') return persistedResult(await read());
  if (prepared.status === 'changed') return fail('mailbox_changed');

  const { chain } = prepared;
  const result = await TenantEmailService.getInstance(tenant).sendPreparedEmailOnce(db, prepared.settings, {
    from: envelope.from,
    to: envelope.to.map((email) => ({ email })),
    cc: envelope.cc.map((email) => ({ email })),
    subject: envelope.subject,
    text: `${envelope.bodyText}\n\n[ALGA-REPLY-TOKEN ${replyToken}]`,
    attachments,
    microsoftProviderId: envelope.microsoftProviderId ?? undefined,
    headers: {
      'Message-ID': `<${issued}>`,
      ...(chain.length ? { 'In-Reply-To': chain.at(-1)!, References: chain.join(' ') } : {}),
    },
  }, operation.author_id).catch((): TransportResult => ({ status: 'unknown' }));

  if (result.status === 'failed') return fail(result.code);
  if (result.status === 'unknown') {
    await active(db).update({ outcome_unknown: true, updated_at: new Date() });
    return { status: 'unknown' };
  }

  return db.transaction(async (trx) => {
    const current = await lockChannel(trx, tenant, operation.conversation_id);
    if (!current || !await active(trx).first('operation_id')) return { status: 'unknown' };
    const now = new Date();
    const onWire = wireMessageId(result.rfcMessageId, issued);
    if (onWire !== issued) {
      const inserted = await tenantDb(trx, tenant).table(ROUTES).insert({
        ...route, message_id: onWire, issued: false, reply_token_hash: null, created_at: now,
      }).onConflict(['tenant', 'message_id']).ignore().returning('message_id');
      if (!inserted.length) {
        // Conflicting relay evidence cannot become a reference for this channel.
        await active(trx).update({ outcome_unknown: true, updated_at: now });
        return { status: 'unknown' };
      }
    }
    const messageId = `<${onWire}>`;
    await tenantDb(trx, tenant).table(CHANNELS).where({ conversation_id: operation.conversation_id }).update({
      root_message_id: current.root_message_id ?? messageId,
      reference_chain: [...current.reference_chain, messageId],
      revision: current.revision + 1,
      updated_at: now,
    });
    await active(trx).update({ state: 'sent', outcome_unknown: false, updated_at: now });
    return { status: 'sent' };
  });
}

/** Periodic recovery discovers committed work. No queue payload contains message data. */
export async function reconcileEmailConversationSends(
  db: Knex, storageForTenant: (tenant: string) => ConversationFileStorage, tenantId?: string,
): Promise<void> {
  if (!isEnterprise) return;
  if (db.isTransaction) throw new Error('Email delivery recovery requires a database connection');
  const tenants = tenantId ? [{ tenant: tenantId }] : await tenantDb(db, '__email_conversation_recovery__')
    .unscoped(OPERATIONS, 'Discover tenants with pending or abandoned email conversation sends')
    .where((query) => query.where({ state: 'pending' }).orWhere({ state: 'sending', outcome_unknown: false }))
    .distinct('tenant');
  for (const { tenant } of tenants) {
    try {
      await setUnknown(db, tenant);
      if (!await isAvailable(tenant)) continue;
      const inFlight = operations(db, tenant).where({ state: 'sending' }).select('conversation_id');
      const pending = await operations(db, tenant).where({ state: 'pending', outcome_unknown: false })
        .whereNotIn('conversation_id', inFlight)
        .orderBy('updated_at').orderBy('operation_id').limit(BATCH_SIZE).select('operation_id');
      for (const { operation_id } of pending) {
        try {
          await deliverEmailConversationSend(db, tenant, operation_id, storageForTenant(tenant));
        } catch {
          console.error('Email conversation delivery did not finish', { tenant, operationId: operation_id });
        }
      }
    } catch {
      console.error('Email conversation delivery recovery failed', { tenant });
    }
  }
}
