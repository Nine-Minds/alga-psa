import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb, type TenantScopedQuery } from '@alga-psa/db';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  compileResourceReadAuthorizationSql,
  compileTenantScopedResourceReadAuthorizationSql,
  createAuthorizationKernel,
  type AuthorizationSubject,
  type BundleNarrowingRule,
  type RelationshipRule,
  type RelationshipSqlCompileResult,
} from './kernel';
import { resolveBundleNarrowingRulesForEvaluation } from './bundles/service';
import { resolveAuthorizationSubject } from './subject/resolver';
import type { ContactVisibilityContext } from './portal/visibility';
import { projectReadableRecord } from './recordProjection';
import { resolveClientVisibility, toTicketAuthorizationRecord } from './ticketRecordAuthorization';
import { createTicketRelationshipSqlAdapter } from './clientScopeSqlAdapters';
import { builtinClosedFields } from './kernel/builtinRuleResolvers';

/**
 * Ticket read narrowing for lookups and searches that live below the tickets package
 * (scheduling's work item search and ticket lookup cannot import `@alga-psa/tickets`).
 *
 * It is the same policy `optimizedTicketActions` applies to the ticket list: the SQL
 * compiler narrows the query so counts and pages are already in scope; a policy the
 * compiler cannot express (field redactions, unsupported constraints) is decided per
 * row by the kernel, and the readable ids then narrow the query. Rows are never
 * filtered after pagination.
 *
 * Neutral for an unrestricted reader: no rules and no contact visibility compile to no
 * predicate, so the query is unchanged and nothing extra is executed.
 */

// LEVERAGE: pattern ticket-authorization-context — third copy of the subject + rules + kernel assembly
// (optimizedTicketActions.ts, ticketRecordAuthorization.ts); one shared builder would absorb all three.
export interface TicketReadScope {
  tenant: string;
  subject: AuthorizationSubject;
  rules: BundleNarrowingRule[];
  contactVisibility: ContactVisibilityContext | null | undefined;
  selectedBoardIds: string[] | undefined;
  requestCache: RequestLocalAuthorizationCache;
}

export async function createTicketReadScope(
  trx: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  /** Share one cache across the request so the tenant fast-path probe runs once. */
  requestCache: RequestLocalAuthorizationCache = new RequestLocalAuthorizationCache()
): Promise<TicketReadScope> {
  const subject = await resolveAuthorizationSubject(trx, { tenant, user, requestCache });
  const contactVisibility = await resolveClientVisibility(trx, tenant, user);
  const selectedBoardIds = contactVisibility === null ? [] : contactVisibility?.visibleBoardIds ?? undefined;
  const rules = await resolveBundleNarrowingRulesForEvaluation(trx, {
    subject,
    resource: { type: 'ticket', action: 'read' },
    selectedBoardIds,
    contactVisibility,
    requestCache,
    knex: trx,
  });
  return { tenant, subject, rules, contactVisibility, selectedBoardIds, requestCache };
}

export interface CompileTicketReadSqlInput {
  subject: AuthorizationSubject;
  bundleRules: readonly BundleNarrowingRule[];
  builtinRules: readonly RelationshipRule[];
  selectedBoardIds?: string[];
  contactVisibility?: ContactVisibilityContext | null;
  alias?: string;
  /** Additional builtin field redactions resolved by a caller's kernel, if any. */
  builtinRedactedFields?: readonly string[];
}

/**
 * True when any bundle rule or builtin resolver carries field redactions for
 * ticket reads. SQL narrowing does not emit per-row redaction metadata, so
 * redacting policies must take the per-row kernel/projector path.
 */
export function hasTicketReadFieldRedactions(
  bundleRules: readonly BundleNarrowingRule[],
  subject: AuthorizationSubject,
  builtinRedactedFields: readonly string[] = []
): boolean {
  if (
    bundleRules.some(
      (rule) => (rule.redactedFields?.length ?? 0) > 0 || rule.constraintKey === 'hide_sensitive_fields'
    )
  ) {
    return true;
  }
  if (builtinRedactedFields.length > 0) {
    return true;
  }
  return builtinClosedFields({ subject, resource: { type: 'ticket', action: 'read' } }).length > 0;
}

/**
 * Compiles ticket:read authorization onto a `TenantScopedQuery` via
 * `compileTenantScopedResourceReadAuthorizationSql` + `createTicketRelationshipSqlAdapter`.
 * Returns `{ supported: false }` when the policy carries field redactions or
 * contains SQL-unsupported rules so callers fall back to the per-row kernel.
 */
export function compileTicketReadAuthorizationSql(
  query: TenantScopedQuery,
  input: CompileTicketReadSqlInput
): RelationshipSqlCompileResult {
  if (hasTicketReadFieldRedactions(input.bundleRules, input.subject, input.builtinRedactedFields)) {
    return { supported: false, reason: 'policy redacts fields' };
  }
  return compileTenantScopedResourceReadAuthorizationSql(query, {
    resourceType: 'ticket',
    action: 'read',
    builtinRules: [...input.builtinRules],
    bundleRules: [...input.bundleRules],
    ctx: {
      subject: input.subject,
      selectedBoardIds: input.selectedBoardIds,
      contactVisibility: input.contactVisibility,
      adapter: createTicketRelationshipSqlAdapter(input.alias ?? 't'),
    },
  });
}

/**
 * Shared read-scope builder for ticket lists, lookups, searches, and bundle views.
 * Probes SQL representability on a throwaway query and returns either an applier
 * function `(query, alias?) => void` or `null` when the policy is unsupported in
 * SQL or carries field redactions (in which case callers evaluate rows with the kernel).
 */
