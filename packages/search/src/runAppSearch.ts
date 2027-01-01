import type { Knex } from 'knex';

import type { IUserWithRoles } from '@alga-psa/types';
import { SEARCH_OBJECT_TYPES, type SearchObjectType } from '@alga-psa/types';

import { resolveReadableScope } from '@alga-psa/authorization/subject';
import { RequestLocalAuthorizationCache, type AuthorizationRequestCache } from '@alga-psa/authorization/kernel';

import { registeredObjectTypes } from './index';
import {
  resolveSearchAclPrincipal,
  prepareSearchVisibility,
  prepareSearchServiceRequests,
  verifyResultVisibility,
  SEARCH_TYPE_RESOURCE,
  type ClientAccess,
  type SearchAclPrincipal,
} from './acl';
import {
  encodeSearchCursor,
  decodeSearchCursor,
  runSearchPage,
  runSearchQuery,
  type SearchIndexHit,
  type SearchQueryOptions,
} from './query';
import {
  searchAppResultSchema,
  type SearchAppInput,
  type SearchAppResult,
  type SearchResultRow,
} from './actions/searchActionShared';

const SEARCH_OBJECT_TYPE_SET = new Set<string>(SEARCH_OBJECT_TYPES);

// Coarse query-time gate: a type is queried only if the user holds at least
// one of these permissions. The precise per-row filter is the stored
// `required_permission` enforced by aclPredicateSql. Types whose rows can
// require different permissions (e.g. `status` spans ticket vs project
// statuses) list all of them so no class of user is wrongly excluded.
// LEVERAGE: friction search-permission-strings — hand-typed `resource:action` strings with no check
// against the RBAC permission catalog; `schedule:read` matched no role (the resource is
// `user_schedule`) and `time:read` matches none either (`time_entry`), so those types never return.
export const TYPE_REQUIRED_PERMISSION: Record<SearchObjectType, string | readonly string[]> = {
  client: 'client:read',
  contact: 'contact:read',
  user: 'user:read',
  ticket: 'ticket:read',
  ticket_comment: 'ticket:read',
  project: 'project:read',
  project_phase: 'project:read',
  project_task: 'project:read',
  project_task_comment: 'project:read',
  asset: 'asset:read',
  sales_order: 'sales_order:read',
  purchase_order: 'purchase_order:read',
  stock_unit: 'inventory:read',
  invoice: 'invoice:read',
  invoice_item: 'invoice:read',
  invoice_annotation: 'invoice:read',
  contract: 'contract:read',
  client_contract: 'contract:read',
  document: 'document:read',
  kb_article: 'kb:read',
  service_catalog: 'service_catalog:read',
  service_request_submission: 'service_request:read',
  service_request_definition: 'admin',
  workflow_task: 'workflow_task:read',
  interaction: 'interaction:read',
  schedule_entry: 'user_schedule:read',
  time_entry: 'time:read',
  board: 'ticket:read',
  category: 'ticket:read',
  tag: 'ticket:read',
  status: ['ticket:read', 'project:read'],
};

export function normalizeLimit(limit: number | undefined): number {
  const parsed = Number(limit ?? 30);
  if (!Number.isFinite(parsed)) {
    return 30;
  }
  return Math.max(1, Math.min(Math.floor(parsed), 100));
}

export function resolveAllowedTypes(inputTypes: SearchObjectType[] | undefined): SearchObjectType[] {
  const registered = registeredObjectTypes()
    .filter((type): type is SearchObjectType => SEARCH_OBJECT_TYPE_SET.has(type));
  if (!inputTypes || inputTypes.length === 0) {
    return registered;
  }

  const requested = new Set(inputTypes);
  return registered.filter((type) => requested.has(type));
}

export function filterTypesByPermission(
  types: SearchObjectType[],
  permissions: readonly string[],
): SearchObjectType[] {
  const permissionSet = new Set(permissions);
  return types.filter((type) => {
    const required = TYPE_REQUIRED_PERMISSION[type];
    const candidates = Array.isArray(required) ? required : [required];
    return candidates.some((permission) => permissionSet.has(permission));
  });
}

export function emptyGroups(): Record<SearchObjectType, number> {
  return Object.fromEntries(
    SEARCH_OBJECT_TYPES.map((type) => [type, 0]),
  ) as Record<SearchObjectType, number>;
}

/** Resources whose `read` rules bound the clients of the search types that belong to them (see SEARCH_TYPE_RESOURCE). */
export const SEARCH_CLIENT_RESOURCES = [...new Set(Object.values(SEARCH_TYPE_RESOURCE))];

