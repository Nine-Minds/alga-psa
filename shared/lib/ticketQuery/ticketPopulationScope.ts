import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { resolveClientReadScope } from '@alga-psa/authorization/clientReadScope';
import { createTicketReadScope, applyTicketReadSql, narrowTicketQueryToReadable } from '@alga-psa/authorization/ticketReadAuthorization';
import { resolveRosterScope } from './ticketReportRoster';
import type { IUserWithRoles, TicketReportScope } from '@alga-psa/types';

export class TicketPopulationPermissionError extends Error {
  constructor() {
    super('Permission denied: Ticket reports are unavailable when your access policy hides ticket fields.');
  }
}

/** Resolve report membership from the current reader, including when a link is shared. */
export async function resolveTicketPopulationScope(
  knex: Knex, tenant: string, user: IUserWithRoles, scope: TicketReportScope,
) {
  const ticketRead = await createTicketReadScope(knex, tenant, user);
  if (ticketRead.rules.some(rule => rule.redactedFields?.length)) {
    throw new TicketPopulationPermissionError();
  }
  const clientRead = await resolveClientReadScope(knex, {
    tenant, user, resourceType: 'client', requestCache: ticketRead.requestCache,
    createAdapter: () => ({ clientColumn: 't.client_id', applyAssignedUsers: query => void query.whereRaw('1 = 0') }),
  });
  const roster = scope === 'roster' ? await resolveRosterScope(user, knex) : undefined;
  const applyClientAndRoster = (query: Knex.QueryBuilder) => {
    if (clientRead.narrowed) query.andWhere(builder => clientRead.apply(builder));
    if (roster?.userIds) query.whereIn('t.assigned_to', roster.userIds);
    return query;
  };

  const candidates = applyClientAndRoster(tenantDb(knex, tenant).table('tickets as t'));
  if (!applyTicketReadSql(candidates.clone(), ticketRead).supported) {
    // Resolve readable IDs once, within the same tenant, client and roster
    // scope. Every aggregate and bucket can reuse the resulting subquery.
    await narrowTicketQueryToReadable(knex, ticketRead, candidates);
    const readableIds = candidates.select('t.ticket_id');
    return { roster, apply: (query: Knex.QueryBuilder) => query.whereIn('t.ticket_id', readableIds.clone()) };
  }

  return {
    roster,
    apply(query: Knex.QueryBuilder) {
      applyClientAndRoster(query);
      return query.andWhere(builder => { applyTicketReadSql(builder, ticketRead); });
    },
  };
}
