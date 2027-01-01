import type { Knex } from 'knex';
import { z } from 'zod';
import { createProjectActionDecider } from '@alga-psa/authorization/projectReadAuthorization';
import { isRecordFieldHidden } from '@alga-psa/authorization/recordProjection';
import { tenantDb } from '@alga-psa/db';
import { assertPsaOnlyTenantAccess } from '@alga-psa/shared/services/productAccessGuard';
import {
  RecordsExportRefusedError,
  parseRecordsExportIds,
  recordsExportBatches,
  recordsExportFileNamePart,
  type RecordsExportDefinition,
} from '@alga-psa/shared/lib/recordsExport/definition';
import { createTagTextReader } from '@alga-psa/tags/lib/tagTexts';
import type { IUserWithRoles } from '@alga-psa/types';
import { getByIdRecord } from '../../models/projectStructure';
import { projectAuthorizedRecord } from '../projectReadProjection';
import { extractTaskDescriptionText } from '../taskRichText';

const COLUMNS = {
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
} as const;
type Column = keyof typeof COLUMNS;

const paramsSchema = z.object({
  projectId: z.guid(),
  fields: z.array(z.string()).optional(),
}).and(z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('selected'), taskIds: z.unknown().transform(parseRecordsExportIds) }),
  z.object({ mode: z.literal('phases'), phaseIds: z.unknown().transform(parseRecordsExportIds) }),
]));
/** The names are added when the export is started, as far as the person may see them. */
type Params = z.infer<typeof paramsSchema> & { projectName?: string; projectNumber?: string };

interface TaskRow {
  task_id: string;
  task_name: string | null;
  description: string | null;
  description_rich_text: string | null;
  phase_id: string;
  assigned_to: string | null;
  assigned_team_id: string | null;
  /** Whole minutes, as are the actual ones. */
  estimated_hours: number | string | null;
  actual_hours: number | string | null;
  project_status_mapping_id: string | null;
  created_at: Date | null;
  updated_at: Date | null;
  start_date: Date | null;
  due_date: Date | null;
  priority_id: string | null;
  task_type_key: string | null;
}

const isoDate = (value: Date | null) => value?.toISOString() ?? '';

/** The importer reads these columns as hours. */
const hours = (minutes: number | string | null) => (minutes == null ? '' : String(Number((Number(minutes) / 60).toFixed(2))));

const titleCase = (key: string) => key.split('_').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');

/**
 * The product boundary of the tenant and the person's access to this one project. `../projectReadAuthorization` reads
 * the same way, but imports server actions the Temporal worker cannot load.
 */
async function readableProject(conn: Knex | Knex.Transaction, tenant: string, user: IUserWithRoles, projectId: string) {
  try {
    await assertPsaOnlyTenantAccess({ tenantId: tenant, userId: user.user_id }, 'project_actions');
  } catch (error) {
    const { message, code } = error as Error & { code?: string };
    throw code === 'PRODUCT_ACCESS_DENIED' ? new RecordsExportRefusedError('PERMISSION_DENIED', message) : error;
  }
  const record = await getByIdRecord(conn, tenant, projectId);
  const decision = record && await (await createProjectActionDecider(conn, tenant, user, 'read'))(record);
  const project = record && decision && projectAuthorizedRecord(record, decision);
  if (!project) throw new RecordsExportRefusedError('PERMISSION_DENIED', 'This project does not exist or may not be read.');
  return { project, decision };
}

/** Names of a record by id, for the ids that occur. */
async function namesOf(
  trx: Knex.Transaction, tenant: string, table: string, idColumn: string, nameColumn: string | Knex.Raw, ids: Array<string | null>,
): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (wanted.length === 0) return new Map();
  const rows: Array<{ id: string; name: string | null }> = await tenantDb(trx, tenant).table(table).whereIn(idColumn, wanted)
    .select({ id: idColumn, name: nameColumn });
  return new Map(rows.map(({ id, name }) => [id, name ?? '']));
}

async function readStatuses(trx: Knex.Transaction, tenant: string, rows: TaskRow[]): Promise<Map<string, { name: string; isClosed: boolean }>> {
  const db = tenantDb(trx, tenant);
  const mappingIds = [...new Set(rows.flatMap((row) => row.project_status_mapping_id ?? []))];
  if (mappingIds.length === 0) return new Map();
  const query = db.table('project_status_mappings as psm').whereIn('psm.project_status_mapping_id', mappingIds).select(
    { id: 'psm.project_status_mapping_id' },
    trx.raw('COALESCE(psm.custom_name, s.name, ss.name, psm.project_status_mapping_id::text) as name'),
    trx.raw('COALESCE(s.is_closed, ss.is_closed, false) as "isClosed"'),
  );
  db.tenantJoin(query, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
  db.tenantJoin(query, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });
  const statuses: Array<{ id: string; name: string; isClosed: boolean }> = await query;
  return new Map(statuses.map(({ id, name, isClosed }) => [id, { name, isClosed }]));
}

async function readTaskTypes(trx: Knex.Transaction, tenant: string): Promise<Map<string, string>> {
  const db = tenantDb(trx, tenant);
  const types: Array<{ type_key: string; type_name: string | null }> = [];
  // A custom type goes before the standard one with its key.
  for (const table of ['standard_task_types', 'custom_task_types']) {
    types.push(...await db.table(table).where({ is_active: true }).select('type_key', 'type_name'));
  }
  return new Map(types.map(({ type_key, type_name }) => [type_key, type_name ?? '']));
}

