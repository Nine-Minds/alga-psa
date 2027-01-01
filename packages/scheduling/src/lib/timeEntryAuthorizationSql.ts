import type { Knex } from 'knex';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  CLIENT_SCOPE_TEMPLATES,
  RequestLocalAuthorizationCache,
  builtinResolversRestrict,
  clientResolvers,
  closedBundlesNotNaming,
  compileBundleReadNarrowingSql,
  compileResourceReadAuthorizationSql,
  createAuthorizationKernel,
  matchRulesForAction,
  polymorphicClientsHook,
  polymorphicUnownedHook,
  type AuthorizationRequestCache,
  type AuthorizationSubject,
  type BundleNarrowingRule,
  type RelationshipSqlAdapter,
} from '@alga-psa/authorization/kernel';
import { resolveClientReadScope, type ClientReadScope } from '@alga-psa/authorization/clientReadScope';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import { resolveAuthorizationSubject } from '@alga-psa/authorization/subject/resolver';
import { probeTenantAuthorizationScope } from '@alga-psa/authorization/subject/tenantScope';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';
import { projectReadableRecord, isRecordFieldHidden } from '@alga-psa/authorization/recordProjection';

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
  alias: string = 'time_entries'
): Promise<ClientReadScope> {
  return resolveClientReadScope(knex, {
    tenant,
    user,
    resourceType: 'time_entry',
    createAdapter: (subject) => createTimeEntryRelationshipSqlAdapter(subject.userId, alias),
  });
}

export interface TimeEntryReadRecordInput {
  entry_id?: string | null;
  user_id?: string | null;
  work_item_type?: string | null;
  work_item_id?: string | null;
  client_id?: string | null;
}

export interface FullTimeEntryReadScope {
  /** False on the fast path or when no rule narrows `time_entry:read`. */
  readonly narrowed: boolean;
  /** False when at least one bundle/resolver rule cannot be compiled to SQL (apply denies fail-closed). */
  readonly sqlSupported: boolean;
  /** The resolved subject (including apiKeyId); null on the zero-query fast path. */
  readonly subject: AuthorizationSubject | null;
  /** Matching + closed-baseline bundle rules loaded for this subject. */
  readonly rules: readonly BundleNarrowingRule[];
  /** Union of redacted fields from matching `time_entry:read` rules (`hide_sensitive_fields`). */
  readonly redactedFields: readonly string[];
  /** Apply compiled SQL narrowing onto `builder`. Fails closed (`1 = 0`) if any rule is unsupported. */
  apply(builder: Knex.QueryBuilder): void;
  /** Apply compiled SQL narrowing using an alternate adapter. */
  applyWith(builder: Knex.QueryBuilder, adapter: RelationshipSqlAdapter): void;
  /** Whether a field is hidden by the subject's `hide_sensitive_fields` redactions. */
  isFieldHidden(field: string): boolean;
  /** Project/redact a time-entry row according to `redactedFields`; returns null if identity is hidden. */
  projectRow<T extends Record<string, any>>(row: T): T | null;
  /** Project/redact a page of time-entry rows, dropping any suppressed rows. */
  projectRows<T extends Record<string, any>>(rows: T[]): T[];
  /** Evaluate a single row through the authorization kernel (for detail reads or non-SQL fallback). */
  authorizeRecord(
    conn: Knex | Knex.Transaction,
    entry: TimeEntryReadRecordInput
  ): Promise<{ allowed: boolean; redactedFields: readonly string[] }>;
}

const UNNARROWED_FULL_SCOPE: FullTimeEntryReadScope = Object.freeze({
  narrowed: false,
  sqlSupported: true,
  subject: null,
  rules: Object.freeze([]),
  redactedFields: Object.freeze([]),
  apply: () => undefined,
  applyWith: () => undefined,
  isFieldHidden: () => false,
  projectRow: <T extends Record<string, any>>(row: T) => row,
  projectRows: <T extends Record<string, any>>(rows: T[]) => rows,
  authorizeRecord: async () => ({ allowed: true, redactedFields: [] }),
});

