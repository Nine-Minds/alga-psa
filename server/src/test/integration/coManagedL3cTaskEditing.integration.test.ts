/**
 * CM L3c: task edit admission (two-sided guard, scope) and MSP assignment separation.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { configureL3cDbEnv, connectL3cDb, seedL3cWorld, seedL3cProject, shareProject, cleanupL3cTenants,
  sessionActor, type L3cWorld, type L3cProject } from './helpers/coManagedL3cFixture';

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({ getAppSecret: async () => undefined, getTenantSecret: async () => undefined }),
  getSecret: async (_n: string, e?: string, f = '') => (e ? process.env[e] : undefined) ?? f,
}));

import { editCoManagedProjectTask, getCoManagedProjectTaskSnapshot, CoManagedTaskEditError } from '@alga-psa/co-managed/projectTaskEditing';
import { listCoManagedProjectTaskHistory } from '@alga-psa/co-managed/projectTaskAudit';
import { listCoManagedProjectTaskStatusOptions } from '@alga-psa/co-managed/projectTaskEditing';
import { assignCoManagedProjectTask } from '@alga-psa/co-managed/projectTaskAssignments';
import { listCoManagedAssignedTasks, listCoManagedSharedProjectTasks, listCoManagedSharedProjects } from '@alga-psa/co-managed/projectTaskQueue';
import { isCoManagedSharedWorkError } from '@alga-psa/co-managed/sharedWorkIdentity';
import { getCoManagedSharedWorkSummary } from '@alga-psa/co-managed/sharedWorkRead';
import { getCoManagedSharedProjectScreen } from '../../../../packages/co-managed/src/projectScreenRead';
import { loadCoManagedSharedProjectDataSource, type CoManagedProjectEditRequest } from '../../lib/co-managed/sharedProjectDataSource';
import { writeCoManagedSharedTask } from '../../lib/co-managed/editProjectTask';

let db: Knex;
let world: L3cWorld;
let collab: L3cProject, readOnly: L3cProject, unshared: L3cProject;
/** A second, fully valid sponsor/customer pair: its staff are authorized there and nowhere else. */
let otherWorld: L3cWorld;

const actor = () => sessionActor(world.sponsor, world.technician);
const viewerActor = () => sessionActor(world.sponsor, world.viewer);
const resource = (id: string) => ({ kind: 'project_task' as const, tenant: world.customer, relationshipId: world.relationshipId, id });
const self = () => ({ kind: 'user' as const, id: world.technician.userId });
const taskRow = (id: string) => db('project_tasks').where({ tenant: world.customer, task_id: id }).first();
const referenceRow = (id: string) => db('co_managed_project_task_references')
  .where({ tenant: world.sponsor, customer_tenant: world.customer, relationship_id: world.relationshipId, task_id: id }).first();
/** Creates the MSP participation reference (revision 1) and loads the snapshot an editor would hold. */
async function openTask(id: string) {
  await assignCoManagedProjectTask(db, actor(), resource(id), { assignee: self(), expectedRevision: null });
  return getCoManagedProjectTaskSnapshot(db, actor(), resource(id));
}
/** The queue row's Organization must be the CUSTOMER's name, never the assignee's own MSP organization. */
async function expectQueueShowsCustomerOrganization(id: string) {
  const customerName = (await db('tenants').where({ tenant: world.customer }).first('client_name')).client_name;
  const sponsorName = (await db('tenants').where({ tenant: world.sponsor }).first('client_name')).client_name;
  expect(customerName).toBeTruthy();
  expect(customerName).not.toBe(sponsorName);
  const row = (await listCoManagedAssignedTasks(db, actor(), { assigned: 'any', limit: 100 })).rows.find(r => r.taskId === id);
  expect(row?.organizationName).toBe(customerName);
  expect(row?.organizationName).not.toBe(sponsorName);
}
const conflictOf = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, e => e);
  expect(error).toBeInstanceOf(CoManagedTaskEditError);
  expect(error.code).toBe('TASK_EDIT_CONFLICT');
  return error as CoManagedTaskEditError;
};

