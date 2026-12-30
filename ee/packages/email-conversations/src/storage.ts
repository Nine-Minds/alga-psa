import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { EmailConversationError } from './errors';
import { z } from 'zod';

export const mailboxAddress = z.string().trim().toLowerCase().pipe(z.email().max(254));

export const ROUTES = 'email_conversation_outbound_routes';
export const CHANNELS = 'email_conversation_channels';
const CORRESPONDENTS = 'email_conversation_correspondents';

/** Server-internal storage primitive for an already authorized email conversation. */
export async function addEmailConversationCorrespondents(
  trx: Knex.Transaction, tenant: string, conversationId: string, addresses: readonly string[],
): Promise<void> {
  const parsed = mailboxAddress.array().safeParse(addresses);
  if (!parsed.success) throw new EmailConversationError('EMAIL_CORRESPONDENT_INVALID');
  if (!parsed.data.length) return;

  const now = new Date();
  await tenantDb(trx, tenant).table(CORRESPONDENTS)
    .insert([...new Set(parsed.data)].map((email_address) => ({
      tenant, conversation_id: conversationId, email_address, created_at: now,
    })))
    .onConflict(['tenant', 'conversation_id', 'email_address']).ignore();
}
