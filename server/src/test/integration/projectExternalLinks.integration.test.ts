/** External links of projects and project tasks: the actions, who may use them, and what they announce. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import {
  createProjectTaskEventWorld,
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
vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) => action(session.user, { tenant: session.tenant }, ...args),
  hasPermission,
  getSession: vi.fn(async () => null),
  getApiKeyUserOverride: vi.fn(() => null),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async (event: any) => { events.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { events.push(event); }),
}));

import { registerBuiltinRuleResolver, unregisterBuiltinRuleResolver } from '@alga-psa/authorization/kernel/builtinRuleResolvers';
import { withTransaction } from '@alga-psa/db';
import { deleteProjectTasks } from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
import {
  addProjectExternalLink,
  addTaskExternalLink,
  findProjectByExternalLink,
  findTaskByExternalLink,
  getProjectExternalLinks,
  getTaskExternalLinks,
  removeProjectExternalLink,
  updateProjectExternalLink,
} from '../../../../packages/projects/src/actions/externalLinks/externalLinkActions';
import { removeExternalLink as removeTicketLink } from '../../../../packages/tickets/src/actions/externalLinks/externalLinkActions';
import { createTaskCommentWithDb } from '../../../../packages/projects/src/lib/taskComments/taskCommentService';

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

  it('refuses a ticket action a project link', async () => {
    const link = ok(await addTaskExternalLink({ task_id: taskId, ...jira('OPS-1') }));
    expect(await removeTicketLink(link.link_id)).toMatchObject({ code: 'link_not_found' });
    expect(await stored()).toHaveLength(1);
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
    for (const attempt of attempts()) expect(await attempt).toEqual(denied);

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
});
