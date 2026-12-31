import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  isClientUserType,
  isMspPrincipalUserType,
  type IDocument,
  type ITicket,
  type IUser,
  type SearchObjectType,
} from '@alga-psa/types';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  builtinClosedFields,
  bundleRulesRestrict,
  compileResourceReadAuthorizationSql,
  createAuthorizationKernel,
  polymorphicClientsHook,
  resolveAppliedBuiltinResolvers,
  type AuthorizationSubject,
  type BundleNarrowingRule,
  type RelationshipRule,
  type RelationshipSqlAdapter,
} from '@alga-psa/authorization/kernel';
import { builtinResolversRestrict } from '@alga-psa/authorization/kernel/builtinRuleResolvers';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import { resolveAuthorizationSubject } from '@alga-psa/authorization/subject';
import { canReadPublishedKnowledgeBase } from '@alga-psa/authorization/knowledgeBasePermissions';
import {
  createTicketReadScope,
  readableTicketIds,
  type TicketReadScope,
} from '@alga-psa/authorization/ticketReadAuthorization';
import { toTicketAuthorizationRecord } from '@alga-psa/authorization/ticketRecordAuthorization';
import { toProjectAuthorizationRecord } from '@alga-psa/authorization/projectReadAuthorization';
import {
  authorizeAssetsForAction,
  createAssetReadContextWithRules,
} from '@alga-psa/authorization/assetReadAuthorization';
import {
  CLIENTLESS_WORK_ITEM_TYPES,
  createScheduleEntryReadScope,
  unreadableScheduleEntryIds,
  type ScheduleEntryReadScope,
} from '@alga-psa/authorization/scheduleEntryReadAuthorization';
import {
  isReadFieldHidden,
  isRecordFieldHidden,
  isResourceHidden,
  projectReadableRecord,
} from '@alga-psa/authorization/recordProjection';
import {
  authorizeDocumentsWithRedactions,
  createDocumentRelationshipSqlAdapter,
} from '@alga-psa/shared/lib/documentAuthorization';
import { commentAudienceVisibleSql, mainStreamThreadSql } from '@alga-psa/shared/lib/commentAudience';
import { loadMergedClients } from '@alga-psa/shared/lib/callClients';
import { restrictTicketOriginSearch } from '@alga-psa/shared/lib/tickets/restrictTicketOriginSearch';
import logger from '@alga-psa/core/logger';

import {
  INDEX_OBJECT_UUID,
  aclPredicateSql,
  hasBuiltinSearchVisibility,
  restrictedAudienceReader,
  visibleCommentsForReader,
  type SearchAclPrincipal,
  type SearchPolicySubject,
} from './acl';
import {
  applyPortalRecordScope,
  loadPortalScope,
  portalTaskFieldSql,
  portalVisibleRecords,
  requiresPortalScope,
  type PortalRecordType,
} from './portalRecordScope';
import type { ContactVisibilityContext } from '@alga-psa/authorization/portal/visibility';
import { flattenBlockNote, flattenJsonbPayload, truncateForIndex } from './normalize';
import { parseQuery, type ParsedSearchQuery, type SearchQueryOptions } from './query';

const SEARCH_INDEX_COLUMNS = [
  'tenant',
  'object_type',
  'object_id',
  'parent_type',
  'parent_id',
  'title',
  'subtitle',
  'body',
  'url',
  'metadata',
  'visible_to_user_ids',
  'visible_to_roles',
  'is_internal_only',
  'is_private',
  'client_scope_id',
  'required_permission',
  'search_vector',
  'source_updated_at',
] as const;

const REDACTED_TITLE_PLACEHOLDER = '\u2014';

const TICKET_FAMILY: readonly SearchObjectType[] = ['ticket', 'ticket_comment'];
const PROJECT_FAMILY: readonly SearchObjectType[] = ['project', 'project_phase', 'project_task', 'project_task_comment'];
const ASSET_FAMILY: readonly SearchObjectType[] = ['asset'];
const DOCUMENT_FAMILY: readonly SearchObjectType[] = ['document'];
const SCHEDULE_FAMILY: readonly SearchObjectType[] = ['schedule_entry'];

export const DEFAULT_FULL_CANDIDATE_BATCH_SIZE = 250;
export const DEFAULT_TYPEAHEAD_CANDIDATE_LIMIT = 100;
export const DEFAULT_MAX_FALLBACK_CANDIDATES = 10_000;

interface SqlRelation {
  sql: string;
  bindings: Knex.RawBinding[];
}

interface CandidateIndexRow {
  object_type: SearchObjectType;
  object_id: string;
  parent_id: string | null;
  title: string;
  subtitle: string | null;
  body: string | null;
  metadata: Record<string, unknown> | string | null;
}

interface AdmittedRowProjection {
  object_type: SearchObjectType;
  object_id: string;
  title: string | null;
  vector_title: string | null;
  subtitle: string | null;
  body: string | null;
  metadata: Record<string, unknown> | null;
  rebuild_vector: boolean;
}

interface ResolvedSubjectPolicy {
  entry: SearchPolicySubject;
  subject: AuthorizationSubject;
  rules: BundleNarrowingRule[];
}

type FamilyPlan =
  | { kind: 'empty' }
  | { kind: 'sql'; branches: SqlRelation[] }
  | {
      kind: 'fallback';
      family: string;
      types: SearchObjectType[];
      prefilterRelation?: SqlRelation;
      authorize: (batch: readonly CandidateIndexRow[]) => Promise<AdmittedRowProjection[]>;
    };

export interface AuthorizedSearchIndexInput {
  /** Request-local lookups shared with principal resolution and source read policies. */
  requestCache?: RequestLocalAuthorizationCache;
  knex: Knex;
  tenant: string;
  query: string;
  allowedTypes: readonly SearchObjectType[];
  acl: SearchAclPrincipal;
  baseSearchIndex?: SearchQueryOptions['searchIndex'];
  /**
   * `'full'` (default): scans any JS/redaction fallback families in keyset-bounded batches to
   * preserve exact full-search counts and pagination.
   * `'typeahead'`: applies a tight relevance/recency-ordered bounded candidate window for
   * JS/redaction fallback families so typeahead remains fast on large tenants.
   */
  mode?: 'full' | 'typeahead';
  /** Bounded per-batch LIMIT for fallback candidate scanning (defaults to 250 full / 100 typeahead). */
  candidateBatchSize?: number;
  /** Safety ceiling on scanned fallback candidates per family in full mode (default 10,000; fails closed if exceeded). */
  maxFallbackCandidates?: number;
}

export interface AuthorizedSearchIndexResult {
  searchIndex: SearchQueryOptions['searchIndex'];
  allowedTypes: SearchObjectType[];
  /** Types whose record policy `searchIndex` has already applied. */
  decidedTypes: SearchObjectType[];
}

function compactJoin(values: Array<string | null | undefined>): string | undefined {
  const joined = values.map((value) => (typeof value === 'string' ? value.trim() : '')).filter(Boolean).join(' | ');
  return joined || undefined;
}

function parseMetadata(value: CandidateIndexRow['metadata']): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return value;
}

function baseRelationSql(
  knex: Knex,
  tenant: string,
  baseSearchIndex?: SearchQueryOptions['searchIndex'],
): SqlRelation {
  if (baseSearchIndex) {
    return { sql: baseSearchIndex.sql, bindings: [...baseSearchIndex.bindings] };
  }
  const scoped = tenantDb(knex, tenant).table('app_search_index').select('*').toSQL();
  return {
    sql: `(${scoped.sql}) s`,
    bindings: scoped.bindings as Knex.RawBinding[],
  };
}

function buildBranchFromBase(knex: Knex, base: SqlRelation): Knex.QueryBuilder {
  return knex
    .from(knex.raw(base.sql, base.bindings))
    .select(SEARCH_INDEX_COLUMNS.map((c) => `s.${c}`));
}

function queryToSqlRelation(query: Knex.QueryBuilder): SqlRelation {
  const compiled = query.toSQL();
  return {
    sql: `(${compiled.sql})`,
    bindings: [...compiled.bindings] as Knex.RawBinding[],
  };
}

function unionBranchesAsRelation(branches: readonly SqlRelation[]): SqlRelation | undefined {
  if (branches.length === 0) return undefined;
  return {
    sql: `(${branches.map((b) => b.sql).join(' UNION ALL ')}) s`,
    bindings: branches.flatMap((b) => b.bindings),
  };
}

function subjectRestrictsResource(subject: SearchPolicySubject, resource: string): boolean {
  if (!subject.hasPolicyRules) return false;
  if (subject.rules && subject.rules.length > 0 && bundleRulesRestrict([...subject.rules], resource, 'read')) {
    return true;
  }
  if (
    subject.subject
    && (
      builtinResolversRestrict({ subject: subject.subject, resource: { type: resource, action: 'read' } })
      || builtinClosedFields({ subject: subject.subject, resource: { type: resource, action: 'read' } }).length > 0
    )
  ) {
    return true;
  }
  // When policySubjects was constructed with hasPolicyRules=true but rules were not cached on the subject, fail closed by evaluating canonically.
  if (!subject.rules) return true;
  return false;
}

function hasResourceReadRedactions(
  subject: AuthorizationSubject | null,
  rules: readonly BundleNarrowingRule[],
  resourceType: string,
): boolean {
  if (rules.some((rule) => rule.resource === resourceType && rule.action === 'read' && (rule.redactedFields?.length ?? 0) > 0)) {
    return true;
  }
  if (!subject) return false;
  return builtinClosedFields({ subject, resource: { type: resourceType, action: 'read' } }).length > 0;
}

async function resolveSubjectPolicy(
  knex: Knex,
  tenant: string,
  entry: SearchPolicySubject,
  resourceType: string,
  requestCache: RequestLocalAuthorizationCache,
): Promise<ResolvedSubjectPolicy> {
  const apiKeyId = entry.user.apiKeyId ?? entry.user.api_key_id ?? null;
  const subject = entry.subject ?? (await resolveAuthorizationSubject(knex, {
    tenant,
    user: entry.user,
    apiKeyId,
    requestCache,
  }));
  const rules = entry.rules
    ? [...entry.rules]
    : await resolveBundleNarrowingRulesForEvaluation(knex, {
        subject,
        resource: { type: resourceType, action: 'read' },
        requestCache,
        knex,
      });
  return { entry, subject, rules };
}