function hasUnsupportedReadConstraint(rules: readonly BundleNarrowingRule[]): boolean {
  const matching = matchRulesForAction([...rules], 'time_entry', 'read');
  return matching.some(
    (rule) =>
      Boolean(rule.constraintKey) &&
      rule.constraintKey !== 'client_visible_only' &&
      rule.constraintKey !== 'not_self_approver' &&
      rule.constraintKey !== 'hide_sensitive_fields',
  );
}

/**
 * Full `time_entry:read` authorization scope for REST reads (list, count, detail, search, statistics, export).
 *
 * Unlike `resolveTimeEntryReadScope` (which intentionally keeps client-only semantics for UI timesheet screens),
 * this sibling compiles the subject's COMPLETE `time_entry:read` rule set — client templates (`same_client`,
 * `client_portfolio`, `selected_clients`), `own`/`owner`, `managed`, `own_or_managed`, `assigned`, closed-bundle
 * baselines, built-in resolvers, API-key-targeted assignments, and `hide_sensitive_fields` projection.
 *
 * Fast path: when a tenant has no published bundle assignments and no registered built-in resolver subjects,
 * returns immediately after the cached tenant probe without loading subjects or rules.
 *
 * Fail-closed: if any rule cannot be expressed in SQL (`supported: false`), `apply()` emits `1 = 0` without
 * executing a partial predicate, and callers may evaluate rows individually via `authorizeRecord()`.
 */
