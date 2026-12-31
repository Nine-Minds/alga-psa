import type { Knex } from 'knex';
import { isClientUserType, type IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  CLIENT_SCOPE_TEMPLATES,
  RequestLocalAuthorizationCache,
  builtinResolversRestrict,
  bundleRulesRestrict,
  clientResolvers,
  compileResourceReadAuthorizationSql,
  createAuthorizationKernel,
  matchRulesForAction,
  polymorphicClientsHook,
  type AuthorizationSubject,
  type BundleNarrowingRule,
  type RelationshipRule,
  type RelationshipSqlAdapter,
} from './kernel';
import { resolveBundleNarrowingRulesForEvaluation } from './bundles/service';
import { resolveAuthorizationSubject } from './subject/resolver';
import { probeTenantAuthorizationScope } from './subject/tenantScope';
import { assembleAuthorizationSubject, type SubjectUserInput } from './subject/assemble';
import type { ContactVisibilityContext } from './portal/visibility';
import { projectReadableRecord } from './recordProjection';
import { resolveClientVisibility, toTicketAuthorizationRecord } from './ticketRecordAuthorization';
import { readableTicketIds, type TicketReadScope } from './ticketReadAuthorization';
import { toProjectAuthorizationRecord } from './projectReadAuthorization';
import {
  createInteractionRelationshipSqlAdapter,
  createProjectRelationshipSqlAdapter,
} from './clientScopeSqlAdapters';

/**
 * Read authorization for the `schedule_entry` resource.
 *
 * A schedule entry's sensitivity is a composition of two independent legs, evaluated on STORED data:
 *
 *   1. Direct `schedule_entry:read` policy (closed-baseline rules not naming `schedule_entry`,
 *      direct `schedule_entry` bundle rules such as `assigned`, and built-in resolvers). Evaluated
 *      for EVERY entry, including entries with no work item, `ad_hoc`, and `non_billable_category`.
 *   2. Stored work-item read policy, dispatched by `work_item_type` to that resource's own authorizer:
 *      - `ticket`: complete `ticket:read` policy (own_or_assigned, assigned, managed, selected_boards,
 *        same_client, client_portfolio, selected_clients, contact_visibility, constraints, redactions).
 *      - `project_task`: parent project's `project:read` policy (plus any derived client-scope rules).
 *      - `interaction`: `interaction:read` policy (plus any derived client-scope rules).
 *      - Other registered client-owned work-item types (`appointment_request`, `opportunity_step`, ...):
 *        derived client-scope predicates resolved via `clientResolvers`.
 *      - Explicit clientless types (no work item type, `ad_hoc`, `non_billable_category`) have no
 *        work item to consult, so leg 2 does not apply to them.
 *      - Unknown/unregistered work-item types or deleted/cross-tenant work items fail closed.
 *
 * A user can always read their own clientless entries: one that is clientless by design and has the
 * subject among its stored assignees passes leg 1 whatever the bundle says. Other people's clientless
 * entries are decided by leg 1 as usual. A typed entry with no work item id is not clientless and fails
 * closed.
 *
 * A policy the SQL compiler cannot express falls back to the row facet and fails closed on
 * unsupported constraints — never to "allow".
 *
 * A reader with no restriction across any composed leg has `restricted === false` and costs no
 * query beyond the single cached tenant-scope probe.
 */

/** work_item_type values that are not client-owned by design. */
export const CLIENTLESS_WORK_ITEM_TYPES: readonly string[] = ['ad_hoc', 'non_billable_category'];

const SUPPORTED_READ_CONSTRAINTS = new Set(['client_visible_only', 'not_self_approver', 'hide_sensitive_fields']);

export interface ScheduleEntryRef {
  entry_id: string;
  work_item_id?: string | null;
  work_item_type?: string | null;
}

export interface ScheduleEntryReadScope {
  tenant: string;
  subject: AuthorizationSubject;
  rules: BundleNarrowingRule[];
  /** False when the reader's policy does not restrict schedule entries: every entry is readable, no query is needed. */
  restricted: boolean;
  requestCache: RequestLocalAuthorizationCache;
  /** Client-portal visibility context for client principals; undefined for internal principals. */
  contactVisibility?: ContactVisibilityContext | null;
  selectedBoardIds?: string[];
}

/**
 * Preserves the subject's assigned bundle rules without erasing or nulling non-client ticket
 * templates. Closed-baseline derivation (`closedBundlesNotNaming`) and per-resource work-item
 * composition both read directly from this full rule set.
 */