export function buildTicketReadSqlNarrower(
  conn: Knex | Knex.Transaction,
  input: CompileTicketReadSqlInput
): ((query: TenantScopedQuery, alias?: string) => void) | null {
  if (hasTicketReadFieldRedactions(input.bundleRules, input.subject, input.builtinRedactedFields)) {
    return null;
  }
  const defaultAlias = input.alias ?? 't';
  const probe = tenantDb(conn, input.subject.tenant).scoped(`tickets as ${defaultAlias}`);
  if (!compileTicketReadAuthorizationSql(probe, { ...input, alias: defaultAlias }).supported) {
    return null;
  }
  return (query: TenantScopedQuery, queryAlias = defaultAlias) => {
    compileTicketReadAuthorizationSql(query, { ...input, alias: queryAlias });
  };
}

function compileTicketReadSql(
  builder: Knex.QueryBuilder,
  scope: TicketReadScope,
  alias: string
): RelationshipSqlCompileResult {
  // SQL narrowing has no per-row redaction metadata; a redacting policy takes the kernel path.
  if (hasTicketReadFieldRedactions(scope.rules, scope.subject)) {
    return { supported: false, reason: 'policy redacts fields' };
  }
  const builtinRules: RelationshipRule[] =
    scope.contactVisibility === undefined ? [] : [{ template: 'contact_visibility' }];
  return compileResourceReadAuthorizationSql(builder, {
    resourceType: 'ticket',
    action: 'read',
    builtinRules,
    bundleRules: scope.rules,
    ctx: {
      subject: scope.subject,
      selectedBoardIds: scope.selectedBoardIds,
      contactVisibility: scope.contactVisibility,
      adapter: createTicketRelationshipSqlAdapter(alias),
    },
  });
}

/** Per-row kernel decisions for ticket rows (must carry the authorization columns); the readable ones, projected. */
async function readableTicketRows<T extends Record<string, any>>(
  trx: Knex | Knex.Transaction,
  scope: TicketReadScope,
  rows: T[]
): Promise<T[]> {
  const kernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({
      relationshipRules: scope.contactVisibility === undefined ? [] : [{ template: 'contact_visibility' }],
    }),
    bundleProvider: new BundleAuthorizationKernelProvider({ resolveRules: async () => scope.rules }),
    rbacEvaluator: async () => true,
  });
  const decisions = await Promise.all(
    rows.map((row) =>
      row.ticket_id
        ? kernel.authorizeResource({
            subject: scope.subject,
            resource: { type: 'ticket', action: 'read', id: row.ticket_id },
            record: toTicketAuthorizationRecord(row),
            selectedBoardIds: scope.selectedBoardIds,
            contactVisibility: scope.contactVisibility,
            requestCache: scope.requestCache,
            knex: trx,
          })
        : Promise.resolve({ allowed: false, redactedFields: [] as string[] })
    )
  );
  return rows.flatMap((row, index) => {
    const decision = decisions[index];
    if (!decision?.allowed) return [];
    const projected = projectReadableRecord('ticket', row, decision.redactedFields ?? []);
    return projected ? [row] : [];
  });
}

/**
 * Narrow `builder` (a tenant-scoped query over `tickets as <alias>`) to the tickets the reader may read.
 * Applied before count and pagination. Only an inexpressible policy takes the per-row path, and that path decides
 * ONLY the caller's own candidate rows: the caller's query (filters and joins as built so far) with limit, offset,
 * order and select cleared. The readable ids then narrow the original query, so counts and pages stay correct.
 */
export async function narrowTicketQueryToReadable(
  trx: Knex | Knex.Transaction,
  scope: TicketReadScope,
  builder: Knex.QueryBuilder,
  alias = 't'
): Promise<void> {
  const probe = tenantDb(trx, scope.tenant).scoped(`tickets as ${alias}`);
  if (compileTicketReadSql(probe.builder, scope, alias).supported) {
    compileTicketReadSql(builder, scope, alias);
    return;
  }

  const candidates = (await builder
    .clone()
    .clearSelect()
    .clearOrder()
    .clear('limit')
    .clear('offset')
    .distinctOn(`${alias}.ticket_id`)
    .select(
      `${alias}.ticket_id`,
      `${alias}.assigned_to`,
      `${alias}.entered_by`,
      `${alias}.client_id`,
      `${alias}.board_id`,
      `${alias}.assigned_team_id`,
      `${alias}.contact_name_id`,
      `${alias}.billing_profile_id`,
      `${alias}.attributes`
    )) as Array<Record<string, any>>;
  const readable = await readableTicketRows(trx, scope, candidates);
  if (readable.length === 0) builder.whereRaw('1 = 0');
  else builder.whereIn(`${alias}.ticket_id`, readable.map((row) => row.ticket_id));
}

/** The subset of `ticketIds` the reader may read. One narrowed query; empty input costs nothing. */
export async function readableTicketIds(
  trx: Knex | Knex.Transaction,
  scope: TicketReadScope,
  ticketIds: readonly string[]
): Promise<Set<string>> {
  if (ticketIds.length === 0) return new Set();
  const query = tenantDb(trx, scope.tenant).scoped('tickets as t');
  query.builder.whereIn('t.ticket_id', [...ticketIds]);
  await narrowTicketQueryToReadable(trx, scope, query.builder, 't');
  const rows = (await query.builder.select('t.ticket_id')) as Array<{ ticket_id: string }>;
  return new Set(rows.map((row) => row.ticket_id));
}
