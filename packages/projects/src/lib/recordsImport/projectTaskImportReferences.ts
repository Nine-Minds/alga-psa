import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { createProjectReadAuthorizer } from '@alga-psa/authorization/projectReadAuthorization';
import { tenantDb } from '@alga-psa/db';
import type { RecordsImportRowContext } from '@alga-psa/shared/lib/recordsImport/definition';
import { refuseRow } from '@alga-psa/shared/lib/recordsImport/rowAccess';
import { DEFAULT_STATUS_COLOR, type IProject, type IProjectPhase } from '@alga-psa/types';
import * as projectStructure from '../../models/projectStructure';
import { projectTaskImportNameKey, type ProjectTaskImportFileRow, type ProjectTaskImportOptions } from './fields';
import { failRow } from './projectTaskImportMessages';

/** The import's project. A project the user may not change and one that does not exist get the same answer. */
export async function writableProject({ trx, tenant, user }: RecordsImportRowContext, projectId: string): Promise<IProject> {
  if (!await hasPermission({ ...user, tenant }, 'project', 'update', trx)) refuseRow();
  const project = await projectStructure.getByIdRecord(trx, tenant, projectId);
  if (!project) return refuseRow();
  for (const action of ['read', 'update'] as const) {
    const permits = await createProjectReadAuthorizer(trx, tenant, user, action);
    if (!await permits(project)) refuseRow();
  }
  return project;
}

function assertConfirmed(confirmed: readonly string[], name: string): void {
  if (!confirmed.some((other) => projectTaskImportNameKey(other) === projectTaskImportNameKey(name))) {
    failRow('nameNotConfirmed', `"${name}" does not exist, and creating it was not confirmed`, { name });
  }
}

/**
 * The phase a row names: the first row that needs it creates it, and every later one finds it by its name. It is
 * created in the row's transaction, so a row that fails leaves none behind.
 */
export async function findOrCreatePhase(
  { trx, tenant }: RecordsImportRowContext, project: IProject, { create }: ProjectTaskImportOptions, rawName: string,
): Promise<IProjectPhase> {
  const name = rawName.trim();
  const phases = () => projectStructure.getPhases(trx, tenant, project.project_id);
  // The last of several with one name, as in the preview.
  const named = (list: IProjectPhase[]) => list.filter((phase) => projectTaskImportNameKey(phase.phase_name) === projectTaskImportNameKey(name)).at(-1);

  const existing = named(await phases());
  if (existing) return existing;
  assertConfirmed(create.phases, name);
  // Two rows at once must not both create the phase, or take the same number.
  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`project-task-import:${tenant}:${project.project_id}:phase`]);
  const current = await phases();
  const meanwhile = named(current);
  if (meanwhile) return meanwhile;
  const numbers = current.map((phase) => parseInt(phase.wbs_code.split('.').at(-1) ?? '', 10)).filter((number) => !isNaN(number));
  return projectStructure.addPhase(trx, tenant, {
    project_id: project.project_id,
    phase_name: name,
    description: null,
    start_date: null,
    end_date: null,
    status: 'pending',
    order_number: current.length + 1,
    wbs_code: `${project.wbs_code}.${numbers.reduce((max, number) => Math.max(max, number), 0) + 1}`,
  });
}

/** No constraint ties a task to its priority, so one that is gone by now would be saved unnoticed. */
export async function assertPriority({ trx, tenant }: RecordsImportRowContext, priorityId: string): Promise<void> {
  const priority = await tenantDb(trx, tenant).table('priorities').where({ priority_id: priorityId, item_type: 'project_task' }).first('priority_id');
  if (!priority) failRow('referenceMissing', 'A phase, status, priority, service, or user this row uses no longer exists. Import the file again.');
}

export interface ProjectTaskStatus {
  mappingId: string;
  name: string;
}

type StatusMapping = { project_status_mapping_id: string; phase_id: string | null; name: string | null };

