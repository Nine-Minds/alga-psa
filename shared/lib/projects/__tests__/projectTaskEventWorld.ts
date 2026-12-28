import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';

/** A tenant with one project, two phases, three task statuses and a few people, for the project task event suites. */
export interface ProjectTaskEventWorld {
  tenant: string;
  alice: string;
  bob: string;
  clientId: string;
  projectId: string;
  phaseA: string;
  phaseB: string;
  todo: string;
  progress: string;
  done: string;
  user: { user_id: string; tenant: string; user_type: string; first_name: string; last_name: string; roles: unknown[] };
}

export type RecordedTaskEvent = { eventType: string; payload: any; ctx?: any };

export async function createProjectTaskEventWorld(db: Knex): Promise<ProjectTaskEventWorld> {
  const tenant = uuidv4();
  const short = tenant.slice(0, 8);
  await db('tenants').insert({ tenant, client_name: `Events ${short}`, email: `events-${short}@example.com`, billing_source: 'internal' });

  const [alice, bob] = [uuidv4(), uuidv4()];
  for (const [userId, first, last] of [[alice, 'Alice', 'Liddell'], [bob, 'Bob', 'Hatter']]) {
    await db('users').insert({
      tenant, user_id: userId, username: `${first}-${short}`, email: `${first}-${short}@example.com`.toLowerCase(),
      first_name: first, last_name: last, hashed_password: 'not-used', user_type: 'internal', is_inactive: false,
    });
  }
  const clientId = uuidv4();
  await db('clients').insert({ tenant, client_id: clientId, client_name: `Client ${short}`, client_type: 'company', is_tax_exempt: false });

  const projectStatusId = uuidv4();
  await db('statuses').insert({ tenant, status_id: projectStatusId, name: 'Planned', status_type: 'project', item_type: 'project', is_closed: false, order_number: 1 });
  const projectId = uuidv4();
  await db('projects').insert({
    tenant, project_id: projectId, client_id: clientId, project_name: `Garden ${short}`, wbs_code: '1', project_number: `P-${short}`,
    status: projectStatusId, is_inactive: false,
  });

  const mappings: string[] = [];
  for (const [index, name] of ['To Do', 'In Progress', 'Done'].entries()) {
    const statusId = uuidv4();
    await db('statuses').insert({
      tenant, status_id: statusId, name, status_type: 'project_task', item_type: 'project_task', is_closed: name === 'Done', order_number: index + 1,
    });
    const mappingId = uuidv4();
    await db('project_status_mappings').insert({
      tenant, project_status_mapping_id: mappingId, project_id: projectId, status_id: statusId, is_standard: false, display_order: index + 1, is_visible: true,
    });
    mappings.push(mappingId);
  }

  const [phaseA, phaseB] = [uuidv4(), uuidv4()];
  for (const [index, phaseId] of [phaseA, phaseB].entries()) {
    await db('project_phases').insert({
      tenant, phase_id: phaseId, project_id: projectId, phase_name: `Phase ${index + 1}`, wbs_code: `1.${index + 1}`, status: 'active',
      order_number: index + 1, order_key: `a${index}`,
    });
  }

  return {
    tenant, alice, bob, clientId, projectId, phaseA, phaseB, todo: mappings[0], progress: mappings[1], done: mappings[2],
    user: { user_id: alice, tenant, user_type: 'internal', first_name: 'Alice', last_name: 'Liddell', roles: [] },
  };
}

/** Inserts a task directly, so setting up a test publishes nothing. */
export async function seedProjectTask(db: Knex, world: ProjectTaskEventWorld, overrides: Record<string, unknown> = {}): Promise<string> {
  const taskId = uuidv4();
  const phaseId = (overrides.phase_id as string | undefined) ?? world.phaseA;
  const prefix = phaseId === world.phaseB ? '1.2' : '1.1';
  const siblings = await db('project_tasks').where({ tenant: world.tenant, phase_id: phaseId }).count<{ n: string }[]>({ n: '*' });
  const position = Number(siblings[0].n);
  await db('project_tasks').insert({
    tenant: world.tenant, task_id: taskId, phase_id: phaseId, project_status_mapping_id: world.todo, task_name: 'Paint the roses',
    wbs_code: `${prefix}.${position + 1}`, order_key: `a${position}`, ...overrides,
  });
  return taskId;
}

/** Inserts checklist items in this order and returns their ids. */
export async function seedChecklist(
  db: Knex,
  world: ProjectTaskEventWorld,
  taskId: string,
  items: Array<Record<string, unknown> & { item_name: string }>,
): Promise<string[]> {
  const rows = items.map((item, index) => ({
    completed: false, order_number: index + 1, ...item, tenant: world.tenant, task_id: taskId, checklist_item_id: uuidv4(),
  }));
  await db('task_checklist_items').insert(rows);
  return rows.map((row) => row.checklist_item_id);
}

export async function seedTaskTag(db: Knex, world: ProjectTaskEventWorld, taskId: string, tagText: string): Promise<void> {
  const tagId = uuidv4();
  await db('tag_definitions').insert({ tenant: world.tenant, tag_id: tagId, tag_text: tagText, tagged_type: 'project_task' });
  await db('tag_mappings').insert({ tenant: world.tenant, mapping_id: uuidv4(), tag_id: tagId, tagged_id: taskId, tagged_type: 'project_task' });
}

export async function seedTaskTimeEntry(db: Knex, world: ProjectTaskEventWorld, taskId: string): Promise<void> {
  const start = new Date('2026-12-01T09:00:00.000Z');
  await db('time_entries').insert({
    tenant: world.tenant, entry_id: uuidv4(), work_item_id: taskId, work_item_type: 'project_task', user_id: world.alice,
    start_time: start, end_time: new Date(start.getTime() + 30 * 60_000), work_date: '2026-12-01', work_timezone: 'UTC',
    billable_duration: 30, approval_status: 'DRAFT', created_at: start, updated_at: start,
  });
}

export async function grantPermissions(
  connection: Knex,
  tenant: string,
  userId: string,
  perms: Array<{ resource: string; action: string }>,
) {
  const scopedDb = tenantDb(connection, tenant);
  const roleId = uuidv4();
  await scopedDb.table('roles').insert({
    tenant,
    role_id: roleId,
    role_name: `Test role ${uuidv4().slice(0, 8)}`,
    description: 'Test role for integration tests',
    msp: true,
    client: false,
    created_at: connection.fn.now(),
    updated_at: connection.fn.now(),
  });
  for (const perm of perms) {
    const existing = await scopedDb.table('permissions')
      .where({ resource: perm.resource, action: perm.action })
      .first('permission_id');
    const permissionId = existing?.permission_id ?? uuidv4();
    if (!existing) {
      await scopedDb.table('permissions').insert({
        tenant,
        permission_id: permissionId,
        resource: perm.resource,
        action: perm.action,
        msp: true,
        client: false,
        created_at: connection.fn.now(),
      });
    }
    await scopedDb.table('role_permissions')
      .insert({ tenant, role_id: roleId, permission_id: permissionId, created_at: connection.fn.now() })
      .onConflict(['tenant', 'role_id', 'permission_id'])
      .ignore();
  }
  await scopedDb.table('user_roles')
    .insert({ tenant, user_id: userId, role_id: roleId, created_at: connection.fn.now() })
    .onConflict(['tenant', 'user_id', 'role_id'])
    .ignore();
}
