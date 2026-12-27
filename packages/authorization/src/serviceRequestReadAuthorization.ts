import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  compileResourceReadAuthorizationSql,
  createAuthorizationKernel,
  matchRulesForAction,
  type AuthorizationDecision,
  type AuthorizationRequestCache,
  type AuthorizationRecord,
  type AuthorizationSubject,
  type BundleNarrowingRule,
  type RelationshipSqlAdapter,
  type RelationshipSqlCompileResult,
} from './kernel';
import { resolveBundleNarrowingRulesForEvaluation } from './bundles/service';
import { resolveAuthorizationSubject } from './subject/resolver';
import { probeTenantAuthorizationScope } from './subject/tenantScope';
import type { ContactVisibilityContext } from './portal/visibility';
import {
  applyServiceRequestVisibilityFilter,
  serviceRequestMatchesVisibility,
} from './portal/visibility';
import { resolveClientVisibility } from './ticketRecordAuthorization';
import { projectReadableRecord } from './recordProjection';

/**
 * Service-request submission read authorization, shared by the client-portal
 * call sites and the search ACL. The CE portal visibility scope is always
 * applied as a base restriction; EE bundle rules are intersected on top and can
 * only narrow or redact.
 */

export interface ServiceRequestAuthorizationRow {
  submission_id: string;
  requester_user_id?: string | null;
  submitted_by_user_id?: string | null;
  client_id?: string | null;
  contact_id?: string | null;
  [key: string]: unknown;
}

export interface ServiceRequestReadScope {
  tenant: string;
  /** Null on the unrestricted fast path (no subject/rules to evaluate). */
  subject: AuthorizationSubject | null;
  rules: BundleNarrowingRule[];
  contactVisibility: ContactVisibilityContext | null | undefined;
  requestCache: AuthorizationRequestCache;
}

export interface CreateServiceRequestReadScopeOptions {
  requestCache?: AuthorizationRequestCache;
  /** Used by callers that already resolved the portal visibility context for this request. */
  contactVisibility?: ContactVisibilityContext | null;
}

export async function createServiceRequestReadScope(
  trx: Knex | Knex.Transaction,
  tenant: string,
  user: Pick<IUserWithRoles, 'user_id' | 'user_type' | 'contact_id'> & Partial<Pick<IUserWithRoles, 'roles' | 'clientId'>>,
  options: CreateServiceRequestReadScopeOptions = {}
): Promise<ServiceRequestReadScope> {
  const requestCache = options.requestCache ?? new RequestLocalAuthorizationCache();
  const contactVisibility =
    Object.prototype.hasOwnProperty.call(options, 'contactVisibility')
      ? options.contactVisibility
      : await resolveClientVisibility(trx, tenant, user, requestCache);

  const tenantScope = await probeTenantAuthorizationScope(trx, tenant, requestCache);
  if (
    contactVisibility === undefined &&
    !tenantScope.publishedAssignments &&
    tenantScope.resolverSubjects === false
  ) {
    return { tenant, subject: null, rules: [], contactVisibility, requestCache };
  }

  const subject = await resolveAuthorizationSubject(trx, { tenant, user, requestCache });
  const rules = await resolveBundleNarrowingRulesForEvaluation(trx, {
    subject,
    resource: { type: 'service_request_submission', action: 'read' },
    contactVisibility,
    requestCache,
    knex: trx,
  });
  return { tenant, subject, rules, contactVisibility, requestCache };
}

export function toServiceRequestAuthorizationRecord(
  row: ServiceRequestAuthorizationRow | Partial<ServiceRequestAuthorizationRow> & Record<string, unknown>
): AuthorizationRecord {
  const submittedBy = typeof row.submitted_by_user_id === 'string' && row.submitted_by_user_id.length > 0
    ? row.submitted_by_user_id
    : null;
  const requester = typeof row.requester_user_id === 'string' && row.requester_user_id.length > 0
    ? row.requester_user_id
    : null;
  return {
    id: typeof row.submission_id === 'string' ? row.submission_id : null,
    ownerUserId: submittedBy ?? requester,
    assignedUserIds: [],
    clientId: typeof row.client_id === 'string' ? row.client_id : null,
    contactId: typeof row.contact_id === 'string' ? row.contact_id : null,
  };
}

