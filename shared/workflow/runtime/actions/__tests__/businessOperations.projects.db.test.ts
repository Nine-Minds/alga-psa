import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  ensureDraftBundleRevision,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { runAuthorizationBundleSimulationAction } from '@ee/lib/actions/auth/authorizationBundleActions';

import { createTestDbConnection, createTenant, createUser } from './_dbTestUtils';

const SCHEMA_INTROSPECTION_TENANT = '__workflow_projects_db_test_schema__';

function tenantTable(db: Knex, tenantId: string, table: string) {
  return tenantDb(db, tenantId).table(table);
}

function unscopedTable(db: Knex, table: string, reason: string) {
  return tenantDb(db, SCHEMA_INTROSPECTION_TENANT).unscoped(table, reason);
}

async function tableExists(db: Knex, tableName: string): Promise<boolean> {
  const row = await unscopedTable(db, 'information_schema.tables', 'schema table existence check for project DB fixtures')
    .where({ table_schema: 'public', table_name: tableName })
    .first('table_name');
  return Boolean(row);
}

const runtimeState = vi.hoisted(() => ({
  db: null as Knex | null,
  tenantId: '',
  actorUserId: '',
  deniedPermissions: new Set<string>(),
  useRealPermissions: false,
  rejectBundleScope: null as string | null,
}));

vi.mock('@alga-psa/authorization/bundles/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/bundles/service')>();
  return {
    ...actual,
    resolveBundleNarrowingRulesForEvaluation: async (...args: Parameters<typeof actual.resolveBundleNarrowingRulesForEvaluation>) => {
      if (runtimeState.rejectBundleScope === `${args[1].resource.type}:${args[1].resource.action}`) {
        throw new Error('Bundle store unavailable');
      }
      return actual.resolveBundleNarrowingRulesForEvaluation(...args);
    },
  };
});

// Exercise the simulator against real bundle storage and RBAC, with an authorized policy administrator session.
vi.mock('@alga-psa/auth', () => ({
  withAuth: (handler: (...args: any[]) => unknown) => (input: unknown) =>
    handler({ user_id: runtimeState.actorUserId }, { tenant: runtimeState.tenantId }, input),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@/lib/db', () => ({ createTenantKnex: async () => ({ knex: runtimeState.db }) }));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: async () => undefined }));

vi.mock('../businessOperations/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../businessOperations/shared')>();

  return {
    ...actual,
    // This suite uses a native publisher without a co-managed ticket authority.
    authorizeWorkflowTicket: async () => ({ redactedFields: [] }),
    withTenantTransaction: async (_ctx: any, fn: any) => {
      if (!runtimeState.db) {
        throw new Error('DB unavailable for test runtime state');
      }

      return runtimeState.db.transaction(async (trx) => {
        await trx.raw(`select set_config('app.current_tenant', ?, true)`, [runtimeState.tenantId]);
        return fn({
          tenantId: runtimeState.tenantId,
          actorUserId: runtimeState.actorUserId,
          workflowId: '00000000-0000-4000-8000-0000000000aa',
          lineage: [],
          trx,
        });
      });
    },
    requirePermission: async (ctx: any, tx: any, permission: { resource: string; action: string }) => {
      if (runtimeState.useRealPermissions) return actual.requirePermission(ctx, tx, permission);
      const key = `${permission.resource}:${permission.action}`;
      if (!runtimeState.deniedPermissions.has(key)) return;
      throw {
        category: 'ActionError',
        code: 'PERMISSION_DENIED',
        message: `Missing permission ${key}`,
        details: { permission: key },
        nodePath: ctx?.stepPath ?? 'steps.project-action',
        at: new Date().toISOString(),
      };
    },
  };
});

import { getActionRegistryV2 } from '../../registries/actionRegistry';
import { registerProjectActions } from '../businessOperations/projects';

function getAction(actionId: string) {
  const action = getActionRegistryV2().get(actionId, 1);
  if (!action) throw new Error(`Missing action ${actionId}@1`);
  return action;
}

function actionCtx(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    runId: uuidv4(),
    stepPath: 'steps.project-action',
    idempotencyKey: uuidv4(),
    attempt: 1,
    nowIso: () => new Date().toISOString(),
    env: {},
    tenantId: runtimeState.tenantId,
    ...overrides,
  };
}

async function invokeAction(actionId: string, input: Record<string, unknown>, ctxOverrides: Record<string, unknown> = {}) {
  const action = getAction(actionId);
  const parsedInput = action.inputSchema.parse(input);
  return action.handler(parsedInput, actionCtx(ctxOverrides) as any);
}

async function getTableColumns(db: Knex, tableName: string): Promise<Set<string>> {
  const rows = await unscopedTable(db, 'information_schema.columns', 'schema introspection for project DB fixtures')
    .select('column_name')
    .where({ table_schema: 'public', table_name: tableName });
  return new Set(rows.map((row: { column_name: string }) => row.column_name));
}

async function createClientOrCompany(db: Knex, tenantId: string): Promise<{ clientId: string; companyId: string }> {
  const nowIso = new Date().toISOString();
  const id = uuidv4();

  const hasClients = await tableExists(db, 'clients');
  if (hasClients) {
    const clientColumns = await getTableColumns(db, 'clients');
    const row: Record<string, unknown> = {
      tenant: tenantId,
      client_id: id,
      client_name: `Client ${id.slice(0, 6)}`,
      created_at: nowIso,
      updated_at: nowIso,
    };
    if (clientColumns.has('billing_cycle')) row.billing_cycle = 'monthly';
    if (clientColumns.has('is_tax_exempt')) row.is_tax_exempt = false;
    if (clientColumns.has('url')) row.url = '';
    if (clientColumns.has('is_inactive')) row.is_inactive = false;
    if (clientColumns.has('credit_balance')) row.credit_balance = 0;
    if (clientColumns.has('properties')) row.properties = {};

    await tenantTable(db, tenantId, 'clients').insert(row);
    return { clientId: id, companyId: id };
  }

  const companyColumns = await getTableColumns(db, 'companies');
  const companyRow: Record<string, unknown> = {
    tenant: tenantId,
    company_id: id,
    company_name: `Company ${id.slice(0, 6)}`,
    created_at: nowIso,
    updated_at: nowIso,
  };
  if (companyColumns.has('url')) companyRow.url = '';
  if (companyColumns.has('properties')) companyRow.properties = {};

  await tenantTable(db, tenantId, 'companies').insert(companyRow);
  return { clientId: id, companyId: id };
}

async function ensureStatusId(
  db: Knex,
  tenantId: string,
  statusType: 'project' | 'project_task',
  fallbackName: string,
  createdByUserId: string
): Promise<string> {
  const existing = await tenantTable(db, tenantId, 'statuses')
    .where({ tenant: tenantId, status_type: statusType })
    .orderBy('order_number', 'asc')
    .first();
  if (existing?.status_id) return existing.status_id;

  const statusId = uuidv4();
  const statusColumns = await getTableColumns(db, 'statuses');
  const row: Record<string, unknown> = {
    tenant: tenantId,
    status_id: statusId,
    status_type: statusType,
    created_at: new Date().toISOString(),
  };
  if (statusColumns.has('status_name')) row.status_name = fallbackName;
  if (statusColumns.has('name')) row.name = fallbackName;
  if (statusColumns.has('order_number')) row.order_number = 1;
  if (statusColumns.has('display_order')) row.display_order = 1;
  if (statusColumns.has('created_by')) row.created_by = createdByUserId;
  if (statusColumns.has('updated_at')) row.updated_at = new Date().toISOString();
  if (statusColumns.has('is_closed')) row.is_closed = false;
  if (statusColumns.has('is_default')) row.is_default = true;
  if (statusColumns.has('is_inactive')) row.is_inactive = false;

  await tenantTable(db, tenantId, 'statuses').insert(row);
  return statusId;
}

async function createProject(
  db: Knex,
  tenantId: string,
  options: {
    name: string;
    clientOrCompanyId: string;
    assignedTo?: string | null;
    description?: string | null;
    wbsCode?: string;
    createdByUserId?: string;
  }
): Promise<string> {
  const projectId = uuidv4();
  const nowIso = new Date().toISOString();
  const columns = await getTableColumns(db, 'projects');

  const row: Record<string, unknown> = {
    tenant: tenantId,
    project_id: projectId,
    project_name: options.name,
    description: options.description ?? null,
    wbs_code: options.wbsCode ?? `P-${projectId.slice(0, 4)}`,
    updated_at: nowIso,
    created_at: nowIso,
  };

  if (columns.has('client_id')) row.client_id = options.clientOrCompanyId;
  if (columns.has('company_id')) row.company_id = options.clientOrCompanyId;
  if (columns.has('status')) {
    const createdByUserId = options.createdByUserId ?? runtimeState.actorUserId;
    row.status = await ensureStatusId(db, tenantId, 'project', 'Open', createdByUserId);
    if (!createdByUserId) {
      throw new Error('createdByUserId is required to build project status fixtures');
    }
  }
  if (columns.has('assigned_to')) row.assigned_to = options.assignedTo ?? null;
  if (columns.has('project_number')) row.project_number = `PRJ-${projectId.slice(0, 8).toUpperCase()}`;
  if (columns.has('is_inactive')) row.is_inactive = false;
  if (columns.has('client_portal_config')) row.client_portal_config = JSON.stringify({});

  await tenantTable(db, tenantId, 'projects').insert(row);
  return projectId;
}

async function createPhase(
  db: Knex,
  tenantId: string,
  projectId: string,
  options: { name: string; orderNumber?: number; orderKey?: string; status?: string }
): Promise<string> {
  const phaseId = uuidv4();
  const nowIso = new Date().toISOString();
  const columns = await getTableColumns(db, 'project_phases');

  const row: Record<string, unknown> = {
    tenant: tenantId,
    phase_id: phaseId,
    project_id: projectId,
    phase_name: options.name,
    description: null,
    wbs_code: `1.${Math.max(options.orderNumber ?? 1, 1)}`,
    created_at: nowIso,
    updated_at: nowIso,
  };

  if (columns.has('status')) row.status = options.status ?? 'planned';
  if (columns.has('order_number')) row.order_number = options.orderNumber ?? 1;
  if (columns.has('order_key')) row.order_key = options.orderKey ?? `a${Math.max((options.orderNumber ?? 1) - 1, 0)}`;

  await tenantTable(db, tenantId, 'project_phases').insert(row);
  return phaseId;
}

async function createTask(
  db: Knex,
  tenantId: string,
  phaseId: string,
  projectId: string,
  options: {
    taskName: string;
    assignedTo?: string | null;
    statusId?: string | null;
    projectStatusMappingId?: string | null;
    orderKey?: string;
  }
): Promise<string> {
  const taskId = uuidv4();
  const nowIso = new Date().toISOString();
  const columns = await getTableColumns(db, 'project_tasks');

  const row: Record<string, unknown> = {
    tenant: tenantId,
    task_id: taskId,
    phase_id: phaseId,
    task_name: options.taskName,
    description: null,
    assigned_to: options.assignedTo ?? null,
    wbs_code: `1.1.${taskId.slice(0, 2)}`,
    created_at: nowIso,
    updated_at: nowIso,
  };

  if (columns.has('status_id')) row.status_id = options.statusId ?? null;
  if (columns.has('project_status_mapping_id')) row.project_status_mapping_id = options.projectStatusMappingId ?? null;
  if (columns.has('order_key')) row.order_key = options.orderKey ?? 'a0';

  await tenantTable(db, tenantId, 'project_tasks').insert(row);

  if (columns.has('project_status_mapping_id') && !options.projectStatusMappingId) {
    const statusMappingId = uuidv4();
    const projectTaskStatusId = options.statusId ?? await ensureStatusId(db, tenantId, 'project_task', 'To Do', runtimeState.actorUserId);
    await tenantTable(db, tenantId, 'project_status_mappings').insert({
      tenant: tenantId,
      project_status_mapping_id: statusMappingId,
      project_id: projectId,
      status_id: projectTaskStatusId,
      standard_status_id: null,
      custom_name: 'Open',
      display_order: 1,
      is_visible: true,
      is_standard: false,
    });
    const updatePayload: Record<string, unknown> = { project_status_mapping_id: statusMappingId };
    if (columns.has('status_id') && !options.statusId) {
      updatePayload.status_id = projectTaskStatusId;
    }
    await tenantTable(db, tenantId, 'project_tasks').where({ tenant: tenantId, task_id: taskId }).update(updatePayload);
  }

  return taskId;
}