function determineReplacedTypes(
  allowedTypes: readonly SearchObjectType[],
  acl: SearchAclPrincipal,
): {
  replacedTypes: SearchObjectType[];
  ticketTypes: SearchObjectType[];
  projectTypes: SearchObjectType[];
  assetTypes: SearchObjectType[];
  documentTypes: SearchObjectType[];
  scheduleTypes: SearchObjectType[];
} {
  const subjects = acl.policySubjects ?? [];
  if (subjects.length === 0) {
    return { replacedTypes: [], ticketTypes: [], projectTypes: [], assetTypes: [], documentTypes: [], scheduleTypes: [] };
  }

  const allowedSet = new Set(allowedTypes);
  // A replaced verifier decides its type alone; the built-in relation is not inherited.
  const pick = (family: readonly SearchObjectType[]) =>
    family.filter((t) => allowedSet.has(t) && hasBuiltinSearchVisibility(t));

  const needTicket =
    acl.isInternal === false
    || restrictedAudienceReader(acl) !== undefined
    || subjects.some((s) => subjectRestrictsResource(s, 'ticket'));
  // Portal contact visibility narrows projects and assets for every client-type subject, rules or not.
  const portal = requiresPortalScope(acl);
  const needProject = portal || subjects.some((s) => subjectRestrictsResource(s, 'project'));
  const needAsset = portal || subjects.some((s) => subjectRestrictsResource(s, 'asset'));
  const needDocument =
    acl.isInternal === false
    || restrictedAudienceReader(acl) !== undefined
    || subjects.some(
      (s) =>
        subjectRestrictsResource(s, 'document')
        || subjectRestrictsResource(s, 'asset')
        // A document attached to a ticket or task is only as readable as that parent.
        || subjectRestrictsResource(s, 'ticket')
        || subjectRestrictsResource(s, 'project')
        || Boolean(s.subject && resolveAppliedBuiltinResolvers({ subject: s.subject, resource: { type: 'document', action: 'read' } }).length > 0),
    );
  const needSchedule = subjects.some((s) => subjectRestrictsResource(s, 'schedule_entry'));

  const ticketTypes = needTicket ? pick(TICKET_FAMILY) : [];
  const projectTypes = needProject ? pick(PROJECT_FAMILY) : [];
  const assetTypes = needAsset ? pick(ASSET_FAMILY) : [];
  const documentTypes = needDocument ? pick(DOCUMENT_FAMILY) : [];
  const scheduleTypes = needSchedule ? pick(SCHEDULE_FAMILY) : [];

  const replacedTypes = [
    ...ticketTypes,
    ...projectTypes,
    ...assetTypes,
    ...documentTypes,
    ...scheduleTypes,
  ];
  return { replacedTypes, ticketTypes, projectTypes, assetTypes, documentTypes, scheduleTypes };
}

/**
 * Bounded candidate pre-fetch for fallback families that require JS authorization or per-record
 * redaction projection. Always includes an explicit ORDER BY and LIMIT — never an unbounded SELECT.
 */
async function fetchCandidateBatch(
  knex: Knex,
  tenant: string,
  parsed: ParsedSearchQuery,
  types: readonly SearchObjectType[],
  acl: SearchAclPrincipal,
  sourceRelation: SqlRelation,
  options: {
    mode: 'full' | 'typeahead';
    limit: number;
    cursor?: { objectType: SearchObjectType; objectId: string };
  },
): Promise<CandidateIndexRow[]> {
  if (types.length === 0 || options.limit <= 0) return [];
  const aclPredicate = aclPredicateSql(acl);
  const searchIndex = restrictTicketOriginSearch(
    sourceRelation,
    acl.canSearchTicketOrigins === true,
  );

  const cursorSql =
    options.mode === 'full' && options.cursor
      ? 'AND (s.object_type, s.object_id) > (?::text, ?::text)'
      : '';
  const cursorBindings: Knex.RawBinding[] =
    options.mode === 'full' && options.cursor
      ? [options.cursor.objectType, options.cursor.objectId]
      : [];

  const orderBySql =
    options.mode === 'typeahead'
      ? `
        ORDER BY
          CASE
            WHEN q.identifier IS NOT NULL
              AND lower(coalesce(s.metadata->>'identifier', '')) = q.identifier
            THEN 1000
            WHEN q.identifier IS NOT NULL
              AND lower(coalesce(s.metadata->>'identifier', '')) LIKE q.identifier || '%'
            THEN 900
            ELSE (
              (
                ts_rank_cd(s.search_vector, q.tsq)
                + CASE WHEN q.prefix_tsq IS NOT NULL THEN ts_rank_cd(s.search_vector, q.prefix_tsq) * 0.7 ELSE 0 END
                + GREATEST(
                    similarity(s.title, q.raw),
                    similarity(coalesce(s.subtitle, ''), q.raw)
                  ) * 0.4
              )
              * GREATEST(
                  exp(-EXTRACT(epoch FROM (now() - s.source_updated_at)) / (90 * 86400)),
                  0.05
                )
            )
          END DESC,
          s.source_updated_at DESC,
          s.object_type ASC,
          s.object_id ASC
      `
      : 'ORDER BY s.object_type ASC, s.object_id ASC';

  const result = await knex.raw<{ rows: CandidateIndexRow[] }>(
    `
      WITH q AS (
        SELECT
          websearch_to_tsquery('english', ?) AS tsq,
          CASE WHEN ?::text IS NULL THEN NULL ELSE to_tsquery('english', ?::text) END AS prefix_tsq,
          ?::text AS raw,
          ?::text AS identifier
      )
      SELECT
        s.object_type,
        s.object_id,
        s.parent_id,
        s.title,
        s.subtitle,
        s.body,
        s.metadata
      FROM ${searchIndex.sql}
      CROSS JOIN q
      WHERE s.object_type = ANY(?::text[])
        AND ${aclPredicate.sql}
        ${cursorSql}
        AND (
          s.search_vector @@ q.tsq
          OR (q.prefix_tsq IS NOT NULL AND s.search_vector @@ q.prefix_tsq)
          OR s.title ILIKE '%' || q.raw || '%'
          OR coalesce(s.subtitle, '') ILIKE '%' || q.raw || '%'
          OR s.title % q.raw
          OR coalesce(s.subtitle, '') % q.raw
          OR (
            q.identifier IS NOT NULL
            AND lower(coalesce(s.metadata->>'identifier', '')) = q.identifier
          )
          OR (
            q.identifier IS NOT NULL
            AND lower(coalesce(s.metadata->>'identifier', '')) LIKE q.identifier || '%'
          )
        )
      ${orderBySql}
      LIMIT ?
    `,
    [
      parsed.raw,
      parsed.prefixTsquery,
      parsed.prefixTsquery,
      parsed.raw,
      parsed.identifier ?? null,
      ...searchIndex.bindings,
      [...types],
      ...aclPredicate.bindings,
      ...cursorBindings,
      options.limit,
    ] as Knex.RawBinding[],
  );
  return result.rows;
}

async function scanFallbackFamily(
  knex: Knex,
  tenant: string,
  parsed: ParsedSearchQuery,
  acl: SearchAclPrincipal,
  base: SqlRelation,
  plan: Extract<FamilyPlan, { kind: 'fallback' }>,
  options: {
    mode: 'full' | 'typeahead';
    batchSize: number;
    maxCandidates: number;
  },
): Promise<AdmittedRowProjection[]> {
  const sourceRelation = plan.prefilterRelation ?? base;

  if (options.mode === 'typeahead') {
    const batch = await fetchCandidateBatch(knex, tenant, parsed, plan.types, acl, sourceRelation, {
      mode: 'typeahead',
      limit: options.batchSize,
    });
    if (batch.length === 0) return [];
    return plan.authorize(batch);
  }

  const admitted: AdmittedRowProjection[] = [];
  let cursor: { objectType: SearchObjectType; objectId: string } | undefined;
  let totalScanned = 0;

  for (;;) {
    const remainingBudget = options.maxCandidates - totalScanned;
    const fetchLimit = Math.min(options.batchSize, remainingBudget + 1);
    const batch = await fetchCandidateBatch(knex, tenant, parsed, plan.types, acl, sourceRelation, {
      mode: 'full',
      limit: fetchLimit,
      cursor,
    });
    if (batch.length === 0) break;

    if (batch.length > remainingBudget) {
      logger.warn('[SearchACL] search.fallback_candidate_limit_exceeded; failing closed', {
        metric: 'search.fallback_candidate_limit_exceeded',
        tenant,
        userId: acl.userId,
        family: plan.family,
        maxCandidates: options.maxCandidates,
      });
      throw new Error(`Fallback search authorization candidate ceiling (${options.maxCandidates}) exceeded for ${plan.family}`);
    }

    totalScanned += batch.length;
    const batchAdmitted = await plan.authorize(batch);
    admitted.push(...batchAdmitted);

    if (batch.length < fetchLimit) break;
    const last = batch[batch.length - 1]!;
    cursor = { objectType: last.object_type, objectId: last.object_id };
  }

  return admitted;
}

function unmaskedRow(row: Pick<CandidateIndexRow, 'object_type' | 'object_id'>): AdmittedRowProjection {
  return {
    object_type: row.object_type,
    object_id: row.object_id,
    title: null,
    vector_title: null,
    subtitle: null,
    body: null,
    metadata: null,
    rebuild_vector: false,
  };
}

/**
 * The portal rules for rows a fallback verifier admitted: drop what the portal subjects cannot read,
 * and withhold a hidden task description from the rows that stay.
 */
async function applyPortalToAdmitted(
  knex: Knex,
  tenant: string,
  portal: readonly ContactVisibilityContext[],
  candidates: readonly CandidateIndexRow[],
  admitted: AdmittedRowProjection[],
): Promise<AdmittedRowProjection[]> {
  if (portal.length === 0 || admitted.length === 0) return admitted;
  const types: PortalRecordType[] = ['project', 'project_phase', 'project_task', 'asset'];
  const visible = new Map(await Promise.all(types.map(async (type) => [
    type as SearchObjectType,
    await portalVisibleRecords(
      knex, tenant, portal, type,
      admitted.filter((row) => row.object_type === type).map((row) => row.object_id),
    ),
  ] as const)));
  const candidateByKey = new Map(candidates.map((row) => [`${row.object_type}:${row.object_id}`, row]));

  return admitted.flatMap((row) => {
    const record = visible.get(row.object_type)?.get(row.object_id);
    if (!record) return [];
    if (row.object_type !== 'project_task' || record.descriptionVisible) return [row];
    if (row.rebuild_vector) return [{ ...row, body: null }];
    const candidate = candidateByKey.get(`${row.object_type}:${row.object_id}`)!;
    return [{
      ...row,
      title: candidate.title,
      vector_title: candidate.title,
      subtitle: candidate.subtitle,
      body: null,
      metadata: parseMetadata(candidate.metadata),
      rebuild_vector: true,
    }];
  });
}

// ---------------------------------------------------------------------------
// Ticket & ticket_comment canonical adapter (F005, F015) — SQL-compiled + batched fallback
// ---------------------------------------------------------------------------

function ticketSqlAdapter(alias: string): RelationshipSqlAdapter {
  return {
    idColumn: `${alias}.ticket_id`,
    ownerColumn: `${alias}.entered_by`,
    clientColumn: `${alias}.client_id`,
    boardColumn: `${alias}.board_id`,
    contactColumn: `${alias}.contact_name_id`,
    billingProfileColumn: `${alias}.billing_profile_id`,
    watchListColumn: `${alias}.attributes`,
    contactGroupColumn: `${alias}.contact_group_id`,
    teamColumn: `${alias}.assigned_team_id`,
    applyAssignedUsers(query, userIds) {
      const ids = Array.from(new Set(userIds.filter((value) => typeof value === 'string' && value.length > 0)));
      if (ids.length === 0) query.whereRaw('1 = 0');
      else query.whereIn(`${alias}.assigned_to`, ids);
    },
  };
}

