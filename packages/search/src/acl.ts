import { isClientUserType, isMspPrincipalUserType, SEARCH_OBJECT_TYPES } from '@alga-psa/types';
import logger from '@alga-psa/core/logger';
import { canSearchTicketOrigins } from '@alga-psa/authorization/ticketSearchAuthorization';
import { tenantDb } from '@alga-psa/db';
import User from '@alga-psa/db/models/user';
import type { IDocument, IUser, IUserWithRoles } from '@alga-psa/types';
import { authorizeAndRedactDocuments } from '@alga-psa/shared/lib/documentAuthorization';
import { deniedTaskDescriptionDrafts } from '@alga-psa/shared/lib/taskDescriptionDraftAuthorization';
import { applyStaffDocumentReadSql, type StaffDocumentReader } from '@alga-psa/shared/lib/staffDocumentReadSql';
import { loadMergedClients, type MergedClients } from '@alga-psa/shared/lib/callClients';
import { hasPermission } from '@alga-psa/authorization/rbac';
import type { Knex } from 'knex';
import {
  commentAudienceSql,
  commentAudienceVisibleSql,
  isCommentAudience,
  admitCommentAudienceReader,
  mainStreamCommentCondition,
  mainStreamCommentSql,
  mainStreamThreadSql,
} from '@alga-psa/shared/lib/commentAudience';
import { contentAudiencesVisibleTo, isContentAudienceVisible, type ContentAudienceReader } from '@alga-psa/shared/lib/contentAudience';

import type { AclMetadata, SearchObjectType } from '@alga-psa/types';
import {
  EXTERNAL_AUDIENCES,
  RequestLocalAuthorizationCache,
  bundleRulesRestrict,
  clientResolvers,
  type AuthorizationRequestCache,
  type AuthorizationSubject,
  type BundleNarrowingRule,
} from '@alga-psa/authorization/kernel';
import { canReadKnowledgeBaseArticle } from '@alga-psa/authorization/knowledgeBaseReadAuthorization';
import { applyKbArticleClientScopeSql } from '@alga-psa/authorization/knowledgeBaseClientScope';
import {
  createTicketReadScope,
  narrowTicketQueryToReadable,
  readableTicketIds,
  type TicketReadScope,
} from '@alga-psa/authorization/ticketReadAuthorization';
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
  createServiceRequestReadScope,
  projectReadableServiceRequestRows,
  type ServiceRequestReadScope,
} from '@alga-psa/authorization/serviceRequestReadAuthorization';
import {
  currentServiceRequestIndexRow,
  prepareServiceRequestSearchAccess,
  selectServiceRequestSearchContent,
  SERVICE_REQUEST_SEARCH_TYPE,
  serviceRequestSearchSource,
  type ServiceRequestSearchAccess,
} from './serviceRequestSearchAccess';

import {
  CLIENT_SCOPE_SOURCES,
  isClientScopedObjectType,
  resolveClientScopes,
  type ClientScopedObjectType,
} from './clientScope';
import {
  loadPortalScope,
  peekPortalScope,
  portalRecordQuery,
  portalTaskFieldSql,
  portalVisibleRecords,
  requiresPortalScope,
  type PortalRecordType,
} from './portalRecordScope';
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
  /** Source predicates and remaining verifier types resolved once for this request. */
  sourceVisibility?: SqlFragment;
  fallbackTypes?: SearchObjectType[];
  serviceRequestSearch?: ServiceRequestSearchAccess;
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

type VisibilityCompiler = (
  knex: Knex,
  principal: SearchAclPrincipal,
  /** True when the pre-ranking authorized relation has already applied this type's record policy. */
  relationDecided: boolean,
) => SqlFragment | undefined;
interface VisibilityRegistration { verifier: SearchVisibilityVerifier; compiler?: VisibilityCompiler }
const visibilityVerifiers = new Map<SearchObjectType, VisibilityRegistration>();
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

/**
 * Knowledge base CLIENT-RESTRICTION predicate over the index. An article may be limited to particular
 * clients (`kb_articles.client_scope`); the indexer stores the scope and the allowed clients in
 * `metadata`. A reader the kernel narrows to one client (a seat technician) reads an unrestricted
 * article, or a restricted one that names their client. A restricted row with no stored list is
 * hidden: an unknown restriction is a closed one.
 */
function kbClientScopeIndexSql(user: SearchAclPrincipal): SqlFragment {
  const reader = restrictedAudienceReader(user);
  if (reader === undefined) return { sql: 'TRUE', bindings: [] };
  if (reader?.kind !== 'seat') return { sql: `(object_type <> 'kb_article')`, bindings: [] };
  return {
    sql: `(
      object_type <> 'kb_article'
      OR metadata->>'client_scope' IS DISTINCT FROM 'restricted'
      OR (metadata->'restricted_client_ids') @> to_jsonb(?::text)
    )`,
    bindings: [reader.clientId],
  };
}

