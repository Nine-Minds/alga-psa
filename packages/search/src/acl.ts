import { isClientUserType, isMspPrincipalUserType } from '@alga-psa/types';
import logger from '@alga-psa/core/logger';
import { canSearchProjectLinks } from '@alga-psa/authorization/projectSearchAuthorization';
import { canSearchTicketOrigins } from '@alga-psa/authorization/ticketSearchAuthorization';
import { tenantDb } from '@alga-psa/db';
import User from '@alga-psa/db/models/user';
import type { IDocument, IUser, IUserWithRoles } from '@alga-psa/types';
import { authorizeAndRedactDocuments } from '@alga-psa/shared/lib/documentAuthorization';
import { deniedTaskDescriptionDrafts } from '@alga-psa/shared/lib/taskDescriptionDraftAuthorization';
import type { Knex } from 'knex';
import {
  commentAudienceSql,
  isCommentAudience,
  admitCommentAudienceReader,
  mainStreamCommentCondition,
  mainStreamCommentSql,
  mainStreamThreadSql,
} from '@alga-psa/shared/lib/commentAudience';
import { contentAudiencesVisibleTo, isContentAudienceVisible, type ContentAudienceReader } from '@alga-psa/shared/lib/contentAudience';

import type { AclMetadata, SearchObjectType } from '@alga-psa/types';
import { EXTERNAL_AUDIENCES, clientResolvers, RequestLocalAuthorizationCache, type AuthorizationRequestCache } from '@alga-psa/authorization/kernel';
import { canReadKnowledgeBaseArticle } from '@alga-psa/authorization/knowledgeBaseReadAuthorization';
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

import { resolveClientScopes, CLIENT_SCOPE_SOURCES, type ClientScopedObjectType } from './clientScope';
import { createTicketReadScope, narrowTicketQueryToReadable } from '@alga-psa/authorization/ticketReadAuthorization';

export interface ComposedAclHints {
  visibleToUserIds: string[];
  visibleToRoles: string[];
  isInternalOnly: boolean;
  isPrivate: boolean;
  clientScopeId?: string;
  requiredPermission?: string;
}

/**
 * Client visibility for a search principal. `all` means unrestricted. `scoped` means the principal
 * may only see rows whose `client_scope_id` is in `clientIds`, on every object type: client-portal
 * users (their own client). `by_resource` is an internal user whose authorization-bundle rules
 * restrict clients per resource: each entry of `clientIdsByResource` bounds the search types of that
 * resource only (see SEARCH_TYPE_RESOURCE); a resource with no entry is unrestricted, and an empty
 * set means nothing of that resource is readable. The explicit mode, never an empty array standing
 * for "unrestricted", is what lets the SQL predicate and the per-row verifiers agree;
 * `resolveClientAccess` is the only place that decides it.
 *
 * `boardIds` is a second, independent restriction: when present, ticket rows (and ticket comments)
 * are limited to those boards, whatever the client mode.
 */
export type ClientAccess =
  | { mode: 'all'; boardIds?: string[] }
  | { mode: 'scoped'; clientIds: string[]; boardIds?: string[] }
  | { mode: 'by_resource'; clientIdsByResource: Readonly<Record<string, readonly string[]>>; boardIds?: string[] };

/** The authorization resource whose `read` rules bound the clients of each client-bounded search type. */
export const SEARCH_TYPE_RESOURCE: Readonly<Record<string, string>> = {
  ticket: 'ticket',
  ticket_comment: 'ticket',
  project: 'project',
  project_phase: 'project',
  project_task: 'project',
  project_task_comment: 'project',
  asset: 'asset',
  client: 'client',
  contact: 'contact',
  document: 'document',
  interaction: 'interaction',
  time_entry: 'time_entry',
  service_request_submission: 'service_request_submission',
};

