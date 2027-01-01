import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { getAdminConnection, tenantDb } from '@alga-psa/db';
import { hashQuarantineMessageId } from '@alga-psa/shared/services/email/inboundQuarantine';
import type { QuarantineReason } from '@alga-psa/shared/services/email/inboundQuarantineConstants';
import { mailboxAddress, ROUTES } from './storage';

export const HELD_SOURCES = 'email_conversation_held_sources';
/**
 * How long a held reply's original message is kept, counted from when it was held.
 * It applies to open quarantine records too: the quarantine retention job never prunes those.
 */
export const HELD_REPLY_SOURCE_RETENTION_DAYS = 30;
/** Outlasts any upload; `recover-file-uploads` removes an object nothing claimed by then. */
const UPLOAD_CLAIM_MS = 60 * 60 * 1000;

/** Held copies live under their own prefix, so purging one can never touch another store's object. */
export function heldSourcePrefix(tenant: string): string {
  return `email-conversation-held/${tenant}/`;
}

export async function heldSourceStorage() {
  const { StorageProviderFactory } = await import('@alga-psa/storage/StorageProviderFactory');
  return StorageProviderFactory.createProvider();
}

export interface HoldReplySourceInput {
  tenantId: string;
  providerId: string;
  quarantineId: string;
  messageId: string;
  providerType: string;
  reason: QuarantineReason;
  senderAuthenticated: boolean;
  senderAddress: string | null;
  /** Routing identifiers only. Reply tokens arrive here already hashed. */
  routing: { messageId: string | null; referenceIds: string[]; tokenHashes: string[] };
  sourceSha256: string | undefined;
  loadSource: () => Promise<Buffer | undefined>;
}

/** What a later release needs to choose and check a destination, resolved when the reply is held. */
async function routingEvidence(trx: Knex.Transaction, input: HoldReplySourceInput) {
  const db = tenantDb(trx, input.tenantId);
  const { messageId, referenceIds, tokenHashes } = input.routing;
  const routeIds = messageId ? [...referenceIds, messageId] : referenceIds;
  const provider = await db.table('email_providers').where({ id: input.providerId }).first('mailbox');
  const receiving = mailboxAddress.safeParse(provider?.mailbox);
  const mailboxIds: string[] = receiving.success
    ? (await db.table('email_sender_addresses')
      .whereRaw('lower(trim(email_address)) = ?', [receiving.data]).orderBy('sender_id').select('sender_id'))
      .map((row: { sender_id: string }) => row.sender_id)
    : [];
  const routes: Array<{ conversation_id: string; mailbox_id: string; message_id: string; reply_token_hash: string | null }> =
    await db.table(ROUTES).where({ receiving_provider_id: input.providerId })
      .andWhere((query) => query.whereIn('reply_token_hash', tokenHashes).orWhereIn('message_id', routeIds))
      .select('conversation_id', 'mailbox_id', 'message_id', 'reply_token_hash');
  const receipts: Array<{ conversation_id: string; channel_mailbox_id: string; message_id: string }> =
    await db.table('email_conversation_inbound_receipts').where({ provider_id: input.providerId })
      .whereIn('message_id', routeIds).whereNotNull('publication_id')
      .select('conversation_id', 'channel_mailbox_id', 'message_id');
  const candidates = [
    ...routes.map((route) => ({
      conversation_id: route.conversation_id,
      mailbox_id: route.mailbox_id,
      matched_by: route.reply_token_hash && tokenHashes.includes(route.reply_token_hash) ? 'reply_token' : 'message_id',
    })),
    ...receipts.map((receipt) => ({
      conversation_id: receipt.conversation_id,
      mailbox_id: receipt.channel_mailbox_id,
      matched_by: receipt.message_id === messageId ? 'prior_receipt' : 'accepted_reference',
    })),
  ];
  return {
    provider_type: input.providerType,
    receiving_address: receiving.success ? receiving.data : null,
    mailbox_ids: mailboxIds,
    sender_address: input.senderAddress,
    message_id: messageId,
    reference_ids: referenceIds,
    reply_token_hashes: tokenHashes,
    candidates: [...new Map(candidates.map((candidate) => [JSON.stringify(candidate), candidate])).values()],
  };
}

