/**
 * What happened to each sent message, and a person's decision about one that did not go out.
 * Nothing here transports mail: a retry records a new pending attempt for delivery to claim.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { z } from 'zod';
import { tenantDb, withTransaction } from '@alga-psa/db';
import {
  ConversationError, isConversationUuid, requireReadableConversation, type ConversationActor,
} from '@alga-psa/conversations/server';
import { EmailConversationError } from './errors';
import { resolveMailboxSender, validateMailboxReadiness } from './mailbox';
import { lockDestination, OPERATIONS, sendActor, type EmailConversationEnvelope, type Operation } from './sendReview';
import { CHANNELS } from './storage';

export type EmailConversationSendStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'unknown';

export interface EmailConversationSendState {
  commentId: string;
  /** The latest attempt, which a decision names. */
  operationId: string;
  status: EmailConversationSendStatus;
  failureCode: string | null;
  /** Unknown, and someone decided not to send it again. */
  closed: boolean;
  /** Queued behind an email of this conversation whose outcome nobody has decided about. */
  held: boolean;
  /** This reader may send it again. `envelope` is then what would go out. */
  canRetry: boolean;
  /** This reader may close an unknown outcome without sending again, releasing later emails. */
  canClose: boolean;
  /** This attempt or an earlier one has an unknown outcome: sending again may deliver twice. */
  duplicateRisk: boolean;
  envelope?: EmailConversationEnvelope;
}

const undecided = (operation: Operation) => operation.state === 'sending' && operation.outcome_unknown;
const retryable = (operation: Operation) => operation.state === 'failed' || undecided(operation);

function statusOf({ state, outcome_unknown }: Operation): EmailConversationSendStatus {
  if (outcome_unknown) return 'unknown';
  if (state === 'sending' || state === 'sent' || state === 'failed') return state;
  return 'queued';
}

/** For every reader of the conversation, on the ticket named. Decisions are offered to senders only. */
export async function readEmailConversationSendStates(
  db: Knex, actor: ConversationActor, ticketId: string, conversationId: string,
): Promise<EmailConversationSendState[]> {
  const { conversation } = await requireReadableConversation(
    db, actor, { tenant: actor.tenant, ownerType: 'ticket', ownerId: ticketId }, conversationId);
  if (conversation.kind !== 'email') return [];
  const operations: Operation[] = await tenantDb(db, actor.tenant).table(OPERATIONS)
    .where({ conversation_id: conversation.conversationId }).whereNotNull('comment_id')
    .orderBy('attempt').orderBy('operation_id');
  const latest = new Map<string, Operation>();
  const mayHaveArrived = new Set<string>();
  for (const operation of operations) {
    latest.set(operation.comment_id!, operation);
    if (operation.outcome_unknown) mayHaveArrived.add(operation.comment_id!);
  }
  const blocked = [...latest.values()].some(undecided);
  return [...latest.values()].map((operation) => {
    const canRetry = conversation.canPost && retryable(operation);
    return {
      commentId: operation.comment_id!,
      operationId: operation.operation_id,
      status: statusOf(operation),
      failureCode: operation.failure_code,
      held: blocked && operation.state === 'pending',
      closed: operation.outcome_unknown && operation.state === 'failed',
      canRetry,
      canClose: conversation.canPost && undecided(operation),
      duplicateRisk: mayHaveArrived.has(operation.comment_id!),
      ...(canRetry && { envelope: operation.reviewed_envelope }),
    };
  });
}

const uuid = z.string().refine(isConversationUuid).transform((id) => id.toLowerCase());
const retryInput = z.strictObject({ operationId: uuid, acceptDuplicate: z.boolean().optional() });
const closeInput = z.strictObject({ operationId: uuid });

/** Takes the locks delivery and confirmation take, in their order, and returns the message's latest attempt. */
async function lockLatestAttempt(trx: Knex.Transaction, actor: ConversationActor, operationId: string) {
  const operations = () => tenantDb(trx, actor.tenant).table<Operation>(OPERATIONS);
  const named = await operations().where({ operation_id: operationId }).first('conversation_id', 'comment_id');
  if (!named?.comment_id) throw new ConversationError('CONVERSATION_NOT_FOUND');
  await lockDestination(trx, actor, named.conversation_id);
  const channel = await tenantDb(trx, actor.tenant).table(CHANNELS)
    .where({ conversation_id: named.conversation_id }).forUpdate().first('mailbox_id', 'subject');
  if (!channel) throw new EmailConversationError('EMAIL_MAILBOX_UNAVAILABLE');
  const latest: Operation = (await operations()
    .where({ conversation_id: named.conversation_id, comment_id: named.comment_id })
    .orderBy('attempt', 'desc').forUpdate().first())!;
  return { latest, channel, operations };
}

