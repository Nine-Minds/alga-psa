import { isClientUserType, isMspPrincipalUserType, SEARCH_OBJECT_TYPES } from '@alga-psa/types';
import logger from '@alga-psa/core/logger';
import { canSearchTicketOrigins } from '@alga-psa/authorization/ticketSearchAuthorization';
import { tenantDb } from '@alga-psa/db';
import User from '@alga-psa/db/models/user';
import type { IDocument, IUser, IUserWithRoles } from '@alga-psa/types';
import { authorizeAndRedactDocuments } from '@alga-psa/shared/lib/documentAuthorization';
import type { Knex } from 'knex';
import {
  commentAudienceSql,
  commentAudienceVisibleSql,
  isCommentAudience,
  admitCommentAudienceReader,
} from '@alga-psa/shared/lib/commentAudience';
import { contentAudiencesVisibleTo, isContentAudienceVisible, type ContentAudienceReader } from '@alga-psa/shared/lib/contentAudience';

import type { AclMetadata, SearchObjectType } from '@alga-psa/types';
import {
  EXTERNAL_AUDIENCES,
  RequestLocalAuthorizationCache,
  bundleRulesRestrict,
  type AuthorizationRequestCache,
  type AuthorizationSubject,
  type BundleNarrowingRule,
} from '@alga-psa/authorization/kernel';
import { canReadKnowledgeBaseArticle } from '@alga-psa/authorization/knowledgeBaseReadAuthorization';
import { createTicketReadScope, readableTicketIds, type TicketReadScope } from '@alga-psa/authorization/ticketReadAuthorization';
import { createProjectActionDecider, type ProjectAuthorizationFields, type ProjectReadDecision } from '@alga-psa/authorization/projectReadAuthorization';
import {
  authorizeAssetsForAction,
  createAssetReadContext,
  createAssetReadContextWithRules,
  type AssetReadAuthorizationContext,
} from '@alga-psa/authorization/assetReadAuthorization';
import {
  createScheduleEntryReadScope,
  isScheduleEntryReadable,
  type ScheduleEntryReadScope,
} from '@alga-psa/authorization/scheduleEntryReadAuthorization';
import { projectReadableRecord } from '@alga-psa/authorization/recordProjection';

import {
  isClientScopedObjectType,
  resolveClientScopes,
  type ClientScopedObjectType,
} from './clientScope';
import {
  PORTAL_DISALLOWED_SEARCH_OBJECT_TYPES,
  SEARCH_TYPE_POLICY,
  SEARCH_TYPE_RESOURCE,
  STRICT_CLIENT_SCOPE_OBJECT_TYPES,
  getSearchTypePolicy,
} from './policy';

export {
  PORTAL_DISALLOWED_SEARCH_OBJECT_TYPES,
  SEARCH_TYPE_POLICY,
  SEARCH_TYPE_RESOURCE,
  STRICT_CLIENT_SCOPE_OBJECT_TYPES,
  getSearchTypePolicy,
} from './policy';

export interface ComposedAclHints {
  visibleToUserIds: string[];
  visibleToRoles: string[];
  isInternalOnly: boolean;
  isPrivate: boolean;
  clientScopeId?: string;
  requiredPermission?: string;
}

/**
 * Client visibility for a search principal.
 * - `all`: unrestricted by client.
 * - `denied`: fail-closed deny-all (e.g., rule-load fault or zero-access principal).
 * - `scoped`: client-portal users limited to `clientIds` on every client-owned object type.
 * - `by_resource`: internal/API principal whose authorization-bundle rules restrict clients per
 *   resource (`SEARCH_TYPE_RESOURCE`):
 *   - `null` entry: resource is explicitly granted with no client-ID restriction.
 *   - `[]` entry: resource is denied (nothing of that resource is readable).
 *   - absent resource (or `policy.resource === 'none'`): denied (`[]`) when `closedBaseline` is
 *     `true`, unrestricted (`null`) otherwise.
 *
 * `boardIds` is an independent restriction on ticket / ticket_comment rows.
 */
export type ClientAccess =
  | { mode: 'all'; boardIds?: string[] }
  | { mode: 'denied'; boardIds?: string[] }
  | { mode: 'scoped'; clientIds: string[]; boardIds?: string[] }
  | {
      mode: 'by_resource';
      clientIdsByResource: Readonly<Record<string, readonly string[] | null>>;
      boardIds?: string[];
      closedBaseline?: boolean;
    };

/** One subject contributing to a search principal (one for normal requests; two for act-as intersection). */
export interface SearchPolicySubject {
  user: IUserWithRoles & { apiKeyId?: string | null; api_key_id?: string | null; seat_reader?: boolean | null };
  subject?: AuthorizationSubject;
  rules?: readonly BundleNarrowingRule[];
  /** True when bundle rules, closed baseline, portal policy, or a built-in resolver may narrow records. */
  hasPolicyRules: boolean;
}

/** The clients `access` allows for rows of `objectType`; null when that type is not client-restricted, `[]` when denied. */
export function clientIdsForObjectType(access: ClientAccess | undefined, objectType: string): readonly string[] | null {
  if (!access) return null;
  if (access.mode === 'denied') return [];
  if (access.mode === 'all') return null;

  const policy = getSearchTypePolicy(objectType);
  if (!policy) return [];

  if (access.mode === 'scoped') return access.clientIds;

  if (policy.resource === 'none') {
    return access.closedBaseline ? [] : null;
  }
  if (Object.hasOwn(access.clientIdsByResource, policy.resource)) {
    return access.clientIdsByResource[policy.resource];
  }
  return access.closedBaseline ? [] : null;
}