export function createServiceRequestRelationshipSqlAdapter(
  alias: string = 'submission'
): RelationshipSqlAdapter {
  const applyOwnerUsers = (builder: Knex.QueryBuilder, userIds: string[]) => {
    const ids = Array.from(
      new Set(userIds.filter((value): value is string => typeof value === 'string' && value.length > 0))
    );
    if (ids.length === 0) {
      builder.whereRaw('1 = 0');
      return;
    }
    builder.where(function ownerMatches(this: Knex.QueryBuilder) {
      this.whereIn(`${alias}.submitted_by_user_id`, ids)
        .orWhere(function requesterMatches(this: Knex.QueryBuilder) {
          this.whereNull(`${alias}.submitted_by_user_id`).whereIn(`${alias}.requester_user_id`, ids);
        });
    });
  };

  return {
    idColumn: `${alias}.submission_id`,
    ownerColumn: `${alias}.requester_user_id`,
    clientColumn: `${alias}.client_id`,
    contactColumn: `${alias}.contact_id`,
    applyOwner(builder, userId) {
      applyOwnerUsers(builder, [userId]);
    },
    applyOwnerUsers,
    applyAssignedUsers(builder) {
      builder.whereRaw('1 = 0');
    },
  };
}

function applyBaseServiceRequestVisibility(
  builder: Knex.QueryBuilder,
  contactVisibility: ContactVisibilityContext | null | undefined,
  alias: string
): void {
  if (contactVisibility === undefined) return;
  if (contactVisibility === null) {
    builder.whereRaw('1 = 0');
    return;
  }
  applyServiceRequestVisibilityFilter(builder, contactVisibility, {
    clientColumn: `${alias}.client_id`,
    contactColumn: `${alias}.contact_id`,
  });
}

/** Compile row admission only. Callers that render values must still apply field redactions. */
export function compileServiceRequestRowAdmission(
  builder: Knex.QueryBuilder,
  scope: ServiceRequestReadScope,
  alias = 'submission'
): RelationshipSqlCompileResult {
  applyBaseServiceRequestVisibility(builder, scope.contactVisibility, alias);
  if (!scope.subject) return { supported: true };
  return compileResourceReadAuthorizationSql(builder, {
    resourceType: 'service_request_submission',
    action: 'read',
    builtinRules: [],
    bundleRules: scope.rules,
    ctx: {
      subject: scope.subject,
      contactVisibility: scope.contactVisibility,
      adapter: createServiceRequestRelationshipSqlAdapter(alias),
    },
  });
}

async function decideServiceRequestRows<T extends ServiceRequestAuthorizationRow>(
  trx: Knex | Knex.Transaction,
  scope: ServiceRequestReadScope,
  rows: T[]
): Promise<Array<{ row: T; decision: AuthorizationDecision }>> {
  if (rows.length === 0) return [];
  const kernel = scope.subject
    ? createAuthorizationKernel({
        builtinProvider: new BuiltinAuthorizationKernelProvider({ relationshipRules: [] }),
        bundleProvider: new BundleAuthorizationKernelProvider({ resolveRules: async () => scope.rules }),
        rbacEvaluator: async () => true,
      })
    : null;

  const results = await Promise.all(
    rows.map(async (row): Promise<{ row: T; decision: AuthorizationDecision } | null> => {
      if (scope.contactVisibility !== undefined) {
        const baseAllowed = scope.contactVisibility === null
          ? false
          : serviceRequestMatchesVisibility(
              { clientId: row.client_id ?? null, contactId: row.contact_id ?? null },
              scope.contactVisibility
            );
        if (!baseAllowed) return null;
      }

      if (!kernel || !scope.subject) {
        return {
          row,
          decision: { allowed: true, scope: { allowAll: true, denied: false, constraints: [] }, redactedFields: [], reasons: [] },
        };
      }

      const decision = await kernel.authorizeResource({
        subject: scope.subject,
        resource: { type: 'service_request_submission', action: 'read', id: row.submission_id },
        record: toServiceRequestAuthorizationRecord(row),
        contactVisibility: scope.contactVisibility,
        requestCache: scope.requestCache,
        knex: trx,
      });
      return decision.allowed ? { row, decision } : null;
    })
  );
  return results.filter((entry): entry is { row: T; decision: AuthorizationDecision } => entry !== null);
}

