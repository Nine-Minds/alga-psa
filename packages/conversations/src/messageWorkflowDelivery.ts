import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { publishStoredWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { ticketConversationMessageAddedEventPayloadSchema } from '@alga-psa/event-schemas';
import { isTicketConversationsOpen } from './gate';

const TABLE = 'conversation_message_publications';
const EVENT_TYPE = 'TICKET_CONVERSATION_MESSAGE_ADDED';
const LEASE_MS = 2 * 60_000;
const BATCH_SIZE = 100;

type PublicationKey = { tenant: string; operationId: string; commentId: string };

/**
 * Claim a committed intent by moving its due time forward. The same due time is
 * the lease token for acknowledging delivery. A crashed or failed dispatcher
 * leaves the intent due again after the lease. Stream retries use the same ID.
 */
export async function dispatchConversationMessageEvent(
  conn: Knex, { tenant, operationId, commentId }: PublicationKey,
): Promise<void> {
  const receipt = () => tenantDb(conn, tenant).table(TABLE).where({
    operation_id: operationId, comment_id: commentId,
  });
  try {
    if (!await isTicketConversationsOpen(tenant, 'serve')) return;
    const now = new Date();
    const lease = new Date(now.getTime() + LEASE_MS);
    const [claimed] = await receipt().where('workflow_event_due_at', '<=', now)
      .update({ workflow_event_due_at: lease }).returning('workflow_event_payload');
    if (!claimed) return;
    const payload = ticketConversationMessageAddedEventPayloadSchema.parse(claimed.workflow_event_payload);
    if (payload.tenantId !== tenant || payload.messageId !== commentId) {
      throw new Error('Invalid conversation workflow event identity');
    }
    await publishStoredWorkflowEvent({ eventType: EVENT_TYPE, payload }, { eventId: commentId, strict: true });
    await receipt().where('workflow_event_due_at', lease)
      .update({ workflow_event_due_at: null, workflow_event_payload: null });
  } catch {
    logger.error('[conversations] Workflow event delivery will retry', { eventType: EVENT_TYPE, tenant, commentId });
  }
}

/** Run from the existing recurring publication recovery job. Read only due receipt keys. */
export async function reconcileConversationMessageEvents(conn: Knex, tenant?: string): Promise<void> {
  const rows = tenant
    ? tenantDb(conn, tenant).table(TABLE)
    : tenantDb(conn, '__conversation_workflow_recovery__')
      .unscoped(TABLE, 'Scheduled conversation workflow event recovery across tenants');
  const pending = await rows.where('workflow_event_due_at', '<=', new Date())
    .orderBy(['workflow_event_due_at', 'tenant', 'operation_id']).limit(BATCH_SIZE)
    .select('tenant', 'operation_id', 'comment_id');
  for (const row of pending) {
    await dispatchConversationMessageEvent(conn, {
      tenant: row.tenant, operationId: row.operation_id, commentId: row.comment_id,
    });
  }
}