export function scheduleEntryReadRules(rules: readonly BundleNarrowingRule[]): BundleNarrowingRule[] {
  return rules.map((rule) => ({ ...rule }));
}

/**
 * Client-scope predicates derived from `ticket:read` rules (`same_client`, `client_portfolio`,
 * `selected_clients`) for client-owned work items whose own resource type has no separate rule
 * (e.g. `appointment_request`, `opportunity_step`, or a `project_task` under a ticket-only bundle).
 * Never produces a null-template match-all rule.
 */
export function derivedWorkItemClientRules(rules: readonly BundleNarrowingRule[]): BundleNarrowingRule[] {
  return matchRulesForAction([...rules], 'ticket', 'read')
    .filter(
      (rule) =>
        typeof rule.templateKey === 'string' &&
        CLIENT_SCOPE_TEMPLATES.has(rule.templateKey) &&
        rule.constraintKey !== 'client_visible_only'
    )
    .map((rule) => ({
      ...rule,
      baseline: 'open' as const,
      resource: 'schedule_entry',
      action: 'read',
      constraintKey: null,
      constraints: undefined,
      redactedFields: undefined,
    }));
}

function hasUnsupportedReadConstraint(rules: readonly BundleNarrowingRule[], resource: string): boolean {
  return matchRulesForAction([...rules], resource, 'read').some(
    (rule) => Boolean(rule.constraintKey) && !SUPPORTED_READ_CONSTRAINTS.has(rule.constraintKey!)
  );
}

function isResourceRestricted(
  rules: readonly BundleNarrowingRule[],
  subject: AuthorizationSubject | undefined,
  resource: string
): boolean {
  return (
    bundleRulesRestrict([...rules], resource, 'read') ||
    (subject !== undefined && builtinResolversRestrict({ subject, resource: { type: resource, action: 'read' } }))
  );
}

/** Whether any leg of the composed schedule-entry read policy restricts this subject. */
export function isScheduleEntryPolicyRestricted(
  rules: readonly BundleNarrowingRule[],
  subject?: AuthorizationSubject,
  contactVisibility?: ContactVisibilityContext | null
): boolean {
  return (
    isResourceRestricted(rules, subject, 'schedule_entry') ||
    isResourceRestricted(rules, subject, 'ticket') ||
    isResourceRestricted(rules, subject, 'project') ||
    isResourceRestricted(rules, subject, 'interaction') ||
    contactVisibility !== undefined
  );
}

export async function createScheduleEntryReadScope(
  trx: Knex | Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
  /** Share one cache across the request so the tenant fast-path probe runs once. */
  requestCache: RequestLocalAuthorizationCache = new RequestLocalAuthorizationCache()
): Promise<ScheduleEntryReadScope> {
  const contactVisibility = isClientUserType(user.user_type)
    ? await resolveClientVisibility(trx, tenant, user as IUserWithRoles)
    : undefined;

  const tenantScope = await probeTenantAuthorizationScope(trx, tenant, requestCache);
  if (!tenantScope.publishedAssignments && tenantScope.resolverSubjects === false && contactVisibility === undefined) {
    return {
      tenant,
      subject: assembleAuthorizationSubject({
        tenant,
        user,
        facts: { roleIds: [], teamIds: [], managedUserIds: [], storedPortfolioClientIds: [] },
      }),
      rules: [],
      restricted: false,
      requestCache,
      contactVisibility: undefined,
      selectedBoardIds: undefined,
    };
  }

  const subject = await resolveAuthorizationSubject(trx, { tenant, user, requestCache });
  const assigned = await resolveBundleNarrowingRulesForEvaluation(trx, {
    subject,
    resource: { type: 'schedule_entry', action: 'read' },
    requestCache,
    knex: trx,
  });
  const rules = scheduleEntryReadRules(assigned);
  const selectedBoardIds = contactVisibility === null ? [] : contactVisibility?.visibleBoardIds ?? undefined;

  return {
    tenant,
    subject,
    rules,
    restricted: isScheduleEntryPolicyRestricted(rules, subject, contactVisibility),
    requestCache,
    contactVisibility,
    selectedBoardIds,
  };
}

function isClientlessByDesign(entry: ScheduleEntryRef): boolean {
  return !entry.work_item_type || CLIENTLESS_WORK_ITEM_TYPES.includes(entry.work_item_type);
}