/** The columns of a phase: its own if it has any, else the project's. */
async function listPhaseStatuses(
  { trx, tenant }: RecordsImportRowContext, projectId: string, phaseId: string,
): Promise<{ scope: string | null; statuses: ProjectTaskStatus[] }> {
  const db = tenantDb(trx, tenant);
  const query = db.table('project_status_mappings as psm').where({ 'psm.project_id': projectId })
    .where((scoped: Knex.QueryBuilder) => scoped.whereNull('psm.phase_id').orWhere('psm.phase_id', phaseId))
    .orderBy('psm.display_order').orderBy('psm.project_status_mapping_id')
    .select('psm.project_status_mapping_id', 'psm.phase_id', trx.raw('COALESCE(psm.custom_name, s.name, ss.name) as name'));
  db.tenantJoin(query, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
  db.tenantJoin(query, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });
  const mappings = await query as StatusMapping[];
  const own = mappings.filter((mapping) => mapping.phase_id === phaseId);
  return {
    scope: own.length > 0 ? phaseId : null,
    statuses: (own.length > 0 ? own : mappings.filter((mapping) => !mapping.phase_id))
      .map((mapping) => ({ mappingId: mapping.project_status_mapping_id, name: mapping.name ?? mapping.project_status_mapping_id })),
  };
}

/** The lock `createTenantProjectStatus` takes, so the two never give one place in the status library twice. */
async function lockStatusLibrary(trx: Knex.Transaction, tenant: string): Promise<void> {
  let hash = 0;
  for (const char of `${tenant}:project_task:project_task`) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  await trx.raw('SELECT pg_advisory_xact_lock(?)', [Math.abs(hash) % 2147483647]);
}

const nextNumber = async (rows: Knex.QueryBuilder, column: string): Promise<number> => {
  const last = await rows.max(`${column} as max`).first() as { max: number | null } | undefined;
  return Number(last?.max ?? 0) + 1;
};

async function addStatus(
  { trx, tenant }: RecordsImportRowContext, projectId: string, phaseId: string | null, name: string,
): Promise<ProjectTaskStatus> {
  const db = tenantDb(trx, tenant);
  const library = () => db.table('statuses').where({ status_type: 'project_task' });
  let status = await library().whereRaw('lower(name) = lower(?)', [name])
    .orderByRaw('(name = ?) desc', [name]).orderBy('order_number').first('status_id', 'name');
  if (!status) {
    [status] = await db.table('statuses').insert({
      tenant, item_type: 'project_task', status_type: 'project_task', name, is_closed: false,
      order_number: await nextNumber(library(), 'order_number'), color: DEFAULT_STATUS_COLOR, created_at: new Date(),
    }).returning(['status_id', 'name']);
  }
  const columns = () => db.table('project_status_mappings').where({ project_id: projectId, phase_id: phaseId });
  // A column with this status under a name of its own is still its column.
  const renamed = await columns().where({ status_id: status.status_id }).first('project_status_mapping_id', 'custom_name');
  if (renamed) return { mappingId: renamed.project_status_mapping_id, name: renamed.custom_name || status.name };
  const [mapping] = await db.table('project_status_mappings').insert({
    tenant, project_id: projectId, phase_id: phaseId, status_id: status.status_id, is_visible: true, is_standard: false,
    display_order: await nextNumber(columns(), 'display_order'),
  }).returning('project_status_mapping_id');
  return { mappingId: mapping.project_status_mapping_id, name: status.name };
}

/** The row's status, always one of the columns of its phase. */
export async function resolveStatus(
  context: RecordsImportRowContext, options: ProjectTaskImportOptions, phase: IProjectPhase, row: ProjectTaskImportFileRow,
): Promise<ProjectTaskStatus> {
  const load = () => listPhaseStatuses(context, options.projectId, phase.phase_id);
  const { statuses } = await load();
  if (statuses.length === 0) return failRow('noStatuses', 'The project has no task statuses. Add one to the project first.');

  if (row.status_mapping_id) {
    return statuses.find(({ mappingId }) => mappingId === row.status_mapping_id)
      ?? failRow('statusNotInPhase', `The selected status does not belong to the phase ${phase.phase_name}.`, { phase: phase.phase_name });
  }
  const name = row.new_status?.trim();
  if (name) {
    // The last of several with one name, as in the preview.
    const named = (list: ProjectTaskStatus[]) => list.filter((status) => projectTaskImportNameKey(status.name) === projectTaskImportNameKey(name)).at(-1);
    const existing = named(statuses);
    if (existing) return existing;
    assertConfirmed(options.create.statuses, name);
    await lockStatusLibrary(context.trx, context.tenant);
    const current = await load();
    return named(current.statuses) ?? await addStatus(context, options.projectId, current.scope, name);
  }
  const isDefaultPhase = projectTaskImportNameKey(phase.phase_name) === projectTaskImportNameKey(options.defaultPhaseName);
  return (isDefaultPhase && statuses.find(({ mappingId }) => mappingId === options.defaultStatusMappingId)) || statuses[0];
}
