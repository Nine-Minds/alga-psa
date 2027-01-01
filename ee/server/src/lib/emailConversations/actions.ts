'use server';

import { getApiKeyUserOverride, withAuth } from '@alga-psa/auth';
import logger from '@alga-psa/core/logger';
import { getConnection } from '@alga-psa/db';
import { createConversationFileStorage } from '@alga-psa/conversations/files/storage';
import '@alga-psa/tickets/lib/conversations/registerTicketConversationAccess';
import type { Conversation, ConversationAudience } from '@alga-psa/conversations';
import {
  closeEmailConversationSend, confirmEmailConversationSend, createTicketEmailConversation,
  deliverEmailConversationSend, prepareEmailConversationSend, readEmailConversationComposer,
  readEmailConversationCreation, readEmailConversationSendStates, reconcileEmailConversationSends,
  retryEmailConversationSend,
} from '@alga-psa/ee-email-conversations';
import type { Knex } from 'knex';

export type EmailActionResult<T> = { ok: true; result: T } | { ok: false; code: string };

// By name: the kind registered at boot may throw from another bundled copy of these classes.
const EXPECTED = new Set(['ConversationError', 'ConversationFileError', 'EmailConversationError']);

async function emailAction<T>(tenant: string, work: (db: Knex) => Promise<T>): Promise<EmailActionResult<T>> {
  // Reviewing and sending are a person's decisions, never an API key's.
  if (getApiKeyUserOverride()) return { ok: false, code: 'CONVERSATION_FORBIDDEN' };
  try {
    return { ok: true, result: await work(await getConnection(tenant)) };
  } catch (error) {
    if (error instanceof Error && EXPECTED.has(error.name) && 'code' in error) {
      return { ok: false, code: String(error.code) };
    }
    throw error;
  }
}

/** Delivery starts now rather than at the next sweep, which remains the fallback. Never awaited:
 * the screen follows the send state. */
function startDelivery(db: Knex, tenant: string, operationId: string): void {
  void deliverEmailConversationSend(db, tenant, operationId, createConversationFileStorage(tenant)).catch(() => {
    // The error can carry message content, so only identifiers are logged.
    logger.error('[email-conversations] Delivery did not start; recovery will retry', { tenant, operationId });
  });
}

export const getEmailConversationCreation = withAuth(async (user, { tenant }, ticketId: string) =>
  emailAction(tenant, (db) => readEmailConversationCreation(db, { tenant, userId: user.user_id }, ticketId)));

export interface CreateEmailConversationRequest {
  name: string;
  audience: ConversationAudience;
  creationOperationId: string;
  mailboxId: string;
  subject: string;
}

export const createEmailConversation = withAuth(async (
  user, { tenant }, ticketId: string, request: CreateEmailConversationRequest,
): Promise<EmailActionResult<Conversation>> => {
  const { name, audience, creationOperationId, mailboxId, subject } = request;
  return emailAction(tenant, (db) => createTicketEmailConversation(db, { tenant, userId: user.user_id }, ticketId,
    { name, audience, creationOperationId, mailboxId, subject }));
});

export const getEmailConversationComposer = withAuth(async (user, { tenant }, conversationId: string) =>
  emailAction(tenant, (db) => readEmailConversationComposer(db, { tenant, userId: user.user_id }, conversationId)));

export const prepareEmailSend = withAuth(async (user, { tenant }, conversationId: string, revision: number) =>
  emailAction(tenant, (db) => prepareEmailConversationSend(
    db, { tenant, userId: user.user_id }, { conversationId, revision }, createConversationFileStorage(tenant))));

export const sendReviewedEmail = withAuth(async (
  user, { tenant }, review: { operationId: string; envelopeHash: string; revision: number },
) => emailAction(tenant, async (db) => {
  const { operationId, envelopeHash, revision } = review;
  const result = await confirmEmailConversationSend(
    db, { tenant, userId: user.user_id }, { operationId, envelopeHash, revision }, createConversationFileStorage(tenant));
  // A repeated confirmation delivers nothing twice: only a pending operation can be claimed.
  if (result.status === 'confirmed') startDelivery(db, tenant, operationId);
  return { status: result.status };
}));

export const getEmailSendStates = withAuth(async (user, { tenant }, ticketId: string, conversationId: string) =>
  emailAction(tenant, (db) => readEmailConversationSendStates(db, { tenant, userId: user.user_id }, ticketId, conversationId)));

export const retryEmailSend = withAuth(async (
  user, { tenant }, operationId: string, acceptDuplicate: boolean,
) => emailAction(tenant, async (db) => {
  const attempt = await retryEmailConversationSend(db, { tenant, userId: user.user_id }, { operationId, acceptDuplicate });
  startDelivery(db, tenant, attempt.operationId);
  return null;
}));

export const closeEmailSend = withAuth(async (user, { tenant }, operationId: string) =>
  emailAction(tenant, async (db) => {
    await closeEmailConversationSend(db, { tenant, userId: user.user_id }, { operationId });
    // Emails that waited behind this one can go now.
    void reconcileEmailConversationSends(db, createConversationFileStorage, tenant).catch(() => {
      logger.error('[email-conversations] Delivery recovery did not start', { tenant });
    });
    return null;
  }));