async function createProjectStatusMapping(
  db: Knex,
  tenantId: string,
  projectId: string,
  options: {
    statusId?: string | null;
    customName?: string;
    displayOrder?: number;
    isVisible?: boolean;
  } = {}
): Promise<string> {
  const mappingId = uuidv4();
  await tenantTable(db, tenantId, 'project_status_mappings').insert({
    tenant: tenantId,
    project_status_mapping_id: mappingId,
    project_id: projectId,
    status_id: options.statusId ?? null,
    standard_status_id: null,
    custom_name: options.customName ?? 'Workflow Status',
    display_order: options.displayOrder ?? 1,
    is_visible: options.isVisible ?? true,
    is_standard: false,
  });
  return mappingId;
}

async function addTaskResource(
  db: Knex,
  tenantId: string,
  taskId: string,
  assignedTo: string,
  additionalUserId: string,
  role = 'support'
): Promise<void> {
  const hasTaskResources = await tableExists(db, 'task_resources');
  if (!hasTaskResources) return;

  await tenantTable(db, tenantId, 'task_resources').insert({
    tenant: tenantId,
    task_id: taskId,
    assigned_to: assignedTo,
    additional_user_id: additionalUserId,
    role,
  });
}

async function createChecklistItem(
  db: Knex,
  tenantId: string,
  taskId: string,
  itemName: string,
  options: { assignedTo?: string | null; description?: string | null; orderNumber?: number } = {}
): Promise<string> {
  const hasChecklist = await tableExists(db, 'task_checklist_items');
  if (!hasChecklist) return uuidv4();

  const checklistItemId = uuidv4();
  const nowIso = new Date().toISOString();
  const columns = await getTableColumns(db, 'task_checklist_items');
  const row: Record<string, unknown> = {
    tenant: tenantId,
    checklist_item_id: checklistItemId,
    task_id: taskId,
    item_name: itemName,
  };
  if (columns.has('description')) row.description = options.description ?? null;
  if (columns.has('assigned_to')) row.assigned_to = options.assignedTo ?? null;
  if (columns.has('completed')) row.completed = false;
  if (columns.has('order_number')) row.order_number = options.orderNumber ?? 1;
  if (columns.has('created_at')) row.created_at = nowIso;
  if (columns.has('updated_at')) row.updated_at = nowIso;

  await tenantTable(db, tenantId, 'task_checklist_items').insert(row);
  return checklistItemId;
}

async function createProjectTicketLink(
  db: Knex,
  tenantId: string,
  params: {
    projectId: string;
    phaseId: string;
    taskId: string;
    ticketId: string;
    billUnderProject?: boolean;
  }
): Promise<string> {
  const linkId = uuidv4();
  await tenantTable(db, tenantId, 'project_ticket_links').insert({
    tenant: tenantId,
    link_id: linkId,
    project_id: params.projectId,
    phase_id: params.phaseId,
    task_id: params.taskId,
    ticket_id: params.ticketId,
    created_at: new Date().toISOString(),
    ...(params.billUnderProject === undefined ? {} : { bill_under_project: params.billUnderProject }),
  });
  return linkId;
}

async function createTimeEntryForProjectTask(
  db: Knex,
  tenantId: string,
  taskId: string,
  userId: string
): Promise<void> {
  const now = new Date();
  const columns = await getTableColumns(db, 'time_entries');
  const startedAt = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
  const row: Record<string, unknown> = {
    tenant: tenantId,
    entry_id: uuidv4(),
    user_id: userId,
    start_time: startedAt,
    end_time: now.toISOString(),
    work_item_id: taskId,
    work_item_type: 'project_task',
    notes: 'delete guard time entry',
  };
  if (columns.has('work_date')) row.work_date = now.toISOString().slice(0, 10);
  if (columns.has('duration')) row.duration = 60;
  if (columns.has('billable_duration')) row.billable_duration = 60;
  if (columns.has('approval_status')) row.approval_status = 'DRAFT';
  if (columns.has('is_billable')) row.is_billable = true;
  if (columns.has('work_timezone')) row.work_timezone = 'UTC';
  if (columns.has('duration_seconds')) row.duration_seconds = 3600;
  if (columns.has('created_at')) row.created_at = now.toISOString();
  if (columns.has('updated_at')) row.updated_at = now.toISOString();
  await tenantTable(db, tenantId, 'time_entries').insert(row);
}

async function createTagMapping(
  db: Knex,
  tenantId: string,
  taggedType: 'project' | 'project_task',
  taggedId: string,
  tagText: string
): Promise<void> {
  const tagId = uuidv4();
  await tenantTable(db, tenantId, 'tag_definitions').insert({
    tenant: tenantId,
    tag_id: tagId,
    tag_text: tagText,
    tagged_type: taggedType,
    background_color: '#EEEEEE',
    text_color: '#111111',
    created_at: new Date().toISOString(),
  });
  await tenantTable(db, tenantId, 'tag_mappings').insert({
    tenant: tenantId,
    mapping_id: uuidv4(),
    tag_id: tagId,
    tagged_id: taggedId,
    tagged_type: taggedType,
    created_at: new Date().toISOString(),
  });
}

async function createTicket(
  db: Knex,
  tenantId: string,
  actorUserId: string,
  options: { clientId?: string; boardId?: string } = {}
): Promise<string> {
  const ticketId = uuidv4();
  const nowIso = new Date().toISOString();
  const columns = await getTableColumns(db, 'tickets');
  const row: Record<string, unknown> = {
    tenant: tenantId,
    ticket_id: ticketId,
  };

  if (columns.has('created_at')) row.created_at = nowIso;
  if (columns.has('updated_at')) row.updated_at = nowIso;
  if (options.boardId) row.board_id = options.boardId;
  if (columns.has('ticket_number')) row.ticket_number = `T-${ticketId.slice(0, 8)}`;
  if (columns.has('title')) row.title = 'Workflow move task test ticket';
  if (columns.has('description')) row.description = 'Test ticket for project_ticket_links update validation';
  if (columns.has('client_id')) row.client_id = options.clientId ?? null;
  if (columns.has('company_id')) row.company_id = options.clientId ?? null;
  if (columns.has('entered_by')) row.entered_by = actorUserId;
  if (columns.has('opened_by')) row.opened_by = actorUserId;
  if (columns.has('updated_by')) row.updated_by = actorUserId;
  if (columns.has('category')) row.category = 'Incident';
  if (columns.has('urgency')) row.urgency = 'medium';
  if (columns.has('impact')) row.impact = 'medium';
  if (columns.has('is_closed')) row.is_closed = false;
  if (columns.has('is_inactive')) row.is_inactive = false;

  await tenantTable(db, tenantId, 'tickets').insert(row);
  return ticketId;
}

