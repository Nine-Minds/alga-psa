import type { Knex } from 'knex';
import { parseTableExpression, tenantDb } from '@alga-psa/db';
import { resolveClientReadScope } from '@alga-psa/authorization/clientReadScope';
import { probeTenantAuthorizationScope, type SubjectUserInput } from '@alga-psa/authorization/subject';
import { RequestLocalAuthorizationCache, matchRulesForAction, type AuthorizationRequestCache } from '@alga-psa/authorization/kernel';
import { applyReadScope, resolveNarrowedReadScope } from '@alga-psa/authorization/readScope';
import { createTicketReadScope } from '@alga-psa/authorization/ticketScopeAuthorization';
import { createProjectRelationshipSqlAdapter } from '@alga-psa/authorization/clientScopeSqlAdapters';
import { classifyTableOwnership, createClientOwnershipAdapter } from './ownershipPredicate';
import type { NarrowingAnchor } from './queryPlan';
import { ClientScopeRefusedError, clientScopeOk, clientScopeRefused, type ClientScopeRefusal, type ClientScopeResult } from './refusal';

/**
 * The intersection of client ownership and each resource scope materialized by an anchor.
 * Explicit resource declarations are validated even when the subject has no row restrictions.
 */
export interface ReportClientScope {
  readonly narrowed: boolean;
  /** AND the client predicate for every anchor onto `builder`. */
  narrowAnchors(builder: Knex.QueryBuilder, anchors: readonly NarrowingAnchor[]): void;
  /**
   * Narrow a query whose root is `tableExpression` (e.g. `tickets as t`). A client-owned table is narrowed; a table the
   * caller listed in `passthrough` (configuration such as statuses or users, which holds no client data) is left alone;
   * anything else cannot be narrowed and is refused.
   */
  narrowTable(builder: Knex.QueryBuilder, tableExpression: string, passthrough?: readonly string[]): ClientScopeResult<true>;
  /** Whether the one client `clientId` is in scope (for reports that take a client id). */
  permitsClient(conn: Knex | Knex.Transaction, tenant: string, clientId: string): Promise<boolean>;
}

/** Each mapped table names the resources its rows materialize. Empty entries are configuration. */
export type ReportDataResources = Readonly<Record<string, readonly ReportDataResource[]>>;
type ReportDataResource = 'ticket' | 'time_entry' | 'project' | 'billing' | 'client' | 'asset' | 'opportunities' | 'contracts';

const REPORT_RESOURCES: ReadonlySet<string> = new Set<ReportDataResource>([
  'ticket', 'time_entry', 'project', 'billing', 'client', 'asset', 'opportunities', 'contracts',
]);

export interface ResolveReportClientScopeInput {
  tenant: string;
  user: SubjectUserInput;
  requestCache?: AuthorizationRequestCache;
  dataResources?: ReportDataResources;
}

const NEUTRAL_ADAPTER = { applyAssignedUsers: (builder: Knex.QueryBuilder) => void builder.whereRaw('1 = 0') };

const UNNARROWED: ReportClientScope = Object.freeze({
  narrowed: false,
  narrowAnchors: () => undefined,
  narrowTable: () => clientScopeOk(true as const),
  permitsClient: async () => true,
});

