import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { detectAutomatedInboundMessage } from '@alga-psa/shared/lib/email/automatedMessage';
import { findInternalUserByEmail } from '@alga-psa/shared/lib/email/internalUserByEmail';
import {
  applyInboundReplyReopenTransition, classifyInboundReplyAcknowledgement, decideInboundReplyReopen,
  loadInboundReplyPolicyContext, screenInboundReplyReopen,
} from '@alga-psa/shared/services/email/inboundReplyReopen';
import type { TicketConversationMatchInput } from '@alga-psa/shared/services/email/ticketConversationInboundAdmission';

const BOARD_SWITCH = 'inbound_reply_reopen_email_conversations_enabled';

/**
 * The closed-ticket policy for one newly accepted conversation reply. Call it before
 * the matcher takes its row locks: an acknowledgment check can wait on an AI model,
 * so it is made here. The returned function decides again and writes, on the
 * matcher's transaction, after the message is published.
 *
 * Nothing about the conversation reaches the ticket, its events or the logs.
 */
export async function prepareConversationReplyReopen(
  trx: Knex.Transaction,
  { emailData, tenantId, providerId, mailbox, options }: TicketConversationMatchInput,
  reply: { ticketId: string; sender: string; text: string },
): Promise<(receivingAddress: string) => Promise<void>> {
  const db = tenantDb(trx, tenantId);
  const { ticketId, sender } = reply;
  const subject = emailData.subject?.replace(/tc1:[0-9a-f]{64}/gi, '');
  const automated = detectAutomatedInboundMessage(emailData).isAutomated;

  const readFacts = async (lockTicket: boolean) => {
    const policy = await loadInboundReplyPolicyContext({ tenantId, ticketId, connection: trx, lockTicket });
    if (!policy) return null;
    const board = await db.table('boards').where({ board_id: policy.boardId }).first(BOARD_SWITCH);
    const internalUser = await findInternalUserByEmail(db, sender);
    return {
      policy, sideEnabled: Boolean(board?.[BOARD_SWITCH]), receivedAt: emailData.receivedAt, automated,
      senderIsInternal: Boolean(internalUser), internalUserId: internalUser?.user_id as string | undefined,
    };
  };

  // Own-mailbox mail is refused below; this also keeps it away from the AI model.
  const ownReply = sender === mailbox.address?.trim().toLowerCase();
  const preview = ownReply ? null : await readFacts(false);
  const acknowledgement = preview && screenInboundReplyReopen(preview) === 'needs_acknowledgement_check'
    ? await classifyInboundReplyAcknowledgement({
      tenantId, boardId: preview.policy.boardId, ticketId, subject, text: reply.text,
    })
    : undefined;

  return async (receivingAddress) => {
    // The mailbox owner's own reply never reopens, as on the native path.
    if (sender === receivingAddress) return;
    // Lock the ticket only if it looks reopenable: replies in two conversations of one
    // ticket hold different channel locks, and only one of them may reopen it.
    const current = await readFacts(false);
    if (!current) return;
    const screening = screenInboundReplyReopen(current);
    if (screening !== 'eligible' && screening !== 'needs_acknowledgement_check') return;
    const facts = await readFacts(true);
    if (!facts) return;

    const decision = await decideInboundReplyReopen({
      ...facts, tenantId, ticketId, acknowledgement, reply: { subject, text: reply.text }, connection: trx,
    });
    if (decision.result !== 'reopen' && decision.result !== 'no_open_status') return;
    // The board's fallback is its first status, which can be a closed one.
    const target = decision.target && await db.table('statuses')
      .where({ status_id: decision.target.statusId, is_closed: false }).first('status_id');
    if (!target) {
      // Unlike native mail with no status at all, the reply is kept: a retry cannot repair the board.
      console.warn('email conversations: ticket left closed; board has no usable open status', {
        tenantId, providerId, ticketId, boardId: facts.policy.boardId,
      });
      return;
    }
    const publishers = options.durableExecution?.eventPublishers;
    await applyInboundReplyReopenTransition({
      tenantId, ticketId, statusId: target.status_id, updatedByUserId: facts.internalUserId,
      existingConnection: trx, eventPublisher: publishers?.comment ?? publishers?.ticket,
    });
  };
}
