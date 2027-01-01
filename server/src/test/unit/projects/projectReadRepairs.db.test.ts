// @vitest-environment node
import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { ActivityType } from '@alga-psa/types';
import { registerAfterCommit } from '@alga-psa/db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  trx: null as Knex.Transaction | null,
  tenant: '11111111-1111-4111-8111-111111111111',
  actor: '22222222-2222-4222-8222-222222222222',
  deny: new Set<string>(),
  denyUpdate: new Set<string>(),
  assignedOnly: new Set<string>(),
  useSavepoint: false,
  permissions: { tagRead: true, projectRead: true },
  masks: new Map<string, string[]>(),
  seatTagScope: null as string[] | null,
  managers: new Map<string, { user_id: string; first_name: string; last_name: string }>(),
  logos: vi.fn(async (ids: string[]) => new Map(ids.map(id => [id, 'private-logo.svg']))),
}));

vi.mock('@alga-psa/auth', () => {
  const withAuth = (fn: Function) => (...args: unknown[]) =>
    fn({ user_id: state.actor, user_type: 'internal', tenant: state.tenant }, { tenant: state.tenant }, ...args);
  const hasPermission = async (_user: unknown, resource: string, action: string) =>
    action !== 'read' || (resource === 'tag' ? state.permissions.tagRead : state.permissions.projectRead);
  return { withAuth, withOptionalAuth: withAuth, hasPermission };
});
vi.mock('@alga-psa/auth/rbac', async () => ({ hasPermission: (await import('@alga-psa/auth')).hasPermission }));
vi.mock('@alga-psa/db/models/user', () => ({
  default: { getUserRolesWithPermissions: async () => [{
    msp: true,
    permissions: [
      { resource: 'project', action: 'update', msp: true },
      { resource: 'project_task', action: 'update', msp: true },
      ...(state.permissions.tagRead ? [{ resource: 'tag', action: 'read', msp: true }] : []),
      ...(state.permissions.projectRead ? [{ resource: 'project', action: 'read', msp: true }] : []),
    ],
  }] },
}));
vi.mock('@alga-psa/authorization/readScope', async importOriginal => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/readScope')>()),
  resolveNarrowedReadScope: async () => null,
}));
vi.mock('@alga-psa/db', async importOriginal => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: state.trx, tenant: state.tenant }),
  // A savepoint lets the reassignment test observe rollback within the fixture transaction.
  withTransaction: async (_db: unknown, fn: (trx: Knex.Transaction) => unknown) =>
    state.useSavepoint ? state.trx!.transaction(fn) : fn(state.trx!),
  registerAfterCommit: vi.fn(),
}));
vi.mock('@alga-psa/authorization/subject', async importOriginal => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/subject')>()),
  resolveAuthorizationSubject: async () => ({}),
}));
vi.mock('@alga-psa/authorization/kernel', async importOriginal => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/kernel')>()),
  createAuthorizationKernel: () => ({
    authorizeResource: async ({ record }: { record: { id: string; ownerUserId: string | null } }) => ({
      allowed: !state.deny.has(record.id) && (!state.assignedOnly.has(record.id) || record.ownerUserId === state.actor), redactedFields: state.masks.get(record.id) ?? [],
    }),
    authorizeMutation: async ({ record }: { record: { id: string } }) => ({ allowed: !state.denyUpdate.has(record.id) }),
  }),
}));
vi.mock('@alga-psa/authorization/kernel/builtinRuleResolvers', () => ({ resolveAppliedBuiltinResolvers: () => [] }));
vi.mock('@alga-psa/authorization/recordCreateAuthorization', async importOriginal => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/recordCreateAuthorization')>()),
  isResolverGovernedUser: async () => state.seatTagScope !== null,
  assertWorkItemParentAllowed: async (_trx: Knex.Transaction, input: { id: string }) => {
    if (!state.seatTagScope?.includes(input.id)) throw new Error('Permission denied: Cannot update project task');
  },
}));
vi.mock('../../../../../packages/tags/src/lib/tagReadScope', () => ({
  resolveTagReadScope: async (trx: Knex.Transaction, tenant: string) => {
    const ids = state.seatTagScope;
    if (!ids) return null;
    return {
      applyToMappings: (query: Knex.QueryBuilder, alias: string) => query.whereIn(`${alias}.tagged_id`, ids),
      applyToDefinitions: (query: Knex.QueryBuilder, alias: string) => query.whereExists(
        trx('tag_mappings as scoped').where('scoped.tenant', tenant).whereColumn('scoped.tag_id', `${alias}.tag_id`)
          .whereIn('scoped.tagged_id', ids).select('tag_id'),
      ),
    };
  },
}));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getAllUsers: async () => [...state.managers.values()],
  findUserById: async (id: string) => state.managers.get(id),
}));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({ getClientLogoUrlsBatch: state.logos }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@shared/services/productAccessGuard', () => ({ assertPsaOnlyTenantAccess: async () => undefined, ProductAccessError: class extends Error {} }));
vi.mock('@alga-psa/tenancy/server', () => ({ resolveTenantAppBase: async () => ({ source: 'default' }) }));
vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({ resolveEmailLocale: async () => 'en' }));
vi.mock('@alga-psa/email', () => ({
  resolveTenantCompanyName: async () => 'Sender company',
  StaticTemplateProcessor: class {},
  TenantEmailService: { getTenantEmailSettings: async () => ({}), getDefaultFromAddress: () => ({ email: 'sender@example.test' }) },
}));

import {
  authorizeProjectIds, getAuthorizedProjectTagSuggestions, getProjectDetails, getProjectMetadata, getProjectPhase, getProjects, getProjectsWithPhases,
  getProjectStatusesByPhase, getProjectTaskStatuses, getProjectTreeData, loadProjectListItemsByIds,
  searchProjectListIds, updateProject,
} from '../../../../../packages/projects/src/actions/projectActions';
import {
  addTaskToPhase, getAllProjectTasksForListView, getProjectTaskData, getTaskById,
  getTaskChecklistItems, getTaskDependencies, getTasksForPhase, getTaskWithDetails, moveTaskToPhase, reorderTask, updateTaskStatus, updateTaskWithChecklist,
} from '../../../../../packages/projects/src/actions/projectTaskActions';
import { createTag, deleteTag, findAllTagsByType, findTagById, findTagsByEntityIds, getAllTags } from '@alga-psa/tags/actions/tagActions';


import { getProjectStatusMappings, getStatusMappingTaskCount } from '../../../../../packages/projects/src/actions/projectTaskStatusActions';
import { loadAuthorizedProjectTaskActivities } from '../../../../../packages/projects/src/lib/projectTaskActivityRead';
import ProjectModel from '../../../../../packages/projects/src/models/project';
import { calculateProjectCompletion } from '../../../../../packages/projects/src/lib/projectUtils';
import { exportProjectTasksToCSV } from '../../../../../packages/projects/src/actions/projectTaskExportActions';
import { getProjectStatusUpdateRecipient } from '../../../../../packages/projects/src/actions/projectStatusUpdateActions';
import { fetchUserActivitiesForApi } from '../../../../../packages/user-activities/src/actions/activityAggregationActions';

vi.mock('@alga-psa/user-activities/server/workflow-tasks', () => ({ fetchWorkflowTaskActivities: async () => [] }));
vi.mock('@alga-psa/scheduling/actions/scheduleActivityCore', () => ({ getScheduleActivityEntriesForUser: async () => [] }));

import { projectTaskCommentIndexer } from '../../../../../packages/search/src/indexers/project_task_comment';

const otherTenant = '33333333-3333-4333-8333-333333333333';
const project = randomUUID();
const visibleProject = randomUUID();
const deniedProject = randomUUID();
const foreignProject = randomUUID();
const phase = randomUUID();
const visiblePhase = randomUUID();
const deniedPhase = randomUUID();
const client = randomUUID();
const contact = randomUUID();
const status = randomUUID();
const mapping = randomUUID();
const visibleMapping = randomUUID();
const task = '00000000-0000-4000-8000-000000000001';
const second = '00000000-0000-4000-8000-000000000002';
const third = '00000000-0000-4000-8000-000000000003';
const visibleTask = randomUUID();
const deniedTask = randomUUID();
const internalEdge = randomUUID();
const crossEdge = randomUUID();
const tag = randomUUID();
const tagMapping = randomUUID();

function trx() { return state.trx!; }
function mask(...fields: string[]) { state.masks.set(project, fields); }

// Transaction-local fixtures keep the database runner and developer data independent.
async function setupTables() {
  await trx().raw(`
    CREATE TEMP TABLE projects (tenant uuid, project_id uuid, project_name text, description text, project_number text,
      wbs_code text, is_inactive boolean, start_date timestamptz, end_date timestamptz, created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now(), budgeted_hours integer, client_portal_config jsonb, service_id uuid,
      billing_profile_id uuid, status uuid, client_id uuid, contact_name_id uuid, assigned_to uuid,
      completion_timestamps timestamptz[] NOT NULL DEFAULT '{}');
    CREATE TEMP TABLE clients (tenant uuid, client_id uuid, client_name text);
    CREATE TEMP TABLE contacts (tenant uuid, contact_name_id uuid, client_id uuid, full_name text, email text);
    CREATE TEMP TABLE users (tenant uuid, user_id uuid, first_name text, last_name text);
    CREATE TEMP TABLE statuses (tenant uuid, status_id uuid, name text, is_closed boolean, color text);
    CREATE TEMP TABLE standard_statuses (standard_status_id uuid, name text, is_closed boolean, item_type text, display_order integer);
    CREATE TEMP TABLE project_phases (tenant uuid, phase_id uuid, project_id uuid, phase_name text, description text,
      start_date timestamptz, end_date timestamptz, completed_at timestamptz, status text, order_number integer,
      order_key text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), wbs_code text, service_id uuid);
    CREATE TEMP TABLE project_tasks (tenant uuid, task_id uuid, phase_id uuid, task_name text, description text,
      description_rich_text text, assigned_to uuid, assigned_team_id uuid, estimated_hours numeric, actual_hours numeric,
      project_status_mapping_id uuid NOT NULL, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
      wbs_code text, order_key text, start_date timestamptz, due_date timestamptz, priority_id uuid, task_type_key text, service_id uuid);
    CREATE TEMP TABLE project_task_comments (tenant uuid, task_comment_id uuid, task_id uuid, note text, markdown_content text,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), edited_at timestamptz, deleted_at timestamptz);
    CREATE TEMP TABLE project_status_mappings (tenant uuid, project_status_mapping_id uuid, project_id uuid, phase_id uuid,
      status_id uuid, standard_status_id uuid, is_standard boolean, custom_name text, display_order integer, is_visible boolean);
    CREATE TEMP TABLE priorities (tenant uuid, priority_id uuid, priority_name text, color text);
    CREATE TEMP TABLE app_search_index (tenant uuid, object_type text, object_id text, parent_id text, title text, subtitle text,
      body text, metadata jsonb, search_vector tsvector, required_permission text, visible_to_user_ids uuid[],
      is_internal_only boolean DEFAULT false, is_private boolean DEFAULT false, client_scope_id uuid);
    CREATE TEMP TABLE project_task_dependencies (tenant uuid, dependency_id uuid, predecessor_task_id uuid, successor_task_id uuid,
      dependency_type text, lead_lag_days integer, notes text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TEMP TABLE tag_mappings (tenant uuid, mapping_id uuid, tag_id uuid, tagged_id uuid, tagged_type text,
      created_at timestamptz DEFAULT now(), created_by uuid);
    CREATE TEMP TABLE tag_definitions (tenant uuid, tag_id uuid, tag_text text, tagged_type text, background_color text, text_color text,
      board_id uuid, created_at timestamptz DEFAULT now(), created_by uuid);
    CREATE TEMP TABLE tag_references (tenant uuid, tag_id uuid);
    CREATE TEMP TABLE task_resources (tenant uuid, task_id uuid, additional_user_id uuid, assigned_to uuid);
    CREATE TEMP TABLE task_checklist_items (tenant uuid, task_id uuid, order_number integer,
      checklist_item_id uuid DEFAULT gen_random_uuid(), item_name text, completed boolean,
      description text, assigned_to uuid, due_date timestamptz,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TEMP TABLE project_ticket_links (tenant uuid, task_id uuid, project_id uuid, phase_id uuid, ticket_id uuid);
    CREATE TEMP TABLE tickets (tenant uuid, ticket_id uuid, ticket_number text, title text, status_id uuid);
    CREATE TEMP TABLE standard_task_types (type_key text, type_name text, is_active boolean);
    CREATE TEMP TABLE custom_task_types (tenant uuid, type_key text, type_name text, is_active boolean);
    CREATE TEMP TABLE teams (tenant uuid, team_id uuid, team_name text);
    CREATE TEMP TABLE time_entries (tenant uuid, entry_id uuid DEFAULT gen_random_uuid(), work_item_id uuid, work_item_type text, billable_duration integer);
    CREATE TEMP TABLE client_locations (tenant uuid, client_id uuid, is_default boolean, is_active boolean, email text);
  `);
}

