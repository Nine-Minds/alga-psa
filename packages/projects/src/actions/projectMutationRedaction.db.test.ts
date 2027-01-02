/**
 * Mutation-rule field redactions reach project mutation guards through the real
 * authorization kernel and published bundle storage.
 * Run from the repository root:
 * node scripts/run-workspace-db-tests.mjs ../packages/projects/src/actions/projectMutationRedaction.db.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import knexLib, { type Knex } from 'knex';
import { withTransaction } from '@alga-psa/db';
import { NextRequest } from 'next/server';

const testState = vi.hoisted(() => ({
  trx: null as any,
  tenant: '',
  user: { user_id: '', user_type: 'internal', roles: [] as unknown[] } as Record<string, unknown>,
  permissions: new Set<string>(),
}));

vi.mock('@alga-psa/db', async () => ({
  ...(await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db')),
  createTenantKnex: vi.fn(async () => ({ knex: testState.trx, tenant: testState.tenant })),
  withTransaction: vi.fn(async (db: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) => db.transaction(callback)),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) => fn(testState.user, { tenant: testState.tenant }, ...args),
  withOptionalAuth: (fn: any) => (...args: unknown[]) => fn(testState.user, { tenant: testState.tenant }, ...args),
  localizeActionError: (value: unknown) => value,
  runWithApiKeyUser: async (_user: unknown, callback: () => Promise<unknown>) => callback(),
  hasPermission: async (_user: unknown, resource: string, action: string) => testState.permissions.has(`${resource}:${action}`),
}));
vi.mock('@alga-psa/auth/rbac', async (original) => ({
  ...await original<typeof import('@alga-psa/auth/rbac')>(),
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) =>
    testState.permissions.has(`${resource}:${action}`)),
}));
// The description upload session, in the shared package, asks for permissions here.
vi.mock('@alga-psa/authorization/rbac', async (original) => ({
  ...await original<Record<string, unknown>>(),
  hasPermission: async (_user: unknown, resource: string, action: string) => testState.permissions.has(`${resource}:${action}`),
}));
vi.mock('@alga-psa/auth/getCurrentUser', () => ({ getCurrentUser: async () => testState.user }));
vi.mock('server/src/lib/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('server/src/lib/db', () => ({
  runWithTenant: async (_tenant: string, callback: () => Promise<unknown>) => callback(),
}));
vi.mock('server/src/lib/db/db', () => ({ getConnection: async () => testState.trx }));
vi.mock('server/src/lib/services/apiKeyServiceForApi', () => ({
  ApiKeyServiceForApi: {
    validateApiKeyAnyTenant: async () => ({ tenant: testState.tenant, user_id: testState.user.user_id, api_key_id: '5e798524-e836-4ee7-a078-2992e0474a2c' }),
  },
}));
vi.mock('server/src/lib/api/middleware/apiMiddleware', async (original) => ({
  ...await original<Record<string, unknown>>(),
  buildAuthenticatedApiContext: async () => ({
    tenant: testState.tenant, user: testState.user, userId: testState.user.user_id, db: testState.trx,
  }),
}));
vi.mock('server/src/lib/api/rateLimit/enforce', () => ({
  enforceApiRateLimit: async () => undefined,
}));
vi.mock('@alga-psa/authorization/recordCreateAuthorization', async (original) => {
  const actual = await original<typeof import('@alga-psa/authorization/recordCreateAuthorization')>();
  return { ...actual, assertResourceOperationOpen: vi.fn(actual.assertResourceOperationOpen) };
});
vi.mock('../lib/projectDeletionFootprint', async (original) => {
  const actual = await original<typeof import('../lib/projectDeletionFootprint')>();
  return { ...actual, resolveProjectDeletionEffects: vi.fn(actual.resolveProjectDeletionEffects) };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
// The project detail read lists users through another package's connection; no case here reads that list.
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({ getAllUsers: async () => [], getAllUsersBasic: async () => [], findUserById: async () => null }));
vi.mock('@alga-psa/tags/lib/tagCleanup', () => ({ deleteEntityTags: vi.fn(), deleteEntitiesTags: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ bulkApplyTagsToEntities: vi.fn(), findTagsByEntityIds: vi.fn(async () => []) }));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));
// For the bulk tag test's real tag writer, whose package keeps its own copy of the permission lookup.
vi.mock('../../../tags/src/lib/authHelpers', () => ({
  hasPermissionAsync: async (_user: unknown, resource: string, action: string) => testState.permissions.has(`${resource}:${action}`),
  throwPermissionErrorAsync: async () => { throw new Error('Permission denied'); },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn(async () => undefined) }));

import { createProject as createProjectAction, deletePhase, deleteProject, deleteProjectStatus, getProjectDetails, getProjectsWithPhases, getProjectTreeData, loadProjectListItemsByIds, markPhaseComplete, reopenPhase, updateProject, updateProjectStatus, updateProjectStructure, updatePhase } from './projectActions';
import {
  addChecklistItemToTask, addTaskDependency, addTaskToPhase, assignTeamToProjectTask, bulkAddTagsToTasks, getTaskChecklistItems, getTasksForPhase,
  removeTeamFromProjectTask, reorderTask, reorderTasksInStatus, updateTaskStatus, updateTaskWithChecklist,
  addTaskResourceAction, addTaskResourcesAction, addTicketLinkAction, deleteTaskTicketLinkAction,
  deleteTaskTicketLinksByTicketIdAction, duplicateTaskToPhase, getAllProjectTasksForListView, getProjectTaskData,
  getTaskWithDetails, moveTaskToPhase, removeTaskDependency, removeTaskResourceAction, setTicketLinkBillingAction,
  deleteChecklistItem, deleteTask, updateChecklistItem, updateTaskDependency,
  getTaskDependencies, getTaskResourcesAction, getTaskTicketLinksAction,
} from './projectTaskActions';
import { exportProjectTasksToCSV } from './projectTaskExportActions';
import { projectInboundActions } from './inboundActions';
import { assertTaskEditAllowed } from '../lib/projectTaskWriteAuthorization';
import { withTaskCommentAccess } from '../lib/taskComments/taskCommentAuthorization';
import { assertResourceOperationOpen } from '@alga-psa/authorization/recordCreateAuthorization';
import { resolveProjectDeletionEffects } from '../lib/projectDeletionFootprint';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { writeEntityMapping } from '@alga-psa/shared/inboundWebhooks/externalEntityMappings';
import { updateContainer } from '@alga-psa/inventory/lib';
import { bulkApplyTagsToEntities, findTagsByEntityIds } from '@alga-psa/tags/actions/tagActions';
import ProjectModel from '../models/project';
import { applyTemplate, createTemplateFromProject, getTemplateTaskChecklistItems } from './projectTemplateActions';
import { reorderProjectStatuses } from './projectTaskStatusActions';
import { createStatus, updateStatus, deleteStatus } from '../../../reference-data/src/actions/status-actions/statusActions';
import { deleteReferenceDataItem } from '../../../reference-data/src/actions/referenceDataActions';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import {
  BuiltinAuthorizationKernelProvider, createAuthorizationKernel, registerBuiltinRuleResolver,
  unregisterBuiltinRuleResolver, type BuiltinRuleResolver,
} from '@alga-psa/authorization/kernel';
import { createBundleNarrowingProvider } from '@alga-psa/authorization/bundles/narrowingProvider';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../../../inventory/src/test-utils/inventoryTestDatabase';

// The REST surface under test lives in the server, which depends on this package. These test-only imports are lazy and
// ignored by Nx so they do not put a projects -> server cycle into the package graph.
// nx-ignore-next-line
const { ProjectService } = await import('server/src/lib/api/services/ProjectService');
// nx-ignore-next-line
const { ApiProjectController } = await import('server/src/lib/api/controllers/ApiProjectController');
// nx-ignore-next-line
const { ApiTagController } = await import('server/src/lib/api/controllers/ApiTagController');
// nx-ignore-next-line
const { TagService } = await import('server/src/lib/api/services/TagService');
// The activity list lives in user-activities, which depends on this package; test-only in the same way.
// nx-ignore-next-line
const { fetchUserActivitiesForApi } = await import('@alga-psa/user-activities/server/activity-actions');
// The dispatch drawer's read lives in scheduling, which this package must not depend on; test-only in the same way.
// nx-ignore-next-line
const { getSchedulingProjectTaskById } = await import('../../../scheduling/src/actions/projectTaskLookupActions');
// nx-ignore-next-line
const { getWorkItemById } = await import('../../../scheduling/src/actions/workItemActions');
// nx-ignore-next-line
const { hasPermission: hasApiPermission } = await import('server/src/lib/auth/rbac');

// nx-ignore-next-line
const { OpportunityService } = await import('server/src/lib/api/services/OpportunityService');
// nx-ignore-next-line
const { ApiOpportunityController } = await import('server/src/lib/api/controllers/ApiOpportunityController');
// nx-ignore-next-line
const { winOpportunity } = await import('../../../opportunities/src/actions/opportunityActions');
const realDb = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
const databaseConnection = getInventoryTestDatabaseConnection();
let knex: Knex;
let tenant: string;
let defaultStatusId: string;

beforeAll(async () => {
  knex = knexLib({ client: 'pg', connection: databaseConnection, pool: { min: 1, max: 8 } });
  tenant = await createInventoryTestTenant(knex);
  testState.tenant = tenant;
  defaultStatusId = randomUUID();
  await knex('statuses').insert({
    tenant, status_id: defaultStatusId, status_type: 'project', name: 'Open project', is_closed: false, order_number: 1,
  });
});

afterAll(async () => { await knex?.destroy(); });

beforeEach(async () => {
  testState.trx = await knex.transaction();
  testState.permissions = new Set(['project:read', 'project:create', 'project:update', 'project:delete', 'client:read']);
  globalThis.__algaAuthorizationKernelSingleton = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider(),
    bundleProvider: createBundleNarrowingProvider(testState.trx),
    rbacEvaluator: async () => true,
  });
});

const responseMaskResolverId = 'project-update-response-test';

function setResponseMask(userId: string, closedFields: NonNullable<BuiltinRuleResolver['closedFields']>) {
  registerBuiltinRuleResolver({
    id: responseMaskResolverId,
    appliesTo: ({ subject, resource }) => subject.userId === userId && resource.type === 'project',
    resolveRules: () => [],
    closedFields,
  });
}

afterEach(async () => {
  unregisterBuiltinRuleResolver(responseMaskResolverId);
  vi.restoreAllMocks();
  // A queued implementation a test never reached must not leak into the next.
  vi.mocked(bulkApplyTagsToEntities).mockReset();
  if (testState.trx && !testState.trx.isCompleted()) await testState.trx.rollback();
  testState.trx = null;
  globalThis.__algaAuthorizationKernelSingleton = undefined;
});

const trx = (): Knex.Transaction => testState.trx;

async function createInternalUser(): Promise<string> {
  const userId = randomUUID();
  await trx()('users').insert({
    tenant,
    user_id: userId,
    username: `redaction-${userId}`,
    email: `redaction-${userId}@example.invalid`,
    hashed_password: 'not-a-login-credential',
    user_type: 'internal',
    first_name: 'Redaction',
    last_name: 'Subject',
  });
  testState.user = { user_id: userId, user_type: 'internal', roles: [] };
  return userId;
}

async function createClient(name: string): Promise<string> {
  const clientId = randomUUID();
  await trx()('clients').insert({
    tenant,
    client_id: clientId,
    client_name: name,
    billing_cycle: 'monthly',
    billing_email: `client-${clientId}@example.invalid`,
  });
  return clientId;
}

async function assignProjectRule(
  userId: string,
  redactedFields: string[],
  selectedClientIds: string[],
  action: 'read' | 'update' | 'delete' = 'update',
  template: 'selected_clients' | 'own_or_assigned' = 'selected_clients',
): Promise<string> {
  const bundleId = randomUUID();
  const revisionId = randomUUID();
  await trx()('authorization_bundles').insert({
    tenant,
    bundle_id: bundleId,
    bundle_key: `mutation-redaction-${bundleId.slice(0, 8)}`,
    name: `Project authorization regression ${bundleId.slice(0, 8)}`,
    is_system: false,
    status: 'active',
  });
  await trx()('authorization_bundle_revisions').insert({
    tenant,
    revision_id: revisionId,
    bundle_id: bundleId,
    revision_number: 1,
    lifecycle_state: 'published',
  });
  await trx()('authorization_bundles')
    .where({ tenant, bundle_id: bundleId })
    .update({ published_revision_id: revisionId });
  await trx()('authorization_bundle_rules').insert({
    tenant,
    bundle_id: bundleId,
    revision_id: revisionId,
    resource_type: 'project',
    action,
    template_key: template,
    constraint_key: redactedFields.length ? 'hide_sensitive_fields' : null,
    effect: 'narrow',
    config: JSON.stringify({ redactedFields, selectedClientIds }),
    position: 0,
  });
  await trx()('authorization_bundle_assignments').insert({
    tenant,
    bundle_id: bundleId,
    target_type: 'user',
    target_id: userId,
    status: 'active',
  });
  return bundleId;
}

async function createProject(clientId: string, name: string): Promise<string> {
  const suffix = randomUUID().slice(0, 8);
  const [project] = await trx()('projects').insert({
    tenant,
    // Keep two hex letters at the start so uppercasing the first guarantees mixed case.
    project_id: `ab${randomUUID().slice(2)}`,
    project_name: name,
    client_id: clientId,
    status: defaultStatusId,
    wbs_code: suffix,
    project_number: `PRJ-${suffix}`,
  }).returning('project_id');
  return project.project_id as string;
}

async function createPhase(projectId: string, phaseName: string, order = 1): Promise<string> {
  const suffix = randomUUID().slice(0, 8);
  const [phase] = await trx()('project_phases').insert({
    tenant,
    project_id: projectId,
    phase_name: phaseName,
    status: 'open',
    order_number: order,
    wbs_code: `${suffix}.${order}`,
  }).returning('phase_id');
  return phase.phase_id as string;
}

async function createTask(phaseId: string, taskName: string): Promise<string> {
  const taskId = randomUUID();
  await trx()('project_tasks').insert({
    tenant,
    task_id: taskId,
    phase_id: phaseId,
    task_name: taskName,
    wbs_code: `task-${taskId.slice(0, 8)}`,
  });
  return taskId;
}

async function createChecklistItem(taskId: string, itemName: string): Promise<string> {
  const checklistItemId = randomUUID();
  await trx()('task_checklist_items').insert({
    tenant,
    checklist_item_id: checklistItemId,
    task_id: taskId,
    item_name: itemName,
    completed: false,
    order_number: 1,
  });
  return checklistItemId;
}

describe('project mutations enforce real-kernel update rule redactions', () => {
  it('updatePhase rejects a wildcard update redaction and persists nothing', async () => {
    const clientId = await createClient('Wildcard Client');
    const userId = await createInternalUser();
    const projectId = await createProject(clientId, 'Wildcard Project');
    const phaseId = await createPhase(projectId, 'Original phase name');
    await assignProjectRule(userId, ['*'], [clientId]);

    const result = await updatePhase(phaseId, { phase_name: 'UPDATE RULE WILDCARD PERSISTED' });

    expect(result).toMatchObject({ permissionError: expect.stringContaining('Permission denied') });
    const phase = await trx()('project_phases').where({ tenant, phase_id: phaseId }).first();
    expect(phase.phase_name).toBe('Original phase name');
  });

  it('addTaskToPhase rejects a redacted generated task id and inserts zero task rows', async () => {
    const clientId = await createClient('Generated Task Client');
    const userId = await createInternalUser();
    const projectId = await createProject(clientId, 'Generated Task Project');
    const phaseId = await createPhase(projectId, 'Generated Task Phase');
    const existingTaskId = await createTask(phaseId, 'Existing task');
    const mappingId = randomUUID();
    await trx()('project_status_mappings').insert({
      tenant,
      project_status_mapping_id: mappingId,
      project_id: projectId,
      phase_id: phaseId,
      status_id: defaultStatusId,
      custom_name: 'Generated Task Status',
      display_order: 1,
      is_standard: false,
    });
    await assignProjectRule(userId, ['project_tasks.task_id'], [clientId]);

    const result = await addTaskToPhase(
      phaseId,
      {
        task_name: 'UPDATE RULE GENERATED TASK PERSISTED',
        description: 'blocked',
        project_status_mapping_id: mappingId,
      } as any,
      [],
    );

    expect(result).toMatchObject({ permissionError: expect.stringContaining('Permission denied') });
    const tasks = await trx()('project_tasks').where({ tenant, phase_id: phaseId }).orderBy('task_id');
    expect(tasks.map((task) => task.task_id)).toEqual([existingTaskId]);
    expect(tasks.map((task) => task.task_name)).toEqual(['Existing task']);
  });

  it('addTaskToPhase rejects a normalized persisted phase_id redaction and inserts zero task rows', async () => {
    const clientId = await createClient('Normalized Phase Client');
    const userId = await createInternalUser();
    const projectId = await createProject(clientId, 'Normalized Phase Project');
    const phaseId = await createPhase(projectId, 'Normalized Phase');
    const mappingId = randomUUID();
    await trx()('project_status_mappings').insert({
      tenant,
      project_status_mapping_id: mappingId,
      project_id: projectId,
      phase_id: phaseId,
      status_id: defaultStatusId,
      custom_name: 'Normalized Phase Status',
      display_order: 1,
      is_standard: false,
    });
    await assignProjectRule(userId, ['project_tasks.phase_id'], [clientId]);

    const result = await addTaskToPhase(
      phaseId,
      {
        task_name: 'UPDATE RULE NORMALIZED PHASE PERSISTED',
        description: 'blocked',
        project_status_mapping_id: mappingId,
      } as any,
      [],
    );

    expect(result).toMatchObject({ permissionError: expect.stringContaining('Permission denied') });
    const taskCount = Number((await trx()('project_tasks').where({ tenant, phase_id: phaseId }).count<{ count: string }>('* as count').first())?.count ?? 0);
    expect(taskCount).toBe(0);
  });

  it('deletePhase rejects a cross-project phase_id redaction with zero writes', async () => {
    const ownerClientId = await createClient('Deletion Owner Client');
    const triggerClientId = await createClient('Deletion Trigger Client');
    const userId = await createInternalUser();
    const ownerProjectId = await createProject(ownerClientId, 'Deletion Owner Project');
    const triggerProjectId = await createProject(triggerClientId, 'Deletion Trigger Project');
    await createPhase(ownerProjectId, 'Owner phase');
    const triggerPhaseId = await createPhase(triggerProjectId, 'Trigger phase');
    const triggerTaskId = await createTask(triggerPhaseId, 'Cascade task');
    const triggerChecklistId = await createChecklistItem(triggerTaskId, 'Cascade checklist item');

    const configId = randomUUID();
    const scheduleEntryId = randomUUID();
    await trx()('project_billing_configs').insert({
      tenant,
      config_id: configId,
      project_id: ownerProjectId,
      billing_model: 'fixed_price',
    });
    await trx()('project_billing_schedule_entries').insert({
      tenant,
      schedule_entry_id: scheduleEntryId,
      config_id: configId,
      entry_type: 'milestone',
      description: 'Cross-project milestone',
      amount: 10000,
      trigger_type: 'phase',
      phase_id: triggerPhaseId,
      display_order: 1,
    });
    await assignProjectRule(userId, ['phase_id'], [ownerClientId, triggerClientId]);

    const result = await deletePhase(triggerPhaseId);

    expect(result).toMatchObject({ permissionError: expect.stringContaining('Permission denied') });
    expect(await trx()('project_phases').where({ tenant, phase_id: triggerPhaseId }).first()).toBeDefined();
    expect(await trx()('project_tasks').where({ tenant, task_id: triggerTaskId }).first()).toBeDefined();
    expect(await trx()('task_checklist_items').where({ tenant, checklist_item_id: triggerChecklistId }).first()).toBeDefined();
    const entry = await trx()('project_billing_schedule_entries').where({ tenant, schedule_entry_id: scheduleEntryId }).first();
    expect(entry).toBeDefined();
    expect(entry.phase_id).toBe(triggerPhaseId);
  });

  it('deletePhase blocks the foreign-key SET NULL footprint of a surviving milestone', async () => {
    const ownerClientId = await createClient('Schedule Owner Client');
    const triggerClientId = await createClient('Schedule Trigger Client');
    const userId = await createInternalUser();
    const ownerProjectId = await createProject(ownerClientId, 'Schedule Owner Project');
    const triggerProjectId = await createProject(triggerClientId, 'Schedule Trigger Project');
    const triggerPhaseId = await createPhase(triggerProjectId, 'Schedule trigger phase');
    const configId = randomUUID();
    const scheduleEntryId = randomUUID();
    await trx()('project_billing_configs').insert({
      tenant,
      config_id: configId,
      project_id: ownerProjectId,
      billing_model: 'fixed_price',
    });
    await trx()('project_billing_schedule_entries').insert({
      tenant,
      schedule_entry_id: scheduleEntryId,
      config_id: configId,
      entry_type: 'milestone',
      description: 'Cross-project SET NULL milestone',
      amount: 10000,
      trigger_type: 'phase',
      phase_id: triggerPhaseId,
      display_order: 1,
    });
    await assignProjectRule(
      userId,
      ['project_billing_schedule_entries.phase_id'],
      [ownerClientId, triggerClientId],
    );

    const result = await deletePhase(triggerPhaseId);

    expect(result).toMatchObject({ permissionError: expect.stringContaining('Permission denied') });
    expect(await trx()('project_phases').where({ tenant, phase_id: triggerPhaseId }).first()).toBeDefined();
    const entry = await trx()('project_billing_schedule_entries').where({ tenant, schedule_entry_id: scheduleEntryId }).first();
    expect(entry).toBeDefined();
    expect(entry.phase_id).toBe(triggerPhaseId);
  });
});

describe('project authorization acceptance against persisted records', () => {
  const permissionDenial = { permissionError: expect.stringContaining('Permission denied') };

  async function fixture(clientSuffix = '') {
    const userId = await createInternalUser();
    const clientId = await createClient(`Allowed client${clientSuffix}`);
    const foreignClientId = await createClient(`Foreign client${clientSuffix}`);
    const projectId = await createProject(clientId, 'Original project');
    const foreignProjectId = await createProject(foreignClientId, 'Foreign project');
    const phaseId = await createPhase(projectId, 'Original phase');
    const foreignPhaseId = await createPhase(foreignProjectId, 'Foreign phase');
    const taskId = await createTask(phaseId, 'Original task');
    const foreignTaskId = await createTask(foreignPhaseId, 'Foreign task');
    return { userId, clientId, foreignClientId, projectId, foreignProjectId, phaseId, foreignPhaseId, taskId, foreignTaskId };
  }

  it('T001 and T015 enforce parent update scope for child mutations and task moves', async () => {
    const f = await fixture();
    await assignProjectRule(f.userId, [], [f.clientId]);
    await assignProjectRule(f.userId, [], [f.clientId], 'delete');
    await expect(getProjectsWithPhases()).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ project_id: f.foreignProjectId })]));
    await expect(updateProject(f.foreignProjectId, { project_name: 'Denied' })).resolves.toMatchObject(permissionDenial);
    await expect(updatePhase(f.foreignPhaseId, { phase_name: 'Denied' })).resolves.toMatchObject(permissionDenial);
    await expect(updateTaskWithChecklist(f.foreignTaskId, { task_name: 'Denied' })).resolves.toMatchObject(permissionDenial);
    await expect(updateTaskWithChecklist(f.taskId, { phase_id: f.foreignPhaseId })).resolves.toMatchObject(permissionDenial);
    await expect(addChecklistItemToTask(f.foreignTaskId, {
      item_name: 'Denied', description: null, completed: false, due_date: null, order_number: 1, assigned_to: null,
    })).resolves.toMatchObject(permissionDenial);
    await expect(addTaskDependency(f.taskId, f.foreignTaskId, 'blocks')).resolves.toMatchObject(permissionDenial);
    await expect(reorderProjectStatuses(f.foreignProjectId, [])).resolves.toMatchObject(permissionDenial);
    await expect(deleteProject(f.foreignProjectId)).resolves.toMatchObject({ success: false, dependencies: [] });
    expect(await trx()('project_tasks').where({ tenant, task_id: f.taskId }).first()).toMatchObject({ phase_id: f.phaseId });
    expect(await trx()('project_tasks').where({ tenant, task_id: f.foreignTaskId }).first()).toMatchObject({ task_name: 'Foreign task' });
    expect(await trx()('task_checklist_items').where({ tenant, task_id: f.foreignTaskId })).toEqual([]);
    await expect(updatePhase(f.phaseId, { phase_name: 'Allowed' })).resolves.toMatchObject({ phase_name: 'Allowed' });
    await expect(updateTaskWithChecklist(f.taskId, { task_name: 'Allowed task' })).resolves.toMatchObject({ task_name: 'Allowed task' });
  });

  it('loads a phase board by phase ownership when WBS codes overlap a restricted project', async () => {
    const f = await fixture();
    await assignProjectRule(f.userId, [], [f.clientId], 'read');
    await expect(getTasksForPhase(f.foreignPhaseId)).resolves.not.toHaveProperty('tasks');

    // A project update accepts any wbs_code and new phases inherit it, so phase codes
    // can repeat across projects or carry LIKE wildcards.
    await trx()('project_tasks').where({ tenant, task_id: f.taskId }).update({ wbs_code: '1.1.1' });
    await trx()('project_tasks').where({ tenant, task_id: f.foreignTaskId }).update({ wbs_code: '1.1.2' });
    for (const wbsCode of ['1.1', '1', '%']) {
      await trx()('project_phases').where({ tenant, phase_id: f.phaseId }).update({ wbs_code: wbsCode });
      const board = await getTasksForPhase(f.phaseId);
      expect(board).toMatchObject({ tasks: [{ task_id: f.taskId }] });
      expect(JSON.stringify(board)).not.toContain('Foreign task');
    }

    // A task whose code no longer follows its phase still belongs on the board.
    await trx()('project_tasks').where({ tenant, task_id: f.taskId }).update({ wbs_code: '9.9.9' });
    await expect(getTasksForPhase(f.phaseId)).resolves.toMatchObject({ tasks: [{ task_id: f.taskId }] });
  });

  it('T002 checks the resulting client and assignee and keeps candidate creation in client scope', async () => {
    const f = await fixture();
    const otherUserId = await createInternalUser();
    testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
    await trx()('projects').where({ tenant, project_id: f.projectId }).update({ assigned_to: f.userId });
    const secondAllowedClient = await createClient('Second allowed client');
    await assignProjectRule(f.userId, [], [f.clientId, secondAllowedClient], 'read');
    const assigneeBundle = await assignProjectRule(f.userId, [], [], 'update', 'own_or_assigned');

    await expect(updateProject(f.projectId, { client_id: f.foreignClientId })).resolves.toMatchObject(permissionDenial);
    await expect(updateProject(f.projectId, { assigned_to: otherUserId })).resolves.toMatchObject(permissionDenial);
    expect(await trx()('projects').where({ tenant, project_id: f.projectId }).first()).toMatchObject({
      client_id: f.clientId, assigned_to: f.userId, project_name: 'Original project',
    });
    await expect(updateProject(f.projectId, { project_name: 'Allowed edit' })).resolves.toMatchObject({ project_name: 'Allowed edit' });

    const before = await trx()('projects').where({ tenant }).pluck('project_id');
    const input = { project_name: 'New project', status: defaultStatusId, assigned_to: f.userId, description: null, start_date: null, end_date: null, is_inactive: false };
    await expect(createProjectAction({ ...input, client_id: f.foreignClientId } as never)).resolves.toMatchObject(permissionDenial);
    expect(await trx()('projects').where({ tenant }).pluck('project_id')).toEqual(before);
    await expect(createProjectAction({ ...input, client_id: secondAllowedClient } as never)).resolves.toMatchObject({ client_id: secondAllowedClient });
    await trx()('authorization_bundle_assignments').where({ tenant, bundle_id: assigneeBundle }).delete();
    await expect(updateProject(f.projectId, { client_id: secondAllowedClient, assigned_to: otherUserId })).resolves.toMatchObject({
      client_id: secondAllowedClient, assigned_to: otherUserId,
    });
  });

  it.each(['read', 'update'] as const)('T002 persists a visible project edit under a %s mask', async action => {
    const f = await fixture();
    await trx()('projects').where({ tenant, project_id: f.projectId }).update({
      assigned_to: f.userId, description: 'Private project notes',
    });
    await assignProjectRule(f.userId, ['fields.projects.assigned_to', 'projects.description'], [f.clientId], action);

    const result = await updateProject(f.projectId, { project_name: 'Visible edit' });
    expect(await trx()('projects').where({ tenant, project_id: f.projectId }).first()).toMatchObject({
      project_name: 'Visible edit', assigned_to: f.userId, description: 'Private project notes',
    });
    expect(result).toMatchObject({ project_id: f.projectId, project_name: 'Visible edit', client_name: 'Allowed client' });
    for (const field of ['description', 'assigned_to', 'assigned_to_first_name', 'assigned_to_last_name', 'assigned_user']) {
      expect.soft(result).not.toHaveProperty(field);
    }

    await createInternalUser();
    await expect(updateProject(f.projectId, { project_name: 'Control edit' })).resolves.toMatchObject({
      project_id: f.projectId, project_name: 'Control edit', description: 'Private project notes',
      assigned_to: f.userId, assigned_to_first_name: 'Redaction', assigned_to_last_name: 'Subject',
      client_id: f.clientId, client_name: 'Allowed client', status: defaultStatusId, status_name: 'Open project',
    });
    expect(await trx()('projects').where({ tenant, project_id: f.projectId }).first('project_name'))
      .toEqual({ project_name: 'Control edit' });
  });

  it('T002 retains stored and resulting masks when a permitted client change tightens visibility', async () => {
    const f = await fixture();
    await trx()('projects').where({ tenant, project_id: f.projectId }).update({
      assigned_to: f.userId, description: 'Private destination notes', budgeted_hours: 40,
    });
    setResponseMask(f.userId, ({ record, resource }) => {
      if (record?.clientId === f.clientId && resource.action === 'update') return ['projects.budgeted_hours'];
      if (record?.clientId === f.foreignClientId) return ['projects.description', 'projects.assigned_to'];
      return [];
    });

    const result = await updateProject(f.projectId, { client_id: f.foreignClientId });
    expect(await trx()('projects').where({ tenant, project_id: f.projectId }).first()).toMatchObject({
      client_id: f.foreignClientId, description: 'Private destination notes', budgeted_hours: '40', assigned_to: f.userId,
    });
    expect(result).toMatchObject({ project_id: f.projectId, client_id: f.foreignClientId, client_name: 'Foreign client' });
    for (const field of ['budgeted_hours', 'description', 'assigned_to', 'assigned_to_first_name', 'assigned_to_last_name']) {
      expect.soft(result).not.toHaveProperty(field);
    }
  });

  it('T004 preserves project-specific phase masks in pickers and the tree', async () => {
    const f = await fixture();
    await trx()('project_status_mappings').insert({
      tenant, project_id: f.projectId, phase_id: f.phaseId, project_status_mapping_id: randomUUID(),
      custom_name: 'Original phase column', status_id: defaultStatusId, display_order: 1, is_standard: false, is_visible: true,
    });
    await assignProjectRule(f.userId, ['project_phases.phase_name'], [f.clientId], 'read');
    const picker = await getProjectsWithPhases();
    const tree = await getProjectTreeData();
    expect(JSON.stringify(picker)).not.toContain('Original phase');
    expect(JSON.stringify(tree)).not.toContain('Original phase');
    expect(JSON.stringify(picker)).not.toContain(f.phaseId);
    expect(JSON.stringify(tree)).not.toContain(f.phaseId);
    await trx()('authorization_bundle_assignments').where({ tenant, target_id: f.userId }).delete();
    expect(JSON.stringify(await getProjectsWithPhases())).toContain('Original phase column');
    expect(JSON.stringify(await getProjectTreeData())).toContain('Original phase column');
    await assignProjectRule(f.userId, ['project_status_mappings.custom_name'], [f.clientId], 'read');
    for (const result of [await getProjectsWithPhases(), await getProjectTreeData()]) {
      expect(JSON.stringify(result)).toContain(f.phaseId);
      expect(JSON.stringify(result)).not.toContain('Original phase column');
    }
  });

  it.each([
    { scenario: 'hidden parent task', fields: ['project_tasks'], suppressed: true },
    { scenario: 'hidden checklist relation', fields: ['task_checklist_items'], suppressed: true },
    { scenario: 'hidden checklist fields', fields: ['task_checklist_items.item_name', 'task_checklist_items.description'], suppressed: false },
    { scenario: 'unrestricted reader', fields: [], suppressed: false },
  ])('T005 projects the checklist server action for a $scenario', async ({ fields, suppressed }) => {
    const f = await fixture();
    const itemId = await createChecklistItem(f.taskId, 'Private checklist title');
    await trx()('task_checklist_items').where({ tenant, checklist_item_id: itemId }).update({ description: 'Private checklist detail' });
    const stored = await trx()('task_checklist_items').where({ tenant, checklist_item_id: itemId }).first();
    if (fields.length) await assignProjectRule(f.userId, fields, [f.clientId], 'read');

    const result = await getTaskChecklistItems(f.taskId);

    if (suppressed) {
      expect(result).toEqual([]);
    } else if (fields.length) {
      const { item_name, description, ...visible } = stored;
      expect(result).toEqual([visible]);
    } else {
      expect(result).toEqual([stored]);
    }
  });

  it.each(['read', 'update'] as const)('T007 persists a visible phase edit and projects the %s mask', async (action) => {
    const f = await fixture();
    const phaseQuery = () => trx()('project_phases').where({ tenant, phase_id: f.phaseId });
    await phaseQuery().update({ description: 'Private phase detail' });
    const bundleId = await assignProjectRule(f.userId, ['project_phases.phase_name', 'project_phases.description'], [f.clientId], action);

    const result = await updatePhase(f.phaseId, { status: 'closed' });
    const { phase_name, description, ...visible } = await phaseQuery().first();
    expect(visible.status).toBe('closed');
    expect(phase_name).toBe('Original phase');
    expect(description).toBe('Private phase detail');
    expect(result).toEqual(visible);

    await trx()('authorization_bundle_assignments').where({ tenant, bundle_id: bundleId }).delete();
    const unrestricted = await updatePhase(f.phaseId, { status: 'open' });
    expect(unrestricted).toEqual(await phaseQuery().first());
    expect(unrestricted).toMatchObject({ phase_name, description, status: 'open' });
  });

  it('T007 and T008 protect phase identity and reject a mixed structure command atomically', async () => {
    const f = await fixture();
    const beforePhase = await trx()('project_phases').where({ tenant, phase_id: f.phaseId }).first();
    const beforeTask = await trx()('project_tasks').where({ tenant, task_id: f.taskId }).first();
    for (const patch of [{ project_id: f.foreignProjectId }, { phase_id: f.foreignPhaseId }, { tenant: randomUUID() }]) {
      await expect(updatePhase(f.phaseId, { ...patch, phase_name: 'Denied' })).resolves.toMatchObject(permissionDenial);
    }
    for (const edits of [
      { phases: [{ phase_id: f.phaseId, phase_name: 'Denied' }], tasks: [{ task_id: f.foreignTaskId, task_name: 'Denied' }] },
      { phases: [{ phase_id: f.foreignPhaseId, phase_name: 'Denied' }], tasks: [{ task_id: f.taskId, task_name: 'Denied' }] },
    ]) {
      await expect(updateProjectStructure(f.projectId, edits)).resolves.toMatchObject({ actionError: expect.any(String) });
    }
    expect(await trx()('project_phases').where({ tenant, phase_id: f.phaseId }).first()).toEqual(beforePhase);
    expect(await trx()('project_tasks').where({ tenant, task_id: f.taskId }).first()).toEqual(beforeTask);
    await expect(updateProjectStructure(f.projectId, {
      phases: [{ phase_id: f.phaseId, phase_name: 'Updated phase', wbs_code: 'fake' }],
      tasks: [{ task_id: f.taskId, task_name: 'Updated task', wbs_code: 'fake' }],
    })).resolves.toBeUndefined();
    expect(await trx()('project_phases').where({ tenant, phase_id: f.phaseId }).first())
      .toMatchObject({ phase_name: 'Updated phase', wbs_code: beforePhase.wbs_code });
    expect(await trx()('project_tasks').where({ tenant, task_id: f.taskId }).first())
      .toMatchObject({ task_name: 'Updated task', wbs_code: beforeTask.wbs_code });
  });

  const templateTables = [
    'project_templates', 'project_template_phases', 'project_template_tasks',
    'project_template_checklist_items', 'project_template_dependencies',
    'project_template_status_mappings', 'project_template_task_resources', 'project_template_task_images',
  ];

  it('T009 denies create-only callers before persisting any template rows', async () => {
    const f = await fixture();
    await createChecklistItem(f.taskId, 'Source checklist item');
    testState.permissions.delete('project:read');

    await expect(createTemplateFromProject(f.projectId, { template_name: 'Denied clone' }))
      .resolves.toMatchObject(permissionDenial);
    for (const table of templateTables) {
      expect(await trx()(table).where({ tenant })).toEqual([]);
    }
  });

  it('T009 clones only visible data and creates no rows for an inaccessible source', async () => {
    const f = await fixture();
    await createChecklistItem(f.taskId, 'Secret checklist');
    const successorId = await createTask(f.phaseId, 'Successor');
    await trx()('project_task_dependencies').insert({
      tenant, predecessor_task_id: f.taskId, successor_task_id: successorId,
      dependency_type: 'blocks', notes: 'Secret dependency note',
    });
    await trx()('project_tasks').where({ tenant, task_id: f.taskId })
      .update({ description: 'Secret task details', assigned_to: f.userId });
    await assignProjectRule(f.userId, [
      'project_tasks.description', 'project_tasks.assigned_to', 'task_checklist_items.*', 'project_task_dependencies.notes',
    ], [f.clientId], 'read');

    await expect(createTemplateFromProject(f.foreignProjectId, { template_name: 'Denied clone' })).resolves.toMatchObject(permissionDenial);
    for (const table of templateTables) {
      expect(await trx()(table).where({ tenant })).toEqual([]);
    }

    const templateId = await createTemplateFromProject(f.projectId, { template_name: 'Visible clone' }, { copyAssignments: true });
    const phase = await trx()('project_template_phases').where({ tenant, template_id: templateId }).first();
    expect(phase).toMatchObject({ phase_name: 'Original phase' });
    const task = await trx()('project_template_tasks').where({ tenant, template_phase_id: phase.template_phase_id, task_name: 'Original task' }).first();
    expect(task).toMatchObject({ task_name: 'Original task', description: null, assigned_to: null });
    expect(await trx()('project_template_checklist_items').where({ tenant, template_task_id: task.template_task_id })).toEqual([]);
    expect(await trx()('project_template_dependencies').where({ tenant, template_id: templateId }).first()).toMatchObject({
      predecessor_task_id: task.template_task_id, notes: null,
    });
    await trx()('authorization_bundle_assignments').where({ tenant, target_id: f.userId }).delete();
    const fullTemplate = await createTemplateFromProject(f.projectId, { template_name: 'Full clone' }, { copyAssignments: true });
    expect(await trx()('project_template_dependencies').where({ tenant, template_id: fullTemplate }).first())
      .toMatchObject({ notes: 'Secret dependency note' });
  });

  it.each(['task_resources', 'project_task_dependencies'])('T009 skips the hidden %s relation when cloning', async relation => {
    const f = await fixture();
    const successorId = await createTask(f.phaseId, 'Successor');
    const additional = await trx()('users').where({ tenant }).whereNot('user_id', f.userId).first('user_id');
    await trx()('task_resources').insert({
      tenant, task_id: f.taskId, assigned_to: f.userId, additional_user_id: additional.user_id,
    });
    await trx()('project_task_dependencies').insert({
      tenant, predecessor_task_id: f.taskId, successor_task_id: successorId, dependency_type: 'blocks',
    });
    await assignProjectRule(f.userId, [relation], [f.clientId], 'read');

    const templateId = await createTemplateFromProject(f.projectId, { template_name: 'Projected clone' }, { copyAssignments: true });
    expect(templateId).toEqual(expect.any(String));
    const dependencies = () => trx()('project_template_dependencies').where({ tenant });
    const resources = () => trx()('project_template_task_resources').where({ tenant });
    expect(await resources()).toHaveLength(relation === 'task_resources' ? 0 : 1);
    expect(await dependencies()).toHaveLength(relation === 'project_task_dependencies' ? 0 : 1);

    await trx()('authorization_bundle_assignments').where({ tenant, target_id: f.userId }).delete();
    await expect(createTemplateFromProject(f.projectId, { template_name: 'Full clone' }, { copyAssignments: true }))
      .resolves.toEqual(expect.any(String));
    expect(await resources()).toHaveLength(relation === 'task_resources' ? 1 : 2);
    expect(await dependencies()).toHaveLength(relation === 'project_task_dependencies' ? 1 : 2);
  });

  const interactionStatus = {
    name: 'Acceptance interaction status',
    status_type: 'interaction',
    item_type: 'interaction',
    is_closed: false,
  } as const;

  it.each(['create', 'update', 'delete'] as const)('T011 requires settings:%s and an internal principal', async operation => {
    await createInternalUser();
    const statusId = randomUUID();
    if (operation !== 'create') {
      await trx()('statuses').insert({ ...interactionStatus, tenant, status_id: statusId, order_number: 10 });
    }
    const invoke = {
      create: () => createStatus({ ...interactionStatus } as never),
      update: () => updateStatus(statusId, { name: 'Allowed rename' }),
      delete: () => deleteStatus(statusId),
    }[operation];
    const denial = operation === 'delete' ? { code: 'PERMISSION_DENIED', dependencies: [] } : permissionDenial;
    const toCheck = () => trx()('statuses').where({ tenant, status_type: 'interaction' }).select('*');
    const before = await toCheck();

    testState.permissions = new Set(['settings:create', 'settings:update', 'settings:delete'].filter(
      permission => permission !== `settings:${operation}`,
    ));
    await expect(invoke()).resolves.toMatchObject(denial);
    if (operation === 'delete') await expect(preCheckDeletion('status', statusId)).resolves.toMatchObject(denial);
    expect(await toCheck()).toEqual(before);

    testState.permissions = new Set([`settings:${operation}`]);
    testState.user.user_type = 'client';
    await expect(invoke()).resolves.toMatchObject(denial);
    if (operation === 'delete') await expect(preCheckDeletion('status', statusId)).resolves.toMatchObject(denial);
    expect(await toCheck()).toEqual(before);

    testState.user.user_type = 'internal';
    if (operation === 'delete') {
      await expect(preCheckDeletion('status', statusId)).resolves.toMatchObject({ canDelete: true });
      await expect(invoke()).resolves.toMatchObject({ success: true, deleted: true });
    } else {
      await expect(invoke()).resolves.toMatchObject({ status_type: 'interaction' });
    }
  });

  it.each([['interaction', 'project'], ['project_task', 'interaction']] as const)(
    'T011 requires update permission for both %s and %s during a type change',
    async (stored, requested) => {
      await createInternalUser();
      const statusId = randomUUID();
      await trx()('statuses').insert({
        ...interactionStatus, tenant, status_id: statusId, status_type: stored, item_type: stored, order_number: 100,
      });
      for (const permission of ['project:update', 'settings:update']) {
        testState.permissions = new Set([permission]);
        await expect(updateStatus(statusId, { status_type: requested, item_type: requested })).resolves.toMatchObject(permissionDenial);
        expect(await trx()('statuses').where({ tenant, status_id: statusId }).first()).toMatchObject({ status_type: stored, item_type: stored });
      }
      testState.permissions = new Set(['project:update', 'settings:update']);
      testState.user.user_type = 'client';
      await expect(updateStatus(statusId, { status_type: requested, item_type: requested })).resolves.toMatchObject(permissionDenial);
      expect(await trx()('statuses').where({ tenant, status_id: statusId }).first()).toMatchObject({ status_type: stored });
      testState.user.user_type = 'internal';
      await expect(updateStatus(statusId, { status_type: requested, item_type: requested })).resolves.toMatchObject({ status_type: requested, item_type: requested });
    },
  );

  it('T011 preserves project status permissions and ticket-status rejection', async () => {
    await createInternalUser();
    const input = { ...interactionStatus, name: 'Acceptance status' };
    testState.permissions.clear();
    await expect(createStatus({ ...input, status_type: 'project', item_type: 'project' } as never)).resolves.toMatchObject(permissionDenial);
    await expect(createStatus({ ...input, status_type: 'project_task', item_type: 'project_task' } as never)).resolves.toMatchObject(permissionDenial);
    await expect(createStatus({ ...input, status_type: 'ticket' } as never)).resolves.toMatchObject({ actionError: expect.stringContaining('board settings') });
    testState.permissions.add('project:update');
    for (const type of ['project', 'project_task'] as const) {
      const created = await createStatus({ ...input, status_type: type, item_type: type } as never);
      expect(created).toMatchObject({ status_type: type, status_id: expect.any(String) });
      const id = (created as { status_id: string }).status_id;
      testState.permissions.delete('project:update');
      await expect(updateStatus(id, { name: 'Denied status edit' })).resolves.toMatchObject(permissionDenial);
      await expect(deleteStatus(id)).resolves.toMatchObject({ code: 'PERMISSION_DENIED' });
      testState.permissions.add('project:update');
      await expect(updateStatus(id, { name: 'Allowed status edit' })).resolves.toMatchObject({ name: 'Allowed status edit' });
      await expect(deleteStatus(id)).resolves.toMatchObject({ success: true });
    }
    const ticketStatus = await trx()('statuses').where({ tenant, status_type: 'ticket' }).first();
    await expect(updateStatus(ticketStatus.status_id, { status_type: 'interaction' })).resolves.toMatchObject({ actionError: expect.stringContaining('board settings') });
    await expect(deleteStatus(ticketStatus.status_id)).resolves.toMatchObject({ success: false, message: expect.stringContaining('board settings') });
  });

  it('T011 checks item_type when it also classifies a row', async () => {
    await createInternalUser();
    const statusId = randomUUID();
    await trx()('statuses').insert({
      ...interactionStatus, tenant, status_id: statusId, status_type: 'project', item_type: 'project', order_number: 100,
    });
    testState.permissions = new Set(['project:update']);
    await expect(updateStatus(statusId, { item_type: 'interaction' })).resolves.toMatchObject(permissionDenial);
    await expect(updateStatus(statusId, { item_type: 'ticket' })).resolves.toMatchObject({ actionError: expect.stringContaining('board settings') });
    await expect(createStatus({
      ...interactionStatus, name: 'Denied ticket status', status_type: 'project', item_type: 'ticket',
    } as never)).resolves.toMatchObject({ actionError: expect.stringContaining('board settings') });
    expect(await trx()('statuses').where({ tenant, status_id: statusId }).first()).toMatchObject({ item_type: 'project' });
    expect(await trx()('statuses').where({ tenant, name: 'Denied ticket status' })).toEqual([]);

    testState.permissions.add('settings:update');
    await expect(updateStatus(statusId, { item_type: 'interaction' })).resolves.toMatchObject({ item_type: 'interaction' });
    await expect(updateStatus(statusId, { item_type: 'project' })).resolves.toMatchObject({ item_type: 'project' });
    await trx()('statuses').where({ tenant, status_id: statusId }).update({ item_type: 'ticket' });
    testState.permissions.add('settings:delete');
    await expect(preCheckDeletion('status', statusId)).resolves.toMatchObject({ canDelete: false, code: 'PERMISSION_DENIED', dependencies: [] });
    await expect(deleteStatus(statusId)).resolves.toMatchObject({ success: false, message: expect.stringContaining('board settings') });
    expect(await trx()('statuses').where({ tenant, status_id: statusId }).first()).toMatchObject({ item_type: 'ticket' });
  });

  it('T011 allows authorized onboarding board-status deletion and checks dependencies after permission', async () => {
    await createInternalUser();
    const usedStatus = await trx()('statuses').where({ tenant, status_type: 'ticket' }).first();
    const statusId = randomUUID();
    await trx()('statuses').insert({
      ...interactionStatus, tenant, status_id: statusId, board_id: usedStatus.board_id,
      status_type: 'ticket', item_type: 'ticket', order_number: 100,
    });
    testState.permissions = new Set(['settings:delete', 'ticket:delete']);
    const denied = { canDelete: false, code: 'PERMISSION_DENIED', dependencies: [] };
    await expect(preCheckDeletion('status', statusId)).resolves.toMatchObject(denied);
    await expect(deleteReferenceDataItem('statuses', usedStatus.status_id)).resolves.toMatchObject(denied);

    testState.permissions = new Set(['ticket_settings:update']);
    testState.user.user_type = 'client';
    await expect(preCheckDeletion('status', statusId)).resolves.toMatchObject(denied);
    await expect(deleteReferenceDataItem('statuses', statusId)).resolves.toMatchObject(denied);
    expect(await trx()('statuses').where({ tenant, status_id: statusId }).first()).toBeDefined();

    testState.user.user_type = 'internal';
    await expect(preCheckDeletion('status', usedStatus.status_id)).resolves.toMatchObject({ canDelete: false, code: 'DEPENDENCIES_EXIST' });
    await expect(preCheckDeletion('status', statusId)).resolves.toMatchObject({ canDelete: true });
    await expect(deleteReferenceDataItem('statuses', statusId)).resolves.toMatchObject({ success: true, deleted: true });
    expect(await trx()('statuses').where({ tenant, status_id: statusId }).first()).toBeUndefined();
  });

  it.each([
    ['project', 'project:update'], ['project_task', 'project:update'], ['interaction', 'settings:delete'],
  ] as const)('T011 gates generic %s deletion with %s', async (type, permission) => {
    await createInternalUser();
    const statusId = randomUUID();
    await trx()('statuses').insert({
      ...interactionStatus, tenant, status_id: statusId, status_type: type, item_type: type, order_number: 100,
    });
    testState.permissions = new Set(['ticket_settings:update', 'settings:update']);
    const denied = { canDelete: false, code: 'PERMISSION_DENIED', dependencies: [] };
    await expect(preCheckDeletion('status', statusId)).resolves.toMatchObject(denied);
    await expect(deleteReferenceDataItem('statuses', statusId)).resolves.toMatchObject(denied);
    expect(await trx()('statuses').where({ tenant, status_id: statusId }).first()).toBeDefined();

    testState.permissions = new Set([permission]);
    await expect(preCheckDeletion('status', statusId)).resolves.toMatchObject({ canDelete: true });
    await expect(deleteReferenceDataItem('statuses', statusId)).resolves.toMatchObject({ success: true, deleted: true });
    expect(await trx()('statuses').where({ tenant, status_id: statusId }).first()).toBeUndefined();
  });

  it('T012 conceals an inaccessible project exactly like a missing project', async () => {
    const f = await fixture();
    await assignProjectRule(f.userId, [], [f.clientId], 'delete');
    await expect(preCheckDeletion('project', f.foreignProjectId)).resolves.toEqual(await preCheckDeletion('project', randomUUID()));
    expect((await preCheckDeletion('project', f.projectId)).code).not.toBe('PERMISSION_DENIED');
    const denied = await deleteProject(f.foreignProjectId);
    expect(denied).toEqual(await deleteProject(randomUUID()));
    expect(denied).toMatchObject({ success: false, dependencies: [], alternatives: [] });
    expect(await trx()('projects').where({ tenant, project_id: f.foreignProjectId }).first()).toBeDefined();
  });
  it('T012 checks current delete scope again within the database transaction', async () => {
    const f = await fixture();
    const bundleId = await assignProjectRule(f.userId, [], [f.clientId], 'delete');
    const loadProject = ProjectModel.getById;
    const probe = vi.spyOn(ProjectModel, 'getById').mockImplementation(async (conn, tenantId, id, forUpdate) => {
      if (id === f.projectId && forUpdate) {
        await conn('authorization_bundle_rules').where({ tenant, bundle_id: bundleId }).update({
          config: JSON.stringify({ selectedClientIds: [f.foreignClientId] }),
        });
      }
      return loadProject(conn, tenantId, id, forUpdate);
    });

    expect(await deleteProject(f.projectId)).toMatchObject({
      success: false, message: 'Project not found', dependencies: [], alternatives: [],
    });
    expect(probe).toHaveBeenCalledWith(expect.anything(), tenant, f.projectId, true);
    expect(await trx()('projects').where({ tenant, project_id: f.projectId }).first()).toBeDefined();
  });

  async function apiFixture(clientSuffix = '') {
    const f = await fixture(clientSuffix);
    const itemId = await createChecklistItem(f.foreignTaskId, 'Secret checklist title');
    const mappingId = randomUUID();
    await trx()('project_status_mappings').insert({
      tenant, project_id: f.foreignProjectId, project_status_mapping_id: mappingId,
      custom_name: 'Secret status title', display_order: 1, is_standard: false,
    });
    const service = ProjectService.prototype as unknown as {
      getDbForContext(context: { db?: Knex }): Promise<Knex>;
    };
    vi.spyOn(service, 'getDbForContext').mockImplementation(async context => context.db ?? testState.trx);
    const controller = new class extends ApiProjectController {
      protected async assertProductApiAccess() {}
    }();
    const project = `/api/v1/projects/${f.foreignProjectId}`;
    const phase = `${project}/phases/${f.foreignPhaseId}`;
    const task = `/api/v1/projects/tasks/${f.foreignTaskId}`;
    const checklist = `${task}/checklist`;

    const request = (path: string, method = 'GET', data?: Record<string, unknown>) =>
      new NextRequest(`http://localhost${path}`, {
        method, headers: { 'x-api-key': 'fixture-key', 'content-type': 'application/json' },
        body: data ? JSON.stringify(data) : undefined,
      });
    return { ...f, controller, request, itemId, mappingId, project, phase, task, checklist };
  }

  it('T005 conceals hidden tasks and projects their checklist collection and fields', async () => {
    const f = await apiFixture();
    const get = () => f.controller.getTaskChecklist()(f.request(f.checklist));
    expect(await (await get()).json()).toMatchObject({ data: [{ item_name: 'Secret checklist title' }] });
    for (const [field, expectedStatus] of [
      ['task_checklist_items.item_name', 200], ['task_checklist_items', 200], ['project_tasks', 404],
    ] as const) {
      await assignProjectRule(f.userId, [field], [f.foreignClientId], 'read');
      const response = await get();
      expect(response.status).toBe(expectedStatus);
      const body = await response.json();
      expect(JSON.stringify(body)).not.toContain('Secret checklist title');
      if (field === 'task_checklist_items') expect(body.data).toEqual([]);
      await trx()('authorization_bundle_assignments').where({ tenant, target_id: f.userId }).delete();
    }
  });

  it('T006 masks status labels and suppresses hidden mappings', async () => {
    const f = await apiFixture();
    const get = () => f.controller.getTaskStatusMappings()(f.request(`${f.project}/task-status-mappings`));
    expect(await (await get()).json()).toMatchObject({ data: [{ custom_name: 'Secret status title', name: 'Secret status title' }] });
    await assignProjectRule(f.userId, ['project_status_mappings.custom_name'], [f.foreignClientId], 'read');
    const fieldsHidden = await (await get()).json();
    expect(fieldsHidden.data).toEqual([expect.objectContaining({ status_name: null, name: null })]);
    expect(JSON.stringify(fieldsHidden)).not.toContain('Secret status title');
    await trx()('authorization_bundle_assignments').where({ tenant, target_id: f.userId }).delete();
    await assignProjectRule(f.userId, ['project_status_mappings'], [f.foreignClientId], 'read');
    expect(await (await get()).json()).toMatchObject({ data: [] });
  });

  const projectIdCasings = ['lowercase', 'mixed-case'] as const;
  const projectRequestId = (id: string, casing: typeof projectIdCasings[number]) =>
    casing === 'mixed-case' ? id[0].toUpperCase() + id.slice(1) : id;

  it.each(projectIdCasings)('T013 projects single REST writes with a %s UUID under stored and resulting restrictions', async casing => {
    const f = await apiFixture();
    const row = () => trx()('projects').where({ tenant, project_id: f.projectId });
    await row().update({
      description: 'Private destination notes', budgeted_hours: '40', assigned_to: f.userId,
      completion_timestamps: ['2026-01-01T00:00:00Z'],
    });
    setResponseMask(f.userId, ({ record, resource }) => {
      if (record?.clientId === f.clientId && resource.action === 'update') return ['projects.budgeted_hours'];
      if (record?.clientId === f.foreignClientId && resource.action === 'read') {
        return ['projects.description', 'projects.assigned_to', 'projects.status'];
      }
      return [];
    });

    const path = `/api/v1/projects/${projectRequestId(f.projectId, casing)}`;
    const update = (patch: Record<string, unknown>) => f.controller.update()(f.request(path, 'PUT', patch));
    const response = await update({ client_id: f.foreignClientId });
    const persisted = await row().first();
    expect(persisted).toMatchObject({
      client_id: f.foreignClientId, description: 'Private destination notes', assigned_to: f.userId,
      budgeted_hours: '40', status: defaultStatusId, completion_timestamps: [new Date('2026-01-01T00:00:00Z')],
    });
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data).toMatchObject({ project_id: f.projectId, client_id: f.foreignClientId });
    for (const field of ['budgeted_hours', 'description', 'assigned_to', 'status']) {
      expect.soft(data).not.toHaveProperty(field);
    }
    expect(data.completion_timestamps).toBeNull();

    await createInternalUser();
    const unrestricted = await update({ project_name: 'Control edit' });
    expect(unrestricted.status).toBe(200);
    expect((await unrestricted.json()).data).toEqual(JSON.parse(JSON.stringify(await row().first())));
  });

  const bulkUpdates = [
    ['bulkUpdate', 'bulk-update', { updates: { project_name: 'Bulk edit' } }, { project_name: 'Bulk edit' }],
    ['bulkAssign', 'bulk-assign', {}, {}],
    ['bulkStatusUpdate', 'bulk-status', {}, {}],
  ] as const;

  const bulkCases = bulkUpdates.flatMap(operation => projectIdCasings.map(casing => [casing, ...operation] as const));
  it.each(bulkCases)('T013 %s UUIDs in %s retain per-project masks', async (casing, operation, path, patch, persistedPatch) => {
    const f = await apiFixture();
    const row = (id: string) => trx()('projects').where({ tenant, project_id: id });
    const statusId = await createClosedStatus(`${operation} ${casing}`);
    await row(f.projectId).update({ description: 'First project notes', budgeted_hours: 40 });
    await row(f.foreignProjectId).update({
      description: 'Second project notes', budgeted_hours: 60,
      // A stored closed status that the bulk edit leaves alone and the second project's mask hides.
      ...(operation === 'bulkUpdate' ? { status: statusId, completion_timestamps: ['2026-01-01T00:00:00Z'] } : {}),
    });
    setResponseMask(f.userId, ({ record, resource }) => {
      if (resource.action !== 'update') return [];
      if (record?.id === f.projectId) {
        return operation !== 'bulkAssign' || record.ownerUserId === f.userId ? ['projects.description'] : [];
      }
      if (record?.id === f.foreignProjectId) {
        return operation === 'bulkUpdate' ? ['projects.budgeted_hours', 'projects.status'] : ['projects.budgeted_hours'];
      }
      return [];
    });

    const response = await f.controller[operation]()(f.request(`/api/v1/projects/${path}`, 'PUT', {
      projectIds: [projectRequestId(f.foreignProjectId, casing), f.projectId],
      ...patch,
      ...(operation === 'bulkAssign' ? { assignments: f.userId } : {}),
      ...(operation === 'bulkStatusUpdate' ? { status: statusId } : {}),
    }));
    for (const id of [f.projectId, f.foreignProjectId]) {
      const persisted = await row(id).first();
      expect(persisted).toMatchObject(persistedPatch);
      if (operation === 'bulkAssign') expect(persisted.assigned_to).toBe(f.userId);
      if (operation === 'bulkStatusUpdate') {
        expect(persisted.status).toBe(statusId);
        expect(persisted.completion_timestamps).toHaveLength(1);
      }
    }
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.map(({ project_id }: { project_id: string }) => project_id)).toEqual([f.foreignProjectId, f.projectId]);
    const [second, first] = data;
    expect(second.description).toBe('Second project notes');
    expect.soft(second).not.toHaveProperty('budgeted_hours');
    expect(first.budgeted_hours).toBe('40');
    expect.soft(first).not.toHaveProperty('description');
    if (operation === 'bulkStatusUpdate') {
      expect(first.status).toBe(statusId);
      expect(first.completion_timestamps).toHaveLength(1);
      expect(second.status).toBe(statusId);
    }
    if (operation === 'bulkUpdate') {
      expect(first.status).toBe(defaultStatusId);
      expect.soft(second).not.toHaveProperty('status');
      expect(second.completion_timestamps).toBeNull();
    }
  });

  async function createClosedStatus(label: string): Promise<string> {
    const statusId = randomUUID();
    await trx()('statuses').insert({
      tenant, status_id: statusId, status_type: 'project', name: `Closed ${label} ${statusId}`, is_closed: true,
      order_number: 1000 + Math.floor(Math.random() * 1_000_000),
    });
    return statusId;
  }

  it.each([
    ['bulkUpdate', 'bulk-update', 'projects.project_name'],
    ['bulkAssign', 'bulk-assign', 'projects.assigned_to'],
    ['bulkStatusUpdate', 'bulk-status', 'projects.status'],
  ] as const)('T013 %s naming a hidden field is refused and rolls back the batch', async (operation, path, hidden) => {
    const f = await apiFixture();
    const statusId = await createClosedStatus(operation);
    const rows = () => trx()('projects').where({ tenant }).whereIn('project_id', [f.projectId, f.foreignProjectId]).orderBy('project_id');
    const before = await rows();
    // Only the second project hides it, so the first write has already happened when the batch is refused.
    setResponseMask(f.userId, ({ record, resource }) =>
      record?.id === f.foreignProjectId && resource.action === 'update' ? [hidden] : []);

    const response = await f.controller[operation]()(f.request(`/api/v1/projects/${path}`, 'PUT', {
      projectIds: [f.projectId, f.foreignProjectId],
      ...(operation === 'bulkUpdate' ? { updates: { project_name: 'Bulk edit' } } : {}),
      ...(operation === 'bulkAssign' ? { assignments: f.userId } : {}),
      ...(operation === 'bulkStatusUpdate' ? { status: statusId } : {}),
    }));

    expect(response.status, await response.text()).toBe(403);
    expect(await rows()).toEqual(before);
  });

  describe('REST project writes of hidden fields', () => {
    const projectRow = (projectId: string) => trx()('projects').where({ tenant, project_id: projectId }).first();
    const put = (f: Awaited<ReturnType<typeof apiFixture>>, patch: Record<string, unknown>) =>
      f.controller.update()(f.request(`/api/v1/projects/${f.foreignProjectId}`, 'PUT', patch));

    it.each(['read', 'update'] as const)('refuses a field a %s rule hides and saves and masks visible edits', async action => {
      const f = await apiFixture();
      await trx()('projects').where({ tenant, project_id: f.foreignProjectId }).update({ description: 'Stored hidden value' });
      await assignProjectRule(f.userId, ['projects.description'], [f.foreignClientId], action);
      const before = await projectRow(f.foreignProjectId);

      const refused = await put(f, { project_name: 'Refused', description: 'Overwritten' });
      expect(refused.status, await refused.text()).toBe(403);
      expect(await projectRow(f.foreignProjectId)).toEqual(before);

      const saved = await put(f, { project_name: 'Visible edit' });
      expect(saved.status).toBe(200);
      const { data } = await saved.json();
      expect(data.project_name).toBe('Visible edit');
      expect(data).not.toHaveProperty('description');
      expect(await projectRow(f.foreignProjectId))
        .toMatchObject({ project_name: 'Visible edit', description: 'Stored hidden value' });
    });

    it.each([
      ['a derived status field', 'projects.status_name', 'status'],
      ['a derived closed flag', 'projects.is_closed', 'status'],
      ['the singular alias', 'project.budgeted_hours', 'budgeted_hours'],
    ] as const)('matches %s as the server action does', async (_label, hidden, field) => {
      const f = await apiFixture();
      const value = field === 'status' ? await createClosedStatus(hidden) : 12;
      await assignProjectRule(f.userId, [hidden], [f.foreignClientId]);
      const before = await projectRow(f.foreignProjectId);

      const response = await put(f, { [field]: value });

      expect(response.status, await response.text()).toBe(403);
      expect(await projectRow(f.foreignProjectId)).toEqual(before);
      await expect(updateProject(f.foreignProjectId, { [field]: value })).resolves.toMatchObject(permissionDenial);
    });

    it('applies the masks of the resulting record when an edit changes scope', async () => {
      const f = await apiFixture();
      setResponseMask(f.userId, ({ record }) => record?.clientId === f.clientId ? ['projects.description'] : []);
      const before = await projectRow(f.foreignProjectId);

      const refused = await put(f, { client_id: f.clientId, description: 'Hidden at the destination' });
      expect(refused.status, await refused.text()).toBe(403);
      expect(await projectRow(f.foreignProjectId)).toEqual(before);

      const moved = await put(f, { client_id: f.clientId });
      expect(moved.status, await moved.text()).toBe(200);
      expect(await projectRow(f.foreignProjectId)).toMatchObject({ client_id: f.clientId });
    });

    it('leaves background service callers, who have no user or API key, unrestricted', async () => {
      const f = await apiFixture();
      await assignProjectRule(f.userId, ['projects.description'], [f.foreignClientId]);

      await new ProjectService().update(f.foreignProjectId, { description: 'Background write' },
        { tenant, userId: f.userId, db: trx() } as never);

      expect(await projectRow(f.foreignProjectId)).toMatchObject({ description: 'Background write' });
    });
  });

  it('T013 rolls back an earlier bulk update when a later candidate is denied', async () => {
    const f = await apiFixture();
    setResponseMask(f.userId, ({ record }) =>
      record?.id === f.foreignProjectId && record.clientId === f.clientId ? ['projects.project_id'] : []);
    const response = await f.controller.bulkUpdate()(f.request('/api/v1/projects/bulk-update', 'PUT', {
      projectIds: [f.projectId, f.foreignProjectId],
      updates: { project_name: 'Should roll back', client_id: f.clientId },
    }));
    expect(response.status).toBe(403);
    const { error } = await response.json();
    expect(error.message).toContain('Cannot update project scope');
    expect(await trx()('projects').where({ tenant }).whereIn('project_id', [f.projectId, f.foreignProjectId])
      .select('project_name', 'client_id')).toEqual(expect.arrayContaining([
        { project_name: 'Original project', client_id: f.clientId },
        { project_name: 'Foreign project', client_id: f.foreignClientId },
      ]));
  });

  async function waitForProjectLock<T>(holder: Knex.Transaction, waiter: Knex.Transaction, startEdit: () => Promise<T>) {
    const { rows: [{ pid: holderPid }] } = await holder.raw('SELECT pg_backend_pid() AS pid');
    const { rows: [{ pid: waiterPid }] } = await waiter.raw('SELECT pg_backend_pid() AS pid');
    expect(waiterPid).not.toBe(holderPid);
    const edit = startEdit();
    // Attach a rejection handler immediately so a deadlock is reported by
    // the test that owns the transaction.
    const result = edit.then(value => ({ value }), (error: unknown) => ({ error }));
    for (let attempt = 0; attempt < 100; attempt++) {
      const { rows } = await knex.raw('SELECT ? = ANY(pg_blocking_pids(?)) AS blocked', [holderPid, waiterPid]);
      if (rows[0].blocked) return { result };
      await delay(20);
    }
    throw new Error('The child transaction did not wait on the project lock');
  }

  async function commitFixtureForContention() {
    await trx().commit();
    globalThis.__algaAuthorizationKernelSingleton = createAuthorizationKernel({
      builtinProvider: new BuiltinAuthorizationKernelProvider(),
      bundleProvider: createBundleNarrowingProvider(knex),
      rbacEvaluator: async () => true,
    });
  }

  it.each(['task action', 'phase action', 'REST task', 'REST phase'] as const)(
    'serializes structure changes with a contending %s',
    async operation => {
      const f = await apiFixture(` ${operation}`);
      await assignProjectRule(f.userId, [], [f.foreignClientId]);
      await commitFixtureForContention();

      const structure = await knex.transaction();
      const child = await knex.transaction();
      let edit: Promise<unknown> | undefined;
      try {
        await structure.raw("SET LOCAL statement_timeout = '5s'");
        await child.raw("SET LOCAL statement_timeout = '5s'");
        // Pause the structure transaction at the point where it owns the project
        // lock, before it requests either child lock.
        await structure('projects').where({ tenant, project_id: f.foreignProjectId }).forUpdate().first();
        testState.trx = child;
        const patch = { description: 'Child edit' };
        const edits = {
          'task action': () => updateTaskWithChecklist(f.foreignTaskId, patch),
          'phase action': () => updatePhase(f.foreignPhaseId, patch),
          'REST task': () => f.controller.updateTask()(f.request(f.task, 'PUT', patch)),
          'REST phase': () => f.controller.updatePhase()(f.request(f.phase, 'PUT', patch)),
        };
        // Keep the pending edit available for cleanup if the wait check fails.
        const pending = await waitForProjectLock<unknown>(structure, child, () => (edit = edits[operation]()));

        testState.trx = structure;
        expect(await updateProjectStructure(f.foreignProjectId, {
          phases: [{ phase_id: f.foreignPhaseId, phase_name: 'Structure phase' }],
          tasks: [{ task_id: f.foreignTaskId, task_name: 'Structure task' }],
        })).toBeUndefined();
        await structure.commit();
        const outcome = await pending.result;
        if ('error' in outcome) throw outcome.error;
        const result = outcome.value;
        if (result instanceof Response) expect(result.status, await result.text()).toBe(200);
        else expect(result).toMatchObject(patch);
        await child.commit();

        const phase = await knex('project_phases').where({ tenant, phase_id: f.foreignPhaseId }).first();
        const task = await knex('project_tasks').where({ tenant, task_id: f.foreignTaskId }).first();
        expect(phase).toMatchObject({ project_id: f.foreignProjectId, phase_name: 'Structure phase' });
        expect(task).toMatchObject({ phase_id: f.foreignPhaseId, task_name: 'Structure task' });
        expect(operation.includes('task') ? task : phase).toMatchObject(patch);

        testState.trx = await knex.transaction();
        expect(await updateProjectStructure(f.foreignProjectId, {
          phases: [{ phase_id: f.foreignPhaseId, phase_name: 'Must roll back' }],
          tasks: [{ task_id: f.taskId, task_name: 'Foreign write' }],
        })).toEqual({ actionError: 'Project task not found' });
        await trx().commit();
        expect(await knex('project_phases').where({ tenant, phase_id: f.foreignPhaseId }).first()).toEqual(phase);
        expect(await knex('project_tasks').where({ tenant, task_id: f.taskId }).first())
          .toMatchObject({ task_name: 'Original task', phase_id: f.phaseId });
      } finally {
        if (!structure.isCompleted()) await structure.rollback();
        await edit?.catch(() => undefined);
        if (!child.isCompleted()) await child.rollback();
      }
    },
    15000,
  );

  it.each(['ownership', 'update scope', 'read mask', 'hidden field'] as const)('checks a waiting REST task edit after %s changes', async change => {
    const f = await apiFixture(` ${change}`);
    // Both masks start to apply only once the waiting writer's project has moved to the other client.
    const masked = change === 'read mask' || change === 'hidden field';
    if (masked) {
      setResponseMask(f.userId, ({ record, resource }) =>
        resource.action === 'read' && record?.clientId === f.clientId ? ['project_tasks.description'] : []);
    } else {
      await assignProjectRule(f.userId, [], [f.foreignClientId]);
    }
    await commitFixtureForContention();

    const holder = await knex.transaction();
    const writer = await knex.transaction();
    let edit: Promise<Response> | undefined;
    try {
      await holder.raw("SET LOCAL statement_timeout = '5s'");
      await writer.raw("SET LOCAL statement_timeout = '5s'");
      await holder('projects').where({ tenant, project_id: f.foreignProjectId }).forUpdate().first();
      testState.trx = writer;
      const pending = await waitForProjectLock(holder, writer, () => (edit = f.controller.updateTask()(
        f.request(f.task, 'PUT', change === 'read mask'
          ? { task_name: 'Waiting edit' } : { task_name: 'Waiting edit', description: 'Transaction-only mask' }),
      )));
      if (change === 'ownership') {
        await holder('project_tasks').where({ tenant, task_id: f.foreignTaskId }).update({ phase_id: f.phaseId });
      } else {
        await holder('projects').where({ tenant, project_id: f.foreignProjectId }).update({ client_id: f.clientId });
      }
      if (change === 'read mask') {
        await holder('project_tasks').where({ tenant, task_id: f.foreignTaskId }).update({ description: 'Transaction-only mask' });
      }
      await holder.commit();

      const outcome = await pending.result;
      if ('error' in outcome) throw outcome.error;
      const response = outcome.value;
      const payload = await response.json();
      expect(response.status, JSON.stringify(payload)).toBe(change === 'ownership' ? 404 : change === 'read mask' ? 200 : 403);
      await writer.commit();
      const persisted = await knex('project_tasks').where({ tenant, task_id: f.foreignTaskId }).first();
      expect(persisted.phase_id).toBe(change === 'ownership' ? f.phaseId : f.foreignPhaseId);
      if (change === 'read mask') {
        expect(persisted).toMatchObject({ task_name: 'Waiting edit', description: 'Transaction-only mask' });
        expect(payload.data.task_name).toBe('Waiting edit');
        expect(payload.data.description ?? null).toBeNull();
      } else {
        expect(persisted).toMatchObject({ task_name: 'Foreign task', description: null });
      }
    } finally {
      if (!holder.isCompleted()) await holder.rollback();
      await edit?.catch(() => undefined);
      if (!writer.isCompleted()) await writer.rollback();
    }
  }, 15000);

  describe.each(['reorder', 'batch reorder', 'assign team', 'remove team', 'status change'] as const)('waiting %s', operation => {
    const scenarios = ['moves out of scope', 'stays in scope'];
    if (operation === 'batch reorder') scenarios.push('partially moves out of scope');
    it.each(scenarios)('checks ownership when the task selection %s', async scenario => {
      const f = await fixture(` ${operation} ${scenario}`);
      const lead = await createInternalUser();
      const member = await createInternalUser();
      const teamId = randomUUID();
      const mappingId = randomUUID();
      const taskIds = operation === 'batch reorder' ? [f.taskId, await createTask(f.phaseId, 'Second task')] : [f.taskId];
      testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
      await assignProjectRule(f.userId, [], [f.clientId]);
      await trx()('teams').insert({ tenant, team_id: teamId, team_name: `Team ${teamId}`, manager_id: lead });
      await trx()('team_members').insert({ tenant, team_id: teamId, user_id: member, role: 'member' });
      if (operation === 'status change') {
        await trx()('project_status_mappings').insert({
          tenant, project_id: f.projectId, project_status_mapping_id: mappingId,
          custom_name: 'In progress', display_order: 1, is_standard: false,
        });
      }
      if (operation === 'remove team') {
        await trx()('project_tasks').where({ tenant, task_id: f.taskId })
          .update({ assigned_team_id: teamId, assigned_to: lead });
      }
      if (operation === 'assign team' || operation === 'remove team') {
        await trx()('task_resources').insert({
          tenant, task_id: f.taskId, assigned_to: member, additional_user_id: lead,
          role: operation === 'remove team' ? 'team_member' : null,
        });
      }
      await commitFixtureForContention();

      const readTasks = () => knex('project_tasks').where({ tenant }).whereIn('task_id', taskIds).orderBy('task_id');
      const readResources = () => knex('task_resources').where({ tenant, task_id: f.taskId }).orderBy('assignment_id');
      const initialTasks = await readTasks();
      const initialResources = await readResources();
      const holder = await knex.transaction();
      const writer = await knex.transaction();
      let edit: Promise<unknown> | undefined;
      try {
        await holder.raw("SET LOCAL statement_timeout = '5s'");
        await writer.raw("SET LOCAL statement_timeout = '5s'");
        await holder('projects').where({ tenant }).whereIn('project_id', [f.projectId, f.foreignProjectId])
          .orderBy('project_id').forUpdate().select('project_id');
        testState.trx = writer;
        const writes = {
          reorder: () => reorderTask(f.taskId),
          'batch reorder': () => reorderTasksInStatus(taskIds.map((taskId, index) => ({ taskId, newWbsCode: `9.${index + 1}` }))),
          'assign team': () => assignTeamToProjectTask(f.taskId, teamId),
          'remove team': () => removeTeamFromProjectTask(f.taskId, { mode: 'remove_all' }),
          'status change': () => updateTaskStatus(f.taskId, mappingId),
        };
        const pending = await waitForProjectLock<unknown>(holder, writer, () => (edit = writes[operation]()));
        const movingIds = scenario === 'moves out of scope' ? taskIds
          : scenario === 'partially moves out of scope' ? [f.taskId] : [];
        if (movingIds.length) {
          await holder('project_tasks').where({ tenant }).whereIn('task_id', movingIds).update({ phase_id: f.foreignPhaseId });
        } else if (operation === 'remove team') {
          // The current primary agent changed while removal waited. The team's
          // former lead must not determine whether that new assignment is cleared.
          await holder('project_tasks').where({ tenant, task_id: f.taskId }).update({ assigned_to: member });
        }
        await holder.commit();

        const outcome = await pending.result;
        if ('error' in outcome) throw outcome.error;
        await writer.commit();
        const tasksAfter = await readTasks();
        const resourcesAfter = await readResources();
        if (movingIds.length) {
          expect(tasksAfter).toEqual(initialTasks.map(task =>
            movingIds.includes(task.task_id) ? { ...task, phase_id: f.foreignPhaseId } : task,
          ));
          expect(resourcesAfter).toEqual(initialResources);
          expect(outcome.value).toEqual({ actionError: 'Task not found' });
        } else if (operation === 'status change') {
          expect(outcome.value).toMatchObject({ project_status_mapping_id: mappingId });
          expect(tasksAfter[0]).toMatchObject({ project_status_mapping_id: mappingId });
        } else {
          expect(outcome.value).toBeUndefined();
          if (operation === 'reorder') expect(tasksAfter[0].order_key).not.toBe(initialTasks[0].order_key);
          if (operation === 'batch reorder') expect(tasksAfter.map(task => task.wbs_code).sort()).toEqual(['9.1', '9.2']);
          if (operation === 'assign team') {
            expect(tasksAfter[0]).toMatchObject({ assigned_to: lead, assigned_team_id: teamId });
            expect(resourcesAfter).toEqual([expect.objectContaining({ additional_user_id: member, role: 'team_member' })]);
          }
          if (operation === 'remove team') {
            expect(tasksAfter[0]).toMatchObject({ assigned_to: member, assigned_team_id: null });
            expect(resourcesAfter).toEqual([]);
          }
        }
      } finally {
        if (!holder.isCompleted()) await holder.rollback();
        await edit?.catch(() => undefined);
        if (!writer.isCompleted()) await writer.rollback();
      }
    }, 15000);
  });

  // `defaulted` is a column the create schemas or writers fill in when the caller leaves it out.
  const childWrites = [
    ['phase create', 'project_phases', 'phase_name', 'description', 'status', 201],
    ['phase update', 'project_phases', 'phase_name', 'description', 'status', 200],
    ['task create', 'project_tasks', 'task_name', 'description', 'task_type_key', 201],
    ['task update', 'project_tasks', 'task_name', 'description', 'task_type_key', 200],
    ['checklist create', 'task_checklist_items', 'item_name', 'description', 'completed', 201],
    ['checklist update', 'task_checklist_items', 'item_name', 'description', 'completed', 200],
  ] as const;

  async function childWrite(operation: typeof childWrites[number][0], body: Record<string, unknown>,
    f: Awaited<ReturnType<typeof apiFixture>>): Promise<Response> {
    const writes = {
      'phase create': () => f.controller.createPhase()(f.request(`${f.project}/phases`, 'POST', body)),
      'phase update': () => f.controller.updatePhase()(f.request(f.phase, 'PUT', body)),
      'task create': () => f.controller.createPhaseTask()(f.request(`${f.phase}/tasks`, 'POST', {
        ...body, project_status_mapping_id: f.mappingId,
      })),
      'task update': () => f.controller.updateTask()(f.request(f.task, 'PUT', body)),
      'checklist create': () => f.controller.createChecklistItem()(f.request(f.checklist, 'POST', body)),
      'checklist update': () => f.controller.updateChecklistItem()(f.request(`${f.checklist}/${f.itemId}`, 'PATCH', body)),
    };
    return writes[operation]();
  }

  const childRows = (table: string, f: Awaited<ReturnType<typeof apiFixture>>) =>
    trx()(table).where({ tenant, ...(table === 'project_phases' ? { project_id: f.foreignProjectId }
      : table === 'project_tasks' ? { phase_id: f.foreignPhaseId } : { task_id: f.foreignTaskId }) });

  describe.each(childWrites)('REST %s response', (operation, table, name, description, defaulted, successStatus) => {
    it.each(['update', 'read', 'combined'] as const)('refuses hidden fields under a %s policy', async (policy) => {
      const f = await apiFixture();
      const before = await childRows(table, f);
      if (policy !== 'read') await assignProjectRule(f.userId, [`${table}.${description}`], [f.foreignClientId]);
      if (policy !== 'update') await assignProjectRule(f.userId, [`${table}.${name}`], [f.foreignClientId], 'read');

      const response = await childWrite(operation, { [name]: 'Saved title', [description]: 'Saved description' }, f);

      expect(response.status, await response.text()).toBe(403);
      expect(await childRows(table, f)).toEqual(before);
    });

    it.each(['update', 'read', 'combined'] as const)('saves visible fields and masks stored hidden ones under a %s policy', async (policy) => {
      const f = await apiFixture();
      const stored = successStatus === 200 ? 'Stored hidden value' : null;
      if (stored) await childRows(table, f).update({ [description]: stored });
      const hidden = [`${table}.${description}`, `${table}.${defaulted}`];
      if (policy === 'combined') {
        await assignProjectRule(f.userId, [hidden[0]], [f.foreignClientId], 'read');
        await assignProjectRule(f.userId, [hidden[1]], [f.foreignClientId]);
      } else {
        await assignProjectRule(f.userId, hidden, [f.foreignClientId], policy);
      }

      const response = await childWrite(operation, { [name]: 'Saved title' }, f);
      const payload = await response.json();

      expect(response.status, JSON.stringify(payload)).toBe(successStatus);
      const saved = (await childRows(table, f)).find(row => row[name] === 'Saved title');
      expect(saved).toMatchObject({ [description]: stored });
      expect(saved[defaulted]).not.toBeNull();
      expect(payload.data[name]).toBe('Saved title');
      expect(payload.data[description] ?? null).toBeNull();
      expect(payload.data[defaulted] ?? null).toBeNull();
    });

    it.each(['unrestricted', 'denied'] as const)('honors %s policy', async (policy) => {
      const f = await apiFixture();
      const before = await childRows(table, f);
      const body = { [name]: 'Saved title', [description]: 'Saved description' };
      if (policy === 'denied') await assignProjectRule(f.userId, [], [f.clientId]);

      const response = await childWrite(operation, body, f);
      const payload = await response.json();
      const rows = await childRows(table, f);
      if (policy === 'denied') {
        expect(response.status, JSON.stringify(payload)).toBe(403);
        expect(rows).toEqual(before);
        return;
      }

      expect(response.status, JSON.stringify(payload)).toBe(successStatus);
      expect(rows).toHaveLength(before.length + (successStatus === 201 ? 1 : 0));
      const saved = rows.find(row => row[name] === body[name]);
      expect(saved).toMatchObject(body);
      const expected = { ...saved };
      if (table === 'project_tasks') delete expected.description_rich_text;
      expect(payload.data).toEqual(JSON.parse(JSON.stringify(expected)));
      expect(payload.data).not.toHaveProperty('decisions');
    });
  });

  it.each([
    ['the singular alias', 'project_task.description', 'task update', { description: 'x' }],
    ['a resource wildcard', 'project_tasks.*', 'task create', { task_name: 'x' }],
    ['the legacy item_text spelling', 'task_checklist_items.item_name', 'checklist create', { item_text: 'x' }],
    ['the legacy is_completed spelling', 'task_checklist_item.completed', 'checklist update', { is_completed: true }],
  ] as const)('T013 refuses a REST write matching %s', async (_label, hidden, operation, body) => {
    const f = await apiFixture();
    const table = hidden.startsWith('task_checklist') ? 'task_checklist_items' : 'project_tasks';
    const before = await childRows(table, f);
    await assignProjectRule(f.userId, [hidden], [f.foreignClientId]);

    const response = await childWrite(operation, body, f);

    expect(response.status, await response.text()).toBe(403);
    expect(await childRows(table, f)).toEqual(before);
  });

  const richText = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Stored editor content', styles: {} }] }]);
  const seedRichText = (f: Awaited<ReturnType<typeof apiFixture>>) =>
    childRows('project_tasks', f).update({ description: 'Stored markdown', description_rich_text: richText });

  it.each(['read', 'update'] as const)('T013 refuses a description edit that would clear editor content a %s rule hides', async action => {
    const f = await apiFixture();
    await seedRichText(f);
    await assignProjectRule(f.userId, ['project_tasks.description_rich_text'], [f.foreignClientId], action);
    const before = await childRows('project_tasks', f);

    const response = await childWrite('task update', { task_name: 'Refused', description: 'Replacement' }, f);

    expect(response.status, await response.text()).toBe(403);
    expect(await childRows('project_tasks', f)).toEqual(before);
  });

  it.each(['read', 'update'] as const)('T013 saves edits that keep editor content a %s rule hides', async action => {
    const f = await apiFixture();
    await seedRichText(f);
    await assignProjectRule(f.userId, ['project_tasks.description_rich_text'], [f.foreignClientId], action);

    for (const body of [{ task_name: 'Visible edit' }, { description: 'Stored markdown' }]) {
      const response = await childWrite('task update', body, f);
      expect(response.status, await response.text()).toBe(200);
    }

    expect(await childRows('project_tasks', f).first()).toMatchObject({
      task_name: 'Visible edit', description: 'Stored markdown', description_rich_text: richText,
    });
  });

  it('T013 lets an unrestricted description edit replace stored editor content', async () => {
    const f = await apiFixture();
    await seedRichText(f);

    const response = await childWrite('task update', { description: 'Replacement' }, f);

    expect(response.status, await response.text()).toBe(200);
    expect(await childRows('project_tasks', f).first())
      .toMatchObject({ description: 'Replacement', description_rich_text: null });
  });

  it('T013 does not count the cleared editor content as a field the REST caller sent', async () => {
    const f = await apiFixture();
    await childRows('project_tasks', f).update({ description_rich_text: null });
    await assignProjectRule(f.userId, ['project_tasks.description_rich_text'], [f.foreignClientId]);

    const response = await childWrite('task update', { description: 'Visible markdown' }, f);

    expect(response.status, await response.text()).toBe(200);
    expect(await childRows('project_tasks', f).first()).toMatchObject({ description: 'Visible markdown' });
  });

  async function taggedTaskIds(conn: Knex | Knex.Transaction, taskIds: string[]) {
    const rows = await conn('tag_mappings').where({ tenant }).whereIn('tagged_id', taskIds).select('tagged_id');
    return rows.map(row => row.tagged_id as string).sort();
  }

  async function useRealTagWriter() {
    testState.permissions.add('tag:create');
    const actual = await vi.importActual<typeof import('@alga-psa/tags/actions/tagActions')>('@alga-psa/tags/actions/tagActions');
    vi.mocked(bulkApplyTagsToEntities).mockImplementationOnce(actual.bulkApplyTagsToEntities as never);
  }

  it.each(['another project in scope', 'a project out of scope'])(
    'bulk tagging rechecks ownership after waiting when a task moves to %s', async destination => {
      const f = await fixture(` bulk recheck ${destination}`);
      const staying = await createTask(f.phaseId, 'Staying task');
      const deleted = await createTask(f.phaseId, 'Deleted task');
      const rephased = await createTask(f.phaseId, 'Rephased task');
      const laterPhaseId = await createPhase(f.projectId, 'Later phase', 2);
      testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
      await assignProjectRule(f.userId, [], destination === 'a project out of scope'
        ? [f.clientId] : [f.clientId, f.foreignClientId]);
      await useRealTagWriter();
      await commitFixtureForContention();

      const holder = await knex.transaction();
      const writer = await knex.transaction();
      let edit: ReturnType<typeof bulkAddTagsToTasks> | undefined;
      try {
        await holder.raw("SET LOCAL statement_timeout = '5s'");
        await writer.raw("SET LOCAL statement_timeout = '5s'");
        await holder('projects').where({ tenant, project_id: f.projectId }).forUpdate().first();
        testState.trx = writer;
        // Asking for a task of the destination too means that project is authorized and locked for this request.
        const alsoAsked = destination === 'another project in scope' ? [f.foreignTaskId] : [];
        const ids = [f.taskId, staying, deleted, rephased, ...alsoAsked];
        const pending = await waitForProjectLock(holder, writer, () => (edit = bulkAddTagsToTasks(ids, ['Recheck'])));
        await holder('project_tasks').where({ tenant, task_id: f.taskId }).update({ phase_id: f.foreignPhaseId });
        await holder('project_tasks').where({ tenant, task_id: rephased }).update({ phase_id: laterPhaseId });
        await holder('project_tasks').where({ tenant, task_id: deleted }).delete();
        await holder.commit();

        const outcome = await pending.result;
        if ('error' in outcome) throw outcome.error;
        expect(outcome.value).toEqual({
          updatedIds: [staying, rephased, ...alsoAsked],
          failed: [{ taskId: f.taskId, message: 'Task not found' }, { taskId: deleted, message: 'Task not found' }],
        });
        await writer.commit();
        expect(await taggedTaskIds(knex, ids)).toEqual([staying, rephased, ...alsoAsked].sort());
      } finally {
        if (!holder.isCompleted()) await holder.rollback();
        await edit?.catch(() => undefined);
        if (!writer.isCompleted()) await writer.rollback();
      }
    }, 15000);

  it.each(['project', 'tag writer'])('bulk tagging rejects with the original %s fault and writes nothing', async source => {
    const f = await fixture(` bulk fault ${source}`);
    testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
    await useRealTagWriter();
    const fault = new Error('Authorization rule lookup unavailable');
    const ids = [f.taskId, f.foreignTaskId];
    if (source === 'project') {
      // The first project passes, so a swallowed fault for the second would still tag the first.
      const failing = [f.projectId, f.foreignProjectId].sort()[1];
      const failingClientId = failing === f.projectId ? f.clientId : f.foreignClientId;
      registerBuiltinRuleResolver({
        id: responseMaskResolverId,
        appliesTo: ({ subject, resource }) => subject.userId === f.userId && resource.type === 'project',
        resolveRules: ({ record }) => {
          if (record?.clientId === failingClientId) throw fault;
          return [];
        },
      });
    } else {
      vi.mocked(bulkApplyTagsToEntities).mockReset().mockImplementationOnce(async () => { throw fault; });
    }

    await expect(bulkAddTagsToTasks(ids, ['Faulted'])).rejects.toBe(fault);

    expect(await taggedTaskIds(trx(), ids)).toEqual([]);
  });

  it('bulk tagging reports a refusal from the tag writer as a failure', async () => {
    const f = await fixture(' bulk refusal');
    testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
    vi.mocked(bulkApplyTagsToEntities).mockImplementationOnce(async () => {
      throw new Error("Permission denied: You don't have permission to update this project task");
    });

    await expect(bulkAddTagsToTasks([f.taskId], ['Refused'])).resolves.toEqual({
      updatedIds: [],
      failed: [{ taskId: f.taskId, message: 'Failed to add tags to tasks. Please refresh and try again.' }],
    });
  });

  it('bulk tagging still tags the other projects when one is denied', async () => {
    const f = await fixture(' bulk denial');
    testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
    await assignProjectRule(f.userId, [], [f.clientId]);
    await useRealTagWriter();

    await expect(bulkAddTagsToTasks([f.foreignTaskId, f.taskId], ['Partial'])).resolves.toEqual({
      updatedIds: [f.taskId],
      failed: [{ taskId: f.foreignTaskId, message: 'Permission denied: Cannot update project tasks' }],
    });

    expect(await taggedTaskIds(trx(), [f.taskId, f.foreignTaskId])).toEqual([f.taskId]);
  });

  it('bulk tagging locks projects in one order whatever order the tasks arrive in', async () => {
    const f = await fixture(' bulk tags');
    testState.permissions.add('tag:create');
    const actual = await vi.importActual<typeof import('@alga-psa/tags/actions/tagActions')>('@alga-psa/tags/actions/tagActions');
    vi.mocked(bulkApplyTagsToEntities)
      .mockImplementationOnce(actual.bulkApplyTagsToEntities as never)
      .mockImplementationOnce(actual.bulkApplyTagsToEntities as never);
    const [low, high] = [
      { projectId: f.projectId, taskId: f.taskId }, { projectId: f.foreignProjectId, taskId: f.foreignTaskId },
    ].sort((a, b) => a.projectId.localeCompare(b.projectId));
    await commitFixtureForContention();
    // Each request opens and commits its own transaction on an independent connection.
    testState.trx = knex;

    const waitForBlockedRequests = async (count: number) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const { rows } = await knex.raw(`SELECT count(*)::int AS blocked FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`);
        if (rows[0].blocked >= count) return;
        await delay(20);
      }
      throw new Error(`Expected ${count} bulk tag requests to be waiting on a lock`);
    };

    const holder = await knex.transaction();
    const requests: ReturnType<typeof bulkAddTagsToTasks>[] = [];
    try {
      // Holding the later project queues the reverse-order request first for it. Taking locks in submitted order,
      // that request then wants the project the other one holds: a deadlock.
      await holder('projects').where({ tenant, project_id: high.projectId }).forUpdate().first();
      requests.push(bulkAddTagsToTasks([high.taskId, low.taskId], ['Reverse order']));
      await waitForBlockedRequests(1);
      requests.push(bulkAddTagsToTasks([low.taskId, high.taskId], ['Sorted order']));
      await waitForBlockedRequests(2);
      await holder.commit();

      expect(await Promise.all(requests)).toEqual([
        { updatedIds: [high.taskId, low.taskId], failed: [] },
        { updatedIds: [low.taskId, high.taskId], failed: [] },
      ]);
      const mappings = await knex('tag_mappings as tm')
        .join('tag_definitions as td', function () { this.on('td.tenant', 'tm.tenant').andOn('td.tag_id', 'tm.tag_id'); })
        .where('tm.tenant', tenant).whereIn('tm.tagged_id', [low.taskId, high.taskId])
        .select('tm.tagged_id', 'td.tag_text');
      expect(mappings.map(row => `${row.tagged_id} ${row.tag_text}`).sort()).toEqual(
        [low.taskId, high.taskId].flatMap(id => [`${id} Reverse order`, `${id} Sorted order`]).sort(),
      );
    } finally {
      if (!holder.isCompleted()) await holder.rollback();
      await Promise.allSettled(requests);
      testState.trx = null;
    }
  }, 15000);

  it('T013 gates every REST write before changing persisted rows', async () => {
    const f = await apiFixture();
    await assignProjectRule(f.userId, [], [f.clientId], 'update');
    await assignProjectRule(f.userId, [], [f.clientId], 'delete');
    const batch = { projectIds: [f.foreignProjectId] };
    const projectApi = '/api/v1/projects';
    const mutate = [
      () => f.controller.update()(f.request(f.project, 'PUT', { project_name: 'REST edited' })),
      () => f.controller.bulkUpdate()(f.request(`${projectApi}/bulk-update`, 'POST', { ...batch, updates: { project_name: 'Bulk edit' } })),
      () => f.controller.bulkAssign()(f.request(`${projectApi}/bulk-assign`, 'POST', { ...batch, assignments: f.userId })),
      () => f.controller.bulkStatusUpdate()(f.request(`${projectApi}/bulk-status`, 'POST', { ...batch, status: defaultStatusId })),
      () => f.controller.createPhase()(f.request(`${f.project}/phases`, 'POST', { phase_name: 'REST phase' })),
      () => f.controller.updatePhase()(f.request(f.phase, 'PUT', { phase_name: 'REST edited phase', project_id: f.projectId })),
      () => f.controller.createPhaseTask()(f.request(`${f.phase}/tasks`, 'POST', { task_name: 'REST task', project_status_mapping_id: f.mappingId })),
      () => f.controller.updateTask()(f.request(f.task, 'PUT', { task_name: 'REST edited task' })),
      () => f.controller.createChecklistItem()(f.request(f.checklist, 'POST', { item_name: 'REST checklist item' })),
      () => f.controller.updateChecklistItem()(f.request(`${f.checklist}/${f.itemId}`, 'PATCH', { completed: true })),
      () => f.controller.deleteChecklistItem()(f.request(`${f.checklist}/${f.itemId}`, 'DELETE')),
      () => f.controller.deleteTask()(f.request(f.task, 'DELETE')),
      () => f.controller.deletePhase()(f.request(f.phase, 'DELETE')),
      () => f.controller.delete()(f.request(f.project, 'DELETE')),
    ];
    for (const write of mutate) {
      const denied = await write();
      expect(denied.status, JSON.stringify(await denied.json())).toBe(403);
    }
    expect(await trx()('projects').where({ tenant, project_id: f.foreignProjectId }).first()).toMatchObject({ project_name: 'Foreign project' });
    expect(await trx()('project_phases').where({ tenant, phase_id: f.foreignPhaseId }).first()).toMatchObject({ phase_name: 'Foreign phase' });
    expect(await trx()('project_tasks').where({ tenant, task_id: f.foreignTaskId }).first()).toMatchObject({ task_name: 'Foreign task' });
    expect(await trx()('task_checklist_items').where({ tenant, task_id: f.foreignTaskId })).toEqual([
      expect.objectContaining({ checklist_item_id: f.itemId, completed: false }),
    ]);
    await trx()('authorization_bundle_assignments').where({ tenant, target_id: f.userId }).delete();
    const expectedStatuses = [200, 200, 200, 200, 201, 200, 201, 200, 201, 200, 204, 204, 204, 204];
    for (const [index, write] of mutate.entries()) {
      const response = await write();
      expect(response.status, `mutation ${index}: ${await response.text()}`).toBe(expectedStatuses[index]);
      if (index === 5) {
        expect(await trx()('project_phases').where({ tenant, phase_id: f.foreignPhaseId }).first())
          .toMatchObject({ project_id: f.foreignProjectId, phase_name: 'REST edited phase' });
      }
    }
  });

  // Checklist redaction: every read that returns checklist rows applies the policy getTaskChecklistItems does.
  describe('checklist redaction on every read', () => {
    async function checklistFixture(label: string) {
      const f = await fixture(label);
      await assignProjectRule(f.userId, [], [f.clientId]);
      for (const [order_number, item_name, completed] of [[1, 'First step', true], [2, 'Second step', false]] as const) {
        await trx()('task_checklist_items').insert({
          tenant, checklist_item_id: randomUUID(), task_id: f.taskId, item_name, completed, order_number,
          description: `${item_name} detail`,
        });
      }
      const mappingId = randomUUID();
      await trx()('project_status_mappings').insert({
        tenant, project_id: f.projectId, project_status_mapping_id: mappingId, custom_name: 'Open', display_order: 1, is_standard: false,
      });
      await trx()('project_tasks').where({ tenant, task_id: f.taskId }).update({ project_status_mapping_id: mappingId });
      return f;
    }
    type ChecklistFixture = Awaited<ReturnType<typeof checklistFixture>>;
    // Some reads call other actions, which wait on each other when they share one test transaction.
    async function useIndependentConnections() {
      await commitFixtureForContention();
      testState.trx = knex;
    }
    afterEach(() => { if (testState.trx === knex) testState.trx = null; });
    const storedItems = (taskId: string) => trx()('task_checklist_items').where({ tenant, task_id: taskId }).orderBy('order_number');
    const restrictRead = (f: ChecklistFixture, field: string) => assignProjectRule(f.userId, [field], [f.clientId], 'read');
    const reads: Record<string, (f: ChecklistFixture) => Promise<any[]>> = {
      getTaskChecklistItems: async f => await getTaskChecklistItems(f.taskId) as any[],
      getTasksForPhase: async f => ((await getTasksForPhase(f.phaseId)) as any).checklistItems[f.taskId] ?? [],
      getAllProjectTasksForListView: async f => ((await getAllProjectTasksForListView(f.projectId)) as any).checklistItems[f.taskId] ?? [],
      getProjectTaskData: async f => ((await getProjectTaskData(f.projectId)) as any).checklistItems[f.taskId] ?? [],
      getTaskWithDetails: async f => ((await getTaskWithDetails(f.taskId)) as any).checklist_items ?? [],
      getProjectDetails: async f => ((await getProjectDetails(f.projectId)) as any).tasks
        .find((task: any) => task.task_id === f.taskId).checklist_items ?? [],
    };

    describe.each(Object.keys(reads))('%s', name => {
      it('returns the full checklist to an unrestricted caller', async () => {
        const f = await checklistFixture(` full ${name}`);
        await useIndependentConnections();
        const items = await reads[name](f);
        expect(items).toEqual([
          expect.objectContaining({ task_id: f.taskId, item_name: 'First step', completed: true }),
          expect.objectContaining({ task_id: f.taskId, item_name: 'Second step', completed: false }),
        ]);
      });

      it('returns no items when the relation is hidden', async () => {
        const f = await checklistFixture(` relation ${name}`);
        await restrictRead(f, 'task_checklist_items');
        await useIndependentConnections();
        await expect(reads[name](f)).resolves.toEqual([]);
      });

      it('omits a hidden item field', async () => {
        const f = await checklistFixture(` field ${name}`);
        await restrictRead(f, 'task_checklist_items.item_name');
        await useIndependentConnections();
        const items = await reads[name](f);
        expect(items).toHaveLength(2);
        for (const item of items) {
          expect(item).not.toHaveProperty('item_name');
          expect(item).toHaveProperty('completed');
        }
      });
    });

    it.each([
      ['unrestricted', null, '1/2'],
      ['relation hidden', 'task_checklist_items', ''],
      ['completion hidden', 'task_checklist_items.completed', ''],
      ['another field hidden', 'task_checklist_items.item_name', '1/2'],
    ] as const)('CSV export progress: %s', async (label, field, progress) => {
      const f = await checklistFixture(` csv ${label}`);
      if (field) await restrictRead(f, field);
      const result = await exportProjectTasksToCSV(f.projectId, [f.phaseId], ['task_name', 'checklist_progress']);
      expect((result as { csv: string }).csv.split('\n')[1]).toBe(`Original task,${progress}`);
    });

    it.each([
      ['unrestricted', null],
      ['relation hidden', 'task_checklist_items'],
    ] as const)('duplicating a task copies only what the caller can read: %s', async (label, field) => {
      const f = await checklistFixture(` duplicate ${label}`);
      if (field) await restrictRead(f, field);
      const copy = await duplicateTaskToPhase(f.taskId, f.phaseId, { duplicateChecklist: true }) as { task_id: string };
      // A hidden checklist blocks checklist writes, so the duplication that would write one is refused whole.
      if (field) {
        expect(copy).toMatchObject(permissionDenial);
        expect(await trx()('project_tasks').where({ tenant, phase_id: f.phaseId })).toHaveLength(1);
        return;
      }
      const copied = (await storedItems(copy.task_id)).map(item => [item.item_name, item.description]);
      expect(copied).toEqual([['First step', 'First step detail'], ['Second step', 'Second step detail']]);
    });

    it('duplicating a task with a hidden item field is refused and copies nothing', async () => {
      const f = await checklistFixture(' duplicate hidden field');
      await restrictRead(f, 'task_checklist_items.description');
      await expect(duplicateTaskToPhase(f.taskId, f.phaseId, { duplicateChecklist: true })).resolves.toMatchObject(permissionDenial);
      expect(await trx()('project_tasks').where({ tenant, phase_id: f.phaseId })).toHaveLength(1);
    });

    it('the add checklist response hides what a read would hide', async () => {
      const f = await checklistFixture(' response add');
      const add = (item_name: string) => addChecklistItemToTask(f.taskId,
        { item_name, description: null, completed: false, due_date: null, order_number: 3, assigned_to: null });
      await expect(add('Visible')).resolves.toMatchObject({ item_name: 'Visible' });
      await restrictRead(f, 'task_checklist_items');
      await expect(add('Relation hidden')).resolves.toMatchObject(permissionDenial);
      expect(await storedItems(f.taskId)).toHaveLength(3);
    });

    it('the update checklist response hides what a read would hide', async () => {
      const f = await checklistFixture(' response update');
      const [first] = await storedItems(f.taskId);
      const rename = (item_name: string) => updateChecklistItem(first.checklist_item_id, { item_name });
      await expect(rename('Visible')).resolves.toMatchObject({ item_name: 'Visible', description: 'First step detail' });
      await restrictRead(f, 'task_checklist_items.description');
      const fieldHidden = await rename('Field hidden') as object;
      expect(fieldHidden).toMatchObject({ item_name: 'Field hidden' });
      expect(fieldHidden).not.toHaveProperty('description');
      await restrictRead(f, 'task_checklist_items');
      await expect(rename('Relation hidden')).resolves.toMatchObject(permissionDenial);
      expect((await storedItems(f.taskId))[0].item_name).toBe('Field hidden');
    });

    it('saving the task form does not delete a checklist the caller was not shown', async () => {
      const f = await checklistFixture(' hidden form');
      await restrictRead(f, 'task_checklist_items');
      const before = await storedItems(f.taskId);
      await expect(updateTaskWithChecklist(f.taskId, { task_name: 'Renamed', checklist_items: [] }))
        .resolves.toMatchObject({ task_name: 'Renamed' });
      expect(await storedItems(f.taskId)).toEqual(before);
      await expect(updateTaskWithChecklist(f.taskId, { checklist_items: [{ item_name: 'Replacement', description: null, assigned_to: null, completed: false, due_date: null, order_number: 1 }] as any }))
        .resolves.toMatchObject(permissionDenial);
      expect(await storedItems(f.taskId)).toEqual(before);
    });

    it('saving the task form is refused when an item field is hidden', async () => {
      const f = await checklistFixture(' hidden item field');
      await restrictRead(f, 'task_checklist_items.description');
      const before = await storedItems(f.taskId);
      const shown = await getTaskChecklistItems(f.taskId) as any[];
      await expect(updateTaskWithChecklist(f.taskId, {
        checklist_items: shown.map(item => ({ ...item, description: null, item_name: `${item.item_name}!` })),
      })).resolves.toMatchObject(permissionDenial);
      expect(await storedItems(f.taskId)).toEqual(before);
    });
  });

  // Faults: only not-found and denied results are concealed.
  describe('authorization faults are not reported as denials', () => {
    const fault = new Error('Authorization rule lookup unavailable');
    function failRuleLookup(userId: string, afterEvaluations = 0) {
      let evaluations = 0;
      registerBuiltinRuleResolver({
        id: responseMaskResolverId,
        appliesTo: ({ subject, resource }) => subject.userId === userId && resource.type === 'project',
        resolveRules: () => {
          if (evaluations++ >= afterEvaluations) throw fault;
          return [];
        },
      });
    }

    it.each(['the unlocked check', 'the locked check'] as const)('deleteProject keeps the project when the fault hits %s', async when => {
      const f = await fixture(` delete fault ${when}`);
      failRuleLookup(f.userId, when === 'the unlocked check' ? 0 : 1);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const result = await deleteProject(f.projectId);

      expect(result).toMatchObject({ success: false, message: 'Unable to delete project. Please refresh and try again.', dependencies: [] });
      expect(logged).toHaveBeenCalledWith('Error deleting project:', fault);
      expect(await trx()('projects').where({ tenant, project_id: f.projectId }).first()).toBeDefined();
    });

    it('the deletion preflight logs the fault and returns the same denial', async () => {
      const f = await fixture(' preflight fault');
      await assignProjectRule(f.userId, [], [f.clientId], 'delete');
      const denial = await preCheckDeletion('project', f.foreignProjectId);
      failRuleLookup(f.userId);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      await expect(preCheckDeletion('project', f.projectId)).resolves.toEqual(denial);
      expect(logged).toHaveBeenCalledWith('[preCheckDeletion] project record check failed:', fault);
    });

    it.each([
      ['a fault', new Error('Seat lookup unavailable'), 500],
      ['a refusal', new Error('Permission denied: Not included in this seat'), 403],
    ] as const)('the REST material gate answers %s with its own status', async (_label, error, status) => {
      const f = await apiFixture(` material gate ${status}`);
      vi.mocked(assertResourceOperationOpen).mockRejectedValueOnce(error);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const response = await f.controller.getMaterials()(f.request(`${f.project}/materials`));
      expect(response.status).toBe(status);
    });
  });

  // Ownership recheck: a task that moves while a writer waits for the project lock is not written.
  describe.each([
    'add resource', 'bulk add resources', 'remove resource', 'link ticket', 'link billing', 'unlink ticket',
    'unlink ticket everywhere', 'add dependency', 'remove dependency', 'update dependency', 'edit guard', 'comment',
    'inbound status', 'staging box',
  ] as const)('waiting %s', operation => {
    it.each(['moves away', 'stays'] as const)('when the task %s', async scenario => {
      const f = await fixture(` ${operation} ${scenario}`);
      const member = await createInternalUser();
      const lead = await createInternalUser();
      testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
      testState.permissions = new Set(['project', 'project_task', 'ticket'].flatMap(resource =>
        ['read', 'create', 'update', 'delete'].map(action => `${resource}:${action}`)));
      await assignProjectRule(f.userId, [], [f.clientId]);
      const otherTaskId = await createTask(f.phaseId, 'Other task');
      const ticketId = randomUUID();
      const linkId = randomUUID();
      const assignmentId = randomUUID();
      const dependencyId = randomUUID();
      const mappingId = randomUUID();
      const containerId = randomUUID();
      await trx()('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: `T-${ticketId.slice(0, 8)}`, client_id: f.clientId, title: 'Race ticket' });
      await trx()('project_tasks').where({ tenant, task_id: f.taskId }).update({ assigned_to: member });
      if (operation === 'remove resource') {
        await trx()('task_resources').insert({ tenant, assignment_id: assignmentId, task_id: f.taskId, assigned_to: member, additional_user_id: lead });
      }
      if (['link billing', 'unlink ticket', 'unlink ticket everywhere'].includes(operation)) {
        await trx()('project_ticket_links').insert({
          tenant, link_id: linkId, project_id: f.projectId, phase_id: f.phaseId, task_id: f.taskId, ticket_id: ticketId, bill_under_project: true,
        });
      }
      if (operation === 'remove dependency' || operation === 'update dependency') {
        await trx()('project_task_dependencies').insert({
          tenant, dependency_id: dependencyId, predecessor_task_id: f.taskId, successor_task_id: otherTaskId, dependency_type: 'related_to',
        });
      }
      if (operation === 'inbound status') {
        await trx()('project_status_mappings').insert({
          tenant, project_id: f.projectId, project_status_mapping_id: mappingId, custom_name: 'Done', display_order: 1, is_standard: false,
        });
        await writeEntityMapping(tenant, 'race', 'project_task', f.taskId, `external-${f.taskId}`, { knex: trx() });
      }
      if (operation === 'staging box') {
        await trx()('staging_containers').insert({ tenant, container_id: containerId, project_id: f.projectId, sequence: 1 });
      }
      await commitFixtureForContention();

      const snapshot = async (conn: Knex) => ({
        tasks: await conn('project_tasks').where({ tenant }).whereIn('task_id', [f.taskId, otherTaskId]).orderBy('task_id'),
        resources: await conn('task_resources').where({ tenant, task_id: f.taskId }),
        links: await conn('project_ticket_links').where({ tenant, ticket_id: ticketId }),
        dependencies: await conn('project_task_dependencies').where({ tenant }).whereIn('predecessor_task_id', [f.taskId, otherTaskId]),
        containers: await conn('staging_containers').where({ tenant, container_id: containerId }),
      });
      const holder = await knex.transaction();
      const writer = await knex.transaction();
      let edit: Promise<unknown> | undefined;
      let commented = false;
      try {
        await holder.raw("SET LOCAL statement_timeout = '5s'");
        await writer.raw("SET LOCAL statement_timeout = '5s'");
        await holder('projects').where({ tenant, project_id: f.projectId }).forUpdate().first();
        testState.trx = writer;
        const writes: Record<typeof operation, () => Promise<unknown>> = {
          'add resource': () => addTaskResourceAction(f.taskId, lead),
          'bulk add resources': () => addTaskResourcesAction(f.taskId, [lead]),
          'remove resource': () => removeTaskResourceAction(assignmentId),
          'link ticket': () => addTicketLinkAction(f.projectId, f.taskId, ticketId, f.phaseId),
          'link billing': () => setTicketLinkBillingAction(linkId, false),
          'unlink ticket': () => deleteTaskTicketLinkAction(linkId),
          'unlink ticket everywhere': () => deleteTaskTicketLinksByTicketIdAction(ticketId),
          'add dependency': () => addTaskDependency(f.taskId, otherTaskId, 'related_to'),
          'remove dependency': () => removeTaskDependency(dependencyId),
          'update dependency': () => updateTaskDependency(dependencyId, { notes: 'Changed' }),
          'edit guard': () => writer.transaction(async child => {
            await assertTaskEditAllowed(child, tenant, testState.user as never, f.taskId, { task_name: 'Guarded' });
            await child('project_tasks').where({ tenant, task_id: f.taskId }).update({ task_name: 'Guarded' });
          }),
          'comment': () => withTaskCommentAccess(writer, tenant, testState.user as never, { taskId: f.taskId }, 'create',
            async () => { commented = true; }),
          'inbound status': () => projectInboundActions[1].handle({ tenant, webhookSlug: 'race' } as never,
            { external_id: `external-${f.taskId}`, project_status_mapping_id: mappingId } as never),
          'staging box': () => updateContainer(writer, tenant, containerId, { task_id: f.taskId }),
        };
        const pending = await waitForProjectLock<unknown>(holder, writer, () => (edit = writes[operation]()));
        if (scenario === 'moves away') {
          await holder('project_tasks').where({ tenant, task_id: f.taskId }).update({ phase_id: f.foreignPhaseId });
          await holder('project_ticket_links').where({ tenant, task_id: f.taskId })
            .update({ project_id: f.foreignProjectId, phase_id: f.foreignPhaseId });
        }
        const before = await snapshot(holder);
        await holder.commit();

        const outcome = await pending.result;
        await writer.commit();
        const after = await snapshot(knex);
        if (scenario === 'moves away') {
          expect(after).toEqual(before);
          expect(commented).toBe(false);
          expect('error' in outcome ? String(outcome.error) : JSON.stringify(outcome.value))
            .toMatch(/not found|does not belong|changed/i);
        } else {
          if ('error' in outcome) throw outcome.error;
          expect(JSON.stringify(outcome.value) ?? '').not.toMatch(/actionError|permissionError/);
          if (operation === 'comment') expect(commented).toBe(true);
          else expect(after).not.toEqual(before);
        }
      } finally {
        if (!holder.isCompleted()) await holder.rollback();
        await edit?.catch(() => undefined);
        if (!writer.isCompleted()) await writer.rollback();
      }
    }, 15000);
  });

  async function waitForBlocked(count: number) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { rows } = await knex.raw(`SELECT count(*)::int AS blocked FROM pg_stat_activity
        WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`);
      if (rows[0].blocked >= count) return;
      await delay(20);
    }
    throw new Error(`Expected ${count} requests to be waiting on a lock`);
  }

  /** Two projects in one client, with a task each, ordered by project ID. */
  async function orderedProjects(label: string) {
    const userId = await createInternalUser();
    const clientId = await createClient(`Ordered ${label}`);
    const made = [];
    for (const name of ['One', 'Two']) {
      const projectId = await createProject(clientId, `${name} ${label}`);
      const phaseId = await createPhase(projectId, `${name} phase`);
      made.push({ projectId, phaseId, taskId: await createTask(phaseId, `${name} task`) });
    }
    const [low, high] = made.sort((a, b) => a.projectId.localeCompare(b.projectId));
    return { userId, clientId, low, high };
  }

  const dependOn = (predecessor: string, successor: string) => trx()('project_task_dependencies').insert({
    tenant, predecessor_task_id: predecessor, successor_task_id: successor, dependency_type: 'related_to',
  });

  it.each(['bulk update', 'task move'] as const)('deleting a project cannot deadlock with a %s across its dependency', async other => {
    const f = await orderedProjects(`crossing ${other}`);
    const spare = await createTask(f.low.phaseId, 'Spare task');
    await dependOn(f.high.taskId, f.low.taskId);
    const { controller, request } = await apiFixture(` bystander ${other}`);
    testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
    await commitFixtureForContention();
    testState.trx = knex;

    const holder = await knex.transaction();
    const requests: Promise<unknown>[] = [];
    try {
      // The other writer queues for the lower project first. A deletion that locks its target before the lower
      // dependency project then holds what that writer wants next.
      await holder('projects').where({ tenant, project_id: f.low.projectId }).forUpdate().first();
      const writerRequest = other === 'task move'
        ? () => moveTaskToPhase(spare, f.high.phaseId)
        : () => controller.bulkUpdate()(request('/api/v1/projects/bulk-update', 'POST',
          { projectIds: [f.low.projectId, f.high.projectId], updates: { description: 'Bulk edit' } }));
      requests.push(writerRequest());
      await waitForBlocked(1);
      requests.push(deleteProject(f.high.projectId));
      await waitForBlocked(2);
      await holder.commit();

      const settled = await Promise.allSettled(requests);
      const report = await Promise.all(settled.map(async result => result.status === 'rejected'
        ? String(result.reason)
        : result.value instanceof Response ? `${result.value.status} ${await result.value.text()}` : JSON.stringify(result.value)));
      expect(report.join('\n')).not.toMatch(/40P01|deadlock detected/i);
      // A deadlock victim can also surface as a bare 500. Not-found is fine when the deletion wins.
      expect(report[0]).not.toMatch(/^5\d\d /);
      expect(settled[1]).toMatchObject({ status: 'fulfilled', value: { success: true } });
      expect(await knex('projects').where({ tenant, project_id: f.high.projectId }).first()).toBeUndefined();
    } finally {
      if (!holder.isCompleted()) await holder.rollback();
      await Promise.allSettled(requests);
      testState.trx = null;
    }
  }, 20000);

  it('a dependency project that appears after resolution aborts the deletion', async () => {
    const f = await orderedProjects('changed set');
    await commitFixtureForContention();
    testState.trx = knex;
    const loadProject = ProjectModel.getById;
    let lockedChecks = 0;
    // The second locking check is the one the deletion transaction makes after locking the set it resolved.
    vi.spyOn(ProjectModel, 'getById').mockImplementation(async (conn, tenantId, id, forUpdate) => {
      if (id === f.low.projectId && forUpdate && ++lockedChecks === 2) {
        await knex('project_task_dependencies').insert({
          tenant, predecessor_task_id: f.low.taskId, successor_task_id: f.high.taskId, dependency_type: 'related_to',
        });
      }
      return loadProject(conn, tenantId, id, forUpdate);
    });
    try {
      expect(await deleteProject(f.low.projectId)).toMatchObject({
        success: false, message: 'Project dependencies changed while resolving deletion. Please try again.', dependencies: [],
      });
      expect(lockedChecks).toBe(2);
      expect(await knex('projects').where({ tenant, project_id: f.low.projectId }).first()).toBeDefined();
      expect(await knex('project_tasks').where({ tenant, task_id: f.low.taskId }).first()).toBeDefined();
      expect(await knex('project_task_dependencies').where({ tenant, predecessor_task_id: f.low.taskId })).toHaveLength(1);
    } finally {
      testState.trx = null;
    }
  }, 15000);

  it.each(['update', 'delete', 'delete without foreign key effects'] as const)('a shared status %s locks its projects in sorted order', async operation => {
    const f = await orderedProjects(`status ${operation}`);
    const statusId = await createClosedStatus(`Shared ${operation} ${f.userId}`);
    // The higher project is mapped first, so lookup order alone would lock it first.
    for (const [index, project] of [f.high, f.low].entries()) {
      await trx()('project_status_mappings').insert({
        tenant, project_id: project.projectId, project_status_mapping_id: randomUUID(), status_id: statusId,
        custom_name: 'Shared', display_order: index + 1, is_standard: false,
      });
    }
    const { controller, request } = await apiFixture(` status bystander ${operation}`);
    testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
    await commitFixtureForContention();
    testState.trx = knex;

    // An environment without the mappings foreign key reports no effects: the order must not depend on them.
    if (operation === 'delete without foreign key effects') vi.mocked(resolveProjectDeletionEffects).mockResolvedValue([]);
    const holder = await knex.transaction();
    const requests: Promise<unknown>[] = [];
    try {
      await holder('projects').where({ tenant, project_id: f.low.projectId }).forUpdate().first();
      requests.push(controller.bulkUpdate()(request('/api/v1/projects/bulk-update', 'POST',
        { projectIds: [f.low.projectId, f.high.projectId], updates: { description: 'Bulk edit' } })));
      await waitForBlocked(1);
      requests.push(operation === 'update'
        ? updateProjectStatus(f.high.projectId, statusId, { name: 'Renamed' }, { custom_name: 'Renamed' })
        : deleteProjectStatus(f.high.projectId, statusId));
      await waitForBlocked(2);
      await holder.commit();

      const [bulk, status] = await Promise.all(requests) as [Response, unknown];
      expect(JSON.stringify(status) ?? '').not.toMatch(/actionError|permissionError/);
      expect(bulk.status, await bulk.text()).toBe(200);
      expect(await knex('statuses').where({ tenant, status_id: statusId })).toHaveLength(operation === 'update' ? 1 : 0);
    } finally {
      vi.mocked(resolveProjectDeletionEffects).mockReset();
      if (!holder.isCompleted()) await holder.rollback();
      await Promise.allSettled(requests);
      testState.trx = null;
    }
  }, 20000);

  // A project that starts to be affected while a deletion waits for its locks was never authorized.
  it.each(['nothing changes', 'another project maps it'] as const)('status deletion while %s', async change => {
    const f = await fixture(` status delete ${change}`);
    await assignProjectRule(f.userId, [], [f.clientId]);
    const statusId = await createClosedStatus(`Changing ${f.userId}`);
    const mapTo = (conn: Knex, projectId: string) => conn('project_status_mappings').insert({
      tenant, project_id: projectId, project_status_mapping_id: randomUUID(), status_id: statusId,
      custom_name: 'Shared', display_order: 1, is_standard: false,
    });
    await mapTo(trx(), f.projectId);
    await commitFixtureForContention();
    const holder = await knex.transaction();
    const writer = await knex.transaction();
    let deletion: Promise<unknown> | undefined;
    try {
      await holder.raw("SET LOCAL statement_timeout = '5s'");
      await writer.raw("SET LOCAL statement_timeout = '5s'");
      await holder('projects').where({ tenant, project_id: f.projectId }).forUpdate().first();
      testState.trx = writer;
      const pending = await waitForProjectLock<unknown>(holder, writer,
        () => (deletion = deleteProjectStatus(f.projectId, statusId)));
      if (change === 'another project maps it') await mapTo(holder, f.foreignProjectId);
      await holder.commit();

      const outcome = await pending.result;
      await writer.commit();
      const statuses = await knex('statuses').where({ tenant, status_id: statusId });
      const mappings = await knex('project_status_mappings').where({ tenant, status_id: statusId }).pluck('project_id');
      if (change === 'nothing changes') {
        expect(outcome).toEqual({ value: undefined });
        expect([statuses.length, mappings.length]).toEqual([0, 0]);
      } else {
        expect(String((outcome as { error?: unknown }).error)).toContain('Project status is not associated');
        expect(statuses).toHaveLength(1);
        expect(mappings.sort()).toEqual([f.projectId, f.foreignProjectId].sort());
      }
    } finally {
      if (!holder.isCompleted()) await holder.rollback();
      await deletion?.catch(() => undefined);
      if (!writer.isCompleted()) await writer.rollback();
    }
  }, 15000);

  it.each(['nothing changes', 'a milestone of another project appears'] as const)('phase deletion while %s', async change => {
    const f = await fixture(` phase delete ${change}`);
    const phaseId = await createPhase(f.projectId, 'Doomed phase', 2);
    await createTask(phaseId, 'Doomed task');
    await assignProjectRule(f.userId, [], [f.clientId]);
    const milestone = async (conn: Knex, projectId: string) => {
      const configId = randomUUID();
      const entryId = randomUUID();
      await conn('project_billing_configs').insert({ tenant, config_id: configId, project_id: projectId, billing_model: 'fixed_price' });
      await conn('project_billing_schedule_entries').insert({
        tenant, schedule_entry_id: entryId, config_id: configId, entry_type: 'milestone', description: 'Phase milestone',
        amount: 10000, trigger_type: 'phase', phase_id: phaseId, display_order: 1,
      });
      return entryId;
    };
    await commitFixtureForContention();
    const holder = await knex.transaction();
    const writer = await knex.transaction();
    let deletion: Promise<unknown> | undefined;
    try {
      await holder.raw("SET LOCAL statement_timeout = '5s'");
      await writer.raw("SET LOCAL statement_timeout = '5s'");
      await holder('projects').where({ tenant, project_id: f.projectId }).forUpdate().first();
      testState.trx = writer;
      const pending = await waitForProjectLock<unknown>(holder, writer, () => (deletion = deletePhase(phaseId)));
      const entryId = change === 'nothing changes' ? null : await milestone(holder, f.foreignProjectId);
      await holder.commit();

      const outcome = await pending.result;
      await writer.commit();
      const phase = await knex('project_phases').where({ tenant, phase_id: phaseId }).first();
      if (!entryId) {
        expect(outcome).toEqual({ value: undefined });
        expect(phase).toBeUndefined();
      } else {
        expect(String((outcome as { error?: unknown }).error)).toContain('Project phase changed');
        expect(phase).toBeDefined();
        expect(await knex('project_tasks').where({ tenant, phase_id: phaseId })).toHaveLength(1);
        expect(await knex('project_billing_schedule_entries').where({ tenant, schedule_entry_id: entryId }).first())
          .toMatchObject({ phase_id: phaseId });
      }
    } finally {
      if (!holder.isCompleted()) await holder.rollback();
      await deletion?.catch(() => undefined);
      if (!writer.isCompleted()) await writer.rollback();
    }
  }, 15000);

  describe('the scheduling read of a project task', () => {
    async function dispatchFixture(label: string) {
      const f = await fixture(label);
      const statusId = await createClosedStatus(`Dispatch ${f.userId}`);
      const mappingId = randomUUID();
      await trx()('project_status_mappings').insert({
        tenant, project_id: f.projectId, project_status_mapping_id: mappingId, status_id: statusId,
        custom_name: 'Done', display_order: 1, is_standard: false,
      });
      await trx()('project_tasks').where({ tenant, task_id: f.taskId }).update({
        description: 'Replace the switch', assigned_to: f.userId, project_status_mapping_id: mappingId,
        due_date: new Date('2026-12-30T12:00:00.000Z'),
      });
      const itemId = await createChecklistItem(f.taskId, 'Label the ports');
      const expected = {
        task_id: f.taskId, task_name: 'Original task', task_description: 'Replace the switch',
        phase_id: f.phaseId, phase_name: 'Original phase', project_id: f.projectId, project_name: 'Original project',
        project_status_mapping_id: mappingId, status_id: statusId, due_date: new Date('2026-12-30T12:00:00.000Z'),
        assigned_to: f.userId, assigned_to_name: 'Redaction Subject',
        checklist_items: [{ checklist_item_id: itemId, item_name: 'Label the ports', completed: false }],
      };
      return { ...f, itemId, expected };
    }

    it('returns the whole task to an unrestricted caller', async () => {
      const f = await dispatchFixture(' dispatch open');
      await expect(getSchedulingProjectTaskById(f.taskId)).resolves.toStrictEqual(f.expected);
    });

    it.each(['a record rule denies the project', 'the caller lacks project read', 'the task does not exist'] as const)(
      'returns null when %s', async reason => {
        const f = await dispatchFixture(` dispatch ${reason}`);
        if (reason === 'a record rule denies the project') await assignProjectRule(f.userId, [], [f.foreignClientId], 'read');
        if (reason === 'the caller lacks project read') testState.permissions.delete('project:read');
        await expect(getSchedulingProjectTaskById(reason === 'the task does not exist' ? randomUUID() : f.taskId))
          .resolves.toBeNull();
      });

    it.each([
      ['task_checklist_items', []],
      ['task_checklist_items.item_name', ['item_name']],
      ['description', ['task_description']],
      ['assigned_to', ['assigned_to', 'assigned_to_name']],
    ] as const)('omits what hiding %s covers, under either name', async (field, omitted) => {
      const f = await dispatchFixture(` dispatch hidden ${field}`);
      await assignProjectRule(f.userId, [field], [f.clientId], 'read');
      const expected: Record<string, any> = { ...f.expected };
      if (field === 'task_checklist_items') expected.checklist_items = [];
      else if (field === 'task_checklist_items.item_name') {
        expected.checklist_items = [{ checklist_item_id: f.itemId, completed: false }];
      } else {
        for (const key of omitted) delete expected[key];
      }
      await expect(getSchedulingProjectTaskById(f.taskId)).resolves.toStrictEqual(expected);
    });

    it('propagates a rule lookup fault', async () => {
      const f = await dispatchFixture(' dispatch fault');
      const fault = new Error('Authorization rule lookup unavailable');
      registerBuiltinRuleResolver({
        id: responseMaskResolverId,
        appliesTo: ({ subject, resource }) => subject.userId === f.userId && resource.type === 'project',
        resolveRules: () => { throw fault; },
      });
      await expect(getSchedulingProjectTaskById(f.taskId)).rejects.toBe(fault);
    });

    describe('dispatch lookups for people who can and cannot open the project', () => {
      async function book(userId: string, taskId: string) {
        const entryId = randomUUID();
        await trx()('schedule_entries').insert({
          tenant, entry_id: entryId, title: 'Booked visit', work_item_id: taskId, work_item_type: 'project_task',
          scheduled_start: new Date('2026-12-29T09:00:00.000Z'), scheduled_end: new Date('2026-12-29T10:00:00.000Z'),
          status: 'scheduled',
        });
        await trx()('schedule_entry_assignees').insert({ tenant, entry_id: entryId, user_id: userId });
      }

      const basics = (f: Awaited<ReturnType<typeof dispatchFixture>>) => ({
        task_name: 'Original task', project_name: 'Original project', client_id: f.clientId,
        client_name: expect.any(String), start_date: null, due_date: new Date('2026-12-30T12:00:00.000Z'),
        status_name: 'Done',
      });

      it('returns the work item to someone who can open the project', async () => {
        const f = await dispatchFixture(' work item open');
        await expect(getWorkItemById(f.taskId, 'project_task')).resolves.toMatchObject({
          work_item_id: f.taskId, type: 'project_task', name: 'Original task', description: 'Replace the switch',
          project_name: 'Original project', phase_name: 'Original phase', assigned_user_ids: [f.userId],
        });
      });

      it('removes hidden fields for someone who can open the project, booked or not', async () => {
        const f = await dispatchFixture(' work item hidden');
        await book(f.userId, f.taskId);
        await assignProjectRule(f.userId, ['description', 'phase_name'], [f.clientId], 'read');
        const item: any = await getWorkItemById(f.taskId, 'project_task');
        expect(item).toMatchObject({ name: 'Original task', description: '', project_name: 'Original project' });
        expect(item).not.toHaveProperty('phase_name');
        expect(item).not.toHaveProperty('basic_details_only');
      });

      it.each(['a record rule denies the project', 'the caller lacks project read'] as const)(
        'gives someone booked on the task only the basic details when %s', async reason => {
          const f = await dispatchFixture(` booked ${reason}`);
          await book(f.userId, f.taskId);
          if (reason === 'the caller lacks project read') testState.permissions.delete('project:read');
          else await assignProjectRule(f.userId, [], [f.foreignClientId], 'read');

          await expect(getWorkItemById(f.taskId, 'project_task')).resolves.toStrictEqual({
            ...basics(f), work_item_id: f.taskId, type: 'project_task', name: 'Original task', description: '',
            is_billable: true, basic_details_only: true,
          });
          await expect(getSchedulingProjectTaskById(f.taskId)).resolves.toStrictEqual({
            ...basics(f), task_id: f.taskId, basic_details_only: true, checklist_items: [],
          });
        });

      it('answers someone else, booked only elsewhere, as for a missing task', async () => {
        const f = await dispatchFixture(' work item refused');
        const otherTask = await createTask(f.phaseId, 'Another task');
        await book(f.userId, otherTask);
        await book(await createInternalUser(), f.taskId);
        testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
        await assignProjectRule(f.userId, [], [f.foreignClientId], 'read');

        await expect(getWorkItemById(f.taskId, 'project_task')).resolves.toBeNull();
        await expect(getSchedulingProjectTaskById(f.taskId)).resolves.toBeNull();
        await expect(getWorkItemById(randomUUID(), 'project_task')).resolves.toBeNull();
      });
    });
  });

  // Every way of hiding the whole checklist from a reader, and the one the guard already refused.
  const hiddenChecklist = [
    'task_checklist_items', 'task_checklist_items.checklist_item_id', 'checklist_item_id', 'checklist_items',
    'checklist_items.*', 'project_tasks.checklist_items', 'project_tasks.task_id', 'task_id', 'project_tasks',
    'project_tasks.*', 'tasks', 'task_checklist_items.*',
  ] as const;
  const newItem = (item_name: string) => ({
    item_name, description: null, completed: false, due_date: null, order_number: 2, assigned_to: null,
  });

  describe('a hidden checklist blocks checklist writes', () => {
    const rows = (taskId: string) => trx()('task_checklist_items').where({ tenant, task_id: taskId }).orderBy('order_number');

    async function restApi(label: string) {
      const f = await apiFixture(label);
      const item = () => `${f.checklist}/${f.itemId}`;
      const writes = {
        create: () => f.controller.createChecklistItem()(f.request(f.checklist, 'POST', { item_name: 'Added' })),
        update: () => f.controller.updateChecklistItem()(f.request(item(), 'PATCH', { item_name: 'Changed' })),
        'empty update': () => f.controller.updateChecklistItem()(f.request(item(), 'PATCH', {})),
        delete: () => f.controller.deleteChecklistItem()(f.request(item(), 'DELETE')),
      };
      return { ...f, writes, restrict: (field: string, action: 'read' | 'update' = 'read') =>
        assignProjectRule(f.userId, [field], [f.foreignClientId], action) };
    }

    it.each(hiddenChecklist)('refuses every REST write while %s is hidden', async field => {
      const f = await restApi(` rest hidden ${field}`);
      await f.restrict(field);
      const before = await rows(f.foreignTaskId);
      for (const [name, write] of Object.entries(f.writes)) {
        const response = await write();
        // Where hiding the task identity already hides the task, the existing not-found answer stands.
        expect([403, 404], `${name}: ${response.status}`).toContain(response.status);
        expect(await rows(f.foreignTaskId), name).toEqual(before);
      }
    });

    it('answers 403 to every REST write under a write-only redaction, including an empty patch', async () => {
      const f = await restApi(' rest write only');
      await f.restrict('checklist_items', 'update');
      const before = await rows(f.foreignTaskId);
      for (const [name, write] of Object.entries(f.writes)) {
        expect((await write()).status, name).toBe(403);
      }
      expect(await rows(f.foreignTaskId)).toEqual(before);
    });

    it('leaves REST writes alone for an unrestricted caller', async () => {
      const f = await restApi(' rest open');
      expect((await f.writes.create()).status).toBe(201);
      expect((await f.writes.update()).status).toBe(200);
      expect((await f.writes['empty update']()).status).toBeLessThan(300);
      expect((await f.writes.delete()).status).toBe(204);
      expect((await rows(f.foreignTaskId)).map(item => item.item_name)).toEqual(['Added']);
    });

    it('keeps the REST delete policy when only an item field is hidden', async () => {
      const f = await restApi(' rest item field');
      await f.restrict('task_checklist_items.item_name');
      expect((await f.writes.delete()).status).toBe(204);
      expect(await rows(f.foreignTaskId)).toEqual([]);
    });

    async function actionFixture(label: string) {
      const f = await fixture(label);
      await assignProjectRule(f.userId, [], [f.clientId]);
      const itemId = await createChecklistItem(f.taskId, 'Stored step');
      const writes = {
        add: () => addChecklistItemToTask(f.taskId, newItem('Added')),
        update: () => updateChecklistItem(itemId, { item_name: 'Changed' }),
        'empty update': () => updateChecklistItem(itemId, {}),
        delete: () => deleteChecklistItem(itemId),
        replace: () => updateTaskWithChecklist(f.taskId, { checklist_items: [newItem('Replacement')] as any }),
      };
      return { ...f, itemId, writes };
    }

    it.each(hiddenChecklist)('refuses every server action write while %s is hidden', async field => {
      const f = await actionFixture(` action hidden ${field}`);
      await assignProjectRule(f.userId, [field], [f.clientId], 'read');
      const before = await rows(f.taskId);
      for (const [name, write] of Object.entries(f.writes)) {
        await expect(write(), name).resolves.toMatchObject(permissionDenial);
        expect(await rows(f.taskId), name).toEqual(before);
      }
    });

    it('refuses every server action write under a write-only redaction, including emptying the list', async () => {
      const f = await actionFixture(' action write only');
      await assignProjectRule(f.userId, ['checklist_items'], [f.clientId], 'update');
      const before = await rows(f.taskId);
      for (const [name, write] of Object.entries({
        ...f.writes, clear: () => updateTaskWithChecklist(f.taskId, { checklist_items: [] }),
      })) {
        await expect(write(), name).resolves.toMatchObject(permissionDenial);
        expect(await rows(f.taskId), name).toEqual(before);
      }
    });

    it('leaves server action writes alone for an unrestricted caller', async () => {
      const f = await actionFixture(' action open');
      for (const [name, write] of Object.entries(f.writes)) {
        const result = await write();
        expect(result ?? {}, name).not.toHaveProperty('permissionError');
        expect(result ?? {}, name).not.toHaveProperty('actionError');
      }
      expect((await rows(f.taskId)).map(item => item.item_name)).toEqual(['Replacement']);
    });

    it.each(['task_checklist_items', 'checklist_items', 'project_tasks.checklist_items', 'checklist_item_id'])(
      'still saves an ordinary task edit and a task without a checklist while %s is hidden', async field => {
        const f = await actionFixture(` ordinary ${field}`);
        await assignProjectRule(f.userId, [field], [f.clientId], 'read');
        const before = await rows(f.taskId);
        await expect(updateTaskWithChecklist(f.taskId, { task_name: 'Renamed' })).resolves.toMatchObject({ task_name: 'Renamed' });
        await expect(updateTaskWithChecklist(f.taskId, { task_name: 'Again', checklist_items: [] }))
          .resolves.toMatchObject({ task_name: 'Again' });
        expect(await rows(f.taskId)).toEqual(before);
        const mappingId = randomUUID();
        await trx()('project_status_mappings').insert({
          tenant, project_id: f.projectId, project_status_mapping_id: mappingId, custom_name: 'Open', display_order: 1, is_standard: false,
        });
        const added = await addTaskToPhase(f.phaseId, { task_name: 'No checklist', project_status_mapping_id: mappingId } as any, []);
        expect(added).toMatchObject({ task_name: 'No checklist' });
        await expect(addTaskToPhase(f.phaseId, { task_name: 'With checklist', project_status_mapping_id: mappingId } as any, [newItem('Step')] as any))
          .resolves.toMatchObject(permissionDenial);
        expect(await trx()('project_tasks').where({ tenant, phase_id: f.phaseId })).toHaveLength(2);
      });

    it('saves the empty checklist of a form when none is stored, even under a write-only redaction', async () => {
      const f = await fixture(' empty form');
      await assignProjectRule(f.userId, [], [f.clientId]);
      await assignProjectRule(f.userId, ['checklist_items'], [f.clientId], 'update');
      await expect(updateTaskWithChecklist(f.taskId, { task_name: 'Renamed', checklist_items: [] }))
        .resolves.toMatchObject({ task_name: 'Renamed' });
    });

    it('refuses to delete a task whose checklist is hidden', async () => {
      const f = await actionFixture(' delete task');
      await assignProjectRule(f.userId, ['checklist_items'], [f.clientId], 'read');
      await expect(deleteTask(f.taskId)).resolves.toMatchObject(permissionDenial);
      expect(await trx()('project_tasks').where({ tenant, task_id: f.taskId }).first()).toBeDefined();
      expect(await rows(f.taskId)).toHaveLength(1);
    });
  });

  /** The shared mock never flushes after-commit hooks; the real wrapper does, so PROJECT_DELETED is observable. */
  const flushAfterCommitOnce = () => vi.mocked(withTransaction).mockImplementationOnce(realDb.withTransaction as typeof withTransaction);

  describe('REST project deletion reaching other projects', () => {
    /** A target whose task depends on a task of another client's project. */
    async function deletionFixture(label: string) {
      const f = await apiFixture(label);
      await trx()('project_task_dependencies').insert({
        tenant, predecessor_task_id: f.taskId, successor_task_id: f.foreignTaskId, dependency_type: 'related_to',
      });
      const remove = (projectId = f.projectId) => {
        flushAfterCommitOnce();
        return f.controller.delete()(f.request(`/api/v1/projects/${projectId}`, 'DELETE'));
      };
      const snapshot = async () => ({
        projects: await trx()('projects').where({ tenant }).whereIn('project_id', [f.projectId, f.foreignProjectId]).orderBy('project_id'),
        tasks: await trx()('project_tasks').where({ tenant }).whereIn('task_id', [f.taskId, f.foreignTaskId]).orderBy('task_id'),
        dependencies: await trx()('project_task_dependencies').where({ tenant, predecessor_task_id: f.taskId }),
      });
      // Committed, so that an event queued for after the commit is really published when the deletion commits.
      await commitFixtureForContention();
      testState.trx = knex;
      return { ...f, remove, snapshot, both: [f.clientId, f.foreignClientId] };
    }
    afterEach(() => { if (testState.trx === knex) testState.trx = null; });
    const deletedEvents = () => vi.mocked(publishEvent).mock.calls.filter(([event]) => (event as any).eventType === 'PROJECT_DELETED');
    beforeEach(() => vi.mocked(publishEvent).mockClear());
    const genericRefusal = 'Permission denied: Cannot delete project data linked to another project';

    it.each([
      'unreadable', 'not updatable', 'dependency fields hidden', 'no project update permission',
    ] as const)('refuses when the other project is %s, writing nothing', async reason => {
      const f = await deletionFixture(` delete ${reason}`);
      if (reason === 'unreadable') await assignProjectRule(f.userId, [], [f.clientId], 'read');
      if (reason === 'not updatable') await assignProjectRule(f.userId, [], [f.clientId], 'update');
      if (reason === 'dependency fields hidden') await assignProjectRule(f.userId, ['project_task_dependencies.notes'], f.both, 'update');
      if (reason === 'no project update permission') {
        vi.mocked(hasApiPermission).mockImplementation(async (_user, resource, action) => !(resource === 'project' && action === 'update'));
      }
      const before = await f.snapshot();
      try {
        const response = await f.remove();
        const body = await response.text();
        expect(response.status, body).toBe(403);
        expect(JSON.parse(body).error.message).toBe(genericRefusal);
        expect(body).not.toContain(f.foreignProjectId);
        expect(body).not.toContain('Foreign');
        expect(await f.snapshot()).toEqual(before);
        expect(deletedEvents()).toHaveLength(0);
      } finally {
        vi.mocked(hasApiPermission).mockImplementation(async () => true);
      }
    });

    it('gives no dependency details to a caller refused on another project', async () => {
      const f = await deletionFixture(' delete blocked');
      const [type] = await trx()('system_interaction_types').select('type_id').limit(1);
      await trx()('interactions').insert({
        tenant, interaction_id: randomUUID(), type_id: type.type_id, user_id: f.userId,
        title: 'Blocking call', project_id: f.projectId,
      });
      const allowed = await f.remove();
      expect(allowed.status).toBe(409);
      expect(await allowed.text()).toContain('interaction');

      await assignProjectRule(f.userId, [], [f.clientId], 'read');
      const refused = await f.remove();
      expect(refused.status).toBe(403);
      expect(await refused.text()).not.toContain('interaction');
    });

    it.each(['lowercase', 'mixed case'] as const)('deletes for a caller allowed on both, given a %s ID', async casing => {
      const f = await deletionFixture(` delete allowed ${casing}`);
      await assignProjectRule(f.userId, [], f.both);
      const response = await f.remove(casing === 'mixed case' ? f.projectId.replace('ab', 'AB') : f.projectId);
      expect(response.status, await response.text()).toBe(204);
      const after = await f.snapshot();
      expect(after.projects.map(project => project.project_id)).toEqual([f.foreignProjectId]);
      expect(after.tasks.map(task => task.task_id)).toEqual([f.foreignTaskId]);
      expect(after.dependencies).toEqual([]);
      expect(deletedEvents()).toEqual([[expect.objectContaining({ payload: expect.objectContaining({ projectId: f.projectId }) })]]);
    });

    it('does not authorize background service callers', async () => {
      const f = await deletionFixture(' delete background');
      await assignProjectRule(f.userId, [], [f.foreignClientId], 'read');
      await new ProjectService().delete(f.projectId, { tenant, userId: f.userId });
      expect(await trx()('projects').where({ tenant, project_id: f.projectId }).first()).toBeUndefined();
    });

    it('locks nothing for a caller denied on the target', async () => {
      const f = await deletionFixture(' delete locks nothing');
      await assignProjectRule(f.userId, [], [f.foreignClientId], 'delete');
      const holder = await knex.transaction();
      try {
        await holder('projects').where({ tenant }).whereIn('project_id', [f.projectId, f.foreignProjectId]).forUpdate();
        const response = await f.remove();
        expect(response.status, await response.text()).toBe(403);
      } finally {
        await holder.rollback();
      }
    }, 15000);
  });

  it.each(['bulk update', 'task move'] as const)('a REST deletion cannot deadlock with a %s across its dependency', async other => {
    const f = await orderedProjects(`REST crossing ${other}`);
    const spare = await createTask(f.low.phaseId, 'Spare task');
    await dependOn(f.high.taskId, f.low.taskId);
    const { controller, request } = await apiFixture(` REST bystander ${other}`);
    testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
    await commitFixtureForContention();
    testState.trx = knex;

    const holder = await knex.transaction();
    const requests: Promise<unknown>[] = [];
    try {
      await holder('projects').where({ tenant, project_id: f.low.projectId }).forUpdate().first();
      const writerRequest = other === 'task move'
        ? () => moveTaskToPhase(spare, f.high.phaseId)
        : () => controller.bulkUpdate()(request('/api/v1/projects/bulk-update', 'POST',
          { projectIds: [f.low.projectId, f.high.projectId], updates: { description: 'Bulk edit' } }));
      requests.push(writerRequest());
      await waitForBlocked(1);
      requests.push(controller.delete()(request(`/api/v1/projects/${f.high.projectId}`, 'DELETE')));
      await waitForBlocked(2);
      await holder.commit();

      const settled = await Promise.allSettled(requests);
      const report = await Promise.all(settled.map(async result => result.status === 'rejected'
        ? String(result.reason)
        : result.value instanceof Response ? `${result.value.status} ${await result.value.text()}` : JSON.stringify(result.value)));
      expect(report.join('\n')).not.toMatch(/40P01|deadlock detected/i);
      expect(report[0]).not.toMatch(/^5\d\d /);
      expect(report[1]).toMatch(/^204 /);
      expect(await knex('projects').where({ tenant, project_id: f.high.projectId }).first()).toBeUndefined();
    } finally {
      if (!holder.isCompleted()) await holder.rollback();
      await Promise.allSettled(requests);
      testState.trx = null;
    }
  }, 20000);

  it('a dependency project that appears after resolution aborts a REST deletion', async () => {
    const f = await orderedProjects('REST changed set');
    const { controller, request } = await apiFixture(' REST changed bystander');
    testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
    await commitFixtureForContention();
    testState.trx = knex;
    vi.mocked(publishEvent).mockClear();
    const { resolveProjectDeletionEffects: resolveEffects } = await vi.importActual<typeof import('../lib/projectDeletionFootprint')>(
      '../lib/projectDeletionFootprint');
    let resolutions = 0;
    // The first resolution chooses the locks; the dependency is committed before the one made under them.
    vi.mocked(resolveProjectDeletionEffects).mockImplementation(async (conn, tenantId, roots) => {
      if (++resolutions === 1) {
        await knex('project_task_dependencies').insert({
          tenant, predecessor_task_id: f.low.taskId, successor_task_id: f.high.taskId, dependency_type: 'related_to',
        });
      }
      return resolveEffects(conn, tenantId, roots);
    });
    try {
      flushAfterCommitOnce();
      const response = await controller.delete()(request(`/api/v1/projects/${f.low.projectId}`, 'DELETE'));
      expect(response.status, await response.text()).toBe(409);
      expect(resolutions).toBe(2);
      expect(await knex('projects').where({ tenant, project_id: f.low.projectId }).first()).toBeDefined();
      expect(await knex('project_tasks').where({ tenant, task_id: f.low.taskId }).first()).toBeDefined();
      expect(await knex('project_task_dependencies').where({ tenant, predecessor_task_id: f.low.taskId })).toHaveLength(1);
      expect(vi.mocked(publishEvent)).not.toHaveBeenCalled();
    } finally {
      vi.mocked(resolveProjectDeletionEffects).mockImplementation(resolveEffects);
      testState.trx = null;
    }
  }, 15000);

  describe('task relation and task field redaction on reads and write responses', () => {
    afterEach(() => {
      vi.mocked(findTagsByEntityIds).mockReset();
      vi.mocked(findTagsByEntityIds).mockImplementation(async () => []);
      if (testState.trx === knex) testState.trx = null;
    });

    /** One task carrying a resource, a tag, a dependency in each direction and a ticket link. */
    async function relationFixture(label: string) {
      const f = await fixture(label);
      testState.permissions.add('ticket:read');
      const lead = await createInternalUser();
      testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
      await assignProjectRule(f.userId, [], [f.clientId]);
      const mappingId = randomUUID();
      await trx()('project_status_mappings').insert({
        tenant, project_id: f.projectId, project_status_mapping_id: mappingId, custom_name: 'Open', display_order: 1, is_standard: false,
      });
      const before = await createTask(f.phaseId, 'Earlier task');
      const after = await createTask(f.phaseId, 'Later task');
      await trx()('project_tasks').where({ tenant }).whereIn('task_id', [f.taskId, before, after])
        .update({ project_status_mapping_id: mappingId });
      await trx()('project_tasks').where({ tenant, task_id: f.taskId }).update({ assigned_to: f.userId });
      await trx()('task_resources').insert({
        tenant, assignment_id: randomUUID(), task_id: f.taskId, assigned_to: f.userId, additional_user_id: lead, role: 'Secret role',
      });
      for (const [predecessor, successor] of [[before, f.taskId], [f.taskId, after]]) {
        await trx()('project_task_dependencies').insert({
          tenant, dependency_id: randomUUID(), predecessor_task_id: predecessor, successor_task_id: successor,
          dependency_type: 'related_to', notes: 'Secret note', lead_lag_days: 3,
        });
      }
      const ticketId = randomUUID();
      await trx()('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: `T-${ticketId.slice(0, 8)}`, client_id: f.clientId, title: 'Linked ticket' });
      await trx()('project_ticket_links').insert({
        tenant, link_id: randomUUID(), project_id: f.projectId, phase_id: f.phaseId, task_id: f.taskId, ticket_id: ticketId,
      });
      const tag = { tag_id: randomUUID(), mapping_id: randomUUID(), tag_text: 'Secret tag', tagged_id: f.taskId, tagged_type: 'project_task', tenant };
      vi.mocked(findTagsByEntityIds).mockImplementation(async (ids: string[]) => (ids.includes(f.taskId) ? [{ ...tag }] : []) as never);
      return { ...f, mappingId };
    }
    type RelationFixture = Awaited<ReturnType<typeof relationFixture>>;
    type Relation = 'task_resources' | 'tag_mappings' | 'project_task_dependencies' | 'project_ticket_links';

    const dependencyRows = (value: any) => [...(value?.predecessors ?? []), ...(value?.successors ?? [])];
    const boardRows = async (f: RelationFixture, data: any): Promise<Partial<Record<Relation, any[]>>> => ({
      task_resources: data.taskResources[f.taskId] ?? [],
      tag_mappings: data.taskTags[f.taskId] ?? [],
      project_task_dependencies: dependencyRows(data.taskDependencies[f.taskId]),
      ...(data.ticketLinks ? { project_ticket_links: data.ticketLinks[f.taskId] ?? [] } : {}),
    });
    const relationReads: Record<string, (f: RelationFixture) => Promise<Partial<Record<Relation, any[]>>>> = {
      getTasksForPhase: async f => boardRows(f, await getTasksForPhase(f.phaseId)),
      getAllProjectTasksForListView: async f => boardRows(f, await getAllProjectTasksForListView(f.projectId)),
      getProjectTaskData: async f => boardRows(f, await getProjectTaskData(f.projectId)),
      getTaskWithDetails: async f => {
        const task = await getTaskWithDetails(f.taskId) as any;
        return { task_resources: task.resources, project_ticket_links: task.ticket_links };
      },
      getProjectDetails: async f => {
        const detail = await getProjectDetails(f.projectId) as any;
        return {
          // A rule on the nested `resources` key removes it from the task row altogether.
          task_resources: detail.tasks.find((task: any) => task.task_id === f.taskId).resources ?? [],
          project_ticket_links: detail.ticketLinks,
        };
      },
      getTaskResourcesAction: async f => ({ task_resources: await getTaskResourcesAction(f.taskId) as any[] }),
      getTaskTicketLinksAction: async f => ({ project_ticket_links: await getTaskTicketLinksAction(f.taskId) as any[] }),
      getTaskDependencies: async f => ({ project_task_dependencies: dependencyRows(await getTaskDependencies(f.taskId)) }),
    };
    const rowCounts: Record<Relation, number> = { task_resources: 1, tag_mappings: 1, project_task_dependencies: 2, project_ticket_links: 1 };
    const hiddenFields: Record<Relation, { field: string; gone: string[]; kept: string }> = {
      task_resources: { field: 'task_resources.additional_user_id', gone: ['additional_user_id', 'first_name', 'last_name'], kept: 'role' },
      tag_mappings: { field: 'tag_mappings.tag_text', gone: ['tag_text'], kept: 'tag_id' },
      project_task_dependencies: { field: 'project_task_dependencies.notes', gone: ['notes'], kept: 'lead_lag_days' },
      project_ticket_links: { field: 'project_ticket_links.ticket_id', gone: ['ticket_id', 'ticket_number', 'title', 'status_name', 'is_closed'], kept: 'link_id' },
    };

    const boardReads = ['getTasksForPhase', 'getAllProjectTasksForListView', 'getProjectTaskData'];

    const carried: Record<string, Relation[]> = {
      getTasksForPhase: ['task_resources', 'tag_mappings', 'project_task_dependencies', 'project_ticket_links'],
      getAllProjectTasksForListView: ['task_resources', 'tag_mappings', 'project_task_dependencies', 'project_ticket_links'],
      getProjectTaskData: ['task_resources', 'tag_mappings', 'project_task_dependencies'],
      getTaskWithDetails: ['task_resources', 'project_ticket_links'],
      getProjectDetails: ['task_resources', 'project_ticket_links'],
      getTaskResourcesAction: ['task_resources'],
      getTaskTicketLinksAction: ['project_ticket_links'],
      getTaskDependencies: ['project_task_dependencies'],
    };

    const taskLevelNames: Record<Relation, string> = {
      task_resources: 'resources', tag_mappings: 'tags',
      project_task_dependencies: 'dependencies', project_ticket_links: 'ticket_links',
    };
    const bothSpellings = (name: string) => [name, `project_tasks.${name}`];
    const relationWrites: Record<Relation, (f: RelationFixture) => Promise<unknown>> = {
      task_resources: f => addTaskResourceAction(f.taskId, f.userId),
      tag_mappings: f => bulkAddTagsToTasks([f.taskId], ['Added']),
      project_ticket_links: async f => deleteTaskTicketLinkAction(
        (await trx()('project_ticket_links').where({ tenant, task_id: f.taskId }).first()).link_id),
      project_task_dependencies: async f => addTaskDependency(f.taskId, await createTask(f.phaseId, 'Unrelated task'), 'related_to'),
    };

    async function readAs(f: RelationFixture, name: string, field: string | null) {
      if (field) await assignProjectRule(f.userId, [field], [f.clientId], 'read');
      await commitFixtureForContention();
      testState.trx = knex;
      return relationReads[name](f);
    }

    describe.each(Object.keys(relationReads))('%s', name => {
      it('returns every relation to an unrestricted caller', async () => {
        const f = await relationFixture(` relations open ${name}`);
        const result = await readAs(f, name, null);
        expect(Object.keys(result).sort()).toEqual([...carried[name]].sort());
        for (const [relation, rows] of Object.entries(result) as [Relation, any[]][]) {
          expect(rows, relation).toHaveLength(rowCounts[relation]);
          for (const row of rows) {
            // The list reads do not join a resource's user name; the single-task reads do.
            const joined = boardReads.includes(name) ? ['first_name', 'last_name'] : [];
            for (const key of [...hiddenFields[relation].gone, hiddenFields[relation].kept]) {
              if (!joined.includes(key)) expect(row, relation).toHaveProperty(key);
            }
          }
        }
      });

      it.each(carried[name])('returns no %s rows when the relation is hidden', async relation => {
        const f = await relationFixture(` relation hidden ${name} ${relation}`);
        const result = await readAs(f, name, relation);
        expect(result[relation]).toEqual([]);
      });

      it.each(carried[name])('omits a hidden %s field and what it derives', async relation => {
        const f = await relationFixture(` relation field ${name} ${relation}`);
        const { field, gone, kept } = hiddenFields[relation];
        const result = await readAs(f, name, field);
        expect(result[relation]).toHaveLength(rowCounts[relation]);
        for (const row of result[relation]!) {
          for (const key of gone) expect(row).not.toHaveProperty(key);
          expect(row).toHaveProperty(kept);
        }
      });
    });

    describe.each(Object.keys(carried))('%s under a task-level relation name', name => {
      it.each(carried[name].flatMap(relation => bothSpellings(taskLevelNames[relation]).map(rule => [rule, relation] as const)))(
        'returns no rows when %s is hidden', async (rule, relation) => {
          const f = await relationFixture(` task level ${name} ${rule}`);
          const result = await readAs(f, name, rule);
          expect(result[relation]).toEqual([]);
        });
    });

    const resourceReads = Object.keys(carried).filter(name => carried[name].includes('task_resources'));
    it.each(resourceReads.flatMap(name => ['project_tasks.assigned_to', 'tasks.assigned_to'].map(rule => [name, rule] as const)))(
      '%s drops the primary assignee from resource rows when %s is hidden', async (name, rule) => {
        const f = await relationFixture(` assignee ${name} ${rule}`);
        const { additional_user_id } = await trx()('task_resources').where({ tenant, task_id: f.taskId }).first();
        const result = await readAs(f, name, rule);
        expect(result.task_resources).toEqual([expect.objectContaining({ additional_user_id, role: 'Secret role' })]);
        expect(result.task_resources![0]).not.toHaveProperty('assigned_to');
      });

    it('still adds and removes a resource while the task assignee is hidden (control)', async () => {
      const f = await relationFixture(' assignee write');
      const other = await createInternalUser();
      testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
      await assignProjectRule(f.userId, ['project_tasks.assigned_to'], [f.clientId], 'read');
      const rows = () => trx()('task_resources').where({ tenant, task_id: f.taskId });
      expect(JSON.stringify(await addTaskResourceAction(f.taskId, other) ?? {})).not.toContain('Permission denied');
      expect(await rows()).toHaveLength(2);
      const added = await rows().where({ additional_user_id: other }).first();
      expect(JSON.stringify(await removeTaskResourceAction(added.assignment_id) ?? {})).not.toContain('Permission denied');
      expect(await rows()).toHaveLength(1);
    });

    it.each([
      'project_tasks.phase_id', 'project_phases.project_id',
    ])('drops the copied owner columns from ticket links when %s is hidden', async rule => {
      const f = await relationFixture(` link owner ${rule}`);
      await assignProjectRule(f.userId, [rule], [f.clientId], 'read');
      const links = await getTaskTicketLinksAction(f.taskId) as object[];
      expect(links).toHaveLength(1);
      for (const key of ['phase_id', 'project_id']) expect(links[0]).not.toHaveProperty(key);
      for (const key of ['link_id', 'task_id', 'ticket_id']) expect(links[0]).toHaveProperty(key);
    });

    it.each(Object.entries(taskLevelNames).flatMap(([relation, name]) => bothSpellings(name).map(rule => [rule, relation as Relation] as const)))(
      'refuses a direct write while %s is hidden', async (rule, relation) => {
        const f = await relationFixture(` task level write ${rule}`);
        await assignProjectRule(f.userId, [rule], [f.clientId], 'read');
        expect(JSON.stringify(await relationWrites[relation](f))).toContain('Permission denied');
      });

    it.each(['predecessor_task_id', 'dependency_id'])('returns no dependency rows when %s is hidden', async key => {
      const f = await relationFixture(` dependency identity ${key}`);
      const result = await readAs(f, 'getTaskDependencies', `project_task_dependencies.${key}`);
      expect(result.project_task_dependencies).toEqual([]);
    });

    it('applies the far project\'s dependency field rules to a dependency that crosses projects', async () => {
      const f = await relationFixture(' dependency far rules');
      await trx()('authorization_bundle_assignments').where({ tenant, target_id: f.userId }).delete();
      await trx()('project_task_dependencies').where({ tenant }).where('predecessor_task_id', f.taskId).update({ successor_task_id: f.foreignTaskId });
      setResponseMask(f.userId, ({ record }) => record?.clientId === f.foreignClientId ? ['project_task_dependencies.notes'] : []);
      const { successors } = await getTaskDependencies(f.taskId) as { successors: object[] };
      expect(successors).toHaveLength(1);
      expect(successors[0]).not.toHaveProperty('notes');
      expect(successors[0]).toHaveProperty('lead_lag_days');
    });

    it.each(bothSpellings('dependencies'))('hides a crossing dependency when the far project hides %s', async rule => {
      const f = await relationFixture(` dependency far ${rule}`);
      await trx()('authorization_bundle_assignments').where({ tenant, target_id: f.userId }).delete();
      await trx()('project_task_dependencies').where({ tenant }).where('predecessor_task_id', f.taskId).update({ successor_task_id: f.foreignTaskId });
      setResponseMask(f.userId, ({ record }) => record?.clientId === f.foreignClientId ? [rule] : []);
      await expect(getTaskDependencies(f.taskId)).resolves.toMatchObject({ successors: [] });
    });

    it.each([
      ['unrestricted', null, 'Secret tag'],
      ['relation hidden', 'tag_mappings', ''],
      ['tags field hidden', 'project_tasks.tags', ''],
      ['tag text hidden', 'tag_mappings.tag_text', ''],
    ] as const)('CSV export tags: %s', async (label, field, tags) => {
      const f = await relationFixture(` csv tags ${label}`);
      if (field) await assignProjectRule(f.userId, [field], [f.clientId], 'read');
      const result = await exportProjectTasksToCSV(f.projectId, [f.phaseId], ['task_name', 'tags']) as { csv: string };
      expect(result.csv.split('\n')).toContain(`Original task,${tags}`);
    });

    it.each(['task_resources', 'tag_mappings', 'project_ticket_links', 'project_task_dependencies'])(
      'refuses to write a %s relation that is hidden from reads', async relation => {
        const f = await relationFixture(` relation write ${relation}`);
        await assignProjectRule(f.userId, [relation], [f.clientId], 'read');
        const outcome = await relationWrites[relation as Relation](f);
        expect(JSON.stringify(outcome)).toContain('Permission denied');
      });

    it.each([
      ['getTasksForPhase', async (f: RelationFixture) => ((await getTasksForPhase(f.phaseId)) as any).tasks],
      ['getAllProjectTasksForListView', async (f: RelationFixture) => ((await getAllProjectTasksForListView(f.projectId)) as any).tasks],
      ['getProjectTaskData', async (f: RelationFixture) => ((await getProjectTaskData(f.projectId)) as any).tasks],
      ['getTaskWithDetails', async (f: RelationFixture) => [await getTaskWithDetails(f.taskId)]],
      ['getProjectDetails', async (f: RelationFixture) => ((await getProjectDetails(f.projectId)) as any).tasks],
    ] as const)('%s omits a hidden task field (control)', async (name, read) => {
      const f = await relationFixture(` task field ${name}`);
      await trx()('project_tasks').where({ tenant, task_id: f.taskId }).update({ description: 'Secret description' });
      await assignProjectRule(f.userId, ['project_tasks.description'], [f.clientId], 'read');
      await commitFixtureForContention();
      testState.trx = knex;
      const tasks = await read(f);
      const task = tasks.find((row: any) => row.task_id === f.taskId);
      expect(task).toHaveProperty('task_name', 'Original task');
      expect(task).not.toHaveProperty('description');
    });

    describe('duplicating copies only what the source read shows', () => {
      const allOptions = { duplicateChecklist: true, duplicatePrimaryAssignee: true, duplicateAdditionalAssignees: true, duplicateTicketLinks: true };

      /** Masks the source project only; the destination hides nothing. */
      async function duplicateFixture(label: string, hidden: string[]) {
        const f = await relationFixture(` duplicate ${label}`);
        await trx()('authorization_bundle_assignments').where({ tenant, target_id: f.userId }).delete();
        await trx()('project_tasks').where({ tenant, task_id: f.taskId }).update({
          description: 'Secret description', description_rich_text: JSON.stringify([{ type: 'paragraph', content: 'Secret description' }]),
          start_date: '2027-03-01', due_date: '2027-03-09', estimated_hours: 240, task_type_key: 'bug',
        });
        await createChecklistItem(f.taskId, 'Secret checklist');
        await trx()('project_ticket_links').where({ tenant, task_id: f.taskId }).update({ bill_under_project: true });
        setResponseMask(f.userId, ({ record, resource }) =>
          resource.action === 'read' && record?.clientId === f.clientId ? hidden : []);
        const result = await duplicateTaskToPhase(f.taskId, f.foreignPhaseId, allOptions) as { task_id?: string };
        const copies = await trx()('project_tasks').where({ tenant, phase_id: f.foreignPhaseId }).whereNot('task_id', f.foreignTaskId);
        const copyId = copies[0]?.task_id;
        const rows = async (table: string) => copyId ? trx()(table).where({ tenant, task_id: copyId }) : [];
        return {
          ...f, result, copies, copy: copies[0] as Record<string, unknown>,
          resources: await rows('task_resources'), links: await rows('project_ticket_links'),
          checklist: await rows('task_checklist_items'),
        };
      }

      it('copies everything for an unrestricted caller (control)', async () => {
        const f = await duplicateFixture('open', []);
        expect(f.copy).toMatchObject({
          task_name: 'Original task (Copy)', description: 'Secret description', assigned_to: f.userId, task_type_key: 'bug',
        });
        for (const key of ['description_rich_text', 'start_date', 'due_date']) expect(f.copy[key]).toBeTruthy();
        expect(Number(f.copy.estimated_hours)).toBe(240);
        expect(f.resources).toHaveLength(1);
        expect(f.links).toEqual([expect.objectContaining({ bill_under_project: true })]);
        expect(f.checklist).toHaveLength(1);
      });

      it.each(['description', 'start_date', 'due_date', 'estimated_hours'])('leaves a hidden %s off the copy', async field => {
        const f = await duplicateFixture(field, [`project_tasks.${field}`]);
        expect(f.copy[field]).toBeNull();
        if (field === 'description') expect(JSON.stringify(f.copy)).not.toContain('Secret description');
      });

      it('gives the default task type when the source type is hidden', async () => {
        const f = await duplicateFixture('type', ['project_tasks.task_type_key']);
        expect(f.copy.task_type_key).toBe('task');
      });

      it('refuses and writes nothing when the task name is hidden', async () => {
        const f = await duplicateFixture('name', ['project_tasks.task_name']);
        expect(f.result).toMatchObject(permissionDenial);
        expect(f.copies).toEqual([]);
      });

      it('copies neither assignee when the task assignee is hidden', async () => {
        const f = await duplicateFixture('assignee', ['project_tasks.assigned_to']);
        expect(f.copy.assigned_to).toBeNull();
        expect(f.resources).toEqual([]);
      });

      it.each(['task_resources', 'task_resources.additional_user_id', 'project_tasks.resources'])(
        'copies no resource row when %s is hidden', async rule => {
          const f = await duplicateFixture(`resources ${rule}`, [rule]);
          expect(f.copy.assigned_to).toBe(f.userId);
          expect(f.resources).toEqual([]);
        });

      it.each(['project_ticket_links', 'project_ticket_links.ticket_id', 'project_tasks.ticket_links'])(
        'copies no ticket link when %s is hidden', async rule => {
          const f = await duplicateFixture(`links ${rule}`, [rule]);
          expect(f.copy).toBeDefined();
          expect(f.links).toEqual([]);
        });

      it('stores a reference-only link when the billing flag is hidden', async () => {
        const f = await duplicateFixture('billing', ['project_ticket_links.bill_under_project']);
        expect(f.links).toEqual([expect.objectContaining({ bill_under_project: false })]);
      });

      it('takes the destination default when the source status is hidden', async () => {
        const f = await duplicateFixture('status', ['project_tasks.project_status_mapping_id']);
        expect(f.copy.project_status_mapping_id).not.toBe(f.mappingId);
        expect(await trx()('project_status_mappings')
          .where({ tenant, project_status_mapping_id: f.copy.project_status_mapping_id as string }).first())
          .toMatchObject({ project_id: f.foreignProjectId });
      });
    });

    describe('relation writers return rows the caller may read', () => {
      async function writerFixture(label: string, hidden: string[]) {
        const f = await relationFixture(` writer ${label}`);
        if (hidden.length) await assignProjectRule(f.userId, hidden, [f.clientId], 'read');
        const dependency = await trx()('project_task_dependencies').where({ tenant, predecessor_task_id: f.taskId }).first();
        const other = await createTask(f.phaseId, 'Unlinked task');
        const ticketId = randomUUID();
        await trx()('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: `W-${ticketId.slice(0, 8)}`, client_id: f.clientId, title: 'Second ticket' });
        return { ...f, dependency, other, ticketId };
      }
      type WriterFixture = Awaited<ReturnType<typeof writerFixture>>;
      const writers: Record<string, {
        hidden: string; key: string;
        write: (f: WriterFixture) => Promise<any>;
        persisted: (f: WriterFixture) => Promise<unknown>;
      }> = {
        updateTaskDependency: {
          hidden: 'project_task_dependencies.dependency_type', key: 'dependency_type',
          write: f => updateTaskDependency(f.dependency.dependency_id, { lead_lag_days: 9 }),
          persisted: async f => (await trx()('project_task_dependencies').where({ tenant, dependency_id: f.dependency.dependency_id }).first()).lead_lag_days === 9,
        },
        addTicketLinkAction: {
          hidden: 'project_tasks.phase_id', key: 'phase_id',
          write: f => addTicketLinkAction(f.projectId, f.taskId, f.ticketId, f.phaseId),
          persisted: f => trx()('project_ticket_links').where({ tenant, task_id: f.taskId, ticket_id: f.ticketId }).first(),
        },
        addTaskResourcesAction: {
          hidden: 'project_tasks.assigned_to', key: 'assigned_to',
          write: async f => (await addTaskResourcesAction(f.taskId, [await createInternalUserAs(f)]) as any[])[0],
          persisted: async f => (await trx()('task_resources').where({ tenant, task_id: f.taskId })).length === 2,
        },
      };
      async function createInternalUserAs(f: WriterFixture) {
        const added = await createInternalUser();
        testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
        return added;
      }

      describe.each(Object.keys(writers))('%s', name => {
        const writer = writers[name];
        it('omits a hidden field from a permitted write', async () => {
          const f = await writerFixture(`${name} hidden`, [writer.hidden]);
          const row = await writer.write(f);
          expect(await writer.persisted(f), JSON.stringify(row)).toBeTruthy();
          expect(row).not.toHaveProperty('permissionError');
          expect(row).toHaveProperty('tenant');
          expect(row).not.toHaveProperty(writer.key);
        });

        it('returns the whole row to an unrestricted caller (control)', async () => {
          const f = await writerFixture(`${name} open`, []);
          const row = await writer.write(f);
          expect(row).toHaveProperty(writer.key);
          expect(await writer.persisted(f)).toBeTruthy();
        });
      });

      it('addTicketLinkAction returns nothing of a link whose identity is hidden', async () => {
        const f = await writerFixture('link identity', ['project_ticket_links.link_id']);
        await expect(addTicketLinkAction(f.projectId, f.taskId, f.ticketId, f.phaseId)).resolves.toEqual({});
        expect(await trx()('project_ticket_links').where({ tenant, task_id: f.taskId, ticket_id: f.ticketId }).first()).toBeDefined();
      });

      // Its write guard names every column, so no hidden field can reach the response.
      it('addTaskDependency returns the whole row to a permitted caller (control)', async () => {
        const f = await writerFixture('add dependency', []);
        const row = await addTaskDependency(f.taskId, f.other, 'related_to');
        expect(row).toMatchObject({ predecessor_task_id: f.taskId, successor_task_id: f.other, dependency_type: 'related_to' });
      });
    });

    describe('other writers answer with readable rows', () => {
      async function phaseFixture(label: string, hidden: string[]) {
        const f = await fixture(` phase writer ${label}`);
        await trx()('project_phases').where({ tenant, phase_id: f.phaseId }).update({ description: 'Secret phase notes' });
        const configId = randomUUID();
        await trx()('project_billing_configs').insert({ tenant, config_id: configId, project_id: f.projectId, billing_model: 'fixed_price' });
        await trx()('project_billing_schedule_entries').insert({
          tenant, schedule_entry_id: randomUUID(), config_id: configId, entry_type: 'milestone', description: 'Secret milestone',
          amount: 10000, trigger_type: 'phase', phase_id: f.phaseId, display_order: 1,
        });
        if (hidden.length) await assignProjectRule(f.userId, hidden, [f.clientId], 'read');
        return f;
      }

      it.each(['hidden', 'open'] as const)('phase completion and reopening, %s', async mode => {
        const f = await phaseFixture(mode, mode === 'hidden'
          ? ['project_phases.description', 'project_billing_schedule_entries.description'] : []);
        const completed = await markPhaseComplete(f.phaseId) as Exclude<Awaited<ReturnType<typeof markPhaseComplete>>, { permissionError: string } | { actionError: string }>;
        const reopened = await reopenPhase(f.phaseId);
        expect(completed.ready_entries).toHaveLength(1);
        for (const phase of [completed.phase, reopened as unknown as { phase?: object }].map((row: any) => row.phase ?? row)) {
          expect(phase).toHaveProperty('phase_id', f.phaseId);
          if (mode === 'hidden') expect(phase).not.toHaveProperty('description');
          else expect(phase).toHaveProperty('description', 'Secret phase notes');
        }
        if (mode === 'hidden') expect(completed.ready_entries[0]).not.toHaveProperty('description');
        else expect(completed.ready_entries[0]).toHaveProperty('description', 'Secret milestone');
      });

      it.each(['hidden', 'open'] as const)('status update, %s', async mode => {
        const f = await fixture(` status writer ${mode}`);
        const statusId = randomUUID();
        await trx()('statuses').insert({
          tenant, status_id: statusId, status_type: 'project_task', name: 'Own status', is_closed: false, order_number: 7, created_by: f.userId,
        });
        await trx()('project_status_mappings').insert({
          tenant, project_status_mapping_id: randomUUID(), project_id: f.projectId, status_id: statusId,
          custom_name: null, display_order: 1, is_standard: false,
        });
        if (mode === 'hidden') await assignProjectRule(f.userId, ['statuses.created_by'], [f.clientId], 'read');
        const result = await updateProjectStatus(f.projectId, statusId, { name: 'Renamed' }, { display_order: 2 });
        expect(result).toMatchObject({ name: 'Renamed' });
        if (mode === 'hidden') expect(result).not.toHaveProperty('created_by');
        else expect(result).toHaveProperty('created_by', f.userId);
      });
    });

    const writeResponses = ['add', 'add already committed', 'move', 'duplicate'] as const;
    async function taskWrite(write: typeof writeResponses[number], f: RelationFixture): Promise<any> {
      if (write === 'move') return moveTaskToPhase(f.taskId, f.foreignPhaseId);
      if (write === 'duplicate') return duplicateTaskToPhase(f.taskId, f.foreignPhaseId);
      if (write === 'add') {
        return addTaskToPhase(f.phaseId, { task_name: 'Added task', project_status_mapping_id: f.mappingId } as any, []);
      }
      // A retry of a save whose description session already produced its task.
      testState.permissions.add('document:create');
      const sessionId = randomUUID();
      await trx()('project_task_description_upload_sessions').insert({
        tenant, session_id: sessionId, phase_id: f.phaseId, created_by: f.userId, committed_task_id: f.taskId, state: 'saved',
      });
      return addTaskToPhase(f.phaseId, { task_name: 'Retried', project_status_mapping_id: f.mappingId } as any, [], { sessionId, phaseId: f.phaseId });
    }

    describe.each(writeResponses)('%s response', write => {
      /** The source and destination projects hide different fields, so a cross-project write must apply both. */
      async function writeFixture(hidden: boolean) {
        const f = await relationFixture(` write ${write} ${hidden}`);
        await trx()('authorization_bundle_assignments').where({ tenant, target_id: f.userId }).delete();
        if (hidden && write === 'add already committed') {
          // Description uploads refuse a resolver-governed caller, so this path is restricted by a bundle rule.
          await assignProjectRule(f.userId, ['project_tasks.priority_id'], [f.clientId], 'read');
        } else if (hidden) {
          setResponseMask(f.userId, ({ record, resource }) => {
            if (resource.action !== 'read') return [];
            if (record?.clientId === f.clientId) return ['project_tasks.priority_id'];
            if (record?.clientId === f.foreignClientId) return ['project_tasks.assigned_team_id'];
            return [];
          });
        }
        return f;
      }
      const crossProject = write === 'move' || write === 'duplicate';

      it('omits hidden task fields and persists the write', async () => {
        const f = await writeFixture(true);
        const result = await taskWrite(write, f);
        expect(result, JSON.stringify(result)).toHaveProperty('task_name');
        expect(result).not.toHaveProperty('priority_id');
        if (crossProject) expect(result).not.toHaveProperty('assigned_team_id');
        const stored = await trx()('project_tasks').where({ tenant, task_id: result.task_id }).first();
        expect(stored.phase_id).toBe(crossProject ? f.foreignPhaseId : f.phaseId);
      });

      it('returns the complete task to an unrestricted caller', async () => {
        const f = await writeFixture(false);
        const result = await taskWrite(write, f);
        expect(result).toHaveProperty('priority_id');
        expect(result).toHaveProperty('assigned_team_id');
      });
    });

    it('refuses a committed-save retry from a caller who cannot update the project', async () => {
      const f = await relationFixture(' committed denied');
      await assignProjectRule(f.userId, [], [f.foreignClientId], 'update');
      await expect(taskWrite('add already committed', f)).resolves.toMatchObject(permissionDenial);
    });

    it('keeps a permitted move whose response identity is hidden', async () => {
      const f = await relationFixture(' hidden identity response');
      await trx()('authorization_bundle_assignments').where({ tenant, target_id: f.userId }).delete();
      await assignProjectRule(f.userId, ['project_tasks.task_id'], [f.clientId, f.foreignClientId], 'read');
      await expect(moveTaskToPhase(f.taskId, f.foreignPhaseId)).resolves.toEqual({});
      expect(await trx()('project_tasks').where({ tenant, task_id: f.taskId }).first()).toMatchObject({ phase_id: f.foreignPhaseId });
    });

    it.each(['project_ticket_links', 'task_resources', 'project_task_dependencies', 'tag_mappings',
      ...['resources', 'tags', 'dependencies', 'ticket_links'].flatMap(bothSpellings)])(
      'still moves and deletes a task while %s is hidden (control)', async hidden => {
        const f = await relationFixture(` cascade ${hidden}`);
        await trx()('authorization_bundle_assignments').where({ tenant, target_id: f.userId }).delete();
        await assignProjectRule(f.userId, [hidden], [f.clientId, f.foreignClientId], 'read');
        await expect(moveTaskToPhase(f.taskId, f.foreignPhaseId)).resolves.toMatchObject({ phase_id: f.foreignPhaseId });
        const result = await deleteTask(f.taskId) as object | undefined;
        expect(JSON.stringify(result ?? {})).not.toContain('Permission denied');
        expect(await trx()('project_tasks').where({ tenant, task_id: f.taskId })).toEqual([]);
      });
  });

  describe('REST deletion of hidden checklists', () => {
    const targets = ['task', 'phase', 'project'] as const;
    type Target = typeof targets[number];
    async function checklistDeletion(label: string) {
      const f = await apiFixture(label);
      const remove = (target: Target) => {
        if (target === 'task') return f.controller.deleteTask()(f.request(f.task, 'DELETE'));
        if (target === 'phase') return f.controller.deletePhase()(f.request(f.phase, 'DELETE'));
        flushAfterCommitOnce();
        return f.controller.delete()(f.request(f.project, 'DELETE'));
      };
      const snapshot = async () => ({
        projects: await trx()('projects').where({ tenant, project_id: f.foreignProjectId }),
        phases: await trx()('project_phases').where({ tenant, project_id: f.foreignProjectId }),
        tasks: await trx()('project_tasks').where({ tenant, task_id: f.foreignTaskId }),
        checklist: await trx()('task_checklist_items').where({ tenant, task_id: f.foreignTaskId }),
        mappings: await trx()('project_status_mappings').where({ tenant, project_id: f.foreignProjectId }),
      });
      const remaining = async (target: Target) => {
        const rows = await snapshot();
        return rows[target === 'task' ? 'tasks' : target === 'phase' ? 'phases' : 'projects'].length;
      };
      const hide = (action: 'read' | 'update', field = 'task_checklist_items') =>
        assignProjectRule(f.userId, [field], [f.foreignClientId], action);
      return { ...f, remove, snapshot, remaining, hide };
    }

    describe.each(targets)('%s', target => {
      it.each([
        ['read', 'task_checklist_items'], ['update', 'task_checklist_items'],
        ['read', 'checklist_items'], ['update', 'task_checklist_items.checklist_item_id'],
      ] as const)('is refused under a %s rule hiding %s, changing nothing', async (action, field) => {
        const f = await checklistDeletion(` delete ${target} ${action} ${field}`);
        await f.hide(action, field);
        const before = await f.snapshot();
        const response = await f.remove(target);
        expect(response.status, await response.text()).toBe(403);
        expect(await f.snapshot()).toEqual(before);
      });

      it.each(['read', 'update'] as const)('proceeds under a %s rule when no checklist rows exist (control)', async action => {
        const f = await checklistDeletion(` delete ${target} empty ${action}`);
        await trx()('task_checklist_items').where({ tenant, task_id: f.foreignTaskId }).delete();
        await f.hide(action);
        const response = await f.remove(target);
        expect(response.status, await response.text()).toBe(204);
        expect(await f.remaining(target)).toBe(0);
      });

      it('proceeds when nothing is hidden (control)', async () => {
        const f = await checklistDeletion(` delete ${target} open`);
        const response = await f.remove(target);
        expect(response.status, await response.text()).toBe(204);
        expect(await f.remaining(target)).toBe(0);
      });
    });

    it('still answers 404 for a task the rule hides outright (control)', async () => {
      const f = await checklistDeletion(' delete hidden task');
      await f.hide('read', 'project_tasks');
      const before = await f.snapshot();
      const response = await f.remove('task');
      expect(response.status, await response.text()).toBe(404);
      expect(await f.snapshot()).toEqual(before);
    });

    it('gives no dependency details when the checklist refuses a project deletion', async () => {
      const f = await checklistDeletion(' delete blocked checklist');
      const [type] = await trx()('system_interaction_types').select('type_id').limit(1);
      await trx()('interactions').insert({
        tenant, interaction_id: randomUUID(), type_id: type.type_id, user_id: f.userId,
        title: 'Blocking call', project_id: f.foreignProjectId,
      });
      await f.hide('update');
      const response = await f.remove('project');
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain('interaction');
    });

    it('does not require update access to delete a project (control)', async () => {
      const f = await checklistDeletion(' delete without update');
      vi.mocked(hasApiPermission).mockImplementation(async (_user, resource, action) => !(resource === 'project' && action === 'update'));
      try {
        const response = await f.remove('project');
        expect(response.status, await response.text()).toBe(204);
      } finally {
        vi.mocked(hasApiPermission).mockImplementation(async () => true);
      }
    });

    it('leaves background callers unchanged (control)', async () => {
      const f = await checklistDeletion(' delete background checklist');
      await f.hide('read');
      flushAfterCommitOnce();
      await new ProjectService().delete(f.foreignProjectId, { tenant, userId: f.userId });
      expect(await f.remaining('project')).toBe(0);
    });
  });

  describe('project creation with hidden fields', () => {
    async function creationFixture(label: string) {
      const f = await apiFixture(label);
      if (!(await trx()('statuses').where({ tenant, status_type: 'project_task' }).first())) {
        await trx()('statuses').insert({
          tenant, status_id: randomUUID(), status_type: 'project_task', name: 'To do', is_closed: false, order_number: 1,
        });
      }
      const [{ count }] = await trx()('projects').where({ tenant, client_id: f.clientId }).count('* as count');
      const added = async () => {
        const [row] = await trx()('projects').where({ tenant, client_id: f.clientId }).count('* as count');
        return Number(row.count) - Number(count);
      };
      const hide = (field: string, action: 'read' | 'update' = 'read') => assignProjectRule(f.userId, [field], [f.clientId], action);
      return { ...f, added, hide };
    }
    type CreationFixture = Awaited<ReturnType<typeof creationFixture>>;
    // Every key ProjectQuickAdd sends, as it sends them when the optional inputs are left alone.
    const quickAdd = (f: CreationFixture, chosen: Record<string, unknown> = {}) => ({
      project_name: 'Quick add', description: null, client_id: f.clientId, start_date: null, end_date: null,
      is_inactive: false, status: defaultStatusId, assigned_to: null, contact_name_id: null, budgeted_hours: null,
      client_portal_config: {
        show_phases: false, show_phase_completion: false, show_tasks: false,
        visible_task_fields: ['task_name', 'due_date', 'status'],
      },
      service_id: null, ...chosen,
    }) as never;
    const post = (f: CreationFixture, body: Record<string, unknown>) =>
      f.controller.create()(f.request('/api/v1/projects', 'POST', { project_name: 'REST create', client_id: f.clientId, ...body }));

    describe.each(['read', 'update'] as const)('under a %s rule', action => {
      it('the app refuses a submitted hidden field and writes nothing', async () => {
        const f = await creationFixture(` app create hidden ${action}`);
        await f.hide('projects.description', action);
        await expect(createProjectAction(quickAdd(f, { description: 'Hidden' }))).resolves.toMatchObject(permissionDenial);
        expect(await f.added()).toBe(0);
      });

      it('REST refuses a submitted hidden field and writes nothing', async () => {
        const f = await creationFixture(` rest create hidden ${action}`);
        await f.hide('projects.description', action);
        const response = await post(f, { description: 'Hidden' });
        expect(response.status, await response.text()).toBe(403);
        expect(await f.added()).toBe(0);
      });
    });

    it.each([
      'projects.description', 'projects.is_inactive', 'projects.status', 'projects.client_portal_config',
      'projects.assigned_to', 'projects.budgeted_hours', 'projects.wbs_code', 'projects.project_number',
    ])('the app creates from the quick-add defaults while %s is hidden (control)', async field => {
      const f = await creationFixture(` app create untouched ${field}`);
      await f.hide(field);
      const result = await createProjectAction(quickAdd(f)) as object;
      expect(result).not.toHaveProperty('permissionError');
      expect(await f.added()).toBe(1);
    });

    it('the app creates for an unrestricted caller (control)', async () => {
      const f = await creationFixture(' app create open');
      await expect(createProjectAction(quickAdd(f, { description: 'Visible' }))).resolves.toMatchObject({ description: 'Visible' });
      expect(await f.added()).toBe(1);
    });

    it.each(['projects.description', 'projects.is_inactive', 'projects.wbs_code', 'projects.project_number', 'projects.status'])(
      'REST creates without sending the hidden %s (control)', async field => {
        const f = await creationFixture(` rest create unsent ${field}`);
        await f.hide(field);
        const response = await post(f, {});
        expect(response.status, await response.text()).toBe(201);
        expect(await f.added()).toBe(1);
      });

    it('REST refuses a hidden field sent with its default value', async () => {
      const f = await creationFixture(' rest create sent default');
      await f.hide('projects.is_inactive');
      const response = await post(f, { is_inactive: false });
      expect(response.status, await response.text()).toBe(403);
      expect(await f.added()).toBe(0);
    });

    it('REST creates for an unrestricted caller (control)', async () => {
      const f = await creationFixture(' rest create open');
      const response = await post(f, { description: 'Visible' });
      expect(response.status, await response.text()).toBe(201);
      expect(await f.added()).toBe(1);
    });

    it('applying a template refuses a submitted hidden field and allows the rest', async () => {
      const f = await creationFixture(' template create');
      await assignProjectRule(f.userId, [], [f.clientId]);
      const templateId = await createTemplateFromProject(f.projectId, { template_name: `Creation ${f.userId}` }) as string;
      await f.hide('projects.assigned_to');
      const input = { project_name: 'From template', client_id: f.clientId };
      await expect(applyTemplate(templateId, { ...input, assigned_to: f.userId } as never)).resolves.toMatchObject(permissionDenial);
      expect(await f.added()).toBe(0);
      await expect(applyTemplate(templateId, input as never)).resolves.toEqual(expect.any(String));
      expect(await f.added()).toBe(1);
    });
  });

  describe('project creation responses and opportunity wins follow record rules', () => {
    async function setup(label: string) {
      const f = await apiFixture(label);
      if (!(await trx()('statuses').where({ tenant, status_type: 'project_task' }).first())) {
        await trx()('statuses').insert({
          tenant, status_id: randomUUID(), status_type: 'project_task', name: 'To do', is_closed: false, order_number: 1,
        });
      }
      const count = async () => Number((await trx()('projects').where({ tenant, client_id: f.clientId }).count('* as count'))[0].count);
      const initial = await count();
      return { ...f, added: async () => await count() - initial };
    }
    type Setup = Awaited<ReturnType<typeof setup>>;
    const input = (f: Setup) => ({
      project_name: 'Response case', client_id: f.clientId, status: defaultStatusId, description: null,
      start_date: null, end_date: null, is_inactive: false, assigned_to: null,
    }) as never;
    const stored = (f: Setup) => trx()('projects').where({ tenant, client_id: f.clientId, project_name: 'Response case' }).first();
    const create: Record<'app' | 'REST', (f: Setup) => Promise<Record<string, unknown>>> = {
      app: async f => await createProjectAction(input(f)) as unknown as Record<string, unknown>,
      REST: async f => {
        const response = await f.controller.create()(f.request('/api/v1/projects', 'POST', { project_name: 'Response case', client_id: f.clientId }));
        const body = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(201);
        return body.data;
      },
    };

    describe.each(['app', 'REST'] as const)('%s creation response', surface => {
      it.each(['wbs_code', 'status', 'created_at', 'client_portal_config'])('omits a hidden %s and still creates', async field => {
        const f = await setup(` response ${surface} ${field}`);
        await assignProjectRule(f.userId, [`projects.${field}`], [f.clientId], 'read');
        const result = await create[surface](f);
        expect(result).toHaveProperty('project_id');
        expect(result).toHaveProperty('project_name', 'Response case');
        expect(result).not.toHaveProperty(field);
        expect((await stored(f))[field]).toBeTruthy();
      });

      // The project number identifies the row, so hiding it hides the whole of it.
      it('answers with no project data when the row identity is hidden, and still creates', async () => {
        const f = await setup(` response ${surface} identity`);
        await assignProjectRule(f.userId, ['projects.project_number'], [f.clientId], 'read');
        const result = await create[surface](f);
        expect(result).toEqual({});
        expect(await f.added()).toBe(1);
        expect((await stored(f)).project_number).toBeTruthy();
      });

      it('gives an unrestricted caller the whole row (control)', async () => {
        const f = await setup(` response ${surface} open`);
        const result = await create[surface](f);
        for (const key of ['project_id', 'project_number', 'wbs_code', 'status', 'created_at', 'client_id']) {
          expect(result).toHaveProperty(key);
        }
      });
    });

    async function winFixture(label: string) {
      const f = await setup(label);
      testState.permissions = new Set(['project:read', 'project:create', 'project:update', 'opportunities:read', 'opportunities:update']);
      testState.user = { user_id: f.userId, user_type: 'internal', roles: [] };
      vi.mocked(hasApiPermission).mockImplementation(async (_user: unknown, resource: string, action: string) =>
        testState.permissions.has(`${resource}:${action}`));
      vi.spyOn(OpportunityService.prototype as any, 'getDbForContext').mockImplementation(async (context: any) => context.db ?? testState.trx);
      await assignProjectRule(f.userId, [], [f.clientId]);
      const templateId = await createTemplateFromProject(f.projectId, { template_name: `Win ${f.userId}` }) as string;
      const opportunityId = randomUUID();
      await trx()('opportunities').insert({
        tenant, opportunity_id: opportunityId, opportunity_number: `OPP-${opportunityId.slice(0, 8)}`, client_id: f.clientId,
        title: 'Deal title', opportunity_type: 'project', owner_id: f.userId, currency_code: 'USD',
        last_activity_at: new Date().toISOString(), created_by: f.userId,
      });
      const controller = new class extends ApiOpportunityController {
        protected async assertProductApiAccess() {}
      }();
      const statusOf = async () => (await trx()('opportunities').where({ tenant, opportunity_id: opportunityId }).first()).status;
      const otherStatusId = randomUUID();
      await trx()('statuses').insert({
        tenant, status_id: otherStatusId, status_type: 'project', name: `Later ${otherStatusId}`, is_closed: false, order_number: 90,
      });
      return { ...f, templateId, opportunityId, otherStatusId, opportunities: controller, statusOf };
    }
    type WinFixture = Awaited<ReturnType<typeof winFixture>>;
    const wins: Record<'app' | 'REST', (f: WinFixture, chosen: Record<string, unknown>) => Promise<{ refused: boolean; detail: string }>> = {
      // Returned, not thrown: a production build strips thrown messages.
      app: async (f, chosen) => {
        const result = await winOpportunity(f.opportunityId, { project_template_id: f.templateId, ...chosen });
        return { refused: 'permissionError' in result, detail: JSON.stringify(result) };
      },
      REST: async (f, chosen) => {
        const request = f.request(`/api/v1/opportunities/${f.opportunityId}/win`, 'POST', { project_template_id: f.templateId, ...chosen });
        // As the route handler passes them.
        const response = await f.opportunities.win()(Object.assign(request, { params: Promise.resolve({ id: f.opportunityId }) }));
        const detail = await response.text();
        expect([200, 403], detail).toContain(response.status);
        return { refused: response.status === 403, detail };
      },
    };
    const refusedWithNothingWritten = async (f: WinFixture, outcome: { refused: boolean; detail: string }) => {
      expect(outcome.refused, outcome.detail).toBe(true);
      expect(outcome.detail).toContain('Permission denied');
      expect(await f.added()).toBe(0);
      expect(await f.statusOf()).toBe('open');
    };
    const won = async (f: WinFixture, outcome: { refused: boolean; detail: string }) => {
      expect(outcome.refused, outcome.detail).toBe(false);
      expect(await f.added()).toBe(1);
      expect(await f.statusOf()).toBe('won');
    };

    describe.each(['app', 'REST'] as const)('%s opportunity win with a template', surface => {
      it.each([
        ['project_name', { project_name: 'Chosen name' }],
        ['status', { project_status_id: 'default' }],
        ['start_date', { project_start_date: '2027-02-01' }],
      ] as const)('refuses a chosen hidden %s and writes nothing', async (field, chosen) => {
        const f = await winFixture(` win ${surface} ${field}`);
        await assignProjectRule(f.userId, [`projects.${field}`], [f.clientId], 'read');
        const values = 'project_status_id' in chosen ? { project_status_id: f.otherStatusId } : chosen;
        await refusedWithNothingWritten(f, await wins[surface](f, values));
      });

      it('refuses a client outside the caller\'s create scope', async () => {
        const f = await winFixture(` win ${surface} scope`);
        await trx()('authorization_bundle_assignments').where({ tenant, target_id: f.userId }).delete();
        await assignProjectRule(f.userId, [], [f.foreignClientId], 'read');
        await refusedWithNothingWritten(f, await wins[surface](f, {}));
      });

      it('refuses a caller without project:create', async () => {
        const f = await winFixture(` win ${surface} grant`);
        testState.permissions.delete('project:create');
        await refusedWithNothingWritten(f, await wins[surface](f, {}));
      });

      it.each(['projects.project_name', 'projects.status', 'projects.start_date', 'projects.client_id', 'projects.assigned_to'])(
        'wins on the defaults while %s is hidden (control)', async field => {
          const f = await winFixture(` win ${surface} default ${field}`);
          await assignProjectRule(f.userId, [field], [f.clientId], 'read');
          await won(f, await wins[surface](f, {}));
        });

      it('wins for an unrestricted caller with chosen values (control)', async () => {
        const f = await winFixture(` win ${surface} open`);
        await won(f, await wins[surface](f, { project_name: 'Chosen name', project_status_id: defaultStatusId, project_start_date: '2027-02-01' }));
        expect(await trx()('projects').where({ tenant, client_id: f.clientId, project_name: 'Chosen name' }).first()).toBeDefined();
      });
    });
  });

  describe('project task tags follow project record authorization', () => {
    type Tags = typeof import('@alga-psa/tags/actions/tagActions');
    let tags: Tags;
    let writeTagCell: typeof import('@alga-psa/tags/lib/tagWriteCore')['writeTagCell'];

    beforeAll(async () => {
      tags = await vi.importActual<Tags>('@alga-psa/tags/actions/tagActions');
      ({ writeTagCell } = await import('@alga-psa/tags/lib/tagWriteCore'));
    });

    afterEach(() => {
      vi.mocked(withTransaction).mockImplementation(async (db: any, callback: any) => db.transaction(callback));
      if (testState.trx === knex) testState.trx = null;
    });

    type Restriction = 'hidden' | 'read-only' | 'unreadable';
    const restrictions: Restriction[] = ['hidden', 'read-only', 'unreadable'];

    async function createTag(taskId: string, userId: string, text: string, type = 'project_task') {
      const definitionId = randomUUID();
      const mappingId = randomUUID();
      await trx()('tag_definitions').insert({ tenant, tag_id: definitionId, tag_text: text, tagged_type: type });
      await trx()('tag_mappings').insert({
        tenant, mapping_id: mappingId, tag_id: definitionId, tagged_id: taskId, tagged_type: type, created_by: userId,
      });
      return { definitionId, mappingId, text };
    }

    /** A tagged task in each project, plus a tagged ticket as the control. `restrict` limits the foreign one. */
    async function tagFixture(label: string, restrict?: Restriction) {
      const f = await apiFixture(` tags ${label}`);
      testState.permissions = new Set([
        'project:read', 'project:update', 'project_task:update', 'ticket:read', 'ticket:update',
        'tag:read', 'tag:create', 'tag:update', 'tag:delete',
      ]);
      vi.mocked(hasApiPermission).mockImplementation(async (_user: unknown, resource: string, action: string) =>
        testState.permissions.has(`${resource}:${action}`));
      // The tag service takes its own connection rather than the context's.
      vi.spyOn(TagService.prototype as any, 'getKnex').mockImplementation(async () => ({ knex: testState.trx, tenant }));
      const ticketId = randomUUID();
      await trx()('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: `T-${ticketId.slice(0, 8)}`, client_id: f.foreignClientId, title: 'Tagged ticket' });
      const suffix = ticketId.slice(0, 8);
      const open = await createTag(f.taskId, f.userId, `open-${suffix}`);
      const closed = await createTag(f.foreignTaskId, f.userId, `closed-${suffix}`);
      const ticket = await createTag(ticketId, f.userId, `ticket-${suffix}`, 'ticket');
      const both = [f.clientId, f.foreignClientId];
      if (restrict === 'hidden') await assignProjectRule(f.userId, ['tag_mappings'], both, 'read');
      if (restrict === 'read-only') await assignProjectRule(f.userId, [], [f.clientId]);
      if (restrict === 'unreadable') await assignProjectRule(f.userId, [], [f.clientId], 'read');
      vi.mocked(publishWorkflowEvent).mockClear();
      return { ...f, ticketId, suffix, open, closed, ticket, tagController: new class extends ApiTagController {
        protected async assertProductApiAccess() {}
      }() };
    }
    type TagFixture = Awaited<ReturnType<typeof tagFixture>>;

    /** Every stored tag row of the fixture, to show a refusal changed nothing. */
    const stored = async (f: TagFixture, conn: Knex = trx()) => ({
      mappings: await conn('tag_mappings').where({ tenant }).whereIn('tagged_id', [f.taskId, f.foreignTaskId, f.ticketId])
        .orderBy('mapping_id').select('mapping_id', 'tag_id', 'tagged_id'),
      definitions: await conn('tag_definitions').where({ tenant }).where('tag_text', 'like', `%${f.suffix}`)
        .orderBy('tag_id').select('tag_id', 'tag_text', 'background_color'),
    });
    const texts = (rows: unknown) => (rows as Array<{ tag_text: string }>).map(row => row.tag_text).sort();
    const denied = (value: unknown) => expect(JSON.stringify(value)).toContain('Permission denied');

    describe.each(restrictions)('%s: app reads', restriction => {
      const visible = restriction === 'read-only';
      it('single and batched reads return only visible tags', async () => {
        const f = await tagFixture(`read ${restriction}`, restriction);
        expect(texts(await tags.findTagsByEntityId(f.foreignTaskId, 'project_task'))).toEqual(visible ? [f.closed.text] : []);
        expect(texts(await tags.findTagsByEntityIds([f.taskId.toUpperCase(), f.taskId, f.foreignTaskId], 'project_task')))
          .toEqual(restriction === 'hidden' ? [] : visible ? [f.closed.text, f.open.text].sort() : [f.open.text]);
      });

      it('reads by mapping disclose nothing hidden', async () => {
        const f = await tagFixture(`mapping read ${restriction}`, restriction);
        const byId = await tags.findTagById(f.closed.mappingId);
        const usage = await tags.getTagMappingUsageCount(f.closed.mappingId);
        if (visible) {
          expect(byId).toMatchObject({ tag_text: f.closed.text });
          expect(usage).toMatchObject({ usageCount: 1 });
        } else {
          expect(byId).toBeUndefined();
          expect(JSON.stringify(usage)).not.toContain(f.closed.text);
          expect(usage).not.toHaveProperty('usageCount');
        }
      });
    });

    const appWrites: Record<string, (f: TagFixture) => Promise<unknown>> = {
      'add a new tag': f => tags.createTag({ tag_text: `new-${f.suffix}`, tagged_id: f.foreignTaskId, tagged_type: 'project_task' }),
      'add an existing tag under an uppercase ID': f => tags.createTag({ tag_text: f.open.text, tagged_id: f.foreignTaskId.toUpperCase(), tagged_type: 'project_task' }),
      'remove a tag': f => tags.deleteTag(f.closed.mappingId),
      'add in the caller\'s transaction': f => tags.createTagsForEntityWithTransaction(trx(), tenant, f.foreignTaskId, 'project_task', [{ tag_text: `new-${f.suffix}`, isNew: true }]),
      'add in bulk with a writable task': f => tags.bulkApplyTagsToEntities(trx(), tenant, 'project_task',
        [f.taskId, f.foreignTaskId].map(entityId => ({ entityId, newTexts: [`new-${f.suffix}`], existingTexts: [] }))),
      'replace from an import cell': f => writeTagCell(trx(), { tenant, user: testState.user as never, entityId: f.foreignTaskId, entityType: 'project_task' }, `new-${f.suffix}`, 'replace'),
      'delete the definition from every task': f => tags.deleteAllTagsByText(f.closed.text, 'project_task'),
    };

    describe.each(restrictions)('%s: app writes', restriction => {
      it.each(Object.keys(appWrites))('refuses to %s', async write => {
        // A hidden relation hides the writable task too, so the bulk case is refused for both of its tasks there.
        const f = await tagFixture(`${restriction} ${write}`, restriction);
        const before = await stored(f);
        const outcome = await appWrites[write](f).then(value => value, (error: Error) => error.message);
        denied(outcome);
        expect(await stored(f)).toEqual(before);
        expect(publishWorkflowEvent).not.toHaveBeenCalled();
        expect(publishEvent).not.toHaveBeenCalled();
      });
    });

    it.each(['hidden', 'unreadable'] as const)('renaming and recoloring cannot go through a %s mapping', async restriction => {
      const f = await tagFixture(`rename ${restriction}`, restriction);
      const before = await stored(f);
      for (const outcome of [
        await tags.updateTag(f.closed.mappingId, { tag_text: `renamed-${f.suffix}` }),
        await tags.updateTagText(f.closed.mappingId, `renamed-${f.suffix}`),
        await tags.updateTagColor(f.closed.mappingId, '#000000', '#FFFFFF'),
      ]) expect(JSON.stringify(outcome)).toContain('Tag not found');
      expect(await stored(f)).toEqual(before);
    });

    it('renaming keeps its permission rule on a visible read-only mapping (control)', async () => {
      const f = await tagFixture('rename read-only', 'read-only');
      await expect(tags.updateTagText(f.closed.mappingId, `renamed-${f.suffix}`)).resolves.toMatchObject({ updated_count: 1 });
    });

    it.each(['permitted', 'unrestricted'] as const)('a %s caller reads, adds and removes', async caller => {
      const f = await tagFixture(caller);
      if (caller === 'permitted') await assignProjectRule(f.userId, [], [f.clientId, f.foreignClientId]);
      expect(texts(await tags.findTagsByEntityId(f.foreignTaskId, 'project_task'))).toEqual([f.closed.text]);
      const added = await tags.createTag({ tag_text: `new-${f.suffix}`, tagged_id: f.foreignTaskId, tagged_type: 'project_task' });
      expect(added).toHaveProperty('tag_id');
      await expect(tags.deleteTag(f.closed.mappingId)).resolves.toBeUndefined();
      expect(texts(await tags.findTagsByEntityId(f.foreignTaskId, 'project_task'))).toEqual([`new-${f.suffix}`]);
      await expect(tags.deleteAllTagsByText(f.open.text, 'project_task')).resolves.toEqual({ deleted_count: 1 });
    });

    it('bulk tagging tags the other projects when one hides tag text', async () => {
      const f = await tagFixture('bulk hidden text');
      setResponseMask(f.userId, ({ record }) => record?.clientId === f.foreignClientId ? ['tag_mappings.tag_text'] : []);
      await useRealTagWriter();

      await expect(bulkAddTagsToTasks([f.foreignTaskId, f.taskId], [`new-${f.suffix}`])).resolves.toEqual({
        updatedIds: [f.taskId],
        failed: [{ taskId: f.foreignTaskId, message: 'Permission denied: Cannot update project tasks' }],
      });
    });

    it('still asks for project_task:update and the tag permissions', async () => {
      const f = await tagFixture('coarse permissions');
      for (const missing of ['project_task:update', 'project:update']) {
        testState.permissions.delete(missing);
        denied(await appWrites['add a new tag'](f));
        testState.permissions.add(missing);
      }
      testState.permissions.delete('project:read');
      expect(await tags.findTagsByEntityId(f.foreignTaskId, 'project_task')).toEqual([]);
    });

    it('propagates a rule lookup fault instead of answering empty', async () => {
      const f = await tagFixture('fault');
      setResponseMask(f.userId, () => { throw new Error('lookup unavailable'); });
      await expect(tags.findTagsByEntityId(f.foreignTaskId, 'project_task')).rejects.toThrow('lookup unavailable');
    });

    it.each(restrictions)('leaves ticket tagging alone under a %s project rule (control)', async restriction => {
      const f = await tagFixture(`ticket ${restriction}`, restriction);
      expect(texts(await tags.findTagsByEntityId(f.ticketId, 'ticket'))).toEqual([f.ticket.text]);
      expect(await tags.createTag({ tag_text: `new-${f.suffix}`, tagged_id: f.ticketId, tagged_type: 'ticket' })).toHaveProperty('tag_id');
      await expect(tags.deleteTag(f.ticket.mappingId)).resolves.toBeUndefined();
    });

    const api = (f: TagFixture, path: string, method = 'GET', data?: Record<string, unknown>) =>
      f.request(`/api/v1/tags${path}`, method, data);
    const entityBody = (f: TagFixture, type = 'project_task') => ({ entity_id: f.foreignTaskId, entity_type: type });
    const entityPath = (f: TagFixture) => `/entity/project_task/${f.foreignTaskId}`;

    const restWrites: Record<string, (f: TagFixture) => Promise<Response>> = {
      'POST entity': f => f.tagController.tagEntity()(api(f, entityPath(f), 'POST', { ...entityBody(f), tags: [`new-${f.suffix}`] })),
      'POST a ticket URL with a task body': f => f.tagController.tagEntity()(api(f, `/entity/ticket/${f.ticketId}`, 'POST', { ...entityBody(f), tags: [`new-${f.suffix}`] })),
      'PUT entity': f => f.tagController.replaceEntityTags()(api(f, entityPath(f), 'PUT', { ...entityBody(f), tags: [`new-${f.suffix}`] })),
      'DELETE entity': f => f.tagController.untagEntity()(api(f, entityPath(f), 'DELETE', { ...entityBody(f), tag_ids: [f.closed.mappingId] })),
      'DELETE entity claiming a ticket': f => f.tagController.untagEntity()(api(f, `/entity/ticket/${f.ticketId}`, 'DELETE', { entity_id: f.ticketId, entity_type: 'ticket', tag_ids: [f.ticket.mappingId, f.closed.mappingId] })),
      'POST bulk': f => f.tagController.bulkCreateTags()(api(f, '/bulk', 'POST', { tagged_id: f.foreignTaskId, tagged_type: 'project_task', tag_texts: [`new-${f.suffix}`] })),
      'POST bulk tag': f => f.tagController.bulkTagEntities()(api(f, '/bulk/tag', 'POST', {
        entities: [{ entity_id: f.ticketId, entity_type: 'ticket' }, { entity_id: f.taskId, entity_type: 'project_task' }, entityBody(f)],
        tags: [`new-${f.suffix}`],
      })),
      'DELETE bulk untag claiming tickets': f => f.tagController.bulkUntagEntities()(api(f, '/bulk/untag', 'DELETE', {
        entities: [{ entity_id: f.ticketId, entity_type: 'ticket' }], tag_ids: [f.ticket.mappingId, f.closed.mappingId],
      })),
      'DELETE bulk': f => f.tagController.bulkDeleteTags()(api(f, '/bulk', 'DELETE', { ids: [f.ticket.mappingId, f.closed.mappingId] })),
      'POST bulk merge': f => f.tagController.bulkMergeTags()(api(f, '/bulk/merge', 'POST', { source_tag_ids: [f.ticket.mappingId, f.closed.mappingId], target_tag_text: `new-${f.suffix}` })),
      'DELETE by ID': f => f.tagController.delete()(api(f, `/${f.closed.mappingId}`, 'DELETE')),
      'DELETE by text': f => f.tagController.deleteByText()(api(f, '/by-text', 'DELETE', { tag_text: f.closed.text, tagged_type: 'project_task' })),
      'POST tags': f => f.tagController.create()(api(f, '', 'POST', { tag_text: `new-${f.suffix}`, tagged_id: f.foreignTaskId, tagged_type: 'project_task' })),
    };

    describe.each(restrictions)('%s: REST writes', restriction => {
      it.each(Object.keys(restWrites))('%s is refused and writes nothing', async route => {
        const f = await tagFixture(`rest ${restriction} ${route}`, restriction);
        const before = await stored(f);
        const response = await restWrites[route](f);
        const expected = route === 'DELETE by text' ? 403 : restriction === 'unreadable' ? 404 : 403;
        const body = await response.text();
        expect(response.status, body).toBe(expected);
        expect(body).not.toContain(f.closed.text.replace('closed-', 'open-'));
        expect(await stored(f)).toEqual(before);
      });
    });

    it.each(Object.keys(restWrites).filter(route => route !== 'POST tags'))('REST %s succeeds for a permitted caller', async route => {
      const f = await tagFixture(`rest permitted ${route}`);
      await assignProjectRule(f.userId, [], [f.clientId, f.foreignClientId]);
      const before = await stored(f);
      const response = await restWrites[route](f);
      expect(response.status, await response.text()).toBeLessThan(300);
      expect(await stored(f)).not.toEqual(before);
    });

    it.each(restrictions)('REST GET entity under a %s rule', async restriction => {
      const f = await tagFixture(`rest get ${restriction}`, restriction);
      const response = await f.tagController.getEntityTags()(api(f, entityPath(f)));
      expect(response.status).toBe(restriction === 'unreadable' ? 404 : 200);
      if (restriction !== 'unreadable') {
        expect(texts((await response.json()).data.tags)).toEqual(restriction === 'hidden' ? [] : [f.closed.text]);
      }
    });

    it('REST answers 404 for a task that does not exist', async () => {
      const f = await tagFixture('rest missing');
      const missing = randomUUID();
      const get = await f.tagController.getEntityTags()(api(f, `/entity/project_task/${missing}`));
      expect(get.status, await get.text()).toBe(404);
      const post = await f.tagController.tagEntity()(api(f, `/entity/project_task/${missing}`, 'POST', {
        entity_id: missing, entity_type: 'project_task', tags: [`new-${f.suffix}`],
      }));
      expect(post.status, await post.text()).toBe(404);
      expect(await trx()('tag_mappings').where({ tenant, tagged_id: missing })).toEqual([]);
    });

    const byId: Record<string, (f: TagFixture) => Promise<Response>> = {
      'GET by ID': f => f.tagController.read()(api(f, `/${f.closed.mappingId}`)),
      'PUT by ID': f => f.tagController.update()(api(f, `/${f.closed.mappingId}`, 'PUT', { tag_text: `renamed-${f.suffix}` })),
      'PUT text': f => f.tagController.updateText()(api(f, `/${f.closed.mappingId}/text`, 'PUT', { tag_text: `renamed-${f.suffix}` })),
    };
    describe.each(['hidden', 'unreadable'] as const)('%s: REST mapping routes', restriction => {
      it.each(Object.keys(byId))('%s discloses and changes nothing', async route => {
        const f = await tagFixture(`rest ${restriction} ${route}`, restriction);
        const before = await stored(f);
        const response = await byId[route](f);
        const body = await response.text();
        expect(response.status, body).toBe(restriction === 'hidden' ? 403 : 404);
        expect(body).not.toContain(f.closed.text);
        expect(await stored(f)).toEqual(before);
      });
    });

    it.each(['GET by ID', 'PUT text'])('REST %s still serves a visible read-only mapping (control)', async route => {
      const f = await tagFixture(`rest visible ${route}`, 'read-only');
      const response = await byId[route](f);
      expect(response.status, await response.text()).toBe(200);
    });

    describe.each(restrictions)('%s: REST list and search', restriction => {
      const visibleTask = restriction === 'read-only';
      it('lists and counts only visible rows', async () => {
        const f = await tagFixture(`list ${restriction}`, restriction);
        const all = await trx()('tag_mappings').where({ tenant }).whereNot({ tagged_type: 'project_task' });
        const expectedTasks = restriction === 'hidden' ? [] : [f.open.mappingId, ...(visibleTask ? [f.closed.mappingId] : [])];
        const response = await f.tagController.list()(api(f, '?limit=100'));
        const body = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(200);
        const ids = body.data.map((row: { mapping_id: string }) => row.mapping_id);
        expect(ids).toContain(f.ticket.mappingId);
        expect(ids.includes(f.closed.mappingId)).toBe(visibleTask);
        expect(ids.includes(f.open.mappingId)).toBe(restriction !== 'hidden');
        // Earlier cases commit rows of their own, so count against what this caller can see now.
        const tasks = body.data.filter((row: { tagged_type: string }) => row.tagged_type === 'project_task');
        expect(tasks.map((row: { mapping_id: string }) => row.mapping_id)).toEqual(expect.arrayContaining(expectedTasks));
        expect(body.pagination.total).toBe(all.length + tasks.length);
      });

      it('searches and counts only visible rows', async () => {
        const f = await tagFixture(`search ${restriction}`, restriction);
        const response = await f.tagController.search()(api(f, `/search?search_term=${f.suffix}&limit=1`));
        const body = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(200);
        expect(body.pagination.total).toBe(restriction === 'hidden' ? 1 : visibleTask ? 3 : 2);
      });
    });

    const listedTexts = async (f: TagFixture) =>
      texts(await tags.getAllTags()).filter(text => text.endsWith(f.suffix));

    it.each(restrictions)('%s: the all-tags list omits task mappings the caller may not see', async restriction => {
      const f = await tagFixture(`all ${restriction}`, restriction);
      const expected = restriction === 'hidden' ? [f.ticket.text]
        : restriction === 'read-only' ? [f.closed.text, f.open.text, f.ticket.text]
          : [f.open.text, f.ticket.text];
      expect(await listedTexts(f)).toEqual(expected.sort());
    });

    it('the all-tags list gives an unrestricted caller everything (control)', async () => {
      const f = await tagFixture('all unrestricted');
      expect(await listedTexts(f)).toEqual([f.closed.text, f.open.text, f.ticket.text].sort());
    });

    it('the all-tags list propagates a rule lookup fault', async () => {
      const f = await tagFixture('all fault');
      setResponseMask(f.userId, () => { throw new Error('lookup unavailable'); });
      await expect(tags.getAllTags()).rejects.toThrow('lookup unavailable');
    });

    it.each(['list', 'search'] as const)('REST %s removes a hidden tag field from task rows only', async route => {
      const f = await tagFixture(`field ${route}`);
      await assignProjectRule(f.userId, ['tag_mappings.created_by'], [f.clientId, f.foreignClientId], 'read');
      const response = route === 'list'
        ? await f.tagController.list()(api(f, '?limit=100'))
        : await f.tagController.search()(api(f, `/search?search_term=${f.suffix}&limit=100`));
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      const row = (mappingId: string) => body.data.find((item: Record<string, unknown>) =>
        (item.mapping_id ?? item.tag_id) === mappingId);
      for (const tag of [f.open, f.closed]) {
        expect(row(tag.mappingId)).toMatchObject({ tagged_type: 'project_task' });
        expect(row(tag.mappingId)).not.toHaveProperty('created_by');
      }
      expect(row(f.ticket.mappingId)).toHaveProperty('created_by', f.userId);
    });

    it.each(['app', 'REST'] as const)('a %s write waiting on the project lock is refused when the task moves out of scope', async surface => {
      const f = await tagFixture(`lock ${surface}`);
      await assignProjectRule(f.userId, [], [f.clientId]);
      await commitFixtureForContention();
      const holder = await knex.transaction();
      const writer = await knex.transaction();
      let edit: Promise<unknown> | undefined;
      try {
        await holder.raw("SET LOCAL statement_timeout = '5s'");
        await writer.raw("SET LOCAL statement_timeout = '5s'");
        await holder('projects').where({ tenant, project_id: f.projectId }).forUpdate().first();
        testState.trx = writer;
        const pending = await waitForProjectLock<unknown>(holder, writer, () => (edit = surface === 'app'
          ? tags.createTag({ tag_text: `new-${f.suffix}`, tagged_id: f.taskId, tagged_type: 'project_task' })
          : f.tagController.tagEntity()(api(f, `/entity/project_task/${f.taskId}`, 'POST', { entity_id: f.taskId, entity_type: 'project_task', tags: [`new-${f.suffix}`] }))));
        await holder('project_tasks').where({ tenant, task_id: f.taskId }).update({ phase_id: f.foreignPhaseId });
        await holder.commit();

        const outcome = await pending.result;
        if ('error' in outcome) throw outcome.error;
        if (surface === 'app') denied(outcome.value);
        else expect((outcome.value as Response).status).toBe(404);
        await writer.commit();
        expect(await knex('tag_mappings').where({ tenant, tagged_id: f.taskId })).toHaveLength(1);
        expect(await knex('tag_definitions').where({ tenant, tag_text: `new-${f.suffix}` })).toEqual([]);
      } finally {
        if (!holder.isCompleted()) await holder.rollback();
        await edit?.catch(() => undefined);
        if (!writer.isCompleted()) await writer.rollback();
      }
    }, 15000);

    describe('tag text and counts across tasks', () => {
      /** One text used on a readable task and on the foreign one, beside the fixture's single-use tags. */
      async function textFixture(label: string, restrict?: Restriction) {
        const f = await tagFixture(`text ${label}`, restrict);
        const shared = `shared-${f.suffix}`;
        const definitionId = randomUUID();
        await trx()('tag_definitions').insert({ tenant, tag_id: definitionId, tag_text: shared, tagged_type: 'project_task' });
        for (const taskId of [f.taskId, f.foreignTaskId]) {
          await trx()('tag_mappings').insert({ tenant, mapping_id: randomUUID(), tag_id: definitionId, tagged_id: taskId, tagged_type: 'project_task', created_by: f.userId });
        }
        // Other cases commit tags into this tenant; the counts below are of this fixture's alone.
        await trx()('tag_mappings').where({ tenant })
          .whereNotIn('tagged_id', [f.taskId, f.foreignTaskId, f.ticketId]).delete();
        return { ...f, shared, sharedId: definitionId };
      }
      type TextFixture = Awaited<ReturnType<typeof textFixture>>;
      const context = (f: TextFixture) => ({ tenant, userId: f.userId, user: testState.user as never });
      // The fixture tenant accumulates nothing between cases: each runs in a rolled-back transaction.
      const reads = {
        list: async (f: TextFixture) => texts(await tags.findAllTagsByType('project_task')).filter(text => text.endsWith(f.suffix)),
        cloud: async (f: TextFixture, type: 'project_task' | 'ticket' | null = null) => Object.fromEntries(
          (await new TagService().getTagCloudData(type, 100, context(f))).filter(tag => tag.tag_text.endsWith(f.suffix))
            .map(tag => [tag.tag_text, tag.usage_count])),
        analytics: (f: TextFixture) => new TagService().getTagAnalytics({}, context(f)),
      };
      const seen = (f: TextFixture, restriction: Restriction | 'unrestricted') => {
        if (restriction === 'hidden') return {};
        const all = restriction === 'read-only' || restriction === 'unrestricted';
        return { [f.open.text]: 1, ...(all ? { [f.closed.text]: 1 } : {}), [f.shared]: all ? 2 : 1 };
      };

      it.each([...restrictions, 'unrestricted'] as const)('%s: list, cloud and analytics count only readable tasks', async restriction => {
        const f = await textFixture(restriction, restriction === 'unrestricted' ? undefined : restriction);
        const expected = seen(f, restriction);
        const total = Object.values(expected).reduce((sum, count) => sum + count, 0);

        expect(await reads.list(f)).toEqual(Object.keys(expected).sort());
        expect(await reads.cloud(f, 'project_task')).toEqual(expected);
        expect(await reads.cloud(f)).toEqual({ ...expected, [f.ticket.text]: 1 });

        const analytics = await reads.analytics(f);
        const mine = <T extends { tag_text: string }>(rows: T[]) => rows.filter(row => row.tag_text.endsWith(f.suffix));
        expect(analytics.total_tags).toBe(total + 1);
        expect(analytics.unique_tags).toBe(Object.keys(expected).length + 1);
        expect(Object.fromEntries(mine(analytics.most_used_tags).map(row => [row.tag_text, row.usage_count])))
          .toEqual({ ...expected, [f.ticket.text]: 1 });
        expect(analytics.tags_by_entity_type).toEqual({ ticket: 1, ...(total ? { project_task: total } : {}) });
        expect(mine(analytics.recent_tags)).toHaveLength(total + 1);
      });

      it('keeps listing a referenced definition whose only use is hidden (control)', async () => {
        const f = await textFixture('references', 'unreadable');
        await trx()('tag_references').insert({
          tenant, tag_id: f.closed.definitionId, referrer_type: 'fixture', referrer_id: randomUUID(),
        });
        expect(await reads.list(f)).toEqual([f.closed.text, f.open.text, f.shared].sort());
      });

      it('counts only readable uses of a definition', async () => {
        const f = await textFixture('usage', 'unreadable');
        const { mapping_id } = await trx()('tag_mappings').where({ tenant, tag_id: f.sharedId, tagged_id: f.taskId }).first();
        await expect(tags.getTagMappingUsageCount(mapping_id)).resolves.toMatchObject({ usageCount: 1 });
      });
    });

    it('publishes the update events of a permitted bulk add and none for a refused one', async () => {
      const f = await tagFixture('events', 'read-only');
      vi.mocked(withTransaction).mockImplementation(realDb.withTransaction);
      await commitFixtureForContention();
      testState.trx = knex;
      const bulk = (taskId: string) => realDb.withTransaction(knex, transaction => tags.bulkApplyTagsToEntities(
        transaction, tenant, 'project_task', [{ entityId: taskId, newTexts: [`new-${f.suffix}`], existingTexts: [] }]));
      await expect(bulk(f.foreignTaskId)).rejects.toThrow('Permission denied');
      expect(publishWorkflowEvent).not.toHaveBeenCalled();
      await bulk(f.taskId);
      await vi.waitFor(() => expect(publishWorkflowEvent).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: 'PROJECT_TASK_UPDATED' })));
    });
  });

  describe('project tags follow project record authorization', () => {
    type Tags = typeof import('@alga-psa/tags/actions/tagActions');
    let tags: Tags;
    let writeTagCell: typeof import('@alga-psa/tags/lib/tagWriteCore')['writeTagCell'];

    beforeAll(async () => {
      tags = await vi.importActual<Tags>('@alga-psa/tags/actions/tagActions');
      ({ writeTagCell } = await import('@alga-psa/tags/lib/tagWriteCore'));
    });

    type Restriction = 'hidden' | 'read-only' | 'unreadable';
    const restrictions: Restriction[] = ['hidden', 'read-only', 'unreadable'];

    async function createTag(taggedId: string, userId: string, text: string, type = 'project') {
      const definitionId = randomUUID();
      const mappingId = randomUUID();
      await trx()('tag_definitions').insert({ tenant, tag_id: definitionId, tag_text: text, tagged_type: type });
      await trx()('tag_mappings').insert({
        tenant, mapping_id: mappingId, tag_id: definitionId, tagged_id: taggedId, tagged_type: type, created_by: userId,
      });
      return { definitionId, mappingId, text };
    }

    /** A tag on each project, plus a tagged ticket as the control. `restrict` limits the foreign project. */
    async function projectTagFixture(label: string, restrict?: Restriction) {
      const f = await apiFixture(` project tags ${label}`);
      testState.permissions = new Set([
        'project:read', 'project:update', 'ticket:read', 'ticket:update',
        'tag:read', 'tag:create', 'tag:update', 'tag:delete',
      ]);
      vi.mocked(hasApiPermission).mockImplementation(async (_user: unknown, resource: string, action: string) =>
        testState.permissions.has(`${resource}:${action}`));
      vi.spyOn(TagService.prototype as any, 'getKnex').mockImplementation(async () => ({ knex: testState.trx, tenant }));
      const ticketId = randomUUID();
      await trx()('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: `T-${ticketId.slice(0, 8)}`, client_id: f.foreignClientId, title: 'Tagged ticket' });
      const suffix = ticketId.slice(0, 8);
      const open = await createTag(f.projectId, f.userId, `open-${suffix}`);
      const closed = await createTag(f.foreignProjectId, f.userId, `closed-${suffix}`);
      const ticket = await createTag(ticketId, f.userId, `ticket-${suffix}`, 'ticket');
      const both = [f.clientId, f.foreignClientId];
      if (restrict === 'hidden') await assignProjectRule(f.userId, ['tags'], both, 'read');
      if (restrict === 'read-only') await assignProjectRule(f.userId, [], [f.clientId]);
      if (restrict === 'unreadable') await assignProjectRule(f.userId, [], [f.clientId], 'read');
      vi.mocked(publishWorkflowEvent).mockClear();
      vi.mocked(publishEvent).mockClear();
      return { ...f, ticketId, suffix, open, closed, ticket, tagController: new class extends ApiTagController {
        protected async assertProductApiAccess() {}
      }() };
    }
    type Fixture = Awaited<ReturnType<typeof projectTagFixture>>;

    const stored = async (f: Fixture) => ({
      mappings: await trx()('tag_mappings').where({ tenant }).whereIn('tagged_id', [f.projectId, f.foreignProjectId, f.ticketId])
        .orderBy('mapping_id').select('mapping_id', 'tag_id', 'tagged_id'),
      definitions: await trx()('tag_definitions').where({ tenant }).where('tag_text', 'like', `%${f.suffix}`)
        .orderBy('tag_id').select('tag_id', 'tag_text', 'background_color'),
    });
    const texts = (rows: unknown, f: Fixture) => (rows as Array<{ tag_text: string }>)
      .map(row => row.tag_text).filter(text => text.endsWith(f.suffix)).sort();
    const visibleTexts = (f: Fixture, restriction: Restriction) => restriction === 'hidden' ? []
      : restriction === 'read-only' ? [f.closed.text, f.open.text] : [f.open.text];

    it.each(restrictions)('%s: app reads return only visible project tags', async restriction => {
      const f = await projectTagFixture(`read ${restriction}`, restriction);
      const visible = restriction === 'read-only';
      expect(texts(await tags.findTagsByEntityId(f.foreignProjectId, 'project'), f)).toEqual(visible ? [f.closed.text] : []);
      expect(texts(await tags.findTagsByEntityIds([f.projectId.toUpperCase(), f.projectId, f.foreignProjectId], 'project'), f))
        .toEqual(visibleTexts(f, restriction));
      expect(texts(await tags.getAllTags(), f)).toEqual([...visibleTexts(f, restriction), f.ticket.text].sort());
      expect(texts(await tags.findAllTagsByType('project'), f)).toEqual(visibleTexts(f, restriction));

      const byId = await tags.findTagById(f.closed.mappingId);
      const usage = await tags.getTagMappingUsageCount(f.closed.mappingId);
      if (visible) {
        expect(byId).toMatchObject({ tag_text: f.closed.text });
        expect(usage).toMatchObject({ usageCount: 1 });
      } else {
        expect(byId).toBeUndefined();
        expect(usage).not.toHaveProperty('usageCount');
        expect(JSON.stringify(usage)).not.toContain(f.closed.text);
      }
    });

    const appWrites: Record<string, (f: Fixture) => Promise<unknown>> = {
      'add a new tag': f => tags.createTag({ tag_text: `new-${f.suffix}`, tagged_id: f.foreignProjectId, tagged_type: 'project' }),
      'add an existing tag under an uppercase ID': f => tags.createTag({ tag_text: f.open.text, tagged_id: f.foreignProjectId.toUpperCase(), tagged_type: 'project' }),
      'remove a tag': f => tags.deleteTag(f.closed.mappingId),
      'add in the caller\'s transaction': f => tags.createTagsForEntityWithTransaction(trx(), tenant, f.foreignProjectId, 'project', [{ tag_text: `new-${f.suffix}`, isNew: true }]),
      'add in bulk with a writable project': f => tags.bulkApplyTagsToEntities(trx(), tenant, 'project',
        [f.projectId, f.foreignProjectId].map(entityId => ({ entityId, newTexts: [`new-${f.suffix}`], existingTexts: [] }))),
      'replace tags from a cell': f => writeTagCell(trx(), { tenant, user: testState.user as never, entityId: f.foreignProjectId, entityType: 'project' }, `new-${f.suffix}`, 'replace'),
      'delete the definition from every project': f => tags.deleteAllTagsByText(f.closed.text, 'project'),
    };

    describe.each(restrictions)('%s: app writes', restriction => {
      it.each(Object.keys(appWrites))('refuses to %s', async write => {
        const f = await projectTagFixture(`${restriction} ${write}`, restriction);
        const before = await stored(f);
        const outcome = await appWrites[write](f).then(value => value, (error: Error) => error.message);
        expect(JSON.stringify(outcome)).toContain('Permission denied');
        expect(await stored(f)).toEqual(before);
        expect(publishWorkflowEvent).not.toHaveBeenCalled();
        expect(publishEvent).not.toHaveBeenCalled();
      });
    });

    it.each(Object.keys(appWrites))('a permitted caller can %s', async write => {
      const f = await projectTagFixture(`permitted ${write}`);
      await assignProjectRule(f.userId, [], [f.clientId, f.foreignClientId]);
      const before = await stored(f);
      const outcome = await appWrites[write](f);
      expect(JSON.stringify(outcome) ?? '').not.toContain('Permission denied');
      expect(await stored(f)).not.toEqual(before);
    });

    it.each(['hidden', 'unreadable'] as const)('renaming and recoloring cannot go through a %s mapping', async restriction => {
      const f = await projectTagFixture(`rename ${restriction}`, restriction);
      const before = await stored(f);
      for (const outcome of [
        await tags.updateTag(f.closed.mappingId, { tag_text: `renamed-${f.suffix}` }),
        await tags.updateTagText(f.closed.mappingId, `renamed-${f.suffix}`),
        await tags.updateTagColor(f.closed.mappingId, '#000000', '#FFFFFF'),
      ]) expect(JSON.stringify(outcome)).toContain('Tag not found');
      expect(await stored(f)).toEqual(before);
    });

    it('changing project tags asks for project:update, and reading asks for project:read', async () => {
      const f = await projectTagFixture('coarse permissions');
      testState.permissions.delete('project:update');
      testState.permissions.add('project_task:update');
      expect(JSON.stringify(await appWrites['add a new tag'](f))).toContain('Permission denied');
      testState.permissions.delete('project:read');
      expect(await tags.findTagsByEntityId(f.foreignProjectId, 'project')).toEqual([]);
    });

    it.each(restrictions)('leaves ticket tagging alone under a %s project rule (control)', async restriction => {
      const f = await projectTagFixture(`ticket ${restriction}`, restriction);
      expect(texts(await tags.findTagsByEntityId(f.ticketId, 'ticket'), f)).toEqual([f.ticket.text]);
      expect(await tags.createTag({ tag_text: `new-${f.suffix}`, tagged_id: f.ticketId, tagged_type: 'ticket' })).toHaveProperty('tag_id');
    });

    const api = (f: Fixture, path: string, method = 'GET', data?: Record<string, unknown>) =>
      f.request(`/api/v1/tags${path}`, method, data);
    const body = (f: Fixture) => ({ entity_id: f.foreignProjectId, entity_type: 'project' });
    const path = (f: Fixture) => `/entity/project/${f.foreignProjectId}`;

    const restWrites: Record<string, (f: Fixture) => Promise<Response>> = {
      'POST entity': f => f.tagController.tagEntity()(api(f, path(f), 'POST', { ...body(f), tags: [`new-${f.suffix}`] })),
      'PUT entity': f => f.tagController.replaceEntityTags()(api(f, path(f), 'PUT', { ...body(f), tags: [`new-${f.suffix}`] })),
      'DELETE entity': f => f.tagController.untagEntity()(api(f, path(f), 'DELETE', { ...body(f), tag_ids: [f.closed.mappingId] })),
      'DELETE entity claiming a ticket': f => f.tagController.untagEntity()(api(f, `/entity/ticket/${f.ticketId}`, 'DELETE', { entity_id: f.ticketId, entity_type: 'ticket', tag_ids: [f.ticket.mappingId, f.closed.mappingId] })),
      'POST bulk': f => f.tagController.bulkCreateTags()(api(f, '/bulk', 'POST', { tagged_id: f.foreignProjectId, tagged_type: 'project', tag_texts: [`new-${f.suffix}`] })),
      'POST bulk tag': f => f.tagController.bulkTagEntities()(api(f, '/bulk/tag', 'POST', {
        entities: [{ entity_id: f.ticketId, entity_type: 'ticket' }, { entity_id: f.projectId, entity_type: 'project' }, body(f)],
        tags: [`new-${f.suffix}`],
      })),
      'DELETE bulk untag': f => f.tagController.bulkUntagEntities()(api(f, '/bulk/untag', 'DELETE', {
        entities: [{ entity_id: f.ticketId, entity_type: 'ticket' }], tag_ids: [f.ticket.mappingId, f.closed.mappingId],
      })),
      'DELETE bulk': f => f.tagController.bulkDeleteTags()(api(f, '/bulk', 'DELETE', { ids: [f.ticket.mappingId, f.closed.mappingId] })),
      'POST bulk merge': f => f.tagController.bulkMergeTags()(api(f, '/bulk/merge', 'POST', { source_tag_ids: [f.ticket.mappingId, f.closed.mappingId], target_tag_text: `new-${f.suffix}` })),
      'DELETE by ID': f => f.tagController.delete()(api(f, `/${f.closed.mappingId}`, 'DELETE')),
      'DELETE by text': f => f.tagController.deleteByText()(api(f, '/by-text', 'DELETE', { tag_text: f.closed.text, tagged_type: 'project' })),
      'POST tags': f => f.tagController.create()(api(f, '', 'POST', { tag_text: `new-${f.suffix}`, tagged_id: f.foreignProjectId, tagged_type: 'project' })),
    };

    describe.each(restrictions)('%s: REST writes', restriction => {
      it.each(Object.keys(restWrites))('%s is refused and writes nothing', async route => {
        const f = await projectTagFixture(`rest ${restriction} ${route}`, restriction);
        const before = await stored(f);
        const response = await restWrites[route](f);
        const expected = route === 'DELETE by text' ? 403 : restriction === 'unreadable' ? 404 : 403;
        expect(response.status, await response.text()).toBe(expected);
        expect(await stored(f)).toEqual(before);
      });
    });

    it.each(Object.keys(restWrites).filter(route => route !== 'POST tags'))('REST %s succeeds for a permitted caller', async route => {
      const f = await projectTagFixture(`rest permitted ${route}`);
      await assignProjectRule(f.userId, [], [f.clientId, f.foreignClientId]);
      const before = await stored(f);
      const response = await restWrites[route](f);
      expect(response.status, await response.text()).toBeLessThan(300);
      expect(await stored(f)).not.toEqual(before);
    });

    const byId: Record<string, (f: Fixture) => Promise<Response>> = {
      'GET by ID': f => f.tagController.read()(api(f, `/${f.closed.mappingId}`)),
      'PUT by ID': f => f.tagController.update()(api(f, `/${f.closed.mappingId}`, 'PUT', { tag_text: `renamed-${f.suffix}` })),
      'PUT text': f => f.tagController.updateText()(api(f, `/${f.closed.mappingId}/text`, 'PUT', { tag_text: `renamed-${f.suffix}` })),
    };
    describe.each(['hidden', 'unreadable'] as const)('%s: REST mapping routes', restriction => {
      it.each(Object.keys(byId))('%s discloses and changes nothing', async route => {
        const f = await projectTagFixture(`rest ${restriction} ${route}`, restriction);
        const before = await stored(f);
        const response = await byId[route](f);
        const text = await response.text();
        expect(response.status, text).toBe(restriction === 'hidden' ? 403 : 404);
        expect(text).not.toContain(f.closed.text);
        expect(await stored(f)).toEqual(before);
      });
    });

    it.each(restrictions)('REST GET entity under a %s rule', async restriction => {
      const f = await projectTagFixture(`rest get ${restriction}`, restriction);
      const response = await f.tagController.getEntityTags()(api(f, path(f)));
      expect(response.status).toBe(restriction === 'unreadable' ? 404 : 200);
      if (restriction !== 'unreadable') {
        expect(texts((await response.json()).data.tags, f)).toEqual(restriction === 'hidden' ? [] : [f.closed.text]);
      }
    });

    it.each(restrictions)('%s: REST list, search, cloud and analytics count only visible project tags', async restriction => {
      const f = await projectTagFixture(`counts ${restriction}`, restriction);
      const context = { tenant, userId: f.userId, user: testState.user as never };
      const expected = visibleTexts(f, restriction);
      const everything = [...expected, f.ticket.text].sort();
      // Other cases commit tags into this tenant; the top-N figures below are of this fixture's alone.
      await trx()('tag_mappings').where({ tenant })
        .whereNotIn('tagged_id', [f.projectId, f.foreignProjectId, f.ticketId]).delete();

      const list = await (await f.tagController.list()(api(f, '?limit=100'))).json();
      const listed = list.data.map((row: { mapping_id: string }) => row.mapping_id);
      expect(listed).toContain(f.ticket.mappingId);
      expect(listed.includes(f.open.mappingId)).toBe(restriction !== 'hidden');
      expect(listed.includes(f.closed.mappingId)).toBe(restriction === 'read-only');

      const search = await (await f.tagController.search()(api(f, `/search?search_term=${f.suffix}&limit=1`))).json();
      expect(search.pagination.total).toBe(everything.length);

      const service = new TagService();
      expect(texts(await service.getTagCloudData(null, 100, context), f)).toEqual(everything);
      const analytics = await service.getTagAnalytics({}, context);
      expect(texts(analytics.most_used_tags, f)).toEqual(everything);
      expect(texts(analytics.recent_tags, f)).toEqual(everything);
      expect(analytics.tags_by_entity_type.project ?? 0).toBe(expected.length);
    });

    it('REST answers 404 for a project that does not exist', async () => {
      const f = await projectTagFixture('rest missing');
      const missing = randomUUID();
      const get = await f.tagController.getEntityTags()(api(f, `/entity/project/${missing}`));
      expect(get.status, await get.text()).toBe(404);
      const post = await f.tagController.tagEntity()(api(f, `/entity/project/${missing}`, 'POST', {
        entity_id: missing, entity_type: 'project', tags: [`new-${f.suffix}`],
      }));
      expect(post.status, await post.text()).toBe(404);
      expect(await trx()('tag_mappings').where({ tenant, tagged_id: missing })).toEqual([]);
    });

    it.each(restrictions)('%s: projects read by ID carry only visible tags', async restriction => {
      const f = await projectTagFixture(`by id ${restriction}`, restriction);
      vi.mocked(findTagsByEntityIds).mockImplementationOnce((...args) => tags.findTagsByEntityIds(...args));
      const result = await loadProjectListItemsByIds([f.projectId, f.foreignProjectId]) as {
        metadata: { projectTags: Record<string, Array<{ tag_text: string }>> };
      };
      expect(texts(Object.values(result.metadata.projectTags).flat(), f)).toEqual(visibleTexts(f, restriction));
    });
  });

  describe('listed tasks in My Activities follow the reader’s access to each project', () => {
    /** One listed task in an open project and one in the project a rule may restrict, each with its own wording. */
    async function listFixture(label: string) {
      const f = await apiFixture(` activities ${label}`);
      testState.permissions = new Set(['project:read', 'user_schedule:read_all']);
      const word = randomUUID().slice(0, 8);
      const priorityId = randomUUID();
      await trx()('priorities').insert({
        tenant, priority_id: priorityId, priority_name: 'High', color: '#ff0000', order_number: 7,
        item_type: 'project_task', created_by: f.userId,
      });
      for (const [taskId, prefix] of [[f.taskId, 'open'], [f.foreignTaskId, 'closed']] as const) {
        await trx()('project_tasks').where({ tenant, task_id: taskId }).update({
          task_name: `${prefix}-name-${word}`, description: `${prefix}-notes-${word}`, description_rich_text: null,
          assigned_to: f.userId, wbs_code: `${prefix}-wbs-${word}`, estimated_hours: 8, actual_hours: 3,
          priority_id: priorityId, due_date: '2027-03-04',
        });
        const task = await trx()('project_tasks').where({ tenant, task_id: taskId }).first('phase_id');
        await trx()('project_phases').where({ tenant, phase_id: task.phase_id }).update({ phase_name: `${prefix}-phase-${word}` });
      }
      const reader = { user_id: f.userId, user_type: 'internal', roles: [] };
      return { ...f, word, reader, priorityId };
    }
    type Fixture = Awaited<ReturnType<typeof listFixture>>;

    /** The fixture's tasks as `reader` is given them from `targetUserId`'s list, by task. */
    async function rows(f: Fixture, reader: Fixture['reader'], filters: Record<string, unknown> = {}) {
      testState.user = reader;
      const result = await fetchUserActivitiesForApi(reader, tenant, {
        types: ['projectTask' as never], targetUserId: f.userId, ...filters,
      }, 1, 100);
      return Object.fromEntries(result.activities.filter((activity) => activity.title.endsWith(f.word))
        .map((activity) => [activity.title.split('-')[0], activity as unknown as Record<string, unknown>]));
    }
    /** The same, reduced to each task's description. */
    async function listed(f: Fixture, reader: Fixture['reader'], search?: string) {
      const found = await rows(f, reader, search ? { search } : {});
      return Object.fromEntries(Object.entries(found).map(([task, row]) => [task, row.description ?? null]));
    }
    const withheld = ['phaseName', 'wbsCode', 'estimatedHours', 'actualHours', 'priorityName', 'priorityColor'];
    function expectBasicDetailsOnly(row: Record<string, unknown>) {
      for (const field of [...withheld, 'description']) expect(row[field], field).toBeUndefined();
      expect(row).toMatchObject({
        priority: 'medium', projectName: expect.any(String), clientName: expect.any(String), clientId: expect.any(String),
        dueDate: expect.stringContaining('2027-03-0'), status: expect.any(String), assignedTo: [expect.any(String)],
      });
    }
    function expectEveryField(row: Record<string, unknown>, task: string, word: string) {
      expect(row).toMatchObject({
        priority: 'high', priorityName: 'High', priorityColor: '#ff0000', phaseName: `${task}-phase-${word}`,
        wbsCode: `${task}-wbs-${word}`,
      });
      expect([Number(row.estimatedHours), Number(row.actualHours)]).toEqual([8, 3]);
    }
    const restrict = (userId: string, f: Fixture) => assignProjectRule(userId, [], [f.clientId], 'read');

    it('shows every description to a reader who can open both projects', async () => {
      const f = await listFixture('unrestricted');
      await expect(listed(f, f.reader)).resolves.toEqual({ open: `open-notes-${f.word}`, closed: `closed-notes-${f.word}` });
      const found = await rows(f, f.reader, { priorityIds: [f.priorityId] });
      expectEveryField(found.open, 'open', f.word);
      expectEveryField(found.closed, 'closed', f.word);
      await expect(listed(f, f.reader, `closed-notes-${f.word}`)).resolves.toEqual({ closed: `closed-notes-${f.word}` });
    });

    it.each(['a record rule denies the project', 'the reader lacks project read'] as const)(
      'gives the basic details only when %s', async reason => {
        const f = await listFixture(`basic ${reason}`);
        if (reason === 'a record rule denies the project') await restrict(f.userId, f);
        else testState.permissions.delete('project:read');

        const found = await rows(f, f.reader);
        expectBasicDetailsOnly(found.closed);
        if (reason === 'a record rule denies the project') expectEveryField(found.open, 'open', f.word);
        else expectBasicDetailsOnly(found.open);
      });

    it.each(['a record rule denies the project', 'the reader lacks project read'] as const)(
      'matches and orders priority by what is shown when %s', async reason => {
        const f = await listFixture(`priority ${reason}`);
        if (reason === 'a record rule denies the project') await restrict(f.userId, f);
        else testState.permissions.delete('project:read');
        const open = reason === 'a record rule denies the project' ? ['open'] : [];
        const tasksFor = async (filters: Record<string, unknown>) => Object.keys(await rows(f, f.reader, filters)).sort();

        await expect(tasksFor({ priorityIds: [f.priorityId] })).resolves.toEqual(open);
        await expect(tasksFor({ priority: ['high'] })).resolves.toEqual(open);
        await expect(tasksFor({ priority: ['medium'] })).resolves.toEqual(['closed', 'open'].filter((task) => !open.includes(task)));
        // An unnamed priority sorts last in either direction.
        for (const sortDirection of ['asc', 'desc']) {
          const order = Object.keys(await rows(f, f.reader, { sortBy: 'priority', sortDirection }));
          if (open.length) expect(order).toEqual(['open', 'closed']);
        }
      });

    it('keeps every other field when a rule hides task descriptions', async () => {
      const f = await listFixture('hidden descriptions kept fields');
      await assignProjectRule(f.userId, ['project_tasks.description'], [f.clientId, f.foreignClientId], 'read');
      const found = await rows(f, f.reader, { priorityIds: [f.priorityId] });
      expectEveryField(found.open, 'open', f.word);
      expectEveryField(found.closed, 'closed', f.word);
    });

    it.each(['a record rule denies the project', 'a rule hides task descriptions'] as const)(
      'lists the task without its description, and search does not match it, when %s', async reason => {
        const f = await listFixture(reason);
        if (reason === 'a record rule denies the project') await restrict(f.userId, f);
        else await assignProjectRule(f.userId, ['project_tasks.description'], [f.clientId, f.foreignClientId], 'read');
        const openNotes = reason === 'a record rule denies the project' ? `open-notes-${f.word}` : null;

        await expect(listed(f, f.reader)).resolves.toEqual({ open: openNotes, closed: null });
        await expect(listed(f, f.reader, `closed-notes-${f.word}`)).resolves.toEqual({});
        await expect(listed(f, f.reader, `closed-name-${f.word}`)).resolves.toEqual({ closed: null });
      });

    it('gives a reader without project read the task names only', async () => {
      const f = await listFixture('no project read');
      testState.permissions.delete('project:read');
      await expect(listed(f, f.reader)).resolves.toEqual({ open: null, closed: null });
      await expect(listed(f, f.reader, `open-notes-${f.word}`)).resolves.toEqual({});
    });

    it('decides for the reader, not for the person whose list it is', async () => {
      const f = await listFixture('another reader');
      const manager = { user_id: await createInternalUser(), user_type: 'internal', roles: [] };
      await restrict(manager.user_id, f);
      // The owner reads first, so a cached answer of theirs would show through.
      await expect(listed(f, f.reader)).resolves.toMatchObject({ closed: `closed-notes-${f.word}` });
      await expect(listed(f, manager)).resolves.toEqual({ open: `open-notes-${f.word}`, closed: null });
      const managed = await rows(f, manager);
      expectEveryField(managed.open, 'open', f.word);
      expectBasicDetailsOnly(managed.closed);
      await expect(listed(f, manager, `closed-notes-${f.word}`)).resolves.toEqual({});

      await trx()('authorization_bundle_assignments').where({ tenant, target_id: manager.user_id }).delete();
      await restrict(f.userId, f);
      await expect(listed(f, manager)).resolves.toMatchObject({ closed: `closed-notes-${f.word}` });
      expectEveryField((await rows(f, manager)).closed, 'closed', f.word);
      await expect(listed(f, f.reader)).resolves.toMatchObject({ closed: null });
      expectBasicDetailsOnly((await rows(f, f.reader)).closed);
    });

    describe('the task tag filter', () => {
      /** One tag definition used on both listed tasks. */
      async function taggedFixture(label: string) {
        const f = await listFixture(`tag filter ${label}`);
        const tagId = randomUUID();
        await trx()('tag_definitions').insert({ tenant, tag_id: tagId, tag_text: `tag-${f.word}`, tagged_type: 'project_task' });
        await trx()('tag_mappings').insert([f.taskId, f.foreignTaskId].map((taskId) => ({
          tenant, mapping_id: randomUUID(), tag_id: tagId, tagged_id: taskId, tagged_type: 'project_task', created_by: f.userId,
        })));
        const matched = async (reader: Fixture['reader']) =>
          Object.keys(await rows(f, reader, { projectTaskTagIds: [tagId] })).sort();
        return { ...f, matched };
      }

      it('matches the tasks whose tag the reader can see', async () => {
        const f = await taggedFixture('readable');
        await expect(f.matched(f.reader)).resolves.toEqual(['closed', 'open']);
      });

      it('does not match a tag on a task in a project the reader cannot open', async () => {
        const f = await taggedFixture('unreadable project');
        const manager = { user_id: await createInternalUser(), user_type: 'internal', roles: [] };
        await restrict(manager.user_id, f);
        // The owner filters first, so a cached answer of theirs would show through.
        await expect(f.matched(f.reader)).resolves.toEqual(['closed', 'open']);
        await expect(f.matched(manager)).resolves.toEqual(['open']);
      });

      it('does not match a tag that a field rule hides in a project the reader can open', async () => {
        const f = await taggedFixture('hidden tags');
        await assignProjectRule(f.userId, ['tag_mappings'], [f.clientId, f.foreignClientId], 'read');
        await expect(f.matched(f.reader)).resolves.toEqual([]);
        expectEveryField((await rows(f, f.reader)).open, 'open', f.word);
      });
    });
  });
});

