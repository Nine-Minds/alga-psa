'use server'

import type { ITag, IUserWithRoles } from '@alga-psa/types';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { coManagedProjectFamilyMask } from '@alga-psa/co-managed/projectFieldMask';
import { loadAuthorizedProjectProjections } from '../lib/projectReadProjection';
import { loadAuthorizedProjectPhases } from '../lib/projectPhaseReadProjection';
import { loadAuthorizedProjectTasks, projectTaskHiddenFields } from '../lib/projectTaskReadProjection';
import { findTagsByEntityIds } from '@alga-psa/tags/actions/tagActions';
import { isTagActionError } from '@alga-psa/tags/actions/tagActionErrors';
import { isProjectFamilyFieldHidden } from '@alga-psa/types';
import { Knex } from 'knex';
import { extractTaskDescriptionText } from '../lib/taskRichText';
import { assertPsaOnlyTenantAccess, ProductAccessError } from '@shared/services/productAccessGuard';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

const MAX_EXPORT_ROWS = 10000;

const CSV_FIELDS = [
  'task_name',
  'description',
  'phase',
  'status',
  'is_closed',
  'task_type',
  'priority',
  'assigned_to',
  'assigned_team',
  'start_date',
  'due_date',
  'estimated_hours',
  'actual_hours',
  'checklist_progress',
  'tags',
  'created_at',
  'updated_at',
] as const;

/** The masked task fields each CSV column is derived from; a column is blank when any of them is hidden. */
const CSV_SOURCE_FIELDS: Record<string, readonly string[]> = {
  task_name: ['task_name'],
  description: ['description', 'description_rich_text'],
  status: ['project_status_mapping_id', 'status_name'],
  is_closed: ['project_status_mapping_id', 'is_closed'],
  task_type: ['task_type_key'],
  priority: ['priority_id', 'priority_name'],
  assigned_to: ['assigned_to'],
  assigned_team: ['assigned_team_id'],
  start_date: ['start_date'],
  due_date: ['due_date'],
  estimated_hours: ['estimated_hours'],
  actual_hours: ['actual_hours'],
  checklist_progress: ['checklist_items'],
  tags: ['tags'],
  created_at: ['created_at'],
  updated_at: ['updated_at'],
};

const CSV_HEADERS: Record<string, string> = {
  task_name: 'Task Name',
  description: 'Description',
  phase: 'Phase',
  status: 'Status',
  is_closed: 'Is Closed',
  task_type: 'Task Type',
  priority: 'Priority',
  assigned_to: 'Assigned To',
  assigned_team: 'Assigned Team',
  start_date: 'Start Date',
  due_date: 'Due Date',
  estimated_hours: 'Estimated Hours',
  actual_hours: 'Actual Hours',
  checklist_progress: 'Checklist Progress',
  tags: 'Tags',
  created_at: 'Created At',
  updated_at: 'Updated At',
};

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

function formatDate(value: string | Date | null | undefined): string {
  if (!value) return '';
  const date = typeof value === 'string' ? new Date(value) : value;
  if (isNaN(date.getTime())) return '';
  return date.toISOString();
}

/**
 * project_tasks stores durations as whole minutes; the "Estimated Hours" and
 * "Actual Hours" columns are hours, so a round-trip through the importer keeps
 * the same value.
 */
function formatMinutesAsHours(minutes: number): string {
  return String(Number((Number(minutes) / 60).toFixed(2)));
}