function compileTicketScopeOnto(
  builder: Knex.QueryBuilder,
  scope: TicketReadScope,
  alias: string,
): boolean {
  // Nothing can narrow this reader (the ticket read scope's unrestricted fast path).
  if (scope.subject === null) return true;
  const builtinRules: RelationshipRule[] =
    scope.contactVisibility === undefined ? [] : [{ template: 'contact_visibility' }];
  const compiled = compileResourceReadAuthorizationSql(builder, {
    resourceType: 'ticket',
    action: 'read',
    builtinRules,
    bundleRules: scope.rules,
    ctx: {
      subject: scope.subject,
      selectedBoardIds: scope.selectedBoardIds,
      contactVisibility: scope.contactVisibility,
      adapter: ticketSqlAdapter(alias),
    },
  });
  return compiled.supported;
}

function buildTicketSqlBranches(
  knex: Knex,
  tenant: string,
  acl: SearchAclPrincipal,
  base: SqlRelation,
  ticketTypes: readonly SearchObjectType[],
  scopes: readonly TicketReadScope[],
): SqlRelation[] {
  const branches: SqlRelation[] = [];

  if (ticketTypes.includes('ticket')) {
    const q = buildBranchFromBase(knex, base)
      .join('tickets as auth_t', function joinTicket() {
        this.on('auth_t.tenant', '=', 's.tenant')
          .andOn(knex.raw('auth_t.ticket_id::text = s.object_id'));
      })
      .where('auth_t.tenant', tenant)
      .where('s.object_type', 'ticket');

    for (const scope of scopes) {
      compileTicketScopeOnto(q, scope, 'auth_t');
    }
    branches.push(queryToSqlRelation(q));
  }

  if (ticketTypes.includes('ticket_comment')) {
    const reader = acl.isInternal
      ? restrictedAudienceReader(acl)
      : { kind: 'requester' as const, tenant };

    // A bound seat user with no live assignment (`reader === null`) sees zero ticket comments.
    if (reader !== null) {
      const q = buildBranchFromBase(knex, base)
        .join('comments as auth_c', function joinComment() {
          this.on('auth_c.tenant', '=', 's.tenant')
            .andOn(knex.raw('auth_c.comment_id::text = s.object_id'));
        })
        .join('tickets as auth_t', function joinCommentTicket() {
          this.on('auth_t.tenant', '=', 'auth_c.tenant')
            .andOn('auth_t.ticket_id', '=', 'auth_c.ticket_id');
        })
        .leftJoin('comment_threads as auth_ct', function joinThread() {
          this.on('auth_ct.tenant', '=', 'auth_c.tenant')
            .andOn('auth_ct.thread_id', '=', 'auth_c.thread_id');
        })
        .where('auth_c.tenant', tenant)
        .where('auth_t.tenant', tenant)
        .where('s.object_type', 'ticket_comment')
        .whereNull('auth_c.deleted_at')
        .where('auth_c.publish_state', 'published')
        .whereRaw('?', [mainStreamThreadSql(knex, 'auth_ct')]);

      if (!acl.isInternal) {
        q.whereRaw('COALESCE(auth_c.is_internal, false) = false');
      }

      if (reader !== undefined) {
        q.leftJoin('comments as auth_rc', function joinRootComment() {
            this.on('auth_rc.tenant', '=', 'auth_ct.tenant')
              .andOn('auth_rc.comment_id', '=', 'auth_ct.root_comment_id');
          })
          .whereRaw('(?)', [
            commentAudienceVisibleSql(knex, reader, {
              thread: 'auth_ct',
              root: 'auth_rc',
              comment: 'auth_c',
              ownerTenant: 'auth_c.tenant',
              ownerClient: 'auth_t.client_id',
            }),
          ]);
      }

      for (const scope of scopes) {
        compileTicketScopeOnto(q, scope, 'auth_t');
      }
      branches.push(queryToSqlRelation(q));
    }
  }

  return branches;
}

async function planTicketFamily(
  knex: Knex,
  tenant: string,
  acl: SearchAclPrincipal,
  base: SqlRelation,
  subjects: readonly SearchPolicySubject[],
  ticketTypes: readonly SearchObjectType[],
  requestCache: RequestLocalAuthorizationCache,
): Promise<FamilyPlan> {
  if (ticketTypes.length === 0) return { kind: 'empty' };

  const scopes = await Promise.all(
    subjects.map((subjectEntry, index) =>
      // The request's own cache serves the first subject, so its portal membership loads once.
      createTicketReadScope(knex, tenant, subjectEntry.user, index === 0 ? requestCache : new RequestLocalAuthorizationCache()),
    ),
  );

  const probe = knex.queryBuilder();
  const allCompiled = scopes.every((scope) => compileTicketScopeOnto(probe.clone(), scope, 'auth_t'));
  const anyRedactions = scopes.some((scope) => hasResourceReadRedactions(scope.subject, scope.rules, 'ticket'));

  if (allCompiled && !anyRedactions) {
    const branches = buildTicketSqlBranches(knex, tenant, acl, base, ticketTypes, scopes);
    return branches.length > 0 ? { kind: 'sql', branches } : { kind: 'empty' };
  }

  const prefilterBranches = allCompiled
    ? buildTicketSqlBranches(knex, tenant, acl, base, ticketTypes, scopes)
    : undefined;
  if (prefilterBranches && prefilterBranches.length === 0) {
    return { kind: 'empty' };
  }

  return {
    kind: 'fallback',
    family: 'ticket',
    types: [...ticketTypes],
    prefilterRelation: prefilterBranches ? unionBranchesAsRelation(prefilterBranches) : undefined,
    authorize: (batch) => authorizeTicketFamily(knex, tenant, acl, subjects, batch, scopes),
  };
}

interface LiveTicketRow {
  ticket_id: string;
  ticket_number: string | null;
  title: string | null;
  client_id: string | null;
  board_id: string | null;
  assigned_to: string | null;
  entered_by: string | null;
  assigned_team_id: string | null;
  contact_name_id: string | null;
  contact_group_id: string | null;
  billing_profile_id: string | null;
  attributes: Record<string, unknown> | null;
  client_name: string | null;
}

