/**
 * Mutation-rule field redactions reach project mutation guards through the real
 * authorization kernel and published bundle storage.
 * Run from the repository root:
 * node scripts/run-workspace-db-tests.mjs ../packages/projects/src/actions/projectMutationRedaction.db.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';

const testState = vi.hoisted(() => ({
  trx: null as any,
  tenant: '',
  user: { user_id: '', user_type: 'internal', roles: [] as unknown[] } as Record<string, unknown>,
  permissions: new Set<string>(),
}));

vi.mock('@alga-psa/db', async () => ({
  ...(await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db')),
  createTenantKnex: vi.fn(async () => ({ knex: testState.trx })),
  withTransaction: vi.fn(async (_db: unknown, callback: (trx: Knex.Transaction) => Promise<unknown>) => testState.trx.transaction(callback)),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) => fn(testState.user, { tenant: testState.tenant }, ...args),
  withOptionalAuth: (fn: any) => (...args: unknown[]) => fn(testState.user, { tenant: testState.tenant }, ...args),
  localizeActionError: (value: unknown) => value,
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) =>
    testState.permissions.has(`${resource}:${action}`)),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/tags/lib/tagCleanup', () => ({ deleteEntityTags: vi.fn(), deleteEntitiesTags: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ bulkApplyTagsToEntities: vi.fn(), findTagsByEntityIds: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn(async () => undefined) }));

import { deletePhase, updatePhase } from './projectActions';
import { addTaskToPhase } from './projectTaskActions';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../../../inventory/src/test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();
let knex: Knex;
let tenant: string;
let defaultStatusId: string;

beforeAll(async () => {
  knex = knexLib({ client: 'pg', connection: databaseConnection, pool: { min: 1, max: 4 } });
  tenant = await createInventoryTestTenant(knex);
  testState.tenant = tenant;
  defaultStatusId = (await knex('statuses').where({ tenant }).first()).status_id;
});

afterAll(async () => { await knex?.destroy(); });

beforeEach(async () => {
  testState.trx = await knex.transaction();
  testState.permissions = new Set(['project:read', 'project:update', 'project:delete']);
});

afterEach(async () => {
  await testState.trx?.rollback();
  testState.trx = null;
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

async function assignUpdateRedaction(
  userId: string,
  redactedFields: string[],
  selectedClientIds: string[],
): Promise<void> {
  const bundleId = randomUUID();
  const revisionId = randomUUID();
  await trx()('authorization_bundles').insert({
    tenant,
    bundle_id: bundleId,
    bundle_key: `mutation-redaction-${bundleId.slice(0, 8)}`,
    name: 'Mutation redaction regression',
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
    action: 'update',
    template_key: 'selected_clients',
    constraint_key: 'hide_sensitive_fields',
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
}

async function createProject(clientId: string, name: string): Promise<string> {
  const suffix = randomUUID().slice(0, 8);
  const [project] = await trx()('projects').insert({
    tenant,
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
    await assignUpdateRedaction(userId, ['*'], [clientId]);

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
    await assignUpdateRedaction(userId, ['project_tasks.task_id'], [clientId]);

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
    await assignUpdateRedaction(userId, ['project_tasks.phase_id'], [clientId]);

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
    await assignUpdateRedaction(userId, ['phase_id'], [ownerClientId, triggerClientId]);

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
    await assignUpdateRedaction(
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
