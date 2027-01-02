import type { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import { canReadConversation, isConversationUuid } from '@alga-psa/conversations/server';
import { isCapabilityServed } from '@alga-psa/core/capability';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { requireOutboundEmailAdmin } from '@alga-psa/integrations/lib/mspOutboundEmailAccess';
import { isTicketConversationsProAvailable } from '@alga-psa/licensing';
import type { QuarantineStatus } from '@alga-psa/shared/services/email/inboundQuarantineConstants';
import { normalizeRfc822MessageId } from '@alga-psa/shared/services/email/inboundEmailIdentity';
import { parseStagedMimeIntoEmailDetails } from '@alga-psa/shared/services/email/inboundEmailSourceStager';
import { importConversationReplyFiles } from '@alga-psa/shared/services/email/processInboundEmailArtifacts';
import { isConversationReference, isRfc822RoutingId } from '@alga-psa/shared/services/email/ticketConversationInboundAdmission';
import { EmailConversationError } from './errors';
import type { EmailConversation } from './followUp';
import { readVerifiedHeldReplySource, type HeldSourceRow } from './heldSourceAccess';
import { HELD_SOURCES } from './heldSources';
import { acceptInboundReply, loadInboundEmailConversation, resolveFollowUpLineage } from './inbound';
import { hasEmailConversationMatcher } from './matcherAvailability';
import { bindEmailConversationInboundPublisher } from './registration';
import { CHANNELS, mailboxAddress, ROUTES } from './storage';

type Admin = Parameters<typeof requireOutboundEmailAdmin>[0];
type QuarantineEntry = { id: string; status: QuarantineStatus; received_at: Date };

export interface ReleasedHeldReply {
  publicationId: string;
  conversationId: string;
}

async function resolveHeldReply<T>(
  user: Admin, quarantineId: string,
  resolve: (trx: Knex.Transaction, held: HeldSourceRow, entry: Pick<QuarantineEntry, 'status' | 'received_at'>) => Promise<T>,
): Promise<T> {
  const { knex, tenant } = await createTenantKnex();
  if (!tenant || user.tenant !== tenant || !(await requireOutboundEmailAdmin(user, knex)).allowed) {
    throw new EmailConversationError('EMAIL_HELD_SOURCE_FORBIDDEN');
  }
  if (!await isTicketConversationsProAvailable(tenant) || !await isCapabilityServed('ticket-conversations', tenant)) {
    throw new EmailConversationError('EMAIL_REPLY_MATCHER_UNAVAILABLE');
  }
  if (!isConversationUuid(quarantineId)) throw new EmailConversationError('EMAIL_HELD_SOURCE_UNAVAILABLE');

  return withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, tenant);
    // The existing queue's open-only dismissal UPDATE takes this same row lock.
    const entry = await db.table<QuarantineEntry>('inbound_email_quarantine')
      .where({ id: quarantineId }).forUpdate().first('status', 'received_at');
    const held = entry && await db.table<HeldSourceRow>(HELD_SOURCES).where({ quarantine_id: quarantineId }).first();
    if (!entry || !held) throw new EmailConversationError('EMAIL_HELD_SOURCE_UNAVAILABLE');
    return resolve(trx, held, entry);
  });
}

async function recordResolution(
  trx: Knex.Transaction, user: Admin, quarantineId: string, release?: ReleasedHeldReply,
): Promise<void> {
  const db = tenantDb(trx, user.tenant!);
  const now = new Date();
  const status = release ? 'released' : 'dismissed';
  await db.table(HELD_SOURCES).where({ quarantine_id: quarantineId })
    .update({
      resolution: status, resolved_by: user.user_id, resolved_at: now,
      ...(release && { released_publication_id: release.publicationId, released_conversation_id: release.conversationId }),
    });
  await db.table('inbound_email_quarantine').where({ id: quarantineId }).update({
    status, ...(status === 'dismissed' ? { dismissed_by: user.user_id, dismissed_at: now } : {}),
  });
}

