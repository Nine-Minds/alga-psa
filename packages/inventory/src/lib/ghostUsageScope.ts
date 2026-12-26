import type { Knex } from 'knex';
import { resolveReportClientScope, type ReportClientScope } from '@alga-psa/reporting/lib/reports/clientScope';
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
 * `undefined` for a viewer nothing narrows, which is the "no predicate" the query layer expects.
 *
 * A caller that has already resolved the viewer's scope passes it as `resolved`.
 */
export async function ghostTicketNarrowing(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  resolved?: ReportClientScope,
): Promise<NarrowGhostTickets | undefined> {
  const scope = resolved ?? (await resolveReportClientScope(conn, { tenant, user }));
  if (!scope.narrowed) return undefined;
  return (builder: Knex.QueryBuilder, alias: string) => scope.narrowAnchors(builder, [{ table: 'tickets', alias }]);
}
