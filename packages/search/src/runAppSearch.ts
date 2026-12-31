import type { Knex } from 'knex';

import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { isClientUserType, SEARCH_OBJECT_TYPES, type IUserWithRoles, type SearchObjectType } from '@alga-psa/types';

import { resolveReadableScope } from '@alga-psa/authorization/subject';
import { RequestLocalAuthorizationCache, type AuthorizationRequestCache } from '@alga-psa/authorization/kernel';

import { registeredObjectTypes } from './index';
import {
  attachResolvedPolicySubject,
  clientIdsForObjectType,
  resolveSearchAclPrincipal,
  prepareSearchVisibility,
  prepareSearchServiceRequests,
  verifyResultVisibility,
  type ClientAccess,
  type SearchAclPrincipal,
} from './acl';
import { buildAuthorizedSearchIndex } from './authorizedRelation';
import {
  SEARCH_CLIENT_RESOURCES,
  SEARCH_TYPE_POLICY,
  SEARCH_TYPE_RESOURCE,
  TYPE_REQUIRED_PERMISSION,
  getSearchTypePolicy,
} from './policy';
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

export {
  SEARCH_CLIENT_RESOURCES,
  SEARCH_TYPE_POLICY,
  SEARCH_TYPE_RESOURCE,
  TYPE_REQUIRED_PERMISSION,
} from './policy';

const SEARCH_OBJECT_TYPE_SET = new Set<string>(SEARCH_OBJECT_TYPES);

export type SearchAuthUser = IUserWithRoles & {
  apiKeyId?: string | null;
  api_key_id?: string | null;
  seat_reader?: boolean | null;
};

/**
 * Full authenticated search caller context.
 *
 * - Session callers pass `user` (or `{ user }`).
 * - REST API callers pass `{ user, apiKeyId, viaPrincipalUserId }` from `AuthenticatedApiContext`.
 */
export interface SearchPrincipalContext {
  user: SearchAuthUser;
  apiKeyId?: string | null;
  viaPrincipalUserId?: string | null;
  viaPrincipalUser?: SearchAuthUser | null;
}

export type SearchPrincipalInput = SearchAuthUser | SearchPrincipalContext;

function isSearchPrincipalContext(input: SearchPrincipalInput): input is SearchPrincipalContext {
  return Boolean(input && typeof input === 'object' && 'user' in input && input.user !== undefined);
}

function stampApiKey(user: SearchAuthUser, apiKeyId: string | null | undefined): SearchAuthUser {
  const effectiveKeyId = apiKeyId ?? user.apiKeyId ?? user.api_key_id ?? null;
  if (!effectiveKeyId) return user;
  if (user.apiKeyId === effectiveKeyId && user.api_key_id === effectiveKeyId) return user;
  return {
    ...user,
    apiKeyId: effectiveKeyId,
    api_key_id: effectiveKeyId,
  };
}

function normalizePrincipalContext(input: SearchPrincipalInput): {
  effectiveUser: SearchAuthUser;
  apiKeyId: string | null;
  viaPrincipalUserId: string | null;
  viaPrincipalUser: SearchAuthUser | null;
} {
  if (isSearchPrincipalContext(input)) {
    const apiKeyId = input.apiKeyId ?? input.user.apiKeyId ?? input.user.api_key_id ?? null;
    const viaPrincipalUserId = input.viaPrincipalUserId ?? null;
    // For act-as, apiKeyId belongs to the acting service principal; for direct keys, it belongs to effectiveUser.
    const effectiveUser = viaPrincipalUserId ? input.user : stampApiKey(input.user, apiKeyId);
    const viaPrincipalUser = input.viaPrincipalUser ? stampApiKey(input.viaPrincipalUser, apiKeyId) : null;
    return { effectiveUser, apiKeyId, viaPrincipalUserId, viaPrincipalUser };
  }

  const apiKeyId = input.apiKeyId ?? input.api_key_id ?? null;
  return {
    effectiveUser: stampApiKey(input, apiKeyId),
    apiKeyId,
    viaPrincipalUserId: null,
    viaPrincipalUser: null,
  };
}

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
    if (!required) return false;
    const candidates = Array.isArray(required) ? required : [required];
    return candidates.some((permission) => permissionSet.has(permission));
  });
}

/**
 * Filter candidate search object types through the registry's permission gate, client-portal
 * eligibility, fail-closed scope fault / denied access, closed-baseline resource denials, and
 * empty board restrictions.
 */