function formatTaskType(typeKey: string | null | undefined): string {
  if (!typeKey) return '';
  // Convert snake_case keys to title case
  return typeKey
    .split('_')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

interface TaskRow {
  task_id: string;
  task_name: string;
  description: string | null;
  description_rich_text: string | null;
  phase_id: string;
  assigned_to: string | null;
  assigned_team_id: string | null;
  estimated_hours: number | null;
  actual_hours: number | null;
  project_status_mapping_id: string;
  created_at: Date;
  updated_at: Date;
  wbs_code: string;
  start_date: Date | null;
  due_date: Date | null;
  priority_id: string | null;
  task_type_key: string;
  tenant: string;
  // Derived display values from the masked task projection: null when the reader's restrictions hide them.
  assigned_to_name: string | null;
  status_name: string | null;
  is_closed: boolean | null;
  priority_name: string | null;
}

interface NameLookups {
  teams: Record<string, string>;
  phases: Record<string, string>;
  taskTypes: Record<string, string>;
}

interface ChecklistCounts {
  total: number;
  completed: number;
}

type PhaseIdRow = {
  phase_id: string;
};

export type ProjectTaskExportActionError = ActionMessageError | ActionPermissionError;

function projectTaskExportErrorFrom(error: unknown): ProjectTaskExportActionError | null {
  if (error instanceof ProductAccessError) {
    return permissionError(error.message);
  }

  if (error instanceof Error) {
    const message = error.message;
    if (message.includes('Permission denied')) {
      return permissionError(message);
    }
    if (message.includes('Product access denied')) {
      return permissionError(message);
    }
    if (message === 'Project not found') {
      return actionError(message, 'projects:errors.project.notFound');
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected projects, phases, or tasks is invalid. Please refresh and try again.', 'projects:errors.export.invalidValue');
  }
  if (dbError?.code === '23503') {
    return actionError('One of the selected project records no longer exists. Please refresh and try again.', 'projects:errors.project.referenceMissing');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required project export field: ${dbError.column}.`,
          'projects:errors.export.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required project export field.', 'projects:errors.export.missingField');
  }

  return null;
}

function taskToRow(
  task: TaskRow,
  lookups: NameLookups,
  taskTags: Record<string, ITag[]>,
  checklistCounts: Record<string, ChecklistCounts>,
): Record<string, string> {
  const assignedToName = task.assigned_to_name?.trim() ? task.assigned_to_name : '';
  const assignedTeamName = task.assigned_team_id
    ? lookups.teams[task.assigned_team_id] || ''
    : '';
  const phaseName = lookups.phases[task.phase_id] || '';
  const statusName = task.status_name || '';
  const isClosed = task.is_closed ? 'Yes' : 'No';
  const priorityName = task.priority_name || '';

  const tags = (taskTags[task.task_id] || []).map(t => t.tag_text).join(', ');

  const checklist = checklistCounts[task.task_id];
  const checklistProgress = checklist
    ? `${checklist.completed}/${checklist.total}`
    : '';

  const taskTypeName = task.task_type_key
    ? lookups.taskTypes[task.task_type_key] || formatTaskType(task.task_type_key)
    : '';

  return {
    task_name: task.task_name || '',
    description: extractTaskDescriptionText(task.description_rich_text ?? task.description, true) || '',
    phase: phaseName,
    status: statusName,
    is_closed: isClosed,
    task_type: taskTypeName,
    priority: priorityName,
    assigned_to: assignedToName,
    assigned_team: assignedTeamName,
    start_date: formatDate(task.start_date),
    due_date: formatDate(task.due_date),
    estimated_hours: task.estimated_hours != null ? formatMinutesAsHours(task.estimated_hours) : '',
    actual_hours: task.actual_hours != null ? formatMinutesAsHours(task.actual_hours) : '',
    checklist_progress: checklistProgress,
    tags,
    created_at: formatDate(task.created_at),
    updated_at: formatDate(task.updated_at),
  };
}

async function resolveNameLookups(
  trx: Knex.Transaction,
  tenant: string,
  tasks: TaskRow[],
  projectId: string,
  redactedFields: string[],
): Promise<NameLookups> {
  const teamIds = new Set<string>();
  const phaseIds = new Set<string>();

  for (const t of tasks) {
    if (t.assigned_team_id) teamIds.add(t.assigned_team_id);
    phaseIds.add(t.phase_id);
  }

  const lookups: NameLookups = {
    teams: {},
    phases: {},
    taskTypes: {},
  };

  const promises: Promise<void>[] = [];

  // Resolve team names
  if (teamIds.size > 0) {
    promises.push(
      tenantScopedTable(trx, 'teams', tenant)
        .select('team_id', 'team_name')
        .whereIn('team_id', Array.from(teamIds))
        .then((teams: Array<{ team_id: string; team_name?: string | null }>) => {
          for (const t of teams) {
            lookups.teams[t.team_id] = t.team_name || '';
          }
        })
    );
  }

  // Phase names come from the masked phase loader; a hidden name is never selected.
  if (phaseIds.size > 0) {
    promises.push(
      loadAuthorizedProjectPhases(trx, tenant, projectId, redactedFields).then((phases) => {
        for (const p of phases) {
          if (phaseIds.has(p.phase_id)) lookups.phases[p.phase_id] = p.phase_name || '';
        }
      })
    );
  }

  // Resolve task type names (standard + custom)
  promises.push(
    Promise.all([
      tenantDb(trx, tenant).table('standard_task_types')
        .select('type_key', 'type_name')
        .where('is_active', true),
      tenantScopedTable(trx, 'custom_task_types', tenant)
        .select('type_key', 'type_name')
        .where({ is_active: true }),
    ]).then(([standard, custom]) => {
      for (const t of standard) {
        lookups.taskTypes[t.type_key] = t.type_name || '';
      }
      // Custom overrides standard
      for (const t of custom) {
        lookups.taskTypes[t.type_key] = t.type_name || '';
      }
    })
  );

  await Promise.all(promises);
  return lookups;
}

export const exportProjectTasksToCSV = withAuth(async (
  _user,
  { tenant },
  projectId: string,
  selectedPhaseIds: string[],
  selectedFields?: string[],
  taskIds?: string[],
): Promise<{ csv: string; count: number } | ProjectTaskExportActionError> => {
  try {
    await assertPsaOnlyTenantAccess({ tenantId: tenant, userId: _user.user_id }, 'project_actions');
    const { knex: db } = await createTenantKnex();

    return await withTransaction(db, async (trx: Knex.Transaction) => {
      const hasRead = await hasPermission(_user, 'project', 'read', trx);
      if (!hasRead) {
        throw new Error('Permission denied: Cannot read project');
      }

      // project:read is tenant-wide; the export dumps one project's tasks, so the
      // caller also has to be allowed to read that specific project record. Tasks are read through the
      // shared masked loader: a hidden column is never selected, so it cannot reach the file.
      const [authorized] = await loadAuthorizedProjectProjections(trx, tenant, _user as IUserWithRoles, [projectId]);
      if (!authorized) throw new Error('Permission denied: Cannot read project');

      let tasks: TaskRow[];

      if (taskIds && taskIds.length > 0) {
        // Export only the explicitly selected tasks, scoped to this project
        tasks = await loadAuthorizedProjectTasks(
          trx, tenant, projectId, authorized.redactedFields, taskIds, undefined, { limit: MAX_EXPORT_ROWS },
        ) as unknown as TaskRow[];
      } else {
        // Get phases for this project, filtered to selected ones
        const phases = await tenantScopedTable(trx, 'project_phases', tenant)
          .where({ project_id: projectId })
          .whereIn('phase_id', selectedPhaseIds)
          .select('phase_id') as PhaseIdRow[];

        const phaseIds = new Set(phases.map(p => p.phase_id));
        if (phaseIds.size === 0) {
          return { csv: '', count: 0 };
        }

        // The phase filter and the row cap are applied in SQL, before any task is read.
        tasks = await loadAuthorizedProjectTasks(
          trx, tenant, projectId, authorized.redactedFields, undefined, undefined,
          { phaseIds: [...phaseIds], limit: MAX_EXPORT_ROWS },
        ) as unknown as TaskRow[];
      }

      if (tasks.length === 0) {
        return { csv: '', count: 0 };
      }

      const taskRowIds = tasks.map(t => t.task_id);

      // What the reader's restrictions withhold is decided once, from the shared task projection. A withheld
      // collection is not loaded at all, so neither its rows nor anything derived from them reaches the file.
      const hiddenTaskFields = projectTaskHiddenFields(authorized.redactedFields);

      // Resolve lookups, tags, and checklist counts in parallel
      const [lookups, tagsResult, checklistRows] = await Promise.all([
        resolveNameLookups(trx, tenant, tasks, projectId, authorized.redactedFields),
        hiddenTaskFields.has('tags') ? Promise.resolve([]) : findTagsByEntityIds(taskRowIds, 'project_task').catch(() => []),
        hiddenTaskFields.has('checklist_items')
          ? Promise.resolve([] as Array<{ task_id: string; completed: boolean }>)
          : tenantScopedTable(trx, 'task_checklist_items', tenant)
            .whereIn('task_id', taskRowIds)
            .select('task_id', 'completed') as Promise<Array<{ task_id: string; completed: boolean }>>,
      ]);
      const tagsArray = isTagActionError(tagsResult) ? [] : tagsResult;
      // Build tag map
      const taskTags: Record<string, ITag[]> = {};
      for (const tag of tagsArray) {
        if (tag.tagged_id) {
          (taskTags[tag.tagged_id] ??= []).push(tag);
        }
      }

      // Build checklist counts map
      const checklistCounts: Record<string, ChecklistCounts> = {};
      for (const item of checklistRows) {
        if (!checklistCounts[item.task_id]) {
          checklistCounts[item.task_id] = { total: 0, completed: 0 };
        }
        checklistCounts[item.task_id].total++;
        if (item.completed) {
          checklistCounts[item.task_id].completed++;
        }
      }

      const rows = tasks.map(t => taskToRow(t, lookups, taskTags, checklistCounts));

      // Use selected fields if provided, otherwise all fields
      const allFieldKeys = CSV_FIELDS as readonly string[];
      const requestedFields = selectedFields
        ? selectedFields.filter(f => allFieldKeys.includes(f))
        : [...CSV_FIELDS] as string[];

      const phaseNameHidden = coManagedProjectFamilyMask(authorized.redactedFields, 'project_phase').title
        || isProjectFamilyFieldHidden(authorized.redactedFields, 'project_phases', 'phase_name');
      const hiddenFields = new Set(requestedFields.filter(field =>
        (field === 'phase' && phaseNameHidden)
        || (CSV_SOURCE_FIELDS[field] ?? [field]).some(source => hiddenTaskFields.has(source))
      ));

      if (requestedFields.length === 0) {
        return { csv: '', count: 0 };
      }

      // Build header row using friendly names
      const headerRow = requestedFields.map(f => CSV_HEADERS[f] || f);
      const dataRows = rows.map(row =>
        requestedFields.map(f => hiddenFields.has(f) ? '' : row[f] || '')
      );

      const escapeField = (field: string): string => {
        let str = String(field);
        // Guard against CSV injection: prefix dangerous leading characters with a single quote
        if (/^[=+\-@\t\r]/.test(str)) {
          str = "'" + str;
        }
        if (str.includes(',') || str.includes('"') || str.includes('\n')) {
          return `"${str.replace(/"/g, '""')}"`;
        }
        return str;
      };

      const csvLines = [
        headerRow.map(escapeField).join(','),
        ...dataRows.map(row => row.map(escapeField).join(','))
      ];

      return { csv: csvLines.join('\n'), count: tasks.length };
    });
  } catch (error) {
    const expected = projectTaskExportErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
