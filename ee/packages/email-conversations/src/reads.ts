/**
 * What the email screens need to know before anything is written. Actor comes from the session.
 */
import type { Knex } from 'knex';
import { isEnterprise } from '@alga-psa/core/features';
import { tenantDb, withTransaction } from '@alga-psa/db';
import {
  isConversationUuid, isTicketConversationsOpen, resolveConversationAccess, type ConversationActor,
} from '@alga-psa/conversations/server';
import { isTicketConversationsProAvailable } from '@alga-psa/licensing';
import { EmailConversationError } from './errors';
import { hasEmailConversationMatcher } from './matcherAvailability';
import { resolveMailboxSender, validateMailboxReadiness } from './mailbox';
import { lockDestination, OPERATIONS, sendActor, type Operation } from './sendReview';
import { CHANNELS } from './storage';

export interface EmailConversationMailbox {
  mailboxId: string;
  address: string;
  displayName: string | null;
}

export interface EmailConversationCreationOptions {
  /** Mailboxes that can send and receive replies. Empty: none can, and the screen says so. */
  mailboxes: EmailConversationMailbox[];
}

/**
 * Null when this actor cannot create an email conversation on this ticket. Nothing here contacts a
 * mail transport: creation probes the chosen mailbox's connection itself.
 */
export async function readEmailConversationCreation(
  db: Knex, actor: ConversationActor, ticketId: string,
): Promise<EmailConversationCreationOptions | null> {
  const { tenant } = actor;
  if (!isEnterprise || !isConversationUuid(ticketId) || !await isTicketConversationsOpen(tenant, 'start') ||
      !await isTicketConversationsProAvailable(tenant) || !await hasEmailConversationMatcher(tenant)) return null;
  const access = await resolveConversationAccess({ tenant, ownerType: 'ticket', ownerId: ticketId }, actor, { db });
  if (access.status !== 'allowed' || !access.canWrite || access.reader.kind !== 'staff') return null;

  const senders: Array<{ sender_id: string; email_address: string; display_name: string | null }> =
    await tenantDb(db, tenant).table('email_sender_addresses')
      .select('sender_id', 'email_address', 'display_name').orderBy('email_address').orderBy('sender_id');
  const mailboxes: EmailConversationMailbox[] = [];
  for (const sender of senders) {
    try {
      await withTransaction(db, async (trx) => validateMailboxReadiness(
        trx, tenant, await resolveMailboxSender(trx, tenant, sender.sender_id), 'configuration'));
    } catch (error) {
      if (error instanceof EmailConversationError) continue;
      throw error;
    }
    mailboxes.push({ mailboxId: sender.sender_id, address: sender.email_address, displayName: sender.display_name });
  }
  return { mailboxes };
}

export interface EmailConversationComposerContext {
  from: { email: string; name: string };
  subject: string;
  /** Reply-all from the latest accepted reply. Null before the first one. */
  defaults: { to: string[]; cc: string[] } | null;
  /** Everyone a sent email of this conversation went to. Null before the first one: nothing is new yet. */
  knownAddresses: string[] | null;
}

const normalized = (address: string) => address.trim().toLowerCase();

/** For someone who may send here; a seat technician is refused. */
export async function readEmailConversationComposer(
  db: Knex, actorInput: ConversationActor, conversationId: string,
): Promise<EmailConversationComposerContext> {
  const actor = await sendActor(actorInput);
  return withTransaction(db, async (trx) => {
    await lockDestination(trx, actor, conversationId);
    const scoped = tenantDb(trx, actor.tenant);
    const channel = await scoped.table(CHANNELS).where({ conversation_id: conversationId }).first('mailbox_id', 'subject');
    if (!channel) throw new EmailConversationError('EMAIL_MAILBOX_UNAVAILABLE');
    const sender = await resolveMailboxSender(trx, actor.tenant, channel.mailbox_id);

    // Our own addresses, any of which would loop the mail back into Alga.
    const own = new Set<string>([
      ...(await scoped.table('email_sender_addresses').pluck('email_address') as string[]),
      ...(await scoped.table('email_providers').pluck('mailbox') as string[]),
    ].map(normalized));
    const reply = await scoped.table('email_conversation_inbound_receipts')
      .where({ conversation_id: conversationId }).whereNotNull('publication_id')
      .orderBy('accepted_at', 'desc').orderBy('message_id', 'desc')
      .first('sender_address', 'reply_addresses');
    let defaults: EmailConversationComposerContext['defaults'] = null;
    if (reply) {
      const seen = new Set(own);
      const take = (addresses: string[]) => addresses.map(normalized)
        .filter((address) => !seen.has(address) && seen.add(address));
      const to = take([reply.sender_address]);
      defaults = { to, cc: take(reply.reply_addresses) };
    }

    const sent: Array<Pick<Operation, 'reviewed_envelope'>> = await scoped.table(OPERATIONS)
      .where({ conversation_id: conversationId, state: 'sent' }).select('reviewed_envelope');
    const knownAddresses = sent.length
      ? [...new Set(sent.flatMap(({ reviewed_envelope: { to, cc } }) => [...to, ...cc].map(normalized)))]
      : null;
    return { from: { email: sender.from.email, name: sender.from.name }, subject: channel.subject, defaults, knownAddresses };
  });
}