async function seed() {
  const tenant = state.tenant;
  await trx()('clients').insert({ tenant, client_id: client, client_name: 'Private client' });
  await trx()('contacts').insert({ tenant, contact_name_id: contact, client_id: client, full_name: 'Private contact' });
  const manager = { user_id: state.actor, first_name: 'Private', last_name: 'Managerxylo' };
  state.managers.set(state.actor, manager);
  await trx()('users').insert({ tenant, ...manager });
  await trx()('statuses').insert({ tenant, status_id: status, name: 'Open status', is_closed: false, color: '#123456' });
  await trx()('projects').insert([
    { tenant, project_id: project, project_name: 'Projectcryptonium', description: 'visibleorchard',
      project_number: 'PRJ-101', client_id: client, contact_name_id: contact, assigned_to: state.actor, status,
      wbs_code: '1', budgeted_hours: 240, start_date: '2026-01-01', end_date: '2026-02-01', is_inactive: false },
    { tenant, project_id: visibleProject, project_name: 'Second project', description: 'visibleorchard',
      project_number: 'PRJ-102', wbs_code: '2', is_inactive: false },
    { tenant, project_id: deniedProject, project_name: 'Denied project', description: 'visibleorchard',
      project_number: 'PRJ-103', wbs_code: '3', is_inactive: false },
    { tenant: otherTenant, project_id: foreignProject, project_name: 'Foreign project', description: 'visibleorchard',
      project_number: 'PRJ-104', wbs_code: '4', is_inactive: false },
  ]);
  await trx()('project_phases').insert([
    { tenant, project_id: project, phase_id: phase, phase_name: 'Phasevanadium', wbs_code: '1.2', order_key: 'a0' },
    { tenant, project_id: visibleProject, phase_id: visiblePhase, phase_name: 'Visible phase', wbs_code: '2.1', order_key: 'a0' },
    { tenant, project_id: deniedProject, phase_id: deniedPhase, phase_name: 'Denied phase', wbs_code: '3.1', order_key: 'a0' },
  ]);
  await trx()('project_status_mappings').insert([
    { tenant, project_id: project, phase_id: phase, project_status_mapping_id: mapping, status_id: status,
      is_standard: false, custom_name: 'Private status label', is_visible: true, display_order: 0 },
    { tenant, project_id: visibleProject, phase_id: visiblePhase, project_status_mapping_id: visibleMapping, status_id: status,
      is_standard: false, custom_name: 'Visible status label', is_visible: true, display_order: 0 },
  ]);
  await trx()('project_tasks').insert([
    { tenant, task_id: task, phase_id: phase, task_name: 'Taskxenolith', description: 'Taskbodyxylophone', wbs_code: '1.2.1', order_key: 'a2', project_status_mapping_id: mapping },
    { tenant, task_id: second, phase_id: phase, task_name: 'Second task', wbs_code: '1.2.2', order_key: 'a0', project_status_mapping_id: mapping },
    { tenant, task_id: third, phase_id: phase, task_name: 'Third task', wbs_code: '1.2.3', order_key: 'a1', project_status_mapping_id: mapping },
    { tenant, task_id: visibleTask, phase_id: visiblePhase, task_name: 'Visible endpoint', wbs_code: '2.1.1', order_key: 'a0', project_status_mapping_id: visibleMapping },
    { tenant, task_id: deniedTask, phase_id: deniedPhase, task_name: 'Denied endpoint', wbs_code: '3.1.1', order_key: 'a0', project_status_mapping_id: mapping },
  ]);
  await trx()('project_task_dependencies').insert([
    { tenant, dependency_id: internalEdge, predecessor_task_id: task, successor_task_id: second, notes: 'Private edge notes', lead_lag_days: 3, dependency_type: 'blocks' },
    { tenant, dependency_id: crossEdge, predecessor_task_id: visibleTask, successor_task_id: task, notes: 'Cross-project notes', lead_lag_days: 6, dependency_type: 'blocks' },
  ]);
  for (const [taggedType, taggedId, text] of [
    ['project', project, 'Project tag'], ['project_task', task, 'Private task tag'],
    ['project_task', visibleTask, 'Visible task tag'], ['ticket', randomUUID(), 'Ticket tag'],
  ]) {
    const tagId = taggedId === task ? tag : randomUUID();
    await trx()('tag_definitions').insert({ tenant, tag_id: tagId, tagged_type: taggedType, tag_text: text, background_color: '#123456' });
    await trx()('tag_mappings').insert({ tenant, tag_id: tagId, tagged_type: taggedType, tagged_id: taggedId, mapping_id: taggedId === task ? tagMapping : randomUUID() });
  }
  const docs = [
    [tenant, 'project', project, null, 'Projectcryptonium', null, 'visibleorchard', 'PRJ-101'],
    [tenant, 'project', visibleProject, null, 'Second project', null, 'visibleorchard', 'PRJ-102'],
    [tenant, 'project', deniedProject, null, 'Denied project', null, 'visibleorchard', 'PRJ-103'],
    [otherTenant, 'project', foreignProject, null, 'Foreign project', null, 'visibleorchard', 'PRJ-104'],
    [tenant, 'project_phase', phase, project, 'Phasevanadium', 'Projectcryptonium', null, '1.2'],
    [tenant, 'project_task', task, project, 'Taskxenolith', 'Projectcryptonium', 'Taskbodyxylophone', '1.2.1'],
  ];
  for (const [docTenant, type, id, parent, title, subtitle, body, identifier] of docs) {
    await trx()('app_search_index').insert({
      tenant: docTenant, object_type: type, object_id: id, parent_id: parent, title, subtitle, body,
      metadata: { identifier }, required_permission: 'project:read', visible_to_user_ids: '{}',
      search_vector: trx().raw("to_tsvector('english', concat_ws(' ', ?::text, ?::text, ?::text))", [title, subtitle, body]),
    });
  }
}

async function indexComment(taskId: string, source: 'note' | 'markdown_content', term: string) {
  const id = randomUUID();
  await trx()('project_task_comments').insert({
    tenant: state.tenant, task_comment_id: id, task_id: taskId,
    [source]: source === 'note'
      ? JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: term }] }])
      : term,
  });
  const doc = await projectTaskCommentIndexer.loadOne(trx(), state.tenant, id);
  expect(doc?.body).toContain(term);
  if (!doc) throw new Error('Expected a comment search document');
  await trx()('app_search_index').insert({
    tenant: doc.tenant, object_type: doc.objectType, object_id: doc.objectId, parent_id: doc.parentId,
    title: doc.title, subtitle: doc.subtitle, body: doc.body,
    required_permission: doc.acl.requiredPermission, visible_to_user_ids: '{}',
    search_vector: trx().raw("to_tsvector('english', concat_ws(' ', ?::text, ?::text, ?::text))",
      [doc.title, doc.subtitle, doc.body]),
  });
}