describe('CM L3c task editing and assignment', () => {
  beforeAll(async () => {
    configureL3cDbEnv();
    db = await connectL3cDb();
    world = await seedL3cWorld(db);
    collab = await seedL3cProject(db, world, 'Collab project', ['ok', 'stale', 'drift', 'viewer-edit', 'assign-sep', 'redact-tasks', 'redact-project-tasks', 'redact-assignee', 'control', 'redact-field-name', 'redact-field-desc', 'redact-attribution-org', 'redact-assignee-conflict']);
    readOnly = await seedL3cProject(db, world, 'Read-only project', ['ro']);
    unshared = await seedL3cProject(db, world, 'Unshared project', ['hidden']);
    await shareProject(db, world, collab.projectId, true);
    await shareProject(db, world, readOnly.projectId, false);
    otherWorld = await seedL3cWorld(db);
  }, 180_000);

  afterAll(async () => {
    await cleanupL3cTenants([...(world?.tenants ?? []), ...(otherWorld?.tenants ?? [])]);
    await db?.destroy().catch(() => undefined);
  });

  const changeRedactions = (fields: string[]) => db('co_management_relationships')
    .where({ tenant: world.customer, relationship_id: world.relationshipId }).update({ redacted_fields: fields });

  it('pages admitted assigned tasks and masks each reference under the current read policy', async () => {
    const fixture = otherWorld;
    const technician = sessionActor(fixture.sponsor, fixture.technician);
    const projectsByTask = new Map<string, string>();
    for (let index = 1; index <= 4; index++) {
      const project = await seedL3cProject(db, fixture, `Queue page ${index}`, [`Assigned task ${index}`]);
      await shareProject(db, fixture, project.projectId, true);
      const [id] = project.taskIds;
      projectsByTask.set(id, project.projectId);
      await assignCoManagedProjectTask(db, technician, { kind: 'project_task', tenant: fixture.customer, relationshipId: fixture.relationshipId, id },
        { assignee: { kind: 'user', id: technician.userId }, expectedRevision: null });
    }
    const references = await db('co_managed_project_task_references')
      .where({ tenant: fixture.sponsor, relationship_id: fixture.relationshipId }).orderBy('reference_id');
    const [first, second, third, fourth] = references;
    const page = (after?: { referenceId: string }) => listCoManagedAssignedTasks(db, technician, { assigned: 'me', limit: 1, after });
    const setPolicy = (redacted_fields: string[]) => db('co_management_relationships')
      .where({ tenant: fixture.customer, relationship_id: fixture.relationshipId }).update({ redacted_fields });

    const control = await page();
    expect(control.rows).toMatchObject([{ taskId: first.task_id, revision: 1, isAssigned: true, assignedToMe: true }]);
    expect(control.next).toEqual({ referenceId: first.reference_id });
    expect((await page(control.next!)).rows[0].taskId).toBe(second.task_id);
    try {
      for (const field of ['project_tasks', 'project_tasks.task_id', 'co_managed_project_task_references.reference_id', 'co_managed_project_task_references']) {
        await setPolicy([field]);
        expect(await page()).toEqual({ rows: [], next: null });
        expect(await page(control.next!)).toEqual({ rows: [], next: null });
      }

      await setPolicy(['co_managed_project_task_references.revision', 'hasAssignment']);
      const masked = await page();
      expect(masked.rows).toMatchObject([{ taskId: first.task_id, revision: null, isAssigned: null }]);
      expect(masked.next).toEqual(control.next);
      expect((await page(masked.next!)).rows).toMatchObject([{ taskId: second.task_id, revision: null, isAssigned: null }]);

      await db('co_management_project_scopes').where({ tenant: fixture.customer, relationship_id: fixture.relationshipId })
        .whereIn('project_id', [projectsByTask.get(second.task_id)!, projectsByTask.get(fourth.task_id)!]).delete();
      expect(await page()).toEqual(masked);
      expect(await page(masked.next!)).toMatchObject({ rows: [{ taskId: third.task_id, revision: null, isAssigned: null }], next: null });
    } finally {
      await setPolicy([]);
    }
  });

  it('T004 projects structural fields and drops rows with hidden resources or identifiers', async () => {
    const project = await seedL3cProject(db, world, 'Structure projection', ['Structure task']);
    const [taskId] = project.taskIds;
    const mapping = uuidv4(), status = uuidv4();
    await shareProject(db, world, project.projectId, true);
    await db('statuses').insert({ tenant: world.customer, status_id: status, name: 'Task status', status_type: 'project',
      item_type: 'project', order_number: 2, color: '#ABCDEF', icon: 'lock' });
    await db('project_status_mappings').insert({ tenant: world.customer, project_status_mapping_id: mapping, project_id: project.projectId,
      status_id: status, custom_name: 'Control status', display_order: 7, is_visible: true, is_standard: false });
    await db('project_phases').where({ tenant: world.customer, phase_id: project.phaseId }).update({ order_key: 'a0' });
    await db('project_tasks').where({ tenant: world.customer, task_id: taskId }).update({ order_key: 'a1', project_status_mapping_id: mapping });
    await db('projects').where({ tenant: world.customer, project_id: project.projectId }).update({ start_date: new Date('2026-01-01') });
    const screen = () => getCoManagedSharedProjectScreen(db, actor(), { customerTenant: world.customer, relationshipId: world.relationshipId, projectId: project.projectId });

    await assignCoManagedProjectTask(db, actor(), resource(taskId), { assignee: self(), expectedRevision: null });
    const control = await screen();
    expect(control.project).toMatchObject({ projectId: project.projectId, statusName: 'Open', startDate: expect.any(String) });
    expect(control.phases[0]).toMatchObject({ phaseId: project.phaseId, orderKey: 'a0', wbsCode: expect.any(String) });
    expect(control.tasks[0]).toMatchObject({ taskId, phaseId: project.phaseId, orderKey: 'a1', wbsCode: expect.any(String),
      taskCreatedAt: expect.any(String), taskUpdatedAt: expect.any(String) });
    expect(control.statuses[0]).toMatchObject({ statusMappingId: mapping, color: '#ABCDEF', icon: 'lock', displayOrder: 7 });

    try {
      await changeRedactions(['project_tasks.phase_id', 'project_phases.wbs_code', 'order_key', 'created_at', 'updated_at',
        'statuses.color', 'statuses.icon', 'project_status_mappings.display_order', 'statuses.name', 'projects.start_date']);
      const projected = await screen();
      expect(projected.project).toMatchObject({ projectId: project.projectId, statusName: null, startDate: null });
      expect(projected.phases[0]).toMatchObject({ phaseId: project.phaseId, orderKey: null, wbsCode: null });
      expect(projected.tasks[0]).toMatchObject({ taskId, phaseId: null, orderKey: null, wbsCode: null, taskCreatedAt: null, taskUpdatedAt: null });
      expect(projected.statuses[0]).toMatchObject({ statusMappingId: mapping, color: null, icon: null, displayOrder: null, name: null });
      expect((await listCoManagedSharedProjectTasks(db, actor(), { customerTenant: world.customer,
        relationshipId: world.relationshipId, projectId: project.projectId })).rows[0].taskUpdatedAt).toBeNull();
      expect((await getCoManagedProjectTaskSnapshot(db, actor(), resource(taskId))).taskUpdatedAt).toBeNull();
      for (const hidden of ['phase_id', 'project_phases']) {
        await changeRedactions([hidden]);
        expect((await screen()).phases).toEqual([]);
      }
      for (const hidden of ['project_tasks.task_id', 'project_tasks', 'tasks']) {
        await changeRedactions([hidden]);
        expect((await screen()).tasks).toEqual([]);
      }
      await changeRedactions(['projects.project_id']);
      await expect(screen()).rejects.toThrow();
    } finally {
      await changeRedactions([]);
    }
  });

  it('projects task summary references and derived WBS through the canonical sources', async () => {
    const project = await seedL3cProject(db, world, 'Summary review', ['Summary task']);
    await shareProject(db, world, project.projectId, true);
    const task = resource(project.taskIds[0]);
    const summary = () => getCoManagedSharedWorkSummary(db, actor(), task);
    const projectSummary = () => getCoManagedSharedWorkSummary(db, actor(), { ...task, kind: 'project', id: project.projectId });
    expect((await projectSummary()).fields).toMatchObject({ status: { name: 'Open' } });
    expect((await summary()).fields).toMatchObject({ phase: { id: project.phaseId }, wbs_code: expect.any(String) });
    try {
      await changeRedactions(['project_tasks.phase_id']);
      const withoutPhase = (await summary()).fields;
      expect(withoutPhase).toMatchObject({ task_name: 'Summary task', wbs_code: expect.any(String) });
      expect(withoutPhase).not.toHaveProperty('phase');

      await changeRedactions(['project_phases.wbs_code']);
      const withoutWbs = (await summary()).fields;
      expect(withoutWbs).toMatchObject({ task_name: 'Summary task', phase: { id: project.phaseId } });
      expect(withoutWbs).not.toHaveProperty('wbs_code');
      await changeRedactions(['statuses.name']);
      const projectFields = (await projectSummary()).fields;
      expect(projectFields).toMatchObject({ project_name: 'Summary review' });
      expect(projectFields).not.toHaveProperty('status');
      expect(projectFields).not.toHaveProperty('is_closed');
      await changeRedactions(['projects.project_id']);
      await expect(projectSummary()).rejects.toSatisfy(isCoManagedSharedWorkError);

      for (const hidden of ['project_tasks.task_id', 'project_tasks']) {
        await changeRedactions([hidden]);
        await expect(summary()).rejects.toSatisfy(isCoManagedSharedWorkError);
      }
    } finally {
      await changeRedactions([]);
    }
  });

  it('masks the project queue collaboration flag and does not reclassify hidden phase mappings as defaults', async () => {
    const project = await seedL3cProject(db, world, 'Status review', ['Mapped task']);
    await shareProject(db, world, project.projectId, true);
    const global = uuidv4(), scoped = uuidv4();
    await db('project_status_mappings').insert([
      { tenant: world.customer, project_status_mapping_id: global, project_id: project.projectId, status_id: world.statusId, custom_name: 'Default status', is_standard: false, display_order: 1, is_visible: true },
      { tenant: world.customer, project_status_mapping_id: scoped, project_id: project.projectId, phase_id: project.phaseId, status_id: world.statusId, custom_name: 'Scoped status', is_standard: false, display_order: 2, is_visible: true },
    ]);
    await db('project_tasks').where({ tenant: world.customer, task_id: project.taskIds[0] }).update({ project_status_mapping_id: scoped });
    const screen = () => getCoManagedSharedProjectScreen(db, actor(), { customerTenant: world.customer, relationshipId: world.relationshipId, projectId: project.projectId });
    const queued = async () => (await listCoManagedSharedProjects(db, actor())).rows.find(row => row.projectId === project.projectId);
    expect((await queued())?.canCollaborate).toBe(true);
    expect((await screen()).statusesByPhase[project.phaseId]).toMatchObject([{ statusMappingId: scoped, phaseId: project.phaseId }]);
    try {
      await changeRedactions(['co_management_project_scopes.can_collaborate', 'project_status_mappings.phase_id']);
      const projected = await screen();
      expect((await queued())?.canCollaborate).toBe(false);
      expect(projected.canCollaborate).toBe(false);
      expect(projected.statuses.map(status => status.statusMappingId)).toEqual([global]);
      expect(projected.statusesByPhase[project.phaseId].map(status => status.statusMappingId)).toEqual([global]);
      expect(projected.tasks[0].statusMappingId).toBeNull();
      expect(JSON.stringify(projected)).not.toContain(scoped);
    } finally {
      await changeRedactions([]);
    }
  });

  it('projects task edit snapshots and conflicts and refuses fresh or replayed edits with hidden baselines', async () => {
    const project = await seedL3cProject(db, world, 'Concurrency review', ['Before edit']);
    await shareProject(db, world, project.projectId, true);
    const task = resource(project.taskIds[0]);
    const before = await openTask(task.id);
    expect(before).toMatchObject({ revision: 1, taskUpdatedAt: expect.any(String), assignee: { name: 'Test Project Manager' } });
    const request = { operationId: uuidv4(), expectedRevision: 1, expectedTaskUpdatedAt: before.taskUpdatedAt!, patch: { task_name: 'After edit' } };
    const save = (input = request, write = writeCoManagedSharedTask) => editCoManagedProjectTask(db, actor(), task, input, write);
    const receipt = await save();
    expect(receipt.revision).toBe(2);
    expect(await save()).toEqual(receipt);

    const stale = { ...request, operationId: uuidv4(), patch: { task_name: 'Rejected edit' } };
    const write = vi.fn(writeCoManagedSharedTask);
    try {
      await changeRedactions(['hasAssignment', 'assignee_name']);
      const projected = await getCoManagedProjectTaskSnapshot(db, actor(), task);
      expect(projected).toMatchObject({ revision: 2, assignee: null, values: { task_name: 'After edit' } });
      await expect(save(stale, write)).rejects.toMatchObject({ code: 'TASK_EDIT_CONFLICT', snapshot: projected });
      expect(await save(request, write)).toEqual(receipt);

      for (const [field, token] of [
        ['co_managed_project_task_references.revision', 'revision'],
        ['co_managed_project_task_references.reference_id', 'revision'],
        ['project_tasks.updated_at', 'taskUpdatedAt'],
      ] as const) {
        await changeRedactions([field]);
        const snapshot = await getCoManagedProjectTaskSnapshot(db, actor(), task);
        expect(snapshot[token]).toBeNull();
        if (field.endsWith('.reference_id')) expect(snapshot.assignee).toBeNull();
        await expect(save(request, write)).rejects.toSatisfy(isCoManagedSharedWorkError);
        await expect(save({ ...stale, expectedRevision: receipt.revision, expectedTaskUpdatedAt: receipt.taskUpdatedAt }, write))
          .rejects.toSatisfy(isCoManagedSharedWorkError);
      }
      expect(write).not.toHaveBeenCalled();
      expect(await taskRow(task.id)).toMatchObject({ task_name: 'After edit' });
      expect(await referenceRow(task.id)).toMatchObject({ revision: 2 });
    } finally {
      await changeRedactions([]);
    }
  });

  it('projects confirmed absence and refuses unavailable task edit baselines in the native screen', async () => {
    const project = await seedL3cProject(db, world, 'Task edit baselines', ['Assigned task', 'Unassigned task']);
    await shareProject(db, world, project.projectId, true);
    const [assigned, unassigned] = project.taskIds;
    await openTask(assigned);
    const target = { customerTenant: world.customer, relationshipId: world.relationshipId, projectId: project.projectId };
    const load = () => getCoManagedSharedProjectScreen(db, actor(), target);
    const edit = vi.fn();
    const handle = (await loadCoManagedSharedProjectDataSource({ ...target, load, edit, backHref: '/back' }))!;
    const rename = (taskId: string) => handle.source.editTask({ taskId, changes: { task_name: 'Changed' } });
    expect(handle.baselineOf(unassigned)).toMatchObject({ isAssigned: false, revision: null });
    expect(await rename(unassigned)).toMatchObject({ message: 'Assign this task to edit it' });
    try {
      const revisionField = 'co_managed_project_task_references.revision';
      for (const [redactions, isAssigned] of [
        [[revisionField], true],
        [[revisionField, 'co_managed_project_task_references.has_assignment'], null],
        [['co_managed_project_task_references.reference_id'], null],
      ] as const) {
        await changeRedactions([...redactions]);
        expect(await handle.refresh()).toBe(true);
        expect(handle.baselineOf(assigned)).toMatchObject({ isAssigned, revision: null });
        expect(await rename(assigned)).toMatchObject({ ok: false, message: 'This task cannot be edited.' });
        if (isAssigned === null) {
          expect(handle.baselineOf(unassigned)).toMatchObject({ isAssigned: null, revision: null });
          expect(await rename(unassigned)).toMatchObject({ ok: false, message: 'This task cannot be edited.' });
        }
      }
      expect(edit).not.toHaveBeenCalled();
    } finally {
      await changeRedactions([]);
    }
  });

  it('prompts for assignment only when the current policy lets the assignment succeed', async () => {
    const project = await seedL3cProject(db, world, 'Assignment availability', ['Unassigned task']);
    await shareProject(db, world, project.projectId, true);
    const [taskId] = project.taskIds;
    const target = { customerTenant: world.customer, relationshipId: world.relationshipId, projectId: project.projectId };
    const load = () => getCoManagedSharedProjectScreen(db, actor(), target);
    const edit = vi.fn(async (id: string, request: CoManagedProjectEditRequest) => ({ success: true as const,
      receipt: await editCoManagedProjectTask(db, actor(), resource(id), request, writeCoManagedSharedTask) }));
    const assign = () => assignCoManagedProjectTask(db, actor(), resource(taskId), { assignee: self(), expectedRevision: null });
    const assignmentAudits = () => db('audit_logs')
      .where({ tenant: world.customer, record_id: taskId, operation: 'co_managed_project_task_assignment' });
    const revisionField = 'co_managed_project_task_references.revision';
    try {
      await changeRedactions([revisionField]);
      const handle = (await loadCoManagedSharedProjectDataSource({ ...target, load, edit, backHref: '/back' }))!;
      const rename = () => handle.source.editTask({ taskId, changes: { task_name: 'Changed' } });
      expect(handle.baselineOf(taskId)).toMatchObject({ isAssigned: false, revision: null });
      expect(await rename()).toMatchObject({ ok: false, message: 'This task cannot be edited.' });
      expect(await handle.source.tasks.updateStatus(taskId, uuidv4())).toEqual({ actionError: 'This task cannot be edited.' });
      expect(edit).not.toHaveBeenCalled();
      expect((await load()).assignmentAvailable).toBe(false);
      await expect(assign()).rejects.toSatisfy(isCoManagedSharedWorkError);
      expect(await referenceRow(taskId)).toBeUndefined();
      expect(await assignmentAudits()).toHaveLength(0);

      await changeRedactions([]);
      expect(await handle.refresh()).toBe(true);
      expect(handle.assignmentAvailable()).toBe(true);
      expect(await rename()).toMatchObject({ ok: false, message: 'Assign this task to edit it' });
      expect(await assign()).toMatchObject({ revision: 1 });
      expect(await referenceRow(taskId)).toMatchObject({ revision: 1, assigned_to: world.technician.userId });
      expect(await assignmentAudits()).toHaveLength(1);
      expect(await handle.refresh()).toBe(true);
      expect(await rename()).toMatchObject({ ok: true });
      expect(await taskRow(taskId)).toMatchObject({ task_name: 'Changed' });
    } finally {
      await changeRedactions([]);
    }
  });

  it('reports assignment as unavailable when only the update policy hides the revision', async () => {
    const project = await seedL3cProject(db, world, 'Update-only availability', ['Unassigned task']);
    await shareProject(db, world, project.projectId, true);
    const [taskId] = project.taskIds;
    const target = { customerTenant: world.customer, relationshipId: world.relationshipId, projectId: project.projectId };
    const { sponsor_client_id } = await db('co_management_relationships')
      .where({ tenant: world.customer, relationship_id: world.relationshipId }).first('sponsor_client_id');
    const tenant = world.sponsor, bundleId = uuidv4(), revisionId = uuidv4();
    await db('authorization_bundles').insert({ tenant, bundle_id: bundleId, bundle_key: 'assignment-update-redaction',
      name: 'Assignment update redaction', is_system: false, status: 'active' });
    await db('authorization_bundle_revisions').insert({ tenant, revision_id: revisionId, bundle_id: bundleId, revision_number: 1, lifecycle_state: 'published' });
    await db('authorization_bundles').where({ tenant, bundle_id: bundleId }).update({ published_revision_id: revisionId });
    await db('authorization_bundle_rules').insert({ tenant, bundle_id: bundleId, revision_id: revisionId,
      resource_type: 'project', action: 'update', position: 0, template_key: 'selected_clients',
      constraint_key: 'hide_sensitive_fields', effect: 'narrow',
      config: JSON.stringify({ selectedClientIds: [sponsor_client_id], redactedFields: ['co_managed_project_task_references.revision'] }),
    });
    await db('authorization_bundle_assignments').insert({ tenant, bundle_id: bundleId, target_type: 'user', target_id: world.technician.userId, status: 'active' });
    try {
      const screen = await getCoManagedSharedProjectScreen(db, actor(), target);
      // The read projection alone shows nothing hidden; only the update policy does.
      expect(screen.redactedFields).toEqual([]);
      expect(screen.assignmentAvailable).toBe(false);
      await expect(assignCoManagedProjectTask(db, actor(), resource(taskId), { assignee: self(), expectedRevision: null }))
        .rejects.toSatisfy(isCoManagedSharedWorkError);
      expect(await referenceRow(taskId)).toBeUndefined();
    } finally {
      await db('authorization_bundle_assignments').where({ tenant, bundle_id: bundleId }).delete();
    }
    expect((await getCoManagedSharedProjectScreen(db, actor(), target)).assignmentAvailable).toBe(true);
  });

  it('serves only project-wide editor statuses and rejects hidden phase-local selections', async () => {
    const project = await seedL3cProject(db, world, 'Editor status projection', ['Scoped task', 'Default task']);
    await shareProject(db, world, project.projectId, true);
    const [scopedTask, defaultTask] = project.taskIds.map(resource);
    const global = uuidv4(), scoped = uuidv4();
    await db('project_status_mappings').insert([
      { tenant: world.customer, project_status_mapping_id: global, project_id: project.projectId, status_id: world.statusId, custom_name: 'Editor default', is_standard: false, display_order: 1, is_visible: true },
      { tenant: world.customer, project_status_mapping_id: scoped, project_id: project.projectId, phase_id: project.phaseId, status_id: world.statusId, custom_name: 'Editor phase status', is_standard: false, display_order: 2, is_visible: true },
    ]);
    await db('project_tasks').where({ tenant: world.customer, task_id: scopedTask.id }).update({ project_status_mapping_id: scoped });
    await db('project_tasks').where({ tenant: world.customer, task_id: defaultTask.id }).update({ project_status_mapping_id: global });

    const control = await openTask(scopedTask.id);
    const defaults = await openTask(defaultTask.id);
    const options = () => listCoManagedProjectTaskStatusOptions(db, actor(), scopedTask);
    expect(control.values.project_status_mapping_id).toBe(scoped);
    expect(await options()).toEqual([{ statusMappingId: global, name: 'Editor default' }, { statusMappingId: scoped, name: 'Editor phase status' }]);
    const write = vi.fn(writeCoManagedSharedTask);
    const edit = (patch: { task_name: string } | { project_status_mapping_id: string }, revision = control.revision, at = control.taskUpdatedAt) =>
      editCoManagedProjectTask(db, actor(), scopedTask, { expectedRevision: revision, expectedTaskUpdatedAt: at, patch }, write);
    const staleDate = '2025-01-01T00:00:00.000Z';
    expect((await conflictOf(edit({ task_name: 'Stale' }, control.revision + 1))).snapshot).toEqual(control);
    try {
      for (const field of ['project_tasks.phase_id', 'project_status_mappings.phase_id']) {
        await changeRedactions([field]);
        const projected = await getCoManagedProjectTaskSnapshot(db, actor(), scopedTask);
        expect(projected.values).toEqual({ task_name: 'Scoped task', project_status_mapping_id: null, due_date: null });
        expect(await getCoManagedProjectTaskSnapshot(db, actor(), defaultTask)).toEqual(defaults);
        expect(await options()).toEqual([{ statusMappingId: global, name: 'Editor default' }]);
        await expect(edit({ task_name: 'Stale' }, control.revision + 1))
          .rejects.toMatchObject({ code: 'TASK_EDIT_CONFLICT', reason: 'revision', snapshot: projected });
        await expect(edit({ task_name: 'Drift' }, control.revision, staleDate))
          .rejects.toMatchObject({ code: 'TASK_EDIT_CONFLICT', reason: 'customer_drift', snapshot: projected });
        await expect(edit({ project_status_mapping_id: scoped })).rejects.toMatchObject({ code: 'INVALID_TASK_EDIT' });
      }
      expect(write).not.toHaveBeenCalled();
      expect(await taskRow(scopedTask.id)).toMatchObject({ project_status_mapping_id: scoped });
      const target = { customerTenant: world.customer, relationshipId: world.relationshipId, projectId: project.projectId };
      const load = () => getCoManagedSharedProjectScreen(db, actor(), target);
      const nativeEdit = vi.fn(async (taskId: string, request: CoManagedProjectEditRequest) => ({
        success: true as const,
        receipt: await editCoManagedProjectTask(db, actor(), resource(taskId), request, write),
      }));
      const loadNative = async () => (await loadCoManagedSharedProjectDataSource({
        ...target, load, edit: nativeEdit, backHref: '/back', newOperationId: uuidv4,
      }))!;
      const screen = await load();
      expect(screen.hiddenTaskFields).not.toContain('project_status_mapping_id');
      expect(screen.tasks.find(task => task.taskId === scopedTask.id)?.statusMappingId).toBeNull();
      const { source, baselineOf } = await loadNative();
      expect(source.screen.hiddenFields).not.toContain('project_status_mapping_id');
      expect(source.screen.frozenFields).not.toContain('project_status_mapping_id');
      expect(await source.options.taskStatuses(project.projectId, project.phaseId))
        .toMatchObject([{ project_status_mapping_id: global, name: 'Editor default' }]);
      expect(await source.editTask({ taskId: scopedTask.id, changes: { project_status_mapping_id: global } }))
        .toMatchObject({ ok: true, task: { project_status_mapping_id: global } });
      expect(baselineOf(scopedTask.id)?.revision).toBe(control.revision + 1);
      expect(await taskRow(scopedTask.id)).toMatchObject({ project_status_mapping_id: global });
      const saved = await getCoManagedProjectTaskSnapshot(db, actor(), scopedTask);

      await changeRedactions(['project_status_mappings']);
      const restricted = await loadNative();
      expect(restricted.source.screen.hiddenFields).toContain('project_status_mapping_id');
      expect(await restricted.source.options.taskStatuses(project.projectId, project.phaseId)).toEqual([]);
      expect(await restricted.source.editTask({ taskId: defaultTask.id, changes: { project_status_mapping_id: global } }))
        .toMatchObject({ ok: false, code: 'refused' });
      expect(nativeEdit).toHaveBeenCalledTimes(1);

      await changeRedactions([]);
      await edit({ project_status_mapping_id: scoped }, saved.revision, saved.taskUpdatedAt);
      expect((await getCoManagedProjectTaskSnapshot(db, actor(), scopedTask)).values.project_status_mapping_id).toBe(scoped);

      // Read both directions under today's policy, including changes recorded before it tightened.
      const history = () => listCoManagedProjectTaskHistory(db, actor(), scopedTask);
      const nextGlobal = uuidv4();
      await db('project_status_mappings').insert({ tenant: world.customer, project_status_mapping_id: nextGlobal,
        project_id: project.projectId, status_id: world.statusId, custom_name: 'Next default', is_standard: false, display_order: 3, is_visible: true });
      await editCoManagedProjectTask(db, actor(), defaultTask, {
        expectedRevision: defaults.revision!, expectedTaskUpdatedAt: defaults.taskUpdatedAt!, patch: { project_status_mapping_id: nextGlobal },
      }, write);
      const visible = await history();
      expect(visible.map(entry => entry.changes.project_status_mapping_id)).toEqual(expect.arrayContaining([
        { from: scoped, to: global }, { from: global, to: scoped },
      ]));
      for (const field of ['project_tasks.phase_id', 'project_status_mappings.phase_id', 'project_phases']) {
        await changeRedactions([field]);
        const masked = await history();
        expect(masked).toHaveLength(visible.length);
        expect(JSON.stringify(masked)).not.toContain(scoped);
        expect(masked.every(entry => !Object.hasOwn(entry.changes, 'project_status_mapping_id'))).toBe(true);
        const globalHistory = await listCoManagedProjectTaskHistory(db, actor(), defaultTask);
        expect(globalHistory.map(entry => entry.changes.project_status_mapping_id)).toContainEqual({ from: global, to: nextGlobal });
      }
      await changeRedactions(['project_tasks.task_id']);
      await expect(history()).rejects.toSatisfy(isCoManagedSharedWorkError);
    } finally {
      await changeRedactions([]);
    }
  });

  it('T005 masks fresh and stored assignment receipts while retaining candidate admission', async () => {
    const project = await seedL3cProject(db, world, 'Assignment projection', ['Assigned task']);
    await shareProject(db, world, project.projectId, true);
    const task = resource(project.taskIds[0]);
    const assign = (assignee = self(), expectedRevision: number | null = null, operationId = uuidv4()) =>
      assignCoManagedProjectTask(db, actor(), task, { assignee, expectedRevision, operationId });
    const operationId = uuidv4();
    const control = await assign(self(), null, operationId);
    expect(control.assigneeName).toBe('Test Project Manager');

    try {
      let revision = control.revision;
      for (const hidden of ['assignee_name', 'users', 'teams']) {
        await changeRedactions([hidden]);
        expect(await assign(self(), null, operationId)).toMatchObject({ revision: control.revision, assigneeName: null });
        const next = await assign(self(), revision);
        expect(next).toMatchObject({ revision: revision + 1, assigneeName: null });
        revision = next.revision;
        await expect(assign({ kind: 'user', id: world.viewer.userId }, revision)).rejects.toThrow();
      }
      await changeRedactions(['co_managed_project_task_references.reference_id']);
      await expect(assign(self(), null, operationId)).rejects.toThrow();
      await expect(assign(self(), revision)).rejects.toThrow();
      expect((await referenceRow(task.id)).revision).toBe(revision);
    } finally {
      await changeRedactions([]);
    }
  });

  it('applies an in-scope edit to the customer task and bumps the reference revision', async () => {
    const id = collab.taskIds[0];
    const snapshot = await openTask(id);
    expect(snapshot.revision).toBe(1);
    await expectQueueShowsCustomerOrganization(id);
    // A stale snapshot is repaired by the next edit.
    await db('co_managed_project_task_references').where({ tenant: world.sponsor, task_id: id }).update({ organization_name: 'stale' });

    const receipt = await editCoManagedProjectTask(db, actor(), resource(id),
      { expectedRevision: snapshot.revision, expectedTaskUpdatedAt: snapshot.taskUpdatedAt, patch: { task_name: 'Renamed by MSP' } }, writeCoManagedSharedTask);
    await expectQueueShowsCustomerOrganization(id);

    expect(receipt.revision).toBe(2);
    expect((await taskRow(id)).task_name).toBe('Renamed by MSP');
    expect(new Date((await taskRow(id)).updated_at).toISOString()).toBe(receipt.taskUpdatedAt);
    expect(receipt.taskUpdatedAt).not.toBe(snapshot.taskUpdatedAt);
    expect(await referenceRow(id)).toMatchObject({ revision: 2, task_name: 'Renamed by MSP', active: true });

    // The editor's old tokens are now stale on both sides.
    const again = await conflictOf(editCoManagedProjectTask(db, actor(), resource(id),
      { expectedRevision: 1, expectedTaskUpdatedAt: snapshot.taskUpdatedAt, patch: { task_name: 'Second write' } }, writeCoManagedSharedTask));
    expect(again.reason).toBe('revision');
    expect((await taskRow(id)).task_name).toBe('Renamed by MSP');
  });

  it('rejects a stale expected revision and leaves the customer task untouched', async () => {
    const id = collab.taskIds[1];
    const snapshot = await openTask(id);
    const before = await taskRow(id);

    const error = await conflictOf(editCoManagedProjectTask(db, actor(), resource(id),
      { expectedRevision: snapshot.revision + 4, expectedTaskUpdatedAt: snapshot.taskUpdatedAt, patch: { task_name: 'Never written' } }, writeCoManagedSharedTask));

    expect(error.reason).toBe('revision');
    expect(error.snapshot?.revision).toBe(snapshot.revision);
    expect(await taskRow(id)).toEqual(before);
    expect((await referenceRow(id)).revision).toBe(snapshot.revision);
  });

  it('rejects customer-side drift after the snapshot and writes nothing', async () => {
    const id = collab.taskIds[2];
    const snapshot = await openTask(id);
    // The customer edits its own task after the MSP loaded it.
    await db('project_tasks').where({ tenant: world.customer, task_id: id })
      .update({ task_name: 'Customer rename', updated_at: new Date('2026-02-02T00:00:00.000Z') });
    const before = await taskRow(id);

    const error = await conflictOf(editCoManagedProjectTask(db, actor(), resource(id),
      { expectedRevision: snapshot.revision, expectedTaskUpdatedAt: snapshot.taskUpdatedAt, patch: { task_name: 'MSP overwrite' } }, writeCoManagedSharedTask));

    expect(error.reason).toBe('customer_drift');
    expect(error.snapshot?.taskUpdatedAt).toBe('2026-02-02T00:00:00.000Z');
    expect(await taskRow(id)).toEqual(before);
    expect(before.task_name).toBe('Customer rename');
    expect((await referenceRow(id)).revision).toBe(snapshot.revision);

    // Reloading the fresh tokens lets the edit through.
    const fresh = await getCoManagedProjectTaskSnapshot(db, actor(), resource(id));
    const receipt = await editCoManagedProjectTask(db, actor(), resource(id),
      { expectedRevision: fresh.revision, expectedTaskUpdatedAt: fresh.taskUpdatedAt, patch: { task_name: 'MSP after reload' } }, writeCoManagedSharedTask);
    expect(receipt.revision).toBe(snapshot.revision + 1);
  });

  it('denies edits out of scope with the opaque shared-work error', async () => {
    const patch = { expectedRevision: 1, expectedTaskUpdatedAt: new Date().toISOString(), patch: { task_name: 'Nope' } };
    const writes: string[] = [];
    const writer = async () => { writes.push('write'); };

    // Unshared project.
    await expect(editCoManagedProjectTask(db, actor(), resource(unshared.taskIds[0]), patch, writer)).rejects.toSatisfy(isCoManagedSharedWorkError);
    // Shared with can_collaborate = false.
    await expect(editCoManagedProjectTask(db, actor(), resource(readOnly.taskIds[0]), patch, writer)).rejects.toSatisfy(isCoManagedSharedWorkError);
    // Staff `viewer` assignment on a collaborate project, even with a reference in place.
    await openTask(collab.taskIds[3]);
    await expect(editCoManagedProjectTask(db, viewerActor(), resource(collab.taskIds[3]), patch, writer)).rejects.toSatisfy(isCoManagedSharedWorkError);
    // The viewer may read, never assign.
    await expect(assignCoManagedProjectTask(db, viewerActor(), resource(collab.taskIds[3]), { assignee: self(), expectedRevision: 1 }))
      .rejects.toSatisfy(isCoManagedSharedWorkError);

    expect(writes).toEqual([]);
    expect((await taskRow(unshared.taskIds[0])).task_name).toBe('hidden');
    expect((await taskRow(readOnly.taskIds[0])).task_name).toBe('ro');
    expect((await taskRow(collab.taskIds[3])).task_name).toBe('viewer-edit');
    expect(await referenceRow(unshared.taskIds[0])).toBeUndefined();
  });

  it('assigns MSP staff on the reference only; the customer task and its resources stay byte-identical', async () => {
    const id = collab.taskIds[4];
    const customerUser = world.customerStaff.userId;
    await db('project_tasks').where({ tenant: world.customer, task_id: id }).update({ assigned_to: customerUser });
    await db('task_resources').insert({ tenant: world.customer, assignment_id: uuidv4(), task_id: id, assigned_to: customerUser, role: 'support' });
    const snapshotTables = async () => JSON.stringify({
      task: await taskRow(id),
      resources: await db('task_resources').where({ tenant: world.customer, task_id: id }).orderBy('assignment_id'),
      customerTaskCount: (await db('project_tasks').where({ tenant: world.customer }).count({ n: '*' }).first())?.n,
    });
    const before = await snapshotTables();

    const created = await assignCoManagedProjectTask(db, actor(), resource(id), { assignee: self(), expectedRevision: null });
    expect(created.revision).toBe(1);
    expect(await snapshotTables()).toBe(before);
    expect(await referenceRow(id)).toMatchObject({ assigned_to: world.technician.userId, assigned_team_id: null, revision: 1, active: true, client_id: world.sponsorClientId });

    // Re-assigning (revision 1 -> 2) still never touches the customer's rows.
    const again = await assignCoManagedProjectTask(db, actor(), resource(id), { assignee: self(), expectedRevision: 1 });
    expect(again.revision).toBe(2);
    expect(await snapshotTables()).toBe(before);
    expect((await taskRow(id)).assigned_to).toBe(customerUser);

    // Stale revision on re-assign is a conflict, not a silent overwrite.
    const error = await conflictOf(assignCoManagedProjectTask(db, actor(), resource(id), { assignee: self(), expectedRevision: 1 }));
    expect(error.reason).toBe('revision');
    expect((await referenceRow(id)).revision).toBe(2);
  });

  // The relationship's redacted_fields join the home policy in the effective policy admission computes.
  const setRedactions = (fields: string[]) =>
    db('co_management_relationships').where({ tenant: world.customer, relationship_id: world.relationshipId }).update({ redacted_fields: fields });

  describe.each([['tasks', 5], ['project_tasks', 6]] as const)('whole-task redaction (%s)', (resourceAlias, index) => {
    it('denies snapshot, history, status options and edit, and removes the queue row', async () => {
      const id = collab.taskIds[index];
      const snapshot = await openTask(id);
      const taskBefore = await taskRow(id), referenceBefore = await referenceRow(id);
      await setRedactions([resourceAlias]);
      try {
        const writes: string[] = [];
        await expect(getCoManagedProjectTaskSnapshot(db, actor(), resource(id))).rejects.toSatisfy(isCoManagedSharedWorkError);
        await expect(listCoManagedProjectTaskHistory(db, actor(), resource(id))).rejects.toSatisfy(isCoManagedSharedWorkError);
        await expect(listCoManagedProjectTaskStatusOptions(db, actor(), resource(id))).rejects.toSatisfy(isCoManagedSharedWorkError);
        await expect(editCoManagedProjectTask(db, actor(), resource(id),
          { expectedRevision: snapshot.revision, expectedTaskUpdatedAt: snapshot.taskUpdatedAt, patch: { task_name: 'Overwritten', due_date: null } },
          async () => { writes.push('write'); })).rejects.toSatisfy(isCoManagedSharedWorkError);
        expect(writes).toEqual([]);

        const taskAfter = await taskRow(id);
        for (const column of ['task_name', 'due_date', 'project_status_mapping_id', 'updated_at']) expect(taskAfter[column]).toEqual(taskBefore[column]);
        expect((await referenceRow(id)).revision).toBe(referenceBefore.revision);

        const row = (await listCoManagedAssignedTasks(db, actor(), { assigned: 'any', limit: 100 })).rows.find(r => r.taskId === id);
        expect(row).toBeUndefined();
      } finally { await setRedactions([]); }
    });
  });

  it('serves the snapshot only to an admitted co-managed technician; staff without an assignment and other tenants are refused', async () => {
    const own = await seedL3cProject(db, world, 'Snapshot authz project', ['snapshot-authz']);
    await shareProject(db, world, own.projectId, true);
    const id = own.taskIds[0];
    // (a) Admitted: sponsor technician with a co-managed staff assignment on this relationship.
    const served = await openTask(id);
    expect(served.values.task_name).toBe('snapshot-authz');
    expect(served.assignee?.name).toBeTruthy();

    // (b) Same sponsor tenant, same home RBAC, but no co-managed staff assignment: refused.
    const assignment = { tenant: world.sponsor, customer_tenant: world.customer, relationship_id: world.relationshipId, principal_type: 'user', principal_id: world.technician.userId };
    const saved = await db('co_management_staff_assignments').where(assignment);
    expect(saved).toHaveLength(1);
    await db('co_management_staff_assignments').where(assignment).delete();
    try {
      await expect(getCoManagedProjectTaskSnapshot(db, actor(), resource(id))).rejects.toSatisfy(isCoManagedSharedWorkError);
    } finally { await db('co_management_staff_assignments').insert(saved); }
    expect((await getCoManagedProjectTaskSnapshot(db, actor(), resource(id))).values.task_name).toBe('snapshot-authz');

    // (c) Other tenants: a technician fully admitted in another sponsor's relationship, addressing this task
    // through this relationship or through its own; and the customer's own workspace user.
    const foreign = sessionActor(otherWorld.sponsor, otherWorld.technician);
    await expect(getCoManagedProjectTaskSnapshot(db, foreign, resource(id))).rejects.toSatisfy(isCoManagedSharedWorkError);
    await expect(getCoManagedProjectTaskSnapshot(db, foreign, { ...resource(id), relationshipId: otherWorld.relationshipId })).rejects.toSatisfy(isCoManagedSharedWorkError);
    await expect(getCoManagedProjectTaskSnapshot(db, sessionActor(world.customer, world.customerStaff), resource(id))).rejects.toSatisfy(isCoManagedSharedWorkError);
  });

  it('masks public task snapshot and project-list assignee fields after relationship redactions tighten', async () => {
    const id = collab.taskIds[7];
    const original = await openTask(id);
    const originalName = original.assignee?.name;
    expect(originalName).toBeTruthy();
    const target = { customerTenant: world.customer, relationshipId: world.relationshipId, projectId: collab.projectId };
    const originalList = await listCoManagedSharedProjectTasks(db, actor(), target);
    expect(originalList.rows.find(row => row.taskId === id)?.reference?.assigneeName).toBe(originalName);
    const storedName = (await referenceRow(id)).assignee_name;
    await setRedactions(['assignee_name']);
    try {
      const hidden = await getCoManagedProjectTaskSnapshot(db, actor(), resource(id));
      expect(hidden.assignee).not.toBeNull();
      expect(hidden.assignee!.name).toBeNull();
      const conflict = await conflictOf(editCoManagedProjectTask(db, actor(), resource(id),
        { expectedRevision: original.revision + 1, expectedTaskUpdatedAt: original.taskUpdatedAt, patch: { task_name: 'Must not be written' } }, writeCoManagedSharedTask));
      expect(conflict.reason).toBe('revision');
      expect(conflict.snapshot?.assignee).not.toBeNull();
      expect(conflict.snapshot!.assignee!.name).toBeNull();
      expect((await taskRow(id)).task_name).toBe(original.values.task_name);
      const list = await listCoManagedSharedProjectTasks(db, actor(), target);
      expect(list.rows.find(row => row.taskId === id)?.reference).toMatchObject({ isAssigned: true, assigneeName: null, assignedToMe: null });
      expect((await referenceRow(id)).assignee_name).toBe(storedName);
      for (const alias of ['assignee_name', 'project_tasks.assignee_name', 'co_managed_project_task_references.assignee_name']) {
        await setRedactions([alias]);
        const screen = await getCoManagedSharedProjectScreen(db, actor(), target);
        expect(screen.tasks.find(task => task.taskId === id)?.reference).toMatchObject({ isAssigned: true, assigneeName: null, assignedToMe: null });
      }
      await setRedactions(['co_managed_project_task_references.has_assignment', 'assignee_name']);
      const screen = await getCoManagedSharedProjectScreen(db, actor(), target);
      expect(screen.tasks.find(task => task.taskId === id)?.reference).toMatchObject({ isAssigned: null, assigneeName: null, assignedToMe: null });
      await expect(getCoManagedProjectTaskSnapshot(db, actor(), resource(id))).resolves.toMatchObject({ isAssigned: null, assignee: null, assignedToMe: null });
      const hiddenPresenceConflict = await conflictOf(editCoManagedProjectTask(db, actor(), resource(id), {
        expectedRevision: original.revision + 1, expectedTaskUpdatedAt: original.taskUpdatedAt, patch: { task_name: 'Must not be written' },
      }, writeCoManagedSharedTask));
      expect(hiddenPresenceConflict.snapshot).toMatchObject({ isAssigned: null, assignee: null, assignedToMe: null });

      for (const alias of ['taskName', 'co_managed_project_task_references.task_name']) {
        await setRedactions([alias]);
        expect((await getCoManagedSharedProjectScreen(db, actor(), target)).tasks).toEqual([]);
      }

    } finally { await setRedactions([]); }
  });

  it('masks history attribution and shared organization snapshots under tightened relationship aliases', async () => {
    const id = collab.taskIds[11];
    await openTask(id);
    const storedReference = await referenceRow(id);
    const storedAudit = await db('audit_logs').where({ tenant: world.customer, table_name: 'project_tasks', record_id: id }).first('details');
    const visibleHistory = await listCoManagedProjectTaskHistory(db, actor(), resource(id));
    expect(visibleHistory[0].authorName).toBeTruthy();
    expect(visibleHistory[0].organizationName).toBeTruthy();
    await expectQueueShowsCustomerOrganization(id);

    const bundleId = uuidv4(), revisionId = uuidv4();
    try {
      await db('authorization_bundles').insert({ tenant: world.sponsor, bundle_id: bundleId, bundle_key: `task-redact-${bundleId.slice(0, 8)}`, name: 'Task attribution redaction regression', is_system: false, status: 'active' });
      await db('authorization_bundle_revisions').insert({ tenant: world.sponsor, revision_id: revisionId, bundle_id: bundleId, revision_number: 1, lifecycle_state: 'published' });
      await db('authorization_bundles').where({ tenant: world.sponsor, bundle_id: bundleId }).update({ published_revision_id: revisionId });
      await db('authorization_bundle_rules').insert({ tenant: world.sponsor, bundle_id: bundleId, revision_id: revisionId, resource_type: 'project', action: 'read',
        template_key: 'selected_clients', constraint_key: 'hide_sensitive_fields', effect: 'narrow',
        config: JSON.stringify({ selectedClientIds: [world.sponsorClientId], redactedFields: ['values.actor_display_name', 'values.organization_name', 'values.organizationName', 'assignee_name'] }), position: 0 });
      await db('authorization_bundle_assignments').insert({ tenant: world.sponsor, bundle_id: bundleId, target_type: 'user', target_id: world.technician.userId, status: 'active' });

      const bundleHistory = await listCoManagedProjectTaskHistory(db, actor(), resource(id));
      expect(bundleHistory[0]).toMatchObject({ authorName: '', organizationName: '' });
      const bundleSnapshot = await getCoManagedProjectTaskSnapshot(db, actor(), resource(id));
      expect(bundleSnapshot.assignee).not.toBeNull();
      expect(bundleSnapshot.assignee!.name).toBeNull();
      const bundleConflict = await conflictOf(editCoManagedProjectTask(db, actor(), resource(id),
        { expectedRevision: bundleSnapshot.revision + 1, expectedTaskUpdatedAt: bundleSnapshot.taskUpdatedAt, patch: { task_name: 'Must not be written' } }, writeCoManagedSharedTask));
      expect(bundleConflict.snapshot?.assignee).not.toBeNull();
      expect(bundleConflict.snapshot!.assignee!.name).toBeNull();
      expect((await listCoManagedAssignedTasks(db, actor(), { assigned: 'any', limit: 100 })).rows.find(row => row.taskId === id)?.organizationName).toBeNull();
      expect((await listCoManagedSharedProjects(db, actor(), { relationshipId: world.relationshipId })).rows.find(row => row.projectId === collab.projectId)?.organizationName).toBe('');
      expect(await referenceRow(id)).toEqual(storedReference);
      expect((await db('audit_logs').where({ tenant: world.customer, table_name: 'project_tasks', record_id: id }).first('details')).details).toEqual(storedAudit.details);

      await db('authorization_bundle_assignments').where({ tenant: world.sponsor, bundle_id: bundleId }).delete();
      await db('authorization_bundle_rules').where({ tenant: world.sponsor, bundle_id: bundleId }).delete();
      await db('authorization_bundles').where({ tenant: world.sponsor, bundle_id: bundleId }).update({ published_revision_id: null });
      await db('authorization_bundle_revisions').where({ tenant: world.sponsor, bundle_id: bundleId }).delete();
      await db('authorization_bundles').where({ tenant: world.sponsor, bundle_id: bundleId }).delete();

      await setRedactions(['values.actor_display_name', 'values.organization_name', 'values.organizationName']);
      const history = await listCoManagedProjectTaskHistory(db, actor(), resource(id));
      expect(history[0]).toMatchObject({ authorName: '', organizationName: '' });
      const assigned = await listCoManagedAssignedTasks(db, actor(), { assigned: 'any', limit: 100 });
      expect(assigned.rows.find(row => row.taskId === id)?.organizationName).toBeNull();
      const sharedTasks = await listCoManagedSharedProjectTasks(db, actor(), {
        customerTenant: world.customer, relationshipId: world.relationshipId, projectId: collab.projectId,
      });
      expect(sharedTasks.rows.find(row => row.taskId === id)?.reference?.assigneeName).toBe(storedReference.assignee_name);
      const sharedProjects = await listCoManagedSharedProjects(db, actor(), { relationshipId: world.relationshipId });
      expect(sharedProjects.rows.find(row => row.projectId === collab.projectId)?.organizationName).toBe('');
      expect(await referenceRow(id)).toEqual(storedReference);
    } finally {
      await db('authorization_bundle_assignments').where({ tenant: world.sponsor, bundle_id: bundleId }).delete();
      await db('authorization_bundle_rules').where({ tenant: world.sponsor, bundle_id: bundleId }).delete();
      await db('authorization_bundles').where({ tenant: world.sponsor, bundle_id: bundleId }).update({ published_revision_id: null });
      await db('authorization_bundle_revisions').where({ tenant: world.sponsor, bundle_id: bundleId }).delete();
      await db('authorization_bundles').where({ tenant: world.sponsor, bundle_id: bundleId }).delete();
      await setRedactions([]);
    }
  });

  it('masks the assignee name in revision and customer-drift conflict snapshots when assignee is redacted', async () => {
    const id = collab.taskIds[12];
    const snapshot = await openTask(id);
    expect(snapshot.assignee?.name).toBeTruthy();
    const taskBefore = await taskRow(id);
    await setRedactions(['assignee']);
    try {
      const stale = await conflictOf(editCoManagedProjectTask(db, actor(), resource(id),
        { expectedRevision: snapshot.revision + 1, expectedTaskUpdatedAt: snapshot.taskUpdatedAt, patch: { task_name: 'Never written' } }, writeCoManagedSharedTask));
      expect(stale.reason).toBe('revision');
      expect(stale.snapshot?.revision).toBe(snapshot.revision);
      expect(stale.snapshot?.taskUpdatedAt).toBe(snapshot.taskUpdatedAt);
      expect(stale.snapshot?.assignee?.name ?? null).toBeNull();
      expect(stale.snapshot?.assignee?.kind).toBe('user');

      const drift = await conflictOf(editCoManagedProjectTask(db, actor(), resource(id),
        { expectedRevision: snapshot.revision, expectedTaskUpdatedAt: new Date(Date.parse(snapshot.taskUpdatedAt) + 1).toISOString(), patch: { task_name: 'Never written' } }, writeCoManagedSharedTask));
      expect(drift.reason).toBe('customer_drift');
      expect(drift.snapshot?.revision).toBe(snapshot.revision);
      expect(drift.snapshot?.taskUpdatedAt).toBe(snapshot.taskUpdatedAt);
      expect(drift.snapshot?.assignee?.name ?? null).toBeNull();
      expect(drift.snapshot?.assignee?.kind).toBe('user');

      const taskAfter = await taskRow(id);
      for (const column of ['task_name', 'due_date', 'project_status_mapping_id', 'updated_at']) expect(taskAfter[column]).toEqual(taskBefore[column]);
      expect((await referenceRow(id)).revision).toBe(snapshot.revision);
    } finally { await setRedactions([]); }
  });

  it('control: with no redactions snapshot, history and status options are served with the exact fixture values', async () => {
    // Own project: the suite runs shuffled, and other tests add project-level mappings to the collab project,
    // which would leak into this exact status-option list.
    const own = await seedL3cProject(db, world, 'Control project', ['control']);
    await shareProject(db, world, own.projectId, true);
    const id = own.taskIds[0];
    // The shared fixture seeds no status mappings, so give the project two (project-level) and put the task on the first.
    const [todo, doing] = [uuidv4(), uuidv4()];
    await db('project_status_mappings').insert([
      { tenant: world.customer, project_status_mapping_id: todo, project_id: own.projectId, status_id: world.statusId, custom_name: 'Control Todo', is_standard: false, display_order: 1, is_visible: true },
      { tenant: world.customer, project_status_mapping_id: doing, project_id: own.projectId, status_id: world.statusId, custom_name: 'Control Doing', is_standard: false, display_order: 2, is_visible: true },
    ]);
    await db('project_tasks').where({ tenant: world.customer, task_id: id }).update({ project_status_mapping_id: todo, due_date: new Date('2026-03-01T00:00:00.000Z') });
    await setRedactions([]);
    const snapshot = await openTask(id);
    const { name: assigneeName } = snapshot.assignee!;
    expect(assigneeName).toBeTruthy();
    expect(snapshot).toEqual({ revision: 1, isAssigned: true, assignedToMe: true, taskUpdatedAt: new Date((await taskRow(id)).updated_at).toISOString(),
      values: { task_name: 'control', project_status_mapping_id: todo, due_date: '2026-03-01T00:00:00.000Z' }, assignee: { kind: 'user', name: assigneeName } });
    expect(await listCoManagedProjectTaskStatusOptions(db, actor(), resource(id))).toEqual(expect.arrayContaining([
      { statusMappingId: todo, name: 'Control Todo' }, { statusMappingId: doing, name: 'Control Doing' }]));
    // openTask's assignment is the only history entry so far.
    const before = await listCoManagedProjectTaskHistory(db, actor(), resource(id));
    expect(before).toEqual([{ auditId: expect.any(String), at: expect.any(String), operation: 'co_managed_project_task_assignment', authorName: assigneeName,
      organizationName: expect.any(String), changes: { msp_assignee: { kind: 'user', name: assigneeName } } }]);

    await editCoManagedProjectTask(db, actor(), resource(id),
      { expectedRevision: 1, expectedTaskUpdatedAt: snapshot.taskUpdatedAt, patch: { task_name: 'control renamed' } }, writeCoManagedSharedTask);
    const history = await listCoManagedProjectTaskHistory(db, actor(), resource(id));
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ operation: 'co_managed_project_task_update', changes: { task_name: { from: 'control', to: 'control renamed' } } });
    expect(history[1]).toEqual(before[0]);
    expect((await getCoManagedProjectTaskSnapshot(db, actor(), resource(id))).values.task_name).toBe('control renamed');
  });

  it('serves the snapshot without task_name when only project_tasks.task_name is redacted', async () => {
    const id = collab.taskIds[9];
    const mapping = uuidv4();
    await db('project_status_mappings').insert({ tenant: world.customer, project_status_mapping_id: mapping, project_id: collab.projectId, status_id: world.statusId, custom_name: 'Field Todo', is_standard: false, display_order: 3, is_visible: true });
    await db('project_tasks').where({ tenant: world.customer, task_id: id }).update({ project_status_mapping_id: mapping, due_date: new Date('2026-04-01T00:00:00.000Z') });
    await openTask(id);
    await setRedactions(['project_tasks.task_name']);
    try {
      const served = await getCoManagedProjectTaskSnapshot(db, actor(), resource(id));
      expect(served.values.task_name ?? null).toBeNull();
      expect(served.values.project_status_mapping_id).toBe(mapping);
      expect(served.values.due_date).toBe('2026-04-01T00:00:00.000Z');
      expect(await listCoManagedProjectTaskStatusOptions(db, actor(), resource(id))).toContainEqual({ statusMappingId: mapping, name: 'Field Todo' });
      expect((await listCoManagedProjectTaskHistory(db, actor(), resource(id))).length).toBeGreaterThan(0);
    } finally { await setRedactions([]); }
  });

  it('serves snapshot, history and status options when only tasks.description is redacted', async () => {
    const id = collab.taskIds[10];
    const mapping = uuidv4();
    await db('project_status_mappings').insert({ tenant: world.customer, project_status_mapping_id: mapping, project_id: collab.projectId, status_id: world.statusId, custom_name: 'Desc Todo', is_standard: false, display_order: 4, is_visible: true });
    await db('project_tasks').where({ tenant: world.customer, task_id: id }).update({ project_status_mapping_id: mapping });
    await openTask(id);
    await setRedactions(['tasks.description']);
    try {
      const served = await getCoManagedProjectTaskSnapshot(db, actor(), resource(id));
      expect(served.values.task_name).toBe('redact-field-desc');
      expect(served.values.project_status_mapping_id).toBe(mapping);
      expect(await listCoManagedProjectTaskStatusOptions(db, actor(), resource(id))).toContainEqual({ statusMappingId: mapping, name: 'Desc Todo' });
      expect((await listCoManagedProjectTaskHistory(db, actor(), resource(id))).length).toBeGreaterThan(0);
    } finally { await setRedactions([]); }
  });
});