describe('project business operation db actions', () => {
  let db: Knex;

  beforeAll(async () => {
    db = await createTestDbConnection();
    runtimeState.db = db;

    const registry = getActionRegistryV2();
    if (!registry.get('projects.search_tasks', 1)) {
      registerProjectActions();
    }
  }, 360000);

  afterAll(async () => {
    runtimeState.db = null;
    if (db) {
      await db.destroy();
    }
  });

  beforeEach(async () => {
    runtimeState.deniedPermissions.clear();
    runtimeState.useRealPermissions = false;
    runtimeState.tenantId = await createTenant(db, 'Project Test Tenant');
    runtimeState.actorUserId = await createUser(db, runtimeState.tenantId, { email: `actor-${Date.now()}@example.com` });
  });

  it('T002: projects.find/search return tenant-scoped results with not-found and pagination metadata', async () => {
    const tenantA = runtimeState.tenantId;
    const tenantB = await createTenant(db, 'Other Project Tenant');
    const tenantBActor = await createUser(db, tenantB, { email: 'tenant-b-actor@example.com' });

    const entityA = await createClientOrCompany(db, tenantA);
    const entityB = await createClientOrCompany(db, tenantB);

    const projectA1 = await createProject(db, tenantA, {
      name: 'Alpha Migration',
      clientOrCompanyId: entityA.clientId,
      assignedTo: runtimeState.actorUserId,
      description: 'Primary alpha project',
      wbsCode: '1',
    });

    await createProject(db, tenantA, {
      name: 'Alpha Follow-up',
      clientOrCompanyId: entityA.clientId,
      description: 'Secondary alpha project',
      wbsCode: '2',
    });

    await createProject(db, tenantB, {
      name: 'Alpha Hidden',
      clientOrCompanyId: entityB.clientId,
      description: 'Should never appear for tenant A',
      wbsCode: '1',
      createdByUserId: tenantBActor,
    });

    const findResult = await invokeAction('projects.find', { project_id: projectA1 });
    expect(findResult.project.project_id).toBe(projectA1);
    expect(findResult.project.project_name).toBe('Alpha Migration');

    const findByName = await invokeAction('projects.find', { name: 'alpha migration' });
    expect(findByName.project.project_id).toBe(projectA1);

    const notFoundResult = await invokeAction('projects.find', { name: 'does-not-exist' });
    expect(notFoundResult.project).toBeNull();

    await expect(invokeAction('projects.find', { name: 'does-not-exist', on_not_found: 'error' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    const searchPage1 = await invokeAction('projects.search', {
      query: 'Alpha',
      page: 1,
      page_size: 1,
    });

    expect(searchPage1.total).toBe(2);
    expect(searchPage1.projects).toHaveLength(1);
    expect(searchPage1.first_project.project_name).toMatch(/Alpha/);

    const searchPage2 = await invokeAction('projects.search', {
      query: 'Alpha',
      page: 2,
      page_size: 1,
    });

    expect(searchPage2.total).toBe(2);
    expect(searchPage2.projects).toHaveLength(1);
    expect(searchPage2.projects[0].project_id).not.toBe(searchPage1.projects[0].project_id);
  });

  it('T003: projects.find_phase/search_phases enforce project scope, deterministic ordering, and not-found mode', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Phase Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '9',
    });

    const phaseA = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Planning',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const phaseB = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Execution',
      orderNumber: 2,
      orderKey: 'a1',
    });

    const findById = await invokeAction('projects.find_phase', { phase_id: phaseA });
    expect(findById.phase.phase_id).toBe(phaseA);

    const findByName = await invokeAction('projects.find_phase', {
      project_id: projectId,
      name: 'execution',
    });
    expect(findByName.phase.phase_id).toBe(phaseB);

    await expect(invokeAction('projects.find_phase', {
      project_id: projectId,
      name: 'missing',
      on_not_found: 'error',
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const searchResult = await invokeAction('projects.search_phases', {
      project_id: projectId,
      page: 1,
      page_size: 10,
    });

    expect(searchResult.total).toBe(2);
    expect(searchResult.first_phase.phase_id).toBe(phaseA);
    expect(searchResult.phases.map((phase: any) => phase.phase_id)).toEqual([phaseA, phaseB]);
  });

  it('T004: projects.find_task/search_tasks support project/phase/status/assignee filters and pagination metadata', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Task Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '10',
    });

    const phaseA = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Build',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const phaseB = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Deploy',
      orderNumber: 2,
      orderKey: 'a1',
    });

    const assigneeA = await createUser(db, runtimeState.tenantId, { email: 'assignee-a@example.com' });
    const assigneeB = await createUser(db, runtimeState.tenantId, { email: 'assignee-b@example.com' });

    const statusA = await ensureStatusId(db, runtimeState.tenantId, 'project_task', 'To Do', runtimeState.actorUserId);
    const statusB = await ensureStatusId(db, runtimeState.tenantId, 'project_task', 'In Progress', runtimeState.actorUserId);

    const taskA = await createTask(db, runtimeState.tenantId, phaseA, projectId, {
      taskName: 'Build API endpoint',
      assignedTo: assigneeA,
      statusId: statusA,
      orderKey: 'a0',
    });

    await createTask(db, runtimeState.tenantId, phaseB, projectId, {
      taskName: 'Deploy API endpoint',
      assignedTo: assigneeB,
      statusId: statusB,
      orderKey: 'a1',
    });

    const findResult = await invokeAction('projects.find_task', {
      project_id: projectId,
      phase_id: phaseA,
      name: 'build api endpoint',
    });
    expect(findResult.task.task_id).toBe(taskA);
    expect(findResult.task.phase_id).toBe(phaseA);

    const searchByQuery = await invokeAction('projects.search_tasks', {
      query: 'API endpoint',
      page: 1,
      page_size: 1,
    });
    expect(searchByQuery.total).toBe(2);
    expect(searchByQuery.tasks).toHaveLength(1);
    expect(searchByQuery.first_task.task_name).toContain('API endpoint');

    const byFilters = await invokeAction('projects.search_tasks', {
      filters: {
        project_id: projectId,
        phase_id: phaseA,
        assigned_to: assigneeA,
        status_id: statusA,
      },
      page: 1,
      page_size: 10,
    });

    expect(byFilters.total).toBe(1);
    expect(byFilters.first_task.task_id).toBe(taskA);
    expect(byFilters.tasks[0].assigned_to).toBe(assigneeA);
  });

  it('T006: projects.update/update_phase/update_task apply name+description changes and write workflow audits', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Initial Project Name',
      clientOrCompanyId: entity.clientId,
      description: 'Initial description',
      wbsCode: '20',
    });
    const phaseId = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Initial Phase Name',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const taskId = await createTask(db, runtimeState.tenantId, phaseId, projectId, {
      taskName: 'Initial Task Name',
    });

    const updatedProject = await invokeAction('projects.update', {
      project_id: projectId,
      patch: { project_name: 'Updated Project Name', description: 'Updated project description' },
    });
    expect(updatedProject.no_op).toBe(false);
    expect(updatedProject.changed_fields).toEqual(expect.arrayContaining(['project_name', 'description']));
    expect(updatedProject.project.project_name).toBe('Updated Project Name');
    expect(updatedProject.project.description).toBe('Updated project description');

    const updatedPhase = await invokeAction('projects.update_phase', {
      phase_id: phaseId,
      patch: { phase_name: 'Updated Phase Name', description: 'Updated phase description' },
    });
    expect(updatedPhase.no_op).toBe(false);
    expect(updatedPhase.changed_fields).toEqual(expect.arrayContaining(['phase_name', 'description']));
    expect(updatedPhase.phase.phase_name).toBe('Updated Phase Name');

    const updatedTask = await invokeAction('projects.update_task', {
      task_id: taskId,
      patch: { task_name: 'Updated Task Name', description: 'Updated task description' },
    });
    expect(updatedTask.no_op).toBe(false);
    expect(updatedTask.changed_fields).toEqual(expect.arrayContaining(['task_name', 'description']));
    expect(updatedTask.task.task_name).toBe('Updated Task Name');
    expect(updatedTask.task.description).toBe('Updated task description');

    const audits = await tenantTable(db, runtimeState.tenantId, 'audit_logs')
      .where({ tenant: runtimeState.tenantId, user_id: runtimeState.actorUserId, table_name: 'workflow_runs' })
      .whereIn('operation', [
        'workflow_action:projects.update',
        'workflow_action:projects.update_phase',
        'workflow_action:projects.update_task',
      ])
      .select('operation');

    const operations = audits.map((audit: { operation: string }) => audit.operation);
    expect(operations).toEqual(expect.arrayContaining([
      'workflow_action:projects.update',
      'workflow_action:projects.update_phase',
      'workflow_action:projects.update_task',
    ]));
  });

  it('T007: update actions reject empty patches, missing targets, and permission-denied updates without mutation', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Validation Project',
      clientOrCompanyId: entity.clientId,
      description: 'Validation project description',
      wbsCode: '21',
    });
    const phaseId = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Validation Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const taskId = await createTask(db, runtimeState.tenantId, phaseId, projectId, {
      taskName: 'Validation Task',
    });

    const updateProjectAction = getAction('projects.update');
    const updatePhaseAction = getAction('projects.update_phase');
    const updateTaskAction = getAction('projects.update_task');

    expect(() => updateProjectAction.inputSchema.parse({ project_id: projectId, patch: {} })).toThrow();
    expect(() => updatePhaseAction.inputSchema.parse({ phase_id: phaseId, patch: {} })).toThrow();
    expect(() => updateTaskAction.inputSchema.parse({ task_id: taskId, patch: {} })).toThrow();

    await expect(invokeAction('projects.update', {
      project_id: uuidv4(),
      patch: { project_name: 'Nope' },
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(invokeAction('projects.update_phase', {
      phase_id: uuidv4(),
      patch: { phase_name: 'Nope' },
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(invokeAction('projects.update_task', {
      task_id: uuidv4(),
      patch: { task_name: 'Nope' },
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    runtimeState.deniedPermissions.add('project:update');
    await expect(invokeAction('projects.update', {
      project_id: projectId,
      patch: { project_name: 'Denied Name' },
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    runtimeState.deniedPermissions.clear();

    const projectAfterDenied = await tenantTable(db, runtimeState.tenantId, 'projects')
      .where({ tenant: runtimeState.tenantId, project_id: projectId })
      .first('project_name');
    expect(projectAfterDenied?.project_name).toBe('Validation Project');
  });

  it('T008: projects.move_task same-project move remaps status mapping, updates WBS/order metadata, and audits', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Move Same Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '30',
    });
    const phaseSource = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Source Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const phaseTarget = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Target Phase',
      orderNumber: 2,
      orderKey: 'a1',
    });

    const sourceStatusId = await ensureStatusId(db, runtimeState.tenantId, 'project_task', 'Source To Do', runtimeState.actorUserId);
    const targetStatusId = await ensureStatusId(db, runtimeState.tenantId, 'project_task', 'Target In Progress', runtimeState.actorUserId);
    const sourceMapping = await createProjectStatusMapping(db, runtimeState.tenantId, projectId, {
      statusId: sourceStatusId,
      customName: 'Source Mapping',
      displayOrder: 2,
    });
    const targetMapping = await createProjectStatusMapping(db, runtimeState.tenantId, projectId, {
      statusId: targetStatusId,
      customName: 'Target Mapping',
      displayOrder: 1,
    });

    const taskId = await createTask(db, runtimeState.tenantId, phaseSource, projectId, {
      taskName: 'Move Same Task',
      statusId: sourceStatusId,
      projectStatusMappingId: sourceMapping,
      orderKey: 'a0',
    });

    const beforeTask = await tenantTable(db, runtimeState.tenantId, 'project_tasks')
      .where({ tenant: runtimeState.tenantId, task_id: taskId })
      .first('wbs_code', 'order_key', 'phase_id');

    const moved = await invokeAction('projects.move_task', {
      task_id: taskId,
      target_phase_id: phaseTarget,
    });

    expect(moved.previous_phase_id).toBe(phaseSource);
    expect(moved.current_phase_id).toBe(phaseTarget);
    expect(moved.current_project_id).toBe(projectId);
    expect(moved.current_project_status_mapping_id).toBeTruthy();
    expect(moved.current_status_id).toBeTruthy();
    expect(moved.wbs_code).not.toBe(beforeTask?.wbs_code ?? null);
    expect(moved.order_key).toBeTruthy();

    const persistedMoved = await tenantTable(db, runtimeState.tenantId, 'project_tasks')
      .where({ tenant: runtimeState.tenantId, task_id: taskId })
      .first('order_key', 'phase_id');
    expect(persistedMoved?.order_key).toBe(moved.order_key);
    expect(persistedMoved?.phase_id).toBe(phaseTarget);

    const audit = await tenantTable(db, runtimeState.tenantId, 'audit_logs')
      .where({ tenant: runtimeState.tenantId, operation: 'workflow_action:projects.move_task' })
      .orderBy('timestamp', 'desc')
      .first('details');
    expect(audit).toBeDefined();
  });

  it('T009: projects.move_task cross-project move remaps status mapping and updates project_ticket_links context', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const sourceProjectId = await createProject(db, runtimeState.tenantId, {
      name: 'Source Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '31',
    });
    const targetProjectId = await createProject(db, runtimeState.tenantId, {
      name: 'Target Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '32',
    });

    const sourcePhase = await createPhase(db, runtimeState.tenantId, sourceProjectId, {
      name: 'Source Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const targetPhase = await createPhase(db, runtimeState.tenantId, targetProjectId, {
      name: 'Target Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });

    const sourceStatusId = await ensureStatusId(db, runtimeState.tenantId, 'project_task', 'Source Status', runtimeState.actorUserId);
    const targetStatusId = await ensureStatusId(db, runtimeState.tenantId, 'project_task', 'Target Status', runtimeState.actorUserId);

    await createProjectStatusMapping(db, runtimeState.tenantId, sourceProjectId, {
      statusId: sourceStatusId,
      customName: 'Source Map',
      displayOrder: 1,
    });
    const targetMapping = await createProjectStatusMapping(db, runtimeState.tenantId, targetProjectId, {
      statusId: targetStatusId,
      customName: 'Target Map',
      displayOrder: 1,
    });

    const taskId = await createTask(db, runtimeState.tenantId, sourcePhase, sourceProjectId, {
      taskName: 'Cross Project Task',
      statusId: sourceStatusId,
      orderKey: 'a0',
    });

    const linkId = uuidv4();
    const ticketId = await createTicket(db, runtimeState.tenantId, runtimeState.actorUserId, {
      clientId: entity.clientId,
    });
    await tenantTable(db, runtimeState.tenantId, 'project_ticket_links').insert({
      tenant: runtimeState.tenantId,
      link_id: linkId,
      project_id: sourceProjectId,
      phase_id: sourcePhase,
      task_id: taskId,
      ticket_id: ticketId,
      created_at: new Date().toISOString(),
    });

    const moved = await invokeAction('projects.move_task', {
      task_id: taskId,
      target_phase_id: targetPhase,
      target_project_id: targetProjectId,
    });

    expect(moved.current_project_id).toBe(targetProjectId);
    expect(moved.current_phase_id).toBe(targetPhase);
    expect(moved.current_project_status_mapping_id).toBe(targetMapping);

    const updatedLink = await tenantTable(db, runtimeState.tenantId, 'project_ticket_links')
      .where({ tenant: runtimeState.tenantId, link_id: linkId })
      .first('project_id', 'phase_id');
    expect(updatedLink?.project_id).toBe(targetProjectId);
    expect(updatedLink?.phase_id).toBe(targetPhase);
  });

  it('T010: projects.move_task rejects missing task, missing phase, and invalid explicit status mapping', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Move Validation Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '33',
    });
    const phaseId = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Validation Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const taskId = await createTask(db, runtimeState.tenantId, phaseId, projectId, {
      taskName: 'Validation Move Task',
    });

    await expect(invokeAction('projects.move_task', {
      task_id: uuidv4(),
      target_phase_id: phaseId,
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(invokeAction('projects.move_task', {
      task_id: taskId,
      target_phase_id: uuidv4(),
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(invokeAction('projects.move_task', {
      task_id: taskId,
      target_phase_id: phaseId,
      target_project_status_mapping_id: uuidv4(),
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('T011: projects.assign_task updates primary+additional assignment, reconciles task resources, and audits', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Assign Task Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '40',
    });
    const phaseId = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Assignment Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const initialPrimary = await createUser(db, runtimeState.tenantId, { email: 'assign-initial-primary@example.com' });
    const initialAdditional = await createUser(db, runtimeState.tenantId, { email: 'assign-initial-additional@example.com' });
    const nextPrimary = await createUser(db, runtimeState.tenantId, { email: 'assign-next-primary@example.com' });
    const nextAdditionalA = await createUser(db, runtimeState.tenantId, { email: 'assign-next-additional-a@example.com' });
    const nextAdditionalB = await createUser(db, runtimeState.tenantId, { email: 'assign-next-additional-b@example.com' });

    const taskId = await createTask(db, runtimeState.tenantId, phaseId, projectId, {
      taskName: 'Assignment Task',
      assignedTo: initialPrimary,
    });
    await addTaskResource(db, runtimeState.tenantId, taskId, initialPrimary, initialAdditional);

    const result = await invokeAction('projects.assign_task', {
      task_id: taskId,
      primary_user_id: nextPrimary,
      additional_user_ids: [nextAdditionalA, nextAdditionalB, nextAdditionalA],
      reason: 'Reassigning to project pod',
    });

    expect(result.task_id).toBe(taskId);
    expect(result.assigned_to).toBe(nextPrimary);
    expect(result.additional_user_ids).toEqual([nextAdditionalA, nextAdditionalB].sort());
    expect(result.no_op).toBe(false);

    const updatedTask = await tenantTable(db, runtimeState.tenantId, 'project_tasks')
      .where({ tenant: runtimeState.tenantId, task_id: taskId })
      .first('assigned_to');
    expect(updatedTask?.assigned_to).toBe(nextPrimary);

    const resources = await tenantTable(db, runtimeState.tenantId, 'task_resources')
      .where({ tenant: runtimeState.tenantId, task_id: taskId })
      .orderBy('additional_user_id', 'asc')
      .select('assigned_to', 'additional_user_id', 'role');
    expect(resources).toHaveLength(2);
    expect(resources.map((row: { additional_user_id: string }) => row.additional_user_id)).toEqual([nextAdditionalA, nextAdditionalB].sort());
    expect(resources.every((row: { assigned_to: string }) => row.assigned_to === nextPrimary)).toBe(true);

    const audit = await tenantTable(db, runtimeState.tenantId, 'audit_logs')
      .where({ tenant: runtimeState.tenantId, operation: 'workflow_action:projects.assign_task' })
      .orderBy('timestamp', 'desc')
      .first('details');
    expect(audit).toBeDefined();
  });

  it('T012: projects.assign_task returns no-op when requested assignment already matches', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Assign No-op Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '41',
    });
    const phaseId = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'No-op Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const primary = await createUser(db, runtimeState.tenantId, { email: 'assign-noop-primary@example.com' });
    const additionalA = await createUser(db, runtimeState.tenantId, { email: 'assign-noop-additional-a@example.com' });
    const additionalB = await createUser(db, runtimeState.tenantId, { email: 'assign-noop-additional-b@example.com' });

    const taskId = await createTask(db, runtimeState.tenantId, phaseId, projectId, {
      taskName: 'No-op Assignment Task',
      assignedTo: primary,
    });
    await addTaskResource(db, runtimeState.tenantId, taskId, primary, additionalA);
    await addTaskResource(db, runtimeState.tenantId, taskId, primary, additionalB);

    const beforeTask = await tenantTable(db, runtimeState.tenantId, 'project_tasks')
      .where({ tenant: runtimeState.tenantId, task_id: taskId })
      .first('updated_at');

    const result = await invokeAction('projects.assign_task', {
      task_id: taskId,
      primary_user_id: primary,
      additional_user_ids: [additionalB, additionalA],
      no_op_if_already_assigned: true,
    });

    expect(result.no_op).toBe(true);
    expect(result.assigned_to).toBe(primary);
    expect([...result.additional_user_ids].sort()).toEqual([additionalA, additionalB].sort());

    const afterTask = await tenantTable(db, runtimeState.tenantId, 'project_tasks')
      .where({ tenant: runtimeState.tenantId, task_id: taskId })
      .first('updated_at');
    expect(String(afterTask?.updated_at)).toBe(String(beforeTask?.updated_at));
  });

  it('T013: projects.assign_task rejects inactive/missing users and leaves assignment unchanged', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Assign Validation Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '42',
    });
    const phaseId = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Validation Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const primary = await createUser(db, runtimeState.tenantId, { email: 'assign-validation-primary@example.com' });
    const additional = await createUser(db, runtimeState.tenantId, { email: 'assign-validation-additional@example.com' });
    const inactive = await createUser(db, runtimeState.tenantId, {
      email: 'assign-validation-inactive@example.com',
      is_inactive: true,
    });

    const taskId = await createTask(db, runtimeState.tenantId, phaseId, projectId, {
      taskName: 'Validation Assignment Task',
      assignedTo: primary,
    });
    await addTaskResource(db, runtimeState.tenantId, taskId, primary, additional);

    await expect(invokeAction('projects.assign_task', {
      task_id: taskId,
      primary_user_id: inactive,
      additional_user_ids: [],
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(invokeAction('projects.assign_task', {
      task_id: taskId,
      primary_user_id: primary,
      additional_user_ids: [uuidv4()],
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const taskAfter = await tenantTable(db, runtimeState.tenantId, 'project_tasks')
      .where({ tenant: runtimeState.tenantId, task_id: taskId })
      .first('assigned_to');
    expect(taskAfter?.assigned_to).toBe(primary);

    const resourcesAfter = await tenantTable(db, runtimeState.tenantId, 'task_resources')
      .where({ tenant: runtimeState.tenantId, task_id: taskId })
      .select('additional_user_id');
    expect(resourcesAfter.map((row: { additional_user_id: string }) => row.additional_user_id)).toEqual([additional]);
  });

  it('T014: projects.duplicate_task copies core fields, resets actual_hours, and returns target metadata', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const sourceProjectId = await createProject(db, runtimeState.tenantId, {
      name: 'Duplicate Source Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '50',
    });
    const targetProjectId = await createProject(db, runtimeState.tenantId, {
      name: 'Duplicate Target Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '51',
    });
    const sourcePhaseId = await createPhase(db, runtimeState.tenantId, sourceProjectId, {
      name: 'Source Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const targetPhaseId = await createPhase(db, runtimeState.tenantId, targetProjectId, {
      name: 'Target Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });

    const sourceStatusId = await ensureStatusId(db, runtimeState.tenantId, 'project_task', 'Duplicate Source Status', runtimeState.actorUserId);
    await createProjectStatusMapping(db, runtimeState.tenantId, sourceProjectId, {
      statusId: sourceStatusId,
      customName: 'Source Mapping',
      displayOrder: 1,
    });
    const targetStatusId = await ensureStatusId(db, runtimeState.tenantId, 'project_task', 'Duplicate Target Status', runtimeState.actorUserId);
    const targetMappingId = await createProjectStatusMapping(db, runtimeState.tenantId, targetProjectId, {
      statusId: targetStatusId,
      customName: 'Target Mapping',
      displayOrder: 1,
    });

    const assignee = await createUser(db, runtimeState.tenantId, { email: 'duplicate-core-primary@example.com' });
    const sourceTaskId = await createTask(db, runtimeState.tenantId, sourcePhaseId, sourceProjectId, {
      taskName: 'Duplicate Me',
      assignedTo: assignee,
      statusId: sourceStatusId,
    });

    const taskColumns = await getTableColumns(db, 'project_tasks');
    const sourcePatch: Record<string, unknown> = { description: 'Duplicate core description' };
    if (taskColumns.has('estimated_hours')) sourcePatch.estimated_hours = 12;
    if (taskColumns.has('actual_hours')) sourcePatch.actual_hours = 7;
    await tenantTable(db, runtimeState.tenantId, 'project_tasks')
      .where({ tenant: runtimeState.tenantId, task_id: sourceTaskId })
      .update(sourcePatch);

    const result = await invokeAction('projects.duplicate_task', {
      source_task_id: sourceTaskId,
      target_phase_id: targetPhaseId,
      target_project_status_mapping_id: targetMappingId,
      copy_primary_assignee: false,
      copy_checklist: false,
      copy_additional_assignees: false,
      copy_ticket_links: false,
    });

    expect(result.source_task_id).toBe(sourceTaskId);
    expect(result.target_project_id).toBe(targetProjectId);
    expect(result.target_phase_id).toBe(targetPhaseId);
    expect(result.target_project_status_mapping_id).toBe(targetMappingId);
    if (taskColumns.has('status_id')) {
      expect(result.target_status_id).toBe(targetStatusId);
    }

    const duplicatedTask = await tenantTable(db, runtimeState.tenantId, 'project_tasks')
      .where({ tenant: runtimeState.tenantId, task_id: result.task_id })
      .first();
    expect(duplicatedTask).toBeDefined();
    expect(duplicatedTask.task_name).toBe('Duplicate Me (Copy)');
    expect(duplicatedTask.phase_id).toBe(targetPhaseId);
    expect(duplicatedTask.description).toBe('Duplicate core description');
    if (taskColumns.has('estimated_hours')) expect(Number(duplicatedTask.estimated_hours ?? 0)).toBe(12);
    if (taskColumns.has('actual_hours')) expect(Number(duplicatedTask.actual_hours ?? 0)).toBe(0);
    expect(duplicatedTask.assigned_to).toBeNull();
  });

  it('T015: projects.duplicate_task optionally copies checklist, additional assignees, primary assignee, and ticket links', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const sourceProjectId = await createProject(db, runtimeState.tenantId, {
      name: 'Duplicate Relations Source',
      clientOrCompanyId: entity.clientId,
      wbsCode: '52',
    });
    const targetProjectId = await createProject(db, runtimeState.tenantId, {
      name: 'Duplicate Relations Target',
      clientOrCompanyId: entity.clientId,
      wbsCode: '53',
    });
    const sourcePhaseId = await createPhase(db, runtimeState.tenantId, sourceProjectId, {
      name: 'Source Relations Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const targetPhaseId = await createPhase(db, runtimeState.tenantId, targetProjectId, {
      name: 'Target Relations Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });

    const sourceStatusId = await ensureStatusId(db, runtimeState.tenantId, 'project_task', 'Relations Source Status', runtimeState.actorUserId);
    await createProjectStatusMapping(db, runtimeState.tenantId, sourceProjectId, {
      statusId: sourceStatusId,
      customName: 'Relations Source Mapping',
      displayOrder: 1,
    });
    const targetStatusId = await ensureStatusId(db, runtimeState.tenantId, 'project_task', 'Relations Target Status', runtimeState.actorUserId);
    await createProjectStatusMapping(db, runtimeState.tenantId, targetProjectId, {
      statusId: targetStatusId,
      customName: 'Relations Target Mapping',
      displayOrder: 1,
    });

    const primary = await createUser(db, runtimeState.tenantId, { email: 'duplicate-relations-primary@example.com' });
    const additionalA = await createUser(db, runtimeState.tenantId, { email: 'duplicate-relations-additional-a@example.com' });
    const additionalB = await createUser(db, runtimeState.tenantId, { email: 'duplicate-relations-additional-b@example.com' });
    const sourceTaskId = await createTask(db, runtimeState.tenantId, sourcePhaseId, sourceProjectId, {
      taskName: 'Duplicate Relations Task',
      assignedTo: primary,
      statusId: sourceStatusId,
    });
    await addTaskResource(db, runtimeState.tenantId, sourceTaskId, primary, additionalA);
    await addTaskResource(db, runtimeState.tenantId, sourceTaskId, primary, additionalB);
    await createChecklistItem(db, runtimeState.tenantId, sourceTaskId, 'Checklist A', { orderNumber: 1 });
    await createChecklistItem(db, runtimeState.tenantId, sourceTaskId, 'Checklist B', { orderNumber: 2 });

    const ticketA = await createTicket(db, runtimeState.tenantId, runtimeState.actorUserId, {
      clientId: entity.clientId,
    });
    const ticketB = await createTicket(db, runtimeState.tenantId, runtimeState.actorUserId, {
      clientId: entity.clientId,
    });
    await createProjectTicketLink(db, runtimeState.tenantId, {
      projectId: sourceProjectId,
      phaseId: sourcePhaseId,
      taskId: sourceTaskId,
      ticketId: ticketA,
    });
    // Opted out of project billing, so the copy must stay opted out: the copy
    // spreads select('*'), and narrowing that would silently reset this link to
    // the column default and start billing the ticket's time as project time.
    await createProjectTicketLink(db, runtimeState.tenantId, {
      projectId: sourceProjectId,
      phaseId: sourcePhaseId,
      taskId: sourceTaskId,
      ticketId: ticketB,
      billUnderProject: false,
    });

    const result = await invokeAction('projects.duplicate_task', {
      source_task_id: sourceTaskId,
      target_phase_id: targetPhaseId,
      copy_primary_assignee: true,
      copy_additional_assignees: true,
      copy_checklist: true,
      copy_ticket_links: true,
    });

    expect(result.copied_checklist_count).toBe(2);
    expect(result.copied_additional_assignee_count).toBe(2);
    expect(result.copied_ticket_link_count).toBe(2);

    const duplicatedTask = await tenantTable(db, runtimeState.tenantId, 'project_tasks')
      .where({ tenant: runtimeState.tenantId, task_id: result.task_id })
      .first('assigned_to');
    expect(duplicatedTask?.assigned_to).toBe(primary);

    const hasChecklist = await tableExists(db, 'task_checklist_items');
    if (hasChecklist) {
      const duplicatedChecklist = await tenantTable(db, runtimeState.tenantId, 'task_checklist_items')
        .where({ tenant: runtimeState.tenantId, task_id: result.task_id })
        .select('item_name');
      expect(duplicatedChecklist).toHaveLength(2);
    }

    const hasTaskResources = await tableExists(db, 'task_resources');
    if (hasTaskResources) {
      const duplicatedResources = await tenantTable(db, runtimeState.tenantId, 'task_resources')
        .where({ tenant: runtimeState.tenantId, task_id: result.task_id })
        .orderBy('additional_user_id', 'asc')
        .select('additional_user_id');
      expect(duplicatedResources.map((row: { additional_user_id: string }) => row.additional_user_id)).toEqual([additionalA, additionalB].sort());
    }

    const duplicatedLinks = await tenantTable(db, runtimeState.tenantId, 'project_ticket_links')
      .where({ tenant: runtimeState.tenantId, task_id: result.task_id })
      .orderBy('ticket_id', 'asc')
      .select('project_id', 'phase_id', 'ticket_id', 'bill_under_project');
    expect(duplicatedLinks).toHaveLength(2);
    expect(duplicatedLinks.every((row: { project_id: string; phase_id: string }) => row.project_id === targetProjectId && row.phase_id === targetPhaseId)).toBe(true);
    const billingByTicket = new Map(
      duplicatedLinks.map((row: { ticket_id: string; bill_under_project: boolean }) => [row.ticket_id, row.bill_under_project])
    );
    expect(billingByTicket.get(ticketA)).toBe(true);
    expect(billingByTicket.get(ticketB)).toBe(false);
  });

  it('T016: projects.delete_task deletes task after cleaning ticket links and checklist items', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Delete Task Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '60',
    });
    const phaseId = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Delete Task Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const taskId = await createTask(db, runtimeState.tenantId, phaseId, projectId, {
      taskName: 'Delete Task Target',
    });
    await createChecklistItem(db, runtimeState.tenantId, taskId, 'Delete Checklist');
    const ticketId = await createTicket(db, runtimeState.tenantId, runtimeState.actorUserId, {
      clientId: entity.clientId,
    });
    await createProjectTicketLink(db, runtimeState.tenantId, {
      projectId,
      phaseId,
      taskId,
      ticketId,
    });

    const result = await invokeAction('projects.delete_task', { task_id: taskId });
    expect(result.deleted).toBe(true);
    expect(result.deleted_ticket_link_count).toBeGreaterThanOrEqual(1);
    expect(result.deleted_checklist_item_count).toBeGreaterThanOrEqual(1);

    const deletedTask = await tenantTable(db, runtimeState.tenantId, 'project_tasks')
      .where({ tenant: runtimeState.tenantId, task_id: taskId })
      .first();
    expect(deletedTask).toBeUndefined();
    const remainingChecklist = await tenantTable(db, runtimeState.tenantId, 'task_checklist_items')
      .where({ tenant: runtimeState.tenantId, task_id: taskId });
    expect(remainingChecklist).toHaveLength(0);
    const remainingLinks = await tenantTable(db, runtimeState.tenantId, 'project_ticket_links')
      .where({ tenant: runtimeState.tenantId, task_id: taskId });
    expect(remainingLinks).toHaveLength(0);
  });

  it('T017: projects.delete_task refuses deletion when project_task time entries exist', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Delete Guard Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '61',
    });
    const phaseId = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Delete Guard Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const taskId = await createTask(db, runtimeState.tenantId, phaseId, projectId, {
      taskName: 'Delete Guard Task',
    });
    await createChecklistItem(db, runtimeState.tenantId, taskId, 'Guard Checklist');
    const ticketId = await createTicket(db, runtimeState.tenantId, runtimeState.actorUserId, {
      clientId: entity.clientId,
    });
    await createProjectTicketLink(db, runtimeState.tenantId, {
      projectId,
      phaseId,
      taskId,
      ticketId,
    });
    await createTimeEntryForProjectTask(db, runtimeState.tenantId, taskId, runtimeState.actorUserId);

    await expect(invokeAction('projects.delete_task', { task_id: taskId })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });

    const taskAfter = await tenantTable(db, runtimeState.tenantId, 'project_tasks')
      .where({ tenant: runtimeState.tenantId, task_id: taskId })
      .first();
    expect(taskAfter).toBeDefined();
    const checklistAfter = await tenantTable(db, runtimeState.tenantId, 'task_checklist_items')
      .where({ tenant: runtimeState.tenantId, task_id: taskId });
    expect(checklistAfter.length).toBeGreaterThan(0);
    const linksAfter = await tenantTable(db, runtimeState.tenantId, 'project_ticket_links')
      .where({ tenant: runtimeState.tenantId, task_id: taskId });
    expect(linksAfter.length).toBeGreaterThan(0);
  });

  it('T018: projects.delete_phase/projects.delete cover phase deletion and project cleanup validation paths', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);

    const phaseProjectId = await createProject(db, runtimeState.tenantId, {
      name: 'Delete Phase Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '62',
    });
    const phaseDeleteId = await createPhase(db, runtimeState.tenantId, phaseProjectId, {
      name: 'Delete Me Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const phaseDeleteResult = await invokeAction('projects.delete_phase', { phase_id: phaseDeleteId });
    expect(phaseDeleteResult.deleted).toBe(true);
    const phaseAfter = await tenantTable(db, runtimeState.tenantId, 'project_phases')
      .where({ tenant: runtimeState.tenantId, phase_id: phaseDeleteId })
      .first();
    expect(phaseAfter).toBeUndefined();

    const deletableProjectId = await createProject(db, runtimeState.tenantId, {
      name: 'Delete Project Success',
      clientOrCompanyId: entity.clientId,
      wbsCode: '63',
    });
    const deletablePhaseId = await createPhase(db, runtimeState.tenantId, deletableProjectId, {
      name: 'Delete Project Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const deletableTaskId = await createTask(db, runtimeState.tenantId, deletablePhaseId, deletableProjectId, {
      taskName: 'Delete Project Task',
    });
    const deletableTicketId = await createTicket(db, runtimeState.tenantId, runtimeState.actorUserId, {
      clientId: entity.clientId,
    });
    await createTagMapping(db, runtimeState.tenantId, 'project', deletableProjectId, 'delete-project-tag');
    await createTagMapping(db, runtimeState.tenantId, 'project_task', deletableTaskId, 'delete-task-tag');
    await createProjectTicketLink(db, runtimeState.tenantId, {
      projectId: deletableProjectId,
      phaseId: deletablePhaseId,
      taskId: deletableTaskId,
      ticketId: deletableTicketId,
    });
    const hasEmailReplyTokens = await tableExists(db, 'email_reply_tokens');
    if (hasEmailReplyTokens) {
      await tenantTable(db, runtimeState.tenantId, 'email_reply_tokens').insert({
        tenant: runtimeState.tenantId,
        token: `project-${uuidv4()}`,
        project_id: deletableProjectId,
        entity_type: 'project',
        expires_at: new Date(Date.now() + 60_000),
        created_at: new Date().toISOString(),
      });
    }

    const deleteProjectResult = await invokeAction('projects.delete', { project_id: deletableProjectId });
    expect(deleteProjectResult.success).toBe(true);
    expect(deleteProjectResult.can_delete).toBe(true);
    expect(deleteProjectResult.deleted).toBe(true);

    const deletedProject = await tenantTable(db, runtimeState.tenantId, 'projects')
      .where({ tenant: runtimeState.tenantId, project_id: deletableProjectId })
      .first();
    expect(deletedProject).toBeUndefined();
    const remainingProjectTags = await tenantTable(db, runtimeState.tenantId, 'tag_mappings')
      .where({ tenant: runtimeState.tenantId, tagged_type: 'project', tagged_id: deletableProjectId });
    expect(remainingProjectTags).toHaveLength(0);
    const remainingTaskTags = await tenantTable(db, runtimeState.tenantId, 'tag_mappings')
      .where({ tenant: runtimeState.tenantId, tagged_type: 'project_task', tagged_id: deletableTaskId });
    expect(remainingTaskTags).toHaveLength(0);
    const remainingProjectLinks = await tenantTable(db, runtimeState.tenantId, 'project_ticket_links')
      .where({ tenant: runtimeState.tenantId, project_id: deletableProjectId });
    expect(remainingProjectLinks).toHaveLength(0);
    if (hasEmailReplyTokens) {
      const remainingTokens = await tenantTable(db, runtimeState.tenantId, 'email_reply_tokens')
        .where({ tenant: runtimeState.tenantId, project_id: deletableProjectId });
      expect(remainingTokens).toHaveLength(0);
    }

    const blockedProjectId = await createProject(db, runtimeState.tenantId, {
      name: 'Delete Project Blocked',
      clientOrCompanyId: entity.clientId,
      wbsCode: '64',
    });
    const blockedPhaseId = await createPhase(db, runtimeState.tenantId, blockedProjectId, {
      name: 'Blocked Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const blockedTaskId = await createTask(db, runtimeState.tenantId, blockedPhaseId, blockedProjectId, {
      taskName: 'Blocked Task',
    });
    await createTimeEntryForProjectTask(db, runtimeState.tenantId, blockedTaskId, runtimeState.actorUserId);

    const preservedRows = async () => ({
      project: await tenantTable(db, runtimeState.tenantId, 'projects').where({ project_id: blockedProjectId }).first(),
      phase: await tenantTable(db, runtimeState.tenantId, 'project_phases').where({ phase_id: blockedPhaseId }).first(),
      task: await tenantTable(db, runtimeState.tenantId, 'project_tasks').where({ task_id: blockedTaskId }).first(),
      timeEntries: await tenantTable(db, runtimeState.tenantId, 'time_entries')
        .where({ work_item_type: 'project_task', work_item_id: blockedTaskId }),
    });
    const beforeBlockedDelete = await preservedRows();
    expect(beforeBlockedDelete.timeEntries).toHaveLength(1);
    const blockedDeleteResult = await invokeAction('projects.delete', { project_id: blockedProjectId });
    expect(blockedDeleteResult.success).toBe(false);
    expect(blockedDeleteResult.can_delete).toBe(false);
    expect(blockedDeleteResult.deleted).toBe(false);
    // The shared deletion validator now catches tracked work before the
    // action's legacy fallback, and exposes the structured dependency code.
    expect(blockedDeleteResult.code).toBe('DEPENDENCIES_EXIST');
    expect(blockedDeleteResult.dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'time_entry', count: 1 }),
    ]));
    expect(await preservedRows()).toEqual(beforeBlockedDelete);
  });

  it('T019: projects.link_ticket_to_task creates both link tables with task project/phase metadata', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Link Ticket Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '70',
    });
    const phaseId = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Link Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const taskId = await createTask(db, runtimeState.tenantId, phaseId, projectId, {
      taskName: 'Link Target Task',
    });
    const ticketId = await createTicket(db, runtimeState.tenantId, runtimeState.actorUserId, {
      clientId: entity.clientId,
    });

    const result = await invokeAction('projects.link_ticket_to_task', {
      task_id: taskId,
      ticket_id: ticketId,
    });

    expect(result.task_id).toBe(taskId);
    expect(result.ticket_id).toBe(ticketId);
    expect(result.project_ticket_link_created).toBe(true);
    expect(result.ticket_entity_link_created).toBe(true);

    const projectLink = await tenantTable(db, runtimeState.tenantId, 'project_ticket_links')
      .where({ tenant: runtimeState.tenantId, task_id: taskId, ticket_id: ticketId })
      .first('project_id', 'phase_id');
    expect(projectLink?.project_id).toBe(projectId);
    expect(projectLink?.phase_id).toBe(phaseId);

    const entityLink = await tenantTable(db, runtimeState.tenantId, 'ticket_entity_links')
      .where({
        tenant: runtimeState.tenantId,
        ticket_id: ticketId,
        entity_type: 'project_task',
        entity_id: taskId,
        link_type: 'project_task',
      })
      .first('metadata');
    expect(entityLink).toBeDefined();
    expect((entityLink?.metadata as { project_id?: string } | null)?.project_id).toBe(projectId);
  });

  it('T020: projects.link_ticket_to_task is idempotent and reports existing state on repeat calls', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Link Idempotency Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '71',
    });
    const phaseId = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Link Idempotency Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const taskId = await createTask(db, runtimeState.tenantId, phaseId, projectId, {
      taskName: 'Link Idempotency Task',
    });
    const ticketId = await createTicket(db, runtimeState.tenantId, runtimeState.actorUserId, {
      clientId: entity.clientId,
    });

    const first = await invokeAction('projects.link_ticket_to_task', {
      task_id: taskId,
      ticket_id: ticketId,
      idempotency_key: 'link-1',
    });
    const second = await invokeAction('projects.link_ticket_to_task', {
      task_id: taskId,
      ticket_id: ticketId,
      idempotency_key: 'link-2',
    });

    expect(first.project_ticket_link_created).toBe(true);
    expect(first.ticket_entity_link_created).toBe(true);
    expect(second.project_ticket_link_created).toBe(false);
    expect(second.ticket_entity_link_created).toBe(false);

    const projectLinkRows = await tenantTable(db, runtimeState.tenantId, 'project_ticket_links')
      .where({ tenant: runtimeState.tenantId, task_id: taskId, ticket_id: ticketId });
    expect(projectLinkRows).toHaveLength(1);
    const entityLinkRows = await tenantTable(db, runtimeState.tenantId, 'ticket_entity_links')
      .where({
        tenant: runtimeState.tenantId,
        ticket_id: ticketId,
        entity_type: 'project_task',
        entity_id: taskId,
        link_type: 'project_task',
      });
    expect(entityLinkRows).toHaveLength(1);
  });

  it('T021: projects.add_tag creates missing project tag definitions, maps idempotently, and reports added/existing', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Project Tag Target',
      clientOrCompanyId: entity.clientId,
      wbsCode: '72',
    });

    const first = await invokeAction('projects.add_tag', {
      project_id: projectId,
      tags: ['Alpha', 'Beta', 'Alpha'],
      idempotency_key: 'project-tag-1',
    });
    expect(first.added_count).toBe(2);
    expect(first.existing_count).toBe(0);

    await tenantTable(db, runtimeState.tenantId, 'tag_definitions')
      .where({ tag_id: first.added[0].tag_id }).update({ tag_text: 'Renamed tag' });
    const second = await invokeAction('projects.add_tag', {
      project_id: projectId,
      tags: first.added.map((tag: { tag_id: string }) => ({ tag_ids: { project: tag.tag_id } })),
      idempotency_key: 'project-tag-2',
    });
    expect(second.added_count).toBe(0);
    expect(second.existing_count).toBe(2);

    const projectMappings = await tenantTable(db, runtimeState.tenantId, 'tag_mappings')
      .where({ tenant: runtimeState.tenantId, tagged_type: 'project', tagged_id: projectId });
    expect(projectMappings).toHaveLength(2);
  });

  it('T022: projects.add_task_tag creates missing project_task tags, maps idempotently, and reports added/existing', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Task Tag Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '73',
    });
    const phaseId = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Task Tag Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const taskId = await createTask(db, runtimeState.tenantId, phaseId, projectId, {
      taskName: 'Task Tag Target',
    });

    const first = await invokeAction('projects.add_task_tag', {
      task_id: taskId,
      tags: ['Gamma', 'Delta', 'Gamma'],
      idempotency_key: 'task-tag-1',
    });
    expect(first.added_count).toBe(2);
    expect(first.existing_count).toBe(0);

    await tenantTable(db, runtimeState.tenantId, 'tag_definitions')
      .where({ tag_id: first.added[0].tag_id }).update({ tag_text: 'Renamed tag' });
    const second = await invokeAction('projects.add_task_tag', {
      task_id: taskId,
      tags: first.added.map((tag: { tag_id: string }) => ({ tag_ids: { project_task: tag.tag_id } })),
      idempotency_key: 'task-tag-2',
    });
    expect(second.added_count).toBe(0);
    expect(second.existing_count).toBe(2);

    const search = await invokeAction('projects.search_tasks', {
      filters: { project_id: projectId, tags: [{ tag_ids: { project_task: first.added[0].tag_id } }] },
    });
    expect(search.tasks.map((task: { task_id: string }) => task.task_id)).toEqual([taskId]);

    const taskMappings = await tenantTable(db, runtimeState.tenantId, 'tag_mappings')
      .where({ tenant: runtimeState.tenantId, tagged_type: 'project_task', tagged_id: taskId });
    expect(taskMappings).toHaveLength(2);
  });

  it('T005: project read actions are tenant-scoped and authorization-filtered for client actors', async () => {
    const userColumns = await getTableColumns(db, 'users');
    if (!userColumns.has('client_id')) {
      const tenantB = await createTenant(db, 'Unauthorized Tenant');
      const tenantBActor = await createUser(db, tenantB, { email: 'tenant-b-project-reader@example.com' });
      const tenantBEntity = await createClientOrCompany(db, tenantB);
      await createProject(db, tenantB, {
        name: 'Other Tenant Project',
        clientOrCompanyId: tenantBEntity.clientId,
        wbsCode: '99',
        createdByUserId: tenantBActor,
      });

      const tenantSearch = await invokeAction('projects.search', {
        query: 'Project',
        page: 1,
        page_size: 50,
      });
      expect(tenantSearch.projects.every((project: { project_id: string }) => typeof project.project_id === 'string')).toBe(true);
      return;
    }

    const entityA = await createClientOrCompany(db, runtimeState.tenantId);
    const entityB = await createClientOrCompany(db, runtimeState.tenantId);

    const projectA = await createProject(db, runtimeState.tenantId, {
      name: 'Authorized Client Project',
      clientOrCompanyId: entityA.clientId,
      wbsCode: '80',
    });
    const projectB = await createProject(db, runtimeState.tenantId, {
      name: 'Unauthorized Client Project',
      clientOrCompanyId: entityB.clientId,
      wbsCode: '81',
    });
    const phaseA = await createPhase(db, runtimeState.tenantId, projectA, {
      name: 'Authorized Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    const phaseB = await createPhase(db, runtimeState.tenantId, projectB, {
      name: 'Unauthorized Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });
    await createTask(db, runtimeState.tenantId, phaseA, projectA, {
      taskName: 'Authorized Task',
    });
    await createTask(db, runtimeState.tenantId, phaseB, projectB, {
      taskName: 'Unauthorized Task',
    });

    await tenantTable(db, runtimeState.tenantId, 'users')
      .where({ tenant: runtimeState.tenantId, user_id: runtimeState.actorUserId })
      .update({ user_type: 'client', client_id: entityA.clientId });

    const searchProjects = await invokeAction('projects.search', {
      query: 'Client Project',
      page: 1,
      page_size: 25,
    });
    expect(searchProjects.total).toBe(1);
    expect(searchProjects.projects[0].project_id).toBe(projectA);

    await expect(invokeAction('projects.find', {
      project_id: projectB,
      on_not_found: 'error',
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    const searchTasks = await invokeAction('projects.search_tasks', {
      query: 'Task',
      page: 1,
      page_size: 25,
    });
    expect(searchTasks.total).toBe(1);
    expect(searchTasks.tasks[0].project_id).toBe(projectA);
  });

  it('fails project record reads when bundle rule resolution rejects', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Bundle Failure Record Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '98',
    });
    runtimeState.rejectBundleScope = 'project:read';
    try {
      await expect(invokeAction('projects.find', { project_id: projectId })).rejects.toBeDefined();
    } finally {
      runtimeState.rejectBundleScope = null;
    }
  });

  it('fails project list reads when bundle rule resolution rejects', async () => {
    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    await createProject(db, runtimeState.tenantId, {
      name: 'Bundle Failure List Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '97',
    });
    runtimeState.rejectBundleScope = 'project:read';
    try {
      await expect(invokeAction('projects.search', {
        query: 'Bundle Failure List Project',
        page: 1,
        page_size: 25,
      })).rejects.toBeDefined();
    } finally {
      runtimeState.rejectBundleScope = null;
    }
  });

  type ProjectPolicyRule = {
    action: 'read' | 'create' | 'update' | 'create_task';
    clients: ('a' | 'b')[];
  };

  async function createScopedProjectFixture(scope: 'mutations' | 'read' | ProjectPolicyRule[] = 'mutations') {
    const tenant = runtimeState.tenantId;
    const actorUserId = runtimeState.actorUserId;
    const clientA = (await createClientOrCompany(db, tenant)).clientId;
    const clientB = (await createClientOrCompany(db, tenant)).clientId;
    await ensureStatusId(db, tenant, 'project', 'Open', actorUserId);
    const statusId = await ensureStatusId(db, tenant, 'project_task', 'To Do', actorUserId);
    const boardIds = [uuidv4(), uuidv4()];
    await tenantTable(db, tenant, 'boards').insert(boardIds.map((board_id, display_order) => ({
      tenant, board_id, display_order, board_name: `Scope board ${display_order}`,
    })));

    const role_id = uuidv4();
    await tenantTable(db, tenant, 'roles').insert({ tenant, role_id, role_name: 'Project publisher', msp: true, client: false });
    const permissions = [
      ['project', 'read'], ['project', 'update'], ['project', 'delete'], ['project', 'create'],
      ['project_task', 'create'], ['ticket', 'read'], ['ticket', 'update'],
    ].map(([resource, action]) => ({ tenant, permission_id: uuidv4(), resource, action, msp: true, client: false }));
    await tenantTable(db, tenant, 'permissions').insert(permissions);
    await tenantTable(db, tenant, 'role_permissions').insert(
      permissions.map(({ permission_id }) => ({ tenant, role_id, permission_id }))
    );
    await tenantTable(db, tenant, 'user_roles').insert({ tenant, role_id, user_id: actorUserId });
    runtimeState.useRealPermissions = true;

    const fixture = await Promise.all([clientA, clientB].map(async (clientId, index) => {
      const projectId = await createProject(db, tenant, {
        name: `Scoped project ${index}`, clientOrCompanyId: clientId, wbsCode: `9${index}`,
      });
      const phaseId = await createPhase(db, tenant, projectId, {
        name: 'Scoped phase', orderNumber: 1, orderKey: 'a0',
      });
      const taskId = await createTask(db, tenant, phaseId, projectId, { taskName: 'Scoped task', statusId });
      const ticketId = await createTicket(db, tenant, actorUserId, { clientId, boardId: boardIds[0] });
      return { projectId, phaseId, taskId, ticketId };
    }));

    const { bundleId } = await createAuthorizationBundle(db, { tenant, name: `Project scope (${typeof scope === 'string' ? scope : 'closed'})`, actorUserId });
    const { revisionId } = await ensureDraftBundleRevision(db, { tenant, bundleId, actorUserId });
    const clients = { a: clientA, b: clientB };
    const rules = Array.isArray(scope)
      ? scope.map(({ action, clients: keys }) => ({
          resourceType: 'project', action, selectedClientIds: keys.map((key) => clients[key]),
        }))
      : (scope === 'read' ? [['project', 'read']] : [
          ['project', 'update'], ['project', 'delete'], ['project', 'create'], ['project', 'create_task'], ['ticket', 'update'],
        ]).map(([resourceType, action]) => ({ resourceType, action, selectedClientIds: [clientA] }));
    for (const { resourceType, action, selectedClientIds } of rules) {
      await upsertBundleRule(db, {
        tenant, bundleId, revisionId, actorUserId, resourceType, action,
        templateKey: 'selected_clients', config: { selectedClientIds },
      });
    }
    if (scope === 'mutations') {
      await upsertBundleRule(db, {
        tenant, bundleId, revisionId, actorUserId, resourceType: 'ticket', action: 'update',
        templateKey: 'selected_boards', config: { selectedBoardIds: [boardIds[0]] },
      });
    }
    await publishBundleRevision(db, {
      tenant, bundleId, revisionId, actorUserId, baseline: Array.isArray(scope) ? 'closed' : 'open',
    });
    await createBundleAssignment(db, { tenant, bundleId, actorUserId, targetType: 'user', targetId: actorUserId });
    return {
      bundleId,
      clientA,
      a: fixture[0],
      b: fixture[1],
      otherBoardTicketId: await createTicket(db, tenant, actorUserId, { clientId: clientA, boardId: boardIds[1] }),
      rolePermissions: tenantTable(db, tenant, 'role_permissions'),
      roleId: role_id,
      projectReadPermissionId: permissions.find(({ resource, action }) => resource === 'project' && action === 'read')!.permission_id,
      ticketUpdatePermissionId: permissions.find(({ resource, action }) => resource === 'ticket' && action === 'update')!.permission_id,
      taskCreatePermissionId: permissions.find(({ resource, action }) => resource === 'project_task' && action === 'create')!.permission_id,
    };
  }

  async function mutationSnapshot() {
    return Promise.all([
      ['projects', 'project_id'], ['project_phases', 'phase_id'], ['project_tasks', 'task_id'],
      ['project_status_mappings', 'project_status_mapping_id'], ['project_ticket_links', 'link_id'],
      ['ticket_entity_links', 'link_id'], ['tag_definitions', 'tag_id'], ['tag_mappings', 'mapping_id'],
      ['audit_logs', 'audit_id'], ['project_task_dependencies', 'dependency_id'],
    ].map(([table, key]) => tenantTable(db, runtimeState.tenantId, table).select('*').orderBy(key)));
  }

  it('enforces published project write scopes while preserving reads', async () => {
    const { a, b, bundleId, clientA } = await createScopedProjectFixture();
    expect((await invokeAction('projects.find', { project_id: b.projectId })).project).toMatchObject({
      project_id: b.projectId,
    });
    await invokeAction('projects.update', { project_id: a.projectId, patch: { project_name: 'Allowed project update' } });
    await invokeAction('projects.update_phase', { phase_id: a.phaseId, patch: { phase_name: 'Allowed phase update' } });
    await invokeAction('projects.update_task', { task_id: a.taskId, patch: { task_name: 'Allowed task update' } });
    await invokeAction('projects.create_task', { project_id: a.projectId, title: 'Allowed task' });

    const before = await mutationSnapshot();
    const denied: Array<[string, Record<string, unknown>]> = [
      ['update', { project_id: b.projectId, patch: { project_name: 'Denied update' } }],
      ['delete', { project_id: b.projectId }],
      ['create_task', { project_id: b.projectId, title: 'Denied create' }],
      ['update_phase', { phase_id: b.phaseId, patch: { phase_name: 'Denied phase update' } }],
      ['update_task', { task_id: b.taskId, patch: { task_name: 'Denied task update' } }],
      ['delete_phase', { phase_id: b.phaseId }],
      ['delete_task', { task_id: b.taskId }],
      ['assign_task', { task_id: b.taskId, primary_user_id: runtimeState.actorUserId }],
      ['add_tag', { project_id: b.projectId, tags: ['Denied tag'] }],
      ['add_task_tag', { task_id: b.taskId, tags: ['Denied task tag'] }],
      ['move_task', { task_id: a.taskId, target_phase_id: b.phaseId }],
      ['move_task', { task_id: b.taskId, target_phase_id: a.phaseId }],
      ['duplicate_task', { source_task_id: a.taskId, target_phase_id: b.phaseId }],
      ['link_ticket_to_task', { task_id: b.taskId, ticket_id: a.ticketId }],
      ['link_ticket_to_task', { task_id: a.taskId, ticket_id: b.ticketId }],
    ];
    for (const [action, input] of denied) {
      await expect(invokeAction(`projects.${action}`, input), action).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      expect(await mutationSnapshot(), action).toEqual(before);
    }

    const tenant = runtimeState.tenantId;
    const actorUserId = runtimeState.actorUserId;
    const { revisionId } = await ensureDraftBundleRevision(db, { tenant, bundleId, actorUserId });
    await upsertBundleRule(db, {
      tenant, bundleId, revisionId, actorUserId, resourceType: 'project', action: 'read',
      templateKey: 'selected_clients', config: { selectedClientIds: [clientA] },
    });
    await publishBundleRevision(db, { tenant, bundleId, revisionId, actorUserId });
    await expect(invokeAction('projects.duplicate_task', { source_task_id: b.taskId, target_phase_id: a.phaseId }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { project_id: b.projectId } });
    expect(await mutationSnapshot()).toEqual(before);
  });

  it('authorizes ticket association before creating a task or either link', async () => {
    const { a, b, otherBoardTicketId, rolePermissions, roleId, ticketUpdatePermissionId } = await createScopedProjectFixture();
    const input = { project_id: a.projectId, title: 'Linked task' };
    const before = await mutationSnapshot();

    for (const link_ticket_id of [b.ticketId, otherBoardTicketId]) {
      await expect(invokeAction('projects.create_task', { ...input, link_ticket_id }))
        .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      expect(await mutationSnapshot()).toEqual(before);
    }

    const permission = { tenant: runtimeState.tenantId, role_id: roleId, permission_id: ticketUpdatePermissionId };
    await rolePermissions.clone().where(permission).delete();
    await expect(invokeAction('projects.create_task', { ...input, link_ticket_id: a.ticketId }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { resource: 'ticket', action: 'update' } });
    expect(await mutationSnapshot()).toEqual(before);
    await rolePermissions.clone().insert(permission);

    runtimeState.rejectBundleScope = 'ticket:update';
    try {
      await expect(invokeAction('projects.create_task', { ...input, link_ticket_id: a.ticketId }))
        .rejects.toThrow('Bundle store unavailable');
      expect(await mutationSnapshot()).toEqual(before);
    } finally {
      runtimeState.rejectBundleScope = null;
    }

    const { task_id } = await invokeAction('projects.create_task', { ...input, link_ticket_id: a.ticketId });
    expect(await tenantTable(db, runtimeState.tenantId, 'project_tasks').where({ task_id }).first()).toBeDefined();
    expect(await tenantTable(db, runtimeState.tenantId, 'project_ticket_links').where({ task_id }).first())
      .toMatchObject({ ticket_id: a.ticketId, project_id: a.projectId });
    expect(await tenantTable(db, runtimeState.tenantId, 'ticket_entity_links').where({ entity_id: task_id }).first())
      .toMatchObject({ ticket_id: a.ticketId, entity_type: 'project_task' });
  });

  async function linkScopedTask(
    task: { projectId: string; phaseId: string; taskId: string },
    ticketId: string,
    entityOnly = false,
  ) {
    const tenant = runtimeState.tenantId;
    if (!entityOnly) await createProjectTicketLink(db, tenant, { ...task, ticketId });
    await tenantTable(db, tenant, 'ticket_entity_links').insert({
      tenant, ticket_id: ticketId, entity_type: 'project_task', entity_id: task.taskId,
      link_type: 'project_task', metadata: { project_id: task.projectId, phase_id: task.phaseId },
    });
  }

  function associationSnapshot() {
    return Promise.all(['project_ticket_links', 'ticket_entity_links'].map((table) =>
      tenantTable(db, runtimeState.tenantId, table).select('*').orderBy('link_id')
    ));
  }

  it.each([
    { label: 'omitted', options: {} },
    { label: 'false', options: { copy_ticket_links: false } },
  ])('duplicates a task with a protected linked ticket when copy_ticket_links is $label', async ({ options }) => {
    const { a, b } = await createScopedProjectFixture();
    await linkScopedTask(a, b.ticketId);
    const before = await associationSnapshot();

    const result = await invokeAction('projects.duplicate_task', {
      source_task_id: a.taskId, target_phase_id: a.phaseId, ...options,
    });

    expect(result).toMatchObject({ copied_ticket_link_count: 0, target_phase_id: a.phaseId });
    expect(result.task_id).not.toBe(a.taskId);
    expect(await tenantTable(db, runtimeState.tenantId, 'project_tasks').where('task_id', result.task_id).first())
      .toMatchObject({ phase_id: a.phaseId, task_name: 'Scoped task (Copy)' });
    expect(await associationSnapshot()).toEqual(before);
  });

  it('denies duplication atomically when a copied link is protected or authorization resolution fails', async () => {
    const { a, b } = await createScopedProjectFixture();
    await linkScopedTask(a, a.ticketId);
    await linkScopedTask(a, b.ticketId);
    const input = { source_task_id: a.taskId, target_phase_id: a.phaseId, copy_ticket_links: true };
    const before = await mutationSnapshot();

    await expect(invokeAction('projects.duplicate_task', input)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED', details: { ticket_id: b.ticketId },
    });
    expect(await mutationSnapshot()).toEqual(before);

    runtimeState.rejectBundleScope = 'ticket:update';
    try {
      await expect(invokeAction('projects.duplicate_task', input)).rejects.toThrow('Bundle store unavailable');
      expect(await mutationSnapshot()).toEqual(before);
    } finally {
      runtimeState.rejectBundleScope = null;
    }
  });

  it('copies exactly the authorized project links into both tables with a protected entity-only link present', async () => {
    const { a, b } = await createScopedProjectFixture();
    const tenant = runtimeState.tenantId;
    const targetPhaseId = await createPhase(db, tenant, a.projectId, { name: 'Target', orderNumber: 2 });
    await linkScopedTask(a, a.ticketId);
    await linkScopedTask(a, b.ticketId, true);
    const [projectLinksBefore, entityLinksBefore] = await associationSnapshot();

    const result = await invokeAction('projects.duplicate_task', {
      source_task_id: a.taskId, target_phase_id: targetPhaseId, copy_ticket_links: true,
    });

    expect(result).toMatchObject({ copied_ticket_link_count: 1, target_phase_id: targetPhaseId });
    expect(result.task_id).not.toBe(a.taskId);
    expect(await tenantTable(db, tenant, 'project_tasks').where('task_id', result.task_id).first())
      .toMatchObject({ phase_id: targetPhaseId, task_name: 'Scoped task (Copy)' });
    const [projectLinks, entityLinks] = await associationSnapshot();
    expect(projectLinks.filter((link) => link.task_id === result.task_id)).toMatchObject([{
      ticket_id: a.ticketId, project_id: a.projectId, phase_id: targetPhaseId,
    }]);
    expect(entityLinks.filter((link) => link.entity_id === result.task_id)).toMatchObject([{
      ticket_id: a.ticketId, entity_type: 'project_task', link_type: 'project_task',
      metadata: { project_id: a.projectId, phase_id: targetPhaseId },
    }]);
    expect(projectLinks.filter((link) => link.task_id !== result.task_id)).toEqual(projectLinksBefore);
    expect(entityLinks.filter((link) => link.entity_id !== result.task_id)).toEqual(entityLinksBefore);
  });

  it('changes status within the same phase with a protected linked ticket', async () => {
    const { a, b } = await createScopedProjectFixture();
    const tenant = runtimeState.tenantId;
    await linkScopedTask(a, b.ticketId);
    const statusId = uuidv4();
    await tenantTable(db, tenant, 'statuses').insert({
      tenant, status_id: statusId, status_type: 'project_task', name: 'In progress', order_number: 2,
      created_by: runtimeState.actorUserId,
    });
    const mappingId = await createProjectStatusMapping(db, tenant, a.projectId, { statusId, displayOrder: 2 });
    const before = await associationSnapshot();

    const result = await invokeAction('projects.move_task', {
      task_id: a.taskId, target_phase_id: a.phaseId, target_project_status_mapping_id: mappingId,
    });

    expect(result).toMatchObject({
      previous_phase_id: a.phaseId, current_phase_id: a.phaseId,
      current_project_status_mapping_id: mappingId, current_status_id: statusId,
    });
    expect(await tenantTable(db, tenant, 'project_tasks').where('task_id', a.taskId).first())
      .toMatchObject({ phase_id: a.phaseId, project_status_mapping_id: mappingId, status_id: statusId });
    expect(await associationSnapshot()).toEqual(before);
  });

  it('changes order within the same phase with a protected linked ticket', async () => {
    const { a, b } = await createScopedProjectFixture();
    const tenant = runtimeState.tenantId;
    await linkScopedTask(a, b.ticketId);
    const tasks = tenantTable(db, tenant, 'project_tasks');
    const original = await tasks.clone().where('task_id', a.taskId).first();
    const neighbour = await createTask(db, tenant, a.phaseId, a.projectId, {
      taskName: 'Neighbour', statusId: original.status_id,
      projectStatusMappingId: original.project_status_mapping_id, orderKey: 'a1',
    });
    const before = await associationSnapshot();

    const result = await invokeAction('projects.move_task', {
      task_id: a.taskId, target_phase_id: a.phaseId, after_task_id: neighbour,
    });

    expect(result).toMatchObject({
      previous_phase_id: a.phaseId, current_phase_id: a.phaseId,
      current_project_status_mapping_id: original.project_status_mapping_id, order_key: 'a2',
    });
    expect(await tasks.clone().where('task_id', a.taskId).first()).toMatchObject({
      phase_id: a.phaseId, project_status_mapping_id: original.project_status_mapping_id, order_key: 'a2',
    });
    expect(await associationSnapshot()).toEqual(before);
  });

  it('denies a phase change atomically when a rewritten link is protected', async () => {
    const { a, b } = await createScopedProjectFixture();
    const tenant = runtimeState.tenantId;
    const targetPhaseId = await createPhase(db, tenant, a.projectId, { name: 'Target', orderNumber: 2 });
    await linkScopedTask(a, a.ticketId);
    await linkScopedTask(a, b.ticketId);
    const before = await mutationSnapshot();

    await expect(invokeAction('projects.move_task', { task_id: a.taskId, target_phase_id: targetPhaseId }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { ticket_id: b.ticketId } });
    expect(await mutationSnapshot()).toEqual(before);
  });

  it('rewrites only authorized project links on a phase change with a protected entity-only link present', async () => {
    const { a, b } = await createScopedProjectFixture();
    const tenant = runtimeState.tenantId;
    const targetPhaseId = await createPhase(db, tenant, a.projectId, { name: 'Target', orderNumber: 2 });
    await linkScopedTask(a, a.ticketId);
    await linkScopedTask(a, b.ticketId, true);
    const [projectLinksBefore, entityLinksBefore] = await associationSnapshot();

    const result = await invokeAction('projects.move_task', { task_id: a.taskId, target_phase_id: targetPhaseId });

    expect(result).toMatchObject({ previous_phase_id: a.phaseId, current_phase_id: targetPhaseId });
    expect(await tenantTable(db, tenant, 'project_tasks').where('task_id', a.taskId).first())
      .toMatchObject({ phase_id: targetPhaseId });
    expect(await associationSnapshot()).toEqual([
      projectLinksBefore.map((link) => ({ ...link, phase_id: targetPhaseId })),
      entityLinksBefore,
    ]);
  });

  it('checks linked tickets and cross-project dependencies before deletes', async () => {
    const { a, b } = await createScopedProjectFixture();
    const tenant = runtimeState.tenantId;
    await createProjectTicketLink(db, tenant, {
      projectId: a.projectId, phaseId: a.phaseId, taskId: a.taskId, ticketId: b.ticketId,
    });
    const before = await mutationSnapshot();
    for (const [action, input] of [
      ['delete_task', { task_id: a.taskId }],
      ['delete_phase', { phase_id: a.phaseId }],
      ['delete', { project_id: a.projectId }],
    ] as const) {
      await expect(invokeAction(`projects.${action}`, input)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED', details: { ticket_id: b.ticketId },
      });
      expect(await mutationSnapshot()).toEqual(before);
    }

    await tenantTable(db, tenant, 'project_ticket_links').where('task_id', a.taskId).delete();
    await tenantTable(db, tenant, 'project_task_dependencies').insert({
      tenant, predecessor_task_id: a.taskId, successor_task_id: b.taskId,
    });
    const withDependency = await mutationSnapshot();
    await expect(invokeAction('projects.delete_task', { task_id: a.taskId })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED', details: { project_id: b.projectId },
    });
    expect(await mutationSnapshot()).toEqual(withDependency);
  });

  it('simulates the same published create_task scope the workflow enforces', async () => {
    const { a, b, rolePermissions, roleId, taskCreatePermissionId } = await createScopedProjectFixture();

    const simulate = (resourceId: string) => runAuthorizationBundleSimulationAction({
      principalUserId: runtimeState.actorUserId, resourceType: 'project', action: 'create_task', resourceId,
    });
    await expect(simulate(a.projectId)).resolves.toMatchObject({ ok: true, data: { published: { allowed: true } } });
    await expect(simulate(b.projectId)).resolves.toMatchObject({ ok: true, data: { published: { allowed: false } } });
    await expect(invokeAction('projects.create_task', { project_id: a.projectId, title: 'Allowed' })).resolves.toHaveProperty('task_id');
    await expect(invokeAction('projects.create_task', { project_id: b.projectId, title: 'Denied' }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    await rolePermissions.where({ role_id: roleId, permission_id: taskCreatePermissionId }).delete();
    await expect(invokeAction('projects.create_task', { project_id: a.projectId, title: 'Missing permission' }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { resource: 'project_task', action: 'create' } });
    await expect(simulate(a.projectId)).resolves.toMatchObject({
      ok: true, data: { published: { allowed: false, reasonCodes: ['rbac:rbac_denied'] } },
    });
  });

  it('requires the parent project read scope for task creation under an open read-only bundle', async () => {
    const { a, b, rolePermissions, roleId, projectReadPermissionId } = await createScopedProjectFixture('read');
    // The parent read prerequisite applies even without coarse project:read permission.
    await rolePermissions.where({ role_id: roleId, permission_id: projectReadPermissionId }).delete();

    const simulate = (resourceId: string) => runAuthorizationBundleSimulationAction({
      principalUserId: runtimeState.actorUserId, resourceType: 'project', action: 'create_task', resourceId,
    });
    await expect(simulate(a.projectId)).resolves.toMatchObject({ ok: true, data: { published: { allowed: true } } });
    const { task_id } = await invokeAction('projects.create_task', {
      project_id: a.projectId, title: 'Allowed task', link_ticket_id: a.ticketId,
    });
    expect(await tenantTable(db, runtimeState.tenantId, 'project_tasks').where({ task_id }).first())
      .toMatchObject({ phase_id: a.phaseId });

    const before = await mutationSnapshot();
    await expect(invokeAction('projects.create_task', {
      project_id: b.projectId, title: 'Denied task', link_ticket_id: b.ticketId,
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { project_id: b.projectId } });
    expect(await mutationSnapshot()).toEqual(before);
    await expect(simulate(b.projectId)).resolves.toMatchObject({
      ok: true, data: { published: { allowed: false, reasonCodes: expect.arrayContaining(['mutation:prerequisite_action_denied']) } },
    });
  });

  const closedTaskCreationCases: Array<{
    name: string;
    rules: ProjectPolicyRule[];
    allowed: ('a' | 'b')[];
  }> = [
    {
      name: 'inherits update scope with client-scoped parent read',
      rules: [{ action: 'read', clients: ['a'] }, { action: 'update', clients: ['a'] }],
      allowed: ['a'],
    },
    {
      name: 'denies a readable project outside the inherited update scope',
      rules: [{ action: 'read', clients: ['a', 'b'] }, { action: 'update', clients: ['a'] }],
      allowed: ['a'],
    },
    {
      name: 'uses explicit create-task scope ahead of a different update scope',
      rules: [
        { action: 'read', clients: ['a', 'b'] },
        { action: 'update', clients: ['a'] },
        { action: 'create_task', clients: ['b'] },
      ],
      allowed: ['b'],
    },
    {
      name: 'denies creation under a closed read-only project policy',
      rules: [{ action: 'read', clients: ['a', 'b'] }],
      allowed: [],
    },
    {
      name: 'keeps project creation separate from task creation',
      rules: [{ action: 'read', clients: ['a', 'b'] }, { action: 'create', clients: ['a', 'b'] }],
      allowed: [],
    },
    {
      name: 'denies creation outside parent read scope even with an explicit create-task rule',
      rules: [{ action: 'read', clients: ['a'] }, { action: 'create_task', clients: ['b'] }],
      allowed: [],
    },
  ];

  it.each(closedTaskCreationCases)('$name in the workflow and simulator', async ({ rules, allowed }) => {
    const fixture = await createScopedProjectFixture(rules);
    for (const client of ['a', 'b'] as const) {
      const project = fixture[client];
      const canCreate = allowed.includes(client);
      await expect(runAuthorizationBundleSimulationAction({
        principalUserId: runtimeState.actorUserId,
        resourceType: 'project',
        action: 'create_task',
        resourceId: project.projectId,
      })).resolves.toMatchObject({ ok: true, data: { published: { allowed: canCreate } } });

      const input = { project_id: project.projectId, title: 'Closed scope task' };
      if (canCreate) {
        const { task_id } = await invokeAction('projects.create_task', input);
        expect(await tenantTable(db, runtimeState.tenantId, 'project_tasks').where({ task_id }).first())
          .toMatchObject({ phase_id: project.phaseId });
      } else {
        const before = await mutationSnapshot();
        await expect(invokeAction('projects.create_task', { ...input, link_ticket_id: project.ticketId }))
          .rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { project_id: project.projectId } });
        expect(await mutationSnapshot()).toEqual(before);
      }
    }
  });

  it('T025: projects.create_task remains registered and can create tasks after project action expansion', async () => {
    const createTaskAction = getAction('projects.create_task');
    expect(createTaskAction).toBeDefined();

    const entity = await createClientOrCompany(db, runtimeState.tenantId);
    const projectId = await createProject(db, runtimeState.tenantId, {
      name: 'Create Task Compatibility Project',
      clientOrCompanyId: entity.clientId,
      wbsCode: '82',
    });
    const phaseId = await createPhase(db, runtimeState.tenantId, projectId, {
      name: 'Create Task Compatibility Phase',
      orderNumber: 1,
      orderKey: 'a0',
    });

    const created = await invokeAction('projects.create_task', {
      project_id: projectId,
      phase_id: phaseId,
      title: 'Compatibility Task',
      description: 'Created from compatibility test',
    });

    expect(created.task_id).toBeDefined();
    expect(created.url).toContain(projectId);

    const persistedTask = await tenantTable(db, runtimeState.tenantId, 'project_tasks')
      .where({ tenant: runtimeState.tenantId, task_id: created.task_id })
      .first('task_name', 'phase_id');
    expect(persistedTask?.task_name).toBe('Compatibility Task');
    expect(persistedTask?.phase_id).toBe(phaseId);
  });
});
