import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { isMspPrincipalUserType } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import {
  RequestLocalAuthorizationCache,
  compileResourceReadAuthorizationSql,
  matchRulesForAction,
  type AuthorizationSubject,
  type BundleNarrowingRule,
  type RelationshipSqlAdapter,
} from './kernel/index';
import { probeTenantAuthorizationScope, resolveAuthorizationSubject } from './subject/index';
import { resolveBundleNarrowingRulesForEvaluation } from './bundles/service';
import { hasPermission } from './rbac';
import type { AuthorizationResourceType } from './bundles/catalog';
import {
  createClientRelationshipSqlAdapter,
  createContactRelationshipSqlAdapter,
} from './clientScopeSqlAdapters';

/**
 * Bundle client-scope narrowing for clients and contacts, compiled into the SQL
 * that produces the rows, so totals, counts and pagination come from the
 * narrowed query. Nothing here filters rows after the query.
 *
 * One context per request: the subject is resolved once (S2 resolver) and its
 * request cache is shared by every narrowing built from it.
 *
 * Fast path: the tenant probe runs first. A tenant with no published bundle
 * assignment has no rule that could narrow, so the subject is never resolved,
 * `apply` adds nothing and the query is exactly what it was before — the only
 * statement added is the one probe.
 */

type ClientScopeResource = Extract<AuthorizationResourceType, 'client' | 'contact'>;

// LEVERAGE: pattern resource-sql-narrowing — adapter + rule resolve + compile + fail-closed fallback is the same shape as
// applyTicketReadAuthorizationSql (and assetReadAuthorization); now living in @alga-psa/authorization and shared by
// packages/clients and packages/tickets, the next occurrence of the pattern is the ticket/asset twins — a generic
// per-resource "narrow this query" layer here would absorb all three.
const RESOURCES: Record<
  ClientScopeResource,
  { adapter: (alias: string) => RelationshipSqlAdapter; defaultAlias: string; clientRequired: boolean }
> = {
  client: { adapter: createClientRelationshipSqlAdapter, defaultAlias: 'clients', clientRequired: false },
  // A contact with no client belongs to no client in scope: hidden once any rule narrows.
  contact: { adapter: createContactRelationshipSqlAdapter, defaultAlias: 'contacts', clientRequired: true },
};

export interface ClientScopeNarrowing {
  /** True when at least one bundle rule narrows this resource for the subject. */
  readonly narrowed: boolean;
  /** AND the narrowing predicate onto `query`. A no-op when not narrowed. */
  apply<T extends Knex.QueryBuilder>(query: T): T;
}

export interface ClientScopeContext {
  narrowing(resource: ClientScopeResource, alias?: string): Promise<ClientScopeNarrowing>;
  /**
   * Whether the one row `id` is in scope: an existence query carrying the same
   * compiled predicate as the lists, so a detail read and a list never disagree.
   */
  permits(resource: ClientScopeResource, id: string): Promise<boolean>;
}

/** Rules that only redact fields never narrow rows; the SQL compiler does not model them. */
function rowNarrowingRule(rule: BundleNarrowingRule): BundleNarrowingRule {
  return rule.constraintKey === 'hide_sensitive_fields' ? { ...rule, constraintKey: null } : rule;
}

const UNNARROWED: ClientScopeNarrowing = Object.freeze({ narrowed: false, apply: <T>(query: T) => query });

/** No bundle can apply in this tenant: nothing narrows and every row is in scope. */
const UNNARROWED_CONTEXT: ClientScopeContext = Object.freeze({
  narrowing: async () => UNNARROWED,
  permits: async () => true,
});

export async function createClientScopeContext(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  requestCache: RequestLocalAuthorizationCache = new RequestLocalAuthorizationCache()
): Promise<ClientScopeContext> {
  // A probe that cannot be trusted reports the slow path, so this never skips rules a tenant has.
  const scope = await probeTenantAuthorizationScope(conn, tenant, requestCache);
  if (!scope.publishedAssignments) return UNNARROWED_CONTEXT;

  // A failed resolution propagates: a subject that cannot be resolved gets no rows.
  const subject: AuthorizationSubject = await resolveAuthorizationSubject(conn, { tenant, user, requestCache });

  // Rules are resolved once per resource per request.
  const rulesByResource = new Map<ClientScopeResource, Promise<BundleNarrowingRule[]>>();

  const context: ClientScopeContext = {
    async permits(resource, id) {
      const narrowing = await context.narrowing(resource, 'r');
      if (!narrowing.narrowed) return true;
      const table = resource === 'client' ? 'clients' : 'contacts';
      const idColumn = resource === 'client' ? 'r.client_id' : 'r.contact_name_id';
      const row = await narrowing.apply(tenantDb(conn, tenant).table(`${table} as r`).where(idColumn, id)).first(idColumn);
      return Boolean(row);
    },
    async narrowing(resource, alias) {
      const def = RESOURCES[resource];
      const columnAlias = alias ?? def.defaultAlias;
      let pending = rulesByResource.get(resource);
      if (!pending) {
        pending = resolveBundleNarrowingRulesForEvaluation(conn, {
          subject,
          resource: { type: resource, action: 'read' },
          requestCache,
          knex: conn,
        }).then((resolved) => resolved.map(rowNarrowingRule));
        rulesByResource.set(resource, pending);
      }
      const rules = await pending;
      const matching = matchRulesForAction(rules, resource, 'read');
      if (matching.length === 0) return UNNARROWED;

      const adapter = def.adapter(columnAlias);
      return {
        narrowed: true,
        apply(query) {
          query.andWhere(function narrowToScope(this: Knex.QueryBuilder) {
            const result = compileResourceReadAuthorizationSql(this, {
              resourceType: resource,
              action: 'read',
              builtinRules: [],
              bundleRules: rules,
              ctx: { subject, adapter },
            });
            if (!result.supported) {
              // A rule SQL cannot express must not widen the answer: no rows.
              this.whereRaw('1 = 0');
            }
            if (def.clientRequired && adapter.clientColumn) this.whereNotNull(adapter.clientColumn);
          });
          return query;
        },
      };
    },
  };
  return context;
}

/** A contact the caller did not load (e.g. the owner of an email it collided with), and the client it belongs to. */
export interface ContactRecordRef {
  contactNameId: string;
  clientId: string | null;
}

/**
 * May `user` read this contact and its client? The same answer the contact and client lists give:
 * an MSP principal (internal user or API service account) with contact read (and client read when the contact has a client) whose bundle
 * client scope includes both rows. Anything that cannot be decided answers false, so a caller
 * that names the record only on `true` never discloses a contact or client the user could not open.
 */
export async function permitsContactRecordRead(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  record: ContactRecordRef,
  scope?: ClientScopeContext
): Promise<boolean> {
  try {
    if (!isMspPrincipalUserType(user.user_type)) return false;
    const subject = { ...user, tenant: user.tenant ?? tenant };
    if (!(await hasPermission(subject, 'contact', 'read', conn))) return false;
    if (record.clientId && !(await hasPermission(subject, 'client', 'read', conn))) return false;
    const context = scope ?? (await createClientScopeContext(conn, tenant, user));
    if (record.clientId && !(await context.permits('client', record.clientId))) return false;
    return await context.permits('contact', record.contactNameId);
  } catch {
    return false;
  }
}
