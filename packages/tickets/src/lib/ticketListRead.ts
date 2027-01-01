/**
 * How the ticket list is read: what a reader may see of it, how its filters, search and views become SQL, and in
 * which order. The list screens, "select all matching" and the export all read through this file, so they cannot
 * disagree. Not a server action: the caller passes the user, and the background worker loads it too.
 */
import { canSearchTicketOrigins } from '@alga-psa/authorization/ticketSearchAuthorization';
import { restrictTicketOriginSearch } from '@alga-psa/shared/lib/tickets/restrictTicketOriginSearch';
import { deriveSearchIdentifierMatch } from '@alga-psa/shared/ticketClients/searchIdentifier';
import { isMspPrincipalUserType, resolveProductCode } from '@alga-psa/types';
import type { ContactVisibilityContext } from './clientPortalVisibility';
import type { ITicket, ITicketListItem, ITicketListFilters, IUserWithRoles, TicketStats } from '@alga-psa/types';
import { tenantDb, resolveUserTimeZone, type TenantScopedQuery } from '@alga-psa/db';
import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { Temporal } from '@js-temporal/polyfill';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  compileTenantScopedResourceReadAuthorizationSql,
  type AuthorizationRecord,
  type AuthorizationSubject,
  type TrustedAuthorizationMembershipSnapshot,
  type RelationshipRule,
  type RelationshipSqlCompileResult,
} from '@alga-psa/authorization/kernel';
import { createTicketReadScopeFromRules, type TicketReadScope } from '@alga-psa/authorization/ticketScopeAuthorization';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import type { TicketReadTarget } from './ticketListReadProjection';
import { redactTicketReadPayload, ticketProjectionRedactions, ticketReadMask } from './ticketReadRedaction';
import { resolveAuthorizationSubject } from '@alga-psa/authorization/subject';
import { projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import { createTicketRelationshipSqlAdapter } from './ticketAuthorizationSql';
import { compilePredicateFragment } from '@alga-psa/predicates/sql';
import type { PredicateGroup } from '@alga-psa/predicates';
import { resolveTicketTagIdsByText } from './ticketTagFilter';
import { createTicketQuerySchema } from './ticketQuerySchema';
import { TICKET_STAT_KEYS, ticketStatPopulation } from '@alga-psa/shared/lib/ticketQuery/ticketPopulation';
import { resolveTicketPopulationScope } from '@alga-psa/shared/lib/ticketQuery/ticketPopulationScope';
import { filterTimeEntryReportWindow, openTimeEntryReportPopulation } from '@alga-psa/shared/lib/ticketQuery/ticketTimeEntries';
import { readTimeEntryReportWindow } from '@alga-psa/shared/lib/ticketQuery/ticketWhereUrl';
import { ticketFiltersToPredicates, type TicketFilterCodecContext } from './ticketFilterPredicates';
import { getClientContactVisibilityContext } from './clientPortalVisibility.server';
import { extractActiveWatcherContactIds } from '@alga-psa/authorization/portal/visibility';
import { resolveTicketListSortSpec, ticketLatestActivitySql } from '../actions/ticketListSortSql';
import { resolveTicketListViews, ticketListViewPredicates, type TicketListViewDefinition } from './ticketListViews';

const TICKET_LIST_SEARCH_TSQUERY_UNSAFE_RE = /[^\p{L}\p{N}\s]+/gu;

export function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table) as Knex.QueryBuilder;
}

export function tenantLeftJoin(
  conn: Knex | Knex.Transaction,
  tenant: string,
  builder: Knex.QueryBuilder,
  table: string,
  left: string,
  right: string,
  options: { rootTenantColumn?: string; on?: (join: Knex.JoinClause) => void } = {}
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).tenantJoin(builder, table, left, right, {
    ...options,
    type: 'left',
  });
}

async function loadTrustedMembershipSnapshot(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles
): Promise<TrustedAuthorizationMembershipSnapshot | undefined> {
  const [roleMemberships, teamMemberships] = await Promise.all([
    tenantScopedTable(trx, 'user_roles', tenant)
      .where({ user_id: user.user_id })
      .select<{ role_id: string }[]>('role_id')
      .then(
        (rows) => ({ rows, complete: true as const }),
        () => ({ rows: [] as Array<{ role_id: string }>, complete: false as const }),
      ),
    tenantScopedTable(trx, 'team_members', tenant)
      .where({ user_id: user.user_id })
      .select<{ team_id: string }[]>('team_id')
      .then(
        (rows) => ({ rows, complete: true as const }),
        () => ({ rows: [] as Array<{ team_id: string }>, complete: false as const }),
    ),
  ]);

  if (!roleMemberships.complete || !teamMemberships.complete) return undefined;
  return { complete: true, tenant, userId: user.user_id,
    roleIds: roleMemberships.rows.map((row) => row.role_id),
    teamIds: teamMemberships.rows.map((row) => row.team_id) };
}

function toTicketAuthorizationRecord(
  ticket: Partial<ITicket>
): AuthorizationRecord {
  // Only the primary assignee grants ticket read authorization. Do not trust
  // `ticket_resources.additional_user_id` as an authorization assignment because
  // time-entry workflows can create those rows without ticket row-level access.
  const assignees = new Set<string>();
  if (ticket.assigned_to) assignees.add(ticket.assigned_to);
  return {
    id: ticket.ticket_id ?? null,
    ownerUserId: ticket.entered_by ?? null,
    assignedUserIds: Array.from(assignees),
    clientId: ticket.client_id ?? null,
    boardId: ticket.board_id ?? null,
    contactId: ticket.contact_name_id ?? null,
    // `undefined` (column not selected) can never satisfy a profile grant.
    billingProfileId: ticket.billing_profile_id,
    watcherContactIds: extractActiveWatcherContactIds(ticket.attributes),
    contactGroupId: ticket.contact_group_id ?? null,
    teamIds: ticket.assigned_team_id ? [ticket.assigned_team_id] : [],
  };
}

