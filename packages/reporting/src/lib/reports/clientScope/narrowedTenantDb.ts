import type { Knex } from 'knex';
import { tenantDb, type TenantDb } from '@alga-psa/db';
import type { AuthorizationRequestCache } from '@alga-psa/authorization/kernel';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';
import { resolveReportClientScope, type ReportDataResources } from './reportClientScope';
import { ClientScopeRefusedError } from './refusal';

export type ClientScopedTenantDb = TenantDb & { readonly clientScopeNarrowed: boolean };

/** Scope each table and subquery root of a hand-written report, even for an unrestricted viewer. */
export async function clientScopedTenantDb(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
  options: {
    reportId: string;
    dataResources: ReportDataResources;
    requestCache?: AuthorizationRequestCache;
  }
): Promise<ClientScopedTenantDb> {
  if (!options.dataResources) {
    throw new ClientScopeRefusedError({
      code: 'undeclared_table',
      reportId: options.reportId,
      reason: 'The report must declare its query roots',
    });
  }
  let scope;
  try {
    scope = await resolveReportClientScope(conn, { tenant, user, dataResources: options.dataResources, requestCache: options.requestCache });
  } catch (error) {
    if (error instanceof ClientScopeRefusedError) {
      throw new ClientScopeRefusedError({ ...error.refusal, reportId: options.reportId });
    }
    throw error;
  }
  const db = Object.assign(tenantDb(conn, tenant), { clientScopeNarrowed: scope.narrowed });
  if (typeof scope.narrowTable !== 'function') {
    if (!scope.narrowed) return db;
    throw new ClientScopeRefusedError({
      code: 'undeclared_table',
      reportId: options.reportId,
      reason: 'The resolved client scope cannot narrow query roots',
    });
  }
  const passthrough = Object.entries(options.dataResources)
    .filter(([, mapped]) => mapped.length === 0)
    .map(([table]) => table);

  const narrowRoot = <B extends Knex.QueryBuilder>(builder: B, tableExpression: string): B => {
    const result = scope.narrowTable(builder, tableExpression, passthrough);
    if (result.ok === false) throw new ClientScopeRefusedError({ ...result.refusal, reportId: options.reportId });
    return builder;
  };
  const refuseEscapeHatch = (name: string): never => {
    throw new ClientScopeRefusedError({
      code: 'not_client_attributable',
      reportId: options.reportId,
      reason: `${name} starts a query without a client-owned root, which cannot be limited to a set of clients`,
    });
  };

  return new Proxy(db, {
    get(target, property, receiver) {
      switch (property) {
        case 'table':
          return (tableExpression: string) => narrowRoot(target.table(tableExpression), tableExpression);
        case 'subquery':
          return (tableExpression: string) => narrowRoot(target.subquery(tableExpression), tableExpression);
        case 'unscoped':
        case 'scoped':
        case 'parentScopedTable':
        case 'insertParentScoped':
          return () => refuseEscapeHatch(String(property));
        default: {
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      }
    },
  });
}
