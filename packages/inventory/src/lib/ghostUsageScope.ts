import type { Knex } from 'knex';
import type { AuthorizationRequestCache } from '@alga-psa/authorization/kernel';
import { findReport } from '@alga-psa/reporting/catalog/reportCatalog';
import { resolveReportClientScope } from '@alga-psa/reporting/lib/reports/clientScope';
import type { IUserWithRoles } from '@alga-psa/types';
import type { NarrowGhostTickets } from './ghostUsage';

/**
 * The ticket predicate every reader of the ghost funnel applies, resolved in one place.
 *
 * Unlike margin and write-offs, ghost usage is not the shop's own stock: each row is a client's closed
 * ticket, so the report narrows to the viewer's clients rather than being refused. The dashboard tile
 * counts the same funnel, so it has to ask the same question — a tenant-wide count beside a narrowed
 * list would be two answers to one question, one of them disclosing work the viewer may not read.
 *
 * The callback validates the ticket root even for a viewer without a restriction.
 */
export async function ghostTicketNarrowing(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  requestCache?: AuthorizationRequestCache,
): Promise<NarrowGhostTickets> {
  const scope = await resolveReportClientScope(conn, {
    tenant, user, requestCache, dataResources: findReport('inventory-ghost-usage')?.dataResources ?? {},
  });
  return (builder: Knex.QueryBuilder, alias: string) => scope.narrowAnchors(builder, [{ table: 'tickets', alias }]);
}