async function authorizeTicketFamily(
  knex: Knex,
  tenant: string,
  acl: SearchAclPrincipal,
  subjects: readonly SearchPolicySubject[],
  candidates: readonly CandidateIndexRow[],
  preloadedScopes?: readonly TicketReadScope[],
): Promise<AdmittedRowProjection[]> {
  if (candidates.length === 0) return [];

  const ticketCandidates = candidates.filter((c) => c.object_type === 'ticket');
  const commentCandidates = candidates.filter((c) => c.object_type === 'ticket_comment');

  // Verify live comments (deleted/unpublished/internal/audience) in ONE batched query.
  let commentById = new Map<string, { ticket_id: string; is_internal: boolean | null }>();
  if (commentCandidates.length > 0) {
    const commentIds = commentCandidates.map((c) => c.object_id);
    const reader = acl.isInternal
      ? restrictedAudienceReader(acl)
      : { kind: 'requester' as const, tenant };
    commentById = await visibleCommentsForReader(knex, acl, commentIds, reader);
  }

  const allTicketIds = [
    ...new Set([
      ...ticketCandidates.map((c) => c.object_id),
      ...[...commentById.values()].map((c) => c.ticket_id),
    ]),
  ];
  if (allTicketIds.length === 0) return [];

  const scoped = tenantDb(knex, tenant);
  const ticketQuery = scoped.table('tickets as t');
  scoped.tenantJoin(ticketQuery, 'clients as c', 'c.client_id', 't.client_id', { type: 'left' });
  const liveTickets = (await ticketQuery
    .whereIn('t.ticket_id', allTicketIds)
    .select(
      't.ticket_id',
      't.ticket_number',
      't.title',
      't.client_id',
      't.board_id',
      't.assigned_to',
      't.entered_by',
      't.assigned_team_id',
      't.contact_name_id',
      't.contact_group_id',
      't.billing_profile_id',
      't.attributes',
      'c.client_name',
    )) as LiveTicketRow[];
  const ticketById = new Map(liveTickets.map((t) => [t.ticket_id, t]));
  if (ticketById.size === 0) return [];

  // Intersect across all policy subjects (1 normal, 2 act-as); union redactions per record.
  const admittedTicketRedactions = new Map<string, Set<string>>();
  for (const id of ticketById.keys()) admittedTicketRedactions.set(id, new Set());

  for (let subjectIndex = 0; subjectIndex < subjects.length; subjectIndex += 1) {
    const subjectEntry = subjects[subjectIndex]!;
    const scope =
      preloadedScopes?.[subjectIndex]
      ?? (await createTicketReadScope(knex, tenant, subjectEntry.user, new RequestLocalAuthorizationCache()));
    const hasRedactions = hasResourceReadRedactions(scope.subject, scope.rules, 'ticket');
    const remainingIds = [...admittedTicketRedactions.keys()];
    if (remainingIds.length === 0) break;

    if (!hasRedactions) {
      const readable = await readableTicketIds(knex, scope, remainingIds);
      for (const id of remainingIds) {
        if (!readable.has(id)) admittedTicketRedactions.delete(id);
      }
    } else {
      const subject = scope.subject!;
      const kernel = createAuthorizationKernel({
        builtinProvider: new BuiltinAuthorizationKernelProvider({
          relationshipRules: scope.contactVisibility === undefined ? [] : [{ template: 'contact_visibility' }],
        }),
        bundleProvider: new BundleAuthorizationKernelProvider({ resolveRules: async () => scope.rules }),
        rbacEvaluator: async () => true,
      });

      const decisions = await Promise.all(
        remainingIds.map(async (ticketId) => {
          const ticket = ticketById.get(ticketId);
          if (!ticket) return { ticketId, allowed: false, redactedFields: [] as string[] };
          const decision = await kernel.authorizeResource({
            subject,
            resource: { type: 'ticket', action: 'read', id: ticketId },
            record: toTicketAuthorizationRecord(ticket as unknown as Partial<ITicket>),
            selectedBoardIds: scope.selectedBoardIds,
            contactVisibility: scope.contactVisibility,
            requestCache: scope.requestCache,
            knex,
          });
          return {
            ticketId,
            allowed: decision.allowed,
            redactedFields: decision.redactedFields ?? [],
          };
        }),
      );

      for (const d of decisions) {
        if (!d.allowed) {
          admittedTicketRedactions.delete(d.ticketId);
        } else {
          const set = admittedTicketRedactions.get(d.ticketId);
          if (set) for (const field of d.redactedFields) set.add(field);
        }
      }
    }
  }

  const out: AdmittedRowProjection[] = [];

  for (const candidate of ticketCandidates) {
    const redactionSet = admittedTicketRedactions.get(candidate.object_id);
    if (!redactionSet) continue;
    const redactedFields = [...redactionSet];
    if (redactedFields.length === 0) {
      out.push(unmaskedRow(candidate));
      continue;
    }

    const ticket = ticketById.get(candidate.object_id);
    if (!ticket) continue;
    const projected = projectReadableRecord('ticket', { ...ticket }, redactedFields);
    if (projected === null) continue;

    const meta = parseMetadata(candidate.metadata);
    const identifier = typeof projected.ticket_number === 'string' && projected.ticket_number.trim()
      ? projected.ticket_number
      : undefined;
    const originIdentifier = typeof meta.originIdentifier === 'string' && acl.canSearchTicketOrigins === true
      ? meta.originIdentifier
      : undefined;
    const titleVisible = typeof projected.title === 'string' && projected.title.trim().length > 0;
    const displayTitle = titleVisible ? projected.title! : (identifier ?? REDACTED_TITLE_PLACEHOLDER);
    const vectorTitle = titleVisible ? projected.title! : (identifier ?? '');
    const subtitle = compactJoin([projected.client_name, identifier, originIdentifier]) ?? null;
    const nextMeta: Record<string, unknown> = {
      ...(identifier ? { identifier } : {}),
      ...(originIdentifier ? { originIdentifier } : {}),
    };
    const ticketBodyHidden =
      isRecordFieldHidden('ticket', 'description', redactedFields)
      || isReadFieldHidden(redactedFields, ['body', 'description', 'attributes', 'attributes.description']);

    out.push({
      object_type: 'ticket',
      object_id: candidate.object_id,
      title: displayTitle,
      vector_title: vectorTitle,
      subtitle,
      body: ticketBodyHidden ? null : candidate.body,
      metadata: nextMeta,
      rebuild_vector: true,
    });
  }

  for (const candidate of commentCandidates) {
    const liveComment = commentById.get(candidate.object_id);
    if (!liveComment) continue;
    const redactionSet = admittedTicketRedactions.get(liveComment.ticket_id);
    if (!redactionSet) continue;
    const redactedFields = [...redactionSet];
    if (redactedFields.length === 0) {
      out.push(unmaskedRow(candidate));
      continue;
    }

    const ticket = ticketById.get(liveComment.ticket_id);
    if (!ticket) continue;
    const projected = projectReadableRecord('ticket', { ...ticket }, redactedFields);
    if (projected === null) continue;

    const identifier = typeof projected.ticket_number === 'string' && projected.ticket_number.trim()
      ? projected.ticket_number
      : undefined;
    const titleVisible = typeof projected.title === 'string' && projected.title.trim().length > 0;
    const displayTitle = titleVisible ? projected.title! : (identifier ?? REDACTED_TITLE_PLACEHOLDER);
    const vectorTitle = titleVisible ? projected.title! : (identifier ?? '');
    const subtitle = compactJoin([projected.title, identifier]) ?? null;

    out.push({
      object_type: 'ticket_comment',
      object_id: candidate.object_id,
      title: displayTitle,
      vector_title: vectorTitle,
      subtitle,
      // Comments have no independent field projection: a redacted ticket exposes no comment body.
      body: null,
      metadata: parseMetadata(candidate.metadata),
      rebuild_vector: true,
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Project family canonical adapter (F016) — SQL-compiled + bounded fallback
// ---------------------------------------------------------------------------

function projectSqlAdapter(alias: string): RelationshipSqlAdapter {
  return {
    idColumn: `${alias}.project_id`,
    ownerColumn: `${alias}.assigned_to`,
    clientColumn: `${alias}.client_id`,
    applyAssignedUsers(query, userIds) {
      const ids = Array.from(new Set(userIds.filter((value) => typeof value === 'string' && value.length > 0)));
      if (ids.length === 0) query.whereRaw('1 = 0');
      else query.whereIn(`${alias}.assigned_to`, ids);
    },
  };
}

function compileProjectPolicyOnto(
  builder: Knex.QueryBuilder,
  policy: ResolvedSubjectPolicy,
  alias: string,
): boolean {
  const builtinRules: RelationshipRule[] = isClientUserType(policy.subject.userType)
    ? [{ template: 'same_client' }]
    : [];
  const compiled = compileResourceReadAuthorizationSql(builder, {
    resourceType: 'project',
    action: 'read',
    builtinRules,
    bundleRules: policy.rules,
    ctx: {
      subject: policy.subject,
      adapter: projectSqlAdapter(alias),
    },
  });
  return compiled.supported;
}

/**
 * A task description the portal does not show must not match, rank or appear: the body is dropped
 * and the vector rebuilt from the title and subtitle, before ranking and counts.
 */
function maskHiddenTaskDescription(query: Knex.QueryBuilder, knex: Knex, projectAlias: string): void {
  const visible = () => portalTaskFieldSql(knex, projectAlias, 'description');
  query.clearSelect().select(SEARCH_INDEX_COLUMNS.map((column) => {
    if (column === 'body') return knex.raw('CASE WHEN ? THEN s.body END as body', [visible()]);
    if (column === 'search_vector') {
      return knex.raw(
        `CASE WHEN ? THEN s.search_vector ELSE (
          setweight(public.process_large_lexemes(COALESCE(s.title, '')), 'A')
          || setweight(public.process_large_lexemes(COALESCE(s.subtitle, '')), 'B')
        ) END as search_vector`,
        [visible()],
      );
    }
    return `s.${column}`;
  }));
}

function buildProjectSqlBranches(
  knex: Knex,
  tenant: string,
  acl: SearchAclPrincipal,
  base: SqlRelation,
  projectTypes: readonly SearchObjectType[],
  policies: readonly ResolvedSubjectPolicy[],
  portal: readonly ContactVisibilityContext[],
): SqlRelation[] {
  const branches: SqlRelation[] = [];

  if (projectTypes.includes('project')) {
    const q = buildBranchFromBase(knex, base)
      .join('projects as auth_p', function joinProject() {
        this.on('auth_p.tenant', '=', 's.tenant')
          .andOn(knex.raw('auth_p.project_id::text = s.object_id'));
      })
      .where('auth_p.tenant', tenant)
      .where('s.object_type', 'project');
    for (const policy of policies) compileProjectPolicyOnto(q, policy, 'auth_p');
    applyPortalRecordScope(q, knex, portal, 'project', { project: 'auth_p' });
    branches.push(queryToSqlRelation(q));
  }

  if (projectTypes.includes('project_phase')) {
    const q = buildBranchFromBase(knex, base)
      .join('project_phases as auth_ph', function joinPhase() {
        this.on('auth_ph.tenant', '=', 's.tenant')
          .andOn(knex.raw('auth_ph.phase_id::text = s.object_id'));
      })
      .join('projects as auth_p', function joinPhaseProject() {
        this.on('auth_p.tenant', '=', 'auth_ph.tenant')
          .andOn('auth_p.project_id', '=', 'auth_ph.project_id');
      })
      .where('auth_ph.tenant', tenant)
      .where('auth_p.tenant', tenant)
      .where('s.object_type', 'project_phase');
    for (const policy of policies) compileProjectPolicyOnto(q, policy, 'auth_p');
    applyPortalRecordScope(q, knex, portal, 'project_phase', { project: 'auth_p' });
    branches.push(queryToSqlRelation(q));
  }

  if (projectTypes.includes('project_task')) {
    const q = buildBranchFromBase(knex, base)
      .join('project_tasks as auth_pt', function joinTask() {
        this.on('auth_pt.tenant', '=', 's.tenant')
          .andOn(knex.raw('auth_pt.task_id::text = s.object_id'));
      })
      .join('project_phases as auth_ph', function joinTaskPhase() {
        this.on('auth_ph.tenant', '=', 'auth_pt.tenant')
          .andOn('auth_ph.phase_id', '=', 'auth_pt.phase_id');
      })
      .join('projects as auth_p', function joinTaskProject() {
        this.on('auth_p.tenant', '=', 'auth_ph.tenant')
          .andOn('auth_p.project_id', '=', 'auth_ph.project_id');
      })
      .where('auth_pt.tenant', tenant)
      .where('auth_ph.tenant', tenant)
      .where('auth_p.tenant', tenant)
      .where('s.object_type', 'project_task');
    for (const policy of policies) compileProjectPolicyOnto(q, policy, 'auth_p');
    if (portal.length > 0) {
      q.join('project_status_mappings as auth_psm', function joinTaskStatus() {
        this.on('auth_psm.tenant', '=', 'auth_pt.tenant')
          .andOn('auth_psm.project_status_mapping_id', '=', 'auth_pt.project_status_mapping_id');
      }).where('auth_psm.tenant', tenant);
      applyPortalRecordScope(q, knex, portal, 'project_task', { project: 'auth_p', statusMapping: 'auth_psm' });
      maskHiddenTaskDescription(q, knex, 'auth_p');
    }
    branches.push(queryToSqlRelation(q));
  }

  if (acl.isInternal && portal.length === 0 && projectTypes.includes('project_task_comment')) {
    const q = buildBranchFromBase(knex, base)
      .join('project_task_comments as auth_ptc', function joinTaskComment() {
        this.on('auth_ptc.tenant', '=', 's.tenant')
          .andOn(knex.raw('auth_ptc.task_comment_id::text = s.object_id'));
      })
      .join('project_tasks as auth_pt', function joinCommentTask() {
        this.on('auth_pt.tenant', '=', 'auth_ptc.tenant')
          .andOn('auth_pt.task_id', '=', 'auth_ptc.task_id');
      })
      .join('project_phases as auth_ph', function joinCommentPhase() {
        this.on('auth_ph.tenant', '=', 'auth_pt.tenant')
          .andOn('auth_ph.phase_id', '=', 'auth_pt.phase_id');
      })
      .join('projects as auth_p', function joinCommentProject() {
        this.on('auth_p.tenant', '=', 'auth_ph.tenant')
          .andOn('auth_p.project_id', '=', 'auth_ph.project_id');
      })
      .where('auth_ptc.tenant', tenant)
      .where('auth_pt.tenant', tenant)
      .where('auth_ph.tenant', tenant)
      .where('auth_p.tenant', tenant)
      .whereNull('auth_ptc.deleted_at')
      .where('s.object_type', 'project_task_comment');
    for (const policy of policies) compileProjectPolicyOnto(q, policy, 'auth_p');
    branches.push(queryToSqlRelation(q));
  }

  return branches;
}

async function planProjectFamily(
  knex: Knex,
  tenant: string,
  acl: SearchAclPrincipal,
  base: SqlRelation,
  subjects: readonly SearchPolicySubject[],
  projectTypes: readonly SearchObjectType[],
  portal: readonly ContactVisibilityContext[] | null,
): Promise<FamilyPlan> {
  if (projectTypes.length === 0 || portal === null) return { kind: 'empty' };

  const policies = await Promise.all(
    subjects.map((entry) =>
      resolveSubjectPolicy(knex, tenant, entry, 'project', new RequestLocalAuthorizationCache()),
    ),
  );

  const probe = knex.queryBuilder();
  const allCompiled = policies.every((policy) => compileProjectPolicyOnto(probe.clone(), policy, 'auth_p'));
  const anyRedactions = policies.some((policy) => hasResourceReadRedactions(policy.subject, policy.rules, 'project'));

  if (allCompiled && !anyRedactions) {
    const branches = buildProjectSqlBranches(knex, tenant, acl, base, projectTypes, policies, portal);
    return branches.length > 0 ? { kind: 'sql', branches } : { kind: 'empty' };
  }

  const prefilterBranches = allCompiled
    ? buildProjectSqlBranches(knex, tenant, acl, base, projectTypes, policies, portal)
    : undefined;
  if (prefilterBranches && prefilterBranches.length === 0) {
    return { kind: 'empty' };
  }

  return {
    kind: 'fallback',
    family: 'project',
    types: [...projectTypes],
    prefilterRelation: prefilterBranches ? unionBranchesAsRelation(prefilterBranches) : undefined,
    authorize: async (batch) => applyPortalToAdmitted(
      knex, tenant, portal, batch,
      await authorizeProjectFamily(knex, tenant, acl, subjects, batch, policies),
    ),
  };
}

interface LiveProjectRow {
  project_id: string;
  project_number: string | null;
  project_name: string | null;
  description: string | null;
  client_id: string | null;
  assigned_to: string | null;
}

async function authorizeProjectFamily(
  knex: Knex,
  tenant: string,
  acl: SearchAclPrincipal,
  subjects: readonly SearchPolicySubject[],
  candidates: readonly CandidateIndexRow[],
  preloadedPolicies?: readonly ResolvedSubjectPolicy[],
): Promise<AdmittedRowProjection[]> {
  if (candidates.length === 0) return [];

  const projectCandidates = candidates.filter((c) => c.object_type === 'project');
  const phaseCandidates = candidates.filter((c) => c.object_type === 'project_phase');
  const taskCandidates = candidates.filter((c) => c.object_type === 'project_task');
  const commentCandidates = acl.isInternal
    ? candidates.filter((c) => c.object_type === 'project_task_comment')
    : [];

  const scoped = tenantDb(knex, tenant);

  const phaseById = new Map<string, { phase_id: string; project_id: string; phase_name: string | null; description: string | null }>();
  if (phaseCandidates.length > 0) {
    const rows = (await scoped
      .table('project_phases')
      .whereIn('phase_id', phaseCandidates.map((c) => c.object_id))
      .select('phase_id', 'project_id', 'phase_name', 'description')) as Array<{
      phase_id: string;
      project_id: string;
      phase_name: string | null;
      description: string | null;
    }>;
    for (const r of rows) phaseById.set(r.phase_id, r);
  }

  const taskById = new Map<string, { task_id: string; phase_id: string; project_id: string; task_name: string | null; description: string | null }>();
  if (taskCandidates.length > 0) {
    const q = scoped.table('project_tasks as pt');
    scoped.tenantJoin(q, 'project_phases as ph', 'ph.phase_id', 'pt.phase_id');
    const rows = (await q
      .whereIn('pt.task_id', taskCandidates.map((c) => c.object_id))
      .select('pt.task_id', 'pt.phase_id', 'ph.project_id', 'pt.task_name', 'pt.description')) as Array<{
      task_id: string;
      phase_id: string;
      project_id: string;
      task_name: string | null;
      description: string | null;
    }>;
    for (const r of rows) taskById.set(r.task_id, r);
  }

  const taskCommentById = new Map<string, { task_comment_id: string; task_id: string; phase_id: string; project_id: string; task_name: string | null }>();
  if (commentCandidates.length > 0) {
    const q = scoped.table('project_task_comments as ptc');
    scoped.tenantJoin(q, 'project_tasks as pt', 'pt.task_id', 'ptc.task_id');
    scoped.tenantJoin(q, 'project_phases as ph', 'ph.phase_id', 'pt.phase_id');
    const rows = (await q
      .whereIn('ptc.task_comment_id', commentCandidates.map((c) => c.object_id))
      .whereNull('ptc.deleted_at')
      .select('ptc.task_comment_id', 'ptc.task_id', 'pt.phase_id', 'ph.project_id', 'pt.task_name')) as Array<{
      task_comment_id: string;
      task_id: string;
      phase_id: string;
      project_id: string;
      task_name: string | null;
    }>;
    for (const r of rows) taskCommentById.set(r.task_comment_id, r);
  }

  const allProjectIds = [
    ...new Set([
      ...projectCandidates.map((c) => c.object_id),
      ...[...phaseById.values()].map((p) => p.project_id),
      ...[...taskById.values()].map((t) => t.project_id),
      ...[...taskCommentById.values()].map((c) => c.project_id),
    ]),
  ];
  if (allProjectIds.length === 0) return [];

  const liveProjects = (await scoped
    .table('projects')
    .whereIn('project_id', allProjectIds)
    .select('project_id', 'project_number', 'project_name', 'description', 'client_id', 'assigned_to')) as LiveProjectRow[];
  const projectById = new Map(liveProjects.map((p) => [p.project_id, p]));
  if (projectById.size === 0) return [];

  const admittedProjectRedactions = new Map<string, Set<string>>();
  for (const id of projectById.keys()) admittedProjectRedactions.set(id, new Set());

  for (let subjectIndex = 0; subjectIndex < subjects.length; subjectIndex += 1) {
    const remainingIds = [...admittedProjectRedactions.keys()];
    if (remainingIds.length === 0) break;
    const subjectEntry = subjects[subjectIndex]!;
    const requestCache = new RequestLocalAuthorizationCache();
    const policy =
      preloadedPolicies?.[subjectIndex]
      ?? (await resolveSubjectPolicy(knex, tenant, subjectEntry, 'project', requestCache));
    const kernel = createAuthorizationKernel({
      builtinProvider: new BuiltinAuthorizationKernelProvider(),
      bundleProvider: new BundleAuthorizationKernelProvider({ resolveRules: async () => policy.rules }),
      rbacEvaluator: async () => true,
    });
    const decisions = await Promise.all(
      remainingIds.map(async (projectId) => {
        const project = projectById.get(projectId)!;
        const decision = await kernel.authorizeResource({
          subject: policy.subject,
          resource: { type: 'project', action: 'read', id: projectId },
          record: toProjectAuthorizationRecord(project),
          requestCache,
          knex,
        });
        return { projectId, decision };
      }),
    );
    for (const { projectId, decision } of decisions) {
      if (!decision.allowed) {
        admittedProjectRedactions.delete(projectId);
      } else {
        const set = admittedProjectRedactions.get(projectId);
        if (set) for (const field of decision.redactedFields ?? []) set.add(field);
      }
    }
  }

  const out: AdmittedRowProjection[] = [];

  for (const candidate of projectCandidates) {
    const redactionSet = admittedProjectRedactions.get(candidate.object_id);
    if (!redactionSet) continue;
    const redactedFields = [...redactionSet];
    if (redactedFields.length === 0) {
      out.push(unmaskedRow(candidate));
      continue;
    }
    const project = projectById.get(candidate.object_id)!;
    const projected = projectReadableRecord('project', { ...project }, redactedFields);
    if (projected === null) continue;

    const nameHidden = isRecordFieldHidden('project', 'project_name', redactedFields);
    const descHidden = isRecordFieldHidden('project', 'description', redactedFields);
    const displayTitle = nameHidden
      ? (typeof projected.project_number === 'string' && projected.project_number.trim() ? projected.project_number : REDACTED_TITLE_PLACEHOLDER)
      : (project.project_name ?? REDACTED_TITLE_PLACEHOLDER);
    const vectorTitle = nameHidden
      ? (typeof projected.project_number === 'string' ? projected.project_number : '')
      : (project.project_name ?? '');

    out.push({
      object_type: 'project',
      object_id: candidate.object_id,
      title: displayTitle,
      vector_title: vectorTitle,
      subtitle: null,
      body: descHidden ? null : project.description,
      metadata: parseMetadata(candidate.metadata),
      rebuild_vector: true,
    });
  }

  for (const candidate of phaseCandidates) {
    const phase = phaseById.get(candidate.object_id);
    if (!phase) continue;
    const redactionSet = admittedProjectRedactions.get(phase.project_id);
    if (!redactionSet) continue;
    const redactedFields = [...redactionSet];
    if (redactedFields.length === 0) {
      out.push(unmaskedRow(candidate));
      continue;
    }
    const project = projectById.get(phase.project_id)!;
    if (projectReadableRecord('project', { ...project }, redactedFields) === null) continue;
    if (projectReadableRecord('phase', { ...phase, project_name: project.project_name }, redactedFields) === null) continue;

    const phaseNameHidden =
      isRecordFieldHidden('phase', 'phase_name', redactedFields)
      || isRecordFieldHidden('project', 'phase_name', redactedFields);
    const projectNameHidden = isRecordFieldHidden('project', 'project_name', redactedFields);
    const descHidden =
      isRecordFieldHidden('phase', 'description', redactedFields)
      || isRecordFieldHidden('project', 'description', redactedFields);

    out.push({
      object_type: 'project_phase',
      object_id: candidate.object_id,
      title: phaseNameHidden ? REDACTED_TITLE_PLACEHOLDER : (phase.phase_name ?? REDACTED_TITLE_PLACEHOLDER),
      vector_title: phaseNameHidden ? '' : (phase.phase_name ?? ''),
      subtitle: projectNameHidden ? null : project.project_name,
      body: descHidden ? null : phase.description,
      metadata: parseMetadata(candidate.metadata),
      rebuild_vector: true,
    });
  }

  for (const candidate of taskCandidates) {
    const task = taskById.get(candidate.object_id);
    if (!task) continue;
    const redactionSet = admittedProjectRedactions.get(task.project_id);
    if (!redactionSet) continue;
    const redactedFields = [...redactionSet];
    if (redactedFields.length === 0) {
      out.push(unmaskedRow(candidate));
      continue;
    }
    const project = projectById.get(task.project_id)!;
    if (projectReadableRecord('project', { ...project }, redactedFields) === null) continue;
    if (projectReadableRecord('task', { ...task, project_name: project.project_name }, redactedFields) === null) continue;

    const taskNameHidden =
      isRecordFieldHidden('task', 'task_name', redactedFields)
      || isRecordFieldHidden('project', 'task_name', redactedFields);
    const projectNameHidden = isRecordFieldHidden('project', 'project_name', redactedFields);
    const descHidden =
      isRecordFieldHidden('task', 'description', redactedFields)
      || isRecordFieldHidden('project', 'description', redactedFields);

    out.push({
      object_type: 'project_task',
      object_id: candidate.object_id,
      title: taskNameHidden ? REDACTED_TITLE_PLACEHOLDER : (task.task_name ?? REDACTED_TITLE_PLACEHOLDER),
      vector_title: taskNameHidden ? '' : (task.task_name ?? ''),
      subtitle: projectNameHidden ? null : project.project_name,
      body: descHidden ? null : task.description,
      metadata: parseMetadata(candidate.metadata),
      rebuild_vector: true,
    });
  }

  for (const candidate of commentCandidates) {
    const comment = taskCommentById.get(candidate.object_id);
    if (!comment) continue;
    const redactionSet = admittedProjectRedactions.get(comment.project_id);
    if (!redactionSet) continue;
    const redactedFields = [...redactionSet];
    if (redactedFields.length === 0) {
      out.push(unmaskedRow(candidate));
      continue;
    }
    const project = projectById.get(comment.project_id)!;
    if (projectReadableRecord('project', { ...project }, redactedFields) === null) continue;
    if (projectReadableRecord('task', { task_id: comment.task_id, phase_id: comment.phase_id, project_id: comment.project_id }, redactedFields) === null) continue;

    const taskNameHidden =
      isRecordFieldHidden('task', 'task_name', redactedFields)
      || isRecordFieldHidden('project', 'task_name', redactedFields);
    const projectNameHidden = isRecordFieldHidden('project', 'project_name', redactedFields);
    const commentBodyHidden = isReadFieldHidden(redactedFields, [
      'project_task_comments',
      'comments',
      'note',
      'markdown_content',
      'body',
      'description',
    ]);

    out.push({
      object_type: 'project_task_comment',
      object_id: candidate.object_id,
      title: taskNameHidden ? REDACTED_TITLE_PLACEHOLDER : (comment.task_name ?? REDACTED_TITLE_PLACEHOLDER),
      vector_title: taskNameHidden ? '' : (comment.task_name ?? ''),
      subtitle: projectNameHidden ? null : project.project_name,
      body: commentBodyHidden ? null : candidate.body,
      metadata: parseMetadata(candidate.metadata),
      rebuild_vector: true,
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Asset canonical adapter (F003, F017) — SQL-compiled + bounded fallback
// ---------------------------------------------------------------------------

function assetSqlAdapter(alias: string, tenant: string): RelationshipSqlAdapter {
  const nonEmptyIds = (values: string[]) =>
    Array.from(new Set(values.filter((value) => typeof value === 'string' && value.length > 0)));

  return {
    idColumn: `${alias}.asset_id`,
    clientColumn: `${alias}.client_id`,
    applyAssignedUsers(builder, userIds) {
      const ids = nonEmptyIds(userIds);
      if (ids.length === 0) {
        builder.whereRaw('1 = 0');
        return;
      }
      builder.whereExists(function assetAssigned(this: Knex.QueryBuilder) {
        this.select(this.client.raw('1'))
          .from('asset_associations as auth_aa_user')
          .whereRaw('auth_aa_user.tenant = ??', [`${alias}.tenant`])
          .where('auth_aa_user.tenant', tenant)
          .whereRaw('auth_aa_user.asset_id = ??', [`${alias}.asset_id`])
          .where('auth_aa_user.entity_type', 'user')
          .whereIn('auth_aa_user.entity_id', ids);
      });
    },
    applyTeams(builder, teamIds) {
      const ids = nonEmptyIds(teamIds);
      if (ids.length === 0) {
        builder.whereRaw('1 = 0');
        return;
      }
      builder.whereExists(function assetTeam(this: Knex.QueryBuilder) {
        this.select(this.client.raw('1'))
          .from('asset_associations as auth_aa_team')
          .whereRaw('auth_aa_team.tenant = ??', [`${alias}.tenant`])
          .where('auth_aa_team.tenant', tenant)
          .whereRaw('auth_aa_team.asset_id = ??', [`${alias}.asset_id`])
          .where('auth_aa_team.entity_type', 'team')
          .whereIn('auth_aa_team.entity_id', ids);
      });
    },
    applyOwnerUsers(builder, userIds) {
      // Matches resolveAssetAuthorizationRecords: ownerUserId = first 'user' association ordered by (created_at ASC, entity_id ASC).
      const ids = nonEmptyIds(userIds);
      if (ids.length === 0) {
        builder.whereRaw('1 = 0');
        return;
      }
      builder.whereExists(function assetOwner(this: Knex.QueryBuilder) {
        this.select(this.client.raw('1'))
          .from('asset_associations as auth_aa_own')
          .whereRaw('auth_aa_own.tenant = ??', [`${alias}.tenant`])
          .where('auth_aa_own.tenant', tenant)
          .whereRaw('auth_aa_own.asset_id = ??', [`${alias}.asset_id`])
          .where('auth_aa_own.entity_type', 'user')
          .whereIn('auth_aa_own.entity_id', ids)
          .whereNotExists(function earlierAssetOwner(this: Knex.QueryBuilder) {
            this.select(this.client.raw('1'))
              .from('asset_associations as auth_aa_earlier')
              .whereRaw('auth_aa_earlier.tenant = auth_aa_own.tenant')
              .where('auth_aa_earlier.tenant', tenant)
              .whereRaw('auth_aa_earlier.asset_id = auth_aa_own.asset_id')
              .where('auth_aa_earlier.entity_type', 'user')
              .whereRaw(
                `(
                  (auth_aa_earlier.created_at IS NOT NULL AND auth_aa_own.created_at IS NULL)
                  OR auth_aa_earlier.created_at < auth_aa_own.created_at
                  OR (auth_aa_earlier.created_at IS NOT DISTINCT FROM auth_aa_own.created_at AND auth_aa_earlier.entity_id < auth_aa_own.entity_id)
                )`,
              );
          });
      });
    },
  };
}

function compileAssetPolicyOnto(
  builder: Knex.QueryBuilder,
  policy: ResolvedSubjectPolicy,
  alias: string,
  tenant: string,
): boolean {
  const builtinRules: RelationshipRule[] = isClientUserType(policy.subject.userType)
    ? [{ template: 'same_client' }]
    : [];
  const compiled = compileResourceReadAuthorizationSql(builder, {
    resourceType: 'asset',
    action: 'read',
    builtinRules,
    bundleRules: policy.rules,
    ctx: {
      subject: policy.subject,
      adapter: assetSqlAdapter(alias, tenant),
    },
  });
  return compiled.supported;
}

function buildAssetSqlBranch(
  knex: Knex,
  tenant: string,
  base: SqlRelation,
  policies: readonly ResolvedSubjectPolicy[],
  portal: readonly ContactVisibilityContext[],
): SqlRelation {
  const q = buildBranchFromBase(knex, base)
    .join('assets as auth_a', function joinAsset() {
      this.on('auth_a.tenant', '=', 's.tenant')
        .andOn(knex.raw('auth_a.asset_id::text = s.object_id'));
    })
    .where('auth_a.tenant', tenant)
    .where('s.object_type', 'asset');
  for (const policy of policies) compileAssetPolicyOnto(q, policy, 'auth_a', tenant);
  applyPortalRecordScope(q, knex, portal, 'asset', { asset: 'auth_a' });
  return queryToSqlRelation(q);
}

async function planAssetFamily(
  knex: Knex,
  tenant: string,
  base: SqlRelation,
  subjects: readonly SearchPolicySubject[],
  assetTypes: readonly SearchObjectType[],
  portal: readonly ContactVisibilityContext[] | null,
): Promise<FamilyPlan> {
  if (assetTypes.length === 0 || portal === null) return { kind: 'empty' };

  const policies = await Promise.all(
    subjects.map((entry) =>
      resolveSubjectPolicy(knex, tenant, entry, 'asset', new RequestLocalAuthorizationCache()),
    ),
  );

  const probe = knex.queryBuilder();
  const allCompiled = policies.every((policy) => compileAssetPolicyOnto(probe.clone(), policy, 'auth_a', tenant));
  const anyRedactions = policies.some((policy) => hasResourceReadRedactions(policy.subject, policy.rules, 'asset'));

  if (allCompiled && !anyRedactions) {
    return { kind: 'sql', branches: [buildAssetSqlBranch(knex, tenant, base, policies, portal)] };
  }

  return {
    kind: 'fallback',
    family: 'asset',
    types: [...assetTypes],
    prefilterRelation: allCompiled
      ? unionBranchesAsRelation([buildAssetSqlBranch(knex, tenant, base, policies, portal)])
      : undefined,
    authorize: async (batch) => applyPortalToAdmitted(
      knex, tenant, portal, batch,
      await authorizeAssetFamily(knex, tenant, subjects, batch, policies),
    ),
  };
}

interface LiveAssetRow {
  asset_id: string;
  name: string;
  asset_tag: string | null;
  serial_number: string | null;
  location: string | null;
  attributes: unknown;
  client_id: string | null;
}

async function authorizeAssetFamily(
  knex: Knex,
  tenant: string,
  subjects: readonly SearchPolicySubject[],
  candidates: readonly CandidateIndexRow[],
  preloadedPolicies?: readonly ResolvedSubjectPolicy[],
): Promise<AdmittedRowProjection[]> {
  if (candidates.length === 0) return [];

  const liveAssets = (await tenantDb(knex, tenant)
    .table('assets')
    .whereIn('asset_id', candidates.map((c) => c.object_id))
    .select('asset_id', 'name', 'asset_tag', 'serial_number', 'location', 'attributes', 'client_id')) as LiveAssetRow[];
  const assetById = new Map(liveAssets.map((a) => [a.asset_id, a]));
  if (assetById.size === 0) return [];

  const admittedRedactions = new Map<string, Set<string>>();
  for (const id of assetById.keys()) admittedRedactions.set(id, new Set());

  for (let subjectIndex = 0; subjectIndex < subjects.length; subjectIndex += 1) {
    const remainingIds = [...admittedRedactions.keys()];
    if (remainingIds.length === 0) break;
    const subjectEntry = subjects[subjectIndex]!;
    const requestCache = new RequestLocalAuthorizationCache();
    const policy =
      preloadedPolicies?.[subjectIndex]
      ?? (await resolveSubjectPolicy(knex, tenant, subjectEntry, 'asset', requestCache));
    const remainingAssets = remainingIds.map((id) => assetById.get(id)!);
    const context = await createAssetReadContextWithRules(knex, policy.subject, policy.rules, requestCache);
    const decisions = await authorizeAssetsForAction(knex, tenant, context, remainingAssets, 'read');

    for (let index = 0; index < remainingAssets.length; index += 1) {
      const asset = remainingAssets[index]!;
      const decision = decisions[index];
      if (!decision?.allowed) {
        admittedRedactions.delete(asset.asset_id);
      } else {
        const set = admittedRedactions.get(asset.asset_id);
        if (set) for (const field of decision.redactedFields ?? []) set.add(field);
      }
    }
  }

  const out: AdmittedRowProjection[] = [];
  for (const candidate of candidates) {
    const redactionSet = admittedRedactions.get(candidate.object_id);
    if (!redactionSet) continue;
    const redactedFields = [...redactionSet];
    if (redactedFields.length === 0) {
      out.push(unmaskedRow(candidate));
      continue;
    }

    const asset = assetById.get(candidate.object_id)!;
    const projected = projectReadableRecord('asset', { ...asset }, redactedFields);
    if (projected === null) continue;

    const identifier = typeof projected.asset_tag === 'string' && projected.asset_tag.trim()
      ? projected.asset_tag
      : undefined;
    const nameVisible = typeof projected.name === 'string' && projected.name.trim().length > 0;
    const displayTitle = nameVisible ? projected.name! : (identifier ?? REDACTED_TITLE_PLACEHOLDER);
    const vectorTitle = nameVisible ? projected.name! : (identifier ?? '');
    const subtitle = compactJoin([identifier, projected.serial_number]) ?? null;
    const body = compactJoin([
      projected.location,
      projected.attributes !== undefined ? flattenJsonbPayload(projected.attributes) : undefined,
    ]) ?? null;

    out.push({
      object_type: 'asset',
      object_id: candidate.object_id,
      title: displayTitle,
      vector_title: vectorTitle,
      subtitle,
      body,
      metadata: identifier ? { identifier } : {},
      rebuild_vector: true,
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Document canonical adapter (F018 — SQL prefilter + per-document redactions)
// ---------------------------------------------------------------------------

interface LiveDocumentRow {
  document_id: string;
  document_name: string;
  content: string | null;
  created_by: string | null;
  is_client_visible: boolean | null;
  block_data: unknown;
  side_content: string | null;
}

function buildDocumentBody(row: { content?: string | null; side_content?: string | null; block_data?: unknown }): string | null {
  const fragments: string[] = [];
  if (typeof row.content === 'string' && row.content.trim()) {
    fragments.push(flattenBlockNote(row.content));
  }
  if (typeof row.side_content === 'string' && row.side_content.trim()) {
    fragments.push(flattenBlockNote(row.side_content));
  }
  if (row.block_data !== undefined && row.block_data !== null) {
    const flattened = flattenBlockNote(row.block_data);
    if (flattened) fragments.push(flattened);
  }
  const joined = fragments.filter(Boolean).join(' ').trim();
  return joined ? truncateForIndex(joined) : null;
}

async function documentBuiltinRulesForSubject(
  knex: Knex,
  user: SearchPolicySubject['user'],
): Promise<RelationshipRule[]> {
  if (isMspPrincipalUserType(user.user_type)) {
    return [];
  }
  const rules: RelationshipRule[] = [{ template: 'own' }, { template: 'same_client' }];
  if (await canReadPublishedKnowledgeBase(user as unknown as IUser, knex)) {
    rules.push({ template: 'readable_via_published_parent' });
  }
  return rules;
}

async function planDocumentFamily(
  knex: Knex,
  tenant: string,
  base: SqlRelation,
  subjects: readonly SearchPolicySubject[],
  documentTypes: readonly SearchObjectType[],
): Promise<FamilyPlan> {
  if (documentTypes.length === 0) return { kind: 'empty' };

  // Narrow candidate documents in SQL via createDocumentRelationshipSqlAdapter whenever all subjects
  // compile, then run canonical authorizeDocumentsWithRedactions on the bounded batch so linked-asset
  // authorization, portal is_client_visible guards, canReadCommentAttachment, and per-document
  // redactions are never weakened.
  let prefilterRelation: SqlRelation | undefined;
  let resolvedPolicies: ResolvedSubjectPolicy[] | undefined;
  try {
    const mergedClients = await loadMergedClients(tenantDb(knex, tenant));
    const adapterFor = (user: SearchPolicySubject['user']) => createDocumentRelationshipSqlAdapter({
      documentAlias: 'auth_d',
      contactId: user.contact_id,
      tenant,
      readerClientIds: user.user_type === 'client' && user.clientId ? [user.clientId] : [],
      mergedClients,
    });
    const compiledSubjects = await Promise.all(
      subjects.map(async (entry) => {
        const policy = await resolveSubjectPolicy(knex, tenant, entry, 'document', new RequestLocalAuthorizationCache());
        const builtinRules = await documentBuiltinRulesForSubject(knex, entry.user);
        return { policy, builtinRules };
      }),
    );
    resolvedPolicies = compiledSubjects.map((c) => c.policy);

    const probe = knex.queryBuilder();
    const allSupported = compiledSubjects.every(({ policy, builtinRules }) =>
      compileResourceReadAuthorizationSql(probe.clone(), {
        resourceType: 'document',
        action: 'read',
        builtinRules,
        bundleRules: policy.rules,
        ctx: {
          subject: policy.subject,
          selectedClientIds: policy.entry.user.clientId ? [policy.entry.user.clientId] : undefined,
          adapter: adapterFor(policy.entry.user),
        },
      }).supported,
    );

    if (allSupported) {
      const q = buildBranchFromBase(knex, base)
        .join('documents as auth_d', function joinDoc() {
          this.on('auth_d.tenant', '=', 's.tenant')
            .andOn(knex.raw(`auth_d.document_id = ${INDEX_OBJECT_UUID}`));
        })
        .where('auth_d.tenant', tenant)
        .where('s.object_type', 'document');

      for (const { policy, builtinRules } of compiledSubjects) {
        compileResourceReadAuthorizationSql(q, {
          resourceType: 'document',
          action: 'read',
          builtinRules,
          bundleRules: policy.rules,
          ctx: {
            subject: policy.subject,
            selectedClientIds: policy.entry.user.clientId ? [policy.entry.user.clientId] : undefined,
            adapter: adapterFor(policy.entry.user),
          },
        });
      }
      prefilterRelation = unionBranchesAsRelation([queryToSqlRelation(q)]);
    }
  } catch {
    // If SQL prefiltering cannot be constructed, fall back to bounded candidate scanning + canonical JS authorization.
    prefilterRelation = undefined;
  }

  return {
    kind: 'fallback',
    family: 'document',
    types: [...documentTypes],
    prefilterRelation,
    authorize: (batch) => authorizeDocumentFamily(knex, tenant, subjects, batch, resolvedPolicies),
  };
}

export async function authorizeDocumentFamily(
  knex: Knex,
  tenant: string,
  subjects: readonly SearchPolicySubject[],
  candidates: readonly CandidateIndexRow[],
  preloadedPolicies?: readonly ResolvedSubjectPolicy[],
): Promise<AdmittedRowProjection[]> {
  if (candidates.length === 0) return [];

  const scoped = tenantDb(knex, tenant);
  const query = scoped.table('documents as d');
  scoped.tenantJoin(query, 'document_block_content as dbc', 'dbc.document_id', 'd.document_id', { type: 'left' });
  scoped.tenantJoin(query, 'document_content as dc', 'dc.document_id', 'd.document_id', { type: 'left' });
  const liveDocs = (await query
    .whereIn('d.document_id', candidates.map((c) => c.object_id))
    .select(
      'd.document_id',
      'd.document_name',
      'd.content',
      'd.created_by',
      'd.is_client_visible',
      // Inline task images are recognised by file id (deniedTaskDocuments).
      'd.file_id',
      'dbc.block_data',
      'dc.content as side_content',
    )) as LiveDocumentRow[];
  const docById = new Map(liveDocs.map((d) => [d.document_id, d]));
  if (docById.size === 0) return [];

  // Track admitted document ids and per-document redactedFields from each document's own canonical
  // decision (unioned across subjects ONLY for act-as intersection on that specific document_id).
  let remainingIds = [...docById.keys()];
  const removedFieldsByDoc = new Map<string, Set<string>>();
  for (const id of remainingIds) removedFieldsByDoc.set(id, new Set());

  for (let subjectIndex = 0; subjectIndex < subjects.length; subjectIndex += 1) {
    if (remainingIds.length === 0) break;
    const subjectEntry = subjects[subjectIndex]!;
    const preloadedBundleRules = preloadedPolicies?.[subjectIndex]?.rules ?? subjectEntry.rules;
    const docsToCheck = remainingIds.map((id) => docById.get(id)!);
    const authorizedEntries = await authorizeDocumentsWithRedactions(
      knex as Knex.Transaction,
      tenant,
      subjectEntry.user as unknown as IUser,
      docsToCheck as unknown as IDocument[],
      undefined,
      undefined,
      preloadedBundleRules ? { preloadedBundleRules } : undefined,
    );
    const authorizedById = new Map(authorizedEntries.map((entry) => [entry.document.document_id, entry]));

    const nextRemaining: string[] = [];
    for (const id of remainingIds) {
      const entry = authorizedById.get(id);
      if (!entry) {
        removedFieldsByDoc.delete(id);
        continue;
      }
      nextRemaining.push(id);
      const removed = removedFieldsByDoc.get(id)!;
      for (const field of entry.redactedFields) removed.add(field);
      const authorized = entry.document as unknown as Record<string, unknown>;
      for (const key of ['document_id', 'document_name', 'content', 'side_content', 'block_data'] as const) {
        if (!Object.prototype.hasOwnProperty.call(authorized, key)) {
          removed.add(key);
        }
      }
    }
    remainingIds = nextRemaining;
  }

  const out: AdmittedRowProjection[] = [];
  for (const candidate of candidates) {
    const removedSet = removedFieldsByDoc.get(candidate.object_id);
    if (!removedSet) continue;
    const redactedFields = [...removedSet];
    if (redactedFields.length === 0) {
      out.push(unmaskedRow(candidate));
      continue;
    }

    if (
      isResourceHidden(redactedFields, ['document', 'documents'])
      || isReadFieldHidden(redactedFields, ['document_id', 'documents.document_id'])
    ) {
      continue;
    }

    const doc = docById.get(candidate.object_id)!;
    const nameHidden = isReadFieldHidden(redactedFields, ['document_name', 'documents.document_name', 'title']);
    const contentHidden = isReadFieldHidden(redactedFields, ['content', 'documents.content', 'body']);
    const sideHidden = isReadFieldHidden(redactedFields, ['side_content', 'document_content.content', 'content', 'body']);
    const blockHidden = isReadFieldHidden(redactedFields, ['block_data', 'document_block_content.block_data', 'content', 'body']);

    const maskedBody = buildDocumentBody({
      content: contentHidden ? null : doc.content,
      side_content: sideHidden ? null : doc.side_content,
      block_data: blockHidden ? null : doc.block_data,
    });

    out.push({
      object_type: 'document',
      object_id: candidate.object_id,
      title: nameHidden ? REDACTED_TITLE_PLACEHOLDER : (doc.document_name || REDACTED_TITLE_PLACEHOLDER),
      vector_title: nameHidden ? '' : (doc.document_name || ''),
      subtitle: null,
      body: maskedBody,
      metadata: parseMetadata(candidate.metadata),
      rebuild_vector: true,
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Schedule entry canonical adapter (F006) — SQL-compiled + bounded fallback
// ---------------------------------------------------------------------------

function scheduleEntrySqlAdapter(alias: string, tenant: string): RelationshipSqlAdapter {
  return {
    idColumn: `${alias}.entry_id`,
    applyAssignedUsers(builder, userIds) {
      const ids = Array.from(new Set(userIds.filter((value) => typeof value === 'string' && value.length > 0)));
      if (ids.length === 0) {
        builder.whereRaw('1 = 0');
        return;
      }
      builder.whereExists(function assignedTo(this: Knex.QueryBuilder) {
        this.select(this.client.raw('1'))
          .from('schedule_entry_assignees as auth_sea')
          .whereRaw('auth_sea.tenant = ??', [`${alias}.tenant`])
          .where('auth_sea.tenant', tenant)
          .whereRaw('auth_sea.entry_id = ??', [`${alias}.entry_id`])
          .whereIn('auth_sea.user_id', ids);
      });
    },
    applyClients: polymorphicClientsHook('schedule_entries', alias, undefined, tenant),
  };
}

function compileScheduleScopeOnto(
  builder: Knex.QueryBuilder,
  scope: ScheduleEntryReadScope,
  alias: string,
  tenant: string,
): boolean {
  if (!scope.restricted) return true;
  const params = {
    resourceType: 'schedule_entry',
    action: 'read',
    builtinRules: [],
    bundleRules: scope.rules,
    ctx: { subject: scope.subject, adapter: scheduleEntrySqlAdapter(alias, tenant) },
  };
  // The predicate below is built inside lazy where-callbacks, so support is decided on a throwaway
  // builder first: a rule SQL cannot express must send the family to the fallback, never be dropped.
  if (!compileResourceReadAuthorizationSql(builder.client.queryBuilder(), params).supported) return false;
  builder.andWhere(function scheduleScopeOrClientless(this: Knex.QueryBuilder) {
    // Clientless-by-design entries pass scheduleEntryReadAuthorization; client-restricted / portal
    // principals are still bounded by strict client_scope_id in aclPredicateSql (SEARCH_TYPE_POLICY).
    this.whereNull(`${alias}.work_item_type`)
      .orWhereRaw('?? = ANY(?::text[])', [`${alias}.work_item_type`, [...CLIENTLESS_WORK_ITEM_TYPES]])
      .orWhere(function compiledSchedulePredicate(this: Knex.QueryBuilder) {
        compileResourceReadAuthorizationSql(this, params);
      });
  });
  return true;
}

async function planScheduleFamily(
  knex: Knex,
  tenant: string,
  base: SqlRelation,
  subjects: readonly SearchPolicySubject[],
  scheduleTypes: readonly SearchObjectType[],
): Promise<FamilyPlan> {
  if (scheduleTypes.length === 0) return { kind: 'empty' };

  const scopes = await Promise.all(
    subjects.map((subjectEntry) =>
      createScheduleEntryReadScope(knex, tenant, subjectEntry.user, new RequestLocalAuthorizationCache()),
    ),
  );

  const probe = knex.queryBuilder();
  const allCompiled = scopes.every((scope) => compileScheduleScopeOnto(probe.clone(), scope, 'auth_se', tenant));

  if (allCompiled) {
    const q = buildBranchFromBase(knex, base)
      .join('schedule_entries as auth_se', function joinSchedule() {
        this.on('auth_se.tenant', '=', 's.tenant')
          .andOn(knex.raw('auth_se.entry_id::text = s.object_id'));
      })
      .where('auth_se.tenant', tenant)
      .where('s.object_type', 'schedule_entry');
    for (const scope of scopes) {
      compileScheduleScopeOnto(q, scope, 'auth_se', tenant);
    }
    return { kind: 'sql', branches: [queryToSqlRelation(q)] };
  }

  return {
    kind: 'fallback',
    family: 'schedule_entry',
    types: [...scheduleTypes],
    authorize: (batch) => authorizeScheduleFamily(knex, tenant, subjects, batch, scopes),
  };
}

async function authorizeScheduleFamily(
  knex: Knex,
  tenant: string,
  subjects: readonly SearchPolicySubject[],
  candidates: readonly CandidateIndexRow[],
  preloadedScopes?: readonly ScheduleEntryReadScope[],
): Promise<AdmittedRowProjection[]> {
  if (candidates.length === 0) return [];
  let remainingIds = candidates.map((c) => c.object_id);

  for (let subjectIndex = 0; subjectIndex < subjects.length; subjectIndex += 1) {
    if (remainingIds.length === 0) break;
    const subjectEntry = subjects[subjectIndex]!;
    const scope =
      preloadedScopes?.[subjectIndex]
      ?? (await createScheduleEntryReadScope(knex, tenant, subjectEntry.user));
    const unreadable = await unreadableScheduleEntryIds(knex, scope, remainingIds);
    remainingIds = remainingIds.filter((id) => !unreadable.has(id));
  }

  const allowedSet = new Set(remainingIds);
  return candidates.filter((c) => allowedSet.has(c.object_id)).map(unmaskedRow);
}

// ---------------------------------------------------------------------------
// Unified entry point: build pre-ranking authorized searchIndex relation
// ---------------------------------------------------------------------------

export async function buildAuthorizedSearchIndex(
  input: AuthorizedSearchIndexInput,
): Promise<AuthorizedSearchIndexResult> {
  const { knex, tenant, query, allowedTypes, acl, baseSearchIndex } = input;
  const mode = input.mode ?? 'full';
  const defaultBatchSize = mode === 'typeahead' ? DEFAULT_TYPEAHEAD_CANDIDATE_LIMIT : DEFAULT_FULL_CANDIDATE_BATCH_SIZE;
  const batchSize = Math.max(1, Math.floor(input.candidateBatchSize ?? defaultBatchSize));
  const maxCandidates = Math.max(batchSize, Math.floor(input.maxFallbackCandidates ?? DEFAULT_MAX_FALLBACK_CANDIDATES));

  if (acl.scopeFault || acl.clientAccess?.mode === 'denied' || allowedTypes.length === 0) {
    return { searchIndex: baseSearchIndex, allowedTypes: [], decidedTypes: [] };
  }

  const { replacedTypes, ticketTypes, projectTypes, assetTypes, documentTypes, scheduleTypes } =
    determineReplacedTypes(allowedTypes, acl);

  // Fast path: no policy-bearing family needs a canonical authorized relation.
  if (replacedTypes.length === 0) {
    return { searchIndex: baseSearchIndex, allowedTypes: [...allowedTypes], decidedTypes: [] };
  }

  const subjects = acl.policySubjects ?? [];
  try {
    const base = baseRelationSql(knex, tenant, baseSearchIndex);
    const portal = projectTypes.length > 0 || assetTypes.length > 0 ? await loadPortalScope(knex, acl) : [];

    const plans = await Promise.all([
      planTicketFamily(knex, tenant, acl, base, subjects, ticketTypes, input.requestCache ?? new RequestLocalAuthorizationCache()),
      planProjectFamily(knex, tenant, acl, base, subjects, projectTypes, portal),
      planAssetFamily(knex, tenant, base, subjects, assetTypes, portal),
      planDocumentFamily(knex, tenant, base, subjects, documentTypes),
      planScheduleFamily(knex, tenant, base, subjects, scheduleTypes),
    ]);

    const sqlBranches: SqlRelation[] = [];
    const fallbackPlans: Array<Extract<FamilyPlan, { kind: 'fallback' }>> = [];
    for (const plan of plans) {
      if (plan.kind === 'sql') {
        sqlBranches.push(...plan.branches);
      } else if (plan.kind === 'fallback') {
        fallbackPlans.push(plan);
      }
    }

    const admittedRows: AdmittedRowProjection[] = [];
    if (fallbackPlans.length > 0) {
      const parsed = parseQuery(query);
      const fallbackResults = await Promise.all(
        fallbackPlans.map((plan) =>
          scanFallbackFamily(knex, tenant, parsed, acl, base, plan, {
            mode,
            batchSize,
            maxCandidates,
          }),
        ),
      );
      for (const rows of fallbackResults) {
        admittedRows.push(...rows);
      }
    }

    const ordinaryTypes = allowedTypes.filter((t) => !replacedTypes.includes(t));
    if (ordinaryTypes.length === 0 && sqlBranches.length === 0 && admittedRows.length === 0) {
      return { searchIndex: baseSearchIndex, allowedTypes: [], decidedTypes: [] };
    }

    const colList = SEARCH_INDEX_COLUMNS.map((c) => `s.${c}`).join(', ');
    const branches: string[] = [];
    const bindings: Knex.RawBinding[] = [];

    if (ordinaryTypes.length > 0) {
      branches.push(`(SELECT ${colList} FROM ${base.sql} WHERE s.object_type <> ALL(?::text[]))`);
      bindings.push(...base.bindings, replacedTypes);
    }

    for (const branch of sqlBranches) {
      branches.push(branch.sql);
      bindings.push(...branch.bindings);
    }

    if (admittedRows.length > 0) {
      branches.push(`(
        SELECT
          s.tenant,
          s.object_type,
          s.object_id,
          s.parent_type,
          s.parent_id,
          CASE WHEN auth.rebuild_vector THEN auth.title ELSE s.title END AS title,
          CASE WHEN auth.rebuild_vector THEN auth.subtitle ELSE s.subtitle END AS subtitle,
          CASE WHEN auth.rebuild_vector THEN auth.body ELSE s.body END AS body,
          s.url,
          CASE WHEN auth.rebuild_vector THEN COALESCE(auth.metadata, '{}'::jsonb) ELSE s.metadata END AS metadata,
          s.visible_to_user_ids,
          s.visible_to_roles,
          s.is_internal_only,
          s.is_private,
          s.client_scope_id,
          s.required_permission,
          CASE WHEN auth.rebuild_vector THEN (
            setweight(public.process_large_lexemes(COALESCE(auth.vector_title, '')), 'A')
            || setweight(public.process_large_lexemes(COALESCE(auth.subtitle, '')), 'B')
            || setweight(public.process_large_lexemes(COALESCE(auth.body, '')), 'C')
          ) ELSE s.search_vector END AS search_vector,
          s.source_updated_at
        FROM ${base.sql}
        JOIN jsonb_to_recordset(?::jsonb) AS auth(
          object_type text,
          object_id text,
          title text,
          vector_title text,
          subtitle text,
          body text,
          metadata jsonb,
          rebuild_vector boolean
        ) ON auth.object_type = s.object_type AND auth.object_id = s.object_id
      )`);
      bindings.push(...base.bindings, JSON.stringify(admittedRows));
    }

    return {
      searchIndex: {
        sql: `(${branches.join(' UNION ALL ')}) s`,
        bindings,
      },
      allowedTypes: [...allowedTypes],
      decidedTypes: replacedTypes,
    };
  } catch (error) {
    // Fail closed on any authorization or rule-load fault: return zero rows rather than raw index data.
    logger.warn('[SearchACL] Failed to build authorized search relation; failing closed', {
      tenant,
      userId: acl.userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { searchIndex: baseSearchIndex, allowedTypes: [], decidedTypes: [] };
  }
}
