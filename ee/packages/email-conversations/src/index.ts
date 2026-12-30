import type { Knex } from 'knex';
import { isEnterprise } from '@alga-psa/core/features';
import { tenantDb } from '@alga-psa/db';
import { isTicketConversationsProAvailable } from '@alga-psa/licensing';
import {
  CONVERSATION_AUDIENCES, ConversationError, createConversation, isConversationUuid, registerConversationKind,
  registerConversationDraftExtensionField,
  type ConversationActor, type ConversationKindRegistration, type CreateConversationInput,
} from '@alga-psa/conversations/server';
import { hasLiveTicketSeatArrangement } from '@alga-psa/tickets/lib/conversations/seatEligibility';
import { EmailConversationError } from './errors';
import { hasEmailConversationMatcher } from './matcherAvailability';
import { CHANNELS } from './storage';
import { EMAIL_RECIPIENTS_DRAFT_FIELD, registerEmailConversationSendWriter, validateEmailRecipients } from './sendReview';

export { EmailConversationError } from './errors';
export { registerEmailConversationMatcherAvailability } from './matcherAvailability';
export { addEmailConversationCorrespondents } from './storage';
export {
  EMAIL_RECIPIENTS_DRAFT_FIELD, prepareEmailConversationSend, confirmEmailConversationSend, hashEmailConversationEnvelope,
  type EmailConversationEnvelope, type EmailConversationSendReview, type ConfirmEmailConversationSendResult,
} from './sendReview';

interface EmailCreationInput {
  mailboxId: string;
  subject: string;
}

const emailKind: ConversationKindRegistration = {
  kind: 'email',
  composer: 'email',
  audiences: CONVERSATION_AUDIENCES,
  publish: 'reviewed_send',
  isAvailable: isTicketConversationsProAvailable,
  async prepareCreation({ trx, owner, actor, input, access }) {
    if (owner.ownerType !== 'ticket' || actor.tenant !== owner.tenant) {
      throw new ConversationError('CONVERSATION_NOT_SUPPORTED');
    }
    if (input.audience === 'shared_it') {
      if (!await hasLiveTicketSeatArrangement(trx, owner, access.ownerClientId, true)) {
        throw new ConversationError('CONVERSATION_AUDIENCE_NOT_ALLOWED');
      }
    } else {
      // Ticket deletion locks this row before deleting conversations.
      const ticket = await tenantDb(trx, owner.tenant).table('tickets')
        .where({ ticket_id: owner.ownerId }).forShare().first('ticket_id');
      if (!ticket) throw new ConversationError('CONVERSATION_NOT_FOUND');
    }
    if (!await hasEmailConversationMatcher(owner.tenant)) {
      throw new EmailConversationError('EMAIL_REPLY_MATCHER_UNAVAILABLE');
    }

    const details = input.kindInput as Partial<EmailCreationInput> | undefined;
    if (!isConversationUuid(details?.mailboxId)) throw new EmailConversationError('EMAIL_MAILBOX_UNAVAILABLE');
    const mailboxId = details.mailboxId.toLowerCase();
    const subject = typeof details.subject === 'string' ? details.subject.trim() : '';
    if (!subject || /[\r\n\0\p{Surrogate}]/u.test(subject)) throw new EmailConversationError('EMAIL_SUBJECT_INVALID');

    const { requireReplyCapableMailbox } = await import('./mailbox');
    await requireReplyCapableMailbox(trx, owner.tenant, mailboxId);
    const channels = () => tenantDb(trx, owner.tenant).table(CHANNELS);
    return {
      async persist(conversationId) {
        const now = new Date();
        await channels().insert({
          tenant: owner.tenant, conversation_id: conversationId, mailbox_id: mailboxId,
          subject, created_at: now, updated_at: now,
        });
      },
      async matchesReplay(conversationId) {
        return Boolean(await channels().where({
          conversation_id: conversationId, mailbox_id: mailboxId, subject,
        }).first('conversation_id'));
      },
    };
  },
};

export function registerEmailConversationKind(): void {
  if (!isEnterprise) return;
  registerConversationDraftExtensionField(EMAIL_RECIPIENTS_DRAFT_FIELD, validateEmailRecipients);
  registerConversationKind(emailKind);
  registerEmailConversationSendWriter(emailKind);
}

export function createTicketEmailConversation(
  db: Knex | Knex.Transaction, actor: ConversationActor, ticketId: string,
  input: Omit<CreateConversationInput, 'kind' | 'kindInput'> & EmailCreationInput,
) {
  const { mailboxId, subject, ...base } = input;
  return createConversation(db, actor, { tenant: actor.tenant, ownerType: 'ticket', ownerId: ticketId }, {
    ...base, kind: emailKind.kind, kindInput: { mailboxId, subject },
  });
}

export { deliverEmailConversationSend, reconcileEmailConversationSends, type EmailConversationDeliveryResult } from './delivery';
