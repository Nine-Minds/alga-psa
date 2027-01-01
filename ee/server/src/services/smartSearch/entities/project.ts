/**
 * Smart search over the Projects list.
 *
 * Scope: the chip-filtered project ids the page holds (the Projects list is
 * filtered in the browser over the whole set), re-authorized here per row.
 * Candidate text: name, number, client, contact, manager, description, the
 * project's current facts (status, closed and inactive flags, dates, budget)
 * as named text, then its tasks newest-updated first (phase, name, status,
 * assignee, priority, due date, description) and finally recent task comments
 * from `app_search_index`, which carries the same visibility columns keyword
 * search filters on. Tasks take budget before comments: a project is mostly
 * described by what it has to get done.
 */

import type { Knex } from 'knex';
import { z } from 'zod';
import { tenantDb } from '@alga-psa/db';
import { serves } from '@alga-psa/core/capability';
import { isCoManagedWorkspace } from '@alga-psa/co-managed/coManagedWorkspace';
import {
  CO_MANAGED_PROJECT_COLUMNS,
  CO_MANAGED_TASK_COLUMNS,
  coManagedHiddenColumns,
  selectCoManagedColumn,
  coManagedProjectFamilyMask,
  canExposeCoManagedPhaseStatusMappings,
} from '@alga-psa/co-managed/projectFieldMask';
import { authorizeProjectIdsWithRedactions, loadProjectListItemsByIds } from '@alga-psa/projects/actions/projectActions';
import type { ProjectSmartSearchRowMetadata, ProjectSmartSearchScope } from '@alga-psa/projects/lib/smartProjectSearch/types';
import { aclPredicateSql, type SearchAclPrincipal } from '@alga-psa/search/acl';
import { resolveSearchPrincipal, type SearchPrincipalInput } from '@alga-psa/search/runAppSearch';
import type { IProject, IUserWithRoles } from '@alga-psa/types';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

import { SMART_SEARCH_BUDGETS, type CandidateBudgets } from '../budgets';
import {
  assembleCandidate,
  nonEmpty,
  normalizeRichText,
  toIso,
  type CandidateChild,
  type SmartSearchCandidate,
} from '../candidate';
import type { SmartSearchEntityDefinition, SmartSearchRedactions } from '../entityDefinition';
import type { RelevancePrompt } from '../scoreBatch';

export const projectSmartSearchScopeSchema = z.object({
  projectIds: z.array(z.string().guid()),
});

export interface ProjectTextRow {
  project_id: string;
  project_number: string | null;
  project_name: string | null;
  description: string | null;
  client_name: string | null;
  contact_name: string | null;
  status_name: string | null;
  is_closed: boolean | null;
  is_inactive: boolean | null;
  manager_name: string | null;
  start_date: Date | string | null;
  end_date: Date | string | null;
  created_at: Date | string | null;
  updated_at: Date | string | null;
  budgeted_hours: number | string | null;
}

export interface ProjectTaskRow {
  project_id: string;
  phase_name: string | null;
  task_name: string | null;
  description: string | null;
  status_name: string | null;
  is_closed: boolean | null;
  priority_name: string | null;
  assigned_to_name: string | null;
  due_date: Date | string | null;
  updated_at: Date | string | null;
}

export interface ProjectCommentRow {
  project_id: string;
  task_name: string | null;
  body: string | null;
  source_updated_at: Date | string;
}