describe('project read repair on PostgreSQL', () => {
  let db: Knex;
  beforeAll(() => {
    db = knex({ client: 'pg', connection: process.env.PROJECT_REPAIR_TEST_DB_URL || {
      host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || '5432'),
      user: process.env.DB_USER_SERVER || 'app_user', password: process.env.DB_PASSWORD_SERVER,
      database: process.env.TEST_DB_NAME || 'test_database',
    } });
  });
  beforeEach(async () => {
    state.trx = await db.transaction();
    state.masks.clear();
    state.deny.clear();
    state.denyUpdate.clear();
    state.assignedOnly.clear();
    state.useSavepoint = false;
    state.seatTagScope = null;
    vi.mocked(publishWorkflowEvent).mockClear();
    vi.mocked(registerAfterCommit).mockClear();
    state.deny.add(deniedProject);
    state.permissions = { tagRead: true, projectRead: true };
    state.logos.mockClear();
    await setupTables();
    await seed();
  });
  afterEach(async () => { await state.trx?.rollback(); });
  afterAll(async () => { await db.destroy(); });

  it('counts only tasks in the mapping’s tenant, project and phase', async () => {
    const wrongPhase = randomUUID();
    const foreignMapping = randomUUID();
    await trx()('project_phases').insert([
      { tenant: state.tenant, project_id: project, phase_id: wrongPhase },
      { tenant: otherTenant, project_id: project, phase_id: phase },
    ]);
    await trx()('project_status_mappings').insert({
      tenant: otherTenant, project_id: project, phase_id: phase, project_status_mapping_id: foreignMapping,
    });
    await trx()('project_tasks').insert([
      { tenant: state.tenant, task_id: randomUUID(), phase_id: wrongPhase, project_status_mapping_id: mapping },
      { tenant: otherTenant, task_id: randomUUID(), phase_id: phase, project_status_mapping_id: mapping },
    ]);
    expect(await getStatusMappingTaskCount(mapping)).toBe(3);
    expect(await getStatusMappingTaskCount(visibleMapping)).toBe(1);
    expect(await getStatusMappingTaskCount(foreignMapping)).toBe(0);
    state.deny.add(project);
    expect(await getStatusMappingTaskCount(mapping)).toHaveProperty('permissionError');
  });

  it.each(['project_tasks.task_id', 'project_tasks', 'project_phases.phase_id', 'project_tasks.status_name'])(
    'excludes populated tasks from mapping counts under %s', async field => {
      mask(field);
      expect(await getStatusMappingTaskCount(mapping)).toBe(0);
      expect(await getStatusMappingTaskCount(visibleMapping)).toBe(1);
    },
  );

  it('blocks client changes while the contact is protected and preserves visible contact editing', async () => {
    const nextClient = randomUUID();
    const nextContact = randomUUID();
    await trx()('clients').insert({ tenant: state.tenant, client_id: nextClient, client_name: 'Other client' });
    await trx()('contacts').insert({
      tenant: state.tenant, contact_name_id: nextContact, client_id: nextClient, full_name: 'Other contact',
    });
    const stored = () => trx()('projects').where({ tenant: state.tenant, project_id: project }).first();

    mask('contacts.full_name');
    expect(await updateProject(project, { client_id: nextClient })).toHaveProperty('permissionError');
    expect(await stored()).toMatchObject({ client_id: client, contact_name_id: contact });
    const unrelated = await updateProject(project, { description: 'Unrelated edit' });
    expect(unrelated).toMatchObject({ description: 'Unrelated edit', contact_name_id: null, contact_name: null });
    expect(JSON.stringify(unrelated)).not.toContain(contact);
    expect(JSON.stringify(unrelated)).not.toContain('Private contact');
    expect(await stored()).toMatchObject({ description: 'Unrelated edit', contact_name_id: contact });

    mask();
    expect(await updateProject(project, { client_id: nextClient, contact_name_id: nextContact }))
      .toMatchObject({ client_id: nextClient, contact_name_id: nextContact, contact_name: 'Other contact' });
    expect(await stored()).toMatchObject({ client_id: nextClient, contact_name_id: nextContact });
  });

  it('rolls back a reassignment that removes read access before publishing any events', async () => {
    const replacement = randomUUID();
    state.assignedOnly.add(project);
    state.useSavepoint = true;
    const stored = () => trx()('projects').where({ tenant: state.tenant, project_id: project }).first();
    const result = await updateProject(project, { assigned_to: replacement });
    expect(result).toEqual({ permissionError: 'Permission denied: Cannot read updated project' });
    expect(await stored()).toMatchObject({ assigned_to: state.actor });
    expect(publishWorkflowEvent).not.toHaveBeenCalled();

    state.assignedOnly.clear();
    expect(await updateProject(project, { assigned_to: replacement })).toMatchObject({ assigned_to: replacement });
    expect(await stored()).toMatchObject({ assigned_to: replacement });
    expect(publishWorkflowEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'PROJECT_ASSIGNED' }));
    expect(publishWorkflowEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'PROJECT_UPDATED' }));
  });

  it.each([
    { alias: 'clients.client_name', field: 'client_name', value: 'Private client', editField: 'client_id' },
    { alias: 'clientName', field: 'client_name', value: 'Private client', editField: 'client_id' },
    { alias: 'projects.client_id', field: 'client_name', value: 'Private client', editField: 'client_id' },
    { alias: 'contacts.full_name', field: 'contact_name', value: 'Private contact', editField: 'contact_name_id' },
    { alias: 'projects.contact_name_id', field: 'contact_name', value: 'Private contact', editField: 'contact_name_id' },
    { alias: 'assigned_user_name', field: 'assigned_to_last_name', value: 'Managerxylo', editField: 'assigned_to' },
    { alias: 'assigned_to_name', field: 'assigned_to_last_name', value: 'Managerxylo', editField: 'assigned_to' },
    { alias: 'projects.assigned_to', field: 'assigned_to_last_name', value: 'Managerxylo', editField: 'assigned_to' },
    { alias: 'statuses.name', field: 'status_name', value: 'Open status', editField: 'status' },
    { alias: 'statuses.is_closed', field: 'is_closed', value: false, editField: 'status' },
    { alias: 'project_tasks.project_name', field: 'project_name', value: 'Projectcryptonium', editField: 'project_name' },
  ])('projects populated values across reads and updates under $alias', async ({ alias, field, value, editField }) => {
    const surfaces = async () => {
      const [model] = await ProjectModel.getMaskedByIds(trx(), state.tenant, [project], state.masks.get(project) ?? []);
      const list = await getProjects();
      const detail = await getProjectDetails(project);
      const metadata = await getProjectMetadata(project);
      const hydration = await loadProjectListItemsByIds([project]);
      const update = await updateProject(project, { description: 'Permitted edit' });
      if (!Array.isArray(list) || !('project' in detail) || !('project' in metadata) || !('projects' in hydration)) {
        throw new Error('Expected readable project on every surface');
      }
      return { model, list: list.find((row) => row.project_id === project), detail: detail.project,
        metadata: metadata.project, hydration: hydration.projects[0], update, contact: metadata.contact,
        users: metadata.users, assignedUser: metadata.assignedUser };
    };
    const visible = await surfaces();
    for (const name of ['model', 'list', 'detail', 'metadata', 'hydration', 'update'] as const) {
      expect(visible[name]).toHaveProperty(field, value);
    }
    state.logos.mockClear();
    mask(alias);
    const masked = await surfaces();
    for (const name of ['model', 'list', 'detail', 'metadata', 'hydration', 'update'] as const) {
      expect(masked[name]).toHaveProperty(field, field === 'project_name' ? 'Project' : null);
      if (name !== 'model') expect(masked[name]).toHaveProperty('hiddenEditFields', expect.arrayContaining([editField]));
    }
    expect(masked.update).toHaveProperty('description', 'Permitted edit');
    if (typeof value === 'string') expect(JSON.stringify(masked)).not.toContain(value);
    if (field === 'client_name') expect(state.logos).not.toHaveBeenCalled();
    if (field === 'assigned_to_last_name') {
      expect(masked.users).toEqual([]);
      expect(masked.assignedUser).toBeNull();
    }
    if (field === 'contact_name') expect(masked.contact).toBeUndefined();
  });

  it('searches only visible indexed text, with project and tenant isolation', async () => {
    for (const term of ['Projectcryptonium', 'Phasevanadium', 'Taskxenolith', 'Taskbodyxylophone', '1.2.1']) {
      expect(await searchProjectListIds(term)).toEqual([project]);
    }
    mask('projects.project_name', 'project_phases.phase_name', 'project_tasks.task_name', 'project_tasks.description', 'project_tasks.wbs_code');
    for (const term of ['Projectcryptonium', 'Phasevanadium', 'Taskxenolith', 'Taskbodyxylophone', '1.2.1']) {
      expect(await searchProjectListIds(term)).toEqual([]);
    }
    expect(await searchProjectListIds('visibleorchard')).toEqual(expect.arrayContaining([project, visibleProject]));
    mask('projects.project_number');
    expect(await searchProjectListIds('visibleorchard')).toEqual([visibleProject]);
    expect(await authorizeProjectIds([project, deniedProject, foreignProject, visibleProject])).toEqual([visibleProject]);
    mask();
    expect(await searchProjectListIds('Taskxenolith')).toEqual([project]);
  });

  it.each([
    ['note', 'note'],
    ['note', 'project_task_comments.note'],
    ['markdown_content', 'markdown_content'],
    ['markdown_content', 'project_task_comments.markdown_content'],
  ] as const)('excludes hidden-only indexed comment %s matches under %s', async (source, alias) => {
    await indexComment(task, source, 'commentmolybdenum');
    await indexComment(visibleTask, source, 'commentzirconium');
    expect(await searchProjectListIds('commentmolybdenum')).toEqual([project]);
    expect(await searchProjectListIds('commentzirconium')).toEqual([visibleProject]);
    mask(alias);
    expect(await searchProjectListIds('commentmolybdenum')).toEqual([]);
    expect(await searchProjectListIds('commentzirconium')).toEqual([visibleProject]);
    expect(await searchProjectListIds('Taskxenolith')).toEqual([project]);
  });

  it('keeps a visible project title searchable when only the qualified description is hidden', async () => {
    await trx()('app_search_index').whereNot('object_type', 'project').delete();
    mask('projects.description');
    expect(await searchProjectListIds('Projectcryptonium')).toEqual([project]);
    expect(await searchProjectListIds('visibleorchard')).toEqual([visibleProject]);
  });

  it('applies the task-sourced project title alias to project titles and child subtitles', async () => {
    await indexComment(task, 'markdown_content', 'commentbismuth');
    expect(await searchProjectListIds('Projectcryptonium')).toEqual([project]);
    expect(await searchProjectListIds('commentbismuth')).toEqual([project]);
    mask('project_tasks.project_name');
    expect(await searchProjectListIds('Projectcryptonium')).toEqual([]);
    expect(await searchProjectListIds('Phasevanadium')).toEqual([project]);
    // Indexed comment text is excluded under parent redaction because it can repeat hidden values.
    expect(await searchProjectListIds('commentbismuth')).toEqual([]);
    const hydrated = await loadProjectListItemsByIds(await searchProjectListIds('Phasevanadium'));
    expect(hydrated).toMatchObject({ projects: [{ project_id: project, project_name: 'Project' }] });
    expect(JSON.stringify(hydrated)).not.toContain('Projectcryptonium');
  });

  it('suppresses a project across tasks and dependencies without losing visible tasks or edges', async () => {
    expect(await getTaskDependencies(task)).toMatchObject({ predecessors: [{ dependency_id: crossEdge }], successors: [{ dependency_id: internalEdge }] });
    mask('projects.project_number');
    expect(await getProjectTaskData(project)).not.toHaveProperty('tasks');
    expect(await getTaskById(task)).not.toHaveProperty('task_id');
    expect(await getProjectTaskData(visibleProject)).toMatchObject({ tasks: [{ task_id: visibleTask }], taskDependencies: {} });
    expect(await getTaskDependencies(visibleTask)).toEqual({ predecessors: [], successors: [] });
  });

  it('loads only the selected phase from PostgreSQL as other phases grow', async () => {
    const tenant = state.tenant;
    const siblingPhase = randomUUID();
    const siblingTask = randomUUID();
    const otherSiblingTask = randomUUID();
    const siblingEdge = randomUUID();
    await trx()('project_phases').insert([
      { tenant, project_id: project, phase_id: siblingPhase, order_key: 'a1' },
      { tenant: otherTenant, project_id: foreignProject, phase_id: phase, order_key: 'a0' },
    ]);
    await trx()('project_tasks').where({ tenant, task_id: third }).update({ order_key: 'Zz' });
    await trx()('project_tasks').insert([
      { tenant, task_id: siblingTask, phase_id: siblingPhase, task_name: 'Sibling endpoint', order_key: 'a0', project_status_mapping_id: mapping },
      { tenant, task_id: otherSiblingTask, phase_id: siblingPhase, task_name: 'Other sibling task', order_key: 'a1', project_status_mapping_id: mapping },
      { tenant: otherTenant, task_id: randomUUID(), phase_id: phase, task_name: 'Foreign task', order_key: 'Zz', project_status_mapping_id: mapping },
    ]);
    await trx()('project_task_dependencies').insert({
      tenant, dependency_id: siblingEdge, predecessor_task_id: task, successor_task_id: siblingTask, dependency_type: 'blocks',
    });
    await trx()('task_checklist_items').insert([
      { tenant, task_id: task, item_name: 'Selected checklist item' },
      { tenant, task_id: siblingTask, item_name: 'Sibling checklist item' },
    ]);

    const selectedIds = [third, second, task];
    const projections: Array<{ sql: string; bindings: unknown[]; rows: Array<{
      task_id: string; phase_id: string | null; task_name: string; wbs_code: string | null;
      project_status_mapping_id: string | null; status_name: string | null;
    }> }> = [];
    const captureProjection = (rows: (typeof projections)[number]['rows'], query: { sql: string; bindings: unknown[] }) => {
      // Endpoint projections use task_id IN (...). Capture the phase reader's primary result at the Knex boundary.
      if (query.sql.includes('from "project_tasks" inner join "project_phases"')
          && !query.sql.includes('"project_tasks"."task_id" in (')) {
        projections.push({ ...query, rows });
      }
    };
    const extraIds = Array.from({ length: 24 }, () => randomUUID());
    trx().on('query-response', captureProjection);
    try {
      const initial = await getTasksForPhase(phase);
      expect(initial).toMatchObject({
        tasks: [
          { task_id: third, order_key: 'Zz' }, { task_id: second, order_key: 'a0' }, { task_id: task, order_key: 'a2' },
        ],
        checklistItems: { [task]: [{ item_name: 'Selected checklist item' }] },
        taskDependencies: { [task]: {
          predecessors: [{ dependency_id: crossEdge }],
          successors: expect.arrayContaining([
            expect.objectContaining({ dependency_id: internalEdge }),
            expect.objectContaining({ dependency_id: siblingEdge, successor_task: { task_id: siblingTask, task_name: 'Sibling endpoint', wbs_code: null, task_type_key: null } }),
          ]),
        } },
      });
      expect(initial).not.toHaveProperty(['checklistItems', siblingTask]);
      expect(initial).not.toHaveProperty(['taskDependencies', siblingTask]);

      await trx()('project_tasks').insert(extraIds.map((task_id, index) => ({
        tenant, task_id, phase_id: siblingPhase, task_name: `Extra sibling task ${index}`, project_status_mapping_id: mapping,
      })));
      expect(await getTasksForPhase(phase)).toEqual(initial);
      expect(projections.map(({ rows }) => rows.length)).toEqual([3, 3]);
      for (const { sql, bindings, rows } of projections) {
        expect(sql).toContain('where "project_tasks"."tenant" = $1 and "project_phases"."project_id" = $2 and "project_tasks"."phase_id" = $3');
        expect(bindings).toEqual([tenant, project, phase]);
        expect(rows.map(row => row.task_id)).toEqual(selectedIds);
      }

      mask('project_tasks.phase_id', 'project_tasks.task_name', 'wbs_code', 'selectedStatus');
      const redactedTasks = selectedIds.map(task_id => ({
        task_id, phase_id: null, task_name: 'Project task', wbs_code: null, project_status_mapping_id: null, status_name: null,
      }));
      expect(await getTasksForPhase(phase)).toMatchObject({ tasks: redactedTasks });
      expect(projections).toHaveLength(3);
      expect(projections[2].rows).toMatchObject(redactedTasks);
    } finally {
      trx().off('query-response', captureProjection);
    }

    mask();
    const allProjectTaskIds = [...selectedIds, siblingTask, otherSiblingTask, ...extraIds.sort()];
    for (const result of [await getProjectTaskData(project), await getAllProjectTasksForListView(project)]) {
      expect(result).toMatchObject({ tasks: allProjectTaskIds.map(task_id => ({ task_id })) });
    }
  });

  it('keeps empty, denied and mismatched phase reads safe', async () => {
    const emptyPhase = randomUUID();
    const foreignPhase = randomUUID();
    const mismatchedPhase = randomUUID();
    await trx()('project_phases').insert([
      { tenant: state.tenant, phase_id: emptyPhase, project_id: project },
      { tenant: otherTenant, phase_id: foreignPhase, project_id: foreignProject },
      { tenant: state.tenant, phase_id: mismatchedPhase, project_id: foreignProject },
    ]);
    expect(await getTasksForPhase(emptyPhase)).toEqual({
      tasks: [], ticketLinks: {}, taskResources: {}, taskDependencies: {}, checklistItems: {}, taskTags: {},
    });
    expect(await getTasksForPhase(deniedPhase)).toEqual({ actionError: 'Task not found' });
    expect(await getTasksForPhase(foreignPhase)).toEqual({ actionError: 'Project phase not found' });
    expect(await getTasksForPhase(mismatchedPhase)).toEqual({ actionError: 'Task not found' });
  });

  it.each([
    { view: 'board', read: () => getProjectTaskData(project) },
    { view: 'list', read: () => getAllProjectTasksForListView(project) },
    { view: 'phase', read: () => getTasksForPhase(phase) },
  ])('executes one endpoint identity query for populated $view dependencies regardless of endpoint count', async ({ read }) => {
    // Tag read authorization has its own task-to-project identity query.
    mask('project_tasks.tags');
    const identityQueries: Array<{ sql: string; bindings: unknown[] }> = [];
    // Count successful identity statements on the transaction, excluding the masked task projections.
    const countIdentityQuery = (_response: unknown, query: (typeof identityQueries)[number]) => {
      if (query.sql.includes('from "project_tasks" as "pt" inner join "project_phases" as "pp"')
          && query.sql.split(' from ', 1)[0].includes('"pp"."project_id"')) {
        identityQueries.push(query);
      }
    };
    trx().on('query-response', countIdentityQuery);
    try {
      const small = await read();
      expect(small).toMatchObject({
        taskDependencies: { [task]: {
          predecessors: [{ dependency_id: crossEdge }],
          successors: [{ dependency_id: internalEdge }],
        } },
      });
      const smallCount = identityQueries.length;
      identityQueries.length = 0;

      const linkedTaskIds = Array.from({ length: 32 }, () => randomUUID());
      await trx()('project_tasks').insert(linkedTaskIds.map((task_id, index) => ({
        tenant: state.tenant, task_id, phase_id: phase, task_name: `Linked task ${index}`,
        project_status_mapping_id: mapping,
      })));
      const linkedEdges = linkedTaskIds.map((successor_task_id) => ({
        tenant: state.tenant, dependency_id: randomUUID(), predecessor_task_id: task, successor_task_id,
        dependency_type: 'blocks',
      }));
      await trx()('project_task_dependencies').insert(linkedEdges);

      const large = await read();
      expect(large).toHaveProperty(['taskDependencies', task, 'successors']);
      if (!('taskDependencies' in large)) throw new Error('Expected populated task dependencies');
      expect(large.taskDependencies[task].successors.map((edge) => edge.dependency_id).sort())
        .toEqual([internalEdge, ...linkedEdges.map((edge) => edge.dependency_id)].sort());
      const largeQueries = identityQueries.splice(0);

      await trx()('project_task_dependencies').delete();
      expect(await read()).toMatchObject({ taskDependencies: {} });

      expect([smallCount, largeQueries.length, identityQueries.length]).toEqual([1, 1, 0]);
      // The shared endpoint and edges present in both directions bind each task ID only once.
      expect(largeQueries[0].bindings.filter((value) => value !== state.tenant).sort())
        .toEqual([task, second, visibleTask, ...linkedTaskIds].sort());
    } finally {
      trx().off('query-response', countIdentityQuery);
    }
  });

  it('applies each endpoint project policy in both directions and omits unresolved endpoints', async () => {
    const tenant = state.tenant;
    const crossSuccessorEdge = randomUUID();
    const foreignTask = randomUUID();
    const foreignPhase = randomUUID();
    const taskWithForeignPhase = randomUUID();
    const phaseWithForeignProject = randomUUID();
    const taskWithForeignProject = randomUUID();
    await trx()('project_phases').insert([
      { tenant: otherTenant, phase_id: foreignPhase, project_id: visibleProject },
      { tenant, phase_id: phaseWithForeignProject, project_id: foreignProject },
    ]);
    await trx()('project_tasks').insert([
      { tenant: otherTenant, task_id: foreignTask, phase_id: visiblePhase, project_status_mapping_id: visibleMapping },
      { tenant, task_id: taskWithForeignPhase, phase_id: foreignPhase, project_status_mapping_id: visibleMapping },
      { tenant, task_id: taskWithForeignProject, phase_id: phaseWithForeignProject, project_status_mapping_id: visibleMapping },
    ]);
    await trx()('project_task_dependencies').insert([
      { tenant, dependency_id: crossSuccessorEdge, predecessor_task_id: second, successor_task_id: visibleTask, dependency_type: 'blocks' },
      ...[deniedTask, foreignTask, taskWithForeignPhase, taskWithForeignProject, randomUUID()].flatMap((endpoint) => [
        { tenant, dependency_id: randomUUID(), predecessor_task_id: endpoint, successor_task_id: task, dependency_type: 'blocks' },
        { tenant, dependency_id: randomUUID(), predecessor_task_id: second, successor_task_id: endpoint, dependency_type: 'blocks' },
      ]),
      { tenant: otherTenant, dependency_id: randomUUID(), predecessor_task_id: task, successor_task_id: second, dependency_type: 'blocks' },
    ]);

    const endpoint = (direction: 'predecessor' | 'successor', id: string, name: unknown, wbs: string | null) => ({
      [`${direction}_task_name`]: name,
      [`${direction}_wbs_code`]: wbs,
      [`${direction}_task_wbs_code`]: wbs,
      [`${direction}_task`]: { task_id: id, task_name: name, wbs_code: wbs },
    });
    const readDependencies = async () => {
      const result = await getProjectTaskData(project);
      if (!('taskDependencies' in result)) throw new Error('Expected populated task dependencies');
      return result.taskDependencies;
    };
    const unrestricted = await readDependencies();
    expect(unrestricted).toMatchObject({
      [task]: {
        predecessors: [{
          dependency_id: crossEdge, notes: 'Cross-project notes', lead_lag_days: 6,
          ...endpoint('predecessor', visibleTask, 'Visible endpoint', '2.1.1'),
          ...endpoint('successor', task, 'Taskxenolith', '1.2.1'),
        }],
        successors: [{ dependency_id: internalEdge }],
      },
      [second]: {
        predecessors: [{ dependency_id: internalEdge }],
        successors: [{
          dependency_id: crossSuccessorEdge,
          ...endpoint('predecessor', second, 'Second task', '1.2.2'),
          ...endpoint('successor', visibleTask, 'Visible endpoint', '2.1.1'),
        }],
      },
    });
    expect(Object.keys(unrestricted).sort()).toEqual([task, second].sort());

    mask('project_tasks.task_name');
    state.masks.set(visibleProject, ['project_tasks.wbs_code']);
    const restricted = await readDependencies();
    expect(restricted).toMatchObject({
      [task]: { predecessors: [{
        dependency_id: crossEdge,
        ...endpoint('predecessor', visibleTask, 'Visible endpoint', null),
        ...endpoint('successor', task, expect.any(String), '1.2.1'),
      }] },
      [second]: { successors: [{
        dependency_id: crossSuccessorEdge,
        ...endpoint('predecessor', second, expect.any(String), '1.2.2'),
        ...endpoint('successor', visibleTask, 'Visible endpoint', null),
      }] },
    });
    expect(JSON.stringify(restricted)).not.toMatch(/Taskxenolith|Second task|2\.1\.1/);

    state.deny.add(visibleProject);
    const denied = await readDependencies();
    expect(denied[task].predecessors).toEqual([]);
    expect(denied[second].successors).toEqual([]);
    expect(denied[task].successors).toMatchObject([{ dependency_id: internalEdge }]);

    state.deny.delete(visibleProject);
    state.masks.clear();
    expect(await readDependencies()).toEqual(unrestricted);
  });

  it.each(['phase_id', 'project_phases.phase_id'])('does not expose %s as a status-map key', async alias => {
    expect(await getProjectStatusesByPhase(project)).toMatchObject({ [phase]: [{ project_status_mapping_id: mapping }] });
    mask(alias);
    expect(await getProjectStatusesByPhase(project)).toEqual({});
    mask('selectedStatus');
    expect(await getProjectStatusesByPhase(project)).toEqual({ [phase]: [] });
  });

  it.each(['project_tasks.tags', 'fields.values.project_tasks.*.tags', 'project_tasks.task_id'])(
    'filters populated generic tag reads for %s', async alias => {
      expect(await findTagById(tagMapping)).toMatchObject({ tag_text: 'Private task tag' });
      mask(alias);
      expect(await findTagById(tagMapping)).toBeUndefined();
      const mixed = await findTagsByEntityIds([task, visibleTask], 'project_task');
      expect(mixed).toMatchObject([{ tag_text: 'Visible task tag' }]);
      expect(await findAllTagsByType('project_task')).toMatchObject([{ tag_text: 'Visible task tag' }]);
      const all = JSON.stringify(await getAllTags());
      expect(all).toContain('Ticket tag');
      expect(all).not.toContain('Private task tag');
      const activities = await loadAuthorizedProjectTaskActivities(trx(), state.tenant, { user_id: state.actor } as never, [
        { taskId: task, projectId: project }, { taskId: visibleTask, projectId: visibleProject },
      ]);
      expect(activities.find(({ task: row }) => row.task_id === visibleTask)?.taskTagsHidden).toBe(false);
      if (alias.endsWith('tags')) expect(activities.find(({ task: row }) => row.task_id === task)?.taskTagsHidden).toBe(true);
      else expect(activities).toHaveLength(1);
    },
  );

  it('filters activity membership before calculating totals and pages', async () => {
    await trx()('project_tasks').whereIn('task_id', [task, visibleTask, deniedTask]).update({ assigned_to: state.actor });
    const reader = { user_id: state.actor, user_type: 'internal', tenant: state.tenant };
    const visibleTagId = await trx()('tag_mappings').where({ tagged_id: visibleTask }).pluck<string[]>('tag_id');
    const filters = { types: [ActivityType.PROJECT_TASK], projectTaskTagIds: [tag, ...visibleTagId] };
    expect(await fetchUserActivitiesForApi(reader, state.tenant, filters, 1, 1)).toMatchObject({ totalCount: 2, pageCount: 2 });
    mask('project_tasks.*.tags');
    expect(await fetchUserActivitiesForApi(reader, state.tenant, filters, 1, 1)).toMatchObject({
      totalCount: 1, pageCount: 1, activities: [{ id: visibleTask }],
    });
    expect(await fetchUserActivitiesForApi(reader, state.tenant, filters, 2, 1)).toMatchObject({
      totalCount: 1, pageCount: 1, activities: [],
    });
    expect(await fetchUserActivitiesForApi(reader, state.tenant, { ...filters, projectTaskTagIds: [tag] }, 1, 1))
      .toMatchObject({ totalCount: 0, pageCount: 0, activities: [] });
    mask('custom_name');
    expect(await fetchUserActivitiesForApi(reader, state.tenant, filters, 1, 10)).toMatchObject({
      totalCount: 2,
      activities: expect.arrayContaining([expect.objectContaining({ id: task, status: 'Hidden', statusMappingId: null })]),
    });
  });

  it('does not query project tag mappings when tag read is denied', async () => {
    const sql: string[] = [];
    const record = ({ sql: query }: { sql: string }) => sql.push(query);
    trx().on('query', record);
    try {
      state.permissions.tagRead = false;
      expect(await loadProjectListItemsByIds([project])).toMatchObject({ projects: [{ project_id: project }], metadata: { projectTags: {} } });
      expect(sql.join(' ')).not.toContain('tag_mappings');
      state.permissions.tagRead = true;
      expect(await loadProjectListItemsByIds([project])).toMatchObject({ metadata: { projectTags: { [project]: [{ tag_text: 'Project tag' }] } } });
    } finally { trx().off('query', record); }
  });

  it.each(['dependencies', 'project_tasks.dependencies'])('omits populated dependency edges and metadata for %s', async alias => {
    expect(await getTaskDependencies(task)).toMatchObject({ successors: [{ dependency_id: internalEdge, notes: 'Private edge notes', lead_lag_days: 3 }] });
    mask(alias);
    for (const result of [await getProjectTaskData(project), await getTasksForPhase(phase), await getAllProjectTasksForListView(project)]) {
      expect(result).toMatchObject({ tasks: expect.arrayContaining([expect.objectContaining({ task_id: task })]), taskDependencies: {} });
      expect(JSON.stringify(result)).not.toContain(internalEdge);
    }
    expect(await getTaskDependencies(task)).toEqual({ predecessors: [], successors: [] });
  });

  it.each([
    'selectedStatus', 'custom_name', 'standard_status_id', 'statusMappingId', 'mapping_id', 'project_status_mapping_id',
    'project_tasks.status_name', 'project_tasks.is_closed', 'project_tasks.status_color', 'closed',
  ])(
    'projects status identifiers and values together under %s', async alias => {
      expect(await getProjectTaskStatuses(project, phase)).toMatchObject([{ project_status_mapping_id: mapping }]);
      expect(await getTaskById(task)).toMatchObject({ status_name: 'Private status label', project_status_mapping_id: mapping });
      mask(alias);
      expect(await getProjectTaskStatuses(project, phase)).toEqual([]);
      expect(await getProjectStatusMappings(project, phase)).toEqual([]);
      expect(await getProjectStatusesByPhase(project)).toEqual({ [phase]: [] });
      expect(await getProjectMetadata(project)).toMatchObject({ statuses: [] });
      expect(JSON.stringify(await getProjectTreeData(project))).not.toContain(mapping);
      expect(JSON.stringify(await getProjectsWithPhases())).not.toContain(mapping);
      const hiddenStatus = { status_hidden: true, status_name: null, is_closed: null, status_color: null, project_status_mapping_id: null };
      expect(await getTaskById(task)).toMatchObject(hiddenStatus);
      expect(await getTaskWithDetails(task)).toMatchObject({ ...hiddenStatus, status_id: null });
      expect(await getProjectTaskData(project)).toMatchObject({ tasks: expect.arrayContaining([expect.objectContaining(hiddenStatus)]) });
      expect(await getAllProjectTasksForListView(project)).toMatchObject({ statuses: [] });
      const [activity] = await loadAuthorizedProjectTaskActivities(trx(), state.tenant, { user_id: state.actor } as never, [{ taskId: task, projectId: project }]);
      expect(activity).toMatchObject({ statusHidden: true, statusName: null, task: { project_status_mapping_id: null } });
      const taskName = 'Status protected at creation';
      const result = await addTaskToPhase(phase, {
        task_name: taskName, project_status_mapping_id: visibleMapping,
      } as never, []);
      const stored = await trx()('project_tasks').where({ tenant: state.tenant, task_name: taskName }).first();
      if (alias === 'project_status_mapping_id') {
        expect(result).toHaveProperty('permissionError');
        expect(stored).toBeUndefined();
      } else {
        expect(result).toMatchObject(hiddenStatus);
        expect(stored).toMatchObject({ project_status_mapping_id: mapping });
      }
    },
  );

  it.each([
    ['projects.project_name', 'project_name', 'Project'],
    ['description', 'description', null],
    ['start_date', 'start_date', null],
    ['end_date', 'end_date', null],
    ['budgeted_hours', 'budgeted_hours', null],
    ['assigned_user_name', 'assigned_to', null],
    ['contacts.full_name', 'contact_name_id', null],
    ['clients.client_name', 'client_id', ''],
  ])('preserves persisted %s on unrelated edits and rejects explicit writes to it', async (alias, field, value) => {
    mask(alias);
    const before = await trx()('projects').where({ project_id: project }).first();
    expect(await updateProject(project, { [field]: value })).toHaveProperty('permissionError');
    expect(await updateProject(project, { is_inactive: true })).toMatchObject({ is_inactive: true });
    const after = await trx()('projects').where({ project_id: project }).first();
    expect(after[field]).toEqual(before[field]);
    mask();
    expect(await updateProject(project, { description: null, assigned_to: null, budgeted_hours: null })).toMatchObject({
      description: null, assigned_to: null, budgeted_hours: null,
    });
  });

  it('persists and returns a server-generated hierarchical WBS for unrestricted creation', async () => {
    const response = await addTaskToPhase(phase, {
      task_name: 'New project task', wbs_code: '99.99', project_status_mapping_id: mapping,
    } as never, []);
    const expected = {
      phase_id: phase, task_name: 'New project task', wbs_code: '1.2.4', project_status_mapping_id: mapping,
    };
    expect(response).toMatchObject(expected);
    expect(response).not.toHaveProperty('status_hidden');
    expect(await trx()('project_tasks').where({ tenant: state.tenant, task_name: expected.task_name }).first())
      .toMatchObject(expected);
    expect(await getTasksForPhase(phase)).toMatchObject({ tasks: expect.arrayContaining([expect.objectContaining(expected)]) });
  });

  it.each([
    { fields: ['wbs_code'], mappingId: mapping },
    { fields: ['tasks.*.wbs_code', 'selectedStatus'], mappingId: undefined },
  ])('refuses a read-redacted generated WBS without persistence for $fields', async ({ fields, mappingId }) => {
    const tasks = () => trx()('project_tasks').where({ tenant: state.tenant }).orderBy('task_id');
    const checklist = () => trx()('task_checklist_items').where({ tenant: state.tenant }).orderBy('checklist_item_id');
    const beforeTasks = await tasks();
    const beforeChecklist = await checklist();
    mask(...fields);

    const response = await addTaskToPhase(phase, {
      task_name: 'Refused project task', project_status_mapping_id: mappingId,
    } as never, [{
      item_name: 'Refused checklist item', description: null, assigned_to: null, due_date: null, completed: false, order_number: 1,
    }]);

    expect(await tasks()).toEqual(beforeTasks);
    expect(await checklist()).toEqual(beforeChecklist);
    expect(response).toEqual({
      permissionError: 'You don’t have permission to create tasks in this project because task numbering is restricted. Contact your administrator for access.',
      messageKey: 'projects:errors.permissions.createTaskNumbering',
    });
    expect(registerAfterCommit).not.toHaveBeenCalled();
  });

  it('admits update-only creation without returning task data and handles a missing status', async () => {
    state.permissions.projectRead = false;
    const input = { task_name: 'Update-only task', wbs_code: '' } as never;
    expect(await addTaskToPhase(phase, input, [])).toBeNull();
    expect(await trx()('project_tasks').where({ task_name: 'Update-only task' }).first()).toMatchObject({ project_status_mapping_id: mapping });
    state.permissions.projectRead = true;
    mask('custom_name');
    await trx()('project_status_mappings').where({ project_status_mapping_id: mapping }).update({ is_visible: false });
    expect(await addTaskToPhase(phase, { ...input as object, task_name: 'Refused task' } as never, [])).toHaveProperty('permissionError');
    expect(await trx()('project_tasks').where({ task_name: 'Refused task' }).first()).toBeUndefined();
  });

  it.each([
    ['project_tasks.wbs_code', true],
    ['task_checklist_items.item_name', false],
    ['tasks.*.description', false],
    ['project_tasks.status_name', false],
  ])('preserves populated fields and checklist rows on an edit with %s masked', async (alias, checklistVisible) => {
    await trx()('project_tasks').where({ task_id: task }).update({
      assigned_to: state.actor, estimated_hours: 120, service_id: randomUUID(),
    });
    await trx()('task_checklist_items').insert({
      tenant: state.tenant, task_id: task, item_name: 'Existing item', completed: true, order_number: 1,
    });
    const before = await trx()('project_tasks').where({ task_id: task }).first();
    const items = await trx()('task_checklist_items').where({ task_id: task });
    mask(alias);
    expect(await getTaskChecklistItems(task)).toEqual(checklistVisible ? items : []);
    expect(await updateTaskWithChecklist(task, { task_name: 'Edited title', service_id: undefined }))
      .toMatchObject({ task_id: task, task_name: 'Edited title' });
    expect(await trx()('project_tasks').where({ task_id: task }).first()).toMatchObject({
      ...before, task_name: 'Edited title', updated_at: expect.any(Date),
    });
    expect(await trx()('task_checklist_items').where({ task_id: task })).toEqual(items);

    if (!checklistVisible) {
      const protectedFields = alias.endsWith('description') ? { description: null } :
        alias.endsWith('status_name') ? { project_status_mapping_id: visibleMapping } : { checklist_items: [] };
      expect(await updateTaskWithChecklist(task, protectedFields)).toHaveProperty('permissionError');
      expect(await trx()('project_tasks').where({ task_id: task }).first()).toMatchObject({
        ...before, task_name: 'Edited title', updated_at: expect.any(Date),
      });
      expect(await trx()('task_checklist_items').where({ task_id: task })).toEqual(items);
    }

    mask();
    expect(await updateTaskWithChecklist(task, { checklist_items: [], description: null, service_id: null }))
      .toMatchObject({ task_id: task, description: null, service_id: null });
    expect(await trx()('task_checklist_items').where({ task_id: task })).toEqual([]);
    expect(await trx()('project_tasks').where({ task_id: task }).first()).toMatchObject({ description: null, service_id: null });
  });

  it.each(['same-project', 'cross-project phase overrides only', 'cross-project phase overrides with defaults', 'cross-project defaults only', 'denied destination', 'destination identity masked', 'update-only'])('enforces the destination read decision for a move (%s)', async (kind) => {
    const destination = kind === 'same-project' ? project : visibleProject;
    const targetPhase = kind === 'same-project' ? randomUUID() : visiblePhase;
    const targetMapping = kind === 'same-project' ? randomUUID() : visibleMapping;
    if (kind === 'same-project') {
      await trx()('project_phases').insert({
        tenant: state.tenant, project_id: project, phase_id: targetPhase, phase_name: 'Target', wbs_code: '1.3',
      });
      await trx()('project_status_mappings').insert({
        tenant: state.tenant, project_id: project, phase_id: targetPhase, project_status_mapping_id: targetMapping,
        status_id: status, is_standard: false, custom_name: 'Private status label', is_visible: true,
      });
    } else {
      mask('tasks.*.due_date');
      if (kind === 'cross-project defaults only') {
        await trx()('project_status_mappings').where({ project_status_mapping_id: visibleMapping }).update({ phase_id: null });
      }
      if (kind === 'cross-project phase overrides with defaults') {
        await trx()('project_status_mappings').insert({
          tenant: state.tenant, project_id: visibleProject, phase_id: null, project_status_mapping_id: randomUUID(),
          status_id: status, is_standard: false, custom_name: 'Private status label', is_visible: true,
        });
      }
    }
    await trx()('project_tasks').where({ task_id: task }).update({ due_date: '2026-03-01', estimated_hours: 120 });
    const storedTask = () => trx()('project_tasks').where({ tenant: state.tenant, task_id: task }).first();
    const before = await storedTask();
    state.denyUpdate.add(destination);
    expect(await moveTaskToPhase(task, targetPhase)).toHaveProperty('permissionError');
    expect(await storedTask()).toEqual(before);
    state.denyUpdate.delete(destination);

    state.masks.set(destination, ['wbs_code']);
    const refusal = await moveTaskToPhase(task, targetPhase);
    expect(await storedTask()).toEqual(before);
    expect.soft(refusal).toEqual({
      permissionError: 'You don’t have permission to move this task because phase numbering is restricted. Contact your administrator for access.',
      messageKey: 'projects:errors.permissions.moveTaskNumbering',
    });

    state.masks.set(destination, ['tasks.*.description', 'status_name']);
    if (kind === 'denied destination') state.deny.add(destination);
    if (kind === 'destination identity masked') state.masks.get(destination)!.push('projects.project_number');
    if (kind === 'update-only') state.permissions.projectRead = false;

    const moved = await moveTaskToPhase(task, targetPhase);
    const stored = await storedTask();
    if (kind === 'denied destination') {
      expect(moved).toMatchObject({ actionError: 'Task not found' });
      expect(stored).toEqual(before);
      return;
    }
    expect(stored).toMatchObject({
      phase_id: targetPhase, project_status_mapping_id: targetMapping,
      wbs_code: kind === 'same-project' ? '1.3.1' : '2.1.2',
      description: 'Taskbodyxylophone', estimated_hours: '120',
    });
    expect(stored.order_key).toEqual(expect.any(String));
    if (kind !== 'same-project') expect(stored.order_key > 'a0').toBe(true);
    if (kind === 'destination identity masked' || kind === 'update-only') expect(moved).toBeNull();
    else expect(moved).toMatchObject({
      task_id: task, phase_id: targetPhase, description: null, wbs_code: stored.wbs_code, estimated_hours: stored.estimated_hours,
      due_date: expect.any(Date), project_status_mapping_id: null, status_name: null, status_hidden: true,
      order_key: stored.order_key,
    });
    state.permissions.projectRead = true;
    state.masks.delete(destination);
    expect(await getTaskById(task)).toMatchObject({
      phase_id: targetPhase, wbs_code: stored.wbs_code, project_status_mapping_id: targetMapping,
    });
  });

  it('accepts explicit destination phase mappings and rejects defaults shadowed by phase overrides', async () => {
    const defaultMapping = randomUUID();
    const siblingMapping = randomUUID();
    const siblingPhase = randomUUID();
    await trx()('project_phases').insert({
      tenant: state.tenant, project_id: visibleProject, phase_id: siblingPhase, phase_name: 'Sibling phase', wbs_code: '2.2',
    });
    await trx()('project_status_mappings').insert([
      { tenant: state.tenant, project_id: visibleProject, phase_id: null, project_status_mapping_id: defaultMapping,
        status_id: status, is_standard: false, custom_name: 'Default status', is_visible: true },
      { tenant: state.tenant, project_id: visibleProject, phase_id: siblingPhase, project_status_mapping_id: siblingMapping,
        status_id: status, is_standard: false, custom_name: 'Sibling status', is_visible: true },
    ]);
    state.masks.set(visibleProject, ['tasks.*.description']);
    const before = await trx()('project_tasks').where({ task_id: task }).first();
    for (const invalidMapping of [defaultMapping, siblingMapping, mapping, randomUUID()]) {
      expect(await moveTaskToPhase(task, visiblePhase, invalidMapping)).toMatchObject({ actionError: 'Target status not found' });
      expect(await trx()('project_tasks').where({ task_id: task }).first()).toEqual(before);
    }
    expect(await moveTaskToPhase(task, visiblePhase, visibleMapping)).toMatchObject({
      task_id: task, phase_id: visiblePhase, project_status_mapping_id: visibleMapping, description: null, wbs_code: '2.1.2',
    });
    expect(await trx()('project_tasks').where({ task_id: task }).first()).toMatchObject({
      phase_id: visiblePhase, project_status_mapping_id: visibleMapping, description: before.description, wbs_code: '2.1.2',
    });
  });

  it('changes visible status within a phase without renumbering the task', async () => {
    const nextMapping = randomUUID();
    await trx()('project_status_mappings').insert({
      tenant: state.tenant, project_id: project, phase_id: phase, project_status_mapping_id: nextMapping,
      status_id: status, is_standard: false, custom_name: 'Review', is_visible: true,
    });
    mask('statusName');
    await expect(moveTaskToPhase(task, phase, nextMapping)).resolves.toHaveProperty('permissionError');
    await expect(updateTaskStatus(task, nextMapping)).resolves.toHaveProperty('permissionError');
    expect(await trx()('project_tasks').where({ task_id: task }).first()).toMatchObject({
      phase_id: phase, wbs_code: '1.2.1', project_status_mapping_id: mapping, order_key: 'a2',
    });
    mask();
    const updated = await moveTaskToPhase(task, phase, nextMapping);
    const stored = await trx()('project_tasks').where({ task_id: task }).first();
    expect(stored).toMatchObject({ phase_id: phase, wbs_code: '1.2.1', project_status_mapping_id: nextMapping });
    expect(updated).toMatchObject({
      task_id: task, phase_id: phase, wbs_code: '1.2.1', project_status_mapping_id: nextMapping,
      status_name: 'Review', order_key: stored.order_key,
    });
  });

  it('resolves direct phase reads with null during project denial and restores populated values', async () => {
    const expected = { phase_id: phase, project_id: project, phase_name: 'Phasevanadium', order_key: 'a0', wbs_code: '1.2' };
    const original = await getProjectPhase(phase);
    expect(original).toMatchObject(expected);

    mask('project_phases.wbsCode');
    await expect(getProjectPhase(phase)).resolves.toEqual({ ...original, wbs_code: null });

    state.deny.add(project);
    await expect(getProjectPhase(phase)).resolves.toBeNull();

    state.deny.delete(project);
    state.masks.delete(project);
    await expect(getProjectPhase(phase)).resolves.toEqual(original);
  });

  it('resolves direct phase reads with null when project read permission is absent', async () => {
    state.permissions.projectRead = false;
    await expect(getProjectPhase(phase)).resolves.toBeNull();
  });

  it('resolves direct phase reads with null for missing phases and inaccessible parents', async () => {
    const foreignPhase = randomUUID();
    const orphanPhase = randomUUID();
    await trx()('project_phases').insert([
      { tenant: otherTenant, project_id: foreignProject, phase_id: foreignPhase, phase_name: 'Foreign phase', wbs_code: '4.1' },
      { tenant: state.tenant, project_id: foreignProject, phase_id: orphanPhase, phase_name: 'Orphan phase', wbs_code: '4.2' },
    ]);

    await expect(getProjectPhase(randomUUID())).resolves.toBeNull();
    await expect(getProjectPhase(foreignPhase)).resolves.toBeNull();
    await expect(getProjectPhase(orphanPhase)).resolves.toBeNull();
  });

  it('propagates database failures from direct phase reads', async () => {
    await trx().raw('ALTER TABLE pg_temp.project_phases RENAME COLUMN wbs_code TO unavailable_column');
    await expect(getProjectPhase(phase)).rejects.toMatchObject({ code: '42703' });
  });

  it.each([
    null, 'wbs_code', 'wbsCode', 'project_phases.wbs_code', 'project_phases.wbsCode',
    'fields.values.project_phases.wbs_code', 'fields.values.project_phases.wbsCode',
    'values.wbs_code', 'values.wbsCode', 'project_phases.*.wbs_code', 'project_phases.*.wbsCode',
    'project_phase.wbs_code', 'project_phase.wbsCode',
  ])('projects populated phase numbering consistently for mask %s', async (field) => {
    const first = '00000000-0000-4000-8000-000000000003';
    const tenth = '00000000-0000-4000-8000-000000000002';
    await trx()('project_phases').insert([
      { tenant: state.tenant, project_id: project, phase_id: first, phase_name: 'First phase', wbs_code: '1.1', order_key: 'a2' },
      { tenant: state.tenant, project_id: project, phase_id: tenth, phase_name: 'Tenth phase', wbs_code: '1.10', order_key: 'Zz' },
    ]);
    // Keep only the phase identifier in scope for the search assertion.
    await trx()('app_search_index').whereNot('object_type', 'project_phase').delete();
    if (field) mask(field);

    const expected = [
      { phase_id: first, phase_name: 'First phase', wbs_code: field ? null : '1.1' },
      { phase_id: phase, phase_name: 'Phasevanadium', wbs_code: field ? null : '1.2' },
      { phase_id: tenth, phase_name: 'Tenth phase', wbs_code: field ? null : '1.10' },
    ];
    if (field) expected.sort((a, b) => a.phase_id.localeCompare(b.phase_id));

    expect.soft(await searchProjectListIds('1.2')).toEqual(field ? [] : [project]);
    expect.soft(await getProjectPhase(phase)).toMatchObject({ wbs_code: field ? null : '1.2' });
    expect.soft(await getProjectMetadata(project)).toMatchObject({ phases: expected });
    expect.soft(await getProjectDetails(project)).toMatchObject({ phases: expected });
    // The picker list types wbs_code as a string, so a hidden number reads blank there (the reference-list parity contract).
    const pickerPhases = expected.map(row => expect.objectContaining({ ...row, wbs_code: row.wbs_code ?? '' }));
    expect.soft(await getProjectsWithPhases()).toEqual(expect.arrayContaining([
      expect.objectContaining({ project_id: project, phases: pickerPhases }),
    ]));
    expect.soft(await getProjectTreeData(project)).toMatchObject([{
      value: project,
      children: expected.map(row => ({ value: row.phase_id, label: row.phase_name })),
    }]);
    expect.soft(await getAllProjectTasksForListView(project)).toMatchObject({ phases: [
      { phase_id: tenth, wbs_code: field ? null : '1.10' },
      { phase_id: phase, wbs_code: field ? null : '1.2' },
      { phase_id: first, wbs_code: field ? null : '1.1' },
    ] });
  });

  it.each(['project', 'project_task'] as const)('keeps independently usable %s definitions and evaluates each mapping', async entityType => {
    const [redacted, visible, denied] = entityType === 'project'
      ? [project, visibleProject, deniedProject]
      : [task, visibleTask, deniedTask];
    const define = async (tag_text: string, taggedIds: string[], reference = false) => {
      const tag_id = randomUUID();
      await trx()('tag_definitions').insert({ tenant: state.tenant, tag_id, tag_text, tagged_type: entityType, background_color: '#123456' });
      for (const tagged_id of taggedIds) {
        await trx()('tag_mappings').insert({ tenant: state.tenant, tag_id, tagged_id, tagged_type: entityType, mapping_id: randomUUID() });
      }
      if (reference) await trx()('tag_references').insert({ tenant: state.tenant, tag_id });
      return tag_id;
    };
    await define('Reference only', [], true);
    await define('Denied only', [denied]);
    await define('Redacted only', [redacted]);
    await define('Mixed access', [denied, redacted, visible]);
    const reselect = await define('Reselect', [visible]);
    mask('tags');
    const assertSuggestions = async () => {
      const result = await findAllTagsByType(entityType);
      expect(result).toEqual(expect.arrayContaining(['Reference only', 'Mixed access', 'Reselect']
        .map(tag_text => expect.objectContaining({ tag_text }))));
      expect(JSON.stringify(result)).not.toMatch(/Denied only|Redacted only/);
      if (entityType === 'project') expect(await getAuthorizedProjectTagSuggestions()).toEqual(result);
    };
    await assertSuggestions();
    if (entityType === 'project_task') state.seatTagScope = [visible, redacted, denied];
    const lastMapping = await trx()('tag_mappings').where({ tag_id: reselect }).first();
    expect(await deleteTag(lastMapping.mapping_id)).toBeUndefined();
    expect(await trx()('tag_mappings').where({ tag_id: reselect })).toEqual([]);
    expect(await trx()('tag_definitions').where({ tag_id: reselect })).toHaveLength(1);
    state.seatTagScope = [visible, redacted, denied];
    await assertSuggestions();
    // Only task-tag writes are admitted for a governed actor.
    if (entityType === 'project') state.seatTagScope = null;
    const reapplied = await createTag({ tagged_id: visible, tagged_type: entityType, tag_text: 'Reselect' });
    expect(reapplied).toMatchObject({ tagged_id: visible, tag_text: 'Reselect' });
    expect(await trx()('tag_mappings').where({ tag_id: reselect })).toEqual([
      expect.objectContaining({ tag_id: reselect, tagged_id: visible }),
    ]);
    await assertSuggestions();
    mask();
    expect(await findAllTagsByType(entityType)).toEqual(expect.arrayContaining([expect.objectContaining({ tag_text: 'Redacted only' })]));
  });

  it.each(['project', 'project_task'] as const)('keeps authorized %s references when inaccessible mappings coexist', async entityType => {
    const [redacted, visible, denied] = entityType === 'project'
      ? [project, visibleProject, deniedProject]
      : [task, visibleTask, deniedTask];
    const mixedReferences = [];
    for (const [tagged_id, label] of [[redacted, 'Redacted'], [denied, 'Denied']] as const) {
      for (const referenced of [false, true]) {
        const tag_id = randomUUID();
        const tag_text = `${label} ${referenced ? 'referenced' : 'mapping only'}`;
        await trx()('tag_definitions').insert({ tenant: state.tenant, tag_id, tag_text, tagged_type: entityType });
        await trx()('tag_mappings').insert({
          tenant: state.tenant, tag_id, tagged_id, tagged_type: entityType, mapping_id: randomUUID(),
        });
        if (referenced) {
          await trx()('tag_references').insert({ tenant: state.tenant, tag_id });
          mixedReferences.push(expect.objectContaining({ tag_id, tag_text, tagged_id: '' }));
        } else {
          await trx()('tag_references').insert({ tenant: otherTenant, tag_id });
        }
      }
    }

    const readSuggestions = async () => {
      const generic = await findAllTagsByType(entityType);
      expect(Array.isArray(generic)).toBe(true);
      if (entityType === 'project') expect(await getAuthorizedProjectTagSuggestions()).toEqual(generic);
      return generic;
    };

    mask('tags');
    const unrestrictedTagScope = await readSuggestions();
    expect(unrestrictedTagScope).toEqual(expect.arrayContaining(mixedReferences));
    expect(JSON.stringify(unrestrictedTagScope)).not.toMatch(/mapping only/);

    state.seatTagScope = [visible, redacted];
    expect(JSON.stringify(await readSuggestions())).not.toMatch(/referenced|mapping only/);
  });

  it.each([
    ['created_at'], ['updated_at'], ['created_at', 'updated_at'],
  ].map(fields => [fields]))('filters activity dates using projected timestamps with %j hidden', async fields => {
    await trx()('project_tasks').whereIn('task_id', [task, visibleTask, deniedTask]).update({
      assigned_to: state.actor, created_at: '2020-01-01T00:00:00Z', updated_at: '2020-01-02T00:00:00Z',
    });
    const reader = { user_id: state.actor, user_type: 'internal', tenant: state.tenant };
    const filter = { types: [ActivityType.PROJECT_TASK] };
    mask(...fields.map(field => `project_tasks.${field}`));
    const masked = {
      id: task,
      createdAt: fields.includes('created_at') ? null : '2020-01-01T00:00:00.000Z',
      updatedAt: fields.includes('updated_at') ? null : '2020-01-02T00:00:00.000Z',
    };
    for (let n = 0; n < 2; n++) {
      expect(await fetchUserActivitiesForApi(reader, state.tenant, filter, 1, 10)).toMatchObject({
        totalCount: 2, pageCount: 1, activities: expect.arrayContaining([expect.objectContaining(masked)]),
      });
    }
    expect(await fetchUserActivitiesForApi(reader, state.tenant, { ...filter, createdAtStart: '2026-01-01T00:00:00Z' }, 1, 1))
      .toMatchObject({ totalCount: 0, pageCount: 0, activities: [] });
    const offsets = { ...filter, createdAtStart: '2020-01-01T05:00:00+05:00', createdAtEnd: '2019-12-31T19:00:00-05:00' };
    const count = fields.includes('created_at') ? 1 : 2;
    expect(await fetchUserActivitiesForApi(reader, state.tenant, offsets, 1, 1)).toMatchObject({ totalCount: count, pageCount: count });
    const secondPage = await fetchUserActivitiesForApi(reader, state.tenant, offsets, 2, 1);
    expect(secondPage.activities).toHaveLength(count - 1);
    mask();
    expect(await fetchUserActivitiesForApi(reader, state.tenant, offsets, 1, 1)).toMatchObject({ totalCount: 2, pageCount: 2 });
  });

  it('re-reads saved phase ordering independently of WBS and UUID order', async () => {
    const orders = async () => Promise.all([getProjectTaskData(project), getAllProjectTasksForListView(project), getTasksForPhase(phase)])
      .then(results => results.map(result => 'tasks' in result ? result.tasks.map(row => row.task_id) : result));
    expect(await orders()).toEqual(Array(3).fill([second, third, task]));
    expect(await reorderTask(third, null, second)).toBeUndefined();
    expect(await orders()).toEqual(Array(3).fill([third, second, task]));
    mask('wbs_code');
    expect(await orders()).toEqual(Array(3).fill([third, second, task]));
  });

  it('computes completion totals only over the tasks and statuses the reader can see', async () => {
    await trx()('statuses').where({ status_id: status }).update({ is_closed: true });
    await trx()('time_entries').insert({ tenant: state.tenant, work_item_id: task, work_item_type: 'project_task', billable_duration: 60 });
    expect(await calculateProjectCompletion(project)).toMatchObject({
      totalTasks: 3, completedTasks: 3, taskCompletionPercentage: 100, spentHours: 1,
    });
    expect(await calculateProjectCompletion(project)).not.toHaveProperty('taskCompletionHidden');

    // A status the reader cannot see is unknown: never "0% complete", never counted closed.
    for (const field of ['project_status_mapping_id', 'tasks.*.project_status_mapping_id', 'status_name']) {
      mask(field);
      const hiddenStatus = await calculateProjectCompletion(project);
      expect(hiddenStatus, field).toMatchObject({ totalTasks: 3, completedTasks: 0, taskCompletionHidden: true });
    }

    // Tasks the reader cannot see contribute no counts and no time.
    for (const field of ['project_tasks', 'tasks', 'task.task_id']) {
      mask(field);
      expect(await calculateProjectCompletion(project), field).toMatchObject({
        totalTasks: 0, completedTasks: 0, taskCompletionHidden: true, spentHours: 0,
      });
    }

    mask('project_tasks.task_name');
    expect(await calculateProjectCompletion(project)).toMatchObject({ totalTasks: 3, completedTasks: 3, taskCompletionPercentage: 100 });
  });

  it('applies the task and phase restrictions to the recent work of a status update', async () => {
    const tenant = state.tenant;
    await trx()('statuses').where({ status_id: status }).update({ is_closed: true });
    await trx()('projects').where({ project_id: project }).update({ client_portal_config: { show_tasks: true, show_phases: true, show_budget_hours: false } });
    await trx()('project_phases').where({ phase_id: phase }).update({ completed_at: new Date() });
    await trx()('project_tasks').where({ tenant, task_id: task }).update({ updated_at: new Date() });
    const recent = async () => {
      const preview = await getProjectStatusUpdateRecipient(project);
      if ('actionError' in preview || 'permissionError' in preview) throw new Error('Expected a status update preview');
      return preview;
    };

    const open = await recent();
    expect(open.recentlyCompleted.join('|')).toContain('Taskxenolith');
    expect(open.recentlyCompleted.join('|')).toContain('Phasevanadium');
    expect(open).toMatchObject({ taskCompletionPercent: 100, tasksClosed: 3, tasksTotal: 3 });

    mask('project_tasks.task_name', 'project_phases.phase_name');
    const names = JSON.stringify((await recent()).recentlyCompleted);
    expect(names).not.toContain('Taskxenolith');
    expect(names).not.toContain('Phasevanadium');

    mask('tasks.*.project_status_mapping_id', 'phases.*.completed_at');
    const hiddenStatus = await recent();
    expect(hiddenStatus.recentlyCompleted).toEqual([]);
    expect(hiddenStatus).toMatchObject({ taskCompletionPercent: null });

    mask('project_tasks');
    const noTasks = await recent();
    expect(JSON.stringify(noTasks.recentlyCompleted)).not.toContain('Taskxenolith');
    expect(noTasks).toMatchObject({ tasksTotal: 0, taskCompletionPercent: null });
  });

  it('loads the phases of an activity read in one statement per project, however many tasks it has', async () => {
    const phaseStatements: string[] = [];
    const record = (_response: unknown, query: { sql: string }) => {
      if (/^select .* from "project_phases"( |$)/.test(query.sql) && !query.sql.includes('"project_tasks"')) phaseStatements.push(query.sql);
    };
    const reader = { user_id: state.actor } as never;
    trx().on('query-response', record);
    try {
      const small = await loadAuthorizedProjectTaskActivities(trx(), state.tenant, reader, [{ taskId: task, projectId: project }]);
      const smallStatements = phaseStatements.splice(0).length;
      const more = Array.from({ length: 12 }, () => randomUUID());
      await trx()('project_tasks').insert(more.map((task_id, index) => ({
        tenant: state.tenant, task_id, phase_id: phase, task_name: `Activity task ${index}`, project_status_mapping_id: mapping,
      })));
      const large = await loadAuthorizedProjectTaskActivities(trx(), state.tenant, reader, [
        { taskId: task, projectId: project }, ...more.map((taskId) => ({ taskId, projectId: project })),
      ]);
      expect([small.length, large.length]).toEqual([1, 13]);
      expect(large.every((activity) => activity.phaseName === 'Phasevanadium')).toBe(true);
      expect([smallStatements, phaseStatements.length]).toEqual([1, 1]);
      mask('project_phases.phase_name');
      const neutral = await loadAuthorizedProjectTaskActivities(trx(), state.tenant, reader, [{ taskId: task, projectId: project }]);
      expect(neutral[0].phaseName).toBe('Project phase');
    } finally {
      trx().off('query-response', record);
    }
  });

  it('omits a redacted project column from list and detail reads instead of returning it as null', async () => {
    mask('description', 'projects.budgeted_hours');
    const list = await getProjects();
    const detail = await getProjectDetails(project);
    if (!Array.isArray(list) || !('project' in detail)) throw new Error('Expected readable project on both surfaces');
    const row = list.find((entry) => entry.project_id === project);
    for (const record of [row, detail.project]) {
      expect(record).toBeDefined();
      expect(record).not.toHaveProperty('description');
      expect(record).not.toHaveProperty('budgeted_hours');
      expect(record).toHaveProperty('project_name');
    }
  });

  it('withholds the checklist ratio from the CSV export, and never reads the checklist, when the checklist is hidden', async () => {
    await trx()('task_checklist_items').insert([
      { tenant: state.tenant, task_id: task, item_name: 'Private step one', completed: true, order_number: 1 },
      { tenant: state.tenant, task_id: task, item_name: 'Private step two', completed: false, order_number: 2 },
    ]);
    const statements: string[] = [];
    const record = (_response: unknown, query: { sql: string }) => { statements.push(query.sql); };
    const column = (csv: string, header: string, name: string) => {
      const [head, ...lines] = csv.split('\n').map((line) => line.split(','));
      const rowFor = lines.find((cells) => cells[0] === name);
      return rowFor?.[head.indexOf(header)];
    };
    const open = await exportProjectTasksToCSV(project, [phase], ['task_name', 'checklist_progress']);
    if ('actionError' in open || 'permissionError' in open) throw new Error('Expected an export');
    expect(column(open.csv, 'Checklist Progress', 'Taskxenolith')).toBe('1/2');

    trx().on('query-response', record);
    try {
      for (const field of ['task_checklist_items', 'project_tasks.checklist_items', 'tasks.*.checklist_items', 'task.checklist_items', 'task_checklist_items.completed']) {
        mask(field);
        statements.length = 0;
        const hidden = await exportProjectTasksToCSV(project, [phase], ['task_name', 'checklist_progress']);
        if ('actionError' in hidden || 'permissionError' in hidden) throw new Error('Expected an export');
        expect(column(hidden.csv, 'Checklist Progress', 'Taskxenolith'), field).toBe('');
        expect(hidden.csv, field).not.toContain('1/2');
        expect(statements.some((sql) => sql.includes('"task_checklist_items"')), field).toBe(false);
      }
    } finally {
      trx().off('query-response', record);
    }
  });

  it('caps the export at 10,000 rows in SQL before any task is loaded', async () => {
    await trx().raw(`
      INSERT INTO project_tasks (tenant, task_id, phase_id, task_name, project_status_mapping_id, order_key)
      SELECT ?::uuid, gen_random_uuid(), ?::uuid, 'Bulk task ' || n, ?::uuid, 'b' || lpad(n::text, 6, '0')
      FROM generate_series(1, 10005) AS n`, [state.tenant, phase, mapping]);
    const taskStatements: Array<{ sql: string; bindings: unknown[] }> = [];
    const record = (_response: unknown, query: { sql: string; bindings: unknown[] }) => {
      if (/from "project_tasks" inner join "project_phases"/.test(query.sql)) taskStatements.push(query);
    };
    trx().on('query-response', record);
    try {
      const result = await exportProjectTasksToCSV(project, [phase], ['task_name']);
      if ('actionError' in result || 'permissionError' in result) throw new Error('Expected an export');
      expect(result.count).toBe(10000);
    } finally {
      trx().off('query-response', record);
    }
    const [tasksQuery] = taskStatements;
    expect(taskStatements).toHaveLength(1);
    expect(tasksQuery.sql).toMatch(/"project_tasks"\."phase_id" in \(/);
    expect(tasksQuery.sql).toMatch(/limit \$\d+/);
    expect(tasksQuery.bindings).toContain(10000);
    expect(tasksQuery.bindings).toContain(phase);
  });

  it('applies the reader restrictions to dependency notes, lead/lag and dates', async () => {
    const edge = async () => {
      const result = await getTaskDependencies(task);
      if ('actionError' in result || 'permissionError' in result) throw new Error('Expected dependencies');
      return result.successors.find((dependency) => dependency.dependency_id === internalEdge)!;
    };
    expect(await edge()).toMatchObject({ notes: 'Private edge notes', lead_lag_days: 3 });
    expect(await edge()).toHaveProperty('created_at');

    for (const field of ['project_task_dependencies.notes', 'dependencies.notes', 'tasks.*.dependencies.notes', 'task_dependencies.notes', 'values.notes']) {
      mask(field);
      const hidden = await edge();
      expect(hidden, field).not.toHaveProperty('notes');
      expect(hidden, field).toMatchObject({ lead_lag_days: 3 });
      expect(JSON.stringify(hidden), field).not.toContain('Private edge notes');
    }
    for (const field of ['project_task_dependencies.lead_lag_days', 'dependencies.lead_lag_days', 'tasks.*.dependencies.lead_lag_days', 'task.dependencies.lead_lag_days']) {
      mask(field);
      const hidden = await edge();
      expect(hidden, field).not.toHaveProperty('lead_lag_days');
      expect(hidden, field).toMatchObject({ notes: 'Private edge notes' });
    }
    for (const field of ['dependencies.created_at', 'dependencies.updated_at']) {
      mask(field);
      expect(await edge(), field).not.toHaveProperty(field.split('.')[1]);
    }
    mask();
    expect(await edge()).toMatchObject({ notes: 'Private edge notes', lead_lag_days: 3 });
  });
});