export async function resolveReportClientScope(
  conn: Knex | Knex.Transaction,
  input: ResolveReportClientScopeInput
): Promise<ReportClientScope> {
  const requestCache = input.requestCache ?? new RequestLocalAuthorizationCache();
  const resources = [...new Set(Object.values(input.dataResources ?? {}).flat())];
  for (const resource of resources) {
    if (!REPORT_RESOURCES.has(resource)) {
      throw new ClientScopeRefusedError({
        code: 'not_client_attributable',
        reason: `No report read scope is declared for ${resource}`,
      });
    }
  }
  const db = tenantDb(conn, input.tenant);
  // Prime the shared probe once before resolving resource scopes concurrently.
  await probeTenantAuthorizationScope(conn, input.tenant, requestCache);
  const [clientScope, ticketScope, resourceScopes] = await Promise.all([
    resolveClientReadScope(conn, {
      tenant: input.tenant,
      user: input.user,
      resourceType: 'client',
      createAdapter: () => NEUTRAL_ADAPTER,
      requestCache,
    }),
    resources.includes('ticket')
      ? createTicketReadScope(conn, input.tenant, input.user, requestCache)
      : null,
    Promise.all(resources.filter((resource) => resource !== 'ticket' && resource !== 'client').map(async (resource) =>
      [resource, await resolveNarrowedReadScope(conn, {
        tenant: input.tenant, user: input.user, resourceType: resource, requestCache,
      })] as const
    )),
  ]);
  const scopes = new Map(resourceScopes);
  const narrowed = clientScope.narrowed || Boolean(ticketScope?.narrowed) || resourceScopes.some(([, scope]) => scope !== null);
  if (!narrowed && !input.dataResources) return UNNARROWED;

  const applyClient = (builder: Knex.QueryBuilder, table: string, alias: string) => {
    if (!clientScope.narrowed) return;
    const adapter = createClientOwnershipAdapter(table, alias, clientScope.subject?.userId ?? null);
    builder.andWhere(function clientPredicate(this: Knex.QueryBuilder) {
      clientScope.applyWith(this, adapter);
    });
  };

  const applyOne = (builder: Knex.QueryBuilder, table: string, alias: string, mapped: readonly ReportDataResource[]) => {
    if (table === 'email_processed_messages') {
      if (!clientScope.narrowed && !ticketScope?.narrowed) return;
      const tickets = db.table('tickets as report_ticket')
        .whereRaw('?? = ??', ['report_ticket.tenant', `${alias}.tenant`])
        .whereRaw('?? = ??', ['report_ticket.ticket_id', `${alias}.ticket_id`])
        .select(conn.raw('1'));
      applyClient(tickets, 'tickets', 'report_ticket');
      ticketScope?.apply(tickets, 'report_ticket');
      builder.whereExists(tickets);
      return;
    }

    applyClient(builder, table, alias);
    for (const resource of mapped) {
      if (resource === 'ticket') {
        ticketScope?.apply(builder, alias);
        continue;
      }

      if (resource === 'client') continue;
      const scope = scopes.get(resource);
      if (!scope) continue;

      // Aggregates cannot redact contributions after counting them.
      if (matchRulesForAction(scope.bundleRules, resource, 'read').some((rule) => rule.redactedFields?.length)) {
        builder.whereRaw('1 = 0');
        continue;
      }
      if (resource === 'project' && table !== 'projects') {
        const projects = db.table('projects as report_project')
          .whereRaw('?? = ??', ['report_project.tenant', `${alias}.tenant`])
          .select(conn.raw('1'));
        if (table === 'project_tasks' || table === 'time_entries') {
          db.tenantJoin(projects, 'project_phases as report_phase', 'report_project.project_id', 'report_phase.project_id');
          if (table === 'project_tasks') {
            projects.whereRaw('?? = ??', ['report_phase.phase_id', `${alias}.phase_id`]);
          } else {
            db.tenantJoin(projects, 'project_tasks as report_task', 'report_phase.phase_id', 'report_task.phase_id');
            projects.whereRaw('?? = ??', ['report_task.task_id', `${alias}.work_item_id`]);
            builder.where(`${alias}.work_item_type`, 'project_task');
          }
        } else {
          projects.whereRaw('?? = ??', ['report_project.project_id', `${alias}.project_id`]);
        }
        applyReadScope(projects, scope, { resourceType: resource, adapter: createProjectRelationshipSqlAdapter('report_project') });
        builder.whereExists(projects);
        continue;
      }
      const ownership = createClientOwnershipAdapter(table, alias, scope.subject.userId);
      const adapter = resource === 'project'
        ? createProjectRelationshipSqlAdapter(alias)
        : resource === 'time_entry'
          ? {
              ...ownership,
              ownerColumn: `${alias}.user_id`,
              applyAssignedUsers: (query: Knex.QueryBuilder, ids: string[]) => void query.whereIn(`${alias}.user_id`, ids),
            }
          : ownership;
      builder.andWhere(function resourcePredicate(this: Knex.QueryBuilder) {
        applyReadScope(this, scope, { resourceType: resource, adapter });
      });
    }
  };

  const narrow = (builder: Knex.QueryBuilder, table: string, alias: string, passthrough: readonly string[]): ClientScopeResult<true> => {
    if (passthrough.includes(table)) return clientScopeOk(true);
    const mapped = input.dataResources && Object.hasOwn(input.dataResources, table)
      ? input.dataResources[table]
      : undefined;
    const kind = classifyTableOwnership(table);
    if ((input.dataResources && !mapped) || (kind !== 'owned' && mapped?.length !== 0 && table !== 'email_processed_messages')) {
      return clientScopeRefused({
        code: kind === 'exempt' ? 'not_client_attributable' : 'undeclared_table',
        table,
        reason: `${table} has no applicable report resource or client ownership mapping`,
      });
    }
    if (mapped?.length !== 0) applyOne(builder, table, alias, mapped ?? []);
    return clientScopeOk(true);
  };

  return {
    narrowed,
    narrowAnchors(builder, anchors) {
      for (const anchor of anchors) {
        const apply = (query: Knex.QueryBuilder) => {
          const result = narrow(query, anchor.table, anchor.alias, []);
          if (result.ok === false) throw new ClientScopeRefusedError(result.refusal);
        };
        if (anchor.nullable) {
          // Compile eagerly so an unmapped optional table cannot postpone a refusal until SQL execution.
          apply(builder.client.queryBuilder());
          builder.andWhere(function optionalAnchor(this: Knex.QueryBuilder) {
            this.whereNull(`${anchor.alias}.tenant`).orWhere((query) => apply(query));
          });
        } else {
          apply(builder);
        }
      }
    },
    narrowTable(builder, tableExpression, passthrough = []) {
      const { tableName, rootAlias } = parseTableExpression(tableExpression);
      return narrow(builder, tableName, rootAlias, passthrough);
    },
    async permitsClient(connection, tenant, clientId) {
      const mapped = input.dataResources?.clients ?? [];
      if (!clientScope.narrowed && mapped.every((resource) => resource === 'client' || resource === 'ticket' || !scopes.get(resource))) return true;
      const query = tenantDb(connection, tenant).table('clients as r').where('r.client_id', clientId);
      applyOne(query, 'clients', 'r', mapped);
      return Boolean(await query.first('r.client_id'));
    },
  };
}

/** The refusal for a hand-written report that reads data no client predicate can reach. */
export function notClientAttributable(reportId: string, reason: string, table?: string): ClientScopeRefusal {
  return { code: 'not_client_attributable', reportId, table, reason };
}