/** The JSON Jev reads for one project. `tasks` and `comments` must be newest first. Exported for tests. */
export function assembleProjectCandidate(
  row: ProjectTextRow,
  tasks: ProjectTaskRow[],
  comments: ProjectCommentRow[],
  budgets: CandidateBudgets = SMART_SEARCH_BUDGETS
): SmartSearchCandidate {
  const budgetedHours = row.budgeted_hours === null || row.budgeted_hours === undefined ? null : Number(row.budgeted_hours);
  return assembleCandidate(
    {
      id: row.project_id,
      head: {
        project_number: row.project_number ?? '',
        project_name: row.project_name?.trim() || row.project_number || row.project_id,
        client: nonEmpty(row.client_name),
        contact: nonEmpty(row.contact_name),
        status: nonEmpty(row.status_name),
        is_closed: row.is_closed === true,
        is_inactive: row.is_inactive === true,
        project_manager: nonEmpty(row.manager_name),
        start_date: toIso(row.start_date),
        end_date: toIso(row.end_date),
        created_at: toIso(row.created_at),
        updated_at: toIso(row.updated_at),
        budgeted_hours: budgetedHours !== null && Number.isFinite(budgetedHours) ? budgetedHours : null,
      },
      description: row.description,
      sections: [
        {
          key: 'tasks',
          items: tasks.map(
            (task): CandidateChild => ({
              phase: nonEmpty(task.phase_name),
              task: task.task_name?.trim() ?? '',
              status: nonEmpty(task.status_name),
              is_closed: task.is_closed,
              priority: nonEmpty(task.priority_name),
              assigned_to: nonEmpty(task.assigned_to_name),
              due_date: toIso(task.due_date),
              text: normalizeRichText(task.description),
            })
          ),
        },
        {
          key: 'comments',
          items: comments
            .map((comment): CandidateChild => ({ task: nonEmpty(comment.task_name), text: normalizeRichText(comment.body) }))
            .filter((comment) => comment.text.length > 0),
        },
      ],
    },
    budgets
  );
}

export async function loadProjectTextRows(
  trx: Knex.Transaction,
  tenant: string,
  projectIds: string[],
  redactedFields: readonly string[]
): Promise<ProjectTextRow[]> {
  // A hidden project (or identifier) yields no row; hidden columns are NULL, a hidden title the neutral one.
  const mask = coManagedProjectFamilyMask(redactedFields, 'project');
  if (mask.dropRow) {
    return [];
  }
  const hidden = coManagedHiddenColumns(redactedFields, CO_MANAGED_PROJECT_COLUMNS);
  const db = tenantDb(trx, tenant);
  const query = db.table('projects as p');
  db.tenantJoin(query, 'clients as c', 'p.client_id', 'c.client_id', { type: 'left' });
  db.tenantJoin(query, 'contacts as ct', 'p.contact_name_id', 'ct.contact_name_id', { type: 'left' });
  db.tenantJoin(query, 'statuses as s', 'p.status', 's.status_id', { type: 'left' });
  db.tenantJoin(query, 'users as mu', 'p.assigned_to', 'mu.user_id', { type: 'left' });
  return query
    .whereIn('p.project_id', projectIds)
    .select(
      'p.project_id',
      selectCoManagedColumn(trx, hidden, 'project_number', 'text', 'p.project_number'),
      mask.title ? trx.raw('?::text as project_name', [mask.neutralTitle]) : 'p.project_name',
      mask.body ? trx.raw('NULL::text as description') : 'p.description',
      selectCoManagedColumn(trx, hidden, 'client_name', 'text', 'c.client_name'),
      selectCoManagedColumn(trx, hidden, 'contact_name', 'text', 'ct.full_name'),
      selectCoManagedColumn(trx, hidden, 'status_name', 'text', 's.name'),
      selectCoManagedColumn(trx, hidden, 'is_closed', 'boolean', 's.is_closed'),
      selectCoManagedColumn(trx, hidden, 'is_inactive', 'boolean', 'p.is_inactive'),
      selectCoManagedColumn(trx, hidden, 'manager_name', 'text', "NULLIF(TRIM(CONCAT(mu.first_name, ' ', mu.last_name)), '')"),
      selectCoManagedColumn(trx, hidden, 'start_date', 'timestamptz', 'p.start_date'),
      selectCoManagedColumn(trx, hidden, 'end_date', 'timestamptz', 'p.end_date'),
      selectCoManagedColumn(trx, hidden, 'created_at', 'timestamptz', 'p.created_at'),
      selectCoManagedColumn(trx, hidden, 'updated_at', 'timestamptz', 'p.updated_at'),
      selectCoManagedColumn(trx, hidden, 'budgeted_hours', 'numeric', 'p.budgeted_hours')
    );
}