export interface SearchAclPrincipal {
  canSearchTicketOrigins?: boolean;
  userId: string;
  tenant?: string;
  permissions: string[];
  roles?: string[];
  isInternal?: boolean;
  clientAccess: ClientAccess;
  /**
   * The organization an internal principal reads comments as (`admitCommentAudienceReader`).
   * `staff` sees every audience stored in its tenant; a `seat` technician sees the audiences the
   * shared predicate admits on its own client's tickets; `null` is a seat user with no live
   * assignment and sees no comment. Unset means owning-tenant staff, as before the seat shape.
   */
  audienceReader?: ContentAudienceReader | null;
  /**
   * Canonical policy subjects evaluated by pre-ranking authorized relations and defense-in-depth
   * verifiers. Length 1 for normal callers, length 2 (`[effectiveUser, viaPrincipal]`) for act-as.
   */
  policySubjects?: readonly SearchPolicySubject[];
  /** True when scope/rule resolution failed and the principal must fail closed. */
  scopeFault?: boolean;
}

export interface SqlFragment {
  sql: string;
  bindings: unknown[];
}

export interface SearchVisibilityRow {
  type: SearchObjectType;
  id: string;
  parentId?: string;
}

export type SearchVisibilityVerifier<TRow extends SearchVisibilityRow = SearchVisibilityRow> = (
  knex: Knex,
  user: SearchAclPrincipal,
  row: TRow,
) => Promise<boolean>;

const visibilityVerifiers = new Map<SearchObjectType, SearchVisibilityVerifier>();
const resolvedPolicySubjects = new WeakMap<ClientAccess, SearchPolicySubject>();

interface VerifyCallMemo {
  requestCache: RequestLocalAuthorizationCache;
  ticketScopes: Map<string, Promise<TicketReadScope>>;
  projectDeciders: Map<string, Promise<(project: ProjectAuthorizationFields) => Promise<ProjectReadDecision>>>;
  assetContexts: Map<string, Promise<AssetReadAuthorizationContext>>;
  scheduleScopes: Map<string, Promise<ScheduleEntryReadScope>>;
}

const activeVerifyMemo = new WeakMap<SearchAclPrincipal, VerifyCallMemo>();

function getOrMemo<T>(map: Map<string, Promise<T>> | undefined, key: string, load: () => Promise<T>): Promise<T> {
  if (!map) return load();
  let existing = map.get(key);
  if (!existing) {
    existing = load();
    map.set(key, existing);
  }
  return existing;
}

/**
 * Associates the canonical subject + bundle rules loaded during `resolveClientAccess` with the
 * returned `ClientAccess` value so `resolveSearchAclPrincipal` reuses them without changing its
 * 4-argument call signature or re-querying the database.
 */
export function attachResolvedPolicySubject(
  clientAccess: ClientAccess,
  subject: SearchPolicySubject,
): void {
  resolvedPolicySubjects.set(clientAccess, subject);
}

const SEARCH_ACL_MISSING_TENANT = '__search_acl_missing_tenant__';
const SEARCH_ACL_MISSING_TENANT_REASON =
  'search ACL verifier has no tenant principal and must fail closed';

function emitAclDrift(row: SearchVisibilityRow, user: SearchAclPrincipal): void {
  const payload = {
    metric: 'search.acl_drift',
    objectType: row.type,
    objectId: row.id,
    userId: user.userId,
    tenant: user.tenant,
  };

  logger.warn('[SearchACL] search.acl_drift', payload);

  const sentry = (globalThis as {
    Sentry?: {
      captureMessage?: (message: string, context?: Record<string, unknown>) => void;
    };
  }).Sentry;

  sentry?.captureMessage?.('search.acl_drift', {
    level: 'warning',
    extra: payload,
  });
}

export function composeAclHints(opts: AclMetadata = {}): ComposedAclHints {
  return {
    visibleToUserIds: opts.visibleToUserIds ?? [],
    visibleToRoles: opts.visibleToRoles ?? [],
    isInternalOnly: opts.isInternalOnly ?? false,
    isPrivate: opts.isPrivate ?? false,
    clientScopeId: opts.clientScopeId,
    requiredPermission: opts.requiredPermission,
  };
}

/** Object types whose rows belong to a ticket, and so to the ticket's board. */
const BOARD_SCOPED_OBJECT_TYPES: readonly string[] = ['ticket', 'ticket_comment'];

const NULL_SCOPE_OR_IN_SET =
  '((client_scope_id IS NULL AND NOT (object_type = ANY(?::text[]))) OR client_scope_id = ANY(?::uuid[]))';

