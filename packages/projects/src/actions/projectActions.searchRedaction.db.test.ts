/**
 * Search matching runs against PostgreSQL's text search operators and a real app_search_index.
 * Run from the repository root: node scripts/run-workspace-db-tests.mjs ../packages/projects/src/actions/projectActions.searchRedaction.db.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { resetCoManagedWorkspaceCache } from '@alga-psa/co-managed/coManagedWorkspace';

const testState = vi.hoisted(() => ({
  trx: null as any,
  tenant: '',
  user: { user_id: '', user_type: 'internal', roles: [] as unknown[] } as Record<string, unknown>,
  decisions: new Map<string, { allowed: boolean; redactedFields: string[]; governed?: boolean }>(),
  canReadTask: true,
  serveCoManaged: false,
  trackedSession: false,
  assertCurrent: vi.fn(),
}));

vi.mock('@alga-psa/db', async () => ({
  ...(await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db')),
  createTenantKnex: vi.fn(async () => ({ knex: testState.trx })),
  withTransaction: vi.fn(async (_db: unknown, callback: (trx: Knex.Transaction) => Promise<unknown>) => testState.trx.transaction(callback)),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) => fn(testState.user, { tenant: testState.tenant }, ...args),
  withOptionalAuth: (fn: any) => (...args: unknown[]) => fn(testState.user, { tenant: testState.tenant }, ...args),
  getSession: async () => testState.trackedSession ? {
    session_id: 'test-session',
    user: { id: testState.user.user_id, tenant: testState.tenant, user_type: 'internal' },
  } : null,
  getApiKeyUserOverride: () => null,
}));
vi.mock('@alga-psa/co-managed/nativeTaskCommentAccess', () => ({
  admitCoManagedNativeTaskCommentAccess: async (_trx: unknown, _actor: unknown, { taskIds }: { taskIds: string[] }) =>
    ({ taskIds, assertCurrent: testState.assertCurrent }),
}));
vi.mock('@alga-psa/core/capability', async (original) => {
  const capability = await original<typeof import('@alga-psa/core/capability')>();
  return {
    ...capability,
    serves: async (...args: Parameters<typeof capability.serves>) =>
      args[0] === 'co-managed' ? { served: testState.serveCoManaged } : capability.serves(...args),
  };
});
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async (_user, resource, action) =>
  resource !== 'project_task' || action !== 'read' || testState.canReadTask) }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', async (original) => ({
  ...await original<typeof import('@alga-psa/authorization/projectReadAuthorization')>(),
  createProjectActionDecider: async () => async (project: { project_id?: string }) => testState.decisions.get(project.project_id ?? '') ?? { allowed: true, redactedFields: [] },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn(async () => undefined) }));

import { CoManagedSharedWorkError } from '@alga-psa/co-managed/sharedWorkIdentity';
import { getTaskComments } from './projectTaskCommentActions';
import { authorizeProjectIds, authorizeProjectIdsWithRedactions, searchProjectListIds } from './projectActions';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../../../inventory/src/test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();
let knex: Knex;
let tenant: string;
let userId: string;
let clientId: string;
let statusId: string;

beforeAll(async () => {
  knex = knexLib({ client: 'pg', connection: databaseConnection, pool: { min: 1, max: 4 } });
  tenant = await createInventoryTestTenant(knex);
  testState.tenant = tenant;
  userId = (await knex('users').where({ tenant }).first()).user_id;
  clientId = (await knex('clients').where({ tenant }).first()).client_id;
  statusId = (await knex('statuses').where({ tenant }).first()).status_id;
});

afterAll(async () => { await knex?.destroy(); });

beforeEach(async () => {
  testState.trx = await knex.transaction();
  testState.user = { user_id: userId, user_type: 'internal', roles: [] };
  testState.decisions.clear();
  testState.canReadTask = true;
  testState.serveCoManaged = false;
  testState.trackedSession = false;
  testState.assertCurrent.mockReset();
});

afterEach(async () => {
  if (testState.trx) await testState.trx.rollback();
  testState.trx = null;
  resetCoManagedWorkspaceCache();
});

const makeProject = async (name: string, number: string) => {
  const projectId = randomUUID();
  await testState.trx('projects').insert({
    tenant, project_id: projectId, project_name: name, client_id: clientId, status: statusId,
    wbs_code: projectId.slice(0, 8), project_number: number,
  });
  return projectId;
};

const addIndexEntry = async (entry: {
  type: string; id: string; parentId: string | null; title: string; subtitle?: string | null; body?: string | null; metadata?: object;
}) => {
  const text = [entry.title, entry.subtitle, entry.body].filter(Boolean).join(' ');
  await testState.trx('app_search_index').insert({
    tenant, object_type: entry.type, object_id: entry.id, parent_type: entry.type === 'project_task_comment' ? 'project_task' : entry.type === 'project' ? null : 'project',
    parent_id: entry.parentId, title: entry.title, subtitle: entry.subtitle ?? null, body: entry.body ?? null,
    url: '/msp/projects/' + (entry.parentId ?? entry.id), metadata: entry.metadata ?? {},
    visible_to_user_ids: [], visible_to_roles: [], is_internal_only: false, is_private: false,
    client_scope_id: clientId, required_permission: 'project:read', search_vector: knex.raw("to_tsvector('english', ?)", [text]),
    source_updated_at: new Date(),
  });
};

async function addTaskComment(taskId: string, title: string, subtitle: string, body: string, audience = 'requester') {
  const commentId = randomUUID();
  const threadId = randomUUID();
  const isInternal = audience !== 'requester';
  await testState.trx('comment_threads').insert({
    tenant, thread_id: threadId, project_task_id: taskId, root_comment_id: commentId,
    collaboration_audience: audience, is_internal: isInternal,
  });
  await testState.trx('project_task_comments').insert({
    tenant, task_comment_id: commentId, task_id: taskId, thread_id: threadId, user_id: userId,
    note: body, markdown_content: body, author_type: 'internal',
  });
  await addIndexEntry({ type: 'project_task_comment', id: commentId, parentId: taskId, title, subtitle, body });
  return { commentId, threadId };
}

describe('project list search respects effective redacted fields', () => {
  it.each([
    ['IDs only', authorizeProjectIds, false],
    ['IDs with redactions', authorizeProjectIdsWithRedactions, true],
  ] as const)('returns only visible project identities for %s', async (_label, authorize, includeRedactions) => {
    const hiddenIdentity = await makeProject('Identity withheld', 'PRJ-9201');
    const hiddenResource = await makeProject('Resource withheld', 'PRJ-9202');
    const hiddenDescription = await makeProject('Description withheld', 'PRJ-9203');
    const unrestricted = await makeProject('Unrestricted', 'PRJ-9204');
    const denied = await makeProject('Denied', 'PRJ-9205');
    testState.decisions.set(hiddenIdentity, { allowed: true, redactedFields: ['project_id'] });
    testState.decisions.set(hiddenResource, { allowed: true, redactedFields: ['fields.projects.*'] });
    testState.decisions.set(hiddenDescription, { allowed: true, redactedFields: ['fields.description'] });
    testState.decisions.set(denied, { allowed: false, redactedFields: [] });

    expect(await authorize([hiddenIdentity, hiddenDescription, denied, hiddenResource, unrestricted, hiddenDescription]))
      .toEqual(includeRedactions
        ? [
            { projectId: hiddenDescription, redactedFields: ['fields.description'] },
            { projectId: unrestricted, redactedFields: [] },
          ]
        : [hiddenDescription, unrestricted]);
  });

  it.each(['project_id', 'fields.projects.*', 'fields.project_number'])('omits projects without a readable identity from search (%s)', async (field) => {
    const title = 'Semaphore calibration';
    const hidden = await makeProject(title, 'PRJ-9206');
    const unrestricted = await makeProject(title, 'PRJ-9207');
    await addIndexEntry({ type: 'project', id: hidden, parentId: null, title });
    await addIndexEntry({ type: 'project', id: unrestricted, parentId: null, title });
    testState.decisions.set(hidden, { allowed: true, redactedFields: [field] });

    expect(await searchProjectListIds(title)).toEqual([unrestricted]);
  });

  it.each([
    ['fields.description', 'Sandstone memorandum'],
    ['fields.client_name', 'Inventory customer'],
  ])('matches only visible search fields (%s)', async (field, query) => {
    const title = 'Calibration schedule';
    const description = 'Sandstone memorandum';
    const projectId = await makeProject(title, 'PRJ-9208');
    await testState.trx('projects').where({ tenant, project_id: projectId }).update({ description });
    await addIndexEntry({
      type: 'project', id: projectId, parentId: null, title, body: description,
      subtitle: 'Inventory customer | PRJ-9208', metadata: { identifier: 'PRJ-9208' },
    });

    expect(await searchProjectListIds(query)).toEqual([projectId]);

    testState.decisions.set(projectId, { allowed: true, redactedFields: [field] });

    expect(await searchProjectListIds(query)).toEqual([]);
    expect(await searchProjectListIds(title)).toEqual([projectId]);
    expect(await searchProjectListIds('PRJ-9208')).toEqual([projectId]);
  });

  it('does not return a project for its hidden name or fragment copied into project, phase, task, or comment entries', async () => {
    const name = 'Project Nacre-9162 Lantern';
    const projectId = await makeProject(name, 'PRJ-9162');
    const phaseId = randomUUID();
    const taskId = randomUUID();
    await testState.trx('project_phases').insert({
      tenant, phase_id: phaseId, project_id: projectId, phase_name: 'Planning milestone', status: 'open',
      order_number: 1, wbs_code: 'phase-1',
    });
    await testState.trx('project_tasks').insert({ tenant, task_id: taskId, phase_id: phaseId, task_name: 'Review shipment', description: 'Needlewood visible task notes', wbs_code: 'task-1' });
    await addIndexEntry({ type: 'project', id: projectId, parentId: null, title: name, body: `Notes for ${name}`, metadata: { identifier: 'Nacre-9162' } });
    await addIndexEntry({ type: 'project_phase', id: phaseId, parentId: projectId, title: `Planning for ${name}`, subtitle: name });
    await addIndexEntry({ type: 'project_task', id: taskId, parentId: projectId, title: `Review ${name}`, subtitle: name, body: 'Needlewood visible task notes' });
    await addIndexEntry({ type: 'project_task_comment', id: randomUUID(), parentId: taskId, title: `Review ${name}`, subtitle: name, body: 'Comment about the shipment' });
    testState.decisions.set(projectId, { allowed: true, redactedFields: ['projects.project_name'] });

    expect(await searchProjectListIds(name)).not.toContain(projectId);
    expect(await searchProjectListIds('Nacre-9162')).not.toContain(projectId);
    expect(await searchProjectListIds('PRJ-9162')).toContain(projectId);
    expect(await searchProjectListIds('Needlewood')).toContain(projectId);
  });

  it('does not match stale indexed names after a rename, redacted descriptions, or content hidden by a comment mask', async () => {
    const renamedId = await makeProject('Current Alder Portfolio', 'PRJ-9170');
    const descriptionHiddenId = await makeProject('Visible description project', 'PRJ-9171');
    await testState.trx('projects').where({ tenant, project_id: descriptionHiddenId }).update({ description: 'HarborVault description source' });
    const taskId = randomUUID();
    const phaseId = randomUUID();
    await testState.trx('project_phases').insert({ tenant, phase_id: phaseId, project_id: renamedId, phase_name: 'Current phase', status: 'open', order_number: 1, wbs_code: 'phase-2' });
    await testState.trx('project_tasks').insert({ tenant, task_id: taskId, phase_id: phaseId, task_name: 'Current task', wbs_code: 'task-2' });
    await addIndexEntry({ type: 'project', id: renamedId, parentId: null, title: 'Project Nacre-9162 Lantern', body: 'Old Nacre-9162 notes' });
    await addIndexEntry({ type: 'project_phase', id: phaseId, parentId: renamedId, title: 'Old phase Project Nacre-9162 Lantern', subtitle: 'Project Nacre-9162 Lantern' });
    await addIndexEntry({ type: 'project_task', id: taskId, parentId: renamedId, title: 'Old task Project Nacre-9162 Lantern', subtitle: 'Project Nacre-9162 Lantern' });
    await addIndexEntry({ type: 'project', id: descriptionHiddenId, parentId: null, title: 'Visible description project', body: 'HarborVault description source' });
    await addIndexEntry({ type: 'project_task_comment', id: randomUUID(), parentId: taskId, title: 'Current task', body: 'CommentVault inaccessible comment text' });
    testState.decisions.set(renamedId, { allowed: true, redactedFields: ['project_name', 'project_task_comments.body'] });
    testState.decisions.set(descriptionHiddenId, { allowed: true, redactedFields: ['projects.description'] });

    expect(await searchProjectListIds('Project Nacre-9162 Lantern')).not.toContain(renamedId);
    expect(await searchProjectListIds('Nacre-9162')).not.toContain(renamedId);
    expect(await searchProjectListIds('HarborVault')).not.toContain(descriptionHiddenId);
    expect(await searchProjectListIds('CommentVault')).not.toContain(renamedId);
    expect(await searchProjectListIds('Alder')).not.toContain(renamedId);
  });

  it.each([
    'PublicMatter -SECRET -CompletelyAbsentWord',
    'PublicMatter(-SECRET)(-CompletelyAbsentWord)',
    'PublicMatter(-"SECRET")(-"CompletelyAbsentWord")',
    '(-SECRET)(-CompletelyAbsentWord)',
  ])('keeps hidden descriptions from affecting exclusion membership: %s', async (query) => {
    const projectId = await makeProject('PublicMatter', 'PRJ-9172');
    await testState.trx('projects').where({ tenant, project_id: projectId }).update({ description: 'HarborVault' });
    await addIndexEntry({ type: 'project', id: projectId, parentId: null, title: 'PublicMatter', body: 'HarborVault' });
    testState.decisions.set(projectId, { allowed: true, redactedFields: ['projects.description'] });

    const withoutHiddenExclusion = await searchProjectListIds(query.replace('SECRET', 'DifferentVault'));
    const withHiddenExclusion = await searchProjectListIds(query.replace('SECRET', 'HarborVault'));
    expect(withoutHiddenExclusion).toContain(projectId);
    expect(withHiddenExclusion).toEqual(withoutHiddenExclusion);

    await testState.trx('projects').where({ tenant, project_id: projectId }).update({ description: 'DifferentVault' });
    await testState.trx('app_search_index').where({ tenant, object_type: 'project', object_id: projectId }).update({
      body: 'DifferentVault',
      search_vector: knex.raw("to_tsvector('english', ?)", ['PublicMatter DifferentVault']),
    });
    expect(await searchProjectListIds(query.replace('SECRET', 'HarborVault'))).toEqual(withHiddenExclusion);
  });

  it('still applies parenthesized exclusions to visible descriptions', async () => {
    const projectId = await makeProject('PublicMatter', 'PRJ-9174');
    await testState.trx('projects').where({ tenant, project_id: projectId }).update({ description: 'HarborVault' });
    await addIndexEntry({ type: 'project', id: projectId, parentId: null, title: 'PublicMatter', body: 'HarborVault' });

    expect(await searchProjectListIds('PublicMatter(-DifferentVault)(-CompletelyAbsentWord)')).toContain(projectId);
    expect(await searchProjectListIds('PublicMatter(-HarborVault)(-CompletelyAbsentWord)')).not.toContain(projectId);
  });

  it('uses each project decision for quoted phrases and exclusions within the same search', async () => {
    const title = 'Marigold Launch';
    const description = 'HarborVault';
    const masked = await makeProject(title, 'PRJ-9181');
    const unmasked = await makeProject(title, 'PRJ-9182');
    const denied = await makeProject(title, 'PRJ-9183');
    const reversed = await makeProject('Launch Marigold', 'PRJ-9184');
    await testState.trx('projects').where({ tenant }).whereIn('project_id', [masked, unmasked, denied, reversed])
      .update({ description });
    for (const id of [masked, unmasked, denied]) {
      await addIndexEntry({ type: 'project', id, parentId: null, title, body: description });
    }
    await addIndexEntry({ type: 'project', id: reversed, parentId: null, title: 'Launch Marigold', body: description });
    testState.decisions.set(masked, { allowed: true, redactedFields: ['projects.description'] });
    testState.decisions.set(denied, { allowed: false, redactedFields: [] });

    expect(new Set(await searchProjectListIds('"marigold launch"'))).toEqual(new Set([masked, unmasked]));
    expect(new Set(await searchProjectListIds('HarborVault'))).toEqual(new Set([unmasked, reversed]));
    expect(await searchProjectListIds('"marigold launch" -HarborVault')).toEqual([masked]);
    expect(await searchProjectListIds('-HarborVault')).toEqual([masked]);
  });

  it('matches visible phrases across a hidden subtitle independently of the indexed subtitle', async () => {
    const subtitle = 'Private Initiative';
    const projectId = await makeProject(subtitle, 'PRJ-9175');
    const phaseId = randomUUID();
    const taskId = randomUUID();
    await testState.trx('project_phases').insert({
      tenant, phase_id: phaseId, project_id: projectId, phase_name: 'Planning', status: 'open',
      order_number: 1, wbs_code: 'phrase-phase',
    });
    await testState.trx('project_tasks').insert({
      tenant, task_id: taskId, phase_id: phaseId, task_name: 'Hydraulic', description: 'Engine',
      wbs_code: 'phrase-task',
    });
    await addIndexEntry({ type: 'project_task', id: taskId, parentId: projectId, title: 'Hydraulic', subtitle, body: 'Engine' });

    const query = '"hydraulic engine" OR unrelatednonmatchingalternative';
    expect(await searchProjectListIds(query)).not.toContain(projectId);
    testState.decisions.set(projectId, { allowed: true, redactedFields: ['projects.project_name'] });
    expect(await searchProjectListIds(query)).toContain(projectId);
  });

  it('masks indexed child fields and child-resource wildcards before search matching', async () => {
    const projectId = await makeProject('Visible child search parent', 'PRJ-9173');
    const phaseId = randomUUID();
    const taskId = randomUUID();
    await testState.trx('project_phases').insert({
      tenant, phase_id: phaseId, project_id: projectId, phase_name: 'MoonGalleon',
      description: 'IodineCanister', status: 'open', order_number: 1, wbs_code: 'phase-private',
    });
    await testState.trx('project_tasks').insert({
      tenant, task_id: taskId, phase_id: phaseId, task_name: 'CobaltNightingale',
      description: 'ZitherMonolith', wbs_code: 'task-private',
    });
    await addIndexEntry({ type: 'project', id: projectId, parentId: null, title: 'Visible child search parent' });
    await addIndexEntry({ type: 'project_phase', id: phaseId, parentId: projectId, title: 'MoonGalleon', subtitle: 'Visible child search parent', body: 'IodineCanister' });
    await addIndexEntry({ type: 'project_task', id: taskId, parentId: projectId, title: 'CobaltNightingale', subtitle: 'Visible child search parent', body: 'ZitherMonolith' });
    await addTaskComment(taskId, 'CobaltNightingale', 'Visible child search parent', 'MarzipanTelescope');

    expect(await searchProjectListIds('IodineCanister')).toContain(projectId);
    expect(await searchProjectListIds('ZitherMonolith')).toContain(projectId);
    const redactionCases = [
      ['project_phases.phase_name', 'MoonGalleon'],
      ['project_phases.description', 'IodineCanister'],
      ['project_tasks.task_name', 'CobaltNightingale'],
      ['project_tasks.description', 'ZitherMonolith'],
      ['project_task_comments.body', 'MarzipanTelescope'],
      ['project_phases.*', 'IodineCanister'],
      ['project_phases', 'MoonGalleon'],
      ['project_phases', 'IodineCanister'],
      ['project_phases.phase_id', 'IodineCanister'],
      ['project_tasks.*', 'ZitherMonolith'],
      ['project_tasks', 'CobaltNightingale'],
      ['project_tasks', 'ZitherMonolith'],
      ['project_tasks.task_id', 'ZitherMonolith'],
      ['project_task_comments.*', 'MarzipanTelescope'],
    ] as const;

    for (const [redactedField, query] of redactionCases) {
      testState.decisions.set(projectId, { allowed: true, redactedFields: [redactedField] });
      expect(await searchProjectListIds(query), `redaction ${redactedField} must hide ${query}`).not.toContain(projectId);
    }
    testState.decisions.set(projectId, { allowed: true, redactedFields: ['project_tasks'] });
    expect(await searchProjectListIds('IodineCanister')).toContain(projectId);
    testState.decisions.set(projectId, { allowed: true, redactedFields: ['project_phases'] });
    expect(await searchProjectListIds('ZitherMonolith')).toContain(projectId);
  });

  it.each([
    { scenario: 'unrestricted project', fields: [], allowed: true, found: true },
    { scenario: 'unrelated phase description mask', fields: ['project_phases.description'], allowed: true, found: true },
    { scenario: 'unrelated checklist description mask', fields: ['task_checklist_items.description'], allowed: true, found: true },
    { scenario: 'hidden comment author', fields: ['project_task_comments.user_id'], allowed: true, found: false },
    { scenario: 'hidden thread audience', fields: ['comment_threads.collaboration_audience'], allowed: true, found: false },
    { scenario: 'hidden reactions', fields: ['project_task_comment_reactions'], allowed: true, found: false },
    { scenario: 'hidden comment relation', fields: ['project_task_comments'], allowed: true, found: false },
    { scenario: 'hidden indexed comment body', fields: ['project_task_comments.body'], allowed: true, found: false },
    { scenario: 'hidden markdown content', fields: ['project_task_comments.markdown_content'], allowed: true, found: false },
    { scenario: 'hidden legacy note', fields: ['project_task_comments.note'], allowed: true, found: false },
    { scenario: 'hidden parent task', fields: ['project_tasks'], allowed: true, found: false },
    { scenario: 'hidden parent task identifier', fields: ['project_tasks.task_id'], allowed: true, found: false },
    { scenario: 'denied project', fields: [], allowed: false, found: false },
  ])('keeps native read and comment search in parity for a $scenario', async ({ fields, allowed, found }) => {
    const projectId = await makeProject('Receiving schedule', 'PRJ-9177');
    const phaseId = randomUUID();
    const taskId = randomUUID();
    await testState.trx('project_phases').insert({
      tenant, phase_id: phaseId, project_id: projectId, phase_name: 'Planning',
      description: 'Shipping estimates', status: 'open', order_number: 1, wbs_code: 'comment-phase',
    });
    await testState.trx('project_tasks').insert({
      tenant, task_id: taskId, phase_id: phaseId, task_name: 'Review shipment', wbs_code: 'comment-task',
    });
    await addIndexEntry({ type: 'project', id: projectId, parentId: null, title: 'Receiving schedule' });
    await addTaskComment(taskId, 'Review shipment', 'Receiving schedule', 'QuartzSemaphore confirmed the delivery');
    testState.decisions.set(projectId, { allowed, redactedFields: fields });

    expect(await searchProjectListIds('QuartzSemaphore')).toEqual(found ? [projectId] : []);
    const comments = await getTaskComments(taskId);
    if (found) {
      expect(comments).toEqual([expect.objectContaining({ markdownContent: expect.stringContaining('QuartzSemaphore') })]);
    } else {
      expect(comments).toMatchObject({ messageKey: 'projects:errors.comment.taskNotFound' });
    }
  });

  it('requires task read and the current thread audience without suppressing ordinary project matches', async () => {
    const projectId = await makeProject('DispatchSchedule', 'PRJ-9178');
    const phaseId = randomUUID();
    const taskId = randomUUID();
    await testState.trx('project_phases').insert({
      tenant, phase_id: phaseId, project_id: projectId, phase_name: 'Dispatch', status: 'open',
      order_number: 1, wbs_code: 'dispatch',
    });
    await testState.trx('project_tasks').insert({
      tenant, task_id: taskId, phase_id: phaseId, task_name: 'Shipment review', wbs_code: 'review',
    });
    await addIndexEntry({ type: 'project', id: projectId, parentId: null, title: 'DispatchSchedule' });
    const note = await addTaskComment(taskId, 'Shipment review', 'DispatchSchedule', 'OpalSemaphore');
    await addTaskComment(taskId, 'Shipment review', 'DispatchSchedule', 'SapphireSemaphore', 'organization_private');
    const shared = await addTaskComment(taskId, 'Shipment review', 'DispatchSchedule', 'JasperSemaphore', 'shared_it');
    testState.decisions.set(projectId, { allowed: true, redactedFields: ['project_phases.description'], governed: true });

    testState.canReadTask = false;
    expect(await searchProjectListIds('OpalSemaphore')).toEqual([]);
    expect(await searchProjectListIds('DispatchSchedule')).toEqual([projectId]);
    testState.canReadTask = true;
    expect(await searchProjectListIds('SapphireSemaphore')).toEqual([projectId]);

    const arrangementId = randomUUID();
    await testState.trx('co_managed_seat_arrangements').insert({
      tenant, arrangement_id: arrangementId, client_id: clientId, allocation_id: randomUUID(), state: 'active',
    });
    await retainBuiltinResolverSubject(testState.trx, { tenant, userId }, CO_MANAGED_SEAT_RESOLVER_ID);
    await testState.trx('co_managed_seat_assignments').insert({
      tenant, assignment_id: randomUUID(), arrangement_id: arrangementId, user_id: userId, state: 'active',
    });
    expect(await searchProjectListIds('SapphireSemaphore')).toEqual([]);
    expect(await searchProjectListIds('JasperSemaphore')).toEqual([projectId]);
    const readable = await getTaskComments(taskId);
    expect(readable).toEqual(expect.arrayContaining([
      expect.objectContaining({ markdownContent: 'JasperSemaphore' }),
      expect.objectContaining({ markdownContent: 'OpalSemaphore' }),
    ]));
    expect(readable).toHaveLength(2);
    expect(await searchProjectListIds('OpalSemaphore')).toEqual([projectId]);

    // The index still says the comment is searchable after the thread becomes private.
    await testState.trx('comment_threads').where({ tenant, thread_id: note.threadId })
      .update({ collaboration_audience: 'organization_private', is_internal: true });
    expect(await searchProjectListIds('OpalSemaphore')).toEqual([]);
    await testState.trx('project_task_comments').where({ tenant, task_comment_id: shared.commentId })
      .update({ deleted_at: new Date() });
    expect(await searchProjectListIds('JasperSemaphore')).toEqual([]);
    expect(await searchProjectListIds('DispatchSchedule')).toEqual([projectId]);
  });

  it('preserves project matches when a co-managed workspace requires a tracked session for comments', async () => {
    const projectId = await makeProject('TransitSchedule', 'PRJ-9179');
    const phaseId = randomUUID();
    const taskId = randomUUID();
    await testState.trx('project_phases').insert({
      tenant, phase_id: phaseId, project_id: projectId, phase_name: 'Transit', status: 'open',
      order_number: 1, wbs_code: 'transit',
    });
    await testState.trx('project_tasks').insert({
      tenant, task_id: taskId, phase_id: phaseId, task_name: 'Review shipment', wbs_code: 'review',
    });
    await addIndexEntry({ type: 'project', id: projectId, parentId: null, title: 'TransitSchedule' });
    await addTaskComment(taskId, 'Review shipment', 'TransitSchedule', 'CitrineSemaphore', 'organization_private');
    await testState.trx('tenants').where({ tenant }).update({ product_code: 'co_managed' });
    testState.serveCoManaged = true;

    expect(await searchProjectListIds('CitrineSemaphore')).toEqual([]);
    expect(await searchProjectListIds('TransitSchedule')).toEqual([projectId]);

    testState.trackedSession = true;
    testState.assertCurrent.mockResolvedValue(undefined);
    expect(await searchProjectListIds('CitrineSemaphore')).toEqual([projectId]);
    expect(testState.assertCurrent).toHaveBeenCalledTimes(1);

    const ordinaryProjectId = await makeProject('CitrineSemaphore', 'PRJ-9180');
    await addIndexEntry({ type: 'project', id: ordinaryProjectId, parentId: null, title: 'CitrineSemaphore' });
    let fetched = false;
    const observeMatches = (_rows: unknown, query: { sql?: string }) => {
      if (query.sql?.includes('SELECT project_id, from_comment')) fetched = true;
    };
    knex.on('query-response', observeMatches);
    testState.assertCurrent.mockImplementation(async () => {
      expect(fetched).toBe(true);
      fetched = false;
      throw new CoManagedSharedWorkError();
    });
    try {
      expect(await searchProjectListIds('CitrineSemaphore')).toEqual([ordinaryProjectId]);
      expect(await searchProjectListIds('TransitSchedule')).toEqual([projectId]);
      expect(testState.assertCurrent).toHaveBeenCalledTimes(3);
    } finally {
      knex.removeListener('query-response', observeMatches);
    }
  });

  it.each(['projects.project_id', 'projects.project_number'])('suppresses search hits when %s is hidden', async redaction => {
    const projectId = await makeProject('Visible Meridian', 'PRJ-9176');
    await addIndexEntry({
      type: 'project', id: projectId, parentId: null, title: 'Visible Meridian',
      subtitle: 'Inventory customer | PRJ-9176', metadata: { identifier: 'PRJ-9176' },
    });

    expect(await searchProjectListIds('PRJ-9176')).toContain(projectId);
    expect(await searchProjectListIds('Meridian')).toContain(projectId);
    testState.decisions.set(projectId, { allowed: true, redactedFields: [redaction] });
    expect(await searchProjectListIds('PRJ-9176')).not.toContain(projectId);
    expect(await searchProjectListIds('9176')).not.toContain(projectId);
    expect(await searchProjectListIds('Meridian')).not.toContain(projectId);
  });

  it('keeps visible project numbers and child text searchable, while excluding denied and wholly redacted projects', async () => {
    const visibleId = await makeProject('Visible rollout', 'PRJ-9163');
    const deniedId = await makeProject('Denied rollout', 'PRJ-9164');
    const wholeRedactedId = await makeProject('Whole hidden rollout', 'PRJ-9165');
    const visiblePhaseId = randomUUID();
    await testState.trx('project_phases').insert({
      tenant, phase_id: visiblePhaseId, project_id: visibleId, phase_name: 'Operations milestone',
      description: 'Needlewood commissioning notes', status: 'open', order_number: 1, wbs_code: 'phase-visible',
    });
    await addIndexEntry({ type: 'project', id: visibleId, parentId: null, title: 'Visible rollout' });
    await addIndexEntry({ type: 'project_phase', id: visiblePhaseId, parentId: visibleId, title: 'Operations milestone', body: 'Needlewood commissioning notes' });
    await addIndexEntry({ type: 'project', id: deniedId, parentId: null, title: 'Denied rollout' });
    await addIndexEntry({ type: 'project', id: wholeRedactedId, parentId: null, title: 'Whole hidden rollout' });
    testState.decisions.set(deniedId, { allowed: false, redactedFields: [] });
    testState.decisions.set(wholeRedactedId, { allowed: true, redactedFields: ['*'] });

    expect(await searchProjectListIds('PRJ-9163')).toContain(visibleId);
    expect(await searchProjectListIds('Needlewood')).toContain(visibleId);
    expect(await searchProjectListIds('PRJ-9164')).not.toContain(deniedId);
    expect(await searchProjectListIds('PRJ-9165')).not.toContain(wholeRedactedId);
  });
});
