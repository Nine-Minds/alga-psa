import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  compileResourceReadAuthorizationSql,
  createAuthorizationKernel,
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
  user: Pick<IUserWithRoles, 'user_id' | 'user_type' | 'contact_id'> & Partial<Pick<IUserWithRoles, 'roles'>>,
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

function compileServiceRequestReadSql(
  builder: Knex.QueryBuilder,
  scope: ServiceRequestReadScope & { subject: AuthorizationSubject },
  alias: string
): RelationshipSqlCompileResult {
  if (scope.rules.some((rule) => (rule.redactedFields?.length ?? 0) > 0)) {
    return { supported: false, reason: 'bundle rule redacts fields' };
  }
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
  return scope.rules.some((rule) => (rule.redactedFields?.length ?? 0) > 0);
}

/**
 * Per-row kernel decisions with field projection for callers that render rows.
 * Rows denied by the base visibility predicate or a bundle rule are dropped.
 */
export async function projectReadableServiceRequestRows<T extends ServiceRequestAuthorizationRow>(
  trx: Knex | Knex.Transaction,
  scope: ServiceRequestReadScope,
  rows: T[]
): Promise<T[]> {
  const decided = await decideServiceRequestRows(trx, scope, rows);
  return decided.flatMap(({ row, decision }) => {
    const projected = projectReadableRecord(
      'service_request_submission',
      row,
      decision.redactedFields ?? []
    );
    return projected ? [projected as T] : [];
  });
}

/**
 * Narrow a tenant-scoped service-request query before count/pagination. Falls
 * back to per-row kernel decisions when a policy cannot be represented in SQL.
 */
export async function narrowServiceRequestQueryToReadable(
  trx: Knex | Knex.Transaction,
  scope: ServiceRequestReadScope,
  builder: Knex.QueryBuilder,
  alias: string = 'submission'
): Promise<void> {
  const probe = builder.clone();
  applyBaseServiceRequestVisibility(probe, scope.contactVisibility, alias);
  let supported = true;
  if (scope.subject !== null) {
    const result = compileServiceRequestReadSql(
      probe,
      { ...scope, subject: scope.subject },
      alias
    );
    supported = result.supported;
  }
  if (supported) {
    applyBaseServiceRequestVisibility(builder, scope.contactVisibility, alias);
    if (scope.subject !== null) {
      compileServiceRequestReadSql(builder, { ...scope, subject: scope.subject }, alias);
    }
    return;
  }

  const candidates = (await builder
    .clone()
    .clearSelect()
    .clearOrder()
    .clear('limit')
    .clear('offset')
    .distinctOn(`${alias}.submission_id`)
    .select(`${alias}.*`)) as Array<ServiceRequestAuthorizationRow & Record<string, any>>;
  const readable = await projectReadableServiceRequestRows(trx, scope, candidates);
  if (readable.length === 0) {
    builder.whereRaw('1 = 0');
  } else {
    builder.whereIn(`${alias}.submission_id`, readable.map((row) => row.submission_id));
  }
}

export async function readableServiceRequestIds(
  trx: Knex | Knex.Transaction,
  scope: ServiceRequestReadScope,
  ids: readonly string[]
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const query = tenantDb(trx, scope.tenant).table('service_request_submissions as submission');
  query.whereIn('submission.submission_id', [...ids]);
  await narrowServiceRequestQueryToReadable(trx, scope, query, 'submission');
  const rows = (await query.select('submission.submission_id')) as Array<{ submission_id: string }>;
  return new Set(rows.map((row) => row.submission_id));
}