/** Server-only. The first successful release fixes the destination returned on replay. */
export const releaseHeldReply = withAuth(async (user, { tenant }, quarantineId: string, destinationId: string): Promise<ReleasedHeldReply> => {
  const { result, files } = await resolveHeldReply(user, quarantineId, async (trx, held, { status, received_at }) => {
    if (status === 'dismissed' || held.resolution === 'dismissed') {
      throw new EmailConversationError('EMAIL_HELD_REPLY_RESOLVED');
    }
    const db = tenantDb(trx, tenant);
    const evidence = held.evidence;
    const providerId = held.provider_id;
    const messageId = evidence.message_id;
    const authorizeDestination = async (connection: Knex.Transaction, conversation: EmailConversation) => {
      if (!await canReadConversation(connection, {
        tenant, ownerId: conversation.owner_id, ownerType: 'ticket', conversationId: conversation.conversation_id,
        kind: 'email', audience: conversation.audience,
      }, user.user_id)) throw new EmailConversationError('EMAIL_HELD_DESTINATION_UNAVAILABLE');
    };
    const authorizeById = async (conversationId: string) => {
      const destination = await loadInboundEmailConversation(trx, tenant, conversationId);
      if (!destination) throw new EmailConversationError('EMAIL_HELD_DESTINATION_UNAVAILABLE');
      await authorizeDestination(trx, destination);
    };

    if (!held.sender_authenticated) throw new EmailConversationError('EMAIL_HELD_SENDER_UNAUTHENTICATED');
    if (!isRfc822RoutingId(messageId) || isConversationReference(messageId)) {
      throw new EmailConversationError('EMAIL_HELD_IDENTITY_CONFLICT');
    }
    if (status === 'released') {
      const { released_conversation_id: conversationId, released_publication_id: publicationId } = held;
      if (!conversationId || !publicationId) throw new EmailConversationError('EMAIL_HELD_SOURCE_UNAVAILABLE');
      await authorizeById(conversationId);
      return { result: { publicationId, conversationId } };
    }

    if (!await hasEmailConversationMatcher(tenant)) throw new EmailConversationError('EMAIL_REPLY_MATCHER_UNAVAILABLE');
    if (!isConversationUuid(destinationId)) throw new EmailConversationError('EMAIL_HELD_DESTINATION_UNAVAILABLE');
    const conversationId = destinationId.toLowerCase();
    await authorizeById(conversationId);
    const channel = await db.table(CHANNELS).where({ conversation_id: conversationId })
      .whereIn('mailbox_id', evidence.mailbox_ids).first('mailbox_id');
    if (!channel || !evidence.receiving_address) throw new EmailConversationError('EMAIL_HELD_DESTINATION_UNAVAILABLE');

    if (await db.table(ROUTES).where({ receiving_provider_id: providerId, message_id: messageId }).first('message_id')) {
      throw new EmailConversationError('EMAIL_HELD_IDENTITY_CONFLICT');
    }
    const source = await readVerifiedHeldReplySource(held);
    if (source.status !== 'available') throw new EmailConversationError('EMAIL_HELD_SOURCE_UNAVAILABLE');
    const { emailData, rfcMessageId } = await parseStagedMimeIntoEmailDetails({
      tenant, providerId, providerType: evidence.provider_type, rawMime: source.source,
    });
    const sender = mailboxAddress.safeParse(evidence.sender_address);
    const parsedSender = mailboxAddress.safeParse(emailData.from?.email);
    if (!sender.success || !parsedSender.success || sender.data !== parsedSender.data ||
        normalizeRfc822MessageId(rfcMessageId) !== messageId) {
      throw new EmailConversationError('EMAIL_HELD_SOURCE_CORRUPT');
    }

    const lineage = await resolveFollowUpLineage(trx, tenant, [conversationId]);
    if (!lineage?.length) throw new EmailConversationError('EMAIL_HELD_DESTINATION_UNAVAILABLE');
    const accepted = await acceptInboundReply(trx, bindEmailConversationInboundPublisher(), {
      tenantId: tenant, providerId, messageId,
      // Use the arrival time recorded at intake for the closed-ticket policy.
      emailData: { ...emailData, receivedAt: received_at.toISOString() },
      options: {}, mailbox: { address: evidence.receiving_address, conversationReplyAcceptedAt: null },
    }, {
      lineage, sender: sender.data, mailboxId: channel.mailbox_id, digest: source.sha256,
      receivingAddress: evidence.receiving_address, authorizeDestination,
    });
    if (accepted.outcome !== 'conversation_accepted') {
      throw new EmailConversationError(accepted.reason === 'conversation_reply_identity_conflict'
        ? 'EMAIL_HELD_IDENTITY_CONFLICT' : 'EMAIL_HELD_DESTINATION_UNAVAILABLE');
    }
    const published = 'published' in accepted;
    if (!evidence.mailbox_ids.includes(accepted.mailboxId)) {
      throw new EmailConversationError('EMAIL_HELD_DESTINATION_UNAVAILABLE');
    }
    if (!published) await authorizeById(accepted.conversationId);
    const result = { publicationId: accepted.publicationId, conversationId: accepted.conversationId };
    await recordResolution(trx, user, quarantineId, result);
    return {
      result,
      files: published ? { providerId, emailData } : undefined,
    };
  }).catch((error: unknown) => {
    if (error instanceof EmailConversationError) throw error;
    // Database and MIME errors can interpolate private message data.
    throw new EmailConversationError('EMAIL_HELD_RELEASE_FAILED');
  });

  // Like legacy inbound, use the committed receipt's file destination. A repeat
  // release never invokes the importer. Failed files use the existing missing-file notice.
  if (files) await importConversationReplyFiles(tenant, files.providerId, files.emailData, false);
  return result;
});

/** Server-only. Dismissal has no dependency on the retained bytes or sender verdict. */
export const dismissHeldReply = withAuth(async (user, _context, quarantineId: string): Promise<{ status: 'dismissed' }> =>
  resolveHeldReply(user, quarantineId, async (trx, held, { status }) => {
    if (status !== 'open' || held.resolution) throw new EmailConversationError('EMAIL_HELD_REPLY_RESOLVED');
    await recordResolution(trx, user, quarantineId);
    return { status: 'dismissed' };
  }),
);