export async function resolveFullTimeEntryReadScope(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
  alias: string = 'time_entries',
  requestCache?: AuthorizationRequestCache
): Promise<FullTimeEntryReadScope> {
  const cache = requestCache ?? new RequestLocalAuthorizationCache();

  // Zero-query fast path for unbundled tenants with no built-in resolver subjects.
  const tenantScope = await probeTenantAuthorizationScope(knex, tenant, cache);
  if (!tenantScope.publishedAssignments && tenantScope.resolverSubjects === false) {
    return UNNARROWED_FULL_SCOPE;
  }

  const subject = await resolveAuthorizationSubject(knex, { tenant, user, requestCache: cache });
  const rules = await resolveBundleNarrowingRulesForEvaluation(knex, {
    subject,
    resource: { type: 'time_entry', action: 'read' },
    requestCache: cache,
    knex: knex as Knex,
  });

  const matchingRules = matchRulesForAction(rules, 'time_entry', 'read');
  const closedDenied = closedBundlesNotNaming(rules, 'time_entry', 'read').length > 0;
  const builtinRestricts = builtinResolversRestrict({ subject, resource: { type: 'time_entry', action: 'read' } });
  const redactedFields = Array.from(
    new Set(matchingRules.flatMap((rule) => rule.redactedFields ?? []).filter((f): f is string => typeof f === 'string' && f.length > 0)),
  );

  const narrowsRowSet =
    matchingRules.some((rule) => Boolean(rule.templateKey) || (Boolean(rule.constraintKey) && rule.constraintKey !== 'hide_sensitive_fields' && rule.constraintKey !== 'not_self_approver')) ||
    closedDenied ||
    builtinRestricts;

  if (!narrowsRowSet && redactedFields.length === 0) {
    return UNNARROWED_FULL_SCOPE;
  }

  const defaultAdapter = createTimeEntryRelationshipSqlAdapter(subject.userId, alias);
  const precheckUnsupported = hasUnsupportedReadConstraint(rules);

  const applyWith = (builder: Knex.QueryBuilder, adapter: RelationshipSqlAdapter) => {
    if (!narrowsRowSet) return;
    if (precheckUnsupported) {
      builder.whereRaw('1 = 0');
      return;
    }

    const params = {
      resourceType: 'time_entry',
      action: 'read',
      builtinRules: [],
      bundleRules: rules,
      ctx: { subject, adapter },
    };

    // Probe-compile on a throwaway builder when available so an unsupported rule never leaves a partial predicate.
    const client = (builder as unknown as { client?: { queryBuilder?: () => Knex.QueryBuilder } }).client;
    if (typeof client?.queryBuilder === 'function') {
      const probe = client.queryBuilder();
      const probeResult = compileResourceReadAuthorizationSql(probe, params);
      if (!probeResult.supported) {
        builder.whereRaw('1 = 0');
        return;
      }
      compileResourceReadAuthorizationSql(builder, params);
      return;
    }

    const compiled = builtinRestricts
      ? compileResourceReadAuthorizationSql(builder, params)
      : compileBundleReadNarrowingSql(builder, rules, 'time_entry', 'read', { subject, adapter });
    if (!compiled.supported) {
      builder.whereRaw('1 = 0');
    }
  };

  // Determine sqlSupported once using a probe when Knex is real, else from precheckUnsupported.
  let sqlSupported = !precheckUnsupported;
  if (sqlSupported && narrowsRowSet && typeof (knex as unknown as { queryBuilder?: () => Knex.QueryBuilder }).queryBuilder === 'function') {
    const probe = (knex as Knex).queryBuilder();
    sqlSupported = compileResourceReadAuthorizationSql(probe, {
      resourceType: 'time_entry',
      action: 'read',
      builtinRules: [],
      bundleRules: rules,
      ctx: { subject, adapter: defaultAdapter },
    }).supported;
  }

  const projectRow = <T extends Record<string, any>>(row: T): T | null =>
    redactedFields.length === 0 ? row : projectReadableRecord('time_entry', row, redactedFields);

  const projectRows = <T extends Record<string, any>>(rows: T[]): T[] => {
    if (redactedFields.length === 0) return rows;
    const out: T[] = [];
    for (const row of rows) {
      const projected = projectRow(row);
      if (projected !== null) out.push(projected);
    }
    return out;
  };

  const authorizeRecord = async (
    conn: Knex | Knex.Transaction,
    entry: TimeEntryReadRecordInput,
  ): Promise<{ allowed: boolean; redactedFields: readonly string[] }> => {
    const ownerUserId = entry.user_id ?? null;
    const workItemType = entry.work_item_type ?? null;
    const workItemId = entry.work_item_id ?? null;
    const clientId =
      entry.client_id !== undefined
        ? entry.client_id
        : workItemType && workItemId
          ? await clientResolvers.resolveClient(conn, tenant, 'work_item', workItemType, workItemId)
          : null;

    // Own client-less entries (ad_hoc, non_billable_category, or unowned work item) satisfy client templates,
    // matching `createTimeEntryRelationshipSqlAdapter.applyClients`. Non-client templates and closed baselines still apply.
    const isOwnClientless = clientId === null && ownerUserId === subject.userId;
    const effectiveRules = isOwnClientless
      ? rules.map((rule) =>
          typeof rule.templateKey === 'string' && CLIENT_SCOPE_TEMPLATES.has(rule.templateKey)
            ? { ...rule, templateKey: null }
            : rule,
        )
      : rules;

    const kernel = createAuthorizationKernel({
      builtinProvider: new BuiltinAuthorizationKernelProvider(),
      bundleProvider: new BundleAuthorizationKernelProvider({
        resolveRules: async () => effectiveRules,
      }),
      rbacEvaluator: async () => true,
    });

    const decision = await kernel.authorizeResource({
      subject,
      resource: {
        type: 'time_entry',
        action: 'read',
        ...(entry.entry_id ? { id: entry.entry_id } : {}),
      },
      record: {
        id: entry.entry_id ?? null,
        ownerUserId,
        assignedUserIds: ownerUserId ? [ownerUserId] : [],
        clientId,
      },
      requestCache: cache,
      knex: conn as Knex,
    });

    return {
      allowed: decision.allowed,
      redactedFields: decision.redactedFields ?? [],
    };
  };

  return {
    narrowed: true,
    sqlSupported,
    subject,
    rules,
    redactedFields,
    apply: (builder) => applyWith(builder, defaultAdapter),
    applyWith,
    isFieldHidden: (field) => redactedFields.length > 0 && isRecordFieldHidden('time_entry', field, redactedFields),
    projectRow,
    projectRows,
    authorizeRecord,
  };
}
