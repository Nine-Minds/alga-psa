import type { Knex } from 'knex';
import type { IDisplayTag } from '@alga-psa/types';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { getClientLogoUrlsBatch } from '@alga-psa/formatting/avatarUtils';
import { applyClientListIndexedSearchFilter } from './listSearchSql';

const CLIENT_PICKER_DEFAULT_PAGE_SIZE = 25;
const CLIENT_PICKER_MAX_PAGE_SIZE = 50;
/** Upper bound for `ids` lookups (hydrating selected values). */
const CLIENT_PICKER_MAX_LOOKUP_IDS = 100;

export interface PickerClient {
  client_id: string;
  client_name: string;
  client_type: 'company' | 'individual' | null;
  is_inactive: boolean;
  logoUrl: string | null;
  /**
   * Plain (non-billing) attributes a screen reads for the one client it picked, through an `ids`
   * lookup: the sales-order dialog takes its currency from the client, the new-opportunity dialog
   * its default type from the lifecycle. They saved a per-package by-id action each.
   */
  lifecycle_status: string | null;
  default_currency_code: string | null;
}

export interface SearchClientsForPickerParams {
  search?: string;
  /** Zero-based page index. */
  page?: number;
  /** Clamped server-side to CLIENT_PICKER_MAX_PAGE_SIZE. */
  pageSize?: number;
  status?: 'active' | 'inactive' | 'all';
  clientType?: 'company' | 'individual' | 'all';
  /** Tag texts; a client matches when it has any of them. */
  tags?: string[];
  /** Removed from results on the server (distinct from the UI's disabledClientIds). */
  excludeIds?: string[];
  /**
   * Lookup-by-id for hydrating selected values. When non-empty, paging, search and
   * filters (incl. excludeIds) are ignored. Tenant scoping still applies.
   */
  ids?: string[];
}

export interface SearchClientsForPickerResult {
  clients: PickerClient[];
  total: number;
}

/**
 * A picker row as the server actions return it: the model row plus the chip tags the viewer's
 * display rules allow. Attaching tags is the action's job — they are a presentation concern and
 * the tag loader lives above this model, which stays a pure query.
 */
export type PickerClientWithDisplayTags = PickerClient & { displayTags: IDisplayTag[] };

export interface TaggedSearchClientsForPickerResult {
  clients: PickerClientWithDisplayTags[];
  total: number;
}

/**
 * Client picker query. Does no auth: callers must have checked read access.
 * `user` is only used to scope the indexed search legs. The query runs in its own
 * transaction; logo URL resolution happens after it commits.
 */
