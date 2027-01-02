import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb, withAdminTransaction, withSavepoint } from '@alga-psa/db';
import type { bindInboundConversationPublisher } from '@alga-psa/conversations/server';
import { detectAutomatedInboundMessage, isAutomaticMail } from '@alga-psa/shared/lib/email/automatedMessage';
import { allowsInternalSenderAttribution, senderAuthResultsFromEvidence } from '@alga-psa/shared/lib/email/senderAuthVerification';
import { htmlReplyToPlainText, parseEmailReply } from '@alga-psa/shared/lib/email/replyParser';
import { listInboundEmailFiles } from '@alga-psa/shared/services/email/inboundEmailArtifactHelpers';
import { cleanReplyFileName } from './replyRouting';
import { sha256Hex } from '@alga-psa/shared/services/email/inboundEmailIdentity';
import {
  isConversationReference, isRfc822RoutingId, type TicketConversationInboundMatcher, type TicketConversationMatchInput,
} from '@alga-psa/shared/services/email/ticketConversationInboundAdmission';
import { holdReplySource } from './heldSources';
import {
  createConversationFollowUp, FOLLOW_UPS, lockConversationTicket,
  type EmailChannel, type EmailConversation, type FollowUp,
} from './followUp';
import { prepareConversationReplyReopen } from './reopen';
import { addEmailConversationCorrespondents, CHANNELS, mailboxAddress, ROUTES } from './storage';

const RECEIPTS = 'email_conversation_inbound_receipts';
const invalidEvidence = { outcome: 'quarantined', reason: 'conversation_reply_evidence_invalid' } as const;
const identityConflict = { outcome: 'quarantined', reason: 'conversation_reply_identity_conflict' } as const;
const followUpUnavailable = { outcome: 'quarantined', reason: 'conversation_reply_follow_up_unavailable' } as const;
const accepted = { outcome: 'conversation_accepted' } as const;

type Route = {
  receiving_provider_id: string;
  conversation_id: string;
  mailbox_id: string;
  message_id: string;
  reply_token_hash: string | null;
  token_expires_at: Date | null;
};

type Receipt = {
  provider_id: string;
  message_id: string;
  conversation_id: string;
  channel_mailbox_id: string;
  source_sha256: string;
  publication_id: string | null;
};

function replayInboundReceipt(receipt: Receipt, digest: string | undefined) {
  if (!receipt.publication_id) throw new Error('Incomplete inbound conversation receipt');
  return digest === receipt.source_sha256 ? {
    ...accepted, mailboxId: receipt.channel_mailbox_id, publicationId: receipt.publication_id, conversationId: receipt.conversation_id,
  } : identityConflict;
}

/** The parsed header bag drops structured headers, so a bounce's `Content-Type` and
 * `Return-Path` are read from the source when the ingestion path kept it. */