/** Client-scope predicate: deny-all (`denied`), one set (`scoped`), or per-resource sets (`by_resource`). */
function clientScopeSql(access: ClientAccess): SqlFragment {
  if (access.mode === 'denied') return { sql: 'FALSE', bindings: [] };
  if (access.mode === 'all') return { sql: 'TRUE', bindings: [] };
  if (access.mode === 'scoped') {
    return { sql: NULL_SCOPE_OR_IN_SET, bindings: [[...STRICT_CLIENT_SCOPE_OBJECT_TYPES], access.clientIds] };
  }

  const clauses: string[] = [];
  const bindings: unknown[] = [];

  // Every type whose resource resolves to an empty set (including closed-baseline denials of
  // non-client-owned and 'none' reference types) must be excluded outright, regardless of NULL scope.
  const deniedTypes: string[] = [];
  for (const objectType of SEARCH_OBJECT_TYPES) {
    const allowed = clientIdsForObjectType(access, objectType);
    if (allowed !== null && allowed.length === 0) {
      deniedTypes.push(objectType);
    }
  }
  if (deniedTypes.length > 0) {
    clauses.push('NOT (object_type = ANY(?::text[]))');
    bindings.push(deniedTypes);
  }

  for (const [resource, clientIds] of Object.entries(access.clientIdsByResource)) {
    if (clientIds === null || clientIds.length === 0) continue;
    const types = Object.entries(SEARCH_TYPE_RESOURCE).filter(([, r]) => r === resource).map(([type]) => type);
    if (types.length === 0) continue;
    clauses.push(`(NOT (object_type = ANY(?::text[])) OR ${NULL_SCOPE_OR_IN_SET})`);
    bindings.push(types, [...STRICT_CLIENT_SCOPE_OBJECT_TYPES], [...clientIds]);
  }
  return clauses.length === 0 ? { sql: 'TRUE', bindings: [] } : { sql: clauses.join(' AND '), bindings };
}

/** The internal principal's organization when it is not owning-tenant staff; undefined when no audience restriction applies. */
export function restrictedAudienceReader(user: SearchAclPrincipal): ContentAudienceReader | null | undefined {
  if (!user.isInternal || user.audienceReader === undefined || user.audienceReader?.kind === 'staff') return undefined;
  return user.audienceReader;
}

/**
 * Comment-audience predicate over the index. The indexer stores each comment's audience
 * (`metadata.audience`) and its ticket's client (`client_scope_id`); a seat technician reads the
 * audiences the shared predicate admits, on their own client only. A row with no stored audience
 * fails closed. Non-staff client readers are already bounded by `is_internal_only`.
 */
function commentAudienceIndexSql(user: SearchAclPrincipal): SqlFragment {
  const reader = restrictedAudienceReader(user);
  if (reader === undefined) return { sql: 'TRUE', bindings: [] };
  if (reader?.kind !== 'seat') return { sql: `(object_type <> 'ticket_comment')`, bindings: [] };
  return {
    sql: `(object_type <> 'ticket_comment' OR (metadata->>'audience' = ANY(?::text[]) AND client_scope_id = ?::uuid))`,
    bindings: [contentAudiencesVisibleTo('seat'), reader.clientId],
  };
}

/**
 * Knowledge base audience predicate over the index. An internal principal the kernel narrows (a seat technician)
 * reads `client` and `public` articles only, the audiences of the kernel's `external_audience_only` guard. The
 * indexer stores each article's audience in `metadata.audience`; a row with none fails closed.
 */
function kbAudienceIndexSql(user: SearchAclPrincipal): SqlFragment {
  if (restrictedAudienceReader(user) === undefined) return { sql: 'TRUE', bindings: [] };
  return {
    sql: `(object_type <> 'kb_article' OR metadata->>'audience' = ANY(?::text[]))`,
    bindings: [[...EXTERNAL_AUDIENCES]],
  };
}

export function aclPredicateSql(user: SearchAclPrincipal): SqlFragment {
  const clientAccess: ClientAccess = user.scopeFault ? { mode: 'denied' } : (user.clientAccess ?? { mode: 'all' });
  const clientScope = clientScopeSql(clientAccess);
  const commentAudience = commentAudienceIndexSql(user);
  const kbAudience = kbAudienceIndexSql(user);

  const portalClause = user.isInternal === false
    ? 'NOT (object_type = ANY(?::text[]))'
    : 'TRUE';
  const portalBindings = user.isInternal === false ? [[...PORTAL_DISALLOWED_SEARCH_OBJECT_TYPES]] : [];

  const boardIds = clientAccess.boardIds;
  // `s` is the search index alias every query in query.ts uses. The correlated reads are tenant-joined.
  const boardClause = boardIds === undefined
    ? 'TRUE'
    : `(
          NOT (s.object_type = ANY(?::text[]))
          OR EXISTS (
            SELECT 1
              FROM tickets board_t
             WHERE board_t.tenant = s.tenant
               AND board_t.board_id = ANY(?::uuid[])
               AND (
                 (s.object_type = 'ticket' AND board_t.ticket_id::text = s.object_id)
                 OR (
                   s.object_type = 'ticket_comment'
                   AND EXISTS (
                     SELECT 1
                       FROM comments board_c
                      WHERE board_c.tenant = s.tenant
                        AND board_c.ticket_id = board_t.ticket_id
                        AND board_c.comment_id::text = s.object_id
                    )
                  )
               )
          )
        )`;
  const boardBindings = boardIds === undefined ? [] : [[...BOARD_SCOPED_OBJECT_TYPES], boardIds];

  return {
    sql: `
      (
        (required_permission IS NULL OR required_permission = ANY(?::text[]))
        AND (cardinality(visible_to_user_ids) = 0 OR visible_to_user_ids && ARRAY[?]::uuid[])
        AND (cardinality(visible_to_roles) = 0 OR visible_to_roles && ?::text[])
        AND (is_internal_only = false OR ?::boolean = true)
        AND (is_private = false OR visible_to_user_ids && ARRAY[?]::uuid[])
        AND ${clientScope.sql}
        AND ${commentAudience.sql}
        AND ${kbAudience.sql}
        AND ${portalClause}
        AND ${boardClause}
      )
    `,
    bindings: [
      user.permissions,
      user.userId,
      user.roles ?? [],
      user.isInternal ?? false,
      user.userId,
      ...clientScope.bindings,
      ...commentAudience.bindings,
      ...kbAudience.bindings,
      ...portalBindings,
      ...boardBindings,
    ],
  };
}