/** The clients `access` allows for rows of `objectType`; null when that type is not client-restricted. */
export function clientIdsForObjectType(access: ClientAccess | undefined, objectType: string): readonly string[] | null {
  if (!access || access.mode === 'all') return null;
  if (access.mode === 'scoped') return access.clientIds;
  const resource = SEARCH_TYPE_RESOURCE[objectType];
  return resource !== undefined ? access.clientIdsByResource[resource] ?? null : null;
}

export interface SearchAclPrincipal {
  canSearchTicketOrigins?: boolean;
  canSearchProjectLinks?: boolean;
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

type VisibilityCompiler = (knex: Knex, principal: SearchAclPrincipal) => SqlFragment | undefined;
interface VisibilityRegistration { verifier: SearchVisibilityVerifier; compiler?: VisibilityCompiler }
const visibilityVerifiers = new Map<SearchObjectType, VisibilityRegistration>();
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

/**
 * Object types whose client scope is strict: for a scoped principal a NULL `client_scope_id` is
 * NOT tenant-wide, it is "unknown owner" and must be hidden. These are the types whose records
 * belong to a client (tickets and their comments, and the five indexed from the table manifest's
 * client declarations). Unrestricted principals still see them. Shared by the SQL predicate (so
 * counts and result pages agree) and the per-row verifiers.
 */
export const STRICT_CLIENT_SCOPE_OBJECT_TYPES: readonly string[] = [
  'ticket',
  'ticket_comment',
  'client',
  'contact',
  'interaction',
  'document',
  'time_entry',
  'service_request_submission',
];

/** Object types whose rows belong to a ticket, and so to the ticket's board. */
const BOARD_SCOPED_OBJECT_TYPES: readonly string[] = ['ticket', 'ticket_comment'];

const NULL_SCOPE_OR_IN_SET =
  '((client_scope_id IS NULL AND NOT (object_type = ANY(?::text[]))) OR client_scope_id = ANY(?::uuid[]))';

/** Client-scope predicate: one set for every type (`scoped`), or each resource's set for its own types (`by_resource`). */
function clientScopeSql(access: ClientAccess): SqlFragment {
  if (access.mode === 'all') return { sql: 'TRUE', bindings: [] };
  if (access.mode === 'scoped') {
    return { sql: NULL_SCOPE_OR_IN_SET, bindings: [[...STRICT_CLIENT_SCOPE_OBJECT_TYPES], access.clientIds] };
  }
  const clauses: string[] = [];
  const bindings: unknown[] = [];
  for (const [resource, clientIds] of Object.entries(access.clientIdsByResource)) {
    const types = Object.entries(SEARCH_TYPE_RESOURCE).filter(([, r]) => r === resource).map(([type]) => type);
    if (types.length === 0) continue;
    clauses.push(`(NOT (object_type = ANY(?::text[])) OR ${NULL_SCOPE_OR_IN_SET})`);
    bindings.push(types, [...STRICT_CLIENT_SCOPE_OBJECT_TYPES], [...clientIds]);
  }
  return clauses.length === 0 ? { sql: 'TRUE', bindings: [] } : { sql: clauses.join(' AND '), bindings };
}

/** The internal principal's organization when it is not owning-tenant staff; undefined when no audience restriction applies. */
function restrictedAudienceReader(user: SearchAclPrincipal): ContentAudienceReader | null | undefined {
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
  const clientAccess = user.clientAccess ?? { mode: 'all' };
  const clientScope = clientScopeSql(clientAccess);
  const commentAudience = commentAudienceIndexSql(user);
  const kbAudience = kbAudienceIndexSql(user);
  const kbClientScope = kbClientScopeIndexSql(user);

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
      ...kbClientScope.bindings,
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

  return {
    userId: user.user_id,
    canSearchTicketOrigins: user.tenant
      ? await canSearchTicketOrigins(knex, user.tenant, user, requestCache)
      : false,
    canSearchProjectLinks: user.tenant
      ? await canSearchProjectLinks(knex, user.tenant, user, requestCache)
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
  if (visibilityVerifiers.get('ticket_comment')?.verifier !== defaultTicketVerifiers.get('ticket_comment')) {
    return deny('custom ticket_comment verifier registered');
  }
  try {
    const scope = await createTicketReadScope(knex, tenant, identity, requestCache);
    const tickets = tenantDb(knex, tenant).table('tickets as t').select('t.ticket_id').whereIn('t.ticket_id', [...ticketIds]);
    await narrowTicketQueryToReadable(knex, scope, tickets, 't');
    return ticketCommentAdmissionSql(knex, { ...user, tenant }, tickets, { matchIndexedParent: true });
  } catch (error) {
    return deny(`policy resolution failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Bind compilation to the active verifier; a replacement without a compiler uses the scan. */
export async function prepareSearchVisibility(knex: Knex, user: SearchAclPrincipal, identity: IUserWithRoles, allowedTypes: readonly SearchObjectType[], requestCache = new RequestLocalAuthorizationCache()): Promise<void> {
  const fragments: SqlFragment[] = [];
  user.fallbackTypes = [];
  for (const [type, registration] of visibilityVerifiers) {
    if (!allowedTypes.includes(type)) continue;
    const fragment = await registration.compiler?.(knex, user);
    if (fragment) fragments.push({ sql: `(s.object_type <> ? OR (${fragment.sql}))`, bindings: [type, ...fragment.bindings] });
    else user.fallbackTypes.push(type);
  }
  if (user.tenant && allowedTypes.some(type => type === 'ticket' || type === 'ticket_comment')) {
    try {
      const scope = await createTicketReadScope(knex, user.tenant, identity, requestCache);
      const tickets = tenantDb(knex, user.tenant).table('tickets as t').select('t.ticket_id');
      await narrowTicketQueryToReadable(knex, scope, tickets, 't');
      const readable = tickets.toSQL();
      const ticketSql: SqlFragment = { sql: `EXISTS (SELECT 1 FROM (${readable.sql}) readable WHERE readable.ticket_id = CASE WHEN s.object_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN s.object_id::uuid END)`, bindings: [...readable.bindings] };
      const commentSql = ticketCommentAdmissionSql(knex, { ...user, tenant: user.tenant }, tickets, { matchIndexedParent: false });
      // A custom registration remains authoritative; these predicates belong only to the built-ins.
      for (const [type, fragment] of [['ticket', ticketSql], ['ticket_comment', commentSql]] as const) {
        if (visibilityVerifiers.get(type)?.verifier !== defaultTicketVerifiers.get(type)) continue;
        fragments.push({ sql: `(s.object_type <> ? OR (${fragment.sql}))`, bindings: [type, ...fragment.bindings] });
        user.fallbackTypes = user.fallbackTypes.filter(candidate => candidate !== type);
      }
    } catch {
      // A failed policy resolution cannot admit ticket metadata or influence counts.
      fragments.push({ sql: "s.object_type NOT IN ('ticket', 'ticket_comment')", bindings: [] });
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

function compileRecordVisibilitySql(user: SearchAclPrincipal, onlyType: SearchObjectType): SqlFragment {
  if (!user.tenant) return { sql: 'FALSE', bindings: [] };
  const scopedClientIds = clientIdsForObjectType(user.clientAccess, onlyType) ?? undefined;
  const clientAllowed = (alias: string) => scopedClientIds
    ? `(${alias}.client_id IS NULL OR ${alias}.client_id = ANY(?::uuid[]))`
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

export async function verifyResultVisibility<TRow extends SearchVisibilityRow>(
  knex: Knex,
  user: SearchAclPrincipal,
  rows: TRow[],
): Promise<TRow[]> {
  const visibleRows: TRow[] = [];

  for (const row of rows) {
    const verifier = visibilityVerifiers.get(row.type);
    if (!verifier) {
      visibleRows.push(row);
      continue;
    }

    if (await verifier.verifier(knex, user, row)) {
      visibleRows.push(row);
    } else {
      emitAclDrift(row, user);
    }
  }

  return visibleRows;
}

function hasClientAccess(user: SearchAclPrincipal, objectType: SearchObjectType, clientId: string | null | undefined): boolean {
  const allowed = clientIdsForObjectType(user.clientAccess, objectType);
  if (allowed === null) return true;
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

/** The live audience check: the shared predicate for `reader`, over the comment as stored now. */
async function commentVisibleToReader(knex: Knex, user: SearchAclPrincipal, commentId: string, reader: ContentAudienceReader | null): Promise<boolean> {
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

/**
 * Strict client-scope check for tickets. Unlike `hasClientAccess` (null client = tenant-wide for
 * most entity types), a ticket with no client is never visible to a scoped principal: the
 * principal can only prove access to a client it is scoped to. Fails closed for legacy index rows
 * whose `client_scope_id` is NULL.
 */
function hasTicketClientAccess(
  user: SearchAclPrincipal,
  objectType: 'ticket' | 'ticket_comment',
  clientId: string | null | undefined,
): boolean {
  return hasClientAccess(user, objectType, clientId);
}

// The source verifier checks live client/board ownership. The shared full
// ticket policy, including portal contact visibility, is applied before page
// and count SQL by prepareSearchVisibility.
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
  return hasTicketClientAccess(user, objectType, row.client_id);
}

async function projectClientIdForProject(
  knex: Knex,
  user: SearchAclPrincipal,
  projectId: string,
): Promise<string | null | undefined> {
  const row = await tenantScopedRoot<{ client_id: string | null }>(knex, user, 'projects')
    .select('client_id')
    .where('project_id', projectId)
    .first();
  return row?.client_id;
}

registerSearchVisibilityVerifier('ticket', async (knex, user, row) => {
  return ticketVisibleToPrincipal(knex, user, 'ticket', row.id);
});

registerSearchVisibilityVerifier('ticket_comment', async (knex, user, row) => {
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
});

registerSearchVisibilityVerifier('project', async (knex, user, row) => {
  const clientId = await projectClientIdForProject(knex, user, row.id);
  return clientId !== undefined && hasClientAccess(user, 'project', clientId);
});

registerSearchVisibilityVerifier('project_phase', async (knex, user, row) => {
  const phase = await tenantScopedRoot<{ project_id: string }>(knex, user, 'project_phases')
    .select('project_id')
    .where('phase_id', row.id)
    .first();
  if (!phase) return false;
  const clientId = await projectClientIdForProject(knex, user, phase.project_id);
  return clientId !== undefined && hasClientAccess(user, 'project_phase', clientId);
});

registerSearchVisibilityVerifier('project_task', async (knex, user, row) => {
  if (!user.tenant) return false;

  const db = tenantDb(knex, user.tenant);
  const query = db.table<{ project_id: string }>('project_tasks as pt')
    .select('pp.project_id')
    .where('pt.task_id', row.id)
    .first();
  db.tenantJoin(query, 'project_phases as pp', 'pp.phase_id', 'pt.phase_id');

  const task = await query;
  if (!task) return false;
  const clientId = await projectClientIdForProject(knex, user, task.project_id);
  return clientId !== undefined && hasClientAccess(user, 'project_task', clientId);
});

registerSearchVisibilityVerifier('project_task_comment', async (knex, user, row) => {
  if (!user.tenant) return false;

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
  const clientId = await projectClientIdForProject(knex, user, comment.project_id);
  return clientId !== undefined && hasClientAccess(user, 'project_task_comment', clientId);
});

/**
 * Client-owned types: a narrowed principal must prove the record's client from the source, with the
 * same manifest-driven resolution the indexers use, so a row whose index scope is stale or missing
 * cannot be reached. Unrestricted principals skip it (no query).
 */
async function clientOwnedRecordVisible(
  knex: Knex,
  user: SearchAclPrincipal,
  objectType: ClientScopedObjectType,
  objectId: string,
): Promise<boolean> {
  const allowed = clientIdsForObjectType(user.clientAccess, objectType);
  if (allowed === null) return true;
  if (!user.tenant) return false;
  const scope = (await resolveClientScopes(knex, user.tenant, objectType, [objectId])).get(objectId) ?? null;
  return scope !== null && allowed.includes(scope);
}

for (const objectType of ['client', 'contact', 'interaction', 'time_entry'] as const) {
  registerSearchVisibilityVerifier(objectType, (knex, user, row) =>
    clientOwnedRecordVisible(knex, user, objectType, row.id));
}

registerSearchVisibilityVerifier('document', async (knex, user, row) => {
  if (!user.tenant) return false;
  const document = await tenantScopedRoot<{ document_id: string; created_by: string | null; is_client_visible: boolean | null }>(knex, user, 'documents')
    .select('*')
    .where('document_id', row.id)
    .first();
  if (!document) return false;
  if ((await deniedTaskDescriptionDrafts(knex, user.tenant, user.userId, [row.id])).has(row.id)) return false;
  if (!(await clientOwnedRecordVisible(knex, user, 'document', row.id))) return false;
  // Parent task restrictions also apply to ordinary staff. Load the real actor
  // so portal identity and project field rules match document serving.
  const tenant = user.tenant;
  const principal = await tenantDb(knex, tenant).table('users').where({ user_id: user.userId }).first<IUser>();
  if (!principal) return false;
  if (isClientUserType(principal.user_type) && principal.contact_id) {
    const contact = await tenantDb(knex, tenant).table('contacts')
      .where({ contact_name_id: principal.contact_id }).first('client_id');
    principal.clientId = contact?.client_id ?? undefined;
  }
  return knex.transaction(async (trx) =>
    (await authorizeAndRedactDocuments(trx, tenant, principal, [document as unknown as IDocument])).length === 1);
});

// An article the kernel does not let this principal read is dropped even if its index row is stale or has no audience.
// A principal no rule narrows (staff, the common case) is answered with no statement.
registerSearchVisibilityVerifier('kb_article', async (knex, user, row) => {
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
});

const submissionReadScopes = new WeakMap<SearchAclPrincipal, Promise<ServiceRequestReadScope | null>>();

function getSubmissionReadScope(
  knex: Knex,
  user: SearchAclPrincipal,
  identity?: IUserWithRoles,
  requestCache?: AuthorizationRequestCache,
): Promise<ServiceRequestReadScope | null> {
  const cached = submissionReadScopes.get(user);
  if (cached) return cached;
  const pending = (async () => {
    if (!user.tenant || !user.permissions.includes('service_request:read')) return null;
    const principal = identity ?? await tenantScopedRoot<Pick<IUserWithRoles, 'user_id' | 'user_type' | 'contact_id'>>(
      knex, user, 'users',
    ).select('user_id', 'user_type', 'contact_id').where('user_id', user.userId).first();
    if (!principal || principal.user_id !== user.userId || (identity && identity.tenant !== user.tenant)) return null;
    return createServiceRequestReadScope(knex, user.tenant, principal, { requestCache });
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
    const scope = await getSubmissionReadScope(knex, user, identity, requestCache);
    user.serviceRequestSearch = scope ? prepareServiceRequestSearchAccess(knex, scope, clientIds) : undefined;
  } catch {
    // A failed source/policy resolution closes this type before matching.
    user.serviceRequestSearch = undefined;
  }
}

async function verifyServiceRequestSubmission(knex: Knex, user: SearchAclPrincipal, row: SearchVisibilityRow): Promise<boolean> {
  try {
    const scope = await getSubmissionReadScope(knex, user);
    if (!scope) return false;
    const source = serviceRequestSearchSource(knex, scope.tenant, clientIdsForObjectType(user.clientAccess, row.type));
    const acl = indexAclPredicateSql(user);
    const index = tenantDb(knex, scope.tenant).table('app_search_index as s').select(knex.raw('1'))
      .where('s.object_type', SERVICE_REQUEST_SEARCH_TYPE)
      .whereRaw(currentServiceRequestIndexRow('s'))
      .whereRaw(acl.sql, acl.bindings as Knex.RawBinding[]);
    const submission = await selectServiceRequestSearchContent(knex, source)
      .where('submission.submission_id', row.id).whereExists(index).first();
    if (!submission) return false;
    const [projected] = await projectReadableServiceRequestRows(knex, scope, [submission]);
    return !!projected?.url && !!projected.source_updated_at;
  } catch {
    return false;
  }
}

registerSearchVisibilityVerifier(SERVICE_REQUEST_SEARCH_TYPE, verifyServiceRequestSubmission);

registerSearchVisibilityVerifier('workflow_task', async (knex, user, row) => {
  const task = await tenantScopedRoot<{ assigned_users: unknown }>(knex, user, 'workflow_tasks')
    .select('assigned_users')
    .where('task_id', row.id)
    .first();
  if (!task) return false;

  const assignedUsers = parseAssignedUsers(task.assigned_users);
  return assignedUsers.length === 0 || assignedUsers.includes(user.userId);
});

// Statuses are tenant-wide reference data. The SQL layer already enforces the
// required_permission gate; this record-level check drops rows whose source
// status was removed (defence-in-depth against a missed STATUS_DELETED event,
// e.g. from a bulk seeding path that does not publish per-status events).
registerSearchVisibilityVerifier('status', async (knex, user, row) => {
  // Status search rows are keyed by name (ticket statuses only, deduped
  // across boards), so the existence check matches on name, not status_id.
  const status = await tenantScopedRoot<{ name: string }>(knex, user, 'statuses')
    .select('name')
    .where('name', row.id)
    .andWhere('status_type', 'ticket')
    .first();
  return Boolean(status);
});

const defaultTicketVerifiers = new Map(['ticket', 'ticket_comment'].map(type => [type, visibilityVerifiers.get(type as SearchObjectType)!.verifier]));

// SQL counterparts are attached to their default registration. Replacements never inherit them.
for (const type of ['project', 'project_phase', 'project_task', 'project_task_comment', 'workflow_task', 'status'] as const) {
  visibilityVerifiers.get(type)!.compiler = (_knex, principal) => compileRecordVisibilitySql(principal, type);
}
for (const type of ['client', 'contact', 'interaction'] as const) {
  visibilityVerifiers.get(type)!.compiler = (knex, principal) => {
    const ids = clientIdsForObjectType(principal.clientAccess, type);
    if (ids === null) return { sql: 'TRUE', bindings: [] };
    if (!principal.tenant) return { sql: 'FALSE', bindings: [] };
    const source = CLIENT_SCOPE_SOURCES[type];
    const query = tenantDb(knex, principal.tenant).table(`${source.table} as owned`)
      .select('owned.tenant').whereRaw('??::text = s.object_id', [`owned.${source.keyColumn}`])
      .whereIn('owned.client_id', [...ids]).toSQL();
    return { sql: `EXISTS (${query.sql})`, bindings: [...query.bindings] };
  };
}

visibilityVerifiers.get('document')!.compiler = (knex, principal) => {
  // Seat document reads also require kernel redaction/attached-ticket guards.
  if (restrictedAudienceReader(principal) !== undefined) return undefined;
  if (!principal.tenant) return { sql: 'FALSE', bindings: [] };
  const ids = clientIdsForObjectType(principal.clientAccess, 'document');
  const document = tenantDb(knex, principal.tenant).table('documents as d')
    .select('d.document_id').whereRaw("d.document_id = CASE WHEN s.object_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN s.object_id::uuid END");
  let ownership: SqlFragment = { sql: 'TRUE', bindings: [] };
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
  const query = document.toSQL();
  return { sql: `(EXISTS (${query.sql}) AND ${ownership.sql})`, bindings: [...query.bindings, ...ownership.bindings] };
};