export function filterSearchableTypes(
  types: SearchObjectType[],
  acl: SearchAclPrincipal,
): SearchObjectType[] {
  if (acl.scopeFault || acl.clientAccess?.mode === 'denied') {
    return [];
  }

  const permissionAllowed = filterTypesByPermission(types, acl.permissions);
  return permissionAllowed.filter((type) => {
    const policy = getSearchTypePolicy(type);
    if (!policy) return false;

    if (acl.isInternal === false && !policy.portal.allowed) {
      return false;
    }

    const clientIds = clientIdsForObjectType(acl.clientAccess, type);
    if (clientIds !== null && clientIds.length === 0) {
      return false;
    }

    if (
      (type === 'ticket' || type === 'ticket_comment')
      && acl.clientAccess?.boardIds !== undefined
      && acl.clientAccess.boardIds.length === 0
    ) {
      return false;
    }

    return true;
  });
}

export function emptyGroups(): Record<SearchObjectType, number> {
  return Object.fromEntries(
    SEARCH_OBJECT_TYPES.map((type) => [type, 0]),
  ) as Record<SearchObjectType, number>;
}

function intersectIds(a: readonly string[], b: readonly string[]): string[] {
  const bSet = new Set(b);
  return [...new Set(a.filter((id) => bSet.has(id)))].sort();
}

function clientIdsForResourceFromAccess(access: ClientAccess, resource: string): readonly string[] | null {
  if (access.mode === 'denied') return [];
  if (access.mode === 'all') return null;
  if (access.mode === 'scoped') return access.clientIds;
  if (Object.hasOwn(access.clientIdsByResource, resource)) {
    return access.clientIdsByResource[resource];
  }
  return access.closedBaseline ? [] : null;
}

/**
 * Intersect two `ClientAccess` values so neither subject can widen the other (used for REST act-as).
 */
export function intersectClientAccess(a: ClientAccess, b: ClientAccess): ClientAccess {
  if (a.mode === 'denied' || b.mode === 'denied') {
    return { mode: 'denied' };
  }

  let boardIds: string[] | undefined;
  if (a.boardIds !== undefined && b.boardIds !== undefined) {
    boardIds = intersectIds(a.boardIds, b.boardIds);
  } else if (a.boardIds !== undefined) {
    boardIds = [...a.boardIds];
  } else if (b.boardIds !== undefined) {
    boardIds = [...b.boardIds];
  }
  const boards = boardIds === undefined ? {} : { boardIds };

  if (a.mode === 'all' && b.mode === 'all') {
    return { mode: 'all', ...boards };
  }
  if (a.mode === 'all') {
    return { ...b, ...boards };
  }
  if (b.mode === 'all') {
    return { ...a, ...boards };
  }
  if (a.mode === 'scoped' && b.mode === 'scoped') {
    return { mode: 'scoped', clientIds: intersectIds(a.clientIds, b.clientIds), ...boards };
  }

  const closedBaseline =
    (a.mode === 'by_resource' && Boolean(a.closedBaseline))
    || (b.mode === 'by_resource' && Boolean(b.closedBaseline));

  const clientIdsByResource: Record<string, string[] | null> = {};
  for (const resource of SEARCH_CLIENT_RESOURCES) {
    const idsA = clientIdsForResourceFromAccess(a, resource);
    const idsB = clientIdsForResourceFromAccess(b, resource);
    if (idsA === null && idsB === null) {
      if (closedBaseline) {
        clientIdsByResource[resource] = null;
      }
      continue;
    }
    if (idsA === null) {
      clientIdsByResource[resource] = [...idsB!];
    } else if (idsB === null) {
      clientIdsByResource[resource] = [...idsA];
    } else {
      clientIdsByResource[resource] = intersectIds(idsA, idsB);
    }
  }

  return {
    mode: 'by_resource',
    clientIdsByResource,
    ...(closedBaseline ? { closedBaseline: true } : {}),
    ...boards,
  };
}

/**
 * Policy lookups that threw while a request's principal was resolved. The principal is
 * already fail-closed; a search also reports the fault instead of an empty result set.
 */
const resolutionFaults = new WeakMap<AuthorizationRequestCache, unknown>();