export async function resolveSearchAclPrincipal(
  knex: Knex,
  user: Pick<IUserWithRoles, 'user_id' | 'user_type' | 'tenant'> & { seat_reader?: boolean | null },
  clientAccess: ClientAccess,
  /** Shared with `resolveClientAccess` by callers that resolved it first, so its cached tenant probe is reused here instead of repeated. */
  requestCache: AuthorizationRequestCache = new RequestLocalAuthorizationCache(),
): Promise<SearchAclPrincipal> {
  const rolesWithPermissions = await User.getUserRolesWithPermissions(knex, user.user_id);
  const isClientPortal = isClientUserType(user.user_type);
  const isMspPrincipal = isMspPrincipalUserType(user.user_type);
  const permissions = new Set<string>();
  const roles = new Set<string>();

  for (const role of rolesWithPermissions) {
    if (isClientPortal && !role.client) continue;
    if (!isClientPortal && !(isMspPrincipal && role.msp)) continue;

    roles.add(role.role_name);

    for (const permission of role.permissions) {
      if (isClientPortal && !permission.client) continue;
      if (!isClientPortal && !(isMspPrincipal && permission.msp)) continue;
      permissions.add(`${permission.resource}:${permission.action}`);
    }
  }

  const resolvedSubject = resolvedPolicySubjects.get(clientAccess);
  const policySubject: SearchPolicySubject = resolvedSubject ?? {
    user: user as IUserWithRoles & { apiKeyId?: string | null; api_key_id?: string | null; seat_reader?: boolean | null },
    hasPolicyRules: isClientPortal || clientAccess.mode !== 'all' || clientAccess.boardIds !== undefined,
  };

  return {
    userId: user.user_id,
    canSearchTicketOrigins: user.tenant
      ? await canSearchTicketOrigins(knex, user.tenant, user, requestCache)
      : false,
    tenant: user.tenant,
    permissions: [...permissions],
    roles: [...roles],
    isInternal: !isClientPortal,
    clientAccess,
    // A client user is the requester and an internal user whose loaded row says no seat
    // assignment binds them is staff, both with no SQL; otherwise one read of the seat tables.
    audienceReader: user.tenant
      ? await admitCommentAudienceReader(knex, user.tenant, { userId: user.user_id, userType: isClientPortal ? 'client' : 'internal', seatReader: user.seat_reader })
      : undefined,
    policySubjects: [policySubject],
    ...(clientAccess.mode === 'denied' ? { scopeFault: true } : {}),
  };
}

export function registerSearchVisibilityVerifier(
  objectType: SearchObjectType,
  verifier: SearchVisibilityVerifier,
): void {
  visibilityVerifiers.set(objectType, verifier);
}

/** Returns the set of object types currently registered in the visibility verifier map (for exhaustiveness tests). */
export function registeredSearchVisibilityVerifiers(): readonly SearchObjectType[] {
  return [...visibilityVerifiers.keys()];
}

export async function verifyResultVisibility<TRow extends SearchVisibilityRow>(
  knex: Knex,
  user: SearchAclPrincipal,
  rows: TRow[],
): Promise<TRow[]> {
  const visibleRows: TRow[] = [];
  const createdMemo = !activeVerifyMemo.has(user);
  if (createdMemo) {
    activeVerifyMemo.set(user, {
      requestCache: new RequestLocalAuthorizationCache(),
      ticketScopes: new Map(),
      projectDeciders: new Map(),
      assetContexts: new Map(),
      scheduleScopes: new Map(),
    });
  }

  try {
    for (const row of rows) {
      if (user.scopeFault || user.clientAccess?.mode === 'denied') {
        emitAclDrift(row, user);
        continue;
      }

      const policy = getSearchTypePolicy(row.type);
      const verifier = visibilityVerifiers.get(row.type);
      // Fail closed: an unclassified type or a type with no registered authorizer is never admitted.
      if (!policy || !verifier) {
        emitAclDrift(row, user);
        continue;
      }

      if (user.isInternal === false && !policy.portal.allowed) {
        emitAclDrift(row, user);
        continue;
      }

      if (await verifier(knex, user, row)) {
        visibleRows.push(row);
      } else {
        emitAclDrift(row, user);
      }
    }
  } finally {
    if (createdMemo) {
      activeVerifyMemo.delete(user);
    }
  }

  return visibleRows;
}

function hasClientAccess(user: SearchAclPrincipal, objectType: SearchObjectType, clientId: string | null | undefined): boolean {
  const allowed = clientIdsForObjectType(user.clientAccess, objectType);
  if (allowed === null) return true;
  if (allowed.length === 0) return false;
  if (!clientId) return !STRICT_CLIENT_SCOPE_OBJECT_TYPES.includes(objectType);
  return allowed.includes(clientId);
}