/**
 * The SQL form of "this is the user's own clientless entry", for list queries over
 * `schedule_entries as <alias>` that narrow by the `schedule_entry` policy themselves: OR it with that
 * narrowing so it cannot hide a user's own entries.
 */
export function whereOwnClientlessScheduleEntry(
  builder: Knex.QueryBuilder,
  alias: string,
  userId: string
): void {
  builder.where(function ownClientlessEntry(this: Knex.QueryBuilder) {
    this.where(function clientlessByDesign(this: Knex.QueryBuilder) {
      this.whereNull(`${alias}.work_item_type`).orWhereIn(`${alias}.work_item_type`, [...CLIENTLESS_WORK_ITEM_TYPES]);
    }).whereExists(function assignedToUser(this: Knex.QueryBuilder) {
      this.select(this.client.raw('1'))
        .from('schedule_entry_assignees as sea_own')
        .whereRaw('sea_own.tenant = ??', [`${alias}.tenant`])
        .whereRaw('sea_own.entry_id = ??', [`${alias}.entry_id`])
        .where('sea_own.user_id', userId);
    });
  });
}

function scheduleEntrySqlAdapter(alias: string, tenant?: string): RelationshipSqlAdapter {
  return {
    idColumn: `${alias}.entry_id`,
    applyAssignedUsers(builder, userIds) {
      const ids = Array.from(new Set(userIds.filter((value) => typeof value === 'string' && value.length > 0)));
      if (ids.length === 0) {
        builder.whereRaw('1 = 0');
        return;
      }
      builder.whereExists(function assignedTo(this: Knex.QueryBuilder) {
        this.select(this.client.raw('1'))
          .from('schedule_entry_assignees as sea')
          .whereRaw('sea.tenant = ??', [`${alias}.tenant`])
          .whereRaw('sea.entry_id = ??', [`${alias}.entry_id`])
          .whereIn('sea.user_id', ids);
      });
    },
    applyClients: polymorphicClientsHook('schedule_entries', alias, clientResolvers, tenant),
  };
}

function makeKernel(rules: BundleNarrowingRule[], builtinRules: RelationshipRule[] = []) {
  return createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({ relationshipRules: builtinRules }),
    bundleProvider: new BundleAuthorizationKernelProvider({ resolveRules: async () => rules }),
    rbacEvaluator: async () => true,
  });
}

function toTicketReadScope(scope: ScheduleEntryReadScope): TicketReadScope {
  return {
    tenant: scope.tenant,
    subject: scope.subject,
    rules: scope.rules,
    contactVisibility: scope.contactVisibility,
    selectedBoardIds: scope.selectedBoardIds,
    requestCache: scope.requestCache,
  };
}

const DEDICATED_WORK_ITEM_TYPES = new Set(['ticket', 'project_task', 'interaction']);

function hasDedicatedWorkItemPolicy(entry: ScheduleEntryRef): boolean {
  return Boolean(entry.work_item_id && entry.work_item_type && DEDICATED_WORK_ITEM_TYPES.has(entry.work_item_type));
}

function hasExplicitScheduleEntryRule(rules: readonly BundleNarrowingRule[]): boolean {
  return matchRulesForAction([...rules], 'schedule_entry', 'read').length > 0;
}

function needsDirectScheduleEntryLeg(scope: ScheduleEntryReadScope, entry: ScheduleEntryRef): boolean {
  if (!isResourceRestricted(scope.rules, scope.subject, 'schedule_entry')) return false;
  if (hasExplicitScheduleEntryRule(scope.rules)) return true;
  // When `schedule_entry` is restricted only by a closed baseline (a closed bundle not naming
  // `schedule_entry`, or a closed built-in resolver such as `co-managed-seat`), evaluate Leg 1 on
  // clientless entries and work-item types without a dedicated Leg 2 resource authorizer.
  // Dedicated work-item types (`ticket`, `project_task`, `interaction`) evaluate that same closed
  // baseline through their own resource authorizer in Leg 2.
  return !hasDedicatedWorkItemPolicy(entry);
}

