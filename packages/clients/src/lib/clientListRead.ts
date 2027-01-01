/**
 * Which clients a list holds and in what order. The list and its export both read through this file. Not a server
 * action: the caller passes the user, and the background worker loads it too.
 */
import type { Knex } from 'knex';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { tenantDb } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { applyClientListIndexedSearchFilter } from './listSearchSql';

export interface ClientListFilters {
  includeInactive?: boolean;
  statusFilter?: 'all' | 'active' | 'inactive';
  searchTerm?: string;
  clientTypeFilter?: 'all' | 'company' | 'individual';
  lifecycleFilter?: string;
  selectedTags?: string[];
}

export function buildDefaultClientLocationSubquery(trx: Knex.Transaction, tenant: string): Knex.QueryBuilder {
  return tenantDb(trx, tenant).table('client_locations')
    .select(
      'tenant',
      'client_id',
      'phone',
      'phone_extension',
      'country_code',
      'email',
      'address_line1',
      'address_line2',
      'city',
      'state_province',
      'postal_code',
      'country_name'
    )
    .select(
      trx.raw(`
        ROW_NUMBER() OVER (
          PARTITION BY tenant, client_id
          ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, location_id
        ) as rn
      `)
    )
    .where({ is_default: true })
    .as('cl');
}

/**
 * The filtered clients (`c`) the reader may see, joined to their default location (`cl`) and account manager (`u`).
 * `searchPermissions` names the record kinds the search may match through. In an object, because awaiting a query
 * builder runs it.
 */
export async function clientListQuery(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  { includeInactive = true, statusFilter, searchTerm, clientTypeFilter = 'all', lifecycleFilter = 'all', selectedTags }: ClientListFilters,
  searchPermissions: string[],
): Promise<{ query: Knex.QueryBuilder }> {
  const scopedDb = tenantDb(trx, tenant);
  let baseQuery = scopedDb.table('clients as c');
  // Bundle client scope: part of the query, so the count and the page agree.
  (await (await createClientScopeContext(trx, tenant, user)).narrowing('client', 'c')).apply(baseQuery);
  scopedDb.tenantJoin(baseQuery, 'users as u', 'c.account_manager_id', 'u.user_id', { type: 'left' });
  scopedDb.tenantJoinSubquery(baseQuery, buildDefaultClientLocationSubquery(trx, tenant), 'c.client_id', 'cl.client_id', {
    type: 'left',
    rootTenantColumn: 'c.tenant',
    joinedTenantColumn: 'cl.tenant',
    on(join) {
      join.andOn('cl.rn', '=', trx.raw('1'));
    },
  });

  if (statusFilter === 'active') {
    baseQuery = baseQuery.andWhere('c.is_inactive', false);
  } else if (statusFilter === 'inactive') {
    baseQuery = baseQuery.andWhere('c.is_inactive', true);
  } else if (!statusFilter && !includeInactive) {
    baseQuery = baseQuery.andWhere('c.is_inactive', false);
  }

  // Apply filters
  baseQuery = applyClientListIndexedSearchFilter(trx, baseQuery, tenant, user, searchTerm, searchPermissions);

  if (clientTypeFilter !== 'all') {
    baseQuery = baseQuery.where('c.client_type', clientTypeFilter);
  }

  if (lifecycleFilter !== 'all') {
    baseQuery = baseQuery.where('c.lifecycle_status', lifecycleFilter);
  }

  // Apply tag filter using new tag structure
  if (selectedTags && selectedTags.length > 0) {
    const tagSubquery = scopedDb.table('tag_mappings as tm')
      .select('tm.tagged_id');
    scopedDb.tenantJoin(tagSubquery, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');
    tagSubquery
      .where('tm.tagged_type', 'client')
      .whereIn('td.tag_text', selectedTags);
    baseQuery = baseQuery.whereIn('c.client_id', tagSubquery);
  }

  return { query: baseQuery };
}

/** An output column cannot be sorted through LOWER(), so the select and the sort both spell the name out. */
export const ACCOUNT_MANAGER_NAME_SQL =
  "CASE WHEN u.first_name IS NOT NULL AND u.last_name IS NOT NULL THEN CONCAT(u.first_name, ' ', u.last_name) ELSE NULL END";

export function applyClientListSort(query: Knex.QueryBuilder, sortBy: string | undefined, sortDirection: string): Knex.QueryBuilder {
  if (sortBy) {
    // Map frontend column names to database column names
    const sortColumnMap: Record<string, string> = {
      'client_name': 'c.client_name',
      'client_type': 'c.client_type',
      'phone_no': 'cl.phone',
      'address': 'cl.address_line1',
      'account_manager_full_name': ACCOUNT_MANAGER_NAME_SQL,
      'url': 'c.url',
      'created_at': 'c.created_at'
    };

    const sortColumn = sortColumnMap[sortBy] || 'c.client_name';
    // Validate sortDirection to prevent SQL injection
    const validSortDirection = sortDirection === 'desc' ? 'desc' : 'asc';

    // Use case-insensitive sorting with LOWER() function
    // This is compatible with both PostgreSQL and Citus distributed tables
    const textColumns = ['client_name', 'client_type', 'address', 'account_manager_full_name', 'url'];
    if (textColumns.includes(sortBy)) {
      // Using LOWER() is Citus-compatible and provides case-insensitive sorting
      return query.orderByRaw(`LOWER(${sortColumn}) ${validSortDirection}`);
    } else {
      // Non-text columns use standard ordering (including created_at which is a timestamp)
      return query.orderBy(sortColumn, validSortDirection);
    }
  }
  // Default case-insensitive sorting by client name
  return query.orderByRaw('LOWER(c.client_name) asc');
}