export async function loadProjectTaskRows(
  trx: Knex.Transaction,
  tenant: string,
  projectIds: string[],
  redactedFields: readonly string[]
): Promise<ProjectTaskRow[]> {
  // A task is shown through its phase: hiding either resource (or an identifier) hides the task.
  const taskMask = coManagedProjectFamilyMask(redactedFields, 'project_task');
  const phaseMask = coManagedProjectFamilyMask(redactedFields, 'project_phase');
  if (taskMask.dropRow || phaseMask.dropRow) {
    return [];
  }
  const hidden = coManagedHiddenColumns(redactedFields, CO_MANAGED_TASK_COLUMNS);
  const exposePhaseMappings = canExposeCoManagedPhaseStatusMappings(redactedFields);
  const db = tenantDb(trx, tenant);
  // Newest-updated first per project, capped per project so a 300-task project
  // does not pull 300 rows the budget will throw away.
  const query = db.table('project_tasks as pt');
  db.tenantJoin(query, 'project_phases as ph', 'pt.phase_id', 'ph.phase_id');
  db.tenantJoin(query, 'project_status_mappings as psm', 'pt.project_status_mapping_id', 'psm.project_status_mapping_id', {
    type: 'left',
    on(join) {
      if (!exposePhaseMappings) join.andOn('psm.project_id', '=', 'ph.project_id').andOnNull('psm.phase_id');
    },
  });
  db.tenantJoin(query, 'statuses as ts', 'psm.status_id', 'ts.status_id', { type: 'left' });
  db.tenantJoin(query, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
  db.tenantJoin(query, 'priorities as pr', 'pt.priority_id', 'pr.priority_id', { type: 'left' });
  db.tenantJoin(query, 'users as au', 'pt.assigned_to', 'au.user_id', { type: 'left' });
  const ranked = query
    .whereIn('ph.project_id', projectIds)
    .select(
      'ph.project_id',
      hidden.has('phase_id') ? trx.raw('NULL::text as phase_name')
        : phaseMask.title ? trx.raw('?::text as phase_name', [phaseMask.neutralTitle]) : 'ph.phase_name',
      taskMask.title ? trx.raw('?::text as task_name', [taskMask.neutralTitle]) : 'pt.task_name',
      taskMask.body ? trx.raw('NULL::text as description') : 'pt.description',
      selectCoManagedColumn(trx, hidden, 'status_name', 'text', "COALESCE(NULLIF(psm.custom_name, ''), ts.name, ss.name)"),
      selectCoManagedColumn(trx, hidden, 'is_closed', 'boolean',
        exposePhaseMappings ? 'COALESCE(ts.is_closed, ss.is_closed, false)' : 'COALESCE(ts.is_closed, ss.is_closed)'),
      selectCoManagedColumn(trx, hidden, 'priority_name', 'text', 'pr.priority_name'),
      selectCoManagedColumn(trx, hidden, 'assigned_to_name', 'text', "NULLIF(TRIM(CONCAT(au.first_name, ' ', au.last_name)), '')"),
      selectCoManagedColumn(trx, hidden, 'due_date', 'timestamptz', 'pt.due_date'),
      selectCoManagedColumn(trx, hidden, 'updated_at', 'timestamptz', 'pt.updated_at'),
      trx.raw('ROW_NUMBER() OVER (PARTITION BY ph.project_id ORDER BY pt.updated_at DESC NULLS LAST) AS rn')
    )
    .as('ranked');

  return trx
    .from(ranked)
    .where('rn', '<=', SMART_SEARCH_BUDGETS.childRowsPerCandidateFetchLimit)
    .orderBy([{ column: 'project_id' }, { column: 'updated_at', order: 'desc' }])
    .select(
      'project_id',
      'phase_name',
      'task_name',
      'description',
      'status_name',
      'is_closed',
      'priority_name',
      'assigned_to_name',
      'due_date',
      'updated_at'
    );
}

async function loadVisibleCommentRows(
  trx: Knex.Transaction,
  tenant: string,
  principal: SearchAclPrincipal,
  projectIds: string[],
  coManaged: boolean
): Promise<ProjectCommentRow[]> {
  // Task conversations are L4c for a co-managed reader: they never reach the scorer, as keyword search
  // (`withProjectSearchAccess`) excludes `project_task_comment` for the same reader.
  if (coManaged) {
    return [];
  }
  const acl = aclPredicateSql(principal);
  const db = tenantDb(trx, tenant);
  // Task comments index under their task, and the index stores `parent_id` as
  // text while `project_tasks.task_id` is a uuid. A derived table of the
  // scoped projects' tasks carries the id as text so the join needs no cast
  // on the indexed column, and climbs task → phase → project once.
  const tasks = db.subquery('project_tasks as pt');
  db.tenantJoin(tasks, 'project_phases as ph', 'pt.phase_id', 'ph.phase_id');
  const taskKeys = tasks
    .whereIn('ph.project_id', projectIds)
    .select('pt.tenant', 'ph.project_id', trx.raw('pt.task_id::text as task_key'))
    .as('tk');
  // LEVERAGE: friction search-acl-alias — aclPredicateSql's board clause assumes the index is aliased `s`; every reader must match it.
  const query = db.table('app_search_index as s');
  db.tenantJoinSubquery(query, taskKeys, 's.parent_id', 'tk.task_key', {
    rootTenantColumn: 's.tenant',
    joinedTenantColumn: 'tk.tenant',
  });
  const ranked = query
    .where('s.object_type', 'project_task_comment')
    .whereRaw(acl.sql, acl.bindings)
    .select(
      'tk.project_id',
      's.title as task_name',
      's.body',
      's.source_updated_at',
      trx.raw('ROW_NUMBER() OVER (PARTITION BY tk.project_id ORDER BY s.source_updated_at DESC) AS rn')
    )
    .as('ranked');

  return trx
    .from(ranked)
    .where('rn', '<=', SMART_SEARCH_BUDGETS.childRowsPerCandidateFetchLimit)
    .orderBy([{ column: 'project_id' }, { column: 'source_updated_at', order: 'desc' }])
    .select('project_id', 'task_name', 'body', 'source_updated_at');
}

function groupBy<T extends { project_id: string }>(rows: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const list = map.get(row.project_id) ?? [];
    list.push(row);
    map.set(row.project_id, list);
  }
  return map;
}