/** Whether any matching bundle rule needs per-row projection/redaction. */
export function serviceRequestHasRowPolicies(scope: ServiceRequestReadScope): boolean {
  return matchRulesForAction(scope.rules, 'service_request_submission', 'read')
    .some((rule) => (rule.redactedFields?.length ?? 0) > 0);
}

type PrepareServiceRequestProjection<T> = (row: T, redactedFields: readonly string[]) => T;

/**
 * Per-row kernel decisions with field projection for callers that render rows.
 * Rows denied by the base visibility predicate or a bundle rule are dropped.
 */
export async function projectReadableServiceRequestRows<T extends ServiceRequestAuthorizationRow>(
  trx: Knex | Knex.Transaction,
  scope: ServiceRequestReadScope,
  rows: T[],
  prepareProjection?: PrepareServiceRequestProjection<T>,
): Promise<T[]> {
  const decided = await decideServiceRequestRows(trx, scope, rows);
  return decided.flatMap(({ row, decision }) => {
    const redactedFields = decision.redactedFields ?? [];
    const projected = projectReadableRecord(
      'service_request_submission',
      prepareProjection ? prepareProjection(row, redactedFields) : row,
      redactedFields,
    );
    return projected ? [projected as T] : [];
  });
}

const AUTHORIZATION_BATCH_SIZE = 64;

function prepareServiceRequestQuery(
  scope: ServiceRequestReadScope,
  builder: Knex.QueryBuilder,
  alias: string
) {
  // Keep the tenant and caller predicates on both the candidate and display query.
  // A compiler that reports unsupported may already have added partial rules.
  const compiled = builder.clone();
  const { supported } = compileServiceRequestRowAdmission(compiled, scope, alias);
  if (supported) return { query: compiled, needsEvaluation: serviceRequestHasRowPolicies(scope) };

  const query = builder.clone();
  applyBaseServiceRequestVisibility(query, scope.contactVisibility, alias);
  return { query, needsEvaluation: true };
}

async function* scanReadableServiceRequestIds(
  trx: Knex | Knex.Transaction,
  scope: ServiceRequestReadScope,
  query: Knex.QueryBuilder,
  alias: string,
  newestFirst: boolean
): AsyncGenerator<string[]> {
  if (scope.contactVisibility === null) return;
  const id = `${alias}.submission_id`;
  const createdAt = `${alias}.created_at`;
  const candidates = query.clone().select([
    id, `${alias}.client_id`, `${alias}.contact_id`,
    `${alias}.submitted_by_user_id`, `${alias}.requester_user_id`,
  ]).limit(AUTHORIZATION_BATCH_SIZE);

  if (newestFirst) {
    // Preserve PostgreSQL's timestamp precision across a page boundary.
    candidates.select(trx.raw('??::text as authorization_created_at', [createdAt]))
      .orderBy(createdAt, 'desc').orderBy(id, 'desc');
  } else {
    candidates.orderBy(id, 'asc');
  }

  let cursor: (ServiceRequestAuthorizationRow & { authorization_created_at: string }) | undefined;
  for (;;) {
    const batch = candidates.clone();
    if (cursor) {
      if (newestFirst) {
        batch.whereRaw('(??, ??) < (?::timestamptz, ?::uuid)', [
          createdAt, id, cursor.authorization_created_at, cursor.submission_id,
        ]);
      } else {
        batch.where(id, '>', cursor.submission_id);
      }
    }
    const rows: Array<ServiceRequestAuthorizationRow & { authorization_created_at: string }> = await batch;
    const decided = await decideServiceRequestRows(trx, scope, rows);
    const readable = decided.flatMap(({ row, decision }) =>
      projectReadableRecord('service_request_submission', { submission_id: row.submission_id }, decision.redactedFields)
        ? [row.submission_id]
        : []
    );
    if (readable.length > 0) yield readable;
    if (rows.length < AUTHORIZATION_BATCH_SIZE) break;
    cursor = rows[rows.length - 1];
  }
}

