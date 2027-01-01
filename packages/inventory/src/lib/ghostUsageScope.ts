import type { Knex } from 'knex';
import { resolveTicketPopulationScope } from '@alga-psa/shared/lib/ticketQuery/ticketPopulationScope';
import type { IUserWithRoles } from '@alga-psa/types';
import type { NarrowGhostTickets } from './ghostUsage';

export async function ghostTicketNarrowing(
  conn: Knex,
  tenant: string,
  user: IUserWithRoles,
): Promise<NarrowGhostTickets> {
  const scope = await resolveTicketPopulationScope(conn, tenant, user, 'client');
  return query => { scope.apply(query); };
}