/** Whether the co-managed project policy applies to this tenant, gated as `withProjectSearchAccess` gates it. */
async function isCoManagedProjectPolicy(trx: Knex.Transaction, tenant: string): Promise<boolean> {
  return (await serves('co-managed', tenant)).served && (await isCoManagedWorkspace(trx, tenant));
}

export async function loadProjectCandidates(
  trx: Knex.Transaction,
  tenant: string,
  user: SearchPrincipalInput,
  projectIds: string[],
  redactions: SmartSearchRedactions = new Map()
): Promise<SmartSearchCandidate[]> {
  if (projectIds.length === 0) {
    return [];
  }
  const principal = await resolveSearchPrincipal(trx, tenant, user);
  if (principal?.scopeFault || principal?.clientAccess?.mode === 'denied') {
    return [];
  }
  const coManaged = await isCoManagedProjectPolicy(trx, tenant);

  // Projects can carry different redaction sets; each set is read with its own masked projection and
  // sets are never merged (a union over-masks, an intersection leaks).
  const groups = new Map<string, { redactedFields: string[]; ids: string[] }>();
  for (const projectId of projectIds) {
    const fields = Array.from(new Set(redactions.get(projectId) ?? [])).sort();
    const key = JSON.stringify(fields);
    const group = groups.get(key) ?? { redactedFields: fields, ids: [] };
    group.ids.push(projectId);
    groups.set(key, group);
  }

  const projectRows: ProjectTextRow[] = [];
  const taskRows: ProjectTaskRow[] = [];
  const commentRows: ProjectCommentRow[] = [];
  for (const { redactedFields, ids } of groups.values()) {
    const [projects, tasks, comments] = await Promise.all([
      loadProjectTextRows(trx, tenant, ids, redactedFields),
      loadProjectTaskRows(trx, tenant, ids, redactedFields),
      // A reader with any redaction gets no comment text either: comments are not field-maskable.
      loadVisibleCommentRows(trx, tenant, principal, ids, coManaged || redactedFields.length > 0),
    ]);
    projectRows.push(...projects);
    taskRows.push(...tasks);
    commentRows.push(...comments);
  }
  const tasksByProject = groupBy(taskRows);
  const commentsByProject = groupBy(commentRows);

  const rowsById = new Map(projectRows.map((row) => [row.project_id, row] as const));
  const candidates: SmartSearchCandidate[] = [];
  for (const projectId of projectIds) {
    const row = rowsById.get(projectId);
    if (!row) {
      // Deleted between enumeration and load, or hidden from this reader; the runner reports it as unscored.
      continue;
    }
    candidates.push(
      assembleProjectCandidate(row, tasksByProject.get(projectId) ?? [], commentsByProject.get(projectId) ?? [])
    );
  }
  return candidates;
}