function failClosedPrincipal(user: Pick<IUserWithRoles, 'user_id' | 'tenant' | 'user_type'>): SearchAclPrincipal {
  return {
    userId: user.user_id,
    tenant: user.tenant,
    permissions: [],
    roles: [],
    isInternal: !isClientUserType(user.user_type),
    canSearchTicketOrigins: false,
    clientAccess: { mode: 'denied' },
    policySubjects: [],
    scopeFault: true,
  };
}

/**
 * Single source of truth for which clients and boards a search principal may see.
 *
 * Client-portal users are scoped to their own client. An internal/MSP/service user is resolved
 * through the authorization subject resolver and their bundle rules (`resolveReadableScope`).
 * Any scope/rule-load failure fails closed (`{ mode: 'denied' }`) rather than falling back to
 * `{ mode: 'all' }`.
 *
 * It carries client and board limits only. Relationship rules (`own`, `assigned`, `managed`,
 * `same_team`, ...) and contact visibility are not in it, so it is not sufficient to read ticket
 * rows: `prepareSearchVisibility` applies the ticket read policy.
 *
 * Unrestricted users stay on `{ mode: 'all' }`: in a tenant with no published bundle assignment the
 * cached tenant probe is the only query (no subject load, no rule load, no `clients` scan).
 */
export async function resolveClientAccess(
  knex: Knex,
  tenant: string,
  user: SearchAuthUser,
  /** Shared with `resolveSearchAclPrincipal` so its cached tenant probe is reused, not repeated. */
  requestCache?: AuthorizationRequestCache,
): Promise<ClientAccess> {
  if (isClientUserType(user.user_type)) {
    const access: ClientAccess = { mode: 'scoped', clientIds: user.clientId ? [user.clientId] : [] };
    attachResolvedPolicySubject(access, { user, hasPolicyRules: true });
    return access;
  }

  try {
    const scope = await resolveReadableScope(knex, {
      tenant,
      user,
      clientResources: SEARCH_CLIENT_RESOURCES,
      boardResource: 'ticket',
      requestCache,
    });
    const boards = scope.boardIds === null ? {} : { boardIds: scope.boardIds };
    const closedBaseline = Boolean(scope.closedBaseline);
    const restricted = Object.entries(scope.clientIdsByResource)
      .filter((entry): entry is [string, string[]] => entry[1] !== null);

    const access: ClientAccess = closedBaseline
      ? {
          mode: 'by_resource',
          clientIdsByResource: Object.fromEntries(
            Object.entries(scope.clientIdsByResource).map(([resource, clientIds]) => [
              resource,
              clientIds === null ? null : [...clientIds],
            ]),
          ),
          closedBaseline: true,
          ...boards,
        }
      : restricted.length === 0
        ? { mode: 'all', ...boards }
        : {
            mode: 'by_resource',
            clientIdsByResource: Object.fromEntries(
              restricted.map(([resource, clientIds]) => [resource, [...clientIds]]),
            ),
            ...boards,
          };

    const hasPolicyRules =
      Boolean(scope.rules && scope.rules.length > 0)
      || closedBaseline
      || restricted.length > 0
      || scope.boardIds !== null;

    attachResolvedPolicySubject(access, {
      user,
      subject: scope.subject,
      rules: scope.rules ?? [],
      hasPolicyRules,
    });

    return access;
  } catch (error) {
    if (requestCache) resolutionFaults.set(requestCache, error);
    logger.warn('[SearchACL] Failed to resolve readable scope; failing closed', {
      tenant,
      userId: user.user_id,
      error: error instanceof Error ? error.message : String(error),
    });
    return { mode: 'denied' };
  }
}

async function loadActiveViaPrincipal(
  knex: Knex,
  tenant: string,
  viaPrincipalUserId: string,
  apiKeyId: string | null,
): Promise<SearchAuthUser | null> {
  const row = await tenantDb(knex, tenant)
    .table('users')
    .where({ user_id: viaPrincipalUserId, is_inactive: false })
    .first<SearchAuthUser>();
  if (!row) return null;
  return stampApiKey({ ...row, tenant }, apiKeyId);
}

