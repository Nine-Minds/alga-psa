import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IDocument, ITicket, IUser, SearchObjectType } from '@alga-psa/types';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  bundleRulesRestrict,
  createAuthorizationKernel,
  matchRulesForAction,
} from '@alga-psa/authorization/kernel';
import { builtinResolversRestrict } from '@alga-psa/authorization/kernel/builtinRuleResolvers';
import { createTicketReadScope, readableTicketIds } from '@alga-psa/authorization/ticketReadAuthorization';
import { toTicketAuthorizationRecord } from '@alga-psa/authorization/ticketRecordAuthorization';
import { createProjectActionDecider } from '@alga-psa/authorization/projectReadAuthorization';
import { authorizeAssetsForAction, createAssetReadContext } from '@alga-psa/authorization/assetReadAuthorization';
import { createScheduleEntryReadScope, unreadableScheduleEntryIds } from '@alga-psa/authorization/scheduleEntryReadAuthorization';
import {
  isReadFieldHidden,
  isRecordFieldHidden,
  isResourceHidden,
  projectReadableRecord,
} from '@alga-psa/authorization/recordProjection';
import { authorizeAndRedactDocuments } from '@alga-psa/shared/lib/documentAuthorization';
import { restrictTicketOriginSearch } from '@alga-psa/shared/lib/tickets/restrictTicketOriginSearch';
import logger from '@alga-psa/core/logger';

import {
  aclPredicateSql,
  commentVisibleToReader,
  restrictedAudienceReader,
  type SearchAclPrincipal,
  type SearchPolicySubject,
} from './acl';
import { flattenBlockNote, flattenJsonbPayload, truncateForIndex } from './normalize';
import { parseQuery, type SearchQueryOptions } from './query';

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

export interface AuthorizedSearchIndexInput {
  knex: Knex;
  tenant: string;
  query: string;
  allowedTypes: readonly SearchObjectType[];
  acl: SearchAclPrincipal;
  baseSearchIndex?: SearchQueryOptions['searchIndex'];
}

export interface AuthorizedSearchIndexResult {
  searchIndex: SearchQueryOptions['searchIndex'];
  allowedTypes: SearchObjectType[];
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
): { sql: string; bindings: Knex.RawBinding[] } {
  if (baseSearchIndex) {
    return { sql: baseSearchIndex.sql, bindings: [...baseSearchIndex.bindings] };
  }
  const scoped = tenantDb(knex, tenant).table('app_search_index').select('*').toSQL();
  return {
    sql: `(${scoped.sql}) s`,
    bindings: scoped.bindings as Knex.RawBinding[],
  };
}

function subjectRestrictsResource(subject: SearchPolicySubject, resource: string): boolean {
  if (!subject.hasPolicyRules) return false;
  if (subject.rules && subject.rules.length > 0 && bundleRulesRestrict([...subject.rules], resource, 'read')) {
    return true;
  }
  if (subject.subject && builtinResolversRestrict({ subject: subject.subject, resource: { type: resource, action: 'read' } })) {
    return true;
  }
  // When policySubjects was constructed with hasPolicyRules=true but rules were not cached on the subject, fail closed by evaluating canonically.
  if (!subject.rules) return true;
  return false;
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
  const pick = (family: readonly SearchObjectType[]) => family.filter((t) => allowedSet.has(t));

  const needTicket =
    acl.isInternal === false
    || subjects.some((s) => subjectRestrictsResource(s, 'ticket'));
  const needProject = subjects.some((s) => subjectRestrictsResource(s, 'project'));
  const needAsset = subjects.some((s) => subjectRestrictsResource(s, 'asset'));
  const needDocument =
    acl.isInternal === false
    || restrictedAudienceReader(acl) !== undefined
    || subjects.some((s) => subjectRestrictsResource(s, 'document') || subjectRestrictsResource(s, 'asset'));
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

/** Pre-fetch only rows that can match the query text + coarse SQL ACL so batch authorizers stay bounded. */
async function fetchCandidateRows(
  knex: Knex,
  tenant: string,
  query: string,
  types: readonly SearchObjectType[],
  acl: SearchAclPrincipal,
  baseSearchIndex?: SearchQueryOptions['searchIndex'],
): Promise<CandidateIndexRow[]> {
  if (types.length === 0) return [];
  const parsed = parseQuery(query);
  const aclPredicate = aclPredicateSql(acl);
  const searchIndex = restrictTicketOriginSearch(
    baseRelationSql(knex, tenant, baseSearchIndex),
    acl.canSearchTicketOrigins === true,
  );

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
    ] as Knex.RawBinding[],
  );
  return result.rows;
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

