import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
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
 * so it is made here. The returned function decides under the caller's ticket
 * lock and defers any status transition until after publication.
 *
 * Nothing about the conversation reaches the ticket, its events or the logs.
 */
export async function prepareConversationReplyReopen(
  trx: Knex.Transaction,
  { emailData, tenantId, providerId, mailbox, options }: Pick<TicketConversationMatchInput, 'emailData' | 'tenantId' | 'providerId' | 'mailbox' | 'options'>,
  reply: { ticketId: string; sender: string; text: string; automated: boolean },
) {
  const { ticketId, sender, automated } = reply;
  const subject = emailData.subject?.replace(/tc1:[0-9a-f]{64}/gi, '');

  const readFacts = async (connection: Knex.Transaction) => {
    const db = tenantDb(connection, tenantId);
    const policy = await loadInboundReplyPolicyContext({ tenantId, ticketId, connection });
    if (!policy) return null;
    const board = await db.table('boards').where({ board_id: policy.boardId }).first(BOARD_SWITCH);
    const internalUser = await findInternalUserByEmail(db, sender);
    return {
      policy, sideEnabled: Boolean(board?.[BOARD_SWITCH]), receivedAt: emailData.receivedAt,
      // A conversation reply is only ever automated in the narrow sense.
      automaticMail: automated, automated,
      senderIsInternal: Boolean(internalUser), internalUserId: internalUser?.user_id as string | undefined,
    };
  };

  // Own-mailbox mail is refused below; this also keeps it away from the AI model.
  const ownReply = sender === mailbox.address?.trim().toLowerCase();
  const preview = ownReply ? null : await readFacts(trx);
  const acknowledgement = preview && screenInboundReplyReopen(preview) === 'needs_acknowledgement_check'
    ? await classifyInboundReplyAcknowledgement({
      tenantId, boardId: preview.policy.boardId, ticketId, subject, text: reply.text,
    })
    : undefined;

  return async (connection: Knex.Transaction, receivingAddress: string) => {
    if (sender === receivingAddress) return;
    const facts = await readFacts(connection);
    if (!facts) return;
    if (screenInboundReplyReopen(facts) === 'needs_acknowledgement_check'
      && (!acknowledgement || facts.policy.boardId !== preview?.policy.boardId)) {
      // The policy changed since the preview. Retry so the AI call still happens outside locks.
      throw new Error('Email conversation acknowledgment policy changed');
    }
    const decision = await decideInboundReplyReopen({
      ...facts, tenantId, ticketId, acknowledgement, reply: { subject, text: reply.text }, connection,
    });
    if (decision.result === 'past_cutoff') return { pastCutoff: true } as const;
    if (decision.result !== 'reopen' && decision.result !== 'no_open_status') return;
    const db = tenantDb(connection, tenantId);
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
    return { pastCutoff: false, apply: () => applyInboundReplyReopenTransition({
      tenantId, ticketId, statusId: target.status_id, updatedByUserId: facts.internalUserId,
      acknowledgement: decision.acknowledgement,
      existingConnection: connection, eventPublisher: publishers?.comment ?? publishers?.ticket,
    }) } as const;
  };
}
