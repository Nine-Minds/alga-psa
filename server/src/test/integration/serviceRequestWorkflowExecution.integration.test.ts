import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { submitPortalServiceRequest } from '../../lib/service-requests/submissionService';
import {
  getClientServiceRequestSubmissionDetail,
  getServiceRequestSubmissionDetailForDefinition,
} from '../../lib/service-requests/submissionHistory';
import {
  registerServiceRequestProviders,
  resetServiceRequestProviderRegistry,
} from '../../lib/service-requests/providers/registry';
import { getServiceRequestEnterpriseProviderRegistrations } from '../../../../ee/server/src/lib/service-requests/providers';

// The workflow engine (Temporal) is not reachable from the test harness. Mock only the
// engine hand-off; launchPublishedWorkflowRun and the run rows are real.
const engine = vi.hoisted(() => ({
  starts: [] as string[],
  failWith: null as Error | null,
  // Runs inside the engine hand-off, where the real Temporal worker would read.
  onStart: null as null | ((runId: string) => Promise<void>),
}));
vi.mock('@alga-psa/workflows/lib/workflowRuntimeV2Temporal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/workflows/lib/workflowRuntimeV2Temporal')>();
  return {
    ...actual,
    startWorkflowRuntimeV2TemporalRun: vi.fn(async (params: { runId: string }) => {
      if (engine.onStart) await engine.onStart(params.runId);
      if (engine.failWith) throw engine.failWith;
      engine.starts.push(params.runId);
      return {
        workflowId: `workflow-runtime-v2:run:${params.runId}`,
        firstExecutionRunId: `temporal-exec-${params.runId}`,
      };
    }),
  };
});

// Lets a test make saving the succeeded outcome fail, as a dropped connection would.
const auditFault = vi.hoisted(() => ({ failSucceededTimes: 0 }));
vi.mock('../../lib/service-requests/submissionAudit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/service-requests/submissionAudit')>();
  return {
    ...actual,
    recordServiceRequestSubmissionAudit: vi.fn(async (...args: Parameters<typeof actual.recordServiceRequestSubmissionAudit>) => {
      if (args[2] === 'service_request_submission_execution_succeeded' && auditFault.failSucceededTimes > 0) {
        auditFault.failSucceededTimes -= 1;
        throw new Error('simulated outcome write failure');
      }
      return actual.recordServiceRequestSubmissionAudit(...args);
    }),
  };
});

// Stripe is not reachable from the test harness either: the license-order provider is real,
// only the Checkout Session it creates is stubbed.
const checkout = vi.hoisted(() => ({ calls: [] as Array<{ submissionId: string }> }));
vi.mock('../../../../ee/server/src/lib/actions/applianceLicenseActions', () => ({
  createApplianceLicenseCheckout: vi.fn(async (input: { submissionId: string }) => {
    checkout.calls.push({ submissionId: input.submissionId });
    return {
      checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_review',
      checkoutSessionId: 'cs_test_review',
    };
  }),
}));


function clientReadScope(tenant: string, clientId: string): any {
  return {
    tenant,
    subject: null,
    rules: [],
    requestCache: null,
    contactVisibility: {
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      isClientAdmin: false,
      contactId: 'test-contact',
      clientId,
      visibilityGroupIds: [],
      visibleBoardIds: null,
      grantedTicketProfileIds: [],
      defaultBillingProfileId: null,
      serviceRequestScope: 'client',
      effectiveServiceRequestScope: 'client',
    },
  };
}

type ColumnInfoMap = Record<string, unknown>;

