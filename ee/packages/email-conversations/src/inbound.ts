import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb, withAdminTransaction, withSavepoint } from '@alga-psa/db';
import type { bindInboundConversationPublisher } from '@alga-psa/conversations/server';
import { allowsInternalSenderAttribution, senderAuthResultsFromEvidence } from '@alga-psa/shared/lib/email/senderAuthVerification';
import { htmlReplyToPlainText, parseEmailReply } from '@alga-psa/shared/lib/email/replyParser';
import { sha256Hex } from '@alga-psa/shared/services/email/inboundEmailIdentity';
import { isConversationReference, isRfc822RoutingId, type TicketConversationInboundMatcher } from '@alga-psa/shared/services/email/ticketConversationInboundAdmission';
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

function replay(receipt: Receipt, digest: string | undefined) {
  if (!receipt.publication_id) throw new Error('Incomplete inbound conversation receipt');
  return digest === receipt.source_sha256 ? accepted : identityConflict;
}

export function createInboundMatcher(
  publish: ReturnType<typeof bindInboundConversationPublisher>,
): TicketConversationInboundMatcher['match'] {
  return async (input) => {
    const { tenantId, providerId, emailData, tokenCandidates, referenceIds, messageId, options } = input;
    const hasReservedEvidence = tokenCandidates.length > 0 || referenceIds.some(isConversationReference);
    if (tokenCandidates.some((token) => !/^tc1:[0-9a-f]{64}$/.test(token))) return invalidEvidence;
    if (messageId && isConversationReference(messageId)) return invalidEvidence;
    const loadDigest = async () => emailData.sourceSha256 ?? await options.loadSourceSha256?.();
    const references = referenceIds.filter(isRfc822RoutingId);
    const routeIds = isRfc822RoutingId(messageId) ? [...references, messageId] : references;
    const tokenHashes = tokenCandidates.map(sha256Hex);
    const sender = mailboxAddress.safeParse(emailData.from?.email);
    const authResults = sender.success && emailData.senderAuth?.provider === emailData.provider
      ? senderAuthResultsFromEvidence(emailData.senderAuth, sender.data) : null;
    const auth = authResults?.dmarc !== 'fail' && allowsInternalSenderAttribution(authResults);
    const unauthenticated = { outcome: 'quarantined', reason: 'conversation_reply_sender_unauthenticated' } as const;

    const match = async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenantId);
      const receipts = () => db.table<Receipt>(RECEIPTS).where({ provider_id: providerId });
      const readReceipt = (id: string) => receipts().where({ message_id: id }).first();
      // Check the inbound identity even when replayed with all routing headers removed.
      const prior = isRfc822RoutingId(messageId) ? await readReceipt(messageId) : undefined;
      if (prior) return auth ? replay(prior, await loadDigest()) : unauthenticated;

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

      // Only a recorded source/destination pair may reconcile different conversation IDs.
      // The source also anchors lock ordering when the headers identify only the follow-up.
      const ids = [...new Set(evidence.map(({ conversationId }) => conversationId))];
      if (ids.length > 2) return invalidEvidence;
      const links = await db.table<FollowUp>(FOLLOW_UPS).whereIn('destination_conversation_id', ids);
      const explicitFollowUp = links[0];
      if (links.length > 1 || (ids.length > 1 && (!explicitFollowUp ||
        !ids.includes(explicitFollowUp.source_conversation_id)))) return invalidEvidence;
      const sourceId = explicitFollowUp?.source_conversation_id ?? target.conversationId;
      if (!sender.success || !auth) return unauthenticated;
      const digest = await loadDigest();
      if (!isRfc822RoutingId(messageId) || !digest || !/^[0-9a-f]{64}$/.test(digest)) {
        return invalidEvidence;
      }

      const { sanitizedText, sanitizedHtml } = parseEmailReply({
        ...emailData.body,
        text: emailData.body.textDerivedFromHtml ? '' : emailData.body.text,
      }, {}, { preserveHtmlEntities: true });
      const clean = (text: string) => text.replace(/tc1:[0-9a-f]{64}/gi, '').replace(/\0|\p{Surrogate}/gu, '').trim();
      const body = clean(sanitizedText) || (sanitizedHtml ? clean(await htmlReplyToPlainText(sanitizedHtml)) : '');
      const loadConversation = (connection: Knex.Transaction, conversationId: string) =>
        tenantDb(connection, tenantId).table<EmailConversation>('conversations')
          .where({ conversation_id: conversationId, kind: 'email', owner_type: 'ticket' })
          .first('conversation_id', 'owner_id', 'name', 'audience', 'created_by', 'kind', 'owner_type');
      const source = await loadConversation(trx, sourceId);
      if (!source) return explicitFollowUp ? followUpUnavailable : invalidEvidence;
      const policyTicketId = explicitFollowUp?.destination_ticket_id ?? source.owner_id;
      // Classification can call an AI model. Complete it before taking any row locks.
      const decide = await prepareConversationReplyReopen(trx, input,
        { ticketId: policyTicketId, sender: sender.data, text: body });

      let routeToFollowUp = Boolean(explicitFollowUp);
      try {
        return await withSavepoint(trx, async (writeTrx) => {
          const scoped = tenantDb(writeTrx, tenantId);
          // Ticket first (also the send/deletion order), then source and destination
          // channels, then provider. All workers for a pair start at the source ticket.
          const sourceTicket = await lockConversationTicket(writeTrx, tenantId, source.owner_id);
          const link = await scoped.table<FollowUp>(FOLLOW_UPS).where({ source_conversation_id: sourceId }).forUpdate().first();
          const linkedTicket = link && await lockConversationTicket(writeTrx, tenantId, link.destination_ticket_id);
          const lockChannel = (conversationId: string) => scoped.table<EmailChannel>(CHANNELS)
            .where({ conversation_id: conversationId, mailbox_id: target.mailboxId })
            .forUpdate().first('conversation_id', 'mailbox_id', 'subject', 'root_message_id', 'reference_chain', 'revision');
          const sourceChannel = await lockChannel(sourceId);
          const linkedChannel = link && await lockChannel(link.destination_conversation_id);
          const provider = await scoped.table('email_providers').where({ id: providerId }).forUpdate()
            .first('mailbox', 'provider_type');
          const sendingMailbox = await scoped.table('email_sender_addresses').where({ sender_id: target.mailboxId })
            .first('email_address');
          const currentSource = await loadConversation(writeTrx, sourceId);
          const receivingAddress = mailboxAddress.safeParse(provider?.mailbox);
          if (!receivingAddress.success || provider.provider_type !== emailData.provider
            || receivingAddress.data !== sendingMailbox?.email_address?.trim().toLowerCase()) return invalidEvidence;
          if (!sourceTicket || !currentSource || !sourceChannel || currentSource.owner_id !== sourceTicket.ticket_id) {
            return explicitFollowUp ? followUpUnavailable : invalidEvidence;
          }

          const now = new Date();
          const operationId = randomUUID();
          const addresses = [...new Set([sender.data, ...[...emailData.to, ...(emailData.cc ?? [])]
            .map(({ email }) => mailboxAddress.safeParse(email))
            .flatMap((parsed) => parsed.success ? [parsed.data] : [])])]
            .filter((address) => address !== receivingAddress.data);
          const writeReceipts = () => scoped.table(RECEIPTS).where({ provider_id: providerId });
          // Claim before deciding or creating anything. The completed receipt is
          // moved to its publication's channel within the same savepoint.
          const claim = await scoped.table(RECEIPTS).insert({
            tenant: tenantId, provider_id: providerId, message_id: messageId,
            conversation_id: sourceId, channel_mailbox_id: target.mailboxId,
            source_sha256: digest, sender_address: sender.data, reply_addresses: addresses, accepted_at: now,
          }).onConflict(['tenant', 'provider_id', 'message_id']).ignore().returning('message_id');
          if (!claim.length) {
            const existing = await writeReceipts().where({ message_id: messageId }).first();
            if (!existing) throw new Error('Inbound conversation receipt disappeared after claim');
            return replay(existing, digest);
          }

          const resolveLinkedDestination = async () => {
            const conversation = link && await loadConversation(writeTrx, link.destination_conversation_id);
            if (!link || link.source_ticket_id !== sourceTicket.ticket_id ||
              (explicitFollowUp && link.destination_conversation_id !== explicitFollowUp.destination_conversation_id) ||
              !linkedChannel || !linkedTicket || !conversation || conversation.owner_id !== linkedTicket.ticket_id ||
              linkedTicket.client_id !== sourceTicket.client_id || linkedTicket.board_id !== sourceTicket.board_id ||
              linkedTicket.billing_profile_id !== sourceTicket.billing_profile_id ||
              conversation.audience !== currentSource.audience) {
              throw new Error('Email conversation follow-up destination unavailable');
            }
            return { conversation, channel: linkedChannel };
          };

          let destination = explicitFollowUp
            ? await resolveLinkedDestination()
            : { conversation: currentSource, channel: sourceChannel };
          const policy = await decide(writeTrx, receivingAddress.data);
          if (policy?.pastCutoff && !explicitFollowUp) {
            routeToFollowUp = true;
            destination = link ? await resolveLinkedDestination()
              : await createConversationFollowUp(writeTrx, tenantId, sourceTicket, currentSource, sourceChannel, now);
          }

          const content = JSON.stringify(body.split(/\r?\n/).map((text) => ({
            type: 'paragraph', content: text ? [{ type: 'text', text, styles: {} }] : [],
          })));
          const { conversation, channel } = destination;
          await publish(writeTrx, { tenant: tenantId, ownerType: 'ticket', ownerId: conversation.owner_id },
            conversation.conversation_id, { operationId, content }, sender.data);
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
          return accepted;
        });
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (!routeToFollowUp || code === '40P01' || code === '40001') throw error;
        // The savepoint has already rolled back. The caller persists quarantine
        // on the viable outer transaction (or a separate legacy transaction).
        return followUpUnavailable;
      }
    };
    return withAdminTransaction((trx) => match(trx).catch(() => {
      // Knex errors can interpolate the email body, addresses and route keys.
      throw new Error('email_conversation_inbound_transaction_failed');
    }), options.durableExecution?.trx);
  };
}