async function hold(trx: Knex.Transaction, input: HoldReplySourceInput): Promise<void> {
  const tenant = input.tenantId;
  const db = tenantDb(trx, tenant);
  const identity = { provider_id: input.providerId, message_id_hash: hashQuarantineMessageId(input.messageId) };
  // The first source kept wins. A purged row stays, so redelivery cannot bring its body back.
  if (await db.table(HELD_SOURCES).where(identity).first('quarantine_id')) return;
  const record = await db.table('inbound_email_quarantine').where({ id: input.quarantineId }).first('status');
  if (record?.status !== 'open') return;

  const source = await input.loadSource();
  if (!source?.length) throw new Error('Held reply source is unavailable');
  const digest = createHash('sha256').update(source).digest('hex');
  if (input.sourceSha256 && input.sourceSha256 !== digest) throw new Error('Held reply source digest mismatch');
  const evidence = await routingEvidence(trx, input);

  // Storage cannot roll back. Commit the object's cleanup on another connection before writing it,
  // then withdraw that claim in the transaction that records the held source.
  const { scheduleStoredObjectDeletion } = await import('@alga-psa/storage/fileUploadTransaction');
  const objectId = randomUUID();
  const objectKey = `${heldSourcePrefix(tenant)}${objectId}.eml`;
  const root = await getAdminConnection();
  const claimId = (await root.transaction((claim) => scheduleStoredObjectDeletion(
    claim, tenant, [{ fileId: objectId, storagePath: objectKey }], new Date(Date.now() + UPLOAD_CLAIM_MS))))!;
  await (await heldSourceStorage()).upload(source, objectKey, { mime_type: 'message/rfc822' });

  const claim = () => db.table('file_upload_sessions').where({ session_id: claimId });
  // Locked until commit, so the recovery sweep skips it. A claim already swept means the object is gone.
  if (!await claim().forNoKeyUpdate().first('session_id')) throw new Error('Held reply upload claim expired');
  const heldAt = new Date();
  const inserted = await db.table(HELD_SOURCES).insert({
    tenant, quarantine_id: input.quarantineId, ...identity,
    object_key: objectKey, source_sha256: digest, source_size_bytes: source.length,
    reason: input.reason, sender_authenticated: input.senderAuthenticated, evidence: JSON.stringify(evidence),
    held_at: heldAt, expires_at: new Date(heldAt.getTime() + HELD_REPLY_SOURCE_RETENTION_DAYS * 86_400_000),
  }).onConflict().ignore().returning('quarantine_id');
  if (!inserted.length) {
    // A concurrent delivery kept its copy first. Leave ours claimed for immediate removal.
    await claim().update({ expires_at: heldAt });
    return;
  }
  await db.table('file_upload_session_files').where({ session_id: claimId }).delete();
  await claim().delete();
}

/** Runs in the quarantine record's transaction: both commit, or the message is retried. */
export async function holdReplySource(trx: Knex.Transaction, input: HoldReplySourceInput): Promise<void> {
  await hold(trx, input).catch(() => {
    // Knex and storage errors can carry addresses, route keys or message bytes.
    throw new Error('email_conversation_held_source_failed');
  });
}

/**
 * Removes the stored message of every held reply past retention, or whose quarantine record is gone.
 * The object goes first; the row keeps its metadata and is marked only afterwards. Deliberately
 * ungated: suspension, a downgrade or the kill switch must not extend how long a body is kept.
 */
export async function purgeExpiredHeldReplySources(knex: Knex, tenant: string): Promise<{ purged: number }> {
  const db = tenantDb(knex, tenant);
  const now = new Date();
  const rows: Array<{ quarantine_id: string; object_key: string }> = await db.table(HELD_SOURCES)
    .whereNull('purged_at')
    .andWhere((query) => query.where('expires_at', '<=', now).orWhereNotIn('quarantine_id',
      db.table('inbound_email_quarantine').select('id')))
    .orderBy('expires_at')
    .select('quarantine_id', 'object_key');
  if (!rows.length) return { purged: 0 };

  const storage = await heldSourceStorage();
  let purged = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      if (!row.object_key.startsWith(heldSourcePrefix(tenant))) throw new Error('Unexpected held source key');
      await storage.delete(row.object_key);
      await db.table(HELD_SOURCES).where({ quarantine_id: row.quarantine_id }).update({ purged_at: new Date() });
      purged += 1;
    } catch (error) {
      failed += 1;
      console.error('Held reply source cleanup will retry', {
        tenant, quarantineId: row.quarantine_id, error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (failed) throw new Error(`${failed} held reply source(s) could not be removed`);
  return { purged };
}
