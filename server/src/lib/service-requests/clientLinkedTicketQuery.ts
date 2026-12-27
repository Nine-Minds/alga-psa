import type { Knex } from 'knex';
import type { tenantDb } from '@alga-psa/db';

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
