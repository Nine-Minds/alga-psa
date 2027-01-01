/** The project task export on a real database: which tasks of which project, in hours, and nothing the reader may not see. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { captureExports, deliverExport, openExport, runExport, startExport, temporaryStorage } from '../../../../test-utils/recordsExportHarness';
import { grantUserPermissions } from '../../../../test-utils/rbacTestHelpers';
import { createClient, createTenant, createUser } from '../../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', provider: null as any }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  getConnection: async () => ref.knex,
  createTenantKnex: async (tenant?: string) => ({ knex: ref.knex, tenant: tenant ?? ref.tenant }),
}));
vi.mock('@alga-psa/db/admin', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db/admin')>(),
  getAdminConnection: async () => ref.knex,
}));
vi.mock('@alga-psa/storage/StorageProviderFactory', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => ref.provider },
}));

import {
  createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { getLatestRecordsExport } from '@alga-psa/jobs/lib/migrations/recordsExport/service';
import { projectTaskExport } from '@alga-psa/projects/lib/recordsExport/projectTaskExport';

const HEADERS = ['Task Name', 'Description', 'Phase', 'Status', 'Is Closed', 'Task Type', 'Priority', 'Assigned To', 'Assigned Team', 'Start Date', 'Due Date',
  'Estimated Hours', 'Actual Hours', 'Checklist Progress', 'Tags', 'Created At', 'Updated At'];

describe('project task export', () => {
  let db: Knex;
  let tenant: string;
  let userId: string;
  let storage: ReturnType<typeof temporaryStorage>;
  let sequence = 0;
  const id = { acme: '', globex: '', active: randomUUID(), todo: randomUUID(), done: randomUUID(), high: randomUUID(), team: randomUUID() };

  const createProject = async (clientId = id.acme) => {
    const project = { id: randomUUID(), planning: randomUUID(), build: randomUUID(), todo: randomUUID(), done: randomUUID() };
    sequence += 1;
    await db('projects').insert({
      tenant, project_id: project.id, project_name: `Project ${sequence}`, client_id: clientId, status: id.active,
      wbs_code: String(sequence), project_number: `PRJ-${sequence}`, is_inactive: false,
    });
    await db('project_phases').insert(([[project.planning, 'Planning'], [project.build, 'Build']] as const).map(([phase_id, phase_name], index) => ({
      tenant, phase_id, project_id: project.id, phase_name, status: 'pending', order_number: index + 1, wbs_code: `${sequence}.${index + 1}`,
    })));
    await db('project_status_mappings').insert([
      { tenant, project_status_mapping_id: project.todo, project_id: project.id, status_id: id.todo, display_order: 1, is_visible: true, is_standard: false },
      { tenant, project_status_mapping_id: project.done, project_id: project.id, status_id: id.done, custom_name: 'Shipped', display_order: 2, is_visible: true, is_standard: false },
    ]);
    return project;
  };
  const task = async (phase_id: string, values: Record<string, unknown> = {}) => {
    const task_id = randomUUID();
    await db('project_tasks').insert({ tenant, task_id, phase_id, task_name: 'Task', wbs_code: '1.1.1', task_type_key: 'task', ...values });
    return task_id;
  };
  const read = (params: Record<string, unknown>, user = userId) => openExport(db, projectTaskExport, { user_id: user, tenant }, params);
  const restrict = async (config: Record<string, unknown>) => {
    const reader = await createUser(db, tenant);
    await grantUserPermissions(db, tenant, reader, [{ resource: 'project', action: 'read' }]);
    const bundle = await createAuthorizationBundle(db, { tenant, name: `tasks-${randomUUID()}`, actorUserId: userId });
    await upsertBundleRule(db, {
      tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: 'project', action: 'read', templateKey: 'selected_clients',
      config: { selectedClientIds: [id.acme], ...config }, actorUserId: userId,
    });
    await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: userId });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: reader, actorUserId: userId });
    return reader;
  };

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
    ref.knex = db;
    tenant = await createTenant(db, `Task export ${randomUUID().slice(0, 8)}`);
    ref.tenant = tenant;
    storage = temporaryStorage();
    ref.provider = storage.provider;
    captureExports();
    userId = await createUser(db, tenant, { first_name: 'Ada', last_name: 'Admin' });
    await grantUserPermissions(db, tenant, userId, [{ resource: 'project', action: 'read' }, { resource: 'tag', action: 'read' }]);
    id.acme = await createClient(db, tenant, 'Acme');
    id.globex = await createClient(db, tenant, 'Globex');
    await db('statuses').insert([
      { tenant, status_id: id.active, name: 'Active', status_type: 'project', item_type: 'project', order_number: 1, is_closed: false },
      { tenant, status_id: id.todo, name: 'To Do', status_type: 'project_task', item_type: 'project_task', order_number: 1, is_closed: false },
      { tenant, status_id: id.done, name: 'Done', status_type: 'project_task', item_type: 'project_task', order_number: 2, is_closed: true },
    ]);
    await db('priorities').insert({ tenant, priority_id: id.high, priority_name: 'High', item_type: 'project_task', order_number: 1, color: '#808080', created_by: userId });
    await db('teams').insert({ tenant, team_id: id.team, team_name: 'Field team', manager_id: userId });
  }, 900_000);
  afterAll(async () => {
    await db?.destroy();
    storage?.remove();
  });

  it('writes every column as the task import reads it back, durations in hours', async () => {
    const project = await createProject();
    const full = await task(project.planning, {
      task_name: 'Gather "requirements"', description: 'Legacy text', project_status_mapping_id: project.done, priority_id: id.high, assigned_to: userId,
      assigned_team_id: id.team, estimated_hours: 960, actual_hours: 90, order_key: 'b', task_type_key: 'on_site_visit',
      start_date: new Date('2026-10-05T00:00:00Z'), due_date: new Date('2026-10-09T00:00:00Z'),
      created_at: new Date('2026-09-22T00:00:00Z'), updated_at: new Date('2026-09-23T00:00:00Z'),
    });
    await task(project.planning, { task_name: 'First', order_key: 'a', project_status_mapping_id: project.todo });
    await db('task_checklist_items').insert([true, true, false].map((completed, index) => ({
      tenant, checklist_item_id: randomUUID(), task_id: full, item_name: `Step ${index}`, completed, order_number: index,
    })));
    const tag_id = randomUUID();
    await db('tag_definitions').insert({ tenant, tag_id, tag_text: 'urgent', tagged_type: 'project_task' });
    await db('tag_mappings').insert({ tenant, mapping_id: randomUUID(), tag_id, tagged_id: full, tagged_type: 'project_task' });

    const { record, headers, rows } = await runExport(db, storage.basePath, {
      tenant, userId, source: 'project_tasks', params: { projectId: project.id, mode: 'phases', phaseIds: [project.planning, project.build] },
    });
    expect(record).toMatchObject({ state: 'completed', rowCounts: { project_tasks: 2 } });
    expect(record.artifacts[0].fileName).toMatch(/^project-tasks-export-PRJ-\d+-Project-\d+-\d{4}-\d\d-\d\d\.csv$/);
    expect(headers).toEqual(HEADERS);
    expect(rows.map((row) => row['Task Name'])).toEqual(['First', 'Gather "requirements"']);
    expect(rows[0]).toMatchObject({ Status: 'To Do', 'Is Closed': 'No', 'Estimated Hours': '', 'Checklist Progress': '', Tags: '', Priority: '' });
    expect(rows[1]).toEqual({
      'Task Name': 'Gather "requirements"', Description: 'Legacy text', Phase: 'Planning', Status: 'Shipped', 'Is Closed': 'Yes', 'Task Type': 'On Site Visit',
      Priority: 'High', 'Assigned To': 'Ada Admin', 'Assigned Team': 'Field team', 'Start Date': '2026-10-05T00:00:00.000Z', 'Due Date': '2026-10-09T00:00:00.000Z',
      'Estimated Hours': '16', 'Actual Hours': '1.5', 'Checklist Progress': '2/3', Tags: 'urgent',
      'Created At': '2026-09-22T00:00:00.000Z', 'Updated At': '2026-09-23T00:00:00.000Z',
    });
  });

  it('belongs to its project: the page of another one does not show it, and a refusal names it', async () => {
    const [first, second] = [await createProject(), await createProject()];
    const input = (project: typeof first) => ({ tenant, userId, source: 'project_tasks', params: { projectId: project.id, mode: 'phases', phaseIds: [project.build] } });
    const latest = (subjectId?: string) => getLatestRecordsExport(db, tenant, { user_id: userId, tenant, user_type: 'internal', roles: [] } as any, 'project_tasks', subjectId);
    const { project_name: name, project_number: number } = await db('projects').where({ tenant, project_id: first.id }).first();

    const exportJobId = await startExport(db, input(first));
    expect(await latest(first.id)).toMatchObject({ exportJobId, subjectId: first.id, state: 'queued' });
    expect([await latest(second.id), await latest()]).toEqual([null, null]);
    await expect(startExport(db, input(second))).rejects.toMatchObject({ code: 'already_running', exportJobId, subjectName: name });
    await expect(startExport(db, input(first))).rejects.toMatchObject({ code: 'already_running', subjectName: undefined });
    await deliverExport(exportJobId);
    await runExport(db, storage.basePath, input(second));
    expect((await latest(first.id))?.fileName).toContain(`-${number}-${name.replace(' ', '-')}-`);

    // A name the reader may not see is in neither the file name nor the row.
    const reader = await restrict({ redactedFields: ['project_name'] });
    const hidden = await runExport(db, storage.basePath, { ...input(first), userId: reader });
    expect(hidden.record).toMatchObject({ state: 'completed', request: { subject: { id: first.id, name: null } } });
    expect(hidden.record.artifacts[0].fileName).not.toContain(name.replace(' ', '-'));
  });

  it('keeps images of a description with their captions, from rich and from legacy text', async () => {
    const project = await createProject();
    const image = (url: string, caption: string, children: unknown[] = []) => ({ type: 'image', props: { url, caption }, children });
    const text = (value: string, children: unknown[] = []) => ({ type: 'paragraph', content: [{ type: 'text', text: value }], children });
    const single = JSON.stringify([image('/api/documents/view/image', 'A "screenshot", annotated')]);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ description: 'Stale projection', description_rich_text: single }, '![A "screenshot", annotated](/api/documents/view/image)'],
      [{ description: single }, '![A "screenshot", annotated](/api/documents/view/image)'],
      [{ description_rich_text: JSON.stringify([text('Before', [image('/one.png', 'One', [image('/two.png', 'Two')])]), text('After')]) },
        'Before\n![One](/one.png)\n![Two](/two.png)\nAfter'],
      [{ description: '![Saved](/saved.png)' }, '![Saved](/saved.png)'],
      [{ description: 'Legacy text' }, 'Legacy text'],
    ];
    for (const [index, [values]] of cases.entries()) await task(project.planning, { ...values, order_key: `a${index}` });
    const { rows } = await read({ projectId: project.id, mode: 'phases', phaseIds: [project.planning], fields: ['description'] });
    expect(rows).toEqual(cases.map(([, Description]) => ({ Description })));
  });

  it('keeps to the chosen phases, the ticked tasks and the project it names', async () => {
    const [project, other] = [await createProject(), await createProject()];
    await task(project.planning, { task_name: 'Planned' });
    const built = await task(project.build, { task_name: 'Built' });
    const foreign = await task(other.planning, { task_name: 'Foreign' });
    const names = async (params: Record<string, unknown>) =>
      (await read({ projectId: project.id, fields: ['task_name'], ...params })).rows.map((row) => row['Task Name']);
    expect(await names({ mode: 'phases', phaseIds: [project.build, other.planning] })).toEqual(['Built']);
    expect(await names({ mode: 'selected', taskIds: [built, foreign] })).toEqual(['Built']);
  });

  it('refuses a request that would export nothing or is not one', async () => {
    const projectId = randomUUID();
    for (const params of [
      {}, { projectId, mode: 'phases', phaseIds: [] }, { projectId, mode: 'selected', taskIds: ['x'] },
      { projectId: 'x', mode: 'phases', phaseIds: [randomUUID()] }, { projectId, mode: 'phases', phaseIds: [randomUUID()], fields: [] },
    ]) await expect(read(params)).rejects.toMatchObject({ recordsExportRefusal: 'INVALID' });
  });

  it('refuses a project the reader may not open, when it is started and when it runs', async () => {
    const project = await createProject(id.globex);
    const params = { projectId: project.id, mode: 'phases', phaseIds: [project.planning] };
    const reader = await restrict({});
    await expect(read(params, reader)).rejects.toMatchObject({ recordsExportRefusal: 'PERMISSION_DENIED' });
    await expect(startExport(db, { tenant, userId: reader, source: 'project_tasks', params })).rejects.toThrow();
    await expect(read({ ...params, projectId: randomUUID() })).rejects.toMatchObject({ recordsExportRefusal: 'PERMISSION_DENIED' });
    await expect(db.transaction((trx) => projectTaskExport.open({
      trx, knex: db, tenant, user: { user_id: reader, tenant, user_type: 'internal', roles: [] } as any, params: projectTaskExport.parseParams(params), format: 'csv',
    }))).rejects.toMatchObject({ recordsExportRefusal: 'PERMISSION_DENIED' });
  });

  it('leaves the fields blank that are hidden from the reader', async () => {
    const project = await createProject();
    await task(project.planning, { task_name: 'Secret', description: 'Secret', description_rich_text: 'Secret', estimated_hours: 960, assigned_team_id: id.team, priority_id: id.high });
    const reader = await restrict({ redactedFields: ['project_tasks.task_name', 'fields.project_tasks.description_rich_text', 'project_tasks.assigned_team_id', 'project_phases.phase_name'] });
    const [row] = (await read({ projectId: project.id, mode: 'phases', phaseIds: [project.planning] }, reader)).rows;
    expect(row).toMatchObject({ 'Task Name': '', Description: '', 'Assigned Team': '', Phase: '', 'Estimated Hours': '16', Priority: 'High' });
  });

  it('writes a project of more than 10,000 tasks whole', async () => {
    const project = await createProject();
    await db.raw(`
      INSERT INTO project_tasks (tenant, task_id, phase_id, task_name, wbs_code, project_status_mapping_id, order_key)
      SELECT ?::uuid, gen_random_uuid(), ?::uuid, 'Bulk ' || n, '1.1.' || n, ?::uuid, lpad(n::text, 6, '0') FROM generate_series(1, 10500) n`,
    [tenant, project.planning, project.todo]);
    const { record, rows } = await runExport(db, storage.basePath, {
      tenant, userId, source: 'project_tasks', params: { projectId: project.id, mode: 'phases', phaseIds: [project.planning] },
    });
    expect(record).toMatchObject({ state: 'completed', rowCounts: { project_tasks: 10500 } });
    expect([rows[0]['Task Name'], rows.at(-1)!['Task Name']]).toEqual(['Bulk 1', 'Bulk 10500']);
  }, 300_000);
});
