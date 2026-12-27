import type { Knex } from 'knex';
import { resolveClientReadScope } from '@alga-psa/authorization/clientReadScope';
import { createTicketReadScope, applyTicketReadSql } from '@alga-psa/authorization/ticketReadAuthorization';
import { resolveRosterScope } from './ticketReportRoster';
import type { IUserWithRoles, TicketReportScope } from '@alga-psa/types';

/** Resolve report membership from the current reader, including on refresh or when a link is shared. */
export async function resolveTicketPopulationScope(
  knex: Knex, tenant: string, user: IUserWithRoles, scope: TicketReportScope,
) {
  const ticketRead = await createTicketReadScope(knex, tenant, user);
  const clientRead = await resolveClientReadScope(knex, {
    tenant, user, resourceType: 'client', requestCache: ticketRead.requestCache,
    createAdapter: () => ({ clientColumn: 't.client_id', applyAssignedUsers: query => void query.whereRaw('1 = 0') }),
  });
  const roster = scope === 'roster' ? await resolveRosterScope(user, knex) : undefined;
  return {
    roster,
    apply(query: Knex.QueryBuilder) {
      // Aggregates cannot project a per-row field mask. Keep restricted rows out
      // when the SQL path cannot represent the reader's policy.
      query.andWhere((builder: Knex.QueryBuilder) => {
        if (!applyTicketReadSql(builder, ticketRead).supported) builder.whereRaw('1 = 0');
      });
      if (clientRead.narrowed) query.andWhere(builder => clientRead.apply(builder));
      if (roster?.userIds) query.whereIn('t.assigned_to', roster.userIds);
      return query;
    },
  };
}