/**
 * Single source of truth for which clients and boards a search principal may see.
 *
 * Client-portal users are scoped to their own client. An internal/MSP user is resolved through the
 * authorization subject resolver and their bundle rules: when those restrict clients they get
 * `{ mode: 'by_resource' }` with one client set per resource (each applies to its own search types only), when they restrict ticket boards they also get `boardIds`.
 * The SQL predicate and the per-row visibility verifier both consume this value, so the
 * restriction is enforced in both layers without an `isInternal` shortcut to audit.
 *
 * It carries client and board limits only. Relationship rules (`own`, `assigned`, `managed`,
 * `same_team`, ...) and contact visibility are not in it, so it is not sufficient to read ticket
 * rows: `prepareSearchVisibility` applies the ticket read policy.
 *
 * Unrestricted users stay on `{ mode: 'all' }`: in a tenant with no published bundle assignment the
 * cached tenant probe is the only query (no subject load, no rule load, no `clients` scan, no
 * UUID array bound into the search query).
 */
export async function resolveClientAccess(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  /** Shared with `resolveSearchAclPrincipal` so its cached tenant probe is reused, not repeated, for the origin-search check. */
  requestCache?: AuthorizationRequestCache,
): Promise<ClientAccess> {
  if (user.user_type === 'client') {
    return { mode: 'scoped', clientIds: user.clientId ? [user.clientId] : [] };
  }

  const scope = await resolveReadableScope(knex, {
    tenant,
    user,
    clientResources: SEARCH_CLIENT_RESOURCES,
    boardResource: 'ticket',
    requestCache,
  });
  const boards = scope.boardIds === null ? {} : { boardIds: scope.boardIds };
  const restricted = Object.entries(scope.clientIdsByResource)
    .filter((entry): entry is [string, string[]] => entry[1] !== null);
  return restricted.length === 0
    ? { mode: 'all', ...boards }
    : { mode: 'by_resource', clientIdsByResource: Object.fromEntries(restricted), ...boards };
}

/**
 * The search principal for `user`, with its client and board restriction resolved by
 * `resolveClientAccess`, for readers of `app_search_index` outside `runAppSearch` (smart search).
 *
 * Client and board limits are not sufficient to read ticket rows, and the query layer returns none
 * for this principal as is. A reader of tickets either goes through `runAppSearch`, or calls
 * `prepareSearchVisibility`, or admits ticket IDs through the ticket read policy itself.
 */
export async function resolveSearchPrincipal(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  requestedTypes: readonly SearchObjectType[] = [],
): Promise<SearchAclPrincipal> {
  const requestCache = new RequestLocalAuthorizationCache();
  const clientAccess = await resolveClientAccess(knex, tenant, user, requestCache);
  const principal = await resolveSearchAclPrincipal(knex, user, clientAccess, requestCache);
  if (requestedTypes.includes('service_request_submission')) {
    await prepareSearchServiceRequests(knex, principal, user, requestCache);
  }
  return principal;
}

export function toSearchResultRow(
  hit: SearchIndexHit,
): SearchResultRow {
  return {
    type: hit.type,
    id: hit.id,
    parentId: hit.parentId,
    title: hit.title,
    subtitle: hit.subtitle,
    snippet: hit.snippet,
    url: hit.url,
    score: hit.score,
    updatedAt: hit.updatedAt.toISOString(),
  };
}

/** The reader's translation for a title a field policy hides; asked for only when a page holds one. */
export type HiddenTitleLabel = () => Promise<string>;

/**
 * Core full-text search over `app_search_index`, shared by the in-app server
 * action (`searchAppAction`) and the public REST endpoint (`GET /api/v1/search`).
 *
 * It is intentionally free of transport concerns (no auth wrapper, no rate
 * limiting, no telemetry) so both callers enforce ACL/permission filtering
 * identically — keeping the security-critical logic single-sourced. Callers
 * are responsible for authentication, tenant context, and providing a
 * permissioned `user` (with roles) plus an explicit tenant `knex`.
 */
export async function runAppSearch(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  input: SearchAppInput,
  searchIndex?: SearchQueryOptions['searchIndex'],
  hiddenTitle?: HiddenTitleLabel,
): Promise<SearchAppResult> {
  return runSearch(knex, tenant, user, input, { searchIndex, includeSnippets: true }, hiddenTitle);
}