// ---------------------------------------------------------------------------
// Ticket & ticket_comment canonical adapter (F005, F015)
// ---------------------------------------------------------------------------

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
): Promise<AdmittedRowProjection[]> {
  if (candidates.length === 0) return [];

  const ticketCandidates = candidates.filter((c) => c.object_type === 'ticket');
  const commentCandidates = candidates.filter((c) => c.object_type === 'ticket_comment');

  // Verify live comments (deleted/unpublished/internal/audience) and collect parent ticket ids.
  const commentById = new Map<string, { ticket_id: string; is_internal: boolean | null }>();
  if (commentCandidates.length > 0) {
    const commentIds = commentCandidates.map((c) => c.object_id);
    const liveComments = (await tenantDb(knex, tenant)
      .table<{ comment_id: string; ticket_id: string; is_internal: boolean | null }>('comments')
      .select('comment_id', 'ticket_id', 'is_internal')
      .whereIn('comment_id', commentIds)
      .whereNull('deleted_at')
      .where('publish_state', 'published')) as Array<{ comment_id: string; ticket_id: string; is_internal: boolean | null }>;

    const reader = acl.isInternal
      ? restrictedAudienceReader(acl)
      : { kind: 'requester' as const, tenant };

    for (const comment of liveComments) {
      if (comment.is_internal && !acl.isInternal) continue;
      if (reader !== undefined && !(await commentVisibleToReader(knex, acl, comment.comment_id, reader))) continue;
      commentById.set(comment.comment_id, { ticket_id: comment.ticket_id, is_internal: comment.is_internal });
    }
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
      't.billing_profile_id',
      't.attributes',
      'c.client_name',
    )) as LiveTicketRow[];
  const ticketById = new Map(liveTickets.map((t) => [t.ticket_id, t]));
  if (ticketById.size === 0) return [];

  // Intersect across all policy subjects (1 normal, 2 act-as); union redactions.
  const admittedTicketRedactions = new Map<string, Set<string>>();
  for (const id of ticketById.keys()) admittedTicketRedactions.set(id, new Set());

  for (const subjectEntry of subjects) {
    const requestCache = new RequestLocalAuthorizationCache();
    const scope = await createTicketReadScope(knex, tenant, subjectEntry.user, requestCache);
    const hasRedactions = scope.rules.some((rule) => (rule.redactedFields?.length ?? 0) > 0);
    const remainingIds = [...admittedTicketRedactions.keys()];
    if (remainingIds.length === 0) break;

    if (!hasRedactions) {
      const readable = await readableTicketIds(knex, scope, remainingIds);
      for (const id of remainingIds) {
        if (!readable.has(id)) admittedTicketRedactions.delete(id);
      }
    } else {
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
            subject: scope.subject,
            resource: { type: 'ticket', action: 'read', id: ticketId },
            record: toTicketAuthorizationRecord(ticket as unknown as Partial<ITicket>),
            selectedBoardIds: scope.selectedBoardIds,
            contactVisibility: scope.contactVisibility,
            requestCache,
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
    const commentBodyHidden = isReadFieldHidden(redactedFields, ['comments', 'note', 'body', 'description', 'comments.note']);

    out.push({
      object_type: 'ticket_comment',
      object_id: candidate.object_id,
      title: displayTitle,
      vector_title: vectorTitle,
      subtitle,
      body: commentBodyHidden ? null : candidate.body,
      metadata: parseMetadata(candidate.metadata),
      rebuild_vector: true,
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Project family canonical adapter (F016)
// ---------------------------------------------------------------------------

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

  for (const subjectEntry of subjects) {
    const remainingIds = [...admittedProjectRedactions.keys()];
    if (remainingIds.length === 0) break;
    const decider = await createProjectActionDecider(
      knex,
      tenant,
      subjectEntry.user,
      'read',
      subjectEntry.user.apiKeyId ?? subjectEntry.user.api_key_id ?? null,
    );
    const decisions = await Promise.all(
      remainingIds.map(async (projectId) => {
        const project = projectById.get(projectId)!;
        const decision = await decider(project);
        return { projectId, decision };
      }),
    );
    for (const { projectId, decision } of decisions) {
      if (!decision.allowed) {
        admittedProjectRedactions.delete(projectId);
      } else {
        const set = admittedProjectRedactions.get(projectId);
        if (set) for (const field of decision.redactedFields) set.add(field);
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
// Asset canonical adapter (F003, F017)
// ---------------------------------------------------------------------------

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

  for (const subjectEntry of subjects) {
    const remainingIds = [...admittedRedactions.keys()];
    if (remainingIds.length === 0) break;
    const remainingAssets = remainingIds.map((id) => assetById.get(id)!);
    const context = await createAssetReadContext(knex, tenant, subjectEntry.user);
    const decisions = await authorizeAssetsForAction(knex, tenant, context, remainingAssets, 'read');

    for (let index = 0; index < remainingAssets.length; index += 1) {
      const asset = remainingAssets[index];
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
// Document canonical adapter (F018 — includes linked-asset documents & redactions)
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

async function authorizeDocumentFamily(
  knex: Knex,
  tenant: string,
  subjects: readonly SearchPolicySubject[],
  candidates: readonly CandidateIndexRow[],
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
      'dbc.block_data',
      'dc.content as side_content',
    )) as LiveDocumentRow[];
  const docById = new Map(liveDocs.map((d) => [d.document_id, d]));
  if (docById.size === 0) return [];

  // Track admitted document ids and which fields each subject removed or redacted.
  let remainingIds = [...docById.keys()];
  const removedFieldsByDoc = new Map<string, Set<string>>();
  for (const id of remainingIds) removedFieldsByDoc.set(id, new Set());

  for (const subjectEntry of subjects) {
    if (remainingIds.length === 0) break;
    const docsToCheck = remainingIds.map((id) => docById.get(id)!);
    const authorizedDocs = await authorizeAndRedactDocuments(
      knex as Knex.Transaction,
      tenant,
      subjectEntry.user as unknown as IUser,
      docsToCheck as unknown as IDocument[],
    );
    const authorizedById = new Map(authorizedDocs.map((d) => [d.document_id, d as unknown as Record<string, unknown>]));

    // Collect rule-level redactedFields for `document:read` so prefixed aliases (e.g. `documents.content`) apply too.
    const ruleRedactedFields = subjectEntry.rules
      ? matchRulesForAction([...subjectEntry.rules], 'document', 'read').flatMap((r) => r.redactedFields ?? [])
      : [];

    const nextRemaining: string[] = [];
    for (const id of remainingIds) {
      const authorized = authorizedById.get(id);
      if (!authorized) {
        removedFieldsByDoc.delete(id);
        continue;
      }
      nextRemaining.push(id);
      const removed = removedFieldsByDoc.get(id)!;
      for (const field of ruleRedactedFields) removed.add(field);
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
// Schedule entry canonical adapter (F006)
// ---------------------------------------------------------------------------

async function authorizeScheduleFamily(
  knex: Knex,
  tenant: string,
  subjects: readonly SearchPolicySubject[],
  candidates: readonly CandidateIndexRow[],
): Promise<AdmittedRowProjection[]> {
  if (candidates.length === 0) return [];
  let remainingIds = candidates.map((c) => c.object_id);

  for (const subjectEntry of subjects) {
    if (remainingIds.length === 0) break;
    const scope = await createScheduleEntryReadScope(knex, tenant, subjectEntry.user);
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

  if (acl.scopeFault || acl.clientAccess?.mode === 'denied' || allowedTypes.length === 0) {
    return { searchIndex: baseSearchIndex, allowedTypes: [] };
  }

  const { replacedTypes, ticketTypes, projectTypes, assetTypes, documentTypes, scheduleTypes } =
    determineReplacedTypes(allowedTypes, acl);

  // Fast path: no policy-bearing family needs a canonical authorized relation.
  if (replacedTypes.length === 0) {
    return { searchIndex: baseSearchIndex, allowedTypes: [...allowedTypes] };
  }

  const subjects = acl.policySubjects ?? [];
  try {
    const candidates = await fetchCandidateRows(knex, tenant, query, replacedTypes, acl, baseSearchIndex);

    const byType = (types: readonly SearchObjectType[]) => {
      const set = new Set(types);
      return candidates.filter((c) => set.has(c.object_type));
    };

    const [ticketRows, projectRows, assetRows, documentRows, scheduleRows] = await Promise.all([
      authorizeTicketFamily(knex, tenant, acl, subjects, byType(ticketTypes)),
      authorizeProjectFamily(knex, tenant, acl, subjects, byType(projectTypes)),
      authorizeAssetFamily(knex, tenant, subjects, byType(assetTypes)),
      authorizeDocumentFamily(knex, tenant, subjects, byType(documentTypes)),
      authorizeScheduleFamily(knex, tenant, subjects, byType(scheduleTypes)),
    ]);

    const admittedRows: AdmittedRowProjection[] = [
      ...ticketRows,
      ...projectRows,
      ...assetRows,
      ...documentRows,
      ...scheduleRows,
    ];

    const ordinaryTypes = allowedTypes.filter((t) => !replacedTypes.includes(t));
    if (ordinaryTypes.length === 0 && admittedRows.length === 0) {
      return { searchIndex: baseSearchIndex, allowedTypes: [] };
    }

    const base = baseRelationSql(knex, tenant, baseSearchIndex);
    const colList = SEARCH_INDEX_COLUMNS.map((c) => `s.${c}`).join(', ');
    const branches: string[] = [];
    const bindings: Knex.RawBinding[] = [];

    if (ordinaryTypes.length > 0) {
      branches.push(`(SELECT ${colList} FROM ${base.sql} WHERE s.object_type <> ALL(?::text[]))`);
      bindings.push(...base.bindings, replacedTypes);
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
    };
  } catch (error) {
    // Fail closed on any authorization or rule-load fault: return zero rows rather than raw index data.
    logger.warn('[SearchACL] Failed to build authorized search relation; failing closed', {
      tenant,
      userId: acl.userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { searchIndex: baseSearchIndex, allowedTypes: [] };
  }
}
