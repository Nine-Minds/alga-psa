/**
 * Project tasks CSV import as a job of the migration engine, on a real database with real roles and bundles: what a
 * row creates, what it refuses, what it never leaves behind, and whom it tells.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { captureJobs, runImport, useDirectDatabaseEndpoint } from '../../../../test-utils/recordsImportHarness';
import { grantUserPermissions, revokeTestRole } from '../../../../test-utils/rbacTestHelpers';
import { createClient, createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, events: [] as any[], onEvent: null as null | ((event: any) => Promise<void> | void), user: null as any }));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async (tenant?: string) => ({ knex: ref.knex, tenant })) };
});
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => {
  const capture = vi.fn(async (event: any) => { ref.events.push(event); await ref.onEvent?.(event); });
  return { ...(await importOriginal<any>()), publishEvent: capture, publishWorkflowEvent: capture, publishBuiltWorkflowPayload: capture };
});

// The dialog's reference data, read as the signed-in user it would be read for.
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.user.tenant }, ...args),
}));

import { parseCSV } from '@alga-psa/core';
import * as imports from '@alga-psa/jobs/lib/migrations/recordsImport/service';
import { getImportReferenceData } from '@alga-psa/projects/actions/phaseTaskImportActions';
import { parseProjectTaskImportOptions } from '@alga-psa/projects/lib/recordsImport/fields';
import { createProjectTaskRowImporter } from '@alga-psa/projects/lib/recordsImport/projectTaskRowImporter';
import { buildProjectTaskImportFile } from '@alga-psa/projects/lib/recordsImport/projectTaskImportFile';
import { validatePhaseTaskImportDataWithReferenceData } from '@alga-psa/projects/lib/recordsImport/projectTaskImportRows';
import type { ITaskImportRow } from '@alga-psa/types';

// RECORDS_IMPORT_MEASURE_ROWS=20000 makes the whole-file case the measurement in the plan folder.
const FILE_ROWS = Number(process.env.RECORDS_IMPORT_MEASURE_ROWS || 1000);

const REFUSED = 'common:recordsImport.rowNotPermitted';
const NO_CREATE = { phases: [] as string[], statuses: [] as string[] };
const PROJECTS = [{ resource: 'project', action: 'read' }, { resource: 'project', action: 'update' }];
const EVERYTHING = [...PROJECTS, { resource: 'tag', action: 'create' }, { resource: 'document', action: 'read' }];

describe('project tasks CSV import', () => {
  let db: Knex;
  let tenant: string;
  let adminId: string;
  let plainId: string;
  let restrictedId: string;
  let agentId: string;
  let otherAgentId: string;
  let formerAgentId: string;
  let projectStatusId: string;
  let sequence = 0;
  const ids = { alpha: '', charlie: '', todo: randomUUID(), doing: randomUUID(), blocked: randomUUID(), high: randomUUID() };

  interface TestProject { id: string; planning: string; ownSet: string; todo: string; doing: string; blocked: string }
  /** A project with two project-wide columns, a phase that uses them and a phase with a single column of its own. */
  const createProject = async (clientId = ids.alpha): Promise<TestProject> => {
    const project = { id: randomUUID(), planning: randomUUID(), ownSet: randomUUID(), todo: randomUUID(), doing: randomUUID(), blocked: randomUUID() };
    sequence += 1;
    await db('projects').insert({
      tenant, project_id: project.id, project_name: `Project ${sequence}`, client_id: clientId, status: projectStatusId,
      wbs_code: String(sequence), project_number: `PRJ-${sequence}`, is_inactive: false,
    });
    await db('project_phases').insert(([[project.planning, 'Planning'], [project.ownSet, 'Own set']] as const).map(([phase_id, phase_name], index) => ({
      tenant, phase_id, project_id: project.id, phase_name, status: 'pending', order_number: index + 1, wbs_code: `${sequence}.${index + 1}`,
    })));
    await db('project_status_mappings').insert(([
      [project.todo, ids.todo, null, 1], [project.doing, ids.doing, null, 2], [project.blocked, ids.blocked, project.ownSet, 1],
    ] as const).map(([project_status_mapping_id, status_id, phase_id, display_order]) => ({
      tenant, project_status_mapping_id, project_id: project.id, status_id, phase_id, display_order, is_visible: true, is_standard: false,
    })));
    return project;
  };

  const table = (name: string) => db(name).where({ tenant });
  const run = (projectId: string, rows: Array<Record<string, unknown>>, { userId = adminId, create = {}, ...options }: {
    userId?: string; create?: Partial<typeof NO_CREATE>; defaultStatusMappingId?: string; notifyAssignees?: unknown;
  } = {}) => runImport(db, {
    tenant, userId, recordType: 'project_tasks', rows,
    options: { projectId, defaultPhaseName: 'Unsorted', create: { ...NO_CREATE, ...create }, ...options },
  });
  const told = (result: Awaited<ReturnType<typeof run>>) => result.rows.map((row) => (row.outcome === 'created' ? 'created' : row.messageKey));
  const key = (name: string) => `features/projects:import.rows.${name}`;
  const phases = (projectId: string) => table('project_phases').where({ project_id: projectId }).orderBy('order_number');
  const tasks = (projectId: string) => db('project_tasks as t')
    .join('project_phases as ph', function () { this.on('ph.tenant', 't.tenant').andOn('ph.phase_id', 't.phase_id'); })
    .where({ 't.tenant': tenant, 'ph.project_id': projectId }).select('t.*', 'ph.phase_name');
  const task = async (projectId: string, name: string) => (await tasks(projectId)).find((row) => row.task_name === name);
  const columns = (projectId: string) => db('project_status_mappings as m')
    .join('statuses as s', function () { this.on('s.tenant', 'm.tenant').andOn('s.status_id', 'm.status_id'); })
    .where({ 'm.tenant': tenant, 'm.project_id': projectId }).orderBy('m.display_order').select('m.*', 's.name');
  /** What an import may add to besides the project's tasks. */
  const structure = async (projectId: string) => ({
    phases: (await phases(projectId)).map((phase) => phase.phase_name),
    columns: (await columns(projectId)).map((column) => [column.phase_id, column.name]),
    library: (await table('statuses').where({ status_type: 'project_task' }).orderBy('order_number')).map((status) => status.name),
  });
  const published = (type: string) => ref.events.filter((event) => event.eventType === type).map((event) => event.payload);

  beforeAll(async () => {
    db = await createTestDbConnection();
    useDirectDatabaseEndpoint();
    ref.knex = db;
    tenant = await createTenant(db, 'CSV project tasks');
    [adminId, plainId, restrictedId] = [await createUser(db, tenant), await createUser(db, tenant), await createUser(db, tenant)];
    agentId = await createUser(db, tenant, { first_name: 'Alice', last_name: 'Agent' });
    otherAgentId = await createUser(db, tenant, { first_name: 'Bob', last_name: 'Builder' });
    formerAgentId = await createUser(db, tenant, { first_name: 'Former', last_name: 'Agent', is_inactive: true });
    await grantUserPermissions(db, tenant, adminId, EVERYTHING);
    await grantUserPermissions(db, tenant, plainId, PROJECTS);
    await grantUserPermissions(db, tenant, restrictedId, EVERYTHING);
    ids.alpha = await createClient(db, tenant, 'Alpha');
    ids.charlie = await createClient(db, tenant, 'Charlie');
    projectStatusId = randomUUID();
    await db('statuses').insert([
      { tenant, status_id: projectStatusId, name: 'Active', status_type: 'project', item_type: 'project', order_number: 1, is_closed: false },
      ...([[ids.todo, 'To Do'], [ids.doing, 'Doing'], [ids.blocked, 'Blocked']] as const).map(([status_id, name], index) => ({
        tenant, status_id, name, status_type: 'project_task', item_type: 'project_task', order_number: index + 1, is_closed: false,
      })),
    ]);
    await db('priorities').insert({
      tenant, priority_id: ids.high, priority_name: 'High', item_type: 'project_task', order_number: 1, color: '#808080', created_by: adminId,
    });

    const bundle = await createAuthorizationBundle(db, { tenant, name: 'alpha only', actorUserId: adminId });
    for (const action of ['read', 'update']) {
      await upsertBundleRule(db, {
        tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: 'project', action,
        templateKey: 'selected_clients', config: { selectedClientIds: [ids.alpha] }, actorUserId: adminId,
      });
    }
    await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: adminId });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: restrictedId, actorUserId: adminId });
  }, 900_000);
  afterAll(async () => { await db?.destroy(); });
  beforeEach(() => { captureJobs(); ref.events.length = 0; ref.onEvent = null; });

  it('creates tasks in existing and new phases with everything the row says', async () => {
    const project = await createProject();
    const result = await run(project.id, [
      {
        task_name: ' Gather requirements ', description: 'Talk to them', phase: 'planning', status_mapping_id: project.doing, assigned_to: agentId,
        additional_agent_ids: [otherAgentId], estimated_hours: '1.5', start_date: '2030-01-10', due_date: '2030-01-31', priority_id: ids.high,
        task_type: 'bug', tags: ['Urgent', 'Client'],
      },
      { task_name: 'Build', phase: 'Development' },
      { task_name: 'Test', phase: 'DEVELOPMENT ' },
      { task_name: 'Loose end' },
    ], { create: { phases: ['Development', 'Unsorted'] } });

    expect(result.job.state).toBe('completed');
    expect(told(result)).toEqual(Array(4).fill('created'));
    const first = await task(project.id, 'Gather requirements');
    expect(result.rows[0]).toMatchObject({ recordId: first.task_id, warnings: [], messageKey: key('created') });
    expect(first).toMatchObject({
      phase_id: project.planning, project_status_mapping_id: project.doing, assigned_to: agentId, description: 'Talk to them',
      priority_id: ids.high, task_type_key: 'bug',
    });
    expect(Number(first.estimated_hours)).toBe(90);
    expect([first.start_date, first.due_date].map((date) => date.getFullYear())).toEqual([2030, 2030]);
    expect(await table('task_resources').where({ task_id: first.task_id })).toEqual([expect.objectContaining({ assigned_to: agentId, additional_user_id: otherAgentId })]);
    expect((await db('tag_mappings as m').join('tag_definitions as d', function () { this.on('d.tenant', 'm.tenant').andOn('d.tag_id', 'm.tag_id'); })
      .where({ 'm.tenant': tenant, 'm.tagged_id': first.task_id }).pluck('d.tag_text')).sort()).toEqual(['Client', 'Urgent']);

    const saved = await phases(project.id);
    expect(saved.map((phase) => phase.phase_name)).toEqual(['Planning', 'Own set', 'Development', 'Unsorted']);
    expect(new Set(saved.map((phase) => phase.wbs_code)).size).toBe(4);
    expect((await task(project.id, 'Test')).phase_name).toBe('Development');
    expect((await task(project.id, 'Loose end')).phase_name).toBe('Unsorted');
    const codes = (await tasks(project.id)).map((row) => row.wbs_code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('creates a new status once, for the project and inside a phase that has its own', async () => {
    const project = await createProject();
    const before = await structure(project.id);
    const create = { statuses: ['Review', 'to do'] };
    const rows = [
      { task_name: 'Project 1', phase: 'Planning', new_status: 'Review' },
      { task_name: 'Project 2', phase: 'Planning', new_status: ' REVIEW ' },
      { task_name: 'Known', phase: 'Planning', new_status: 'to do' },
      { task_name: 'Own 1', phase: 'Own set', new_status: 'Review' },
      { task_name: 'Own 2', phase: 'Own set', new_status: 'review' },
      // The tenant has this status, the phase does not show it yet.
      { task_name: 'Own 3', phase: 'Own set', new_status: 'To Do' },
    ];
    expect(told(await run(project.id, rows, { create }))).toEqual(Array(6).fill('created'));
    const after = await structure(project.id);
    expect(after).toEqual({
      phases: before.phases,
      columns: expect.arrayContaining([...before.columns, [null, 'Review'], [project.ownSet, 'Review'], [project.ownSet, 'To Do']]),
      library: [...before.library, 'Review'],
    });
    expect(after.columns).toHaveLength(before.columns.length + 3);
    const saved = await columns(project.id);
    const column = (name: string, phaseId: string | null) => saved.find((row) => row.name === name && row.phase_id === phaseId);
    expect(column('Review', null)).toMatchObject({ display_order: 3, is_visible: true });
    for (const [name, status, phaseId] of [
      ['Project 1', 'Review', null], ['Project 2', 'Review', null], ['Known', 'To Do', null],
      ['Own 1', 'Review', project.ownSet], ['Own 2', 'Review', project.ownSet], ['Own 3', 'To Do', project.ownSet],
    ] as const) {
      expect((await task(project.id, name)).project_status_mapping_id, name).toBe(column(status, phaseId).project_status_mapping_id);
    }

    // The same file again: the tasks once more, and no phase or status twice.
    expect(told(await run(project.id, rows, { create }))).toEqual(Array(6).fill('created'));
    expect(await tasks(project.id)).toHaveLength(12);
    expect(await structure(project.id)).toEqual(after);
  });

  it('gives a task without a status the chosen one in the default phase, and the first column elsewhere', async () => {
    const project = await createProject();
    expect(told(await run(project.id, [
      { task_name: 'Default phase' }, { task_name: 'Planning', phase: 'Planning' }, { task_name: 'Own', phase: 'Own set' },
    ], { create: { phases: ['Unsorted'] }, defaultStatusMappingId: project.doing }))).toEqual(Array(3).fill('created'));
    expect((await task(project.id, 'Default phase')).project_status_mapping_id).toBe(project.doing);
    expect((await task(project.id, 'Planning')).project_status_mapping_id).toBe(project.todo);
    expect((await task(project.id, 'Own')).project_status_mapping_id).toBe(project.blocked);
  });

  it('refuses each bad row for its own reason, imports the rows around them and announces only those', async () => {
    const [project, other] = [await createProject(), await createProject()];
    const before = await structure(project.id);
    const good = { phase: 'Planning' };
    const result = await run(project.id, [
      { ...good, task_name: 'First' },
      { ...good, task_name: ' ' },
      { ...good, task_name: 'x', status_mapping_id: other.todo },
      { ...good, task_name: 'x', status_mapping_id: project.blocked }, // a column of another phase
      { task_name: 'x', phase: 'Smuggled' },
      { ...good, task_name: 'x', new_status: 'Smuggled' },
      { ...good, task_name: 'x', assigned_to: formerAgentId },
      { ...good, task_name: 'x', assigned_to: randomUUID() },
      { ...good, task_name: 'x', priority_id: 'high' },
      { ...good, task_name: 'x', priority_id: randomUUID() },
      { ...good, task_name: 'x', description: `![photo](/api/documents/view/${randomUUID()})` },
      { ...good, task_name: 'Last', assigned_to: agentId, additional_agent_ids: [formerAgentId] },
    ], { notifyAssignees: true });
    expect(told(result)).toEqual([
      'created', key('nameMissing'), key('statusNotInPhase'), key('statusNotInPhase'), key('nameNotConfirmed'), key('nameNotConfirmed'),
      key('assigneeInvalid'), key('assigneeInvalid'), key('invalidValue'), key('referenceMissing'), key('imageUnavailable'), 'created',
    ]);
    expect(result.counts).toMatchObject({ planned: 12, created: 2, failed: 10 });
    expect(result.rows[11].warnings).toEqual([expect.objectContaining({ key: key('agentsNotAdded'), params: { agents: 1 } })]);
    expect(await structure(project.id)).toEqual(before);
    expect((await tasks(project.id)).map((row) => row.task_name).sort()).toEqual(['First', 'Last']);
    expect(published('PROJECT_TASK_CREATED').map((payload) => payload.title)).toEqual(['First', 'Last']);
    expect(published('PROJECT_TASK_ASSIGNED')).toHaveLength(1);
  });

  it('refuses every row of a project without statuses', async () => {
    const project = await createProject();
    await table('project_status_mappings').where({ project_id: project.id }).delete();
    expect(told(await run(project.id, [{ task_name: 'x', phase: 'Planning' }]))).toEqual([key('noStatuses')]);
  });

  it('refuses tags and images the user may not use, and saves no task without them', async () => {
    const project = await createProject();
    const image = randomUUID();
    await db('documents').insert({ tenant, document_id: image, document_name: 'photo.png', mime_type: 'image/png', user_id: adminId, created_by: adminId });
    expect(told(await run(project.id, [
      { task_name: 'Tagged', phase: 'Planning', tags: ['Never seen'] },
      { task_name: 'Pictured', phase: 'Planning', description: `![photo](/api/documents/view/${image})` },
      { task_name: 'Plain', phase: 'Planning' },
    ], { userId: plainId }))).toEqual(['common:recordsImport.tagsNotPermitted', key('imageNotPermitted'), 'created']);
    expect((await tasks(project.id)).map((row) => row.task_name)).toEqual(['Plain']);
  });

  it('leaves nothing behind from a row that fails after it created something', async () => {
    const project = await createProject();
    const before = await structure(project.id);
    const create = { phases: ['Ghost phase'], statuses: ['Ghost'] };
    // The assignee is only checked when the task itself is written.
    const ghost = { task_name: 'Ghost', phase: 'Ghost phase', new_status: 'Ghost', assigned_to: formerAgentId };
    expect(told(await run(project.id, [ghost], { create, notifyAssignees: true }))).toEqual([key('assigneeInvalid')]);
    expect(await structure(project.id)).toEqual(before);
    expect(ref.events).toEqual([]);

    expect(told(await run(project.id, [ghost, { ...ghost, task_name: 'After the ghost', assigned_to: agentId }], { create }))).toEqual([key('assigneeInvalid'), 'created']);
    expect(await structure(project.id)).toEqual({
      phases: [...before.phases, 'Ghost phase'], columns: expect.arrayContaining([[null, 'Ghost']]), library: [...before.library, 'Ghost'],
    });
    expect(await task(project.id, 'After the ghost')).toMatchObject({ phase_name: 'Ghost phase' });
  });

  it('creates one phase and one status when rows that need them are written at once', async () => {
    const project = await createProject();
    const before = await structure(project.id);
    const importer = createProjectTaskRowImporter(parseProjectTaskImportOptions({
      projectId: project.id, defaultPhaseName: 'Unsorted', create: { phases: ['Shared'], statuses: ['Shared'] },
    }));
    const user = { user_id: adminId, tenant, user_type: 'internal', roles: [] } as any;
    await Promise.all(Array.from({ length: 6 }, (_, index) => db.transaction((trx) => importer.importRow(
      { trx, tenant, user, existing: 'skip' } as any, { task_name: `Together ${index}`, phase: 'Shared', new_status: 'Shared' },
    ))));
    const after = await structure(project.id);
    expect(after.phases).toEqual([...before.phases, 'Shared']);
    expect(after.columns).toHaveLength(before.columns.length + 1);
    expect(after.library).toEqual([...before.library, 'Shared']);
    expect(await tasks(project.id)).toHaveLength(6);
  });

  describe('who is told', () => {
    const rows = [
      { task_name: 'Assigned', phase: 'Planning', assigned_to: '' }, { task_name: 'Unassigned', phase: 'Planning' },
    ];
    const assigned = () => rows.map((row) => ('assigned_to' in row ? { ...row, assigned_to: agentId } : row));

    it.each([['unticked', { notifyAssignees: false }, false], ['left out', {}, false], ['ticked', { notifyAssignees: true }, true]] as const)(
      'publishes every created task, and its assignment only on request (%s)', async (_label, options, tells) => {
        const project = await createProject();
        let missing = 0;
        ref.onEvent = async (event) => {
          if (event.payload.taskId && !await table('project_tasks').where({ task_id: event.payload.taskId }).first()) missing += 1;
        };
        expect(told(await run(project.id, assigned(), options))).toEqual(['created', 'created']);
        expect(missing, 'published before the commit').toBe(0);
        const saved = await task(project.id, 'Assigned');
        expect(published('PROJECT_TASK_CREATED').map((payload) => payload.title)).toEqual(['Assigned', 'Unassigned']);
        expect(published('PROJECT_TASK_CREATED')[0]).toMatchObject({ projectId: project.id, taskId: saved.task_id, status: 'To Do', createdByUserId: adminId });
        expect(published('PROJECT_TASK_ASSIGNED')).toEqual(tells
          ? [expect.objectContaining({ projectId: project.id, taskId: saved.task_id, assignedToId: agentId, assignedByUserId: adminId })]
          : []);
      });

    it('refuses to start with an answer that is neither yes nor no', async () => {
      const project = await createProject();
      await expect(run(project.id, assigned(), { notifyAssignees: 'false' })).rejects.toThrow();
      expect(await tasks(project.id)).toEqual([]);
      expect(ref.events).toEqual([]);
    });
  });

  it('takes the right to update projects, and does not ask for the right to create them', async () => {
    const project = await createProject();
    const creatorId = await createUser(db, tenant);
    await grantUserPermissions(db, tenant, creatorId, [{ resource: 'project', action: 'read' }, { resource: 'project', action: 'create' }]);
    await expect(run(project.id, [{ task_name: 'x', phase: 'Planning' }], { userId: creatorId })).rejects.toThrow(/[Pp]ermission/);
    expect(await tasks(project.id)).toEqual([]);
    expect(told(await run(project.id, [{ task_name: 'Allowed', phase: 'Planning' }], { userId: plainId }))).toEqual(['created']);
  });

  it('gives a limited user one answer for a hidden and a missing project', async () => {
    const [visible, hidden] = [await createProject(), await createProject(ids.charlie)];
    const before = await structure(hidden.id);
    const rows = [{ task_name: 'x', phase: 'New phase', new_status: 'New status' }];
    const options = { userId: restrictedId, create: { phases: ['New phase'], statuses: ['New status'] } };
    const [refused, missing] = [await run(hidden.id, rows, options), await run(randomUUID(), rows, options)];
    expect(told(refused)).toEqual([REFUSED]);
    expect(refused.rows.map(({ outcome, message, messageKey, messageParams }) => ({ outcome, message, messageKey, messageParams })))
      .toEqual(missing.rows.map(({ outcome, message, messageKey, messageParams }) => ({ outcome, message, messageKey, messageParams })));
    expect(refused.counts).toEqual(missing.counts);
    expect(await structure(hidden.id)).toEqual(before);

    const { migrationJobId, ...allowed } = await run(visible.id, [{ task_name: 'Mine', phase: 'Planning' }], { userId: restrictedId });
    expect(told(allowed as any)).toEqual(['created']);

    // The results name a task only while the user may see its project.
    const user = { user_id: restrictedId, tenant, user_type: 'internal', roles: [] } as any;
    const page = { page: 1, pageSize: 10, onlyProblems: false };
    expect((await imports.getRecordsImportResults(db, tenant, user, migrationJobId, page)).rows).toMatchObject([{ name: 'Mine', detail: 'Planning' }]);
    await table('projects').where({ project_id: visible.id }).update({ client_id: ids.charlie });
    await table('project_tasks').where({ task_id: allowed.rows[0].recordId }).update({ task_name: 'Secret' });
    expect((await imports.getRecordsImportResults(db, tenant, user, migrationJobId, page)).rows).toMatchObject([{ name: null, detail: null, recordId: null }]);
  });

  it('refuses the rows that follow once the project moves out of the user\'s sight', async () => {
    const project = await createProject();
    ref.onEvent = async () => { await table('projects').where({ project_id: project.id }).update({ client_id: ids.charlie }); };
    const result = await run(project.id, Array.from({ length: 5 }, (_, index) => ({ task_name: `Moved ${index}`, phase: 'Planning' })), { userId: restrictedId });
    // The event follows the commit without holding up the next row, so that one may still have been under way.
    const answers = told(result);
    expect(answers[0]).toBe('created');
    expect(answers.at(-1)).toBe(REFUSED);
    expect(await tasks(project.id)).toHaveLength(answers.filter((answer) => answer === 'created').length);
  });

  it('stops when the user loses the right to update projects, and keeps what was saved', async () => {
    const project = await createProject();
    const userId = await createUser(db, tenant);
    const role = await grantUserPermissions(db, tenant, userId, PROJECTS);
    let revoked: Promise<void> | undefined;
    ref.onEvent = () => { revoked ??= revokeTestRole(db, tenant, role); };
    const result = await run(project.id, Array.from({ length: 40 }, (_, index) => ({ task_name: `Revoked ${index}`, phase: 'Planning' })), { userId });
    await revoked;
    expect(result.job).toMatchObject({ state: 'failed', failure_code: 'permission_denied' });
    expect(result.counts!.created).toBeGreaterThan(0);
    expect(result.counts!.created + result.counts!.failed).toBe(25);
    expect(await tasks(project.id)).toHaveLength(result.counts!.created);
  });

  it('ends with the counts of the file, from the user\'s CSV to the database', async () => {
    const project = await createProject();
    // Of every 1,000 rows one has no task name and stays in the preview, and one names somebody who is not found.
    const lines = Array.from({ length: FILE_ROWS }, (_, index) => [
      index % 1000 === 998 ? '' : `Bulk ${index}`, index % 10 === 0 ? 'Planning' : `Bulk phase ${index % 10}`,
      index % 1000 === 999 ? 'Nobody Known' : index % 2 ? 'Alice Agent' : '', ['To Do', 'Bulk status', ''][index % 3], '2', '2030-01-31', 'High', 'bulk',
    ].join(','));
    const [headers, ...cells] = parseCSV(
      `task_name,phase_name,assigned_to,status,estimated_hours,due_date,priority,tags\n${lines.join('\n')}\n`,
    ) as string[][];
    const source = cells.map((row, line) => ({
      ...Object.fromEntries(headers.map((header, index) => [header, row[index]])), csvRowNumber: line + 2,
    })) as unknown as ITaskImportRow[];
    ref.user = { user_id: adminId, tenant, user_type: 'internal', roles: [] };
    const reference = await getImportReferenceData(project.id);
    const checked = validatePhaseTaskImportDataWithReferenceData(source, reference);
    const special = Math.floor(FILE_ROWS / 1000);
    expect(checked.unmatchedAgents).toEqual(special ? ['Nobody Known'] : []);
    const { rows, create, assignedTaskCount, assigneeCount } = buildProjectTaskImportFile(
      checked.validationResults.filter((row) => row.isValid).map((row) => row.data), reference,
      [{ originalAgentName: 'Nobody Known', action: 'skip' }],
      checked.unmatchedStatuses.map(({ phaseName, statusName }) => ({ phaseName, originalStatusName: statusName, action: 'create' as const })),
      'Unsorted',
    );
    expect(create).toEqual({ phases: Array.from({ length: 9 }, (_, index) => `Bulk phase ${index + 1}`), statuses: ['Bulk status'] });
    expect({ assignedTaskCount, assigneeCount }).toEqual({ assignedTaskCount: FILE_ROWS / 2 - special, assigneeCount: 1 });

    const started = Date.now();
    const result = await run(project.id, rows, { create });
    const seconds = Math.round((Date.now() - started) / 1000);
    const created = FILE_ROWS - special;
    if (process.env.RECORDS_IMPORT_MEASURE_ROWS) process.stderr.write(`RECORDS_IMPORT_MEASUREMENT ${JSON.stringify({ rows: FILE_ROWS, seconds, ...result.counts })}\n`);
    expect(result.counts).toEqual({ planned: created, created, updated: 0, skipped: 0, failed: 0 });
    const saved = await tasks(project.id);
    expect(new Set(saved.map((row) => row.task_name)).size).toBe(created);
    expect(new Set(saved.map((row) => row.wbs_code)).size).toBe(created);
    expect(saved.filter((row) => row.assigned_to === agentId)).toHaveLength(assignedTaskCount);
    expect(await phases(project.id)).toHaveLength(11);
    expect((await columns(project.id)).filter((column) => column.name === 'Bulk status')).toHaveLength(1);
    expect(published('PROJECT_TASK_CREATED')).toHaveLength(created);
    expect(published('PROJECT_TASK_ASSIGNED')).toHaveLength(0);
  }, FILE_ROWS > 1000 ? 7_200_000 : 180_000);
});