async function resolveClientVisibility(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles
): Promise<ContactVisibilityContext | null | undefined> {
  if (isMspPrincipalUserType(user.user_type)) return undefined;
  if (!user.contact_id) return null;
  try {
    return await getClientContactVisibilityContext(trx, tenant, user.contact_id);
  } catch {
    // A failed resolution is distinct from an internal user: deny all.
    return null;
  }
}

export async function createTicketAuthorizationContext(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles
): Promise<{
  authorizationSubject: AuthorizationSubject;
  authorizationKernel: ReturnType<typeof createAuthorizationKernel>;
  selectedBoardIds: string[] | undefined;
  contactVisibility: ContactVisibilityContext | null | undefined;
  requestCache: RequestLocalAuthorizationCache;
  ticketReadBundleNarrowingRules: Awaited<ReturnType<typeof resolveBundleNarrowingRulesForEvaluation>>;
}> {
  const requestCache = new RequestLocalAuthorizationCache();
  const authorizationSubject = await resolveAuthorizationSubject(trx, { tenant, user, requestCache });
  const trustedMembershipSnapshot = await loadTrustedMembershipSnapshot(trx, tenant, user);
  const contactVisibility = await resolveClientVisibility(trx, tenant, user);
  const selectedBoardIds = contactVisibility === null ? [] : contactVisibility?.visibleBoardIds ?? undefined;
  const relationshipRules =
    contactVisibility === undefined ? [] : [{ template: 'contact_visibility' as const }];
  const ticketReadBundleNarrowingRules = await resolveBundleNarrowingRulesForEvaluation(trx, {
    subject: authorizationSubject,
    resource: {
      type: 'ticket',
      action: 'read',
    },
    selectedBoardIds,
    contactVisibility,
    requestCache,
    trustedMembershipSnapshot,
    knex: trx,
  });

  return {
    authorizationSubject,
    authorizationKernel: createAuthorizationKernel({
      builtinProvider: new BuiltinAuthorizationKernelProvider({
        relationshipRules,
      }),
      bundleProvider: new BundleAuthorizationKernelProvider({
        resolveRules: async (input) => {
          if (input.resource.type === 'ticket' && input.resource.action === 'read') {
            return ticketReadBundleNarrowingRules;
          }

          try {
            return await resolveBundleNarrowingRulesForEvaluation(trx, {
              ...input,
              requestCache,
              trustedMembershipSnapshot,
              knex: trx,
            });
          } catch {
            return [];
          }
        },
      }),
      rbacEvaluator: async () => true,
    }),
    selectedBoardIds,
    contactVisibility,
    requestCache,
    ticketReadBundleNarrowingRules,
  };
}

/** Each readable ticket with the fields its reader's policy redacts. */
export async function authorizeTicketReads<T extends Partial<ITicket> & { ticket_id?: string | null }>(
  trx: Knex.Transaction,
  context: Awaited<ReturnType<typeof createTicketAuthorizationContext>>,
  tickets: T[]
): Promise<Array<{ ticket: T; redactedFields: string[] }>> {

  const decisions = await Promise.all(
    tickets.map((ticket) => {
      if (!ticket.ticket_id) {
        return Promise.resolve({ allowed: false, redactedFields: [] as string[] });
      }

      return context.authorizationKernel.authorizeResource({
        subject: context.authorizationSubject,
        resource: {
          type: 'ticket',
          action: 'read',
          id: ticket.ticket_id,
        },
        record: toTicketAuthorizationRecord(ticket),
        selectedBoardIds: context.selectedBoardIds,
        contactVisibility: context.contactVisibility,
        requestCache: context.requestCache,
        knex: trx,
      });
    })
  );

  // A redaction that hides the ticket's identity hides the ticket, as on REST.
  return tickets.flatMap((ticket, index) => {
    const decision = decisions[index];
    if (!decision?.allowed || !Array.isArray(decision.redactedFields)) return [];
    const redactedFields = decision.redactedFields;
    if (ticketReadMask(redactedFields).dropResource) return [];
    return projectReadableTicketRecord(ticket, redactedFields) ? [{ ticket, redactedFields }] : [];
  });
}

/**
 * The tickets the reader may see, each as the reader may see it: fields the
 * decision redacts are omitted the way the REST ticket endpoints omit them, and
 * a ticket whose identity is redacted is dropped. Without redactions the rows
 * are returned untouched.
 */
export async function filterAuthorizedTickets<T extends Partial<ITicket> & { ticket_id?: string | null }>(
  trx: Knex.Transaction,
  context: Awaited<ReturnType<typeof createTicketAuthorizationContext>>,
  tickets: T[]
): Promise<T[]> {
  const authorized = await authorizeTicketReads(trx, context, tickets);
  return authorized.flatMap(({ ticket, redactedFields }) => {
    const projected = projectReadableTicketRecord(ticket, redactedFields);
    return projected
      ? [projected as T]
      : [];
  });
}

/**
 * List rows for authorized tickets. The projection runs on the mapped row, so a
 * display default (`'Unknown'`) is never emitted in place of a redacted field.
 */
function readableTicketListItems<T extends Partial<ITicket>>(
  reads: Array<{ ticket: T; redactedFields: string[] }>
): ITicketListItem[] {
  return reads.flatMap(({ ticket, redactedFields }) => {
    const [item] = mapTicketListItems([ticket]);
    return ticketReadMask(redactedFields).dropResource
      ? []
      : [redactTicketReadPayload(item as Record<string, any>, redactedFields) as ITicketListItem];
  });
}

export function readableTicketListItemsForTargets<T extends Partial<ITicket> & { ticket_id?: string | null }>(
  tickets: T[],
  targets: TicketReadTarget[],
): ITicketListItem[] {
  const redactionsById = new Map(targets.map(({ id, redactedFields }) => [id, redactedFields] as const));
  return readableTicketListItems(tickets.flatMap((ticket) => {
    const redactedFields = ticket.ticket_id ? redactionsById.get(ticket.ticket_id) : undefined;
    return redactedFields ? [{ ticket, redactedFields }] : [];
  }));
}

export type TicketAuthorizationContext = Awaited<ReturnType<typeof createTicketAuthorizationContext>>;

