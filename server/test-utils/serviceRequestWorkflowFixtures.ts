/** Tenant, workflow and published service request fixtures for the DB-backed execution suites. */
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';

type ColumnInfoMap = Record<string, unknown>;

export interface WorkflowFixture {
  tenant: string;
  requesterUserId: string;
  clientId: string;
  boardId: string;
  statusId: string;
  priorityId: string;
}

let db: Knex;
let tenantColumns: ColumnInfoMap;
let userColumns: ColumnInfoMap;
let clientColumns: ColumnInfoMap;
let boardColumns: ColumnInfoMap;
let statusColumns: ColumnInfoMap;
let priorityColumns: ColumnInfoMap;
const tenantsToCleanup = new Set<string>();

function hasColumn(columns: ColumnInfoMap, columnName: string): boolean {
  return Object.prototype.hasOwnProperty.call(columns, columnName);
}

export function tenantTable(tenant: string, table: string) {
  return tenantDb(db, tenant).table(table);
}

function tenantRows() {
  return tenantDb(db, '__test_tenant_fixture__')
    .unscoped('tenants', 'test fixture creates and removes tenant rows');
}

function schemaTable(table: string) {
  return tenantDb(db, '__test_schema__')
    .unscoped(table, 'columnInfo reads schema metadata, not tenant rows');
}

async function cleanupTenant(tenant: string): Promise<void> {
  await tenantTable(tenant, 'workflow_runs').del();
  await tenantTable(tenant, 'workflow_definition_versions').del();
  await tenantTable(tenant, 'workflow_definitions').del();
  await tenantTable(tenant, 'service_request_submission_attachments').del();
  await tenantTable(tenant, 'service_request_submissions').del();
  await tenantTable(tenant, 'service_request_definition_versions').del();
  await tenantTable(tenant, 'service_request_definitions').del();
  await tenantTable(tenant, 'tickets').del();
  await tenantTable(tenant, 'next_number').del();
  await tenantTable(tenant, 'statuses').del();
  await tenantTable(tenant, 'priorities').del();
  await tenantTable(tenant, 'boards').del();
  await tenantTable(tenant, 'clients').del();
  await tenantTable(tenant, 'users').del();
  await tenantRows().where({ tenant }).del();
}

