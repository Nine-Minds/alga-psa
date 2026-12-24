/** Writes that touch many tasks at once, or a task as a side effect, announce each task that changed, after the commit. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  createProjectTaskEventWorld,
  seedProjectTask,
  seedTaskTag,
  seedTaskTimeEntry,
  type ProjectTaskEventWorld,
  type RecordedTaskEvent,
} from '../helpers/projectTaskEventWorld';

const session = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any }));
const events = vi.hoisted(() => [] as RecordedTaskEvent[]);

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: session.knex, tenant: session.tenant })),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: any) => async (...args: any[]) => {
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(session.tenant, () => action(session.user, { tenant: session.tenant }, ...args));
  },
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/user-composition/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/user-composition/lib/permissions')>()),
  hasPermission: vi.fn(async () => true),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async (event: any) => { events.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { events.push(event); }),
}));

import { withTransaction } from '@alga-psa/db';
import { remapProjectTaskStatuses } from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
import { deletePhase, deleteProject, updateProjectStructure } from '../../../../packages/projects/src/actions/projectActions';
import {
  copyProjectStatusesToPhase,
  deleteProjectStatusMapping,
  removePhaseStatuses,
} from '../../../../packages/projects/src/actions/projectTaskStatusActions';
import { applyTemplate, createTemplateFromProject } from '../../../../packages/projects/src/actions/projectTemplateActions';
import { importPhasesAndTasks } from '../../../../packages/projects/src/actions/phaseTaskImportActions';
import { deleteService } from '../../../../packages/billing/src/actions/serviceActions';
import { deactivateUserWithDisposition } from '../../../../packages/users/src/actions/user-actions/userActions';

describe('project task events from bulk writes and side effects', () => {
  let db: Knex;
  let world: ProjectTaskEventWorld;

  const types = () => events.map((event) => event.eventType);
  const stored = (taskId: string) => db('project_tasks').where({ tenant: world.tenant, task_id: taskId }).first();
  const taskIds = () => events.map((event) => event.payload.taskId);

  beforeAll(async () => {
    db = await createTestDbConnection();
    session.knex = db;
  }, 600_000);

  afterAll(async () => { await db?.destroy(); }, 120_000);

  beforeEach(async () => {
    world = await createProjectTaskEventWorld(db);
    session.tenant = world.tenant;
    session.user = world.user;
    events.length = 0;
  });

  it('announces each task when a status is removed, and refreshes its updated_at', async () => {
    const [first, second, elsewhere] = [
      await seedProjectTask(db, world, { project_status_mapping_id: world.progress, updated_at: new Date('2026-01-01T00:00:00Z') }),
      await seedProjectTask(db, world, { project_status_mapping_id: world.progress, phase_id: world.phaseB }),
      await seedProjectTask(db, world),
    ];
    expect(await deleteProjectStatusMapping(world.progress, world.done)).toBeUndefined();
    for (const taskId of [first, second]) {
      expect(events.filter((event) => event.payload.taskId === taskId).map((event) => event.eventType))
        .toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_STATUS_CHANGED', 'PROJECT_TASK_COMPLETED']);
    }
    expect(taskIds()).not.toContain(elsewhere);
    expect(new Date((await stored(first)).updated_at).getUTCFullYear()).toBeGreaterThan(2025);
    expect(await db('project_status_mappings').where({ tenant: world.tenant, project_status_mapping_id: world.progress }).first()).toBeUndefined();
  });

  it('reports only an update when a phase gets or drops its own copy of the same statuses', async () => {
    const taskId = await seedProjectTask(db, world, { project_status_mapping_id: world.progress });
    await copyProjectStatusesToPhase(world.projectId, world.phaseA);
    const copied = (await stored(taskId)).project_status_mapping_id;
    expect(copied).not.toBe(world.progress);
    expect(types()).toEqual(['PROJECT_TASK_UPDATED']);
    events.length = 0;
    await removePhaseStatuses(world.phaseA);
    expect((await stored(taskId)).project_status_mapping_id).toBe(world.progress);
    expect(types()).toEqual(['PROJECT_TASK_UPDATED']);
    expect(events[0].payload.changes).toEqual({ project_status_mapping_id: { previous: copied, new: world.progress } });
  });

  it('announces the tasks of a deleted phase, then the phase', async () => {
    const taskId = await seedProjectTask(db, world, { assigned_to: world.bob });
    const kept = await seedProjectTask(db, world, { phase_id: world.phaseB });
    await seedTaskTag(db, world, taskId, 'red');
    await seedTaskTag(db, world, kept, 'white');
    expect(await deletePhase(world.phaseA)).toBeUndefined();
    expect(await db('tag_mappings').where({ tenant: world.tenant }).pluck('tagged_id')).toEqual([kept]);
    expect(types()).toEqual(['PROJECT_TASK_DELETED', 'PROJECT_PHASE_DELETED']);
    expect(events[0].payload).toMatchObject({ taskId, projectId: world.projectId, phaseId: world.phaseA, userId: world.alice });
    expect(await stored(kept)).toBeTruthy();
  });

  it('announces the tasks of a deleted project, then the project', async () => {
    const deleted = [await seedProjectTask(db, world), await seedProjectTask(db, world, { phase_id: world.phaseB })];
    expect(await deleteProject(world.projectId)).toMatchObject({ success: true, deleted: true });
    expect(types()).toEqual(['PROJECT_TASK_DELETED', 'PROJECT_TASK_DELETED', 'PROJECT_DELETED']);
    expect(new Set(events.slice(0, 2).map((event) => event.payload.taskId))).toEqual(new Set(deleted));
  });

  it('announces the tasks a template creates without assignment notices', async () => {
    await seedProjectTask(db, world, { task_name: 'First', assigned_to: world.bob });
    await seedProjectTask(db, world, { task_name: 'Second', assigned_to: world.bob });
    const templateId = await createTemplateFromProject(world.projectId, { template_name: 'Garden' }, { copyAssignments: true });
    expect(typeof templateId).toBe('string');
    events.length = 0;
    const projectId = await applyTemplate(templateId as string, { project_name: 'Second garden', client_id: world.clientId } as any);
    expect(typeof projectId).toBe('string');
    const taskEvents = events.filter((event) => event.eventType.startsWith('PROJECT_TASK_'));
    expect(taskEvents.map((event) => event.eventType)).toEqual(['PROJECT_TASK_CREATED', 'PROJECT_TASK_CREATED']);
    expect(taskEvents.every((event) => event.payload.projectId === projectId)).toBe(true);
    const tasks = await db('project_tasks').where({ tenant: world.tenant }).whereIn('task_id', taskEvents.map((event) => event.payload.taskId));
    expect(tasks.map((task) => task.assigned_to)).toEqual([world.bob, world.bob]);
  });

  it('announces the rows an import stored and nothing for the row that failed', async () => {
    const row = (task_name: string, overrides: Record<string, unknown> = {}) => ({
      task_name, description: null, assigned_to: null, additional_agent_ids: [], estimated_hours: null, actual_hours: null, start_date: null, due_date: null,
      priority_id: null, service_id: null, task_type_key: 'task', status_name: null, status_mapping_id: null, tags: [], ...overrides,
    });
    const result = await importPhasesAndTasks(world.projectId, [{
      phase_name: 'Imported', description: null,
      tasks: [row('Good', { assigned_to: world.bob }), row('Bad', { priority_id: uuidv4(), estimated_hours: 'not a number' }), row('Also good')],
    }] as any);
    expect(result).toMatchObject({ success: false, tasksCreated: 2 });
    const taskEvents = events.filter((event) => event.eventType.startsWith('PROJECT_TASK_'));
    expect(taskEvents.map((event) => [event.eventType, event.payload.title])).toEqual([
      ['PROJECT_TASK_CREATED', 'Good'], ['PROJECT_TASK_ASSIGNED', undefined], ['PROJECT_TASK_CREATED', 'Also good'],
    ]);
  });

  it('announces a task edited through the project structure', async () => {
    const [edited, untouched] = [await seedProjectTask(db, world), await seedProjectTask(db, world)];
    expect(await updateProjectStructure(world.projectId, {
      phases: [], tasks: [{ task_id: edited, task_name: 'Renamed', wbs_code: '9.9.9' }, { task_id: untouched, task_name: 'Paint the roses' }],
    })).toBeUndefined();
    expect(types()).toEqual(['PROJECT_TASK_UPDATED']);
    expect(events[0].payload).toMatchObject({ taskId: edited, changes: { task_name: { previous: 'Paint the roses', new: 'Renamed' } } });
    expect((await stored(edited)).wbs_code).not.toBe('9.9.9');
  });

  it('announces the tasks that lose a deleted service', async () => {
    const [typeId, serviceId] = [uuidv4(), uuidv4()];
    await db('service_types').insert({ tenant: world.tenant, id: typeId, name: 'Gardening', order_number: 90 });
    await db('service_catalog').insert({ tenant: world.tenant, service_id: serviceId, service_name: 'Painting', custom_service_type_id: typeId, billing_method: 'hourly', default_rate: 100, unit_of_measure: 'hour' });
    const taskId = await seedProjectTask(db, world, { service_id: serviceId });
    expect(await deleteService(serviceId)).toMatchObject({ success: true });
    expect(types().filter((type) => type.startsWith('PROJECT_TASK_'))).toEqual(['PROJECT_TASK_UPDATED']);
    expect(events.find((event) => event.eventType === 'PROJECT_TASK_UPDATED')!.payload).toMatchObject({ taskId, changes: { service_id: { previous: serviceId, new: null } } });
  });

  it('announces the tasks handed over when a user leaves, without assignment notices', async () => {
    const taskId = await seedProjectTask(db, world, { assigned_to: world.bob });
    expect(await deactivateUserWithDisposition(world.bob, {
      tickets: { action: 'unassign' }, projectTasks: { action: 'reassign', assigneeId: world.alice },
    } as any)).toMatchObject({ success: true });
    expect(types().filter((type) => type.startsWith('PROJECT_TASK_'))).toEqual(['PROJECT_TASK_UPDATED']);
    expect((await stored(taskId)).assigned_to).toBe(world.alice);
  });

  it('announces nothing when the transaction rolls back', async () => {
    const taskId = await seedProjectTask(db, world, { project_status_mapping_id: world.progress });
    await expect(withTransaction(db, async (trx) => {
      await remapProjectTaskStatuses(trx, world.tenant, { userId: world.alice }, {}, new Map([[world.progress, world.done]]));
      throw new Error('Off with their heads');
    })).rejects.toThrow('Off with their heads');
    expect(events).toEqual([]);
    expect((await stored(taskId)).project_status_mapping_id).toBe(world.progress);
  });

  it('keeps a phase, its tasks and its silence when the deletion is refused', async () => {
    const taskId = await seedProjectTask(db, world);
    await seedTaskTimeEntry(db, world, taskId);
    expect(await deletePhase(world.phaseA).catch((error) => error)).toBeTruthy();
    expect(events).toEqual([]);
    expect(await stored(taskId)).toBeTruthy();
  });
});