export function aclPredicateSql(user: SearchAclPrincipal, serviceRequestIndexProjected = false): SqlFragment {
  const indexAcl = indexAclPredicateSql(user);
  const submissionAccess = serviceRequestIndexProjected && user.serviceRequestSearch ? 'TRUE' : 'FALSE';
  return {
    sql: `(${indexAcl.sql} AND (s.object_type <> 'service_request_submission' OR (${submissionAccess})))`,
    bindings: indexAcl.bindings,
  };
}

function indexAclPredicateSql(user: SearchAclPrincipal): SqlFragment {
  const clientAccess: ClientAccess = user.scopeFault ? { mode: 'denied' } : (user.clientAccess ?? { mode: 'all' });
  const clientScope = clientScopeSql(clientAccess);
  const commentAudience = commentAudienceIndexSql(user);
  const kbAudience = kbAudienceIndexSql(user);
  const kbClientScope = kbClientScopeIndexSql(user);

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
                        AND ${mainStreamCommentCondition('board_c')}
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
        AND ${kbClientScope.sql}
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
      ...kbClientScope.bindings,
      ...boardBindings,
    ],
  };
}

export async function resolveSearchAclPrincipal(
  knex: Knex,
  user: Pick<IUserWithRoles, 'user_id' | 'user_type' | 'tenant'> & { seat_reader?: boolean | null },
  /** Omitted means unrestricted for a staff reader and no client at all for a portal reader. */
  clientAccess: ClientAccess = isClientUserType(user.user_type) ? { mode: 'scoped', clientIds: [] } : { mode: 'all' },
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
  compiler?: VisibilityCompiler,
): () => void {
  const previous = visibilityVerifiers.get(objectType);
  const registration = { verifier, compiler };
  visibilityVerifiers.set(objectType, registration);
  return () => {
    if (visibilityVerifiers.get(objectType) !== registration) return;
    if (previous) visibilityVerifiers.set(objectType, previous);
    else visibilityVerifiers.delete(objectType);
  };
}

/**
 * The live comment check for an index row aliased `s`: the comment exists, is not deleted, is
 * published, is in the main conversation, is on a ticket in `readableTickets`, and has an audience
 * this reader may see.
 * `matchIndexedParent` also requires the live ticket to be the row's indexed parent, for readers
 * that group comment text by `s.parent_id`. The caller has already checked `user.tenant`.
 */
function ticketCommentAdmissionSql(
  knex: Knex,
  user: SearchAclPrincipal & { tenant: string },
  readableTickets: Knex.QueryBuilder,
  { matchIndexedParent }: { matchIndexedParent: boolean },
): SqlFragment {
  const comments = tenantDb(knex, user.tenant).table('comments as c');
  const scoped = tenantDb(knex, user.tenant);
  scoped.tenantJoin(comments, 'comment_threads as ct', 'ct.thread_id', 'c.thread_id', { type: 'left' });
  scoped.tenantJoin(comments, 'comments as rc', 'rc.comment_id', 'ct.root_comment_id', { type: 'left' });
  comments.select('c.comment_id').whereRaw("c.comment_id = CASE WHEN s.object_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN s.object_id::uuid END")
    .whereNull('c.deleted_at').where('c.publish_state', 'published')
    .whereRaw('?', [mainStreamThreadSql(knex, 'ct')])
    .whereIn('c.ticket_id', readableTickets.clone());
  if (matchIndexedParent) comments.whereRaw('c.ticket_id::text = s.parent_id');
  const reader = restrictedAudienceReader(user);
  if (!user.isInternal) comments.where('c.is_internal', false).whereRaw('(?) = ?', [commentAudienceSql(knex, 'ct', 'rc', 'c'), 'requester']);
  else if (reader !== undefined) {
    if (reader?.kind !== 'seat') comments.whereRaw('FALSE');
    else comments.whereRaw('(?) = ANY(?::text[])', [commentAudienceSql(knex, 'ct', 'rc', 'c'), contentAudiencesVisibleTo('seat')]);
  }
  const commentSql = comments.toSQL();
  return { sql: `EXISTS (${commentSql.sql})`, bindings: [...commentSql.bindings] };
}

/** The identities whose source policies a row must satisfy: the caller, or both act-as subjects. */
function subjectIdentities(user: SearchAclPrincipal, identity: IUserWithRoles): IUserWithRoles[] {
  const subjects = user.policySubjects ?? [];
  return subjects.length > 1 ? subjects.map((entry) => entry.user) : [identity];
}

async function ticketSourceFragments(
  knex: Knex,
  user: SearchAclPrincipal,
  tenant: string,
  identity: IUserWithRoles,
  requestCache: RequestLocalAuthorizationCache,
): Promise<Array<readonly [SearchObjectType, SqlFragment]>> {
  const scope = await createTicketReadScope(knex, tenant, identity, requestCache);
  const tickets = tenantDb(knex, tenant).table('tickets as t').select('t.ticket_id');
  await narrowTicketQueryToReadable(knex, scope, tickets, 't');
  const readable = tickets.toSQL();
  const ticketSql: SqlFragment = { sql: `EXISTS (SELECT 1 FROM (${readable.sql}) readable WHERE readable.ticket_id = CASE WHEN s.object_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN s.object_id::uuid END)`, bindings: [...readable.bindings] };
  const commentSql = ticketCommentAdmissionSql(knex, { ...user, tenant }, tickets, { matchIndexedParent: false });
  return [
    ['ticket', ticketSql],
    ['ticket_comment', commentSql],
  ];
}

