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
import { CHANNELS, ROUTES } from './storage';

const ABANDONED_AFTER_MS = 15 * 60_000;
const BATCH_SIZE = 50;
const RESEND_WIRE_POLL_MS = 60_000;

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
  const scoped = tenantDb(db, tenant);
  // Files that arrived with a share were published under the share's own operation, as the very
  // copies that were reviewed. The message's lineage names it.
  const share = await scoped.table('conversation_lineage')
    .where({ destination_comment_id: operation.comment_id }).first<{ file_operation_id: string | null }>('file_operation_id');
  const sharedIds = new Set<string>(share?.file_operation_id ? await scoped.table('conversation_files')
    .where({ publication_operation_id: share.file_operation_id }).pluck('file_id') : []);
  return Promise.all(operation.reviewed_envelope.files.map(async (file) => {
    const shared = sharedIds.has(file.fileId);
    // A retry sends the files its message was published with, under the first attempt's operation.
    const publishedBy = shared ? share!.file_operation_id! : operation.published_operation_id ?? operation.operation_id;
    const id = shared ? file.fileId : publicationCopyId(tenant, file.fileId, publishedBy);
    const row = await db.transaction((trx) => resolveReadableFile(trx, { tenant, userId: operation.author_id }, id));
    if (row.publication_operation_id !== publishedBy || (!shared && row.source_file_id !== file.fileId) ||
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

function wireMessageId(raw: string | null | undefined): string | null {
  const id = normalizeRfc822MessageId(raw);
  return id && /^[^\s<>@:\x00-\x1f\x7f]+@[a-z0-9.-]+$/.test(id) && id.length <= 998 ? id : null;
}

type OutboundRoute = {
  tenant: string;
  conversation_id: string;
  operation_id: string;
  mailbox_id: string;
  message_id: string;
  issued: boolean;
  receiving_provider_id: string | null;
};

/** The caller holds the channel lock. An alias collision leaves the thread untouched. */
async function appendWireReference(
  trx: Knex.Transaction, route: OutboundRoute, channel: NonNullable<Awaited<ReturnType<typeof lockChannel>>>,
  onWire: string, now: Date,
): Promise<boolean> {
  const scoped = tenantDb(trx, route.tenant);
  if (onWire !== route.message_id) {
    const inserted = await scoped.table(ROUTES).insert({
      tenant: route.tenant, conversation_id: route.conversation_id, operation_id: route.operation_id,
      mailbox_id: route.mailbox_id, message_id: onWire, issued: false, reply_token_hash: null,
      receiving_provider_id: route.receiving_provider_id, created_at: now,
    }).onConflict(['tenant', 'message_id']).ignore().returning('message_id');
    if (!inserted.length) return false;
  }
  const messageId = `<${onWire}>`;
  await scoped.table(CHANNELS).where({ conversation_id: route.conversation_id }).update({
    root_message_id: channel.root_message_id ?? messageId,
    reference_chain: [...channel.reference_chain, messageId],
    revision: channel.revision + 1,
    updated_at: now,
  });
  return true;
}

function blockingOperations(db: Knex, tenant: string) {
  return operations(db, tenant).where((query) =>
    query.where({ state: 'sending' }).orWhereNotNull('resend_wire_check_at'));
}

/** Claim a lookup slot before GET so concurrent sweepers do not all poll the same receipt. */
async function recoverResendWireId(db: Knex, tenant: string, operation: Operation, due: Date) {
  const { operation_id, conversation_id, resend_provider_id, resend_email_id } = operation;
  if (!resend_provider_id || !resend_email_id) return;
  const waiting = (connection: Knex) => operations(connection, tenant).where({
    operation_id, state: 'sent', resend_provider_id, resend_email_id,
  }).whereNotNull('resend_wire_check_at');
  const claimed = await waiting(db).where('resend_wire_check_at', '<=', due)
    .update({ resend_wire_check_at: new Date(Date.now() + RESEND_WIRE_POLL_MS) });
  if (!claimed) return;
  const onWire = wireMessageId(await TenantEmailService.getInstance(tenant)
    .retrieveResendMessageId(db, resend_provider_id, resend_email_id));
  if (!onWire) return;

  await db.transaction(async (trx) => {
    const channel = await lockChannel(trx, tenant, conversation_id);
    if (!channel || !await waiting(trx).first('operation_id')) return;
    const route = await tenantDb(trx, tenant).table<OutboundRoute>(ROUTES)
      .where({ operation_id, conversation_id, mailbox_id: channel.mailbox_id, issued: true }).first();
    const now = new Date();
    if (route && await appendWireReference(trx, route, channel, onWire, now)) {
      await waiting(trx).update({ resend_wire_check_at: null, updated_at: now });
    }
  });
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
    if (await blockingOperations(trx, tenant).where({ conversation_id: candidate.conversation_id })
      .first('operation_id')) return;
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
    const scoped = tenantDb(trx, tenant);
    const binding = { receiving_provider_id: identity.receivingProviderId };
    // Match native reply-token lifetime. Stable wire IDs remain useful for
    // authenticated replies to long-running threads after the token expires.
    const configuredDays = Number(process.env.EMAIL_REPLY_TOKEN_LIFETIME_DAYS ?? 30);
    const days = Number.isFinite(configuredDays) && configuredDays > 0 ? configuredDays : 30;
    const tokenExpiresAt = new Date(now.getTime() + days * 86_400_000);
    await scoped.table(ROUTES).insert({ ...route, ...binding, created_at: now, token_expires_at: tokenExpiresAt });
    await scoped.table('email_providers').where({ id: identity.receivingProviderId })
      .whereNull('conversation_routes_issued_at').update({ conversation_routes_issued_at: now });
    await active(trx).update({ updated_at: now });
    return { status: 'ready', settings: sender.settings, chain: current.reference_chain, binding } as const;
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
    const resend = envelope.transport === 'resend';
    const onWire = wireMessageId(result.rfcMessageId) ?? (resend ? null : issued);
    const recorded = onWire !== null && await appendWireReference(trx, { ...route, ...prepared.binding }, current, onWire, now);
    const resendReceipt = resend ? result.providerMessageId || null : null;
    if (!recorded && !resendReceipt) {
      await active(trx).update({ outcome_unknown: true, updated_at: now });
      return { status: 'unknown' };
    }
    // A Resend receipt establishes acceptance. Hold follow-ups until recovery
    // appends the wire ID under the channel lock.
    await active(trx).update({
      state: 'sent', outcome_unknown: false, updated_at: now,
      ...(resend ? {
        resend_provider_id: result.providerId,
        resend_email_id: resendReceipt,
        resend_wire_check_at: recorded ? null : new Date(now.getTime() + RESEND_WIRE_POLL_MS),
      } : {}),
    });
    return { status: 'sent' };
  });
}

/** Periodic recovery discovers committed work. No queue payload contains message data. */
export async function reconcileEmailConversationSends(
  db: Knex, storageForTenant: (tenant: string) => ConversationFileStorage, tenantId?: string,
): Promise<void> {
  if (!isEnterprise) return;
  if (db.isTransaction) throw new Error('Email delivery recovery requires a database connection');
  const due = new Date();
  const tenants = tenantId ? [{ tenant: tenantId }] : await tenantDb(db, '__email_conversation_recovery__')
    .unscoped(OPERATIONS, 'Discover tenants with pending or abandoned email conversation sends')
    .where((query) => query.where({ state: 'pending' }).orWhere({ state: 'sending', outcome_unknown: false })
      .orWhere('resend_wire_check_at', '<=', due))
    .distinct('tenant');
  for (const { tenant } of tenants) {
    try {
      await setUnknown(db, tenant);
      if (!await isAvailable(tenant)) continue;
      const receipts = await operations(db, tenant).where({ state: 'sent' })
        .whereNotNull('resend_email_id').where('resend_wire_check_at', '<=', due)
        .orderBy('resend_wire_check_at').orderBy('operation_id').limit(5);
      for (const receipt of receipts) {
        try {
          await recoverResendWireId(db, tenant, receipt, due);
        } catch {
          console.error('Resend Message-ID recovery failed', { tenant, operationId: receipt.operation_id });
        }
      }
      const inFlight = blockingOperations(db, tenant).select('conversation_id');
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