function structuredHeaders(rawMimeBase64: string | undefined): Record<string, string> {
  if (!rawMimeBase64) return {};
  const [head] = Buffer.from(rawMimeBase64.slice(0, 87_384), 'base64').toString('latin1').split(/\r?\n\r?\n/, 1);
  const found: Record<string, string> = {};
  for (const line of head.replace(/\r?\n[\t ]+/g, ' ').split(/\r?\n/)) {
    const match = /^(content-type|return-path):(.*)$/i.exec(line);
    // The topmost occurrence wins; the detector matches unquoted parameters.
    if (match) found[match[1].toLowerCase()] ??= match[2].replace(/"/g, '').trim();
  }
  return found;
}

/** Decided once per reply, for both the conversation and the ticket. */
function isAutomatedReply(emailData: TicketConversationMatchInput['emailData']): boolean {
  return isAutomaticMail(detectAutomatedInboundMessage({
    headers: { ...emailData.headers, ...structuredHeaders(emailData.rawMimeBase64) },
  }));
}

/** Resolve the deepest conversation named by evidence, and require all other
 * evidence to be on its ancestor path. A missing ancestor in the headers is OK. */
export async function resolveFollowUpLineage(trx: Knex.Transaction, tenant: string, ids: string[]) {
  const db = tenantDb(trx, tenant);
  let lineage: string[] = [];
  for (const id of ids) {
    if (lineage.includes(id)) continue;
    const head = lineage.at(-1);
    const path: string[] = [];
    const seen = new Set<string>();
    let current: string | undefined = id;
    while (current && current !== head) {
      if (seen.has(current)) return null;
      seen.add(current);
      path.push(current);
      const parent: Pick<FollowUp, 'source_conversation_id'> | undefined = await db.table<FollowUp>(FOLLOW_UPS).where({ destination_conversation_id: current })
        .first('source_conversation_id');
      current = parent?.source_conversation_id;
    }
    if (head && current !== head) return null;
    lineage = [...lineage, ...path.reverse()];
  }
  return lineage;
}

export function createInboundMatcher(
  publish: ReturnType<typeof bindInboundConversationPublisher>,
): TicketConversationInboundMatcher['match'] {
  return async (input) => {
    const { tenantId, providerId, emailData, tokenCandidates, referenceIds, messageId, options } = input;
    let source: Promise<Buffer | undefined> | undefined;
    const loadSource = () => source ??= (async () => emailData.rawMimeBase64
      ? Buffer.from(emailData.rawMimeBase64, 'base64') : options.loadSourceMime?.())();
    const sender = mailboxAddress.safeParse(emailData.from?.email);
    const authResults = sender.success && emailData.senderAuth?.provider === emailData.provider
      ? senderAuthResultsFromEvidence(emailData.senderAuth, sender.data) : null;
    const auth = authResults?.dmarc !== 'fail' && allowsInternalSenderAttribution(authResults);
    const references = referenceIds.filter(isRfc822RoutingId);
    const routeIds = isRfc822RoutingId(messageId) ? [...references, messageId] : references;
    const tokenHashes = tokenCandidates.map(sha256Hex);

    /** Every refusal this matcher makes keeps the original message with its quarantine record. */
    const keepingSource = <Result extends Awaited<ReturnType<TicketConversationInboundMatcher['match']>>>(result: Result) =>
      result.outcome !== 'quarantined' ? result : {
        ...result,
        hold: (trx: Knex.Transaction, quarantineId: string) => holdReplySource(trx, {
          tenantId, providerId, quarantineId,
          messageId: emailData.id, providerType: emailData.provider,
          reason: result.reason, senderAuthenticated: sender.success && auth,
          senderAddress: sender.success ? sender.data : null,
          routing: {
            messageId: isRfc822RoutingId(messageId) ? messageId : null,
            referenceIds: references, tokenHashes,
          },
          sourceSha256: emailData.sourceSha256, loadSource,
        }),
      };

    const evaluate = async () => {
      const hasReservedEvidence = tokenCandidates.length > 0 || referenceIds.some(isConversationReference);
      if (tokenCandidates.some((token) => !/^tc1:[0-9a-f]{64}$/.test(token))) return invalidEvidence;
      if (messageId && isConversationReference(messageId)) return invalidEvidence;
      const loadDigest = async () => {
        if (emailData.sourceSha256) return emailData.sourceSha256;
        const bytes = await loadSource();
        return bytes && createHash('sha256').update(bytes).digest('hex');
      };
      const unauthenticated = { outcome: 'quarantined', reason: 'conversation_reply_sender_unauthenticated' } as const;

      const match = async (trx: Knex.Transaction) => {
        const db = tenantDb(trx, tenantId);
        const receipts = () => db.table<Receipt>(RECEIPTS).where({ provider_id: providerId });
        const readReceipt = (id: string) => receipts().where({ message_id: id }).first();
        // Check the inbound identity even when replayed with all routing headers removed.
        const prior = isRfc822RoutingId(messageId) ? await readReceipt(messageId) : undefined;
        if (prior) {
          if (!auth) return unauthenticated;
          const result = replayInboundReceipt(prior, await loadDigest());
          return result.outcome === 'conversation_accepted' ? accepted : result;
        }

        const routes = await db.table<Route>(ROUTES).where({ receiving_provider_id: providerId })
          .andWhere((query) => query.whereIn('reply_token_hash', tokenHashes).orWhereIn('message_id', routeIds))
          .select('conversation_id', 'mailbox_id', 'message_id', 'reply_token_hash', 'token_expires_at');
        if (routes.some((route) => route.message_id === messageId)) return identityConflict;
        const parents = references.length
          ? await receipts().whereIn('message_id', references).whereNotNull('publication_id')
            .select('conversation_id', 'channel_mailbox_id', 'message_id')
          : [];
        if (!hasReservedEvidence && !routes.length && !parents.length) return { outcome: 'not_ours' } as const;

        const checkedAt = new Date();
        if (tokenHashes.some((hash) => !routes.some((route) =>
          route.reply_token_hash === hash && route.token_expires_at && route.token_expires_at > checkedAt))) return invalidEvidence;

        // Arbitrary vendor references can accompany a known route. Reserved IDs
        // always claim to be ours, so every one must resolve in this mailbox.
        if (referenceIds.some((id) => isConversationReference(id) && !routes.some((route) => route.message_id === id))) {
          return invalidEvidence;
        }
        const evidence = [
          ...routes.map((route) => ({ conversationId: route.conversation_id, mailboxId: route.mailbox_id })),
          ...parents.map((parent) => ({ conversationId: parent.conversation_id, mailboxId: parent.channel_mailbox_id })),
        ];
        const target = evidence[0];
        if (!target || evidence.some(({ mailboxId }) => mailboxId !== target.mailboxId)) return invalidEvidence;

        const ids = [...new Set(evidence.map(({ conversationId }) => conversationId))];
        const lineage = await resolveFollowUpLineage(trx, tenantId, ids);
        if (!lineage?.length) return invalidEvidence;
        if (!sender.success || !auth) return unauthenticated;
        const digest = await loadDigest();
        if (!isRfc822RoutingId(messageId) || !digest || !/^[0-9a-f]{64}$/.test(digest)) {
          return invalidEvidence;
        }

        const result = await acceptInboundReply(trx, publish, { ...input, messageId }, {
          lineage, mailboxId: target.mailboxId, sender: sender.data, digest,
        });
        return result.outcome === 'conversation_accepted' ? accepted : result;
      };
      return withAdminTransaction((trx) => match(trx).catch(() => {
        // Knex errors can interpolate the email body, addresses and route keys.
        throw new Error('email_conversation_inbound_transaction_failed');
      }), options.durableExecution?.trx);
    };
    return keepingSource(await evaluate());
  };
}

export const loadInboundEmailConversation = (connection: Knex.Transaction, tenantId: string, conversationId: string) =>
  tenantDb(connection, tenantId).table<EmailConversation>('conversations')
    .where({ conversation_id: conversationId, kind: 'email', owner_type: 'ticket' })
    .first('conversation_id', 'owner_id', 'name', 'audience', 'created_by', 'kind', 'owner_type');

/** Accept an authenticated reply at a resolved destination. Both callers own the
 * outer transaction. The receipt claim precedes every publication and policy write. */
export async function acceptInboundReply(
  trx: Knex.Transaction,
  publish: ReturnType<typeof bindInboundConversationPublisher>,
  input: Pick<TicketConversationMatchInput, 'tenantId' | 'providerId' | 'emailData' | 'options' | 'mailbox'> & { messageId: string },
  target: {
    lineage: string[];
    mailboxId: string;
    sender: string;
    digest: string;
    receivingAddress?: string;
    authorizeDestination?: (trx: Knex.Transaction, conversation: EmailConversation) => Promise<void>;
  },
) {
  const { tenantId, providerId, emailData, messageId } = input;
  const { lineage, mailboxId, sender, digest, authorizeDestination } = target;
  const sourceId = lineage[lineage.length - 1];
  const { sanitizedText, sanitizedHtml } = parseEmailReply({
    ...emailData.body,
    text: emailData.body.textDerivedFromHtml ? '' : emailData.body.text,
  }, {}, { preserveHtmlEntities: true });
  const clean = (text: string) => text.replace(/tc1:[0-9a-f]{64}/gi, '').replace(/\0|\p{Surrogate}/gu, '').trim();
  const body = clean(sanitizedText) || (sanitizedHtml ? clean(await htmlReplyToPlainText(sanitizedHtml)) : '');
  const source = await loadInboundEmailConversation(trx, tenantId, sourceId);
  if (!source) return lineage.length > 1 ? followUpUnavailable : invalidEvidence;
  const automated = isAutomatedReply(emailData);
  // Classification can call an AI model. Complete it before taking the destination locks.
  const decide = await prepareConversationReplyReopen(trx, input,
    { ticketId: source.owner_id, sender, text: body, automated });

  let routeToFollowUp = lineage.length > 1;
  try {
    return await withSavepoint(trx, async (writeTrx) => {
      const scoped = tenantDb(writeTrx, tenantId);
      // Lock tickets root to leaf, then channels in the same order, then the mailbox.
      // An original reply and a reply to any descendant take their common locks in the same order.
      const owners = [];
      for (const conversationId of lineage) {
        const conversation = await loadInboundEmailConversation(writeTrx, tenantId, conversationId);
        const ticket = conversation && await lockConversationTicket(writeTrx, tenantId, conversation.owner_id);
        if (!conversation || !ticket) return routeToFollowUp ? followUpUnavailable : invalidEvidence;
        owners.push({ conversation, ticket });
      }
      const { conversation: currentSource, ticket: sourceTicket } = owners[owners.length - 1];
      if (sourceTicket.ticket_id !== source.owner_id) return invalidEvidence;

      await authorizeDestination?.(writeTrx, currentSource);

      const links = await scoped.table<FollowUp>(FOLLOW_UPS).whereIn('source_conversation_id', lineage)
        .forUpdate().select('*');
      const bySource = new Map(links.map((link) => [link.source_conversation_id, link]));
      const link = bySource.get(sourceId);
      const linkedTicket = link && await lockConversationTicket(writeTrx, tenantId, link.destination_ticket_id);
      const lockChannel = (conversationId: string) => scoped.table<EmailChannel>(CHANNELS)
        .where({ conversation_id: conversationId, mailbox_id: mailboxId })
        .forUpdate().first('conversation_id', 'mailbox_id', 'subject', 'root_message_id', 'reference_chain', 'revision');

      for (let index = 0; index < owners.length - 1; index++) {
        const parent = owners[index];
        const child = owners[index + 1];
        const edge = bySource.get(parent.conversation.conversation_id);
        if (!edge || edge.source_ticket_id !== parent.ticket.ticket_id ||
          edge.destination_conversation_id !== child.conversation.conversation_id ||
          edge.destination_ticket_id !== child.ticket.ticket_id ||
          child.ticket.client_id !== parent.ticket.client_id || child.ticket.board_id !== parent.ticket.board_id ||
          child.ticket.billing_profile_id !== parent.ticket.billing_profile_id ||
          child.conversation.audience !== parent.conversation.audience ||
          !await lockChannel(parent.conversation.conversation_id)) return followUpUnavailable;
      }
      const sourceChannel = await lockChannel(sourceId);
      if (!sourceChannel) return routeToFollowUp ? followUpUnavailable : invalidEvidence;
      const linkedChannel = link && await lockChannel(link.destination_conversation_id);
      const sendingMailbox = await scoped.table('email_sender_addresses').where({ sender_id: mailboxId })
        .forShare().first('email_address');
      const provider = await scoped.table('email_providers').where({ id: providerId }).forUpdate()
        .first('mailbox', 'provider_type');
      const receivingAddress = mailboxAddress.safeParse(provider?.mailbox);
      if (!receivingAddress.success || provider.provider_type !== emailData.provider
        || (target.receivingAddress && receivingAddress.data !== target.receivingAddress)
        || receivingAddress.data !== sendingMailbox?.email_address?.trim().toLowerCase()) return invalidEvidence;
      const now = new Date();
      const operationId = randomUUID();
      // A bounce or auto-reply is nobody to reply-all to: it would add mailer-daemon.
      const addresses = automated ? [] : [...new Set([sender, ...[...emailData.to, ...(emailData.cc ?? [])]
        .map(({ email }) => mailboxAddress.safeParse(email))
        .flatMap((parsed) => parsed.success ? [parsed.data] : [])])]
        .filter((address) => address !== receivingAddress.data);
      const writeReceipts = () => scoped.table(RECEIPTS).where({ provider_id: providerId });
      // Claim before deciding or creating anything. The completed receipt is
      // moved to its publication's channel within the same savepoint.
      const claim = await scoped.table(RECEIPTS).insert({
        tenant: tenantId, provider_id: providerId, message_id: messageId,
        conversation_id: sourceId, channel_mailbox_id: mailboxId,
        source_sha256: digest, sender_address: sender, reply_addresses: addresses, accepted_at: now,
      }).onConflict(['tenant', 'provider_id', 'message_id']).ignore().returning('message_id');
      if (!claim.length) {
        const existing = await writeReceipts().where({ message_id: messageId }).first();
        if (!existing) throw new Error('Inbound conversation receipt disappeared after claim');
        return replayInboundReceipt(existing, digest);
      }

      const resolveLinkedDestination = async () => {
        const conversation = link && await loadInboundEmailConversation(writeTrx, tenantId, link.destination_conversation_id);
        if (!link || link.source_ticket_id !== sourceTicket.ticket_id ||
          !linkedChannel || !linkedTicket || !conversation || conversation.owner_id !== linkedTicket.ticket_id ||
          linkedTicket.client_id !== sourceTicket.client_id || linkedTicket.board_id !== sourceTicket.board_id ||
          linkedTicket.billing_profile_id !== sourceTicket.billing_profile_id ||
          conversation.audience !== currentSource.audience) {
          throw new Error('Email conversation follow-up destination unavailable');
        }
        return { conversation, channel: linkedChannel };
      };

      let destination = { conversation: currentSource, channel: sourceChannel };
      const policy = await decide(writeTrx, receivingAddress.data);
      if (policy?.pastCutoff) {
        routeToFollowUp = true;
        destination = link ? await resolveLinkedDestination()
          : await createConversationFollowUp(writeTrx, tenantId, sourceTicket, currentSource, sourceChannel, now);
      }

      const content = JSON.stringify(body.split(/\r?\n/).map((text) => ({
        type: 'paragraph', content: text ? [{ type: 'text', text, styles: {} }] : [],
      })));
      const { conversation, channel } = destination;
      if (conversation.conversation_id !== sourceId) await authorizeDestination?.(writeTrx, conversation);
      await publish(writeTrx, { tenant: tenantId, ownerType: 'ticket', ownerId: conversation.owner_id },
        conversation.conversation_id, { operationId, content }, sender, automated,
        // A file name must not carry our reply token or address into the conversation.
        listInboundEmailFiles(emailData).map(({ id, name }) => ({ id, name: cleanReplyFileName(name) })));
      await addEmailConversationCorrespondents(writeTrx, tenantId, conversation.conversation_id, addresses);
      await scoped.table(CHANNELS).where({ conversation_id: conversation.conversation_id, mailbox_id: channel.mailbox_id })
        .update({
          reference_chain: [...new Set([...channel.reference_chain, `<${messageId}>`])],
          revision: channel.revision + 1, updated_at: now,
        });
      await scoped.table('email_providers').where({ id: providerId }).whereNull('conversation_reply_accepted_at')
        .update({ conversation_reply_accepted_at: now });
      await writeReceipts().where({ message_id: messageId })
        .update({ publication_id: operationId, conversation_id: conversation.conversation_id });
      if (policy && !policy.pastCutoff) await policy.apply();
      return { ...accepted, mailboxId: channel.mailbox_id, publicationId: operationId, conversationId: conversation.conversation_id, published: true } as const;
    });
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (authorizeDestination || !routeToFollowUp || code === '40P01' || code === '40001') throw error;
    // The savepoint has already rolled back. The caller persists quarantine
    // on the viable outer transaction (or a separate legacy transaction).
    return followUpUnavailable;
  }
}
