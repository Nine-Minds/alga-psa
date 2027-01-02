import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { applyTicketVisibilityFilter } from '@alga-psa/authorization/portal/visibility';
import { getClientContactVisibilityContext } from '@alga-psa/authorization/portal/visibility.server';

export function portalVisibleTickets(
  connection: Knex | Knex.Transaction,
  tenant: string,
  visibility: Awaited<ReturnType<typeof getClientContactVisibilityContext>>,
  alias = 't',
): Knex.QueryBuilder {
  const tickets = tenantDb(connection, tenant).table(`tickets as ${alias}`);
  if (!visibility.clientId) return tickets.whereRaw('1 = 0');
  return applyTicketVisibilityFilter(tickets.where({ [`${alias}.client_id`]: visibility.clientId }), visibility, {
    boardColumn: `${alias}.board_id`,
    contactColumn: `${alias}.contact_name_id`,
    billingProfileColumn: `${alias}.billing_profile_id`,
    watchListColumn: `${alias}.attributes`,
    contactGroupColumn: `${alias}.contact_group_id`,
    sharedWorkspaceTickets: { ticketIdColumn: `${alias}.ticket_id`, closedColumn: `${alias}.is_closed` },
  });
}

export { getClientContactVisibilityContext };
