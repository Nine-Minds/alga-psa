import { getTenantTableScope, type tenantDb } from '@alga-psa/db';
import './unregisteredTables';

type Own = Pick<ReturnType<typeof tenantDb>, 'table' | 'parentScopedTable'>;

/** Tax holidays, thresholds and combined rates have no tenant column: the tenant is the rate's. */
export const isParentScoped = (table: string): boolean => getTenantTableScope(table)?.scope === 'tenantViaParent';

/** A tenant's rows of any table the workspace catalog maps. */
export const ownRows = (own: Own, table: string) =>
  isParentScoped(table) ? own.parentScopedTable(table) : own.table(table);
