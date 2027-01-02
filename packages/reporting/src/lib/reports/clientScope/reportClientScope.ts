import type { Knex } from 'knex';
import { parseTableExpression, tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { CLIENT_SCOPE_TEMPLATES, resolveClientReadScope } from '@alga-psa/authorization/clientReadScope';
import { probeTenantAuthorizationScope, type SubjectUserInput } from '@alga-psa/authorization/subject';
import {
  RequestLocalAuthorizationCache,
  builtinResolversRestrict,
  closedBundlesNotNaming,
  matchRulesForAction,
  type AuthorizationRequestCache,
} from '@alga-psa/authorization/kernel';
import { applyReadScope, resolveNarrowedReadScope, type NarrowedReadScope } from '@alga-psa/authorization/readScope';
import { createTicketReadScope } from '@alga-psa/authorization/ticketScopeAuthorization';
import { createProjectRelationshipSqlAdapter } from '@alga-psa/authorization/clientScopeSqlAdapters';
import type { ReportScopeResource } from '../../../catalog/reportCatalog';
import { isCostOnlyBillingRedaction } from '../../../catalog/profitabilityFigures';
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
   * Narrow a query whose root is `tableExpression` (e.g. `tickets as t`). Only declared data roots and approved configuration roots are accepted.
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
  /** The resources whose bundle client rules limit this report (see `reportScopeResources`). */
  resources?: readonly ReportScopeResource[];
  requestCache?: AuthorizationRequestCache;
  dataResources?: ReportDataResources;
  /**
   * Opt in for reports with dedicated billing field-redaction handling (such as profitability via
   * `resolveProfitabilityFigures`) so a `billing:read` `hide_sensitive_fields` rule without a client
   * scope template does not mark `scope.narrowed` true. Defaults to `false`.
   */
  allowBillingFieldRedaction?: boolean;
}

const NEUTRAL_ADAPTER = { applyAssignedUsers: (builder: Knex.QueryBuilder) => void builder.whereRaw('1 = 0') };

const CONFIGURATION_ROOTS = new Set([
  'email_providers', 'resources', 'service_catalog', 'survey_form_versions',
  'survey_templates', 'user_work_schedules', 'users',
]);

// These rows refer to ticket data without having the shape of a ticket row.
const SURVEY_ROOTS = new Set(['survey_invitations', 'survey_responses']);
const TICKET_LINKED_ROOTS = new Set(['email_processed_messages', ...SURVEY_ROOTS]);

/**
 * A `billing:read` rule whose template sets no client limit (e.g. `own` / `assigned`)
 * and whose only constraint is `hide_sensitive_fields` redacts billing figures without
 * restricting which clients the viewer may see. Reports with dedicated field redaction
 * (such as profitability via `resolveProfitabilityFigures`) handle that separately.
 */
function isBillingHideFieldsOnly(scope: NarrowedReadScope): boolean {
  const rules = matchRulesForAction(scope.bundleRules, 'billing', 'read');
  if (rules.length === 0) return false;
  if (closedBundlesNotNaming(scope.bundleRules, 'billing', 'read').length > 0) return false;
  if (builtinResolversRestrict({ subject: scope.subject, resource: { type: 'billing', action: 'read' } })) return false;
  return rules.every(
    (rule) =>
      rule.constraintKey === 'hide_sensitive_fields' &&
      !(typeof rule.templateKey === 'string' && CLIENT_SCOPE_TEMPLATES.has(rule.templateKey)),
  );
}