function parseAssignedUsers(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((entry) => {
      if (typeof entry === 'string') return entry;
      if (entry && typeof entry === 'object') {
        const record = entry as Record<string, unknown>;
        const id = record.user_id ?? record.userId ?? record.id;
        return typeof id === 'string' ? id : undefined;
      }
      return undefined;
    })
    .filter((entry): entry is string => Boolean(entry));
}

function tenantScopedRoot<Row extends object>(
  knex: Knex,
  user: SearchAclPrincipal,
  tableExpression: string,
): Knex.QueryBuilder<Row, Row[]> {
  if (!user.tenant) {
    return tenantDb(knex, SEARCH_ACL_MISSING_TENANT)
      .unscoped<Row>(tableExpression, SEARCH_ACL_MISSING_TENANT_REASON)
      .whereRaw('1 = 0');
  }

  return tenantDb(knex, user.tenant).table<Row>(tableExpression);
}

function policySubjectsForResource(user: SearchAclPrincipal, resource: string): readonly SearchPolicySubject[] {
  const subjects = user.policySubjects;
  if (!subjects || subjects.length === 0) return [];
  const needsCanonical =
    user.isInternal === false
    || subjects.length > 1
    || subjects.some(
      (entry) =>
        entry.hasPolicyRules
        && (!entry.rules || entry.rules.length === 0 || bundleRulesRestrict([...entry.rules], resource, 'read')),
    );
  return needsCanonical ? subjects : [];
}

export interface VisibleLiveComment {
  comment_id: string;
  ticket_id: string;
  is_internal: boolean | null;
}

/**
 * Batched live comment visibility & audience check (single query for any number of comment IDs).
 * Rejects deleted, unpublished, internal-for-non-internal, and wrong-audience/private-thread comments,
 * preserving exact visibility semantics of `commentVisibleToReader`.
 */
export async function visibleCommentsForReader(
  knex: Knex,
  user: SearchAclPrincipal,
  commentIds: readonly string[],
  reader: ContentAudienceReader | null | undefined,
): Promise<Map<string, VisibleLiveComment>> {
  const visible = new Map<string, VisibleLiveComment>();
  if (commentIds.length === 0 || !user.tenant) return visible;
  if (reader === null) return visible;

  const uniqueIds = [...new Set(commentIds)];
  const scoped = tenantDb(knex, user.tenant);
  const query = scoped.table('comments as c');
  scoped.tenantJoin(query, 'comment_threads as ct', 'ct.thread_id', 'c.thread_id', { type: 'left' });
  scoped.tenantJoin(query, 'comments as rc', 'rc.comment_id', 'ct.root_comment_id', { type: 'left' });
  scoped.tenantJoin(query, 'tickets as t', 't.ticket_id', 'c.ticket_id', { type: 'left' });

  query
    .select(
      'c.comment_id',
      'c.ticket_id',
      'c.is_internal',
      't.client_id',
      knex.raw('(?) as audience', [commentAudienceSql(knex, 'ct', 'rc', 'c')]) as unknown as string,
    )
    .whereIn('c.comment_id', uniqueIds)
    .whereNull('c.deleted_at')
    .where('c.publish_state', 'published');

  if (!user.isInternal) {
    query.whereRaw('COALESCE(c.is_internal, false) = false');
  }
  if (reader !== undefined) {
    query.whereRaw('(?)', [
      commentAudienceVisibleSql(knex, reader, {
        thread: 'ct',
        root: 'rc',
        comment: 'c',
        ownerTenant: 'c.tenant',
        ownerClient: 't.client_id',
      }),
    ]);
  }

  const rows = (await query) as Array<{
    comment_id: string;
    ticket_id: string;
    is_internal: boolean | null;
    client_id: string | null;
    audience: string | null;
  }>;

  for (const row of rows) {
    if (row.is_internal && !user.isInternal) continue;
    if (
      reader !== undefined
      && !(
        isCommentAudience(row.audience)
        && isContentAudienceVisible(row.audience, { tenant: user.tenant, clientId: row.client_id }, reader)
      )
    ) {
      continue;
    }
    visible.set(row.comment_id, {
      comment_id: row.comment_id,
      ticket_id: row.ticket_id,
      is_internal: row.is_internal,
    });
  }

  return visible;
}

/** The live audience check: the shared predicate for `reader`, over the comment as stored now. */
export async function commentVisibleToReader(
  knex: Knex,
  user: SearchAclPrincipal,
  commentId: string,
  reader: ContentAudienceReader | null,
): Promise<boolean> {
  if (!reader || !user.tenant) return false;
  const query = tenantScopedRoot<{ audience: string | null; client_id: string | null }>(knex, user, 'comments as c');
  const scoped = tenantDb(knex, user.tenant);
  scoped.tenantJoin(query, 'comment_threads as ct', 'ct.thread_id', 'c.thread_id', { type: 'left' });
  scoped.tenantJoin(query, 'comments as rc', 'rc.comment_id', 'ct.root_comment_id', { type: 'left' });
  scoped.tenantJoin(query, 'tickets as t', 't.ticket_id', 'c.ticket_id', { type: 'left' });
  const found = await query
    .select('t.client_id', knex.raw('(?) as audience', [commentAudienceSql(knex, 'ct', 'rc', 'c')]) as unknown as string)
    .where('c.comment_id', commentId)
    .first();
  return isCommentAudience(found?.audience)
    && isContentAudienceVisible(found.audience, { tenant: user.tenant, clientId: found.client_id }, reader);
}