async function readChecklists(trx: Knex.Transaction, tenant: string, taskIds: string[]): Promise<Map<string, string>> {
  const rows: Array<{ task_id: string; done: string; total: string }> = await tenantDb(trx, tenant).table('task_checklist_items')
    .whereIn('task_id', taskIds).groupBy('task_id')
    .select('task_id', trx.raw('count(*) FILTER (WHERE completed) as done'), trx.raw('count(*) as total'));
  return new Map(rows.map(({ task_id, done, total }) => [task_id, `${done}/${total}`]));
}

function hiddenColumns(redacted: readonly string[]): Set<Column> {
  const hides = (record: 'task' | 'phase', field: string) => isRecordFieldHidden(record, field, redacted);
  const alias: Partial<Record<Column, () => boolean>> = {
    phase: () => hides('phase', 'phase_name'),
    assigned_team: () => hides('task', 'assigned_team_id'),
    priority: () => hides('task', 'priority_id'),
    status: () => hides('task', 'status_name'),
  };
  return new Set((Object.keys(COLUMNS) as Column[]).filter((column) => hides('task', column) || alias[column]?.()));
}

/** The ticked tasks of a project, or every task of the chosen phases, by phase and then in board order. */
export const projectTaskExport: RecordsExportDefinition = {
  source: 'project_tasks',
  origin: 'list',
  resource: 'project',
  formats: ['csv'],
  parseParams(raw) {
    const params = paramsSchema.safeParse(raw);
    if (!params.success) throw new RecordsExportRefusedError('INVALID', 'The project tasks to export are not valid.');
    const asked = params.data.fields;
    const fields = Object.keys(COLUMNS).filter((key) => !asked || asked.includes(key));
    if (fields.length === 0) throw new RecordsExportRefusedError('INVALID', 'Select at least one field to export.');
    return { ...params.data, fields };
  },
  fileName(params) {
    const { projectName, projectNumber } = params as Params;
    const project = [projectNumber, projectName].map((name) => recordsExportFileNamePart(name ?? '')).filter(Boolean);
    return ['project-tasks-export', ...project, new Date().toISOString().slice(0, 10)].join('-');
  },
  subject: (params) => ({ id: (params as Params).projectId, name: (params as Params).projectName ?? null }),
  async prepare(knex, tenant, user, params) {
    const { project } = await readableProject(knex, tenant, user, (params as Params).projectId);
    return { ...params, projectName: project.project_name, projectNumber: project.project_number };
  },
  async open({ trx, tenant, user, params }) {
    const request = params as Params;
    const { decision } = await readableProject(trx, tenant, user, request.projectId);
    const db = tenantDb(trx, tenant);

    const phases = db.table('project_phases').where({ project_id: request.projectId });
    if (request.mode === 'phases') phases.whereRaw('phase_id = ANY(?::uuid[])', [request.phaseIds]);
    const phaseNames = new Map<string, string>((await phases.select('phase_id', 'phase_name'))
      .map((phase: { phase_id: string; phase_name: string | null }) => [phase.phase_id, phase.phase_name ?? '']));
    const tasks = db.table('project_tasks').whereIn('phase_id', [...phaseNames.keys()]);
    if (request.mode === 'selected') tasks.whereRaw('task_id = ANY(?::uuid[])', [request.taskIds]);
    const ids: string[] = (await tasks.orderBy(['phase_id', 'order_key', 'task_id']).select('task_id'))
      .map(({ task_id }: { task_id: string }) => task_id);

    const taskTypes = await readTaskTypes(trx, tenant);
    const readTags = await createTagTextReader(trx, tenant, user, 'project_task');
    const hidden = hiddenColumns(decision.redactedFields);

    return {
      columns: (request.fields as Column[]).map((key) => ({ key, header: COLUMNS[key] })),
      rows: recordsExportBatches(ids, async (batch) => {
        const rows: TaskRow[] = await db.table('project_tasks').whereIn('task_id', batch);
        const byId = new Map(rows.map((row) => [row.task_id, row]));
        const users = await namesOf(trx, tenant, 'users', 'user_id', trx.raw("CONCAT(first_name, ' ', last_name)"), rows.map((row) => row.assigned_to));
        const teams = await namesOf(trx, tenant, 'teams', 'team_id', 'team_name', rows.map((row) => row.assigned_team_id));
        const priorities = await namesOf(trx, tenant, 'priorities', 'priority_id', 'priority_name', rows.map((row) => row.priority_id));
        const statuses = await readStatuses(trx, tenant, rows);
        const checklists = await readChecklists(trx, tenant, batch);
        const tags = await readTags(batch);
        return batch.flatMap((id) => {
          const task = byId.get(id);
          if (!task) return [];
          const status = statuses.get(task.project_status_mapping_id ?? '');
          const row: Record<Column, string> = {
            task_name: task.task_name ?? '',
            description: extractTaskDescriptionText(task.description_rich_text ?? task.description, true) || '',
            phase: phaseNames.get(task.phase_id) ?? '',
            status: status?.name ?? '',
            is_closed: status?.isClosed ? 'Yes' : 'No',
            task_type: task.task_type_key ? taskTypes.get(task.task_type_key) || titleCase(task.task_type_key) : '',
            priority: priorities.get(task.priority_id ?? '') ?? '',
            assigned_to: users.get(task.assigned_to ?? '') ?? '',
            assigned_team: teams.get(task.assigned_team_id ?? '') ?? '',
            start_date: isoDate(task.start_date),
            due_date: isoDate(task.due_date),
            estimated_hours: hours(task.estimated_hours),
            actual_hours: hours(task.actual_hours),
            checklist_progress: checklists.get(id) ?? '',
            tags: tags.get(id) ?? '',
            created_at: isoDate(task.created_at),
            updated_at: isoDate(task.updated_at),
          };
          for (const column of hidden) row[column] = '';
          return [row];
        });
      }),
    };
  },
};