export async function resolveReportClientScope(
  conn: Knex | Knex.Transaction,
  input: ResolveReportClientScopeInput
): Promise<ReportClientScope> {
  const requestCache = input.requestCache ?? new RequestLocalAuthorizationCache();
  const resources = new Set<ReportDataResource>();
  for (const [table, mapped] of Object.entries(input.dataResources ?? {})) {
    if (mapped.length === 0 && (!CONFIGURATION_ROOTS.has(table) || classifyTableOwnership(table) === 'owned')) {
      throw new ClientScopeRefusedError({
        code: 'undeclared_table',
        table,
        reason: `${table} requires a resource declaration`,
      });
    }
    for (const resource of mapped) {
      if (!REPORT_RESOURCES.has(resource)) {
        throw new ClientScopeRefusedError({
          code: 'not_client_attributable',
          reason: `No report read scope is declared for ${resource}`,
        });
      }
      resources.add(resource);
    }
  }
  for (const resource of input.resources ?? []) {
    if (REPORT_RESOURCES.has(resource)) resources.add(resource as ReportDataResource);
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
    resources.has('ticket')
      ? createTicketReadScope(conn, input.tenant, input.user, requestCache)
      : null,
    Promise.all([...resources].filter((resource) => resource !== 'ticket' && resource !== 'client').map(async (resource) =>
      [resource, await resolveNarrowedReadScope(conn, {
        tenant: input.tenant, user: input.user, resourceType: resource, requestCache,
      })] as const
    )),
  ]);
  const scopes = new Map(resourceScopes);
  const readsSurveyProjects = [...SURVEY_ROOTS].some((table) => input.dataResources?.[table]?.includes('project'));
  const canReadSurveyProjects = !readsSurveyProjects || Boolean(
    input.user.user_id && input.user.user_type === 'internal' &&
    await hasPermission({ user_id: input.user.user_id, user_type: 'internal', tenant: input.tenant }, 'project', 'read', conn),
  );
  // Scheduled tenant-wide reports use the same narrowing signal as live survey roots.
  const narrowed = !canReadSurveyProjects
    || clientScope.narrowed
    || Boolean(ticketScope?.narrowed)
    || resourceScopes.some(
      ([resource, scope]) =>
        scope !== null && !(input.allowBillingFieldRedaction && resource === 'billing' && isBillingHideFieldsOnly(scope)),
    );

  const applyClient = (builder: Knex.QueryBuilder, table: string, alias: string) => {
    if (!clientScope.narrowed) return;
    const adapter = createClientOwnershipAdapter(table, alias, clientScope.subject?.userId ?? null);
    builder.andWhere(function clientPredicate(this: Knex.QueryBuilder) {
      clientScope.applyWith(this, adapter);
    });
  };

  const applyOne = (builder: Knex.QueryBuilder, table: string, alias: string, mapped: readonly ReportDataResource[]) => {
    if (table !== 'email_processed_messages') applyClient(builder, table, alias);
    if (TICKET_LINKED_ROOTS.has(table) && mapped.includes('ticket') &&
      (ticketScope?.narrowed || (table === 'email_processed_messages' && clientScope.narrowed))) {
      const tickets = db.table('tickets as report_ticket')
        .whereRaw('?? = ??', ['report_ticket.tenant', `${alias}.tenant`])
        .whereRaw('?? = ??', ['report_ticket.ticket_id', `${alias}.ticket_id`])
        .select(conn.raw('1'));
      applyClient(tickets, 'tickets', 'report_ticket');
      ticketScope?.apply(tickets, 'report_ticket');
      if (table === 'email_processed_messages') {
        builder.whereExists(tickets);
      } else {
        // A survey can be independent of a ticket, for example a project survey.
        builder.andWhere((query) => query.whereNull(`${alias}.ticket_id`).orWhereExists(tickets));
      }
    }

    for (const resource of mapped) {
      if (resource === 'ticket') {
        if (!TICKET_LINKED_ROOTS.has(table)) ticketScope?.apply(builder, alias);
        continue;
      }

      if (resource === 'client') continue;
      const optionalProject = resource === 'project' && SURVEY_ROOTS.has(table);
      if (optionalProject && !canReadSurveyProjects) {
        builder.whereNull(`${alias}.project_id`);
        continue;
      }
      const scope = scopes.get(resource);
      if (!scope && !(optionalProject && clientScope.narrowed)) continue;

      // Aggregates cannot redact contributions after counting them. A billing rule that only
      // hides profitability cost/margin fields (such as the Finance Reviewer starter bundle)
      // does not hide receivable, invoice, bucket, or usage totals — profitability handles those
      // fields via resolveProfitabilityFigures — so enforce its row scope instead of emptying rows.
      if (
        scope &&
        matchRulesForAction(scope.bundleRules, resource, 'read').some(
          (rule) =>
            rule.redactedFields?.length &&
            !(resource === 'billing' && isCostOnlyBillingRedaction(rule.redactedFields)),
        )
      ) {
        if (optionalProject) builder.whereNull(`${alias}.project_id`);
        else builder.whereRaw('1 = 0');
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
        if (scope) applyReadScope(projects, scope, { resourceType: resource, adapter: createProjectRelationshipSqlAdapter('report_project') });
        if (optionalProject) {
          applyClient(projects, 'projects', 'report_project');
          builder.andWhere((query) => query.whereNull(`${alias}.project_id`).orWhereExists(projects));
        } else {
          builder.whereExists(projects);
        }
        continue;
      }
      if (!scope) continue;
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

  const narrow = (builder: Knex.QueryBuilder, table: string, alias: string): ClientScopeResult<true> => {
    const mapped = input.dataResources && Object.hasOwn(input.dataResources, table)
      ? input.dataResources[table]
      : undefined;
    const kind = classifyTableOwnership(table);
    if (!mapped || (kind !== 'owned' && mapped.length !== 0 && !(table === 'email_processed_messages' && mapped.includes('ticket')))) {
      return clientScopeRefused({
        code: kind === 'exempt' ? 'not_client_attributable' : 'undeclared_table',
        table,
        reason: `${table} has no applicable report resource or client ownership mapping`,
      });
    }
    if (mapped.length !== 0) applyOne(builder, table, alias, mapped);
    return clientScopeOk(true);
  };

  return {
    narrowed,
    narrowAnchors(builder, anchors) {
      for (const anchor of anchors) {
        const apply = (query: Knex.QueryBuilder) => {
          const result = narrow(query, anchor.table, anchor.alias);
          if (result.ok === false) throw new ClientScopeRefusedError(result.refusal);
        };
        if (anchor.nullable) {
          // Compile eagerly so an unmapped optional table cannot postpone a refusal until SQL execution.
          apply(builder.client.queryBuilder());
          builder.andWhere(function optionalAnchor(this: Knex.QueryBuilder) {
            this.whereNull(`${anchor.alias}.tenant`).orWhere((query) => {
              // Knex omits an empty branch when this anchor's scopes are open.
              query.whereRaw('1 = 1');
              apply(query);
            });
          });
        } else {
          apply(builder);
        }
      }
    },
    narrowTable(builder, tableExpression) {
      const { tableName, rootAlias } = parseTableExpression(tableExpression);
      return narrow(builder, tableName, rootAlias);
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