async function ticketVisibleToPrincipal(
  knex: Knex,
  user: SearchAclPrincipal,
  objectType: 'ticket' | 'ticket_comment',
  ticketId: string,
): Promise<boolean> {
  const row = await tenantScopedRoot<{ ticket_id: string; client_id: string | null; board_id: string | null }>(knex, user, 'tickets')
    .select('ticket_id', 'client_id', 'board_id')
    .where('ticket_id', ticketId)
    .first();
  if (!row) return false;
  const boardIds = user.clientAccess?.boardIds;
  if (boardIds !== undefined && !(row.board_id && boardIds.includes(row.board_id))) return false;
  if (!hasClientAccess(user, objectType, row.client_id)) return false;

  const subjects = policySubjectsForResource(user, 'ticket');
  if (subjects.length === 0 || !user.tenant) return true;

  const memo = activeVerifyMemo.get(user);
  for (const entry of subjects) {
    const scope = await getOrMemo(
      memo?.ticketScopes,
      `${user.tenant}:${entry.user.user_id}:${entry.user.apiKeyId ?? entry.user.api_key_id ?? ''}`,
      () => createTicketReadScope(knex, user.tenant!, entry.user, memo?.requestCache),
    );
    const readable = await readableTicketIds(knex, scope, [ticketId]);
    if (!readable.has(ticketId)) return false;
  }
  return true;
}

async function projectVisibleToPrincipal(
  knex: Knex,
  user: SearchAclPrincipal,
  objectType: 'project' | 'project_phase' | 'project_task' | 'project_task_comment',
  projectId: string,
): Promise<boolean> {
  const row = await tenantScopedRoot<{
    project_id?: string;
    client_id: string | null;
    assigned_to?: string | null;
    project_number?: string | null;
    project_name?: string | null;
  }>(knex, user, 'projects')
    .select('project_id', 'client_id', 'assigned_to', 'project_number', 'project_name')
    .where('project_id', projectId)
    .first();
  if (!row) return false;
  if (!hasClientAccess(user, objectType, row.client_id)) return false;

  const subjects = policySubjectsForResource(user, 'project');
  if (subjects.length === 0 || !user.tenant) return true;

  const projectRecord = {
    project_id: row.project_id ?? projectId,
    client_id: row.client_id,
    assigned_to: row.assigned_to ?? null,
    project_number: row.project_number ?? null,
    project_name: row.project_name ?? null,
  };
  const memo = activeVerifyMemo.get(user);
  for (const entry of subjects) {
    const apiKeyId = entry.user.apiKeyId ?? entry.user.api_key_id ?? null;
    const decider = await getOrMemo(
      memo?.projectDeciders,
      `${user.tenant}:${entry.user.user_id}:${apiKeyId ?? ''}`,
      () => createProjectActionDecider(knex, user.tenant!, entry.user, 'read', apiKeyId),
    );
    const decision = await decider(projectRecord);
    if (!decision.allowed) return false;
    if (decision.redactedFields.length > 0 && projectReadableRecord('project', projectRecord, decision.redactedFields) === null) {
      return false;
    }
  }
  return true;
}

/**
 * Client-owned types: a narrowed principal must prove the record's client from the source, with the
 * same manifest/join-driven resolution the indexers use, so a row whose index scope is stale or
 * missing cannot be reached. Unrestricted principals skip the source lookup.
 */
async function clientOwnedRecordVisible(
  knex: Knex,
  user: SearchAclPrincipal,
  objectType: ClientScopedObjectType,
  objectId: string,
): Promise<boolean> {
  const allowed = clientIdsForObjectType(user.clientAccess, objectType);
  if (allowed === null) return true;
  if (allowed.length === 0) return false;
  if (!user.tenant) return false;
  const scope = (await resolveClientScopes(knex, user.tenant, objectType, [objectId])).get(objectId) ?? null;
  return scope !== null && allowed.includes(scope);
}

const verifyTicket: SearchVisibilityVerifier = async (knex, user, row) => {
  return ticketVisibleToPrincipal(knex, user, 'ticket', row.id);
};

const verifyTicketComment: SearchVisibilityVerifier = async (knex, user, row) => {
  const comment = await tenantScopedRoot<{ ticket_id: string; is_internal: boolean | null }>(
    knex,
    user,
    'comments',
  )
    .select('ticket_id', 'is_internal')
    .where('comment_id', row.id)
    .whereNull('deleted_at')
    .where('publish_state', 'published')
    .first();
  if (!comment) return false;
  if (comment.is_internal && !user.isInternal) return false;
  // Audience is an additional restriction on non-staff readers (staff of the owning tenant see
  // every audience stored there). It uses the same predicate as the indexer and portal reads, so
  // a public-flagged comment on a private thread cannot be reached through search.
  // A seat technician is an internal user and still not that staff: the same predicate, read as
  // their organization, keeps private notes (legacy internal notes included) out of their search.
  const reader = user.isInternal ? restrictedAudienceReader(user) : user.tenant ? { kind: 'requester' as const, tenant: user.tenant } : null;
  if (reader !== undefined && !(await commentVisibleToReader(knex, user, row.id, reader))) return false;
  return ticketVisibleToPrincipal(knex, user, 'ticket_comment', comment.ticket_id);
};