export async function createWorkflowFixture(): Promise<WorkflowFixture> {
  const tenant = uuidv4();
  const requesterUserId = uuidv4();
  const clientId = uuidv4();
  const boardId = uuidv4();
  const statusId = uuidv4();
  const priorityId = uuidv4();

  tenantsToCleanup.add(tenant);

  await tenantRows().insert({
    tenant,
    ...(hasColumn(tenantColumns, 'company_name')
      ? { company_name: `Tenant ${tenant.slice(0, 8)}` }
      : { client_name: `Tenant ${tenant.slice(0, 8)}` }),
    email: `tenant-${tenant.slice(0, 8)}@example.com`,
    ...(hasColumn(tenantColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(tenantColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  await tenantTable(tenant, 'users').insert({
    tenant,
    user_id: requesterUserId,
    username: `requester-${tenant.slice(0, 8)}`,
    hashed_password: 'not-used',
    ...(hasColumn(userColumns, 'role') ? { role: 'admin' } : {}),
    ...(hasColumn(userColumns, 'email') ? { email: `requester-${tenant.slice(0, 8)}@example.com` } : {}),
    ...(hasColumn(userColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(userColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  await tenantTable(tenant, 'clients').insert({
    tenant,
    client_id: clientId,
    client_name: `Client ${tenant.slice(0, 8)}`,
    ...(hasColumn(clientColumns, 'is_inactive') ? { is_inactive: false } : {}),
    ...(hasColumn(clientColumns, 'billing_cycle') ? { billing_cycle: 'monthly' } : {}),
    ...(hasColumn(clientColumns, 'is_tax_exempt') ? { is_tax_exempt: false } : {}),
    ...(hasColumn(clientColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(clientColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  await tenantTable(tenant, 'boards').insert({
    tenant,
    board_id: boardId,
    board_name: `Support ${tenant.slice(0, 8)}`,
    ...(hasColumn(boardColumns, 'description') ? { description: 'Support board' } : {}),
    ...(hasColumn(boardColumns, 'display_order') ? { display_order: 10 } : {}),
    ...(hasColumn(boardColumns, 'is_default') ? { is_default: true } : {}),
    ...(hasColumn(boardColumns, 'is_inactive') ? { is_inactive: false } : {}),
    ...(hasColumn(boardColumns, 'is_active') ? { is_active: true } : {}),
    ...(hasColumn(boardColumns, 'category_type') ? { category_type: 'custom' } : {}),
    ...(hasColumn(boardColumns, 'priority_type') ? { priority_type: 'custom' } : {}),
    ...(hasColumn(boardColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(boardColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  await tenantTable(tenant, 'priorities').insert({
    tenant,
    priority_id: priorityId,
    priority_name: 'High',
    ...(hasColumn(priorityColumns, 'item_type') ? { item_type: 'ticket' } : {}),
    ...(hasColumn(priorityColumns, 'order_number') ? { order_number: 10 } : {}),
    ...(hasColumn(priorityColumns, 'color') ? { color: '#EF4444' } : {}),
    ...(hasColumn(priorityColumns, 'created_by') ? { created_by: requesterUserId } : {}),
    ...(hasColumn(priorityColumns, 'updated_by') ? { updated_by: requesterUserId } : {}),
    ...(hasColumn(priorityColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(priorityColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  await tenantTable(tenant, 'statuses').insert({
    tenant,
    status_id: statusId,
    ...(hasColumn(statusColumns, 'board_id') ? { board_id: boardId } : {}),
    name: 'Open',
    ...(hasColumn(statusColumns, 'status_type') ? { status_type: 'ticket' } : {}),
    ...(hasColumn(statusColumns, 'item_type') ? { item_type: 'ticket' } : {}),
    is_closed: false,
    is_default: true,
    order_number: 10,
    created_by: requesterUserId,
    ...(hasColumn(statusColumns, 'is_custom') ? { is_custom: true } : {}),
    ...(hasColumn(statusColumns, 'standard_status_id') ? { standard_status_id: null } : {}),
    ...(hasColumn(statusColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(statusColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  return { tenant, requesterUserId, clientId, boardId, statusId, priorityId };
}

export async function createPublishedWorkflow(
  tenant: string,
  actorId: string,
  options: { isPaused?: boolean } = {}
): Promise<string> {
  const workflowId = uuidv4();
  const now = new Date().toISOString();
  const definition = {
    id: workflowId,
    version: 1,
    name: 'Service request workflow',
    description: 'Test workflow',
    trigger: { type: 'event', eventName: 'SERVICE_REQUEST_SUBMITTED' },
    steps: [],
  };
  await tenantTable(tenant, 'workflow_definitions').insert({
    workflow_id: workflowId,
    tenant,
    name: `Service request workflow ${workflowId.slice(0, 8)}`,
    description: 'Test workflow',
    // Not in the schema registry, so the launcher skips payload validation.
    payload_schema_ref: 'payload.ServiceRequestTest.v1',
    trigger: JSON.stringify(definition.trigger),
    draft_definition: JSON.stringify(definition),
    draft_version: 1,
    status: 'published',
    is_paused: options.isPaused ?? false,
    created_by: actorId,
    updated_by: actorId,
    created_at: now,
    updated_at: now,
  });
  await tenantTable(tenant, 'workflow_definition_versions').insert({
    version_id: uuidv4(),
    workflow_id: workflowId,
    tenant,
    version: 1,
    definition_json: JSON.stringify(definition),
    payload_schema_json: JSON.stringify({}),
    published_by: actorId,
    published_at: now,
    created_at: now,
    updated_at: now,
  });
  return workflowId;
}

export async function getRun(tenant: string, runId: string) {
  return tenantTable(tenant, 'workflow_runs').where({ run_id: runId }).first();
}

export async function createPublishedDefinition(args: {
  tenant: string;
  definitionId: string;
  versionId: string;
  executionProvider: 'ticket-only' | 'workflow-only' | 'ticket-plus-workflow' | 'license-order-stripe';
  executionConfig: Record<string, unknown>;
}) {
  await tenantTable(args.tenant, 'service_request_definitions').insert({
    tenant: args.tenant,
    definition_id: args.definitionId,
    name: 'Workflow Request',
    form_schema: { fields: [] },
    execution_provider: args.executionProvider,
    execution_config: args.executionConfig,
    form_behavior_provider: 'basic',
    form_behavior_config: {},
    visibility_provider: 'all-authenticated-client-users',
    visibility_config: {},
    lifecycle_state: 'published',
  });

  await tenantTable(args.tenant, 'service_request_definition_versions').insert({
    tenant: args.tenant,
    version_id: args.versionId,
    definition_id: args.definitionId,
    version_number: 1,
    name: 'Workflow Request',
    form_schema_snapshot: {
      fields: [
        { key: 'request_title', type: 'short-text', label: 'Request Title', required: true },
        { key: 'department', type: 'short-text', label: 'Department', required: false },
      ],
    },
    execution_provider: args.executionProvider,
    execution_config: args.executionConfig,
    form_behavior_provider: 'basic',
    form_behavior_config: {},
    visibility_provider: 'all-authenticated-client-users',
    visibility_config: {},
  });
}

export async function initServiceRequestFixtures(connection: Knex): Promise<void> {
  db = connection;
  tenantColumns = await schemaTable('tenants').columnInfo();
  userColumns = await schemaTable('users').columnInfo();
  clientColumns = await schemaTable('clients').columnInfo();
  boardColumns = await schemaTable('boards').columnInfo();
  statusColumns = await schemaTable('statuses').columnInfo();
  priorityColumns = await schemaTable('priorities').columnInfo();
}

export async function cleanupServiceRequestTenants(): Promise<void> {
  for (const tenant of tenantsToCleanup) {
    await cleanupTenant(tenant);
    tenantsToCleanup.delete(tenant);
  }
}
