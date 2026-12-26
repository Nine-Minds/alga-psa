/**
 * `ticket-conversations` participation: a tenant with at least one `conversations` row is served,
 * so switching the rollout flag off never strands stored conversations.
 *
 * Registered by importing this module (the gate and the server entry both do). It opens no
 * connection at import time. Without it the gate fails closed.
 *
 * Caching: the gate caches a decision for 30s, "not served" included. The process that creates a
 * tenant's first conversation invalidates after commit and serves it at once; other processes catch
 * up within the cache time.
 */
import type { Knex } from 'knex';
import { registerCapabilityParticipation, type ParticipationResolver } from '@alga-psa/core/capability';
import { getAdminConnection, tenantDb } from '@alga-psa/db';
import { isConversationUuid } from './access';

export const TICKET_CONVERSATIONS_CAPABILITY = 'ticket-conversations';

const READ_REASON = 'ticket-conversations capability resolver: pre-tenant-context participation read, filtered by tenant ids';

/** One statement for any number of tenants. Throws on a database error so the gate fails closed. */
export async function ticketConversationParticipants(tenantIds: readonly string[], db?: Knex): Promise<Set<string>> {
  const ids = [...new Set(tenantIds.filter(isConversationUuid))];
  if (ids.length === 0) return new Set();
  const conn = db ?? await getAdminConnection();
  const rows = await tenantDb(conn, '__ticket_conversations_capability__')
    .unscoped('conversations', READ_REASON).whereIn('tenant', ids).distinct('tenant');
  return new Set<string>(rows.map((row: { tenant: string }) => row.tenant));
}

const participation: ParticipationResolver = ({ tenantIds }) => ticketConversationParticipants(tenantIds);

/** Idempotent; exported for hosts that must register again after a registry reset (tests). */
export function registerTicketConversationsParticipation(): void {
  registerCapabilityParticipation(TICKET_CONVERSATIONS_CAPABILITY, participation);
}

registerTicketConversationsParticipation();