export const PROJECT_RELEVANCE: RelevancePrompt = {
  question: (ref, index) =>
    `Is the project with ref \`${ref}\` (at \`candidates[${index}]\`) about the work, ` +
    'deliverable, client, person, or subject described by `query`, judging from its ' +
    'project_name, description, tasks, and comments? Judge only that candidate. A project ' +
    'whose name, description, tasks, and comments say nothing about what `query` describes ' +
    'is not about it. The candidate also carries its current status, is_closed and ' +
    'is_inactive flags, project_manager, contact, client, and start_date, end_date, ' +
    'created_at, and updated_at as ISO 8601 date-times, and each task carries its phase, ' +
    'status, assigned_to, priority, and due_date; use those only when `query` refers to ' +
    'such things.',
  criteria: {
    true:
      'The project name, description, tasks, or comments concern what the query describes, ' +
      'even when they use different words, name a specific product or vendor where the query ' +
      'names a category, or when the match is in one task or comment rather than the project ' +
      'name. When the query mentions a status, whether the project is closed or inactive, a ' +
      'manager, contact, or client, or a time such as a deadline or when it started, was ' +
      'created, or was updated, the project matches on those too.',
    false:
      'The project name, description, tasks, and comments are about different work or say ' +
      'nothing about what the query describes, or the query names a status, closed or inactive ' +
      'state, manager, contact, client, or time that the project does not match. An empty ' +
      'description with no tasks or comments is not evidence of relevance. Sharing a client, a ' +
      'manager, or a few incidental words the query does not ask about does not make it relevant.',
  },
};

function uniqueIds(ids: string[]): string[] {
  return Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.length > 0)));
}

export const projectSmartSearch: SmartSearchEntityDefinition<ProjectSmartSearchScope, IProject, ProjectSmartSearchRowMetadata> = {
  entity: 'project',
  permissionResource: 'project',
  noun: 'projects',
  scopeSchema: projectSmartSearchScopeSchema,
  normalizeScope: (scope) => ({ projectIds: uniqueIds(scope.projectIds) }),
  enumerate: async (scope) => {
    const authorized = await authorizeProjectIdsWithRedactions(scope.projectIds);
    if (isActionMessageError(authorized) || isActionPermissionError(authorized)) {
      return authorized;
    }
    return authorized.map(({ projectId, redactedFields }) => ({ id: projectId, redactedFields }));
  },
  loadCandidates: loadProjectCandidates,
  hydrateRows: async (_scope, ids, redactions) => {
    const result = await loadProjectListItemsByIds(ids, Object.fromEntries(
      ids.flatMap((id) => (redactions.has(id) ? [[id, [...(redactions.get(id) ?? [])]] as const] : []))
    ));
    if (isActionMessageError(result) || isActionPermissionError(result)) {
      return result;
    }
    return { rows: result.projects, metadata: result.metadata };
  },
  rowId: (project) => project.project_id,
  relevance: PROJECT_RELEVANCE,
};