/** Typeahead shares admission/counts/cursors and omits snippet work in SQL. */
export async function runAppTypeahead(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  input: Pick<SearchAppInput, 'query' | 'types' | 'cursor'>,
  searchIndex?: SearchQueryOptions['searchIndex'],
  hiddenTitle?: HiddenTitleLabel,
): Promise<SearchAppResult> {
  return runSearch(knex, tenant, user, { ...input, limit: 5 }, { searchIndex, includeSnippets: false }, hiddenTitle);
}

async function runSearch(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  input: SearchAppInput,
  projection: Pick<SearchQueryOptions, 'searchIndex' | 'includeSnippets'>,
  hiddenTitle?: HiddenTitleLabel,
): Promise<SearchAppResult> {
  const limit = normalizeLimit(input.limit);
  const requestedTypes = resolveAllowedTypes(input.types);
  const rankingAsOf = decodeSearchCursor(input.cursor)?.rankingAsOf ?? new Date().toISOString();
  const requestCache = new RequestLocalAuthorizationCache();
  const clientAccess = await resolveClientAccess(knex, tenant, user, requestCache);
  const acl = await resolveSearchAclPrincipal(knex, user, clientAccess, requestCache);
  const allowedTypes = filterTypesByPermission(requestedTypes, acl.permissions);

  await prepareSearchVisibility(knex, acl, user, allowedTypes, requestCache);
  const options: SearchQueryOptions = {
    knex,
    tenant,
    query: input.query,
    allowedTypes,
    limit: limit + 1,
    cursor: input.cursor,
    sort: input.sort,
    ...projection,
    acl,
    rankingAsOf,
  };
  let hits: SearchIndexHit[];
  let typeCounts: Record<SearchObjectType, number>;
  const fallback = allowedTypes.filter(type => acl.fallbackTypes?.includes(type));
  if (fallback.length === 0) {
    ({ hits, countsByType: typeCounts } = await runSearchPage(options));
  } else {
    // Source verifiers that cannot compile must decide the complete match set before
    // visible slots, counts and cursor boundaries are computed. Keep the redacted
    // searchIndex and fixed ranking timestamp on every batch.
    const compiledTypes = allowedTypes.filter(type => !fallback.includes(type));
    const compiled = compiledTypes.length > 0
      ? await runSearchPage({ ...options, allowedTypes: compiledTypes })
      : { hits: [], countsByType: {} as Record<SearchObjectType, number> };
    const admitted: SearchIndexHit[] = [];
    let cursor: string | undefined;
    for (;;) {
      const batch = await runSearchQuery({ ...options, allowedTypes: fallback, limit: 100, cursor });
      admitted.push(...await verifyResultVisibility(knex, acl, batch));
      if (batch.length < 100) break;
      cursor = encodeSearchCursor(batch[batch.length - 1], rankingAsOf);
    }
    typeCounts = { ...compiled.countsByType };
    for (const hit of admitted) typeCounts[hit.type] = (typeCounts[hit.type] ?? 0) + 1;
    const boundary = decodeSearchCursor(input.cursor);
    const fallbackPage = admitted.filter(hit => !boundary || (input.sort === 'recent'
      ? hit.updatedAt.toISOString() < boundary.updatedAt || (hit.updatedAt.toISOString() === boundary.updatedAt && hit.id > boundary.objectId)
      : hit.score < boundary.score || (hit.score === boundary.score && (hit.updatedAt.toISOString() < boundary.updatedAt || (hit.updatedAt.toISOString() === boundary.updatedAt && hit.id > boundary.objectId)))));
    hits = [...compiled.hits, ...fallbackPage].sort((left, right) =>
      (input.sort === 'recent' ? 0 : right.score - left.score)
      || right.updatedAt.getTime() - left.updatedAt.getTime()
      || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    ).slice(0, limit + 1);
  }
  const visibleHits = hits;
  let pageHits = visibleHits.slice(0, limit);
  if (hiddenTitle && pageHits.some(hit => hit.titleHidden)) {
    const title = await hiddenTitle();
    pageHits = pageHits.map(hit => hit.titleHidden ? { ...hit, title } : hit);
  }
  const groups = emptyGroups();
  for (const [type, count] of Object.entries(typeCounts) as Array<[SearchObjectType, number]>) {
    groups[type] = count;
  }
  const totalCount = Object.values(typeCounts).reduce((sum, value) => sum + value, 0);

  const lastHit = pageHits[pageHits.length - 1];
  const result: SearchAppResult = {
    results: pageHits.map(toSearchResultRow),
    groups,
    totalCount,
    nextCursor: visibleHits.length > limit && lastHit ? encodeSearchCursor(lastHit, rankingAsOf) : undefined,
  };

  return searchAppResultSchema.parse(result) as SearchAppResult;
}
