import type { Knex } from 'knex';
import { isClientUserType, type IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import {
  RequestLocalAuthorizationCache,
  builtinResolversRestrict,
  bundleRulesRestrict,
  polymorphicClientsHook,
  polymorphicUnownedHook,
  type AuthorizationRequestCache,
  type RelationshipSqlAdapter,
} from '@alga-psa/authorization/kernel';
import { resolveClientReadScope, type ClientReadScope } from '@alga-psa/authorization/clientReadScope';
import { applyReadScope, resolveNarrowedReadScope } from '@alga-psa/authorization/readScope';
import {
  createInteractionRelationshipSqlAdapter,
  createProjectRelationshipSqlAdapter,
} from '@alga-psa/authorization/clientScopeSqlAdapters';
import { createTicketReadScope, narrowTicketQueryToReadable } from '@alga-psa/authorization/ticketReadAuthorization';
import { probeTenantAuthorizationScope } from '@alga-psa/authorization/subject/tenantScope';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';

/**
 * Physical mapping the shared read-authorization SQL compiler needs for `time_entries`.
 *
 * A time entry has no client column: its client is the client of its work item
 * (`work_item_type` + `work_item_id`), resolved by the S4 `work_item` resolver, so a ticket, a project task
 * and an interaction all reach their client and an unlisted kind (`ad_hoc`, `non_billable_category`) has none.
 *
 * Client scope: an entry is in scope when its work item belongs to an in-scope client. An entry whose work
 * item has NO client is the one case a client set cannot answer; it stays visible to its own user, and only
 * to them. Entries by colleagues on client-less work items stay hidden. The rule is composed here from the
 * two S4 hooks (owned by these clients / owned by none), not written as a work-item CASE.
 *
 * `alias` is how the query names the table (unaliased queries use `time_entries`).
 */
export function createTimeEntryRelationshipSqlAdapter(userId: string, alias: string = 'time_entries'): RelationshipSqlAdapter {
  const ownedByClients = polymorphicClientsHook('time_entries', alias);
  const ownedByNoClient = polymorphicUnownedHook('time_entries', alias);
  return {
    ownerColumn: `${alias}.user_id`,
    applyAssignedUsers(query, userIds) {
      const ids = Array.from(new Set(userIds.filter((id) => typeof id === 'string' && id.length > 0)));
      if (ids.length === 0) query.whereRaw('1 = 0');
      else query.whereIn(`${alias}.user_id`, ids);
    },
    // Also called with no clients: the subject's own client-less entries stay visible, nothing else does.
    applyClients(query, clientIds) {
      query.where(function inScopeOrOwnClientless(this: Knex.QueryBuilder) {
        ownedByClients(this, clientIds);
        this.orWhere(function ownClientless(this: Knex.QueryBuilder) {
          ownedByNoClient(this);
          this.where(`${alias}.user_id`, userId);
        });
      });
    },
  };
}

/** Which time entries this user may read, by client. A no-op (and free) for a user nothing narrows. */
export function resolveTimeEntryReadScope(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
  alias: string = 'time_entries',
  requestCache?: AuthorizationRequestCache
): Promise<ClientReadScope> {
  return resolveClientReadScope(knex, {
    tenant,
    user,
    resourceType: 'time_entry',
    createAdapter: (subject) => createTimeEntryRelationshipSqlAdapter(subject.userId, alias),
    requestCache,
  });
}

function createScheduleEntryWorkItemAdapter(alias: string, tenant: string): RelationshipSqlAdapter {
  return {
    idColumn: `${alias}.entry_id`,
    applyAssignedUsers(builder, userIds) {
      const ids = Array.from(new Set(userIds.filter((value) => typeof value === 'string' && value.length > 0)));
      if (ids.length === 0) {
        builder.whereRaw('1 = 0');
        return;
      }
      builder.whereExists(function () {
        this.select(this.client.raw('1'))
          .from('schedule_entry_assignees as sea_te')
          .whereRaw('sea_te.tenant = ??', [`${alias}.tenant`])
          .whereRaw('sea_te.entry_id = ??', [`${alias}.entry_id`])
          .whereIn('sea_te.user_id', ids);
      });
    },
    applyClients: polymorphicClientsHook('schedule_entries', alias, undefined, tenant),
  };
}

export interface TimeSheetEntryAuthorizationScope {
  /** True when any time-entry or referenced work-item read policy restricts this viewer. */
  restricted: boolean;
  /** Apply the unified time-entry + referenced work-item read predicate to a `time_entries` query. */
  apply(builder: Knex.QueryBuilder): Promise<void>;
}

/**
 * Authorize a time sheet's `time_entries` AND their referenced work items (tickets, project tasks,
 * interactions, ad-hoc entries) as ONE operation, so denied entries and their work-item rows are
 * dropped together across `fetchWorkItemsForTimeSheet`, `fetchTimeEntriesForTimeSheet`, and
 * `submitTimeSheet` before totals and submission are computed.
 *
 * Preserves the zero-query fast path on tenants with no published bundle assignments and no
 * built-in resolver subjects.
 */
export async function resolveTimeSheetEntryAuthorizationScope(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
  options: {
    alias?: string;
    timeSheetId?: string;
    requestCache?: RequestLocalAuthorizationCache;
  } = {}
): Promise<TimeSheetEntryAuthorizationScope> {
  const alias = options.alias ?? 'time_entries';
  const requestCache = options.requestCache ?? new RequestLocalAuthorizationCache();
  const timeEntryScope = await resolveTimeEntryReadScope(knex, tenant, user, alias, requestCache);

  const tenantScope = await probeTenantAuthorizationScope(knex, tenant, requestCache);
  if (
    !timeEntryScope.narrowed &&
    !tenantScope.publishedAssignments &&
    tenantScope.resolverSubjects === false &&
    !isClientUserType(user.user_type)
  ) {
    return {
      restricted: false,
      apply: async () => undefined,
    };
  }

  const [ticketScope, projectScope, interactionScope, scheduleScope] = await Promise.all([
    createTicketReadScope(knex, tenant, user as IUserWithRoles, requestCache),
    resolveNarrowedReadScope(knex, { tenant, user, resourceType: 'project', action: 'read', requestCache }),
    resolveNarrowedReadScope(knex, { tenant, user, resourceType: 'interaction', action: 'read', requestCache }),
    resolveNarrowedReadScope(knex, { tenant, user, resourceType: 'schedule_entry', action: 'read', requestCache }),
  ]);

  const ticketRestricted =
    bundleRulesRestrict(ticketScope.rules, 'ticket', 'read') ||
    builtinResolversRestrict({ subject: ticketScope.subject, resource: { type: 'ticket', action: 'read' } }) ||
    ticketScope.contactVisibility !== undefined;

  const restricted =
    timeEntryScope.narrowed ||
    ticketRestricted ||
    Boolean(projectScope) ||
    Boolean(interactionScope) ||
    Boolean(scheduleScope);

  if (!restricted) {
    return {
      restricted: false,
      apply: async () => undefined,
    };
  }

  // Pre-compute the readable ticket subquery once per request so multiple queries on the same
  // timesheet (work items + entries) reuse the exact same narrowed set without repeating per-row fallbacks.
  // Wrap the QueryBuilder in a non-thenable box so `async` does not execute the Knex query on return.
  let cachedTicketSubquery: Promise<{ query: Knex.QueryBuilder }> | null = null;
  const getReadableTicketSubquery = (): Promise<{ query: Knex.QueryBuilder }> => {
    if (!cachedTicketSubquery) {
      cachedTicketSubquery = (async () => {
        const scopedDb = tenantDb(knex, tenant);
        const ticketSub = scopedDb.table('tickets as t_authz');
        if (options.timeSheetId) {
          ticketSub.whereIn(
            't_authz.ticket_id',
            scopedDb
              .table('time_entries as te_tk')
              .where({ 'te_tk.time_sheet_id': options.timeSheetId, 'te_tk.work_item_type': 'ticket' })
              .whereNotNull('te_tk.work_item_id')
              .select('te_tk.work_item_id')
          );
        }
        await narrowTicketQueryToReadable(knex, ticketScope, ticketSub, 't_authz');
        return { query: ticketSub.select('t_authz.ticket_id') };
      })();
    }
    return cachedTicketSubquery;
  };

  return {
    restricted: true,
    async apply(builder: Knex.QueryBuilder): Promise<void> {
      timeEntryScope.apply(builder);

      const scopedDb = tenantDb(knex, tenant);

      if (ticketRestricted) {
        const { query: readableTickets } = await getReadableTicketSubquery();
        const clonedTickets = readableTickets.clone();
        builder.andWhere(function narrowTicketEntries(this: Knex.QueryBuilder) {
          this.whereNull(`${alias}.work_item_type`)
            .orWhereNot(`${alias}.work_item_type`, 'ticket')
            .orWhereIn(`${alias}.work_item_id`, clonedTickets);
        });
      }

      if (projectScope) {
        const readableTasks = scopedDb.table('project_tasks as pt_authz');
        scopedDb.tenantJoin(readableTasks, 'project_phases as pp_authz', 'pt_authz.phase_id', 'pp_authz.phase_id');
        scopedDb.tenantJoin(readableTasks, 'projects as p_authz', 'pp_authz.project_id', 'p_authz.project_id');
        applyReadScope(readableTasks, projectScope, {
          resourceType: 'project',
          action: 'read',
          adapter: createProjectRelationshipSqlAdapter('p_authz'),
        });
        builder.andWhere(function narrowProjectTaskEntries(this: Knex.QueryBuilder) {
          this.whereNull(`${alias}.work_item_type`)
            .orWhereNot(`${alias}.work_item_type`, 'project_task')
            .orWhereIn(`${alias}.work_item_id`, readableTasks.select('pt_authz.task_id'));
        });
      }

      if (interactionScope) {
        const readableInteractions = scopedDb.table('interactions as i_authz');
        applyReadScope(readableInteractions, interactionScope, {
          resourceType: 'interaction',
          action: 'read',
          adapter: createInteractionRelationshipSqlAdapter('i_authz'),
        });
        builder.andWhere(function narrowInteractionEntries(this: Knex.QueryBuilder) {
          this.whereNull(`${alias}.work_item_type`)
            .orWhereNot(`${alias}.work_item_type`, 'interaction')
            .orWhereIn(`${alias}.work_item_id`, readableInteractions.select('i_authz.interaction_id'));
        });
      }

      if (scheduleScope) {
        const readableAdHoc = scopedDb.table('schedule_entries as se_authz');
        applyReadScope(readableAdHoc, scheduleScope, {
          resourceType: 'schedule_entry',
          action: 'read',
          adapter: createScheduleEntryWorkItemAdapter('se_authz', tenant),
        });
        builder.andWhere(function narrowAdHocEntries(this: Knex.QueryBuilder) {
          this.whereNull(`${alias}.work_item_type`)
            .orWhereNot(`${alias}.work_item_type`, 'ad_hoc')
            .orWhereIn(`${alias}.work_item_id`, readableAdHoc.select('se_authz.entry_id'));
        });
      }
    },
  };
}