/** Direct `schedule_entry:read` evaluation for one entry (Leg 1 row facet). */
async function isDirectScheduleEntryReadable(
  trx: Knex | Knex.Transaction,
  scope: ScheduleEntryReadScope,
  entry: ScheduleEntryRef
): Promise<boolean> {
  if (!needsDirectScheduleEntryLeg(scope, entry)) return true;
  const clientless = isClientlessByDesign(entry);
  const unsupported = hasUnsupportedReadConstraint(scope.rules, 'schedule_entry');
  if (unsupported && !clientless) return false;

  const assigneeRows = (await tenantDb(trx, scope.tenant)
    .scoped('schedule_entry_assignees as sea')
    .builder.where('sea.entry_id', entry.entry_id)
    .select('sea.user_id')) as Array<{ user_id: string }>;
  const assignedUserIds = assigneeRows.map((row) => String(row.user_id));
  if (clientless && assignedUserIds.includes(scope.subject.userId)) return true;
  if (unsupported) return false;

  const clientId =
    !clientless && entry.work_item_id
      ? await clientResolvers.resolveClient(trx, scope.tenant, 'work_item', entry.work_item_type as string, entry.work_item_id)
      : null;

  const kernel = makeKernel(scope.rules);
  const decision = await kernel.authorizeResource({
    subject: scope.subject,
    resource: { type: 'schedule_entry', action: 'read', id: entry.entry_id },
    record: { id: entry.entry_id, assignedUserIds, clientId },
    requestCache: scope.requestCache,
    knex: trx as Knex,
  });
  return decision.allowed;
}

/** Derived client-scope predicate check for a resolved clientId. */
async function permitsDerivedClientScope(
  trx: Knex | Knex.Transaction,
  scope: ScheduleEntryReadScope,
  derivedRules: BundleNarrowingRule[],
  entryId: string,
  clientId: string | null
): Promise<boolean> {
  if (derivedRules.length === 0) return true;
  if (!clientId) return false;
  const kernel = makeKernel(derivedRules);
  const decision = await kernel.authorizeResource({
    subject: scope.subject,
    resource: { type: 'schedule_entry', action: 'read', id: entryId },
    record: { id: entryId, clientId },
    requestCache: scope.requestCache,
    knex: trx as Knex,
  });
  return decision.allowed;
}

