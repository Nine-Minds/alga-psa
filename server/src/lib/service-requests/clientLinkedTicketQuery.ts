import type { Knex } from 'knex';
import type { tenantDb } from '@alga-psa/db';
import { latestPortalPublicCommentTimes } from '@alga-psa/client-portal/lib/clientTicketConversation.server';

export const linkedTicketColumns = [
  'ticket.ticket_id as created_ticket_id',
  'ticket.ticket_number',
  'ticket.status_id as ticket_status_id',
  'status.name as ticket_status_name',
  'ticket.is_closed as ticket_status_is_closed',
  'ticket.updated_at as ticket_updated_at',
] as const;

export function joinServiceRequestLinkedTicket(
  db: ReturnType<typeof tenantDb>, query: Knex.QueryBuilder, type: 'left' | 'inner' = 'left',
) {
  db.tenantJoin(query, 'tickets as ticket', 'ticket.ticket_id', 'submission.created_ticket_id', {
    type,
    rootTenantColumn: 'submission.tenant',
    on: join => join.andOn('ticket.client_id', '=', 'submission.client_id'),
  });
  db.tenantJoin(query, 'statuses as status', 'status.status_id', 'ticket.status_id', {
    type: 'left',
    rootTenantColumn: 'ticket.tenant',
  });
}

export interface LinkedTicketActivity {
  created_ticket_id?: unknown;
  ticket_updated_at?: Date | string | null;
}

/**
 * A public reply need not touch `tickets.updated_at`, so move `ticket_updated_at` forward to the
 * newest comment the portal serves. Call this on authorization-projected rows: a withheld field is
 * absent from its row and stays absent.
 */
export async function withLatestPublicReplyTimes<T extends LinkedTicketActivity>(
  trx: Knex, tenant: string, rows: T[],
): Promise<T[]> {
  const linkedTicketId = (row: T) => 'ticket_updated_at' in row && typeof row.created_ticket_id === 'string'
    ? row.created_ticket_id
    : null;
  const ticketIds = [...new Set(rows.flatMap(row => linkedTicketId(row) ?? []))];
  const replyTimes = await latestPortalPublicCommentTimes(trx, tenant, ticketIds);
  return rows.map((row) => {
    const ticketId = linkedTicketId(row);
    const repliedAt = ticketId ? replyTimes.get(ticketId) : undefined;
    if (!repliedAt || (row.ticket_updated_at && new Date(row.ticket_updated_at) >= repliedAt)) return row;
    return { ...row, ticket_updated_at: repliedAt };
  });
}