async function resolveSingleSubjectPrincipal(
  knex: Knex,
  tenant: string,
  user: SearchAuthUser,
  requestCache: AuthorizationRequestCache,
): Promise<SearchAclPrincipal> {
  const clientAccess = await resolveClientAccess(knex, tenant, user, requestCache);
  if (clientAccess.mode === 'denied') {
    return failClosedPrincipal(user);
  }
  try {
    return await resolveSearchAclPrincipal(knex, user, clientAccess, requestCache);
  } catch (error) {
    resolutionFaults.set(requestCache, error);
    logger.warn('[SearchACL] Failed to resolve search ACL principal; failing closed', {
      tenant,
      userId: user.user_id,
      error: error instanceof Error ? error.message : String(error),
    });
    return failClosedPrincipal(user);
  }
}

function intersectSearchPrincipals(
  effective: SearchAclPrincipal,
  via: SearchAclPrincipal,
): SearchAclPrincipal {
  if (
    effective.scopeFault
    || via.scopeFault
    || effective.clientAccess.mode === 'denied'
    || via.clientAccess.mode === 'denied'
  ) {
    return {
      ...effective,
      permissions: [],
      roles: [],
      canSearchTicketOrigins: false,
      clientAccess: { mode: 'denied' },
      policySubjects: [],
      scopeFault: true,
    };
  }

  const viaPermSet = new Set(via.permissions);
  const permissions = effective.permissions.filter((p) => viaPermSet.has(p));

  const viaRoleSet = new Set(via.roles ?? []);
  const roles = (effective.roles ?? []).filter((r) => viaRoleSet.has(r));

  const clientAccess = intersectClientAccess(effective.clientAccess, via.clientAccess);

  // Choose the stricter audienceReader (null > seat > staff/undefined).
  let audienceReader = effective.audienceReader;
  if (
    effective.audienceReader === null
    || via.audienceReader === null
    || (effective.audienceReader?.kind === 'seat'
      && via.audienceReader?.kind === 'seat'
      && effective.audienceReader.clientId !== via.audienceReader.clientId)
  ) {
    audienceReader = null;
  } else if (via.audienceReader?.kind === 'seat') {
    audienceReader = via.audienceReader;
  }

  return {
    userId: effective.userId,
    tenant: effective.tenant,
    permissions,
    roles,
    isInternal: Boolean(effective.isInternal) && Boolean(via.isInternal),
    canSearchTicketOrigins: Boolean(effective.canSearchTicketOrigins) && Boolean(via.canSearchTicketOrigins),
    clientAccess,
    audienceReader,
    policySubjects: [...(effective.policySubjects ?? []), ...(via.policySubjects ?? [])],
  };
}

/**
 * The ONE shared search-principal builder used by every `app_search_index` consumer
 * (`runAppSearch`, `runAppTypeahead`, REST `ApiSearchController`, smart search, and the
 * chat search tool).
 *
 * Accepts either a plain `IUserWithRoles` or a full `SearchPrincipalContext` carrying `apiKeyId`
 * and `viaPrincipalUserId`. For act-as requests, intersects BOTH subjects' permissions, row
 * scopes, and canonical policy subjects. Fails closed on any scope or principal load fault.
 *
 * Client and board limits are not sufficient to read ticket rows, and the query layer returns none
 * for this principal as is. A reader of tickets either goes through `runAppSearch`, or calls
 * `prepareSearchVisibility`, or admits ticket IDs through the ticket read policy itself.
 */
export async function resolveSearchPrincipal(
  knex: Knex,
  tenant: string,
  userOrContext: SearchPrincipalInput,
  requestedTypes: readonly SearchObjectType[] = [],
  requestCache: AuthorizationRequestCache = new RequestLocalAuthorizationCache(),
): Promise<SearchAclPrincipal> {
  const principal = await resolveCombinedPrincipal(knex, tenant, userOrContext, requestCache);
  if (requestedTypes.includes('service_request_submission') && !principal.scopeFault) {
    const { effectiveUser } = normalizePrincipalContext(userOrContext);
    await prepareSearchServiceRequests(knex, principal, effectiveUser, requestCache);
  }
  return principal;
}

