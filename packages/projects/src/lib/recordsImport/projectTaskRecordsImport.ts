import { hasPermission } from '@alga-psa/authorization/rbac';
import { createProjectReadAuthorizer, type ProjectAuthorizationFields } from '@alga-psa/authorization/projectReadAuthorization';
import { tenantDb } from '@alga-psa/db';
import type { RecordsImportDefinition } from '@alga-psa/shared/lib/recordsImport/definition';
import { PROJECT_TASK_RECORDS_IMPORT_FIELDS, parseProjectTaskImportOptions } from './fields';
import { createProjectTaskRowImporter } from './projectTaskRowImporter';

type ImportedTask = ProjectAuthorizationFields & { project_id: string; task_id: string; task_name: string; phase_name: string };

/** Names of imported tasks, for the projects the user may read now. */
const describeVisibleTasks: RecordsImportDefinition['describeRecords'] = async (knex, tenant, user, ids) => {
  if (ids.length === 0 || !await hasPermission({ ...user, tenant }, 'project', 'read', knex)) return new Map();
  const db = tenantDb(knex, tenant);
  const query = db.table('project_tasks as t').whereIn('t.task_id', ids)
    .select('t.task_id', 't.task_name', 'ph.phase_name', 'p.project_id', 'p.client_id', 'p.assigned_to');
  db.tenantJoin(query, 'project_phases as ph', 't.phase_id', 'ph.phase_id');
  db.tenantJoin(query, 'projects as p', 'ph.project_id', 'p.project_id', { rootTenantColumn: 'ph.tenant' });
  const tasks = await query as ImportedTask[];

  const permits = await createProjectReadAuthorizer(knex, tenant, user, 'read');
  const readable = new Map<string, boolean>();
  for (const task of tasks) {
    if (!readable.has(task.project_id)) readable.set(task.project_id, await permits(task));
  }
  return new Map(tasks.filter((task) => readable.get(task.project_id))
    .map((task) => [task.task_id, { name: task.task_name, detail: task.phase_name }]));
};

export const projectTaskRecordsImport: RecordsImportDefinition = {
  recordType: 'project_tasks',
  resource: 'project',
  importAction: 'update',
  targetEntityType: 'project_tasks',
  fields: PROJECT_TASK_RECORDS_IMPORT_FIELDS,
  parseOptions: parseProjectTaskImportOptions,
  createImporter: async (_knex, _tenant, options) => createProjectTaskRowImporter(parseProjectTaskImportOptions(options)),
  describeRecords: describeVisibleTasks,
};