/** Evaluate Leg 2 (stored work-item policy) for a single non-clientless entry. */
async function isWorkItemReadableForEntry(
  trx: Knex | Knex.Transaction,
  scope: ScheduleEntryReadScope,
  entry: ScheduleEntryRef
): Promise<boolean> {
  if (isClientlessByDesign(entry)) return true;
  if (!entry.work_item_id || !entry.work_item_type) return false;

  const workItemType = entry.work_item_type;
  const workItemId = entry.work_item_id;
  const derivedRules = derivedWorkItemClientRules(scope.rules);

  if (workItemType === 'ticket') {
    const ticketRestricted =
      isResourceRestricted(scope.rules, scope.subject, 'ticket') || scope.contactVisibility !== undefined;
    if (!ticketRestricted) return true;
    if (hasUnsupportedReadConstraint(scope.rules, 'ticket')) return false;

    const ticket = (await tenantDb(trx, scope.tenant)
      .scoped('tickets as t')
      .builder.where('t.ticket_id', workItemId)
      .first(
        't.ticket_id',
        't.assigned_to',
        't.entered_by',
        't.client_id',
        't.board_id',
        't.assigned_team_id',
        't.contact_name_id',
        't.contact_group_id',
        't.billing_profile_id',
        't.attributes'
      )) as Record<string, any> | undefined;
    if (!ticket) return false;

    const builtinRules: RelationshipRule[] =
      scope.contactVisibility === undefined ? [] : [{ template: 'contact_visibility' }];
    const kernel = makeKernel(scope.rules, builtinRules);
    const decision = await kernel.authorizeResource({
      subject: scope.subject,
      resource: { type: 'ticket', action: 'read', id: ticket.ticket_id },
      record: toTicketAuthorizationRecord(ticket),
      selectedBoardIds: scope.selectedBoardIds,
      contactVisibility: scope.contactVisibility,
      requestCache: scope.requestCache,
      knex: trx as Knex,
    });
    if (!decision.allowed) return false;
    return projectReadableRecord('ticket', ticket, decision.redactedFields ?? []) !== null;
  }

  if (workItemType === 'project_task') {
    const projectRestricted = isResourceRestricted(scope.rules, scope.subject, 'project');
    if (!projectRestricted && derivedRules.length === 0) return true;

    const db = tenantDb(trx, scope.tenant);
    const query = db.table('project_tasks as pt');
    db.tenantJoin(query, 'project_phases as pp', 'pp.phase_id', 'pt.phase_id');
    db.tenantJoin(query, 'projects as p', 'p.project_id', 'pp.project_id');
    const project = (await query
      .where('pt.task_id', workItemId)
      .first('p.project_id', 'p.client_id', 'p.assigned_to')) as
      | { project_id: string; client_id: string | null; assigned_to: string | null }
      | undefined;
    if (!project) return false;

    if (projectRestricted) {
      if (hasUnsupportedReadConstraint(scope.rules, 'project')) return false;
      const kernel = makeKernel(scope.rules);
      const decision = await kernel.authorizeResource({
        subject: scope.subject,
        resource: { type: 'project', action: 'read', id: project.project_id },
        record: toProjectAuthorizationRecord(project),
        requestCache: scope.requestCache,
        knex: trx as Knex,
      });
      if (!decision.allowed) return false;
      if (projectReadableRecord('project', project, decision.redactedFields ?? []) === null) return false;
    }

    return permitsDerivedClientScope(trx, scope, derivedRules, entry.entry_id, project.client_id ?? null);
  }

  if (workItemType === 'interaction') {
    const interactionRestricted = isResourceRestricted(scope.rules, scope.subject, 'interaction');
    if (!interactionRestricted && derivedRules.length === 0) return true;

    const interaction = (await tenantDb(trx, scope.tenant)
      .scoped('interactions as i')
      .builder.where('i.interaction_id', workItemId)
      .first('i.interaction_id', 'i.client_id', 'i.user_id')) as
      | { interaction_id: string; client_id: string | null; user_id: string | null }
      | undefined;
    if (!interaction) return false;

    if (interactionRestricted) {
      if (hasUnsupportedReadConstraint(scope.rules, 'interaction')) return false;
      const kernel = makeKernel(scope.rules);
      const decision = await kernel.authorizeResource({
        subject: scope.subject,
        resource: { type: 'interaction', action: 'read', id: interaction.interaction_id },
        record: {
          id: interaction.interaction_id,
          clientId: interaction.client_id ?? null,
          ownerUserId: interaction.user_id ?? null,
          assignedUserIds: interaction.user_id ? [interaction.user_id] : [],
        },
        requestCache: scope.requestCache,
        knex: trx as Knex,
      });
      if (!decision.allowed) return false;
    }

    return permitsDerivedClientScope(trx, scope, derivedRules, entry.entry_id, interaction.client_id ?? null);
  }

  if (clientResolvers.has('work_item', workItemType)) {
    if (derivedRules.length === 0) return true;
    const clientId = await clientResolvers.resolveClient(trx, scope.tenant, 'work_item', workItemType, workItemId);
    return permitsDerivedClientScope(trx, scope, derivedRules, entry.entry_id, clientId);
  }

  // Unregistered work_item_type fails closed for any restricted subject.
  return false;
}

/**
 * Ids of the given entries the reader may NOT read. Costs nothing for an unrestricted reader or an
 * empty list; for a restricted reader it loads the STORED work item of each entry (never the
 * caller's view of it, which may already be masked or projected), evaluates direct `schedule_entry`
 * rules on every entry, and evaluates each non-clientless entry's stored work item through its
 * resource's own batched SQL authorizer (falling back to the row facet when SQL cannot express the
 * policy). An id with no stored entry is unreadable.
 */