/** Count admitted identities without retrieving display fields or collecting submission IDs. */
export async function countReadableServiceRequests(
  trx: Knex | Knex.Transaction,
  scope: ServiceRequestReadScope,
  builder: Knex.QueryBuilder,
  alias = 'submission'
): Promise<number> {
  const { query, needsEvaluation } = prepareServiceRequestQuery(scope, builder, alias);
  if (!needsEvaluation) {
    const [row] = await query.count('* as count');
    return Number(row.count);
  }

  let count = 0;
  for await (const ids of scanReadableServiceRequestIds(trx, scope, query, alias, false)) {
    count += ids.length;
  }
  return count;
}

interface ServiceRequestReadOptions<T> {
  columns: readonly string[];
  newestFirst?: boolean;
  limit?: number;
  /** Supply fields derived by the caller that must also participate in projection. */
  prepareProjection?: PrepareServiceRequestProjection<T>;
}

/**
 * Read and project rows from a tenant-scoped submission query. Supply filters
 * and one-to-one joins on the builder, and apply ordering and limits here so
 * authorization precedes pagination.
 */
export async function selectReadableServiceRequests<T extends ServiceRequestAuthorizationRow>(
  trx: Knex | Knex.Transaction,
  scope: ServiceRequestReadScope,
  builder: Knex.QueryBuilder,
  { columns, newestFirst = false, limit, prepareProjection }: ServiceRequestReadOptions<T>,
  alias = 'submission'
): Promise<T[]> {
  if (limit === 0) return [];
  const { query, needsEvaluation } = prepareServiceRequestQuery(scope, builder, alias);
  const id = `${alias}.submission_id`;
  const select = (source: Knex.QueryBuilder, size?: number) => {
    source.select(columns);
    if (newestFirst) source.orderBy(`${alias}.created_at`, 'desc').orderBy(id, 'desc');
    if (size !== undefined) source.limit(size);
    return source;
  };
  if (!needsEvaluation) {
    const rows: T[] = await select(query, limit);
    return prepareProjection ? rows.map(row => prepareProjection(row, [])) : rows;
  }

  const result: T[] = [];
  for await (const ids of scanReadableServiceRequestIds(trx, scope, query, alias, newestFirst)) {
    for (let offset = 0; offset < ids.length;) {
      const selectedIds = ids.slice(offset, limit === undefined ? undefined : offset + limit - result.length);
      const rows: T[] = await select(query.clone().whereIn(id, selectedIds));
      const projected = await projectReadableServiceRequestRows(trx, scope, rows, prepareProjection);
      result.push(...projected);
      if (result.length === limit) return result;
      offset += selectedIds.length;
    }
  }
  return result;
}

export async function readableServiceRequestIds(
  trx: Knex | Knex.Transaction,
  scope: ServiceRequestReadScope,
  ids: readonly string[]
): Promise<Set<string>> {
  const readable = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += AUTHORIZATION_BATCH_SIZE) {
    const query = tenantDb(trx, scope.tenant).table('service_request_submissions as submission')
      .whereIn('submission.submission_id', ids.slice(offset, offset + AUTHORIZATION_BATCH_SIZE));
    const prepared = prepareServiceRequestQuery(scope, query, 'submission');
    if (prepared.needsEvaluation) {
      for await (const batch of scanReadableServiceRequestIds(trx, scope, prepared.query, 'submission', false)) {
        batch.forEach(id => readable.add(id));
      }
    } else {
      const rows: Array<{ submission_id: string }> = await prepared.query.select('submission.submission_id');
      rows.forEach(row => readable.add(row.submission_id));
    }
  }
  return readable;
}