/** Ticket attributes are open-ended JSON keys, not shared record-projection fields. */
export function projectReadableTicketRecord<T extends Record<string, any>>(
  ticket: T,
  redactedFields: readonly string[],
): T | null {
  if (ticketReadMask(redactedFields).dropResource) return null;
  const recordFields = redactedFields.filter((raw) =>
    !/^(?:(?:fields|values)\.)?(?:ticket|tickets)?\.?attributes(?:\.|$)/i.test(raw.trim()),
  );
  const projected = projectReadableRecord('ticket', ticket, ticketProjectionRedactions(recordFields));
  return projected
    ? redactTicketReadPayload(projected as Record<string, any>, redactedFields) as T
    : null;
}

export async function decideTicketReadTargets(
  trx: Knex.Transaction,
  tenant: string,
  context: TicketAuthorizationContext,
  ticketIds: string[]
): Promise<TicketReadTarget[]> {
  const ids = Array.from(new Set(ticketIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (ids.length === 0) return [];
  const rows = await tenantScopedTable(trx, 'tickets as t', tenant).whereRaw('t.ticket_id = ANY(?::uuid[])', [ids])
    .select('t.ticket_id', 't.entered_by', 't.assigned_to', 't.client_id', 't.contact_name_id', 't.board_id', 't.assigned_team_id', 't.contact_group_id', 't.billing_profile_id', trx.raw("jsonb_build_object('watch_list', t.attributes->'watch_list') as attributes"));
  return decideTicketReadTargetsFromRows(trx, context, ids, rows);
}

export async function decideTicketReadTargetsFromRows(
  trx: Knex.Transaction,
  context: TicketAuthorizationContext,
  ticketIds: string[],
  rows: Array<Partial<ITicket> & { ticket_id?: string | null }>
): Promise<TicketReadTarget[]> {
  const ids = Array.from(new Set(ticketIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (ids.length === 0) return [];
  const decisions = await Promise.all(rows.map(async (ticket: any) => ({
    ticket,
    decision: ticket.ticket_id ? await context.authorizationKernel.authorizeResource({
      subject: context.authorizationSubject,
      resource: { type: 'ticket', action: 'read', id: ticket.ticket_id },
      record: toTicketAuthorizationRecord(ticket),
      selectedBoardIds: context.selectedBoardIds,
      contactVisibility: context.contactVisibility,
      requestCache: context.requestCache,
      knex: trx,
    }) : null,
  })));
  const byId = new Map<string, TicketReadTarget>();
  for (const { ticket, decision } of decisions) {
    if (!decision?.allowed || !Array.isArray(decision.redactedFields)) continue;
    const mask = ticketReadMask(decision.redactedFields);
    if (mask.dropResource) continue;
    byId.set(ticket.ticket_id, { id: ticket.ticket_id, redactedFields: [...decision.redactedFields] });
  }
  return ids.flatMap((id) => byId.has(id) ? [byId.get(id)!] : []);
}

function hasTicketReadFieldRestrictions(context: TicketAuthorizationContext) {
  return context.ticketReadBundleNarrowingRules.some(rule => Boolean(rule.redactedFields?.length));
}

export function applyTicketReadAuthorizationSql(
  query: TenantScopedQuery,
  trx: Knex.Transaction,
  tenant: string,
  context: TicketAuthorizationContext
): RelationshipSqlCompileResult {
  // Built-in narrowing for client-portal users mirrors createTicketAuthorizationContext.
  const builtinRules: RelationshipRule[] =
    context.contactVisibility === undefined ? [] : [{ template: 'contact_visibility' }];

  // SQL narrowing preserves row authorization but has no per-row redaction
  // metadata. Use the kernel path whenever a policy carries field redactions,
  // as the REST ticket list does.
  if (hasTicketReadFieldRestrictions(context)) {
    return { supported: false, reason: 'bundle rule redacts fields' };
  }

  return compileTenantScopedResourceReadAuthorizationSql(query, {
    resourceType: 'ticket',
    action: 'read',
    builtinRules,
    bundleRules: context.ticketReadBundleNarrowingRules,
    ctx: {
      subject: context.authorizationSubject,
      selectedBoardIds: context.selectedBoardIds,
      contactVisibility: context.contactVisibility,
      adapter: createTicketRelationshipSqlAdapter(trx, tenant),
    },
  });
}

/**
 * A tenant-scoped `tickets as t` query already narrowed by the ticket read SQL, or null when the
 * policy cannot be expressed in SQL (the caller then falls back to the JS kernel on a fresh query;
 * a partially compiled predicate must never run). `t` is the alias the ticket SQL adapter targets.
 */
export function ticketReadNarrowedQuery(
  trx: Knex.Transaction,
  tenant: string,
  context: TicketAuthorizationContext
): TenantScopedQuery | null {
  const scoped = tenantDb(trx, tenant).scoped('tickets as t');
  return applyTicketReadAuthorizationSql(scoped, trx, tenant, context).supported ? scoped : null;
}

/**
 * Rows of a `tickets as t` query the reader may see, narrowed in SQL (so a `limit`/count over the
 * result is already in scope). Only a policy the SQL compiler cannot express (field redactions,
 * unsupported constraints) takes the per-row kernel path.
 */
export async function selectTicketsReadableBy<T extends Partial<ITicket> & { ticket_id?: string | null }>(
  trx: Knex.Transaction,
  tenant: string,
  context: TicketAuthorizationContext,
  build: (scoped: TenantScopedQuery) => Knex.QueryBuilder
): Promise<Array<{ ticket: T; redactedFields: string[] }>> {
  const narrowed = ticketReadNarrowedQuery(trx, tenant, context);
  if (narrowed) {
    const rows = (await build(narrowed)) as T[];
    return rows.map((ticket) => ({ ticket, redactedFields: [] as string[] }));
  }
  const rows = (await build(tenantDb(trx, tenant).scoped('tickets as t'))) as T[];
  return authorizeTicketReads(trx, context, rows);
}

// Helper function to safely convert dates
export function convertDates<T extends { entered_at?: Date | string | null, updated_at?: Date | string | null, closed_at?: Date | string | null, due_date?: Date | string | null }>(record: T): T {
  return {
    ...record,
    entered_at: record.entered_at instanceof Date ? record.entered_at.toISOString() : record.entered_at,
    updated_at: record.updated_at instanceof Date ? record.updated_at.toISOString() : record.updated_at,
    closed_at: record.closed_at instanceof Date ? record.closed_at.toISOString() : record.closed_at,
    due_date: record.due_date instanceof Date ? record.due_date.toISOString() : record.due_date,
  };
}

/**
 * Resolves what the pure filter codec cannot know: the clock, the caller's time zone and
 * `project:read` bypass, and the ticket tag definition ids behind the legacy tag-text filter.
 */
async function resolveTicketFilterCodecContext(
  trx: Knex.Transaction,
  tenant: string,
  user: { user_id: string; user_type?: string; clientId?: string | null },
  filters: ITicketListFilters,
  nowIso: string,
): Promise<TicketFilterCodecContext> {
  const timeZone = filters.dueDateFilter === 'today'
    ? await resolveUserTimeZone(trx, tenant, user.user_id)
    : 'UTC';
  const assignedToMeBypass = filters.assignedToMe
    ? await hasPermission(user as any, 'project', 'read', trx)
    : false;
  const ticketTagIdsByText = await resolveTicketTagIdsByText(trx, tenant, filters.tags);
  return { nowIso, timeZone, userId: user.user_id, assignedToMeBypass, ticketTagIdsByText };
}

/** The list's clock: the one the due-date codec reads, at the precision a quick stat's `asOf` requires. */
export const currentInstantIso = () => Temporal.Now.instant().toString({ smallestUnit: 'millisecond' });

/**
 * Build the base filtered query for the ticket list.
 * Returns a Knex query builder with all JOINs and WHERE clauses applied,
 * but no SELECT, ORDER BY, LIMIT, or OFFSET.
 * Shared between getTicketsForList and getAdjacentTicketIds.
 */
export async function buildTicketListBaseQuery(
  trx: Knex.Transaction,
  tenant: string,
  user: { user_id: string; user_type?: string; clientId?: string | null },
  validatedFilters: ITicketListFilters,
  listViews: readonly TicketListViewDefinition[] = [],
  nowIso = currentInstantIso(),
): Promise<{ builder: Knex.QueryBuilder; scopedQuery: TenantScopedQuery }> {
    const scopedQuery = tenantDb(trx, tenant).scoped('tickets as t');
    let baseQuery = scopedQuery.builder;
    tenantLeftJoin(trx, tenant, baseQuery, 'tickets as mt', 't.master_ticket_id', 'mt.ticket_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'statuses as s', 't.status_id', 's.status_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'priorities as p', 't.priority_id', 'p.priority_id', {
      on: (join) => join.andOnVal('p.item_type', '=', 'ticket'),
    });
    tenantLeftJoin(trx, tenant, baseQuery, 'boards as c', 't.board_id', 'c.board_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'categories as cat', 't.category_id', 'cat.category_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'clients as comp', 't.client_id', 'comp.client_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'contacts as cn', 't.contact_name_id', 'cn.contact_name_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'client_locations as tloc', 't.location_id', 'tloc.location_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'client_portal_visibility_groups as tcg', 't.contact_group_id', 'tcg.group_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'users as u', 't.entered_by', 'u.user_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'users as au', 't.assigned_to', 'au.user_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'teams as tm', 't.assigned_team_id', 'tm.team_id');

    const reportOnlyPaths = ['time_entry_report_window', 'email_processed_window', 'team_activity_window', 'sla_started_at', 'sla_response_at', 'sla_resolution_at', 'sla_target_sample'];
    if (validatedFilters.where?.clauses.some(clause => 'path' in clause && reportOnlyPaths.includes(clause.path))) {
      throw new Error('Permission denied: These ticket filters require a report drill-down');
    }
    if (validatedFilters.reportScope) {
      const reportScope = await resolveTicketPopulationScope(trx, tenant, user as IUserWithRoles, validatedFilters.reportScope);
      reportScope.apply(baseQuery);
      const { reportWhere } = validatedFilters;
      if (reportWhere) {
        const hasReportPath = (path: string) => reportWhere.clauses.some(clause => 'path' in clause && clause.path === path);
        const usesTimeEntries = hasReportPath('time_entry_report_window');
        if ((usesTimeEntries || hasReportPath('email_processed_window')) &&
          !await hasPermission(user as IUserWithRoles, 'reports', 'read', trx)) {
          throw new Error('Permission denied: Cannot view reports');
        }

        const schema = createTicketQuerySchema();
        if (usesTimeEntries) {
          const product = await tenantDb(trx, tenant).table('tenants').first('product_code');
          if (user.user_type !== 'internal' || resolveProductCode(product?.product_code).productCode !== 'psa') {
            throw new Error('Permission denied: Cannot view Time Utilization');
          }
          const { entries } = await openTimeEntryReportPopulation(trx, tenant, user as IUserWithRoles);
          const attribute = schema.attributes.time_entry_report_window;
          if (attribute.kind !== 'computed') throw new Error('Missing time entry report predicate');
          attribute.resolve = ({ alias, value }) => {
            const window = readTimeEntryReportWindow(value);
            if (!window) return { sql: 'FALSE', bindings: [] };
            const match = filterTimeEntryReportWindow(entries.clone(), window)
              .select(trx.raw('1'))
              .where('te.work_item_type', 'ticket')
              .whereRaw('?? = ??', ['te.work_item_id', `${alias}.ticket_id`])
              .toSQL();
            return { sql: `EXISTS (${match.sql})`, bindings: [...match.bindings] };
          };
        }
        const population = compilePredicateFragment(schema, reportWhere, {
          rootAlias: 't', tenant,
        });
        baseQuery.whereRaw(population.sql, population.bindings as Knex.RawBinding[]);
      }
    }

    // Every filter goes through the predicate compiler: the legacy keys are translated by the codec,
    // `filters.where` is appended, and the group compiles to one tenant-correlated boolean. There is
    // no hand-written filter SQL here; see lib/ticketQuerySchema.ts for what each path means.
    const codecContext = await resolveTicketFilterCodecContext(trx, tenant, user, validatedFilters, nowIso);
    const filterGroup: PredicateGroup = {
      join: 'and',
      clauses: [
        ticketFiltersToPredicates(validatedFilters, codecContext),
        // The selected view narrows the same group the rows and the count both compile from.
        ...ticketListViewPredicates(listViews, validatedFilters.listView),
        ...(validatedFilters.where?.clauses ?? []),
      ],
    };
    const compiled = compilePredicateFragment(
      createTicketQuerySchema(() => codecContext.nowIso),
      filterGroup,
      { rootAlias: 't', selfOrAnyChild: validatedFilters.bundleView === 'bundled', tenant }
    );
    if (compiled.sql !== 'TRUE') {
      baseQuery = baseQuery.whereRaw(compiled.sql, compiled.bindings as Knex.RawBinding[]);
    }

    if (validatedFilters.quickStat) {
      const { key, asOf = nowIso } = validatedFilters.quickStat;
      const stat = compilePredicateFragment(createTicketQuerySchema(() => asOf), ticketStatPopulation(key), {
        rootAlias: 't', tenant,
      });
      baseQuery.whereRaw(stat.sql, stat.bindings as Knex.RawBinding[]);
    }

    const canReadOrigins = validatedFilters.searchQuery?.trim()
      ? await canSearchTicketOrigins(trx, tenant, user)
      : false;
    baseQuery = applyTicketListIndexedSearchFilter(trx, baseQuery, tenant, user, validatedFilters, canReadOrigins);

    // Wrap in object to prevent Promise thenable unwrapping.
    // Knex query builders have .then(), so returning one from an async function
    // would execute the query instead of returning the builder.
    return {
      builder: baseQuery,
      scopedQuery: scopedQuery.withBuilder(baseQuery),
    };
}

/**
 * The one entry to a readable ticket list: the reader's authorization context, the named views that
 * reader is offered, and the filtered base query with the selected view composed in. Rows, counts and
 * id sets all start here, so a view cannot be applied to one and not the others.
 * A reader with no views (everyone but a principal a view provider recognises) costs nothing extra.
 */
export async function openReadableTicketList(
  trx: Knex.Transaction,
  tenant: string,
  user: { user_id: string; user_type?: string; clientId?: string | null },
  validatedFilters: ITicketListFilters,
  nowIso = currentInstantIso(),
) {
  const authorizationContext = await createTicketAuthorizationContext(trx, tenant, user as IUserWithRoles);
  if (validatedFilters.quickStat && hasTicketReadFieldRestrictions(authorizationContext)) {
    throw new Error('Permission denied: Ticket stats are unavailable when your access policy hides ticket fields');
  }
  const listViews = await resolveTicketListViews({ tenant, subject: authorizationContext.authorizationSubject });
  const { builder, scopedQuery } = await buildTicketListBaseQuery(trx, tenant, user, validatedFilters, listViews, nowIso);
  return { builder, scopedQuery, authorizationContext, listViews };
}

/**
 * Rows the reader may see under `scopedQuery`'s filters. The count of every list view and the page's
 * total both come from here, so a count can never disagree with the rows its filter returns.
 */
export async function countReadableTickets(
  trx: Knex.Transaction,
  tenant: string,
  list: { builder: Knex.QueryBuilder; scopedQuery: TenantScopedQuery; authorizationContext: TicketAuthorizationContext }
): Promise<number> {
  const scoped = list.scopedQuery.clone();
  if (applyTicketReadAuthorizationSql(scoped, trx, tenant, list.authorizationContext).supported) {
    const row = await scoped.builder.clone().clearSelect().clearOrder()
      .countDistinct<{ count: string | number }[]>({ count: 't.ticket_id' }).first();
    return Number((row as { count?: string | number } | undefined)?.count ?? 0);
  }
  const rows = await list.builder.clone().clearSelect().clearOrder()
    .select('t.ticket_id', 't.entered_by', 't.assigned_to', 't.client_id', 't.contact_name_id', 't.board_id', 't.assigned_team_id', 't.contact_group_id', 't.billing_profile_id', 't.attributes');
  return (await authorizeTicketReads(trx, list.authorizationContext, rows)).length;
}

/** One aggregate over the list with its quick-stat narrowing removed. */
export async function summarizeTicketStats(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  filters: ITicketListFilters,
  list: Awaited<ReturnType<typeof openReadableTicketList>>,
  asOf: string,
  nowIso: string,
): Promise<TicketStats | undefined> {
  if (hasTicketReadFieldRestrictions(list.authorizationContext)) return undefined;

  const base = filters.quickStat
    ? await buildTicketListBaseQuery(trx, tenant, user, { ...filters, quickStat: undefined }, list.listViews, nowIso)
    : list;
  const scoped = base.scopedQuery.clone();
  let readableQuery = scoped.builder;
  if (!applyTicketReadAuthorizationSql(scoped, trx, tenant, list.authorizationContext).supported) {
    const candidates = await base.builder.clone().clearSelect().clearOrder().distinct('t.ticket_id');
    const targets = await decideTicketReadTargets(trx, tenant, list.authorizationContext,
      candidates.map(({ ticket_id }) => ticket_id));
    if (targets.some(target => target.redactedFields.length > 0)) return undefined;
    readableQuery = base.builder.clone().whereRaw('t.ticket_id = ANY(?::uuid[])', [targets.map(target => target.id)]);
  }

  const schema = createTicketQuerySchema(() => asOf);
  const row = await readableQuery.clearSelect().clearOrder().select(TICKET_STAT_KEYS.map(key => {
    const predicate = compilePredicateFragment(schema, ticketStatPopulation(key), { rootAlias: 't', tenant });
    return trx.raw(`COUNT(DISTINCT t.ticket_id) FILTER (WHERE ${predicate.sql}) AS ??`,
      [...predicate.bindings as Knex.RawBinding[], key]);
  })).first();

  return {
    asOf,
    counts: Object.fromEntries(TICKET_STAT_KEYS.map(key => [key, Number(row?.[key] ?? 0)])) as TicketStats['counts'],
  };
}

function buildTicketListSearchPrefixTsquery(raw: string): string | null {
  const tokens = raw
    .toLowerCase()
    .replace(TICKET_LIST_SEARCH_TSQUERY_UNSAFE_RE, ' ')
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);

  if (tokens.length === 0) {
    return null;
  }

  return tokens.map((token) => `${token}:*`).join(' & ');
}

function tenantScopedDerivedTableSql(
  conn: Knex | Knex.Transaction,
  tenant: string,
  tableName: string,
  alias: string
): { sql: string; bindings: Knex.RawBinding[] } {
  const scoped = tenantDb(conn, tenant)
    .table(tableName)
    .select('*')
    .toSQL();

  return {
    sql: `(${scoped.sql}) ${alias}`,
    bindings: scoped.bindings as Knex.RawBinding[],
  };
}

function tenantWhereColumnSql(
  conn: Knex | Knex.Transaction,
  tenant: string,
  leftTenantColumn: string,
  rightTenantColumn: string
): { sql: string; bindings: Knex.RawBinding[] } {
  const fragmentSource = (conn as Knex)('__tenant_where_fragment__').select(conn.raw('1'));

  tenantDb(conn, tenant).tenantWhereColumn(fragmentSource, leftTenantColumn, rightTenantColumn);

  const compiled = fragmentSource.toSQL();
  const marker = ' where ';
  const markerIndex = compiled.sql.indexOf(marker);

  if (markerIndex < 0) {
    throw new Error('Tenant where-column SQL fragment marker was not present in compiled SQL.');
  }

  return {
    sql: compiled.sql.slice(markerIndex + marker.length),
    bindings: compiled.bindings as Knex.RawBinding[],
  };
}

function tenantJoinSubquerySql(
  facade: ReturnType<typeof tenantDb>,
  conn: Knex | Knex.Transaction,
  subquery: Knex.QueryBuilder | Knex.Raw,
  left: string | Knex.Raw,
  right: string | Knex.Raw,
  options: Parameters<ReturnType<typeof tenantDb>['tenantJoinSubquery']>[4]
): { sql: string; bindings: Knex.RawBinding[] } {
  const fragmentSource = (conn as Knex)('__tenant_join_fragment__').select(conn.raw('1'));

  facade.tenantJoinSubquery(
    fragmentSource,
    subquery as unknown as Knex.QueryBuilder,
    left as unknown as string,
    right as unknown as string,
    options
  );

  const compiled = fragmentSource.toSQL();
  const marker = ' from "__tenant_join_fragment__" ';
  const markerIndex = compiled.sql.indexOf(marker);

  if (markerIndex < 0) {
    throw new Error('Tenant join subquery SQL fragment marker was not present in compiled SQL.');
  }

  return {
    sql: compiled.sql.slice(markerIndex + marker.length),
    bindings: compiled.bindings as Knex.RawBinding[],
  };
}

function applyTicketListIndexedSearchFilter(
  trx: Knex.Transaction,
  baseQuery: Knex.QueryBuilder,
  tenant: string,
  user: { user_id: string; user_type?: string; clientId?: string | null },
  validatedFilters: ITicketListFilters,
  canReadOrigins: boolean,
): Knex.QueryBuilder {
  const rawSearch = validatedFilters.searchQuery?.replace(/\s+/g, ' ').trim();
  if (!rawSearch) {
    return baseQuery;
  }

  const prefixTsquery = buildTicketListSearchPrefixTsquery(rawSearch);
  const { exact: identifier, prefix: identifierPrefix, isFullNumber } = deriveSearchIdentifierMatch(rawSearch);
  const includeBundledChildren = validatedFilters.bundleView === 'bundled';
  const isInternalUser = isMspPrincipalUserType(user.user_type);
  const clientScopePredicate = isInternalUser
    ? 'TRUE'
    : user.clientId
      ? '(si.client_scope_id IS NULL OR si.client_scope_id = ?::uuid)'
      : 'si.client_scope_id IS NULL';
  const clientScopeBindings = isInternalUser || !user.clientId ? [] : [user.clientId];
  const ilikePattern = `%${rawSearch}%`;
  const searchIndex = restrictTicketOriginSearch(
    tenantScopedDerivedTableSql(trx, tenant, 'app_search_index', 'si'), canReadOrigins, 'si');
  const titleSearchTickets = tenantScopedDerivedTableSql(trx, tenant, 'tickets', 't2');

  // Citus cannot push down an OR that mixes correlated EXISTS against two different
  // distributed tables (app_search_index vs tickets). Rewrite as UNION ALL of
  // single-table legs joined back on the distribution column (tenant) plus ticket_id;
  // each leg is independently pushdown-safe and the outer join is co-located.
  const legA = `
        SELECT
          CASE WHEN si.object_type = 'ticket_comment' THEN si.parent_id::uuid
               ELSE si.object_id::uuid END AS ticket_id,
          si.tenant
        FROM ${searchIndex.sql}
        CROSS JOIN (
          SELECT
            websearch_to_tsquery('english', ?) AS tsq,
            CASE WHEN ?::text IS NULL THEN NULL ELSE to_tsquery('english', ?::text) END AS prefix_tsq,
            ?::text AS raw,
            ?::text AS identifier,
            ?::text AS identifier_prefix,
            ?::boolean AS fuzzy_enabled
        ) q
        WHERE si.object_type = ANY(?::text[])
          AND (si.required_permission IS NULL OR si.required_permission = ANY(?::text[]))
          AND (cardinality(si.visible_to_user_ids) = 0 OR si.visible_to_user_ids && ARRAY[?]::uuid[])
          AND (si.is_internal_only = false OR ?::boolean = true)
          AND (si.is_private = false OR si.visible_to_user_ids && ARRAY[?]::uuid[])
          AND ${clientScopePredicate}
          AND (
            si.search_vector @@ q.tsq
            OR (q.prefix_tsq IS NOT NULL AND si.search_vector @@ q.prefix_tsq)
            OR si.title ILIKE '%' || q.raw || '%'
            OR coalesce(si.subtitle, '') ILIKE '%' || q.raw || '%'
            OR (q.fuzzy_enabled AND si.title % q.raw)
            OR (q.fuzzy_enabled AND coalesce(si.subtitle, '') % q.raw)
            OR (q.identifier IS NOT NULL AND lower(coalesce(si.metadata->>'identifier', '')) = q.identifier)
            OR (q.identifier_prefix IS NOT NULL AND lower(coalesce(si.metadata->>'identifier', '')) LIKE q.identifier_prefix || '%')
          )
  `;
  const legABindings: Knex.RawBinding[] = [
    ...searchIndex.bindings,
    rawSearch,
    prefixTsquery,
    prefixTsquery,
    rawSearch,
    identifier,
    identifierPrefix,
    !isFullNumber,
    ['ticket', 'ticket_comment'],
    ['ticket:read'],
    user.user_id,
    isInternalUser,
    user.user_id,
    ...clientScopeBindings,
  ];

  const legB = `
        SELECT t2.ticket_id, t2.tenant
        FROM ${titleSearchTickets.sql}
        WHERE (t2.title ILIKE ? OR t2.ticket_number ILIKE ?)
  `;
  const legBBindings: Knex.RawBinding[] = [
    ...titleSearchTickets.bindings,
    ilikePattern,
    ilikePattern,
  ];

  // Leg A also surfaces bundled-child matches under the master when bundleView='bundled':
  // a search-index hit on a child ticket (or its comment) maps to the master ticket id.
  let legD = '';
  const legDBindings: Knex.RawBinding[] = [];
  if (includeBundledChildren) {
    const bundledSearchIndex = restrictTicketOriginSearch(
      tenantScopedDerivedTableSql(trx, tenant, 'app_search_index', 'si'), canReadOrigins, 'si');
    const childTickets = tenantScopedDerivedTableSql(trx, tenant, 'tickets', 'child');
    const titleSearchChildTickets = tenantScopedDerivedTableSql(trx, tenant, 'tickets', 'tc');
    const childSearchIndexTenantPredicate = tenantWhereColumnSql(trx, tenant, 'child.tenant', 'si.tenant');

    legD = `
        UNION ALL
        SELECT child.master_ticket_id AS ticket_id, child.tenant
        FROM ${bundledSearchIndex.sql}
        CROSS JOIN (
          SELECT
            websearch_to_tsquery('english', ?) AS tsq,
            CASE WHEN ?::text IS NULL THEN NULL ELSE to_tsquery('english', ?::text) END AS prefix_tsq,
            ?::text AS raw,
            ?::text AS identifier,
            ?::text AS identifier_prefix,
            ?::boolean AS fuzzy_enabled
        ) q
        JOIN ${childTickets.sql}
          ON ${childSearchIndexTenantPredicate.sql}
         AND child.master_ticket_id IS NOT NULL
         AND (
           (si.object_type = 'ticket' AND child.ticket_id::text = si.object_id)
           OR (si.object_type = 'ticket_comment' AND child.ticket_id::text = si.parent_id)
         )
        WHERE si.object_type = ANY(?::text[])
          AND (si.required_permission IS NULL OR si.required_permission = ANY(?::text[]))
          AND (cardinality(si.visible_to_user_ids) = 0 OR si.visible_to_user_ids && ARRAY[?]::uuid[])
          AND (si.is_internal_only = false OR ?::boolean = true)
          AND (si.is_private = false OR si.visible_to_user_ids && ARRAY[?]::uuid[])
          AND ${clientScopePredicate}
          AND (
            si.search_vector @@ q.tsq
            OR (q.prefix_tsq IS NOT NULL AND si.search_vector @@ q.prefix_tsq)
            OR si.title ILIKE '%' || q.raw || '%'
            OR coalesce(si.subtitle, '') ILIKE '%' || q.raw || '%'
            OR (q.fuzzy_enabled AND si.title % q.raw)
            OR (q.fuzzy_enabled AND coalesce(si.subtitle, '') % q.raw)
            OR (q.identifier IS NOT NULL AND lower(coalesce(si.metadata->>'identifier', '')) = q.identifier)
            OR (q.identifier_prefix IS NOT NULL AND lower(coalesce(si.metadata->>'identifier', '')) LIKE q.identifier_prefix || '%')
          )

        UNION ALL
        SELECT tc.master_ticket_id AS ticket_id, tc.tenant
        FROM ${titleSearchChildTickets.sql}
        WHERE tc.master_ticket_id IS NOT NULL
          AND (tc.title ILIKE ? OR tc.ticket_number ILIKE ?)
    `;
    legDBindings.push(
      ...bundledSearchIndex.bindings,
      rawSearch,
      prefixTsquery,
      prefixTsquery,
      rawSearch,
      identifier,
      identifierPrefix,
      !isFullNumber,
      ...childTickets.bindings,
      ...childSearchIndexTenantPredicate.bindings,
      ['ticket', 'ticket_comment'],
      ['ticket:read'],
      user.user_id,
      isInternalUser,
      user.user_id,
      ...clientScopeBindings,
      ...titleSearchChildTickets.bindings,
      ilikePattern,
      ilikePattern,
    );
  }

  const unionSql = `
    (
      SELECT DISTINCT ticket_id, tenant FROM (
        ${legA}
        UNION ALL
        ${legB}
        ${legD}
      ) u
    ) as sm
  `;
  const unionBindings: Knex.RawBinding[] = [
    ...legABindings,
    ...legBBindings,
    ...legDBindings,
  ];
  const searchMatchesJoin = tenantJoinSubquerySql(
    tenantDb(trx, tenant),
    trx,
    trx.raw(unionSql, unionBindings),
    'sm.ticket_id',
    't.ticket_id',
    {
      rootTenantColumn: 't.tenant',
      joinedTenantColumn: 'sm.tenant',
    }
  );

  return baseQuery.joinRaw(searchMatchesJoin.sql, searchMatchesJoin.bindings as unknown as Knex.Value[]);
}

/**
 * Apply sort ordering to a ticket list query.
 * Shared between getTicketsForList and getAdjacentTicketIds.
 */
export function applyTicketListSort(
  query: Knex.QueryBuilder,
  tenant: string,
  validatedFilters: ITicketListFilters
): Knex.QueryBuilder {
    const sortDirection: 'asc' | 'desc' = validatedFilters.sortDirection ?? 'desc';
    const selectedSort = resolveTicketListSortSpec(validatedFilters.sortBy);

    return query
      .modify(queryBuilder => {
        if (selectedSort.activity) {
          const activity = ticketLatestActivitySql(tenant);
          queryBuilder.orderByRaw(`${activity.sql} ${sortDirection}`, activity.bindings);
        } else if (selectedSort.rawExpression) {
          queryBuilder.orderByRaw(`${selectedSort.rawExpression} ${sortDirection}`);
        } else if (selectedSort.column) {
          queryBuilder.orderBy(selectedSort.column, sortDirection);
        } else {
          queryBuilder.orderBy('t.entered_at', sortDirection);
        }
      })
      .orderBy('t.ticket_id', 'desc');
}

/**
 * Get the ORDER BY clause as a raw SQL string for use in window functions.
 * Mirrors applyTicketListSort but returns a string instead of modifying a query.
 */
export function getTicketListSortOrderByClause(
  tenant: string,
  validatedFilters: ITicketListFilters
): { sql: string; bindings: Knex.RawBinding[] } {
    const sortDirection: 'asc' | 'desc' = validatedFilters.sortDirection ?? 'desc';
    const selectedSort = resolveTicketListSortSpec(validatedFilters.sortBy);

    let primarySort: string;
    let bindings: Knex.RawBinding[] = [];
    if (selectedSort.activity) {
      const activity = ticketLatestActivitySql(tenant);
      primarySort = `${activity.sql} ${sortDirection}`;
      bindings = activity.bindings;
    } else if (selectedSort.rawExpression) {
      primarySort = `${selectedSort.rawExpression} ${sortDirection}`;
    } else if (selectedSort.column) {
      primarySort = `${selectedSort.column} ${sortDirection}`;
    } else {
      primarySort = `t.entered_at ${sortDirection}`;
    }

    return { sql: `${primarySort}, t.ticket_id DESC`, bindings };
}

/**
 * Validate and clean filter values, clearing "$undefined" string sentinel values.
 */
export function cleanFilterValues(validatedFilters: ITicketListFilters): ITicketListFilters {
    if (validatedFilters.boardId === '$undefined') {
      validatedFilters.boardId = undefined;
    }
    if (validatedFilters.categoryId === '$undefined') {
      validatedFilters.categoryId = undefined;
    }
    if (validatedFilters.clientId === '$undefined') {
      validatedFilters.clientId = undefined;
    }
    if (validatedFilters.contactId === '$undefined') {
      validatedFilters.contactId = undefined;
    }
    return validatedFilters;
}

/**
 * The read scope bundle statistics count children through: the reader's ticket read narrowing (the very
 * rules the list is narrowed by), so a bundle row never counts, or names the client of, a child the reader
 * could not open. Unrestricted readers get a no-op scope and the statistics are unchanged.
 */
export function bundleChildReadScope(context: TicketAuthorizationContext): TicketReadScope {
  return createTicketReadScopeFromRules({
    subject: context.authorizationSubject,
    bundleRules: context.ticketReadBundleNarrowingRules,
    builtinRules: context.contactVisibility === undefined ? [] : [{ template: 'contact_visibility' }],
    selectedBoardIds: context.selectedBoardIds,
    contactVisibility: context.contactVisibility,
  });
}

function mapTicketListItems(tickets: any[]): ITicketListItem[] {
  return tickets.map((ticket: any): ITicketListItem => {
    const {
      status_id,
      priority_id,
      board_id,
      category_id,
      entered_by,
      status_name,
      priority_name,
      priority_color,
      board_name,
      category_name,
      client_name,
      contact_name,
      ticket_location_name,
      entered_by_name,
      assigned_to_name,
      assigned_team_name,
      additional_agent_count,
      additional_agents,
      bundle_child_count,
      bundle_open_child_count,
      bundle_distinct_client_count,
      bundle_master_ticket_number,
      latest_activity_at,
      __ticket_read_has_redactions,
      // NOTE: Legacy ITIL fields removed - now using unified system
      ...rest
    } = ticket;

    const convertedRest = convertDates(rest);
    // Clean up null optional fields to undefined for type compatibility
    if (convertedRest.itil_impact === null) {
      convertedRest.itil_impact = undefined;
    }
    if (convertedRest.itil_urgency === null) {
      convertedRest.itil_urgency = undefined;
    }
    if (convertedRest.itil_priority_level === null) {
      convertedRest.itil_priority_level = undefined;
    }
    if (convertedRest.due_date === null) {
      convertedRest.due_date = undefined;
    }
    return {
      ...convertedRest,
      status_id: status_id || null,
      priority_id: priority_id || null,
      board_id: board_id || null,
      category_id: category_id || null,
      entered_by: entered_by || null,
      status_name: status_name || 'Unknown',
      priority_name: priority_name || 'Unknown',
      priority_color: priority_color || '#6B7280',
      board_name: board_name || 'Unknown',
      category_name: category_name || 'Unknown',
      client_name: client_name || 'Unknown',
      contact_name: contact_name || null,
      ticket_location_name: ticket_location_name || null,
      entered_by_name: entered_by_name || 'Unknown',
      assigned_to_name: assigned_to_name || null,
      assigned_team_name: assigned_team_name || null,
      additional_agent_count: additional_agent_count || 0,
      additional_agents: additional_agents || [],
      bundle_child_count: typeof bundle_child_count === 'number' ? bundle_child_count : Number.parseInt(String(bundle_child_count ?? '0'), 10) || 0,
      bundle_open_child_count: typeof bundle_open_child_count === 'number' ? bundle_open_child_count : Number.parseInt(String(bundle_open_child_count ?? '0'), 10) || 0,
      bundle_distinct_client_count: typeof bundle_distinct_client_count === 'number' ? bundle_distinct_client_count : Number.parseInt(String(bundle_distinct_client_count ?? '0'), 10) || 0,
      bundle_master_ticket_number: bundle_master_ticket_number ?? null,
      latest_activity_at: latest_activity_at instanceof Date
        ? latest_activity_at.toISOString()
        : latest_activity_at ?? null,
      __ticket_read_has_redactions: __ticket_read_has_redactions === true,
    };
  });
}