export async function unreadableScheduleEntryIds(
  trx: Knex | Knex.Transaction,
  scope: ScheduleEntryReadScope,
  entryIds: readonly string[]
): Promise<Set<string>> {
  if (!scope.restricted || entryIds.length === 0) return new Set();

  const ids = [...new Set(entryIds)];
  const stored = (await tenantDb(trx, scope.tenant)
    .scoped('schedule_entries as se')
    .builder.whereIn('se.entry_id', ids)
    .select('se.entry_id', 'se.work_item_id', 'se.work_item_type')) as ScheduleEntryRef[];
  const storedIds = new Set(stored.map((row) => row.entry_id));
  const unreadable = new Set(ids.filter((id) => !storedIds.has(id)));
  if (stored.length === 0) return unreadable;

  // Leg 1: direct `schedule_entry:read` rules apply to every entry; closed-baseline-only
  // `schedule_entry` restrictions apply to clientless entries and work-item types without a
  // dedicated Leg 2 resource authorizer (dedicated work items evaluate that closed baseline
  // via their own resource policy in Leg 2).
  let directCandidates = stored.filter((entry) => needsDirectScheduleEntryLeg(scope, entry));

  // The user's own clientless entries pass leg 1 whatever the policy says.
  const clientlessIds = directCandidates.filter(isClientlessByDesign).map((entry) => entry.entry_id);
  if (clientlessIds.length > 0) {
    const ownRows = (await tenantDb(trx, scope.tenant)
      .scoped('schedule_entry_assignees as sea')
      .builder.whereIn('sea.entry_id', clientlessIds)
      .where('sea.user_id', scope.subject.userId)
      .select('sea.entry_id')) as Array<{ entry_id: string }>;
    const ownIds = new Set(ownRows.map((row) => row.entry_id));
    directCandidates = directCandidates.filter((entry) => !ownIds.has(entry.entry_id));
  }

  if (directCandidates.length > 0) {
    if (hasUnsupportedReadConstraint(scope.rules, 'schedule_entry')) {
      directCandidates.forEach((entry) => unreadable.add(entry.entry_id));
      return unreadable;
    }

    const alias = 'se';
    const probe = tenantDb(trx, scope.tenant).scoped(`schedule_entries as ${alias}`);
    const probeCompiled = compileResourceReadAuthorizationSql(probe.builder, {
      resourceType: 'schedule_entry',
      action: 'read',
      builtinRules: [],
      bundleRules: scope.rules,
      ctx: { subject: scope.subject, adapter: scheduleEntrySqlAdapter(alias, scope.tenant) },
    });

    if (!probeCompiled.supported) {
      const decisions = await Promise.all(
        directCandidates.map((entry) => isDirectScheduleEntryReadable(trx, scope, entry))
      );
      directCandidates.filter((_, index) => !decisions[index]).forEach((entry) => unreadable.add(entry.entry_id));
    } else {
      const readable = tenantDb(trx, scope.tenant).scoped(`schedule_entries as ${alias}`);
      readable.builder.whereIn(`${alias}.entry_id`, directCandidates.map((entry) => entry.entry_id));
      compileResourceReadAuthorizationSql(readable.builder, {
        resourceType: 'schedule_entry',
        action: 'read',
        builtinRules: [],
        bundleRules: scope.rules,
        ctx: { subject: scope.subject, adapter: scheduleEntrySqlAdapter(alias, scope.tenant) },
      });
      const rows = (await readable.builder.select(`${alias}.entry_id`)) as Array<{ entry_id: string }>;
      const directReadableIds = new Set(rows.map((row) => row.entry_id));
      directCandidates
        .filter((entry) => !directReadableIds.has(entry.entry_id))
        .forEach((entry) => unreadable.add(entry.entry_id));
    }
  }

  // Leg 2: stored work-item read policy. Explicit clientless types are exempt ONLY from this leg.
  const workItemEntries = stored.filter((entry) => !unreadable.has(entry.entry_id) && !isClientlessByDesign(entry));
  if (workItemEntries.length === 0) return unreadable;

  const byType = new Map<string, ScheduleEntryRef[]>();
  for (const entry of workItemEntries) {
    if (!entry.work_item_id || !entry.work_item_type) {
      unreadable.add(entry.entry_id);
      continue;
    }
    const list = byType.get(entry.work_item_type) ?? [];
    list.push(entry);
    byType.set(entry.work_item_type, list);
  }

  const derivedRules = derivedWorkItemClientRules(scope.rules);

  // 2a. Tickets: complete `ticket:read` policy (batched SQL with row-facet fallback).
  const ticketEntries = byType.get('ticket');
  if (ticketEntries && ticketEntries.length > 0) {
    const ticketRestricted =
      isResourceRestricted(scope.rules, scope.subject, 'ticket') || scope.contactVisibility !== undefined;
    if (ticketRestricted) {
      if (hasUnsupportedReadConstraint(scope.rules, 'ticket')) {
        ticketEntries.forEach((entry) => unreadable.add(entry.entry_id));
      } else {
        const ticketIds = [...new Set(ticketEntries.map((entry) => entry.work_item_id!))];
        const readableTickets = await readableTicketIds(trx, toTicketReadScope(scope), ticketIds);
        for (const entry of ticketEntries) {
          if (!readableTickets.has(entry.work_item_id!)) unreadable.add(entry.entry_id);
        }
      }
    }
    byType.delete('ticket');
  }

  // 2b. Project tasks: parent project's `project:read` policy + derived client scope.
  const projectTaskEntries = byType.get('project_task');
  if (projectTaskEntries && projectTaskEntries.length > 0) {
    const projectRestricted = isResourceRestricted(scope.rules, scope.subject, 'project');
    if (projectRestricted || derivedRules.length > 0) {
      const taskIds = [...new Set(projectTaskEntries.map((entry) => entry.work_item_id!))];
      const db = tenantDb(trx, scope.tenant);
      const taskQuery = db.table('project_tasks as pt');
      db.tenantJoin(taskQuery, 'project_phases as pp', 'pp.phase_id', 'pt.phase_id');
      db.tenantJoin(taskQuery, 'projects as p', 'p.project_id', 'pp.project_id');
      const taskRows = (await taskQuery
        .whereIn('pt.task_id', taskIds)
        .select('pt.task_id', 'p.project_id', 'p.client_id', 'p.assigned_to')) as Array<{
        task_id: string;
        project_id: string;
        client_id: string | null;
        assigned_to: string | null;
      }>;
      const taskToProject = new Map(taskRows.map((row) => [String(row.task_id), row]));

      let readableProjects: Set<string> | null = null;
      if (projectRestricted) {
        if (hasUnsupportedReadConstraint(scope.rules, 'project')) {
          readableProjects = new Set();
        } else {
          const projectIds = [...new Set(taskRows.map((row) => String(row.project_id)))];
          if (projectIds.length === 0) {
            readableProjects = new Set();
          } else {
            const hasProjectRedactions = matchRulesForAction(scope.rules, 'project', 'read').some(
              (rule) => (rule.redactedFields?.length ?? 0) > 0
            );
            const probe = tenantDb(trx, scope.tenant).scoped('projects as p');
            const compiled = hasProjectRedactions
              ? { supported: false as const }
              : compileResourceReadAuthorizationSql(probe.builder, {
                  resourceType: 'project',
                  action: 'read',
                  builtinRules: [],
                  bundleRules: scope.rules,
                  ctx: { subject: scope.subject, adapter: createProjectRelationshipSqlAdapter('p') },
                });

            if (compiled.supported) {
              const pQuery = tenantDb(trx, scope.tenant).scoped('projects as p');
              pQuery.builder.whereIn('p.project_id', projectIds);
              compileResourceReadAuthorizationSql(pQuery.builder, {
                resourceType: 'project',
                action: 'read',
                builtinRules: [],
                bundleRules: scope.rules,
                ctx: { subject: scope.subject, adapter: createProjectRelationshipSqlAdapter('p') },
              });
              const rows = (await pQuery.builder.select('p.project_id')) as Array<{ project_id: string }>;
              readableProjects = new Set(rows.map((row) => String(row.project_id)));
            } else {
              const uniqueProjects = new Map(taskRows.map((row) => [String(row.project_id), row]));
              const kernel = makeKernel(scope.rules);
              readableProjects = new Set();
              await Promise.all(
                [...uniqueProjects.values()].map(async (project) => {
                  const decision = await kernel.authorizeResource({
                    subject: scope.subject,
                    resource: { type: 'project', action: 'read', id: project.project_id },
                    record: toProjectAuthorizationRecord(project),
                    requestCache: scope.requestCache,
                    knex: trx as Knex,
                  });
                  if (
                    decision.allowed &&
                    projectReadableRecord('project', project, decision.redactedFields ?? []) !== null
                  ) {
                    readableProjects!.add(String(project.project_id));
                  }
                })
              );
            }
          }
        }
      }

      for (const entry of projectTaskEntries) {
        const proj = taskToProject.get(entry.work_item_id!);
        if (!proj) {
          unreadable.add(entry.entry_id);
          continue;
        }
        if (readableProjects && !readableProjects.has(String(proj.project_id))) {
          unreadable.add(entry.entry_id);
          continue;
        }
        if (derivedRules.length > 0) {
          const ok = await permitsDerivedClientScope(trx, scope, derivedRules, entry.entry_id, proj.client_id ?? null);
          if (!ok) unreadable.add(entry.entry_id);
        }
      }
    }
    byType.delete('project_task');
  }

  // 2c. Interactions: `interaction:read` policy + derived client scope.
  const interactionEntries = byType.get('interaction');
  if (interactionEntries && interactionEntries.length > 0) {
    const interactionRestricted = isResourceRestricted(scope.rules, scope.subject, 'interaction');
    if (interactionRestricted || derivedRules.length > 0) {
      const interactionIds = [...new Set(interactionEntries.map((entry) => entry.work_item_id!))];
      const interactionRows = (await tenantDb(trx, scope.tenant)
        .scoped('interactions as i')
        .builder.whereIn('i.interaction_id', interactionIds)
        .select('i.interaction_id', 'i.client_id', 'i.user_id')) as Array<{
        interaction_id: string;
        client_id: string | null;
        user_id: string | null;
      }>;
      const byId = new Map(interactionRows.map((row) => [String(row.interaction_id), row]));

      let readableInteractions: Set<string> | null = null;
      if (interactionRestricted) {
        if (hasUnsupportedReadConstraint(scope.rules, 'interaction')) {
          readableInteractions = new Set();
        } else if (interactionRows.length === 0) {
          readableInteractions = new Set();
        } else {
          const probe = tenantDb(trx, scope.tenant).scoped('interactions as i');
          const compiled = compileResourceReadAuthorizationSql(probe.builder, {
            resourceType: 'interaction',
            action: 'read',
            builtinRules: [],
            bundleRules: scope.rules,
            ctx: { subject: scope.subject, adapter: createInteractionRelationshipSqlAdapter('i') },
          });
          if (compiled.supported) {
            const iQuery = tenantDb(trx, scope.tenant).scoped('interactions as i');
            iQuery.builder.whereIn('i.interaction_id', interactionIds);
            compileResourceReadAuthorizationSql(iQuery.builder, {
              resourceType: 'interaction',
              action: 'read',
              builtinRules: [],
              bundleRules: scope.rules,
              ctx: { subject: scope.subject, adapter: createInteractionRelationshipSqlAdapter('i') },
            });
            const rows = (await iQuery.builder.select('i.interaction_id')) as Array<{ interaction_id: string }>;
            readableInteractions = new Set(rows.map((row) => String(row.interaction_id)));
          } else {
            const kernel = makeKernel(scope.rules);
            readableInteractions = new Set();
            await Promise.all(
              interactionRows.map(async (row) => {
                const decision = await kernel.authorizeResource({
                  subject: scope.subject,
                  resource: { type: 'interaction', action: 'read', id: row.interaction_id },
                  record: {
                    id: row.interaction_id,
                    clientId: row.client_id ?? null,
                    ownerUserId: row.user_id ?? null,
                    assignedUserIds: row.user_id ? [row.user_id] : [],
                  },
                  requestCache: scope.requestCache,
                  knex: trx as Knex,
                });
                if (decision.allowed) readableInteractions!.add(String(row.interaction_id));
              })
            );
          }
        }
      }

      for (const entry of interactionEntries) {
        const row = byId.get(entry.work_item_id!);
        if (!row) {
          unreadable.add(entry.entry_id);
          continue;
        }
        if (readableInteractions && !readableInteractions.has(String(row.interaction_id))) {
          unreadable.add(entry.entry_id);
          continue;
        }
        if (derivedRules.length > 0) {
          const ok = await permitsDerivedClientScope(trx, scope, derivedRules, entry.entry_id, row.client_id ?? null);
          if (!ok) unreadable.add(entry.entry_id);
        }
      }
    }
    byType.delete('interaction');
  }

  // 2d. Other work-item types: registered client-owned types check derived client scope; unknown types fail closed.
  for (const [type, entries] of byType) {
    if (!clientResolvers.has('work_item', type)) {
      entries.forEach((entry) => unreadable.add(entry.entry_id));
      continue;
    }
    if (derivedRules.length === 0) continue;
    const itemIds = [...new Set(entries.map((entry) => entry.work_item_id!))];
    const clientByItemId = await clientResolvers.resolveClients(trx, scope.tenant, 'work_item', type, itemIds);
    for (const entry of entries) {
      const clientId = clientByItemId.get(entry.work_item_id!) ?? null;
      const ok = await permitsDerivedClientScope(trx, scope, derivedRules, entry.entry_id, clientId);
      if (!ok) unreadable.add(entry.entry_id);
    }
  }

  return unreadable;
}

/**
 * Row facet: may the reader read this one entry?
 * Evaluates Leg 1 (direct `schedule_entry:read` + closed baseline) for EVERY entry, then Leg 2
 * (the stored work item's own read policy) for non-clientless entries.
 */
export async function isScheduleEntryReadable(
  trx: Knex | Knex.Transaction,
  scope: ScheduleEntryReadScope,
  entry: ScheduleEntryRef
): Promise<boolean> {
  if (!scope.restricted) return true;
  if (!(await isDirectScheduleEntryReadable(trx, scope, entry))) return false;
  return isWorkItemReadableForEntry(trx, scope, entry);
}