export async function searchClientsForPicker(
  db: Knex,
  tenant: string,
  user: { user_id: string; user_type?: string; clientId?: string | null },
  params: SearchClientsForPickerParams = {},
  options: {
    /**
     * ANDs the caller's row restriction (e.g. a bundle client scope) onto the picker's `clients as c` query,
     * before the count and the page are taken, so `total` and paging come from the narrowed query.
     */
    narrowQuery?: (query: Knex.QueryBuilder) => void;
    /** Record authorization for callers whose policy cannot be expressed entirely in SQL. */
    filterClientIds?: (
      ids: string[], trx: Knex.Transaction, nameMatches?: ReadonlySet<string>,
    ) => Promise<ReadonlySet<string>>;
    /** Provide independently matched labels so authorization can discard matches on other fields. */
    includeNameMatches?: boolean;
    includeLogos?: boolean;
    requireClientName?: boolean;
    /** Restrict search to the picker label when other indexed fields may be redacted. */
    searchNameOnly?: boolean;
  } = {}
): Promise<SearchClientsForPickerResult> {
  const {
    search,
    status = 'active',
    clientType = 'all',
    tags,
    excludeIds,
    ids,
  } = params;
  const pageSize = Math.min(
    Math.max(Math.floor(params.pageSize ?? CLIENT_PICKER_DEFAULT_PAGE_SIZE), 1),
    CLIENT_PICKER_MAX_PAGE_SIZE
  );
  const page = Math.max(Math.floor(params.page ?? 0), 0);
  const isLookup = Array.isArray(ids) && ids.length > 0;

  const term = isLookup ? undefined : search?.trim();
  const nameSearchSql = "c.client_name ILIKE ? ESCAPE E'\\\\'";
  const nameSearchBindings = term ? [`%${term.replace(/[\\%_]/g, '\\$&')}%`] : [];

  const { rows, total } = await withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = tenantDb(trx, tenant);
    let query = scopedDb.table('clients as c');
    options.narrowQuery?.(query);
    if (options.requireClientName) query.whereRaw("c.client_name ~ '[^[:space:]]'");

    if (isLookup) {
      query = query.whereIn('c.client_id', ids.slice(0, CLIENT_PICKER_MAX_LOOKUP_IDS));
    } else {
      if (status === 'active') query = query.where('c.is_inactive', false);
      else if (status === 'inactive') query = query.where('c.is_inactive', true);

      if (clientType !== 'all') query = query.where('c.client_type', clientType);

      if (excludeIds && excludeIds.length > 0) query = query.whereNotIn('c.client_id', excludeIds);

      if (tags && tags.length > 0) {
        const tagSubquery = scopedDb.table('tag_mappings as tm').select('tm.tagged_id');
        scopedDb.tenantJoin(tagSubquery, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');
        tagSubquery.where('tm.tagged_type', 'client').whereIn('td.tag_text', tags);
        query = query.whereIn('c.client_id', tagSubquery);
      }

      // Only client:read content is searched (client rows, names, locations) — passing
      // just that permission keeps interaction/document index legs from matching.
      if (options.searchNameOnly) {
        if (term) query = query.whereRaw(nameSearchSql, nameSearchBindings);
      } else {
        query = applyClientListIndexedSearchFilter(trx, query, tenant, user, search, ['client:read']);
      }
    }

    const ordered = query.clone().orderByRaw('LOWER(c.client_name) asc').orderBy('c.client_id', 'asc');
    let rowsQuery = ordered.clone()
      .select('c.client_id', 'c.client_name', 'c.client_type', 'c.is_inactive', 'c.lifecycle_status', 'c.default_currency_code');
    let totalCount = 0;
    if (options.filterClientIds) {
      const matchesQuery = ordered.select('c.client_id');
      const includeNameMatches = Boolean(term && options.includeNameMatches);
      if (includeNameMatches) {
        matchesQuery.select(trx.raw(`${nameSearchSql} AS name_matches`, nameSearchBindings));
      }
      const matches: Array<{ client_id: string; name_matches?: boolean }> = await matchesQuery;
      const ids = matches.map(({ client_id }) => client_id);
      const nameMatches = includeNameMatches
        ? new Set(matches.filter(row => row.name_matches).map(row => row.client_id))
        : undefined;
      const allowed = await options.filterClientIds(ids, trx, nameMatches);
      const authorizedIds = ids.filter((id) => allowed.has(id));
      totalCount = authorizedIds.length;
      rowsQuery = rowsQuery.whereIn('c.client_id', isLookup
        ? authorizedIds
        : authorizedIds.slice(page * pageSize, (page + 1) * pageSize));
    } else if (!isLookup) {
      const countRow = await query.clone().count('c.client_id as count').first();
      totalCount = parseInt((countRow?.count as string | undefined) ?? '0', 10);
      rowsQuery = rowsQuery.limit(pageSize).offset(page * pageSize);
    }
    const found = await rowsQuery;
    return { rows: found, total: isLookup ? found.length : totalCount };
  });

  // Logos only for the rows on this page.
  const logoMap = options.includeLogos !== false && rows.length > 0
    ? await getClientLogoUrlsBatch(rows.map((r: { client_id: string }) => r.client_id), tenant)
    : new Map<string, string | null>();

  const clients: PickerClient[] = rows.map((r: any) => ({
    client_id: r.client_id,
    client_name: r.client_name,
    client_type: r.client_type ?? null,
    is_inactive: Boolean(r.is_inactive),
    logoUrl: logoMap.get(r.client_id) ?? null,
    lifecycle_status: r.lifecycle_status ?? null,
    default_currency_code: r.default_currency_code ?? null,
  }));

  return { clients, total };
}
