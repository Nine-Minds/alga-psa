import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb, withAdminTransaction } from '@alga-psa/db';
import type { bindInboundConversationPublisher } from '@alga-psa/conversations/server';
import { allowsInternalSenderAttribution, senderAuthResultsFromEvidence } from '@alga-psa/shared/lib/email/senderAuthVerification';
import { htmlReplyToPlainText, parseEmailReply } from '@alga-psa/shared/lib/email/replyParser';
import { sha256Hex } from '@alga-psa/shared/services/email/inboundEmailIdentity';
import { isConversationReference, isRfc822RoutingId, type TicketConversationInboundMatcher } from '@alga-psa/shared/services/email/ticketConversationInboundAdmission';
import { holdReplySource } from './heldSources';
import { prepareConversationReplyReopen } from './reopen';
import { addEmailConversationCorrespondents, CHANNELS, mailboxAddress, ROUTES } from './storage';

const RECEIPTS = 'email_conversation_inbound_receipts';
const invalidEvidence = { outcome: 'quarantined', reason: 'conversation_reply_evidence_invalid' } as const;
const identityConflict = { outcome: 'quarantined', reason: 'conversation_reply_identity_conflict' } as const;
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

    const decide = async () => {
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
        if (!target || evidence.some(({ conversationId, mailboxId }) =>
          conversationId !== target.conversationId || mailboxId !== target.mailboxId)) return invalidEvidence;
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
        // Unlocked on purpose: any AI call happens here. A missing destination is refused below.
        const ticket = await db.table('conversations').where({
          conversation_id: target.conversationId, kind: 'email', owner_type: 'ticket',
        }).first('owner_id');
        const reopen = ticket && await prepareConversationReplyReopen(trx, input,
          { ticketId: ticket.owner_id, sender: sender.data, text: body });

        const channelKey = { conversation_id: target.conversationId, mailbox_id: target.mailboxId };
        const channel = await db.table(CHANNELS).where(channelKey).forUpdate().first('reference_chain', 'revision');
        const provider = await db.table('email_providers').where({ id: providerId }).forUpdate().first('mailbox', 'provider_type');
        const sendingMailbox = await db.table('email_sender_addresses').where({ sender_id: target.mailboxId })
          .first('email_address');
        const destination = await db.table('conversations').where({
          conversation_id: target.conversationId, kind: 'email', owner_type: 'ticket',
        }).first('owner_id');
        const receivingAddress = mailboxAddress.safeParse(provider?.mailbox);
        if (!channel || !destination || !receivingAddress.success || provider.provider_type !== emailData.provider
          || receivingAddress.data !== sendingMailbox?.email_address?.trim().toLowerCase()) return invalidEvidence;

        const now = new Date();
        const operationId = randomUUID();
        const addresses = [...new Set([sender.data, ...[...emailData.to, ...(emailData.cc ?? [])]
          .map(({ email }) => mailboxAddress.safeParse(email))
          .flatMap((parsed) => parsed.success ? [parsed.data] : [])])]
          .filter((address) => address !== receivingAddress.data);
        const claim = await db.table(RECEIPTS).insert({
          tenant: tenantId, provider_id: providerId, message_id: messageId,
          conversation_id: target.conversationId, channel_mailbox_id: target.mailboxId,
          source_sha256: digest, sender_address: sender.data, reply_addresses: addresses, accepted_at: now,
        }).onConflict(['tenant', 'provider_id', 'message_id']).ignore().returning('message_id');
        if (!claim.length) {
          const existing = await readReceipt(messageId);
          if (!existing) throw new Error('Inbound conversation receipt disappeared after claim');
          return replay(existing, digest);
        }

        const content = JSON.stringify(body.split(/\r?\n/).map((text) => ({
          type: 'paragraph', content: text ? [{ type: 'text', text, styles: {} }] : [],
        })));
        await publish(trx, { tenant: tenantId, ownerType: 'ticket', ownerId: destination.owner_id },
          target.conversationId, { operationId, content }, sender.data);
        await addEmailConversationCorrespondents(trx, tenantId, target.conversationId, addresses);
        await db.table(CHANNELS).where(channelKey).update({
          reference_chain: [...new Set([...channel.reference_chain, `<${messageId}>`])],
          revision: channel.revision + 1, updated_at: now,
        });
        await db.table('email_providers').where({ id: providerId }).whereNull('conversation_reply_accepted_at')
          .update({ conversation_reply_accepted_at: now });
        await receipts().where({ message_id: messageId }).update({ publication_id: operationId });
        await reopen?.(receivingAddress.data);
        return accepted;
      };
      return withAdminTransaction((trx) => match(trx).catch(() => {
        // Knex errors can interpolate the email body, addresses and route keys.
        throw new Error('email_conversation_inbound_transaction_failed');
      }), options.durableExecution?.trx);
    };
    return keepingSource(await decide());
  };
}