/**
 * Sends the reviewed content again for the same message. Any staff member who may send here may
 * decide, not only the author. Asking twice about one attempt yields one new attempt. The earlier
 * attempt keeps its outbound routes, so a reply to the copy that did arrive is still placed.
 */
export async function retryEmailConversationSend(
  db: Knex, actorInput: ConversationActor, input: z.input<typeof retryInput>,
): Promise<{ operationId: string }> {
  const { operationId, acceptDuplicate } = retryInput.parse(input);
  const actor = await sendActor(actorInput);
  return withTransaction(db, async (trx) => {
    const { latest, channel, operations } = await lockLatestAttempt(trx, actor, operationId);
    // Someone already decided about the attempt the caller saw.
    if (latest.operation_id !== operationId) return { operationId: latest.operation_id };
    if (!retryable(latest)) throw new EmailConversationError('EMAIL_SEND_NOT_RETRYABLE');
    // An earlier attempt may have arrived even when the latest one definitely did not.
    const mayHaveArrived = await operations()
      .where({ conversation_id: latest.conversation_id, comment_id: latest.comment_id, outcome_unknown: true })
      .first('operation_id');
    if (mayHaveArrived && !acceptDuplicate) throw new EmailConversationError('EMAIL_DUPLICATE_WARNING_REQUIRED');
    const message = await tenantDb(trx, actor.tenant).table('comments')
      .where({ comment_id: latest.comment_id }).whereNull('deleted_at').forShare().first('comment_id');
    if (!message) throw new ConversationError('CONVERSATION_NOT_FOUND');

    const reviewed = latest.reviewed_envelope;
    const sender = await resolveMailboxSender(trx, actor.tenant, channel.mailbox_id);
    const identity = await validateMailboxReadiness(trx, actor.tenant, sender, 'configuration');
    if (channel.mailbox_id !== reviewed.mailboxId || channel.subject !== reviewed.subject ||
        identity.from.email !== reviewed.from.email || identity.from.name !== reviewed.from.name ||
        identity.transport !== reviewed.transport || identity.microsoftProviderId !== reviewed.microsoftProviderId) {
      throw new EmailConversationError('EMAIL_MAILBOX_CHANGED');
    }

    const now = new Date();
    // Releases the thread. The attempt stays recorded as unknown.
    await operations().where({ operation_id: latest.operation_id })
      .update({ state: 'failed', decided_by: actor.userId, decided_at: now, updated_at: now });
    const next = randomUUID();
    await tenantDb(trx, actor.tenant).table(OPERATIONS).insert({
      tenant: actor.tenant, operation_id: next, conversation_id: latest.conversation_id, author_id: actor.userId,
      draft_revision: latest.draft_revision, reviewed_envelope: JSON.stringify(reviewed),
      envelope_hash: latest.envelope_hash, state: 'pending', comment_id: latest.comment_id, thread_id: latest.thread_id,
      published_operation_id: latest.published_operation_id ?? latest.operation_id, attempt: latest.attempt + 1,
      created_at: now, updated_at: now,
    });
    return { operationId: next };
  });
}

/** Decides not to resend an unknown email. It stays unknown, and later emails stop waiting for it. */
export async function closeEmailConversationSend(
  db: Knex, actorInput: ConversationActor, input: z.input<typeof closeInput>,
): Promise<void> {
  const { operationId } = closeInput.parse(input);
  const actor = await sendActor(actorInput);
  await withTransaction(db, async (trx) => {
    const { latest, operations } = await lockLatestAttempt(trx, actor, operationId);
    // Closing twice, or after someone else retried, has nothing left to do.
    if (latest.operation_id !== operationId || (latest.state === 'failed' && latest.outcome_unknown)) return;
    if (!undecided(latest)) throw new EmailConversationError('EMAIL_SEND_NOT_RETRYABLE');
    const now = new Date();
    await operations().where({ operation_id: operationId })
      .update({ state: 'failed', decided_by: actor.userId, decided_at: now, updated_at: now });
  });
}