const verifyProject: SearchVisibilityVerifier = async (knex, user, row) => {
  return projectVisibleToPrincipal(knex, user, 'project', row.id);
};

const verifyProjectPhase: SearchVisibilityVerifier = async (knex, user, row) => {
  const phase = await tenantScopedRoot<{ project_id: string }>(knex, user, 'project_phases')
    .select('project_id')
    .where('phase_id', row.id)
    .first();
  if (!phase) return false;
  return projectVisibleToPrincipal(knex, user, 'project_phase', phase.project_id);
};

const verifyProjectTask: SearchVisibilityVerifier = async (knex, user, row) => {
  if (!user.tenant) return false;

  const db = tenantDb(knex, user.tenant);
  const query = db.table<{ project_id: string }>('project_tasks as pt')
    .select('pp.project_id')
    .where('pt.task_id', row.id)
    .first();
  db.tenantJoin(query, 'project_phases as pp', 'pp.phase_id', 'pt.phase_id');

  const task = await query;
  if (!task) return false;
  return projectVisibleToPrincipal(knex, user, 'project_task', task.project_id);
};

const verifyProjectTaskComment: SearchVisibilityVerifier = async (knex, user, row) => {
  // F008: project_task_comment is internal-only until a canonical portal relation exists.
  if (!user.isInternal || !user.tenant) return false;

  const db = tenantDb(knex, user.tenant);
  const query = db.table<{ project_id: string }>('project_task_comments as ptc')
    .select('pp.project_id')
    .where('ptc.task_comment_id', row.id)
    .whereNull('ptc.deleted_at')
    .first();
  db.tenantJoin(query, 'project_tasks as pt', 'pt.task_id', 'ptc.task_id');
  db.tenantJoin(query, 'project_phases as pp', 'pp.phase_id', 'pt.phase_id');

  const comment = await query;
  if (!comment) return false;
  return projectVisibleToPrincipal(knex, user, 'project_task_comment', comment.project_id);
};

const verifyAsset: SearchVisibilityVerifier = async (knex, user, row) => {
  const asset = await tenantScopedRoot<{
    asset_id: string;
    client_id: string | null;
    asset_tag?: string | null;
    name?: string | null;
  }>(knex, user, 'assets')
    .select('asset_id', 'client_id', 'asset_tag', 'name')
    .where('asset_id', row.id)
    .first();
  if (!asset) return false;
  if (!hasClientAccess(user, 'asset', asset.client_id)) return false;

  const subjects = policySubjectsForResource(user, 'asset');
  if (subjects.length === 0 || !user.tenant) return true;

  const memo = activeVerifyMemo.get(user);
  for (const entry of subjects) {
    const context = await getOrMemo(
      memo?.assetContexts,
      `${user.tenant}:${entry.user.user_id}:${entry.user.apiKeyId ?? entry.user.api_key_id ?? ''}`,
      () =>
        entry.subject && entry.rules
          ? createAssetReadContextWithRules(knex, entry.subject, entry.rules, memo?.requestCache)
          : createAssetReadContext(knex, user.tenant!, entry.user),
    );
    const [decision] = await authorizeAssetsForAction(knex, user.tenant, context, [asset], 'read');
    if (!decision?.allowed) return false;
    if (
      (decision.redactedFields?.length ?? 0) > 0
      && projectReadableRecord('asset', asset, decision.redactedFields) === null
    ) {
      return false;
    }
  }
  return true;
};

const verifyDocument: SearchVisibilityVerifier = async (knex, user, row) => {
  const document = await tenantScopedRoot<{
    document_id: string;
    document_name?: string | null;
    created_by: string | null;
    is_client_visible: boolean | null;
  }>(knex, user, 'documents')
    .select('document_id', 'document_name', 'created_by', 'is_client_visible')
    .where('document_id', row.id)
    .first();
  if (!document) return false;
  if (!(await clientOwnedRecordVisible(knex, user, 'document', row.id))) return false;

  const subjects = user.policySubjects ?? [];
  const needsCanonical =
    restrictedAudienceReader(user) !== undefined
    || user.isInternal === false
    || subjects.length > 1
    || subjects.some(
      (entry) =>
        entry.hasPolicyRules
        && (
          !entry.rules
          || entry.rules.length === 0
          || bundleRulesRestrict([...entry.rules], 'document', 'read')
          || bundleRulesRestrict([...entry.rules], 'asset', 'read')
        ),
    );
  if (!needsCanonical || !user.tenant) return true;

  const tenant = user.tenant;
  if (subjects.length > 0) {
    for (const entry of subjects) {
      const authorized = await authorizeAndRedactDocuments(
        knex as Knex.Transaction,
        tenant,
        entry.user as unknown as IUser,
        [document as unknown as IDocument],
      );
      if (authorized.length !== 1) return false;
    }
    return true;
  }

  // Fallback for synthetic SearchAclPrincipal (e.g. seat technician unit tests without policySubjects).
  const principal = { user_id: user.userId, user_type: user.isInternal ? 'internal' : 'client', tenant } as unknown as IUser;
  const run = async (trx: Knex.Transaction) =>
    (await authorizeAndRedactDocuments(trx, tenant, principal, [document as unknown as IDocument])).length === 1;
  return typeof knex.transaction === 'function' ? knex.transaction(run) : run(knex as Knex.Transaction);
};

