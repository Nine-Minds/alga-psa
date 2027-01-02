/** External links of projects and project tasks: actions and REST, who may use them, and what they announce. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import {
  createProjectTaskEventWorld,
  grantPermissions,
  seedProjectTask,
  type ProjectTaskEventWorld,
  type RecordedTaskEvent,
} from '../../../../shared/lib/projects/__tests__/projectTaskEventWorld';

const session = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any }));
const events = vi.hoisted(() => [] as RecordedTaskEvent[]);
const hasPermission = vi.hoisted(() => vi.fn(async (_user: unknown, _resource: string, _action: string) => true));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: session.knex, tenant: session.tenant })),
  getConnection: vi.fn(async () => session.knex),
}));
const asSessionUser = vi.hoisted(() => (action: any) => (...args: any[]) => action(session.user, { tenant: session.tenant }, ...args));
vi.mock('@alga-psa/auth', () => ({
  withAuth: asSessionUser,
  withOptionalAuth: asSessionUser,
  runWithApiKeyUser: async (_user: unknown, run: () => unknown) => run(),
  hasPermission,
  getSession: vi.fn(async () => null),
  getApiKeyUserOverride: vi.fn(() => null),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission }));
// The API key resolves to the session user; everything behind authentication is real.
vi.mock('@/lib/services/apiKeyServiceForApi', () => {
  const key = async () => ({ tenant: session.tenant, user_id: session.user.user_id, api_key_id: session.user.user_id });
  return { ApiKeyServiceForApi: { validateApiKeyAnyTenant: vi.fn(key), validateApiKeyForTenant: vi.fn(key) } };
});
vi.mock('@alga-psa/users/actions', () => ({ findUserByIdForApi: vi.fn(async () => session.user) }));
vi.mock('@/lib/auth/rbac', () => ({ hasPermission }));
vi.mock('@/lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: vi.fn(async () => null), shouldBypassRateLimit: vi.fn(() => false) }));
vi.mock('@/lib/productAccess', () => ({ getTenantProduct: vi.fn(async () => 'psa') }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async (event: any) => { events.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { events.push(event); }),
}));

import { registerBuiltinRuleResolver, unregisterBuiltinRuleResolver } from '@alga-psa/authorization/kernel/builtinRuleResolvers';
import { BaseService, getConnection, runWithTenant, withTransaction } from '@alga-psa/db';
import { deleteProjectTasks, moveProjectTaskToPhase } from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
import {
  addProjectExternalLink,
  addTaskExternalLink,
  findProjectByExternalLink,
  findTaskByExternalLink,
  getProjectExternalLinks,
  getProjectTaskLinkChips,
  getTaskExternalLinks,
  listProjectExternalSystems,
  removeProjectExternalLink,
  updateProjectExternalLink,
} from '../../../../packages/projects/src/actions/externalLinks/externalLinkActions';
import { removeExternalLink as removeTicketLink, updateExternalLink as updateTicketLink } from '../../../../packages/tickets/src/actions/externalLinks/externalLinkActions';
import { createTaskCommentWithDb } from '../../../../packages/projects/src/lib/taskComments/taskCommentService';
import { createEnterpriseAuthorizationKernel } from '../../../../ee/server/src/lib/authorization/kernel';
import { projectIndexer } from '@alga-psa/search/indexers/project';
import { projectTaskIndexer } from '@alga-psa/search/indexers/project_task';
import { runAppSearch } from '@alga-psa/search/runAppSearch';
import { upsertSearchDoc } from '@alga-psa/search/upsert';
import { searchProjectListIds } from '../../../../packages/projects/src/actions/projectActions';
import ProjectModel from '../../../../packages/projects/src/models/project';
import { ProjectService } from '../../lib/api/services/ProjectService';
import { GET as listProjects } from '../../app/api/v1/projects/route';
import { GET as listProjectLinks, POST as postProjectLink } from '../../app/api/v1/projects/[id]/external-links/route';
import { DELETE as deleteProjectLink, PATCH as patchProjectLink } from '../../app/api/v1/projects/[id]/external-links/[linkId]/route';
import { GET as lookupProject } from '../../app/api/v1/projects/by-external-link/route';
import { GET as listTasks } from '../../app/api/v1/projects/[id]/tasks/route';
import { GET as listPhaseTasks, POST as postTask } from '../../app/api/v1/projects/[id]/phases/[phaseId]/tasks/route';
import { GET as listTaskLinks, POST as postTaskLink } from '../../app/api/v1/projects/tasks/[taskId]/external-links/route';
import { DELETE as deleteTaskLink, PATCH as patchTaskLink } from '../../app/api/v1/projects/tasks/[taskId]/external-links/[linkId]/route';
import { GET as lookupTask } from '../../app/api/v1/projects/tasks/by-external-link/route';

const SITE = 'acme.atlassian.net';
const jira = (externalId: string, extra: Record<string, unknown> = {}) => ({ system: 'jira', external_id: externalId, realm: SITE, ...extra });
const ok = <T>(result: T) => {
  if (result && typeof result === 'object' && ('actionError' in result || 'permissionError' in result)) {
    throw new Error(JSON.stringify(result));
  }
  return result as Exclude<T, { actionError: string } | { permissionError: string }>;
};

describe('project and task external links', () => {
  let db: Knex;
  let world: ProjectTaskEventWorld;
  let taskId: string;

  const denied = expect.objectContaining({ permissionError: expect.any(String) });
  const stored = () => db('external_entity_links').where({ tenant: world.tenant }).orderBy('created_at');
  const comment = (onTask: string) => createTaskCommentWithDb(db, world.tenant, world.user as any, {
    taskId: onTask, note: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Off with it', styles: {} }] }]),
  });
  const secondProject = async (clientId = world.clientId) => {
    const [row] = await db('projects').where({ tenant: world.tenant, project_id: world.projectId });
    const projectId = uuidv4();
    await db('projects').insert({
      ...row, project_id: projectId, client_id: clientId, project_name: 'Second', wbs_code: '2', project_number: `P2-${projectId.slice(0, 8)}`,
    });
    return projectId;
  };
  /** Publishes these project rules for Alice, in place of any earlier ones. */
  const narrow = async (rules: Array<{ action: string; clientId?: string; redactedFields?: string[] }>) => {
    await db('authorization_bundle_assignments').where({ tenant: world.tenant }).update({ status: 'disabled' });
    const [bundle_id, revision_id] = [uuidv4(), uuidv4()];
    await db('authorization_bundles').insert({ tenant: world.tenant, bundle_id, name: `Rules ${bundle_id}`, status: 'active' });
    await db('authorization_bundle_revisions').insert({ tenant: world.tenant, revision_id, bundle_id, revision_number: 1, lifecycle_state: 'published' });
    await db('authorization_bundles').where({ tenant: world.tenant, bundle_id }).update({ published_revision_id: revision_id });
    await db('authorization_bundle_rules').insert(rules.map(({ action, clientId = world.clientId, redactedFields }, position) => ({
      tenant: world.tenant, bundle_id, revision_id, resource_type: 'project', action, effect: 'narrow', position,
      template_key: 'selected_clients',
      config: JSON.stringify({ selectedClientIds: [clientId], ...(redactedFields ? { redactedFields } : {}) }),
    })));
    await db('authorization_bundle_assignments').insert({ tenant: world.tenant, bundle_id, target_type: 'user', target_id: world.alice, status: 'active' });
  };

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
    session.knex = db;
  }, 600_000);
  afterAll(async () => { await db?.destroy(); }, 120_000);

  beforeEach(async () => {
    world = await createProjectTaskEventWorld(db);
    session.tenant = world.tenant;
    session.user = world.user;
    taskId = await seedProjectTask(db, world);
    hasPermission.mockReset().mockResolvedValue(true);
    events.length = 0;
  });
  afterEach(() => unregisterBuiltinRuleResolver('test-seat'));

  it.each([
    {
      owner: 'project',
      add: (fields: any) => addProjectExternalLink({ project_id: world.projectId, ...fields }),
      list: () => getProjectExternalLinks(world.projectId),
      columns: () => ({ entity_type: 'project', entity_id: world.projectId, project_id: world.projectId, task_id: null, ticket_id: null }),
      family: 'PROJECT_EXTERNAL_LINK',
      href: `https://${SITE}/jira/software/projects/OPS`,
      externalId: 'OPS',
    },
    {
      owner: 'task',
      add: (fields: any) => addTaskExternalLink({ task_id: taskId, ...fields }),
      list: () => getTaskExternalLinks(taskId),
      columns: () => ({ entity_type: 'project_task', entity_id: taskId, project_id: world.projectId, task_id: taskId, ticket_id: null }),
      family: 'PROJECT_TASK_EXTERNAL_LINK',
      href: `https://${SITE}/browse/OPS-42`,
      externalId: 'OPS-42',
    },
  ])('adds, lists, updates and removes a $owner link', async ({ owner, add, list, columns, family, href, externalId }) => {
    const url = owner === 'project' ? href : undefined;
    const added = ok(await add(jira(externalId, { url, relationship: 'mirror', title: 'Paint the roses', external_status: 'To Do' })));
    expect(added).toMatchObject({
      external_id: externalId, realm: SITE, relationship: 'mirror', external_status: 'To Do', project_id: world.projectId,
      display: { label: 'Jira', href },
    });
    expect(added).not.toHaveProperty('portal_visible');
    expect((await stored())[0]).toMatchObject({ ...columns(), created_by: world.alice, portal_visible: false });
    expect(await list()).toEqual([added]);

    const updated = ok(await updateProjectExternalLink(added.link_id, { external_status: 'Done', external_updated_at: '2026-12-31T08:00:00.000Z' }));
    expect(updated).toMatchObject({ link_id: added.link_id, external_status: 'Done', title: 'Paint the roses' });
    expect(await removeProjectExternalLink(added.link_id)).toEqual({ link_id: added.link_id });
    expect(await list()).toEqual([]);

    expect(events.map((event) => event.eventType)).toEqual([`${family}_ADDED`, `${family}_UPDATED`, `${family}_REMOVED`]);
    expect(events[1].payload).toMatchObject({
      linkId: added.link_id, projectId: world.projectId, realm: SITE, url: href, externalStatus: 'Done', externalUpdatedAt: '2026-12-31T08:00:00.000Z',
    });
    expect(events[1].ctx.actor).toEqual({ actorType: 'USER', actorUserId: world.alice });
  });

  it('announces the address a custom system gives a link, as the link itself shows it', async () => {
    await db('tenant_external_systems').insert({
      tenant: world.tenant, key: 'custom:acme', label: 'Acme', url_template: 'https://acme.example/i/{external_id}',
    });
    const link = ok(await addTaskExternalLink({ task_id: taskId, system: 'custom:acme', external_id: '77' }));
    expect(link.display.href).toBe('https://acme.example/i/77');
    ok(await updateProjectExternalLink(link.link_id, { external_status: 'Done' }));
    ok(await removeProjectExternalLink(link.link_id));
    expect(events.map((event) => [event.eventType, event.payload.url])).toEqual(
      ['ADDED', 'UPDATED', 'REMOVED'].map((change) => [`PROJECT_TASK_EXTERNAL_LINK_${change}`, link.display.href]),
    );

    // An address that cannot be read is left out; the change is still announced.
    vi.mocked(getConnection).mockRejectedValueOnce(new Error('Off with their heads'));
    ok(await addTaskExternalLink({ task_id: taskId, system: 'custom:acme', external_id: '78' }));
    expect(events.at(-1)).toMatchObject({ eventType: 'PROJECT_TASK_EXTERNAL_LINK_ADDED', payload: { externalId: '78', url: null } });
  });

  it('keeps the rules of links and answers with a code', async () => {
    ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-1', { relationship: 'origin' }) }));
    const other = await seedProjectTask(db, world);
    events.length = 0;
    expect(await addTaskExternalLink({ task_id: other, ...jira('OPS-1', { relationship: 'mirror' }) })).toMatchObject({ code: 'duplicate_external_link' });
    expect(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-2', { relationship: 'origin' }) })).toMatchObject({ code: 'origin_exists' });
    expect(await addTaskExternalLink({ task_id: uuidv4(), ...jira('OPS-3') })).toMatchObject({ code: 'task_not_found' });
    expect(await addProjectExternalLink({ project_id: uuidv4(), ...jira('OPS') })).toMatchObject({ code: 'project_not_found' });
    expect(await addTaskExternalLink({ task_id: taskId, entity_type: 'ticket' as any, ...jira('OPS-3') })).toMatchObject({ code: 'invalid_entity_type' });
    expect(await addTaskExternalLink({ task_id: taskId, portal_visible: true, ...jira('OPS-3') } as any)).toMatchObject({ code: 'invalid_visibility' });
    expect(events).toEqual([]);
    // One external record may be linked at both levels, and cited by many tasks.
    ok(await addTaskExternalLink({ task_id: other, ...jira('OPS-1', { relationship: 'reference' }) }));
  });

  it('gives a board the origin and mirror links of its tasks', async () => {
    await db('tenant_external_systems').insert({
      tenant: world.tenant, key: 'custom:acme', label: 'Acme', url_template: 'https://acme.example/i/{external_id}',
    });
    const other = await seedProjectTask(db, world);
    ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-9', { relationship: 'reference' }) }));
    const mirror = ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-1', { relationship: 'mirror', external_status: 'Done' }) }));
    const origin = ok(await addTaskExternalLink({ task_id: taskId, system: 'custom:acme', external_id: '77', relationship: 'origin' }));
    const onOther = ok(await addTaskExternalLink({ task_id: other, ...jira('OPS-2', { relationship: 'mirror' }) }));
    ok(await addTaskExternalLink({ task_id: other, entity_type: 'project_task_comment', comment_id: await comment(other), ...jira('OPS-2-1', { relationship: 'origin' }) }));
    ok(await addProjectExternalLink({ project_id: world.projectId, ...jira('OPS', { relationship: 'mirror', url: `https://${SITE}/jira/software/projects/OPS` }) }));

    const chips = ok(await getProjectTaskLinkChips(world.projectId));
    expect(Object.fromEntries(Object.entries(chips).map(([id, links]) => [id, links.map((link) => link.link_id)])))
      .toEqual({ [taskId]: [origin.link_id, mirror.link_id], [other]: [onOther.link_id] });
    expect(chips[taskId][0].display).toEqual({ label: 'Acme', icon: expect.any(String), href: 'https://acme.example/i/77' });
    expect(chips[taskId][1]).toEqual({
      link_id: mirror.link_id, system: 'jira', external_id: 'OPS-1', realm: SITE, title: null, external_status: 'Done',
      display: { label: 'Jira', icon: expect.any(String), href: `https://${SITE}/browse/OPS-1` },
    });

    await narrow([{ action: 'read', redactedFields: ['external_links'] }]);
    expect(await getProjectTaskLinkChips(world.projectId)).toEqual({});
  });

  it('lists the systems for whoever may change links, custom ones among them', async () => {
    await db('tenant_external_systems').insert({ tenant: world.tenant, key: 'custom:acme', label: 'Acme', url_template: null });
    const systems = ok(await listProjectExternalSystems());
    expect(systems).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'jira', isCustom: false }), expect.objectContaining({ key: 'custom:acme', label: 'Acme', isCustom: true }),
    ]));
    hasPermission.mockImplementation(async (_user, _resource, action) => action === 'read');
    expect(await listProjectExternalSystems()).toEqual(denied);
  });

  it('does not announce an update that only says when the link was synced', async () => {
    const link = ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-1', { external_status: 'To Do', metadata: { board: 'Garden' } }) }));
    events.length = 0;
    const unchanged = { external_status: 'To Do', metadata: { board: 'Garden' } };
    expect(ok(await updateProjectExternalLink(link.link_id, { ...unchanged, last_synced_at: '2026-12-31T08:00:00.000Z' })).last_synced_at).toBeTruthy();
    expect(events).toEqual([]);
    ok(await updateProjectExternalLink(link.link_id, { external_status: 'Done', last_synced_at: '2026-12-31T09:00:00.000Z' }));
    expect(events.map((event) => event.eventType)).toEqual(['PROJECT_TASK_EXTERNAL_LINK_UPDATED']);
  });

  it('finds no link of the other family, from a ticket or from a project', async () => {
    const url = `https://${SITE}/jira/software/projects/OPS`;
    const notFound = expect.objectContaining({ code: 'link_not_found' });
    for (const link of [
      ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-1') })),
      ok(await addProjectExternalLink({ project_id: world.projectId, ...jira('OPS', { url }) })),
    ]) {
      expect(await updateTicketLink(link.link_id, { title: 'x' })).toEqual(notFound);
      expect(await removeTicketLink(link.link_id)).toEqual(notFound);
    }

    const [ticketId, linkId] = [uuidv4(), uuidv4()];
    await db('tickets').insert({ tenant: world.tenant, ticket_id: ticketId, ticket_number: '1', title: 'Jam tomorrow', client_id: world.clientId });
    await db('external_entity_links').insert({
      tenant: world.tenant, link_id: linkId, entity_type: 'ticket', entity_id: ticketId, ticket_id: ticketId, ...jira('OPS-2'), relationship: 'reference',
    });
    const before = await stored();
    events.length = 0;
    expect(await updateProjectExternalLink(linkId, { title: 'x' })).toEqual(notFound);
    expect(await removeProjectExternalLink(linkId)).toEqual(notFound);
    expect(await stored()).toEqual(before);
    expect(events).toEqual([]);
  });

  it.each([
    {
      moved: 'a task',
      move: (phase_id: string, project_id: string, statusMappingId: string) => withTransaction(db, (trx) =>
        moveProjectTaskToPhase(trx, world.tenant, { userId: world.alice }, { taskId, phaseId: phase_id, statusMappingId })),
    },
    // The updatePhase action rejects project_id reparenting; exercise the model link-follow path directly.
    { moved: 'a phase', move: (_phase: string, project_id: string) => withTransaction(db, (trx) => ProjectModel.updatePhase(trx, world.tenant, world.phaseA, { project_id })) },
  ])('follows $moved to another project and answers to that project', async ({ move }) => {
    const otherClient = uuidv4();
    await db('clients').insert({ tenant: world.tenant, client_id: otherClient, client_name: 'Other', client_type: 'company', is_tax_exempt: false });
    const target = await secondProject(otherClient);
    const [phase, mapping] = [uuidv4(), uuidv4()];
    await db('project_phases').insert({
      tenant: world.tenant, phase_id: phase, project_id: target, phase_name: 'Target', wbs_code: '2.1', status: 'active', order_number: 1, order_key: 'a0',
    });
    const todo = await db('project_status_mappings').where({ tenant: world.tenant, project_status_mapping_id: world.todo }).first();
    await db('project_status_mappings').insert({ ...todo, project_status_mapping_id: mapping, project_id: target });

    const link = ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-1') }));
    const commentId = await comment(taskId);
    ok(await addTaskExternalLink({ task_id: taskId, entity_type: 'project_task_comment', comment_id: commentId, ...jira('OPS-1-1') }));
    const onProject = ok(await addProjectExternalLink({ project_id: world.projectId, ...jira('OPS', { url: `https://${SITE}/jira/software/projects/OPS` }) }));

    await move(phase, target, mapping);
    expect((await stored()).map((row) => [row.entity_type, row.project_id])).toEqual([
      ['project_task', target], ['project_task_comment', target], ['project', world.projectId],
    ]);

    const onlyClient = (clientId: string) => narrow(['read', 'update'].map((action) => ({ action, clientId })));
    await onlyClient(world.clientId);
    expect(await findTaskByExternalLink(jira('OPS-1'))).toEqual(denied);
    expect(await updateProjectExternalLink(link.link_id, { title: 'x' })).toEqual(denied);
    expect(await removeProjectExternalLink(link.link_id)).toEqual(denied);
    expect(await findProjectByExternalLink(jira('OPS'))).toMatchObject({ project_id: world.projectId, link: { link_id: onProject.link_id } });

    await onlyClient(otherClient);
    expect(await findTaskByExternalLink(jira('OPS-1'))).toMatchObject({ project_id: target, task_id: taskId });
    expect(ok(await updateProjectExternalLink(link.link_id, { title: 'Moved' }))).toMatchObject({ project_id: target, title: 'Moved' });
    expect(await removeProjectExternalLink(link.link_id)).toEqual({ link_id: link.link_id });
    expect(events.at(-1)).toMatchObject({ eventType: 'PROJECT_TASK_EXTERNAL_LINK_REMOVED', payload: { projectId: target, taskId } });
  });

  it('links a comment of the task and of no other task', async () => {
    const commentId = await comment(taskId);
    const link = ok(await addTaskExternalLink({ task_id: taskId, entity_type: 'project_task_comment', comment_id: commentId, ...jira('OPS-42-1', { url: `https://${SITE}/browse/OPS-42?focusedCommentId=1` }) }));
    expect(link).toMatchObject({ entity_type: 'project_task_comment', entity_id: commentId, task_id: taskId });
    expect(await getTaskExternalLinks(taskId)).toEqual([link]);
    expect(await addTaskExternalLink({ task_id: await seedProjectTask(db, world), entity_type: 'project_task_comment', comment_id: commentId, ...jira('OPS-42-2') }))
      .toMatchObject({ code: 'comment_not_found', messageKey: 'features/tickets:externalLinks.errors.taskCommentNotFound' });

    // Who may not read task comments still sees the links of the task.
    const onTask = ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-42') }));
    hasPermission.mockImplementation(async (_user, resource) => resource !== 'project_task');
    expect(await getTaskExternalLinks(taskId)).toEqual([onTask]);
    expect(await updateProjectExternalLink(link.link_id, { title: 'x' })).toEqual(denied);
  });

  it('goes away with its task', async () => {
    ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-1') }));
    const kept = ok(await addProjectExternalLink({ project_id: world.projectId, ...jira('OPS', { url: `https://${SITE}/jira/software/projects/OPS` }) }));
    events.length = 0;
    await withTransaction(db, (trx) => deleteProjectTasks(trx, world.tenant, { userId: world.alice }, [taskId]));
    expect((await stored()).map((row) => row.link_id)).toEqual([kept.link_id]);
    expect(events.map((event) => event.eventType)).toEqual(['PROJECT_TASK_DELETED']);
  });

  it('is for MSP staff and service principals who hold the project permission', async () => {
    const link = ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-1') }));
    const attempts = () => [
      getTaskExternalLinks(taskId), getProjectExternalLinks(world.projectId),
      findTaskByExternalLink(jira('OPS-1')), findProjectByExternalLink(jira('OPS-1')),
      addTaskExternalLink({ task_id: taskId, ...jira('OPS-2') }), addProjectExternalLink({ project_id: world.projectId, ...jira('OPS') }),
      updateProjectExternalLink(link.link_id, { title: 'x' }), removeProjectExternalLink(link.link_id),
    ];
    session.user = { ...world.user, user_type: 'client' };
    for (const attempt of [...attempts(), getProjectTaskLinkChips(world.projectId), listProjectExternalSystems()]) expect(await attempt).toEqual(denied);

    session.user = { ...world.user, user_type: 'service' };
    hasPermission.mockImplementation(async (_user, _resource, action) => action === 'read');
    const [read, , found, , ...writes] = await Promise.all(attempts());
    expect(read).toEqual([link]);
    expect(found).toMatchObject({ task_id: taskId, project_id: world.projectId, link: { link_id: link.link_id } });
    for (const write of writes) expect(write).toEqual(denied);

    hasPermission.mockResolvedValue(true);
    expect(ok(await updateProjectExternalLink(link.link_id, { last_synced_at: '2026-12-31T08:00:00.000Z' })).last_synced_at).toBeTruthy();
  });

  it('keeps to the projects the policy allows, and hides links when it hides their values', async () => {
    const otherClient = uuidv4();
    await db('clients').insert({ tenant: world.tenant, client_id: otherClient, client_name: 'Other', client_type: 'company', is_tax_exempt: false });
    const link = ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-1') }));

    await narrow([{ action: 'read', clientId: otherClient }]);
    expect(await getTaskExternalLinks(taskId)).toEqual(denied);
    expect(await findTaskByExternalLink(jira('OPS-1'))).toEqual(denied);
    expect(await removeProjectExternalLink(link.link_id)).toEqual(denied);

    await narrow([{ action: 'update', clientId: otherClient }]);
    expect(await getTaskExternalLinks(taskId)).toEqual([link]);
    expect(await updateProjectExternalLink(link.link_id, { title: 'x' })).toEqual(denied);

    for (const field of ['external_links', 'external_entity_links.external_id']) {
      await narrow([{ action: 'read', redactedFields: [field] }]);
      expect(await getTaskExternalLinks(taskId), field).toEqual([]);
      expect(await findTaskByExternalLink(jira('OPS-1')), field).toBeNull();
      expect(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-2') }), field).toEqual(denied);
    }
    expect(await stored()).toHaveLength(1);
  });

  it('shows a governed subject no links and takes none from them', async () => {
    const link = ok(await addProjectExternalLink({ project_id: world.projectId, ...jira('OPS', { url: `https://${SITE}/jira/software/projects/OPS` }) }));
    registerBuiltinRuleResolver({ id: 'test-seat', appliesTo: ({ subject }) => subject.userId === world.alice, resolveRules: () => [] });
    expect(await getProjectExternalLinks(world.projectId)).toEqual([]);
    expect(await findProjectByExternalLink(jira('OPS'))).toBeNull();
    expect(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-1') })).toEqual(denied);
    expect(await removeProjectExternalLink(link.link_id)).toEqual(denied);
  });

  it('asks for the site when one key is on several, counting only what the caller may read', async () => {
    const otherClient = uuidv4();
    await db('clients').insert({ tenant: world.tenant, client_id: otherClient, client_name: 'Other', client_type: 'company', is_tax_exempt: false });
    const other = await secondProject(otherClient);
    const project = (projectId: string, realm: string) => addProjectExternalLink({
      project_id: projectId, system: 'jira', external_id: 'OPS', realm, url: `https://${realm}/jira/software/projects/OPS`, relationship: 'mirror',
    });
    ok(await project(world.projectId, SITE));
    ok(await project(other, 'globex.atlassian.net'));

    expect(await findProjectByExternalLink({ system: 'jira', external_id: 'OPS' })).toMatchObject({
      ambiguous: true, candidates: [{ project_id: expect.any(String) }, { project_id: expect.any(String) }],
    });
    expect(await findProjectByExternalLink({ system: 'jira', external_id: 'OPS', realm: 'globex.atlassian.net' })).toMatchObject({ project_id: other });
    expect(await findProjectByExternalLink({ system: 'jira', external_id: 'OPS', realm: 'nobody.atlassian.net' })).toBeNull();
    // The task lookup does not answer with a project.
    expect(await findTaskByExternalLink({ system: 'jira', external_id: 'OPS', realm: SITE })).toBeNull();

    await narrow([{ action: 'read', clientId: otherClient }]);
    expect(await findProjectByExternalLink({ system: 'jira', external_id: 'OPS' })).toMatchObject({ project_id: other });
  });

  describe('over REST', () => {
    // The enterprise kernel is the one that reads the policy rows.
    let previousKernel: typeof globalThis.__algaAuthorizationKernelSingleton;
    beforeAll(() => {
      previousKernel = globalThis.__algaAuthorizationKernelSingleton;
      globalThis.__algaAuthorizationKernelSingleton = createEnterpriseAuthorizationKernel();
    });
    afterAll(() => { globalThis.__algaAuthorizationKernelSingleton = previousKernel; });
    beforeEach(async () => {
      // The REST read and write gates look permissions up for themselves.
      await grantPermissions(db, world.tenant, world.alice, [
        { resource: 'project', action: 'read' },
        { resource: 'project', action: 'update' },
      ]);
      vi.spyOn(BaseService.prototype as any, 'getKnex').mockImplementation(async () => ({ knex: db, tenant: world.tenant }));
    });
    afterEach(() => vi.restoreAllMocks());

    type Handler = (req: NextRequest) => Promise<Response>;
    const call = async (handler: Handler, path: string, method = 'GET', body?: unknown) => {
      const response = await handler(new NextRequest(`http://localhost/api/v1/projects${path}`, {
        method,
        headers: { 'x-api-key': 'key', 'x-tenant-id': world.tenant, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      const { data, error } = await response.json();
      return { status: response.status, data, code: error?.code };
    };
    const search = (query: Record<string, string>) => `?${new URLSearchParams(query)}`;

    it.each([
      {
        owner: 'project', path: () => `/${world.projectId}`, externalId: 'OPS', url: `https://${SITE}/jira/software/projects/OPS`,
        list: listProjectLinks, post: postProjectLink, patch: patchProjectLink, remove: deleteProjectLink,
        lookup: lookupProject, lookupPath: '/by-external-link', family: 'PROJECT_EXTERNAL_LINK', match: () => ({ project_id: world.projectId }),
      },
      {
        owner: 'task', path: () => `/tasks/${taskId}`, externalId: 'OPS-42', url: `https://${SITE}/browse/OPS-42`,
        list: listTaskLinks, post: postTaskLink, patch: patchTaskLink, remove: deleteTaskLink,
        lookup: lookupTask, lookupPath: '/tasks/by-external-link', family: 'PROJECT_TASK_EXTERNAL_LINK',
        match: () => ({ project_id: world.projectId, task_id: taskId }),
      },
    ])('round-trips a $owner link', async ({ path, externalId, url, list, post, patch, remove, lookup, lookupPath, family, match }) => {
      const links = `${path()}/external-links`;
      const created = await call(post as Handler, links, 'POST', jira(externalId, { url, relationship: 'mirror' }));
      expect(created).toMatchObject({ status: 201, data: { external_id: externalId, display: { href: url } } });
      expect(await call(list as Handler, links)).toMatchObject({ status: 200, data: [{ link_id: created.data.link_id }] });
      const query = search({ system: 'jira', external_id: externalId });
      expect(await call(lookup as Handler, `${lookupPath}${query}`)).toMatchObject({ status: 200, data: { ...match(), link: { link_id: created.data.link_id } } });

      const item = `${links}/${created.data.link_id}`;
      expect(await call(patch as Handler, item, 'PATCH', { external_status: 'Done' })).toMatchObject({ status: 200, data: { external_status: 'Done' } });
      expect(await call(patch as Handler, item, 'PATCH', { portal_visible: true })).toMatchObject({ status: 400 });
      expect(await call(post as Handler, links, 'POST', jira(externalId, { url, relationship: 'origin' }))).toMatchObject({ status: 409, code: 'duplicate_external_link' });
      expect(await call(remove as Handler, item, 'DELETE')).toEqual({ status: 200, data: { link_id: created.data.link_id }, code: undefined });
      expect(await call(remove as Handler, item, 'DELETE')).toMatchObject({ status: 404 });
      expect(await call(lookup as Handler, `${lookupPath}${query}`)).toMatchObject({ status: 404 });
      expect(events.map((event) => event.eventType)).toEqual([`${family}_ADDED`, `${family}_UPDATED`, `${family}_REMOVED`]);
    });

    it('reaches a link only through its own owner', async () => {
      const link = ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-1') }));
      const other = await seedProjectTask(db, world);
      expect(await call(patchTaskLink as Handler, `/tasks/${other}/external-links/${link.link_id}`, 'PATCH', { title: 'x' })).toMatchObject({ status: 404 });
      expect(await call(deleteProjectLink as Handler, `/${world.projectId}/external-links/${link.link_id}`, 'DELETE')).toMatchObject({ status: 404 });
      expect(await call(listTaskLinks as Handler, `/tasks/${uuidv4()}/external-links`)).toMatchObject({ status: 404 });
      expect(await stored()).toHaveLength(1);
    });

    it('asks for project:read to look and project:update to change', async () => {
      const link = ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-1') }));
      const links = `/tasks/${taskId}/external-links`;
      hasPermission.mockImplementation(async (_user, _resource, action) => action === 'read');
      expect(await call(listTaskLinks as Handler, links)).toMatchObject({ status: 200, data: [{ link_id: link.link_id }] });
      expect(await call(postTaskLink as Handler, links, 'POST', jira('OPS-2'))).toMatchObject({ status: 403 });
      expect(await call(patchTaskLink as Handler, `${links}/${link.link_id}`, 'PATCH', { title: 'x' })).toMatchObject({ status: 403 });
      expect(await call(deleteTaskLink as Handler, `${links}/${link.link_id}`, 'DELETE')).toMatchObject({ status: 403 });
      hasPermission.mockResolvedValue(false);
      expect(await call(listTaskLinks as Handler, links)).toMatchObject({ status: 403 });
      expect(await call(lookupTask as Handler, `/tasks/by-external-link${search({ system: 'jira', external_id: 'OPS-1' })}`)).toMatchObject({ status: 403 });
    });

    it('creates a task with its links, or neither', async () => {
      const tasks = `/${world.projectId}/phases/${world.phaseA}/tasks`;
      const task = { task_name: 'Paint the roses', project_status_mapping_id: world.todo };
      const created = await call(postTask as Handler, tasks, 'POST', { ...task, external_links: [jira('OPS-7', { relationship: 'origin' })] });
      expect(created.status).toBe(201);
      expect((await stored())[0]).toMatchObject({ entity_type: 'project_task', task_id: created.data.task_id, external_id: 'OPS-7', created_by: world.alice });
      expect(events.map((event) => event.eventType)).toEqual(expect.arrayContaining(['PROJECT_TASK_CREATED', 'PROJECT_TASK_EXTERNAL_LINK_ADDED']));

      events.length = 0;
      const before = await db('project_tasks').where({ tenant: world.tenant }).count({ n: '*' });
      expect(await call(postTask as Handler, tasks, 'POST', { ...task, external_links: [jira('OPS-7', { relationship: 'origin' })] }))
        .toMatchObject({ status: 409, code: 'duplicate_external_link' });
      expect(await db('project_tasks').where({ tenant: world.tenant }).count({ n: '*' })).toEqual(before);
      expect(events).toEqual([]);

      await narrow([{ action: 'read', redactedFields: ['external_links'] }]);
      expect(await call(postTask as Handler, tasks, 'POST', { ...task, external_links: [jira('OPS-8')] })).toMatchObject({ status: 403 });
      expect(await stored()).toHaveLength(1);
    });

    it('filters the lists by one link, for callers who may see links', async () => {
      const other = await seedProjectTask(db, world);
      const second = await secondProject();
      ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-1') }));
      ok(await addTaskExternalLink({ task_id: taskId, system: 'github', external_id: '9', realm: 'acme/garden' }));
      ok(await addTaskExternalLink({ task_id: other, system: 'github', external_id: '1', realm: 'acme/garden' }));
      ok(await addProjectExternalLink({ project_id: second, ...jira('OPS', { url: `https://${SITE}/jira/software/projects/OPS` }) }));

      const ids = async (handler: unknown, path: string, key: string, query: Record<string, string>) =>
        (await call(handler as Handler, `${path}${search(query)}`)).data.map((row: any) => row[key]);
      const phase = `/${world.projectId}/phases/${world.phaseA}/tasks`;
      for (const [handler, path] of [[listTasks, `/${world.projectId}/tasks`], [listPhaseTasks, phase]] as const) {
        expect(await ids(handler, path, 'task_id', { external_system: 'jira', external_id: 'OPS-1' })).toEqual([taskId]);
        expect(await ids(handler, path, 'task_id', { external_system: 'github' })).toEqual([taskId, other]);
        // github/9 and jira/OPS-1 are two links; neither is github/OPS-1.
        expect(await ids(handler, path, 'task_id', { external_system: 'github', external_id: 'OPS-1' })).toEqual([]);
        expect(await ids(handler, path, 'task_id', { external_realm: 'acme/garden', external_id: '1' })).toEqual([other]);
      }
      // A link on a task does not make its project match.
      expect(await ids(listProjects, '', 'project_id', { external_system: 'jira' })).toEqual([second]);
      expect(await ids(listProjects, '', 'project_id', { external_realm: SITE, external_id: 'OPS' })).toEqual([second]);
      expect(await ids(listProjects, '', 'project_id', { external_system: 'github' })).toEqual([]);

      const service = new ProjectService();
      const count = async (user_type: string) => {
        const user = { ...world.user, user_type } as any;
        const context = { tenant: world.tenant, userId: world.alice, user, db } as any;
        return [
          (await service.list({}, context, { external_system: 'jira' } as any)).total,
          (await service.getTasks(world.projectId, context, { external_system: 'jira' })).length,
        ];
      };
      expect(await count('service')).toEqual([1, 1]);
      expect(await count('client')).toEqual([0, 0]);

      await narrow([{ action: 'read', redactedFields: ['external_entity_links.external_id'] }]);
      expect(await ids(listProjects, '', 'project_id', { external_system: 'jira' })).toEqual([]);
      expect(await ids(listTasks, `/${world.projectId}/tasks`, 'task_id', { external_system: 'jira' })).toEqual([]);
      expect(await ids(listTasks, `/${world.projectId}/tasks`, 'task_id', {})).toEqual([taskId, other]);
    });

    it('answers 404 for what the caller may not see and 409 for an unnamed site', async () => {
      const otherClient = uuidv4();
      await db('clients').insert({ tenant: world.tenant, client_id: otherClient, client_name: 'Other', client_type: 'company', is_tax_exempt: false });
      const other = await secondProject(otherClient);
      for (const [project_id, realm] of [[world.projectId, SITE], [other, 'globex.atlassian.net']]) {
        ok(await addProjectExternalLink({ project_id, system: 'jira', external_id: 'OPS', realm, url: `https://${realm}/jira/software/projects/OPS` }));
      }
      const lookup = (query = {}) => call(lookupProject as Handler, `/by-external-link${search({ system: 'jira', external_id: 'OPS', ...query })}`);
      expect(await lookup()).toMatchObject({ status: 409, code: 'ambiguous_external_link' });
      expect(await lookup({ realm: SITE })).toMatchObject({ status: 200, data: { project_id: world.projectId } });

      await narrow([{ action: 'read', clientId: otherClient }]);
      expect(await lookup()).toMatchObject({ status: 200, data: { project_id: other } });
      expect(await call(listProjectLinks as Handler, `/${world.projectId}/external-links`)).toMatchObject({ status: 404 });
      expect(await call(postTaskLink as Handler, `/tasks/${taskId}/external-links`, 'POST', jira('OPS-1'))).toMatchObject({ status: 404 });
    });
  });

  describe('in search', () => {
    const find = async (user: any, query: string) => {
      const { results, totalCount } = await runWithTenant(world.tenant, () =>
        runAppSearch(db, world.tenant, user, { query, types: ['project', 'project_task'] }));
      expect(totalCount).toBe(results.length);
      return results.map(({ id, subtitle }) => ({ id, subtitle }));
    };

    it('finds a project and a task by their outside key, for those who may see links', async () => {
      const second = await secondProject();
      await db('projects').where({ tenant: world.tenant, project_id: second }).update({ description: 'Croquet with flamingos' });
      ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-42', { relationship: 'origin' }) }));
      ok(await addTaskExternalLink({ task_id: taskId, ...jira('TARTS-7', { relationship: 'reference' }) }));
      ok(await addProjectExternalLink({ project_id: second, ...jira('WNDR', { relationship: 'mirror', url: `https://${SITE}/jira/software/projects/WNDR` }) }));
      for (const doc of [
        await projectTaskIndexer.loadOne(db, world.tenant, taskId), ...await projectIndexer.loadBatch(db, world.tenant, null, 10),
      ]) await upsertSearchDoc(db, doc!);
      await grantPermissions(db, world.tenant, world.alice, [{ resource: 'project', action: 'read' }]);

      const { project_name } = await db('projects').where({ tenant: world.tenant, project_id: world.projectId }).first();
      expect(await find(world.user, 'OPS-42')).toEqual([{ id: taskId, subtitle: `${project_name} | OPS-42` }]);
      expect(await find(world.user, 'WNDR')).toEqual([{ id: second, subtitle: expect.stringMatching(/ \| WNDR$/) }]);
      expect(await searchProjectListIds('WNDR')).toEqual([second]);
      // A reference is not the task's own key. Its prefix differs from OPS-42: search matches by word prefix,
      // so OPS-7 would match that key plus a random project name that starts its suffix with 7.
      expect(await find(world.user, 'TARTS-7')).toEqual([]);

      const [role] = await db('user_roles').where({ tenant: world.tenant, user_id: world.alice });
      await db('roles').where({ tenant: world.tenant, role_id: role.role_id }).update({ client: true });
      await db('permissions').where({ tenant: world.tenant }).update({ client: true });
      const hidden = async (user: any) => {
        session.user = user;
        for (const key of ['OPS-42', 'WNDR']) expect(await find(user, key)).toEqual([]);
        expect(await searchProjectListIds('WNDR')).toEqual([]);
        // The records themselves are found as before, without the key.
        expect(await find(user, 'Paint the roses')).toEqual([{ id: taskId, subtitle: project_name }]);
        expect(await find(user, 'flamingos')).toEqual([{ id: second, subtitle: expect.not.stringContaining('WNDR') }]);
        expect(await searchProjectListIds('flamingos')).toEqual([second]);
      };
      await hidden({ ...world.user, user_type: 'client', clientId: world.clientId });
      await narrow([{ action: 'read', redactedFields: ['external_links'] }]);
      await hidden(world.user);
    });
  });
});