/**
 * The live comment check for a reader of `ticket_comment` index rows that does not go through
 * `prepareSearchVisibility`, resolved over `ticketIds` only: a policy SQL cannot express loads and
 * evaluates every candidate ticket, so the candidates are the caller's chunk, not the tenant. The
 * predicate expects the index aliased `s` and only removes rows; keep `aclPredicateSql` beside it.
 * Anything that stops the check from being made admits no comment.
 */
export async function prepareTicketCommentAdmission(
  knex: Knex,
  user: SearchAclPrincipal,
  identity: IUserWithRoles,
  ticketIds: readonly string[],
  requestCache = new RequestLocalAuthorizationCache(),
): Promise<SqlFragment> {
  const deny = (reason: string): SqlFragment => {
    logger.warn('[SearchACL] ticket comments withheld', { reason, userId: user.userId, tenant: user.tenant });
    return { sql: 'FALSE', bindings: [] };
  };
  const { tenant } = user;
  if (!tenant) return deny('principal has no tenant');
  // A replacement verifier owns ticket_comment visibility; the built-in predicate cannot stand in for it.
  if (visibilityVerifiers.get('ticket_comment')?.verifier !== builtinVerifiers.get('ticket_comment')) {
    return deny('custom ticket_comment verifier registered');
  }
  try {
    const fragments: SqlFragment[] = [];
    for (const [index, subject] of subjectIdentities(user, identity).entries()) {
      const scope = await createTicketReadScope(
        knex, tenant, subject, index === 0 ? requestCache : new RequestLocalAuthorizationCache(),
      );
      const tickets = tenantDb(knex, tenant).table('tickets as t').select('t.ticket_id').whereIn('t.ticket_id', [...ticketIds]);
      await narrowTicketQueryToReadable(knex, scope, tickets, 't');
      fragments.push(ticketCommentAdmissionSql(knex, { ...user, tenant }, tickets, { matchIndexedParent: true }));
    }
    return {
      sql: fragments.map((fragment) => fragment.sql).join(' AND '),
      bindings: fragments.flatMap((fragment) => fragment.bindings),
    };
  } catch (error) {
    return deny(`policy resolution failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Bind compilation to the active verifier; a replacement without a compiler uses the scan.
 * `relationDecidedTypes` are the types whose record policy the authorized search relation has
 * already applied to the rows being searched.
 */
export async function prepareSearchVisibility(
  knex: Knex,
  user: SearchAclPrincipal,
  identity: IUserWithRoles,
  allowedTypes: readonly SearchObjectType[],
  requestCache: RequestLocalAuthorizationCache = new RequestLocalAuthorizationCache(),
  relationDecidedTypes: readonly SearchObjectType[] = [],
): Promise<void> {
  const fragments: SqlFragment[] = [];
  user.fallbackTypes = [];
  // The record compilers are synchronous; they read the portal scope resolved here.
  if (requiresPortalScope(user) && allowedTypes.some((type) => PORTAL_RECORD_TYPES.includes(type))) {
    await loadPortalScope(knex, user);
  }
  if (allowedTypes.includes('document') && !relationDecidedTypes.includes('document')) {
    await prepareStaffDocumentAccess(knex, user);
  }
  for (const [type, registration] of visibilityVerifiers) {
    if (!allowedTypes.includes(type)) continue;
    const fragment = registration.compiler?.(knex, user, relationDecidedTypes.includes(type));
    if (fragment) fragments.push({ sql: `(s.object_type <> ? OR (${fragment.sql}))`, bindings: [type, ...fragment.bindings] });
    else user.fallbackTypes.push(type);
  }
  if (user.tenant && allowedTypes.some(type => type === 'ticket' || type === 'ticket_comment')) {
    try {
      const perSubject: Array<Array<readonly [SearchObjectType, SqlFragment]>> = [];
      for (const [index, subject] of subjectIdentities(user, identity).entries()) {
        perSubject.push(await ticketSourceFragments(
          knex, user, user.tenant, subject, index === 0 ? requestCache : new RequestLocalAuthorizationCache(),
        ));
      }
      // A custom registration remains authoritative; these predicates belong only to the built-ins.
      for (const [type, fragment] of perSubject.flat()) {
        if (visibilityVerifiers.get(type)?.verifier !== builtinVerifiers.get(type)) continue;
        fragments.push({ sql: `(s.object_type <> ? OR (${fragment.sql}))`, bindings: [type, ...fragment.bindings] });
        user.fallbackTypes = user.fallbackTypes.filter(candidate => candidate !== type);
      }
    } catch {
      // A failed policy resolution cannot admit ticket metadata or influence counts.
      fragments.push({ sql: "s.object_type NOT IN ('ticket', 'ticket_comment')", bindings: [] });
      user.fallbackTypes = user.fallbackTypes.filter(type => type !== 'ticket' && type !== 'ticket_comment');
    }
  }
  if (allowedTypes.includes(SERVICE_REQUEST_SEARCH_TYPE)) {
    await prepareSearchServiceRequests(knex, user, identity, requestCache);
    if (visibilityVerifiers.get(SERVICE_REQUEST_SEARCH_TYPE)?.verifier === verifyServiceRequestSubmission) {
      user.fallbackTypes = user.fallbackTypes.filter(type => type !== SERVICE_REQUEST_SEARCH_TYPE);
    }
  }
  user.sourceVisibility = { sql: fragments.map(fragment => fragment.sql).join(' AND ') || 'TRUE', bindings: fragments.flatMap(fragment => fragment.bindings) };
}

const PORTAL_RECORD_TYPES: readonly SearchObjectType[] = ['project', 'project_phase', 'project_task', 'asset'];

/**
 * The portal rules for one record type as a predicate over the index row, or undefined when no
 * subject is a portal user. Where the authorized relation has not masked hidden task descriptions,
 * only tasks whose description is visible are admitted.
 */
function portalRecordSql(
  knex: Knex,
  user: SearchAclPrincipal,
  type: PortalRecordType,
  relationDecided: boolean,
): SqlFragment | undefined {
  if (!requiresPortalScope(user)) return undefined;
  const scopes = peekPortalScope(user);
  if (!scopes || !user.tenant) return DENY_ALL;
  const { query, idColumn, projectAlias } = portalRecordQuery(knex, user.tenant, scopes, type);
  query.select(idColumn).whereRaw(`?? = ${INDEX_OBJECT_UUID}`, [idColumn]);
  if (type === 'project_task' && !relationDecided) {
    query.whereRaw('?', [portalTaskFieldSql(knex, projectAlias, 'description')]);
  }
  const compiled = query.toSQL();
  return { sql: `EXISTS (${compiled.sql})`, bindings: [...compiled.bindings] };
}

function andSql(first: SqlFragment, second: SqlFragment | undefined): SqlFragment {
  return second
    ? { sql: `(${first.sql}) AND (${second.sql})`, bindings: [...first.bindings, ...second.bindings] }
    : first;
}

/** Live portal check of one row, for the per-row verifiers; true when no subject is a portal user. */
async function portalRecordVisible(
  knex: Knex,
  user: SearchAclPrincipal,
  type: PortalRecordType,
  id: string,
): Promise<boolean> {
  if (!requiresPortalScope(user)) return true;
  const scopes = await loadPortalScope(knex, user);
  if (!scopes || !user.tenant || !UUID_PATTERN.test(id)) return false;
  return (await portalVisibleRecords(knex, user.tenant, scopes, type, [id])).has(id);
}

function compileRecordVisibilitySql(user: SearchAclPrincipal, onlyType: SearchObjectType): SqlFragment {
  if (!user.tenant) return { sql: 'FALSE', bindings: [] };
  const scopedClientIds = clientIdsForObjectType(user.clientAccess, onlyType) ?? undefined;
  const clientAllowed = (alias: string) => scopedClientIds
    ? `${alias}.client_id = ANY(?::uuid[])`
    : 'TRUE';
  const projectExists = (projectId: string) => `EXISTS (
    SELECT 1 FROM projects p
    WHERE p.tenant = ?::uuid AND p.project_id::text = ${projectId}
      AND ${clientAllowed('p')}
  )`;
  const projectJoin = `EXISTS (
    SELECT 1 FROM projects p
    WHERE p.tenant = ?::uuid AND p.project_id = pp.project_id
      AND ${clientAllowed('p')}
  )`;
  const assignedUserId = `(CASE
    WHEN jsonb_typeof(assignee) = 'string' THEN nullif(assignee #>> '{}', '')
    WHEN jsonb_typeof(assignee) = 'object' THEN CASE
      WHEN jsonb_typeof(assignee->'user_id') IS NOT NULL AND jsonb_typeof(assignee->'user_id') <> 'null'
        THEN CASE WHEN jsonb_typeof(assignee->'user_id') = 'string' THEN nullif(assignee->>'user_id', '') END
      WHEN jsonb_typeof(assignee->'userId') IS NOT NULL AND jsonb_typeof(assignee->'userId') <> 'null'
        THEN CASE WHEN jsonb_typeof(assignee->'userId') = 'string' THEN nullif(assignee->>'userId', '') END
      WHEN jsonb_typeof(assignee->'id') = 'string' THEN nullif(assignee->>'id', '')
    END
  END)`;
  const types: Array<{ type: SearchObjectType; sql: string; clientBinding?: boolean }> = [
    { type: 'project', sql: projectExists('s.object_id'), clientBinding: true },
    { type: 'project_phase', sql: `EXISTS (
      SELECT 1 FROM project_phases pp
      WHERE pp.tenant = ?::uuid AND pp.phase_id::text = s.object_id
        AND ${projectJoin}
    )`, clientBinding: true },
    { type: 'project_task', sql: `EXISTS (
      SELECT 1 FROM project_tasks pt
      JOIN project_phases pp ON pp.tenant = pt.tenant AND pp.phase_id = pt.phase_id
      WHERE pt.tenant = ?::uuid AND pt.task_id::text = s.object_id
        AND ${projectJoin}
    )`, clientBinding: true },
    { type: 'project_task_comment', sql: `EXISTS (
      SELECT 1 FROM project_task_comments ptc
      JOIN project_tasks pt ON pt.tenant = ptc.tenant AND pt.task_id = ptc.task_id
      JOIN project_phases pp ON pp.tenant = pt.tenant AND pp.phase_id = pt.phase_id
      WHERE ptc.tenant = ?::uuid AND ptc.task_comment_id::text = s.object_id
        AND ptc.deleted_at IS NULL AND ${projectJoin}
    )`, clientBinding: true },
    { type: 'workflow_task', sql: `EXISTS (
      SELECT 1 FROM workflow_tasks wt
      WHERE wt.tenant = ?::uuid AND wt.task_id::text = s.object_id
        AND CASE WHEN jsonb_typeof(wt.assigned_users) = 'array' THEN (
          jsonb_array_length(wt.assigned_users) = 0 OR NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(wt.assigned_users) assignee
            WHERE ${assignedUserId} IS NOT NULL
          ) OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(wt.assigned_users) assignee
            WHERE ${assignedUserId} = ?
          )
        ) ELSE TRUE END
    )` },
    { type: 'status', sql: `EXISTS (
      SELECT 1 FROM statuses st
      WHERE st.tenant = ?::uuid AND st.name = s.object_id AND st.status_type = 'ticket'
    )` },
  ];
  const bindings: unknown[] = [];
  const predicates = types.filter(({ type }) => type === onlyType).map(({ type, sql, clientBinding }) => {
    bindings.push(user.tenant);
    if (type === 'workflow_task') {
      bindings.push(user.userId);
    } else {
      if (['project_phase', 'project_task', 'project_task_comment'].includes(type)) bindings.push(user.tenant);
      if (clientBinding && scopedClientIds) bindings.push(scopedClientIds);
    }
    return `(${sql})`;
  });
  return { sql: predicates[0] ?? 'FALSE', bindings };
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

      if (await verifier.verifier(knex, user, row)) {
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
    .where('c.publish_state', 'published')
    .whereRaw('?', [mainStreamThreadSql(knex, 'ct')]);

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
    .whereRaw('?', [mainStreamThreadSql(knex, 'ct')])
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
    .whereRaw('?', [mainStreamCommentSql(knex, 'comments')])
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
  if (!(await portalRecordVisible(knex, user, 'project', row.id))) return false;
  return projectVisibleToPrincipal(knex, user, 'project', row.id);
};

const verifyProjectPhase: SearchVisibilityVerifier = async (knex, user, row) => {
  if (!(await portalRecordVisible(knex, user, 'project_phase', row.id))) return false;
  const phase = await tenantScopedRoot<{ project_id: string }>(knex, user, 'project_phases')
    .select('project_id')
    .where('phase_id', row.id)
    .first();
  if (!phase) return false;
  return projectVisibleToPrincipal(knex, user, 'project_phase', phase.project_id);
};

const verifyProjectTask: SearchVisibilityVerifier = async (knex, user, row) => {
  if (!user.tenant) return false;
  if (!(await portalRecordVisible(knex, user, 'project_task', row.id))) return false;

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
  if (!user.isInternal || !user.tenant || requiresPortalScope(user)) return false;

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
  if (!(await portalRecordVisible(knex, user, 'asset', row.id))) return false;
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

/** Every subject a row must satisfy: one, or two for act-as. */
function subjectUserIds(user: SearchAclPrincipal): string[] {
  return [...new Set([user.userId, ...(user.policySubjects ?? []).map((entry) => entry.user.user_id)])];
}

const verifyDocument: SearchVisibilityVerifier = async (knex, user, row) => {
  if (!user.tenant) return false;
  const tenant = user.tenant;
  const document = await tenantScopedRoot<IDocument>(knex, user, 'documents')
    .select('*')
    .where('document_id', row.id)
    .first();
  if (!document) return false;
  for (const userId of subjectUserIds(user)) {
    if ((await deniedTaskDescriptionDrafts(knex, tenant, userId, [row.id])).has(row.id)) return false;
  }
  if (!(await clientOwnedRecordVisible(knex, user, 'document', row.id))) return false;

  // Parent task restrictions also apply to ordinary staff. Load the real actor
  // so portal identity and project field rules match document serving.
  const apiKeys = new Map((user.policySubjects ?? []).map((entry) => [
    entry.user.user_id,
    entry.user.apiKeyId ?? entry.user.api_key_id ?? null,
  ]));
  for (const userId of subjectUserIds(user)) {
    const principal = await tenantDb(knex, tenant).table('users')
      .where({ user_id: userId })
      .first<IUser & { apiKeyId?: string | null; api_key_id?: string | null }>();
    if (!principal) return false;
    if (isClientUserType(principal.user_type) && principal.contact_id) {
      const contact = await tenantDb(knex, tenant).table('contacts')
        .where({ contact_name_id: principal.contact_id }).first('client_id');
      principal.clientId = contact?.client_id ?? undefined;
    }
    const apiKeyId = apiKeys.get(userId);
    if (apiKeyId) Object.assign(principal, { apiKeyId, api_key_id: apiKeyId });
    const run = async (trx: Knex.Transaction) =>
      (await authorizeAndRedactDocuments(trx, tenant, { ...principal, tenant }, [{ ...document }])).length === 1;
    if (!(await knex.transaction(run))) return false;
  }
  return true;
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

/**
 * A portal reader reads published `client` and `public` articles that are unrestricted or name
 * their client, decided from the article as stored now. An index row with no source article
 * is not readable.
 */
function portalKbArticleQuery(knex: Knex, principal: SearchAclPrincipal, tenant: string): Knex.QueryBuilder {
  const articles = tenantDb(knex, tenant).table('kb_articles as kb')
    .select('kb.article_id')
    .where('kb.status', 'published')
    .whereIn('kb.audience', [...EXTERNAL_AUDIENCES]);
  applyKbArticleClientScopeSql(articles, {
    articleAlias: 'kb',
    clientIds: principal.clientAccess?.mode === 'scoped' ? [...principal.clientAccess.clientIds] : [],
    tenant,
  });
  return articles;
}

const verifyKbArticle: SearchVisibilityVerifier = async (knex, user, row) => {
  if (!hasClientAccess(user, 'kb_article', null)) return false;
  if (user.isInternal === false) {
    if (!user.tenant) return false;
    if (!UUID_PATTERN.test(row.id)) return false;
    return Boolean(await portalKbArticleQuery(knex, user, user.tenant).where('kb.article_id', row.id).first());
  }
  if (!user.tenant || restrictedAudienceReader(user) === undefined) return true;
  const article = await tenantScopedRoot<{ audience: string | null; client_scope: string | null }>(knex, user, 'kb_articles')
    .select('audience', 'client_scope')
    .where('article_id', row.id)
    .first();
  if (!article) return false;
  return canReadKnowledgeBaseArticle(
    knex,
    user.tenant,
    { user_id: user.userId, user_type: user.isInternal ? 'internal' : 'client' },
    { article_id: row.id, audience: article.audience, client_scope: article.client_scope },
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

const submissionReadScopes = new WeakMap<SearchAclPrincipal, Promise<ServiceRequestReadScope[] | null>>();

/** One read scope per subject, or null when any subject's policy does not admit submissions. */
function getSubmissionReadScopes(
  knex: Knex,
  user: SearchAclPrincipal,
  identity?: IUserWithRoles,
  requestCache?: AuthorizationRequestCache,
): Promise<ServiceRequestReadScope[] | null> {
  const cached = submissionReadScopes.get(user);
  if (cached) return cached;
  const pending = (async () => {
    const tenant = user.tenant;
    if (!tenant || !user.permissions.includes('service_request:read')) return null;
    if (identity && identity.tenant !== tenant) return null;
    const caller = identity ?? user.policySubjects?.[0]?.user ?? await tenantScopedRoot<Pick<IUserWithRoles, 'user_id' | 'user_type' | 'contact_id'>>(
      knex, user, 'users',
    ).select('user_id', 'user_type', 'contact_id').where('user_id', user.userId).first();
    if (!caller || caller.user_id !== user.userId) return null;
    const others = (user.policySubjects ?? []).slice(1).map((entry) => entry.user);
    const scopes = [await createServiceRequestReadScope(knex, tenant, caller, { requestCache })];
    for (const other of others) scopes.push(await createServiceRequestReadScope(knex, tenant, other));
    return scopes;
  })();
  submissionReadScopes.set(user, pending);
  return pending;
}

export async function prepareSearchServiceRequests(
  knex: Knex,
  user: SearchAclPrincipal,
  identity: IUserWithRoles,
  requestCache: AuthorizationRequestCache,
): Promise<void> {
  const clientIds = clientIdsForObjectType(user.clientAccess, SERVICE_REQUEST_SEARCH_TYPE);
  try {
    const scopes = await getSubmissionReadScopes(knex, user, identity, requestCache);
    user.serviceRequestSearch = scopes ? prepareServiceRequestSearchAccess(knex, scopes, clientIds) : undefined;
  } catch {
    // A failed source/policy resolution closes this type before matching.
    user.serviceRequestSearch = undefined;
  }
}

async function verifyServiceRequestSubmission(knex: Knex, user: SearchAclPrincipal, row: SearchVisibilityRow): Promise<boolean> {
  try {
    const scopes = await getSubmissionReadScopes(knex, user);
    if (!scopes) return false;
    const tenant = scopes[0].tenant;
    const source = serviceRequestSearchSource(knex, tenant, clientIdsForObjectType(user.clientAccess, row.type));
    const acl = indexAclPredicateSql(user);
    const index = tenantDb(knex, tenant).table('app_search_index as s').select(knex.raw('1'))
      .where('s.object_type', SERVICE_REQUEST_SEARCH_TYPE)
      .whereRaw(currentServiceRequestIndexRow('s'))
      .whereRaw(acl.sql, acl.bindings as Knex.RawBinding[]);
    const submission = await selectServiceRequestSearchContent(knex, source)
      .where('submission.submission_id', row.id).whereExists(index).first();
    if (!submission) return false;
    for (const scope of scopes) {
      const [projected] = await projectReadableServiceRequestRows(knex, scope, [submission]);
      if (!projected?.url || !projected.source_updated_at) return false;
    }
    return true;
  } catch {
    return false;
  }
}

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
    case 'service_request_submission':
      registerSearchVisibilityVerifier(objectType, verifyServiceRequestSubmission);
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

const builtinVerifiers = new Map([...visibilityVerifiers].map(([type, registration]) => [type, registration.verifier]));

/** False once a registration has replaced the built-in verifier, which is then authoritative for the type. */
export function hasBuiltinSearchVisibility(type: SearchObjectType): boolean {
  return visibilityVerifiers.get(type)?.verifier === builtinVerifiers.get(type);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADMIT_ALL: SqlFragment = { sql: 'TRUE', bindings: [] };
const DENY_ALL: SqlFragment = { sql: 'FALSE', bindings: [] };
/** `s.object_id` as a uuid. Joins cast this side so the source table's id index stays usable. */
export const INDEX_OBJECT_UUID = "CASE WHEN s.object_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN s.object_id::uuid END";

/** The index row's source record still exists and, under a client restriction, belongs to an allowed client. */
function liveSourceSql(
  knex: Knex,
  principal: SearchAclPrincipal,
  table: string,
  keyColumn: string,
  clientIds: readonly string[] | null,
): SqlFragment {
  if (!principal.tenant) return DENY_ALL;
  const query = tenantDb(knex, principal.tenant).table(`${table} as owned`)
    .select('owned.tenant').whereRaw(`?? = ${INDEX_OBJECT_UUID}`, [`owned.${keyColumn}`]);
  if (clientIds !== null) query.whereIn('owned.client_id', [...clientIds]);
  const compiled = query.toSQL();
  return { sql: `EXISTS (${compiled.sql})`, bindings: [...compiled.bindings] };
}

/** Pending task-description images stay private to their uploader, for every subject. */
function pendingDraftExclusionSql(knex: Knex, principal: SearchAclPrincipal, tenant: string): SqlFragment {
  const userIds = subjectUserIds(principal);
  const sessions = tenantDb(knex, tenant).table('project_task_description_upload_sessions as draft')
    .select('draft.tenant')
    .whereRaw('draft.document_ids @> to_jsonb(s.object_id::text)')
    .where((builder) => {
      builder.where('draft.state', 'discarded');
      for (const userId of userIds) builder.orWhereRaw('draft.created_by IS DISTINCT FROM ?::uuid', [userId]);
    })
    .toSQL();
  return { sql: `NOT EXISTS (${sessions.sql})`, bindings: [...sessions.bindings] };
}

const staffDocumentAccess = new WeakMap<
  SearchAclPrincipal,
  { readers: StaffDocumentReader[]; mergedClients: MergedClients }
>();

/**
 * What the unrestricted staff document predicate needs: each subject's parent permissions. A single
 * subject's are the principal's own; act-as intersects those, so each side is asked again.
 */
async function prepareStaffDocumentAccess(knex: Knex, user: SearchAclPrincipal): Promise<void> {
  const tenant = user.tenant;
  if (!tenant || requiresPortalScope(user) || restrictedAudienceReader(user) !== undefined) return;
  const subjects = user.policySubjects ?? [];
  const resources = ['ticket', 'project', 'project_task', 'asset'] as const;
  const readers = await Promise.all(
    (subjects.length > 1 ? subjects.map((entry) => entry.user) : [null]).map(async (subject) => {
      const [ticketRead, projectRead, projectTaskRead, assetRead] = await Promise.all(resources.map((resource) => (
        subject
          ? hasPermission({ ...subject, tenant }, resource, 'read', knex)
          : user.permissions.includes(`${resource}:read`)
      )));
      return { userId: subject?.user_id ?? user.userId, ticketRead, projectRead, projectTaskRead, assetRead };
    }),
  );
  staffDocumentAccess.set(user, { readers, mergedClients: await loadMergedClients(tenantDb(knex, tenant)) });
}

function compileDocumentVisibilitySql(
  knex: Knex,
  principal: SearchAclPrincipal,
  relationDecided: boolean,
): SqlFragment | undefined {
  // Seat document reads also require kernel redaction/attached-ticket guards.
  if (!relationDecided && restrictedAudienceReader(principal) !== undefined) return undefined;
  if (!principal.tenant) return DENY_ALL;
  const ids = clientIdsForObjectType(principal.clientAccess, 'document');
  const document = tenantDb(knex, principal.tenant).table('documents as d')
    .select('d.document_id').whereRaw(`d.document_id = ${INDEX_OBJECT_UUID}`);
  // Where the authorized relation has not decided the record, this predicate is the decision: it
  // must deny what the canonical document check denies on parent and attachment state.
  if (!relationDecided) {
    const access = staffDocumentAccess.get(principal);
    if (!access) return undefined;
    applyStaffDocumentReadSql(document, knex, { tenant: principal.tenant, documentAlias: 'd', ...access });
  }
  let ownership: SqlFragment = ADMIT_ALL;
  if (ids !== null) {
    const owner = clientResolvers.clientSql(knex, 'document_entity', {
      discriminatorRef: 'da.entity_type', idRef: 'da.entity_id', tenantRef: 'da.tenant', tenant: principal.tenant,
    });
    if (!owner) return undefined;
    const associations = tenantDb(knex, principal.tenant).table('document_associations as da')
      .select('da.document_id', { client_id: owner });
    // The manifest resolver defines every association's owner. Group that one
    // uncorrelated relation: exactly one distinct client is required, matching
    // clientScopeFromClients, regardless of association order or indirect kind.
    const ownerSql = associations.toSQL();
    ownership = {
      sql: `s.object_id IN (
        WITH document_owners AS MATERIALIZED (${ownerSql.sql})
        SELECT document_id::text FROM document_owners GROUP BY document_id
        HAVING count(DISTINCT client_id) = 1 AND min(client_id::text) = ANY(?::text[])
      )`,
      bindings: [...ownerSql.bindings, [...ids]],
    };
  }
  const drafts = pendingDraftExclusionSql(knex, principal, principal.tenant);
  const query = document.toSQL();
  return {
    sql: `(EXISTS (${query.sql}) AND ${ownership.sql} AND ${drafts.sql})`,
    bindings: [...query.bindings, ...ownership.bindings, ...drafts.bindings],
  };
}

/**
 * SQL counterpart of a built-in verifier, or undefined when only the verifier can decide.
 * Record policy beyond client ownership is applied by the authorized search relation.
 */
function defaultCompiler(objectType: SearchObjectType): VisibilityCompiler | undefined {
  switch (SEARCH_TYPE_POLICY[objectType].authorize) {
    case 'project':
    case 'project_phase':
    case 'project_task':
      return (knex, principal, relationDecided) => andSql(
        compileRecordVisibilitySql(principal, objectType),
        portalRecordSql(knex, principal, objectType as PortalRecordType, relationDecided),
      );
    case 'project_task_comment':
      return (_knex, principal) => (requiresPortalScope(principal)
        ? DENY_ALL
        : compileRecordVisibilitySql(principal, objectType));
    case 'workflow_task':
    case 'status':
      return (_knex, principal) => compileRecordVisibilitySql(principal, objectType);
    case 'permissionOnly':
      return (_knex, principal) => (hasClientAccess(principal, objectType, null) ? ADMIT_ALL : DENY_ALL);
    case 'kb_article':
      return (knex, principal) => {
        if (!hasClientAccess(principal, objectType, null)) return DENY_ALL;
        if (principal.isInternal === false) {
          if (!principal.tenant) return DENY_ALL;
          const readable = portalKbArticleQuery(knex, principal, principal.tenant)
            .whereRaw(`kb.article_id = ${INDEX_OBJECT_UUID}`)
            .toSQL();
          return {
            sql: `EXISTS (${readable.sql})`,
            bindings: [...readable.bindings],
          };
        }
        return restrictedAudienceReader(principal) === undefined ? ADMIT_ALL : undefined;
      };
    case 'asset':
      return (knex, principal, relationDecided) => andSql(
        liveSourceSql(knex, principal, 'assets', 'asset_id', clientIdsForObjectType(principal.clientAccess, objectType)),
        portalRecordSql(knex, principal, 'asset', relationDecided),
      );
    case 'schedule_entry':
      return (knex, principal) => (clientIdsForObjectType(principal.clientAccess, objectType) === null
        ? liveSourceSql(knex, principal, 'schedule_entries', 'entry_id', null)
        : undefined);
    case 'document':
      return compileDocumentVisibilitySql;
    case 'clientOwned':
      return (knex, principal) => {
        const ids = clientIdsForObjectType(principal.clientAccess, objectType);
        if (ids === null) return ADMIT_ALL;
        if (objectType !== 'client' && objectType !== 'contact' && objectType !== 'interaction') return undefined;
        const source = CLIENT_SCOPE_SOURCES[objectType];
        return liveSourceSql(knex, principal, source.table, source.keyColumn, ids);
      };
    // Tickets take the ticket read policy and submissions their own read scope.
    case 'ticket':
    case 'ticket_comment':
    case 'service_request_submission':
      return undefined;
  }
}

// SQL counterparts are attached to their default registration. Replacements never inherit them.
for (const [objectType, registration] of visibilityVerifiers) {
  registration.compiler = defaultCompiler(objectType);
}