interface WorkflowFixture {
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

function tenantTable(tenant: string, table: string) {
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

async function createWorkflowFixture(): Promise<WorkflowFixture> {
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

async function createPublishedWorkflow(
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

async function getRun(tenant: string, runId: string) {
  return tenantTable(tenant, 'workflow_runs').where({ run_id: runId }).first();
}

async function createPublishedDefinition(args: {
  tenant: string;
  definitionId: string;
  versionId: string;
  executionProvider: 'workflow-only' | 'ticket-plus-workflow' | 'license-order-stripe';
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

describe('service request workflow execution providers', () => {
  beforeAll(async () => {
    db = await createTestDbConnection({ runSeeds: false });
    tenantColumns = await schemaTable('tenants').columnInfo();
    userColumns = await schemaTable('users').columnInfo();
    clientColumns = await schemaTable('clients').columnInfo();
    boardColumns = await schemaTable('boards').columnInfo();
    statusColumns = await schemaTable('statuses').columnInfo();
    priorityColumns = await schemaTable('priorities').columnInfo();

    resetServiceRequestProviderRegistry();
    registerServiceRequestProviders(await getServiceRequestEnterpriseProviderRegistrations());
  });

  afterEach(async () => {
    for (const tenant of tenantsToCleanup) {
      await cleanupTenant(tenant);
      tenantsToCleanup.delete(tenant);
    }
  });

  afterAll(async () => {
    resetServiceRequestProviderRegistry();
    if (db) {
      await db.destroy();
    }
  });

  beforeEach(() => {
    engine.starts.length = 0;
    engine.failWith = null;
    engine.onStart = null;
    auditFault.failSucceededTimes = 0;
  });

  it('T032: workflow-only execution starts configured workflow and stores workflow execution reference on submission', async () => {
    const fixture = await createWorkflowFixture();
    const definitionId = uuidv4();
    const versionId = uuidv4();
    const workflowId = await createPublishedWorkflow(fixture.tenant, fixture.requesterUserId);

    await createPublishedDefinition({
      tenant: fixture.tenant,
      definitionId,
      versionId,
      executionProvider: 'workflow-only',
      executionConfig: {
        workflowId,
        inputMapping: {
          title: 'payload.request_title',
          client: 'literal:managed-client',
        },
      },
    });

    const result = await submitPortalServiceRequest({
      knex: db,
      tenant: fixture.tenant,
      definitionId,
      requesterUserId: fixture.requesterUserId,
      clientId: fixture.clientId,
      payload: {
        request_title: 'Enable Starter Access',
        department: 'Operations',
      },
    });

    expect(result.executionStatus).toBe('succeeded');
    expect(result.createdTicketId).toBeUndefined();
    expect(result.workflowExecutionId).not.toMatch(/^wf_/);

    const run = await getRun(fixture.tenant, result.workflowExecutionId!);
    expect(run).toBeTruthy();
    expect(run.workflow_id).toBe(workflowId);
    expect(run.input_json).toEqual({ title: 'Enable Starter Access', client: 'managed-client' });
    expect(engine.starts).toEqual([run.run_id]);

    const submission = await tenantTable(fixture.tenant, 'service_request_submissions')
      .where({ submission_id: result.submissionId })
      .first();

    expect(submission).toMatchObject({
      execution_status: 'succeeded',
      workflow_execution_id: run.run_id,
      created_ticket_id: null,
    });
  });

  it('T033: ticket-plus-workflow execution maps workflow inputs with submission data and created ticket id', async () => {
    const fixture = await createWorkflowFixture();
    const definitionId = uuidv4();
    const versionId = uuidv4();
    const workflowId = await createPublishedWorkflow(fixture.tenant, fixture.requesterUserId);

    await createPublishedDefinition({
      tenant: fixture.tenant,
      definitionId,
      versionId,
      executionProvider: 'ticket-plus-workflow',
      executionConfig: {
        workflowId,
        boardId: fixture.boardId,
        statusId: fixture.statusId,
        priorityId: fixture.priorityId,
        titleFieldKey: 'request_title',
        inputMapping: {
          ticketReference: 'ticketId',
          requestTitle: 'payload.request_title',
        },
      },
    });

    const result = await submitPortalServiceRequest({
      knex: db,
      tenant: fixture.tenant,
      definitionId,
      requesterUserId: fixture.requesterUserId,
      clientId: fixture.clientId,
      payload: {
        request_title: 'Provision VPN Access',
      },
    });

    expect(result.executionStatus).toBe('succeeded');
    expect(result.createdTicketId).toBeTruthy();

    const run = await getRun(fixture.tenant, result.workflowExecutionId!);
    expect(run).toBeTruthy();
    expect(run.input_json).toEqual({
      ticketReference: result.createdTicketId,
      requestTitle: 'Provision VPN Access',
    });

    const submission = await tenantTable(fixture.tenant, 'service_request_submissions')
      .where({ submission_id: result.submissionId })
      .first();

    expect(submission).toMatchObject({
      execution_status: 'succeeded',
      created_ticket_id: result.createdTicketId,
      workflow_execution_id: run.run_id,
    });
  });

  it('marks the submission failed with an error summary when the workflow is paused', async () => {
    const fixture = await createWorkflowFixture();
    const definitionId = uuidv4();
    const workflowId = await createPublishedWorkflow(fixture.tenant, fixture.requesterUserId, { isPaused: true });
    await createPublishedDefinition({
      tenant: fixture.tenant,
      definitionId,
      versionId: uuidv4(),
      executionProvider: 'workflow-only',
      executionConfig: { workflowId },
    });

    const result = await submitPortalServiceRequest({
      knex: db,
      tenant: fixture.tenant,
      definitionId,
      requesterUserId: fixture.requesterUserId,
      clientId: fixture.clientId,
      payload: { request_title: 'Paused' },
    });

    expect(result.executionStatus).toBe('failed');
    const submission = await tenantTable(fixture.tenant, 'service_request_submissions')
      .where({ submission_id: result.submissionId })
      .first();
    expect(submission.execution_status).toBe('failed');
    expect(submission.execution_error_summary).toContain('paused');
    expect(submission.workflow_execution_id).toBeNull();
    expect(engine.starts).toHaveLength(0);
  });

  it('marks the submission failed when the configured workflow does not exist', async () => {
    const fixture = await createWorkflowFixture();
    const definitionId = uuidv4();
    await createPublishedDefinition({
      tenant: fixture.tenant,
      definitionId,
      versionId: uuidv4(),
      executionProvider: 'workflow-only',
      executionConfig: { workflowId: uuidv4() },
    });

    const result = await submitPortalServiceRequest({
      knex: db,
      tenant: fixture.tenant,
      definitionId,
      requesterUserId: fixture.requesterUserId,
      clientId: fixture.clientId,
      payload: { request_title: 'Missing' },
    });

    expect(result.executionStatus).toBe('failed');
    const submission = await tenantTable(fixture.tenant, 'service_request_submissions')
      .where({ submission_id: result.submissionId })
      .first();
    expect(submission.execution_status).toBe('failed');
    expect(submission.execution_error_summary).toBeTruthy();
  });

  it('keeps the ticket and the FAILED run id when ticket-plus-workflow fails to launch', async () => {
    const fixture = await createWorkflowFixture();
    const definitionId = uuidv4();
    const workflowId = await createPublishedWorkflow(fixture.tenant, fixture.requesterUserId);
    await createPublishedDefinition({
      tenant: fixture.tenant,
      definitionId,
      versionId: uuidv4(),
      executionProvider: 'ticket-plus-workflow',
      executionConfig: {
        workflowId,
        boardId: fixture.boardId,
        statusId: fixture.statusId,
        priorityId: fixture.priorityId,
        titleFieldKey: 'request_title',
        inputMapping: { ticketReference: 'ticketId' },
      },
    });
    engine.failWith = new Error('connect ECONNREFUSED 127.0.0.1:7233');

    const result = await submitPortalServiceRequest({
      knex: db,
      tenant: fixture.tenant,
      definitionId,
      requesterUserId: fixture.requesterUserId,
      clientId: fixture.clientId,
      payload: { request_title: 'Partial failure' },
    });

    expect(result.executionStatus).toBe('failed');
    const submission = await tenantTable(fixture.tenant, 'service_request_submissions')
      .where({ submission_id: result.submissionId })
      .first();
    expect(submission.execution_status).toBe('failed');
    expect(submission.execution_error_summary).toBeTruthy();
    expect(submission.execution_error_summary).not.toContain('ECONNREFUSED');
    expect(submission.created_ticket_id).toBeTruthy();
    expect(submission.created_ticket_id).toBe(result.createdTicketId);
    const run = await getRun(fixture.tenant, submission.workflow_execution_id);
    expect(run).toMatchObject({ status: 'FAILED' });
  });

  it('does not start a second run when the same submission is launched twice', async () => {
    const fixture = await createWorkflowFixture();
    const workflowId = await createPublishedWorkflow(fixture.tenant, fixture.requesterUserId);
    const provider = (await getServiceRequestEnterpriseProviderRegistrations()).executionProviders!.find(
      (candidate) => candidate.key === 'workflow-only'
    )!;
    const context = {
      knex: db,
      tenant: fixture.tenant,
      definitionId: uuidv4(),
      definitionVersionId: uuidv4(),
      submissionId: uuidv4(),
      requesterUserId: fixture.requesterUserId,
      clientId: fixture.clientId,
      payload: { request_title: 'Twice' },
      formSchema: { fields: [] },
      config: { workflowId },
    };

    const first = await provider.execute(context);
    const second = await provider.execute(context);

    expect(first.status).toBe('succeeded');
    expect(second.workflowExecutionId).toBe(first.workflowExecutionId);
    expect(engine.starts).toHaveLength(1);
    const runs = await tenantTable(fixture.tenant, 'workflow_runs').where({ workflow_id: workflowId });
    expect(runs).toHaveLength(1);
  });

  it('does not fail the submission when an optional non-ticket field maps to null', async () => {
    const fixture = await createWorkflowFixture();
    const definitionId = uuidv4();
    const workflowId = await createPublishedWorkflow(fixture.tenant, fixture.requesterUserId);
    await createPublishedDefinition({
      tenant: fixture.tenant,
      definitionId,
      versionId: uuidv4(),
      executionProvider: 'ticket-plus-workflow',
      executionConfig: {
        workflowId,
        boardId: fixture.boardId,
        statusId: fixture.statusId,
        priorityId: fixture.priorityId,
        titleFieldKey: 'request_title',
        inputMapping: { ticketReference: 'ticketId', note: 'payload.missing_field' },
      },
    });

    const result = await submitPortalServiceRequest({
      knex: db,
      tenant: fixture.tenant,
      definitionId,
      requesterUserId: fixture.requesterUserId,
      clientId: fixture.clientId,
      payload: { request_title: 'Optional null' },
    });

    expect(result.executionStatus).toBe('succeeded');
    const run = await getRun(fixture.tenant, result.workflowExecutionId!);
    expect(run.input_json).toMatchObject({ ticketReference: result.createdTicketId });
  });

  it('T034: workflow execution failure keeps durable submission and marks execution status failed', async () => {
    const fixture = await createWorkflowFixture();
    const definitionId = uuidv4();
    const versionId = uuidv4();

    await createPublishedDefinition({
      tenant: fixture.tenant,
      definitionId,
      versionId,
      executionProvider: 'workflow-only',
      executionConfig: {
        workflowId: 'wf-failing-startup',
        simulateFailure: true,
      },
    });

    const result = await submitPortalServiceRequest({
      knex: db,
      tenant: fixture.tenant,
      definitionId,
      requesterUserId: fixture.requesterUserId,
      clientId: fixture.clientId,
      payload: {
        request_title: 'Run Failing Workflow',
      },
    });

    expect(result.executionStatus).toBe('failed');

    const submission = await tenantTable(fixture.tenant, 'service_request_submissions')
      .where({ submission_id: result.submissionId })
      .first();

    expect(submission).toBeTruthy();
    expect(submission.execution_status).toBe('failed');
    expect(submission.workflow_execution_id).toBeNull();
    expect(submission.execution_error_summary).toContain('Workflow startup failed');
  });

  it('T035: workflow-backed submissions expose workflow references in request history views', async () => {
    const fixture = await createWorkflowFixture();
    const definitionId = uuidv4();
    const versionId = uuidv4();
    const workflowId = await createPublishedWorkflow(fixture.tenant, fixture.requesterUserId);

    await createPublishedDefinition({
      tenant: fixture.tenant,
      definitionId,
      versionId,
      executionProvider: 'workflow-only',
      executionConfig: {
        workflowId,
      },
    });

    const result = await submitPortalServiceRequest({
      knex: db,
      tenant: fixture.tenant,
      definitionId,
      requesterUserId: fixture.requesterUserId,
      clientId: fixture.clientId,
      payload: {
        request_title: 'History Reference Check',
      },
    });

    expect(result.executionStatus).toBe('succeeded');
    expect(result.workflowExecutionId).toBeTruthy();

    const clientDetail = await getClientServiceRequestSubmissionDetail(
      db,
      fixture.tenant,
      clientReadScope(fixture.tenant, fixture.clientId),
      result.submissionId
    );
    // The client DTO deliberately carries no internal workflow reference.
    expect(clientDetail).not.toBeNull();
    expect(clientDetail).not.toHaveProperty('workflow_execution_id');

    const adminDetail = await getServiceRequestSubmissionDetailForDefinition(
      db,
      fixture.tenant,
      definitionId,
      result.submissionId
    );
    expect(adminDetail?.workflow_execution_id).toBe(result.workflowExecutionId);
  });

  /**
   * What the real callers (client-portal action, MSP on-behalf action, API controller) do:
   * record the submission inside a transaction, then execute on the plain connection once
   * that transaction has committed.
   */
  async function submitLikeCaller(
    fixture: WorkflowFixture,
    definitionId: string,
    payload: Record<string, unknown>
  ) {
    const recorded = await withTransaction(db, (trx) =>
      submitPortalServiceRequest({
        knex: trx,
        tenant: fixture.tenant,
        definitionId,
        requesterUserId: fixture.requesterUserId,
        clientId: fixture.clientId,
        payload,
        deferExecution: true,
      })
    );
    return { recorded, settle: () => recorded.runDeferredExecution!(db) };
  }

  /** Reads through a separate connection, as the Temporal worker's admin connection does. */
  function observeFromEngine(tenant: string, submissionIdRef: { id?: string }) {
    const observed: Array<{ runVisible: boolean; submissionVisible: boolean; ticketCount: number }> = [];
    engine.onStart = async (runId) => {
      const other = await createTestDbConnection({ runSeeds: false, recreate: false });
      try {
        const runRow = await tenantDb(other, tenant).table('workflow_runs').where({ run_id: runId }).first();
        const submissionRow = submissionIdRef.id
          ? await tenantDb(other, tenant).table('service_request_submissions')
              .where({ submission_id: submissionIdRef.id }).first()
          : undefined;
        const tickets = await tenantDb(other, tenant).table('tickets').select('ticket_id');
        observed.push({
          runVisible: Boolean(runRow),
          submissionVisible: Boolean(submissionRow),
          ticketCount: tickets.length,
        });
      } finally {
        await other.destroy();
      }
    };
    return observed;
  }

  it('workflow-only: the run and submission are committed before the engine is started', async () => {
    const fixture = await createWorkflowFixture();
    const definitionId = uuidv4();
    const workflowId = await createPublishedWorkflow(fixture.tenant, fixture.requesterUserId);
    await createPublishedDefinition({
      tenant: fixture.tenant,
      definitionId,
      versionId: uuidv4(),
      executionProvider: 'workflow-only',
      executionConfig: { workflowId },
    });
    const ref: { id?: string } = {};
    const observed = observeFromEngine(fixture.tenant, ref);

    const { recorded, settle } = await submitLikeCaller(fixture, definitionId, { request_title: 'Visible' });
    ref.id = recorded.submissionId;
    expect(recorded.executionStatus).toBe('pending');
    expect(engine.starts).toHaveLength(0);
    const result = await settle();

    expect(result.executionStatus).toBe('succeeded');
    expect(observed).toEqual([{ runVisible: true, submissionVisible: true, ticketCount: 0 }]);
  });

  it('ticket-plus-workflow: the ticket, run and submission are committed before the engine is started', async () => {
    const fixture = await createWorkflowFixture();
    const definitionId = uuidv4();
    const workflowId = await createPublishedWorkflow(fixture.tenant, fixture.requesterUserId);
    await createPublishedDefinition({
      tenant: fixture.tenant,
      definitionId,
      versionId: uuidv4(),
      executionProvider: 'ticket-plus-workflow',
      executionConfig: {
        workflowId,
        boardId: fixture.boardId,
        statusId: fixture.statusId,
        priorityId: fixture.priorityId,
        titleFieldKey: 'request_title',
        inputMapping: { ticketReference: 'ticketId' },
      },
    });
    const ref: { id?: string } = {};
    const observed = observeFromEngine(fixture.tenant, ref);

    const { recorded, settle } = await submitLikeCaller(fixture, definitionId, { request_title: 'Visible ticket' });
    ref.id = recorded.submissionId;
    const result = await settle();

    expect(result.executionStatus).toBe('succeeded');
    expect(result.createdTicketId).toBeTruthy();
    expect(observed).toEqual([{ runVisible: true, submissionVisible: true, ticketCount: 1 }]);
  });

  it('license-order: the deferred execution still returns the checkout redirect and stores the session', async () => {
    const fixture = await createWorkflowFixture();
    const definitionId = uuidv4();
    await createPublishedDefinition({
      tenant: fixture.tenant,
      definitionId,
      versionId: uuidv4(),
      executionProvider: 'license-order-stripe',
      executionConfig: {},
    });
    checkout.calls.length = 0;

    const { recorded, settle } = await submitLikeCaller(fixture, definitionId, {
      request_title: 'Pro licence',
      tier: 'pro',
      seats: '5',
      transport: 'online',
    });
    expect(recorded.executionStatus).toBe('pending');
    expect(recorded.redirectUrl).toBeUndefined();
    const result = await settle();

    expect(result.executionStatus).toBe('succeeded');
    expect(result.redirectUrl).toBe('https://checkout.stripe.com/c/pay/cs_test_review');
    expect(checkout.calls).toEqual([{ submissionId: recorded.submissionId }]);
    expect(engine.starts).toHaveLength(0);
    const submission = await tenantTable(fixture.tenant, 'service_request_submissions')
      .where({ submission_id: recorded.submissionId })
      .first();
    expect(submission).toMatchObject({
      execution_status: 'succeeded',
      workflow_execution_id: 'stripe_session_cs_test_review',
    });
  });

  it('marks the submission failed when a duplicate launch finds a FAILED run', async () => {
    const fixture = await createWorkflowFixture();
    const definitionId = uuidv4();
    const workflowId = await createPublishedWorkflow(fixture.tenant, fixture.requesterUserId);
    await createPublishedDefinition({
      tenant: fixture.tenant,
      definitionId,
      versionId: uuidv4(),
      executionProvider: 'workflow-only',
      executionConfig: { workflowId },
    });

    const { recorded, settle } = await submitLikeCaller(fixture, definitionId, { request_title: 'Dup' });
    // A run for this submission already exists from an earlier attempt and ended FAILED.
    const failedRunId = uuidv4();
    const now = new Date().toISOString();
    await tenantTable(fixture.tenant, 'workflow_runs').insert({
      run_id: failedRunId,
      workflow_id: workflowId,
      workflow_version: 1,
      tenant: fixture.tenant,
      status: 'FAILED',
      input_json: {},
      trigger_fire_key: `service-request:${recorded.submissionId}`,
      error_json: { message: 'engine rejected the run', stage: 'launch' },
      started_at: now,
      completed_at: now,
    });

    const result = await settle();

    expect(result.executionStatus).toBe('failed');
    expect(result.workflowExecutionId).toBe(failedRunId);
    expect(engine.starts).toHaveLength(0);
    const submission = await tenantTable(fixture.tenant, 'service_request_submissions')
      .where({ submission_id: recorded.submissionId })
      .first();
    expect(submission.execution_status).toBe('failed');
    expect(submission.workflow_execution_id).toBe(failedRunId);
    expect(submission.execution_error_summary).toContain('FAILED');
  });

  it('settles as failed, keeping the ticket and run ids, when saving the succeeded outcome throws once', async () => {
    const fixture = await createWorkflowFixture();
    const definitionId = uuidv4();
    const workflowId = await createPublishedWorkflow(fixture.tenant, fixture.requesterUserId);
    await createPublishedDefinition({
      tenant: fixture.tenant,
      definitionId,
      versionId: uuidv4(),
      executionProvider: 'ticket-plus-workflow',
      executionConfig: {
        workflowId,
        boardId: fixture.boardId,
        statusId: fixture.statusId,
        priorityId: fixture.priorityId,
        titleFieldKey: 'request_title',
        inputMapping: {},
      },
    });

    const { recorded, settle } = await submitLikeCaller(fixture, definitionId, { request_title: 'Flaky save' });
    auditFault.failSucceededTimes = 1;
    const result = await settle();

    expect(result.executionStatus).toBe('failed');
    expect(result.createdTicketId).toBeTruthy();
    expect(result.workflowExecutionId).toBeTruthy();
    const submission = await tenantTable(fixture.tenant, 'service_request_submissions')
      .where({ submission_id: recorded.submissionId })
      .first();
    expect(submission.execution_status).toBe('failed');
    expect(submission.created_ticket_id).toBe(result.createdTicketId);
    expect(submission.workflow_execution_id).toBe(result.workflowExecutionId);
  });

  it('a retry with the same clientSubmissionKey through the deferred path creates one submission, ticket and run', async () => {
    const fixture = await createWorkflowFixture();
    const definitionId = uuidv4();
    const workflowId = await createPublishedWorkflow(fixture.tenant, fixture.requesterUserId);
    await createPublishedDefinition({
      tenant: fixture.tenant,
      definitionId,
      versionId: uuidv4(),
      executionProvider: 'ticket-plus-workflow',
      executionConfig: {
        workflowId,
        boardId: fixture.boardId,
        statusId: fixture.statusId,
        priorityId: fixture.priorityId,
        titleFieldKey: 'request_title',
        inputMapping: {},
      },
    });
    const clientSubmissionKey = uuidv4();
    const submitOnce = async () => {
      const recorded = await withTransaction(db, (trx) =>
        submitPortalServiceRequest({
          knex: trx,
          tenant: fixture.tenant,
          definitionId,
          requesterUserId: fixture.requesterUserId,
          clientId: fixture.clientId,
          payload: { request_title: 'Double click' },
          clientSubmissionKey,
          deferExecution: true,
        })
      );
      return recorded.runDeferredExecution ? recorded.runDeferredExecution(db) : recorded;
    };

    const first = await submitOnce();
    const second = await submitOnce();

    expect(second.submissionId).toBe(first.submissionId);
    const count = async (table: string) =>
      Number((await tenantTable(fixture.tenant, table).count<{ count: string }[]>('* as count'))[0].count);
    expect(await count('service_request_submissions')).toBe(1);
    expect(await count('tickets')).toBe(1);
    expect(await count('workflow_runs')).toBe(1);
  });
});