const verifyScheduleEntry: SearchVisibilityVerifier = async (knex, user, row) => {
  const entry = await tenantScopedRoot<{
    entry_id: string;
    work_item_id: string | null;
    work_item_type: string | null;
  }>(knex, user, 'schedule_entries')
    .select('entry_id', 'work_item_id', 'work_item_type')
    .where('entry_id', row.id)
    .first();
  if (!entry) return false;
  if (!(await clientOwnedRecordVisible(knex, user, 'schedule_entry', row.id))) return false;

  const subjects = policySubjectsForResource(user, 'schedule_entry');
  if (subjects.length === 0 || !user.tenant) return true;

  const memo = activeVerifyMemo.get(user);
  for (const subjectEntry of subjects) {
    const scope = await getOrMemo(
      memo?.scheduleScopes,
      `${user.tenant}:${subjectEntry.user.user_id}:${subjectEntry.user.apiKeyId ?? subjectEntry.user.api_key_id ?? ''}`,
      () => createScheduleEntryReadScope(knex, user.tenant!, subjectEntry.user, memo?.requestCache),
    );
    if (!(await isScheduleEntryReadable(knex, scope, entry))) return false;
  }
  return true;
};

const verifyKbArticle: SearchVisibilityVerifier = async (knex, user, row) => {
  if (!hasClientAccess(user, 'kb_article', null)) return false;
  if (!user.tenant || restrictedAudienceReader(user) === undefined) return true;
  const article = await tenantScopedRoot<{ audience: string | null }>(knex, user, 'kb_articles')
    .select('audience')
    .where('article_id', row.id)
    .first();
  if (!article) return false;
  return canReadKnowledgeBaseArticle(
    knex,
    user.tenant,
    { user_id: user.userId, user_type: user.isInternal ? 'internal' : 'client' },
    { article_id: row.id, audience: article.audience },
  );
};

const verifyWorkflowTask: SearchVisibilityVerifier = async (knex, user, row) => {
  if (!hasClientAccess(user, 'workflow_task', null)) return false;
  const task = await tenantScopedRoot<{ assigned_users: unknown }>(knex, user, 'workflow_tasks')
    .select('assigned_users')
    .where('task_id', row.id)
    .first();
  if (!task) return false;

  const assignedUsers = parseAssignedUsers(task.assigned_users);
  return assignedUsers.length === 0 || assignedUsers.includes(user.userId);
};

// Statuses are tenant-wide reference data. The SQL layer already enforces the
// required_permission gate; this record-level check drops rows whose source
// status was removed (defence-in-depth against a missed STATUS_DELETED event,
// e.g. from a bulk seeding path that does not publish per-status events).
const verifyStatus: SearchVisibilityVerifier = async (knex, user, row) => {
  if (!hasClientAccess(user, 'status', null)) return false;
  const status = await tenantScopedRoot<{ name: string }>(knex, user, 'statuses')
    .select('name')
    .where('name', row.id)
    .andWhere('status_type', 'ticket')
    .first();
  return Boolean(status);
};

// Populate the verifier map exhaustively from SEARCH_TYPE_POLICY so no SearchObjectType can drift.
for (const objectType of SEARCH_OBJECT_TYPES) {
  const policy = SEARCH_TYPE_POLICY[objectType];
  switch (policy.authorize) {
    case 'ticket':
      registerSearchVisibilityVerifier(objectType, verifyTicket);
      break;
    case 'ticket_comment':
      registerSearchVisibilityVerifier(objectType, verifyTicketComment);
      break;
    case 'project':
      registerSearchVisibilityVerifier(objectType, verifyProject);
      break;
    case 'project_phase':
      registerSearchVisibilityVerifier(objectType, verifyProjectPhase);
      break;
    case 'project_task':
      registerSearchVisibilityVerifier(objectType, verifyProjectTask);
      break;
    case 'project_task_comment':
      registerSearchVisibilityVerifier(objectType, verifyProjectTaskComment);
      break;
    case 'asset':
      registerSearchVisibilityVerifier(objectType, verifyAsset);
      break;
    case 'document':
      registerSearchVisibilityVerifier(objectType, verifyDocument);
      break;
    case 'schedule_entry':
      registerSearchVisibilityVerifier(objectType, verifyScheduleEntry);
      break;
    case 'kb_article':
      registerSearchVisibilityVerifier(objectType, verifyKbArticle);
      break;
    case 'workflow_task':
      registerSearchVisibilityVerifier(objectType, verifyWorkflowTask);
      break;
    case 'status':
      registerSearchVisibilityVerifier(objectType, verifyStatus);
      break;
    case 'clientOwned':
      if (!isClientScopedObjectType(objectType)) {
        throw new Error(`Search object type '${objectType}' has authorize='clientOwned' but is missing from CLIENT_SCOPE_SOURCES`);
      }
      registerSearchVisibilityVerifier(objectType, (knex, user, row) =>
        clientOwnedRecordVisible(knex, user, objectType, row.id),
      );
      break;
    case 'permissionOnly':
      registerSearchVisibilityVerifier(objectType, async (_knex, user) =>
        hasClientAccess(user, objectType, null),
      );
      break;
    default: {
      const exhaustive: never = policy.authorize;
      throw new Error(`Unhandled search authorizer kind: ${String(exhaustive)}`);
    }
  }
}