describe('template checklist reads require project read', () => {
  async function templateTaskWithChecklist(): Promise<string> {
    await createInternalUser();
    const projectId = await createProject(await createClient('Checklist template'), 'Template source');
    const taskId = await createTask(await createPhase(projectId, 'Template phase'), 'Template task');
    await trx()('task_checklist_items').insert({ tenant, task_id: taskId, item_name: 'Template step', order_number: 1 });
    const templateId = await createTemplateFromProject(projectId, { template_name: `Checklist ${randomUUID()}` }) as string;
    const task = await trx()('project_template_tasks as t')
      .join('project_template_phases as p', function () {
        this.on('p.template_phase_id', 't.template_phase_id').andOn('p.tenant', 't.tenant');
      })
      .where({ 'p.tenant': tenant, 'p.template_id': templateId })
      .first('t.template_task_id');
    return task.template_task_id;
  }

  it('returns the items to a caller with project read', async () => {
    const templateTaskId = await templateTaskWithChecklist();
    testState.permissions = new Set(['project:read']);
    expect(await getTemplateTaskChecklistItems(templateTaskId)).toEqual([expect.objectContaining({ item_name: 'Template step' })]);
  });

  it('refuses a caller without project read', async () => {
    const templateTaskId = await templateTaskWithChecklist();
    testState.permissions = new Set();
    await expect(getTemplateTaskChecklistItems(templateTaskId)).rejects.toThrow('Permission denied');
  });
});