async function resolveCombinedPrincipal(
  knex: Knex,
  tenant: string,
  userOrContext: SearchPrincipalInput,
  requestCache: AuthorizationRequestCache,
): Promise<SearchAclPrincipal> {
  const { effectiveUser, apiKeyId, viaPrincipalUserId, viaPrincipalUser } =
    normalizePrincipalContext(userOrContext);

  const effectivePrincipal = await resolveSingleSubjectPrincipal(knex, tenant, effectiveUser, requestCache);
  if (!viaPrincipalUserId) {
    return effectivePrincipal;
  }

  try {
    const resolvedViaUser =
      viaPrincipalUser ?? (await loadActiveViaPrincipal(knex, tenant, viaPrincipalUserId, apiKeyId));
    if (!resolvedViaUser) {
      return failClosedPrincipal(effectiveUser);
    }

    const viaPrincipal = await resolveSingleSubjectPrincipal(knex, tenant, resolvedViaUser, requestCache);
    return intersectSearchPrincipals(effectivePrincipal, viaPrincipal);
  } catch (error) {
    resolutionFaults.set(requestCache, error);
    logger.warn('[SearchACL] Failed to resolve acting principal for search; failing closed', {
      tenant,
      userId: effectiveUser.user_id,
      viaPrincipalUserId,
      error: error instanceof Error ? error.message : String(error),
    });
    return failClosedPrincipal(effectiveUser);
  }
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
 * Core full-text search over `app_search_index`, shared by the in-app server action
 * (`searchAppAction`), the public REST endpoint (`GET /api/v1/search`), and chat search.
 *
 * Every decision is made before pages, counts and cursors are computed: the principal from
 * `resolveSearchPrincipal`, the authorized and redacted relation from
 * `buildAuthorizedSearchIndex`, and the source predicates from `prepareSearchVisibility`.
 * Types whose verifier cannot compile to SQL are scanned over the whole match set.
 */
export async function runAppSearch(
  knex: Knex,
  tenant: string,
  userOrContext: SearchPrincipalInput,
  input: SearchAppInput,
  searchIndex?: SearchQueryOptions['searchIndex'],
  hiddenTitle?: HiddenTitleLabel,
): Promise<SearchAppResult> {
  return runSearch(knex, tenant, userOrContext, input, { searchIndex, includeSnippets: true, mode: 'full' }, hiddenTitle);
}

/** Typeahead shares admission/counts/cursors and omits snippet work in SQL. */
export async function runAppTypeahead(
  knex: Knex,
  tenant: string,
  userOrContext: SearchPrincipalInput,
  input: Pick<SearchAppInput, 'query' | 'types' | 'cursor'>,
  searchIndex?: SearchQueryOptions['searchIndex'],
  hiddenTitle?: HiddenTitleLabel,
): Promise<SearchAppResult> {
  const page = await runSearch(
    knex, tenant, userOrContext, { ...input, limit: 5 },
    { searchIndex, includeSnippets: false, mode: 'typeahead' }, hiddenTitle,
  );
  return { ...page, results: page.results.map((result) => ({ ...result, snippet: undefined })) };
}

async function runSearch(
  knex: Knex,
  tenant: string,
  userOrContext: SearchPrincipalInput,
  input: SearchAppInput,
  projection: Pick<SearchQueryOptions, 'searchIndex' | 'includeSnippets'> & { mode: 'full' | 'typeahead' },
  hiddenTitle?: HiddenTitleLabel,
): Promise<SearchAppResult> {
  const limit = normalizeLimit(input.limit);
  const requestedTypes = resolveAllowedTypes(input.types);
  const rankingAsOf = decodeSearchCursor(input.cursor)?.rankingAsOf ?? new Date().toISOString();
  const requestCache = new RequestLocalAuthorizationCache();
  const acl = await resolveSearchPrincipal(knex, tenant, userOrContext, [], requestCache);
  if (resolutionFaults.has(requestCache)) throw resolutionFaults.get(requestCache);
  const permittedTypes = filterSearchableTypes(requestedTypes, acl);

  const authorized = await buildAuthorizedSearchIndex({
    knex,
    tenant,
    query: input.query,
    allowedTypes: permittedTypes,
    acl,
    baseSearchIndex: projection.searchIndex,
    mode: projection.mode,
    requestCache,
  });
  const allowedTypes = authorized.allowedTypes;
  const identity = acl.policySubjects?.[0]?.user ?? normalizePrincipalContext(userOrContext).effectiveUser;

  await prepareSearchVisibility(knex, acl, identity, allowedTypes, requestCache, authorized.decidedTypes);
  const options: SearchQueryOptions = {
    knex,
    tenant,
    query: input.query,
    allowedTypes,
    limit: limit + 1,
    cursor: input.cursor,
    sort: input.sort,
    includeSnippets: projection.includeSnippets,
    acl,
    searchIndex: authorized.searchIndex,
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
