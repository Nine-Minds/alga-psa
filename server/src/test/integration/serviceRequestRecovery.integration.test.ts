/**
 * Recovery of service requests left 'pending' by a stopped process.
 *
 * A stop is simulated by leaving the database as a dead process would (the
 * submission recorded, the side effect partly done, no outcome) and then moving
 * its lease into the past. Only the Temporal hand-off, Stripe and the event bus
 * are stubbed; providers, launcher, sweep and rows are real.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  cleanupServiceRequestTenants,
  createPublishedDefinition,
  createPublishedWorkflow,
  createWorkflowFixture,
  initServiceRequestFixtures,
  tenantTable,
  type WorkflowFixture,
} from '../../../test-utils/serviceRequestWorkflowFixtures';
import {
  cancelServiceRequestSubmission,
  submitPortalServiceRequest,
} from '../../lib/service-requests/submissionService';
import { getServiceRequestSubmissionDetailForDefinition } from '../../lib/service-requests/submissionHistory';
import {
  MAX_EXECUTION_ATTEMPTS,
  recoverPendingServiceRequestSubmissions,
  tenantsWithRecoverableServiceRequests,
} from '../../lib/service-requests/submissionRecovery';
import {
  registerServiceRequestProviders,
  resetServiceRequestProviderRegistry,
} from '../../lib/service-requests/providers/registry';
import { ticketOnlyExecutionProvider } from '../../lib/service-requests/providers/builtins/ticketOnlyExecutionProvider';
import { serviceRequestRecoveryHandler } from '../../lib/jobs/handlers/serviceRequestRecoveryHandler';
import { getServiceRequestEnterpriseProviderRegistrations } from '../../../../ee/server/src/lib/service-requests/providers';

const engine = vi.hoisted(() => ({
  /** Runs the engine holds; a repeated start of one is accepted without running it again. */
  received: new Set<string>(),
  starts: [] as string[],
  failWith: null as Error | null,
  onStart: null as null | (() => Promise<void>),
}));
vi.mock('@alga-psa/workflows/lib/workflowRuntimeV2Temporal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/workflows/lib/workflowRuntimeV2Temporal')>();
  return {
    ...actual,
    startWorkflowRuntimeV2TemporalRun: vi.fn(async (params: { runId: string }) => {
      if (engine.onStart) await engine.onStart();
      if (engine.failWith) throw engine.failWith;
      const workflowId = `workflow-runtime-v2:run:${params.runId}`;
      if (engine.received.has(params.runId)) return { workflowId, firstExecutionRunId: null };
      engine.received.add(params.runId);
      engine.starts.push(params.runId);
      return { workflowId, firstExecutionRunId: `temporal-exec-${params.runId}` };
    }),
  };
});

const stripe = vi.hoisted(() => ({
  calls: [] as Array<{ params: any; options: any }>,
  retrieved: [] as string[],
}));
vi.mock('stripe', () => ({
  default: class {
    checkout = {
      sessions: {
        create: async (params: any, options: any) => {
          stripe.calls.push({ params, options });
          return { id: 'cs_test_recovery', url: 'https://checkout.stripe.com/c/pay/cs_test_recovery' };
        },
        retrieve: async (id: string) => {
          stripe.retrieved.push(id);
          return { id, status: 'open', payment_status: 'unpaid', expires_at: Math.floor(Date.now() / 1000) + 3600 };
        },
      },
    };
  },
}));

const published = vi.hoisted(() => ({
  submitted: [] as Array<{ submissionId: string; executionStatus: string }>,
  searchUpdates: [] as Array<{ submissionId: string; executionStatus: string }>,
}));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/event-bus/publishers')>();
  return {
    ...actual,
    publishEvent: vi.fn(async (event: any) => {
      if (event.eventType === 'SERVICE_REQUEST_SUBMISSION_UPDATED') {
        published.searchUpdates.push({
          submissionId: event.payload.submissionId,
          executionStatus: event.payload.executionStatus,
        });
      }
    }),
    publishWorkflowEvent: vi.fn(async (event: any) => {
      if (event.eventType === 'SERVICE_REQUEST_SUBMITTED') {
        published.submitted.push({
          submissionId: event.payload.submissionId,
          executionStatus: event.payload.executionStatus,
        });
      }
    }),
  };
});

/** Makes saving a succeeded outcome fail, so an attempt ends without recording one. */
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

// For the job handler: the suite's connection, and the Enterprise providers as the EE build resolves them.
const job = vi.hoisted(() => ({ knex: null as any, enterpriseAvailable: true }));
vi.mock('server/src/lib/db/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('server/src/lib/db/db')>();
  return { ...actual, getConnection: vi.fn(async () => job.knex) };
});
vi.mock('../../lib/service-requests/providers/enterpriseEntry', () => ({
  loadEnterpriseServiceRequestProviderRegistrations: vi.fn(async () =>
    job.enterpriseAvailable ? getServiceRequestEnterpriseProviderRegistrations() : null
  ),
}));

type Mode = 'ticket-only' | 'workflow-only' | 'ticket-plus-workflow' | 'license-order-stripe';

interface Scenario {
  fixture: WorkflowFixture;
  definitionId: string;
  workflowId: string;
}

let db: Knex;

async function createScenario(mode: Mode): Promise<Scenario> {
  const fixture = await createWorkflowFixture();
  const definitionId = uuidv4();
  const workflowId = await createPublishedWorkflow(fixture.tenant, fixture.requesterUserId);
  await createPublishedDefinition({
    tenant: fixture.tenant,
    definitionId,
    versionId: uuidv4(),
    executionProvider: mode,
    executionConfig: {
      workflowId,
      boardId: fixture.boardId,
      statusId: fixture.statusId,
      priorityId: fixture.priorityId,
      titleFieldKey: 'request_title',
      inputMapping: mode === 'ticket-plus-workflow' ? { ticketReference: 'ticketId' } : {},
    },
  });
  return { fixture, definitionId, workflowId };
}

/** Records a submission as the real callers do, and leaves its execution to the test. */
async function record(scenario: Scenario) {
  const { fixture, definitionId } = scenario;
  const recorded = await withTransaction(db, (trx) =>
    submitPortalServiceRequest({
      knex: trx,
      tenant: fixture.tenant,
      definitionId,
      requesterUserId: fixture.requesterUserId,
      clientId: fixture.clientId,
      payload: { request_title: 'Recover me' },
      deferExecution: true,
    })
  );
  return { id: recorded.submissionId, execute: () => recorded.runDeferredExecution!(db) };
}

/** A license order: the fixture's form has no order questions, so the answers are stored directly. */
async function recordOrder(scenario: Scenario) {
  const recorded = await record(scenario);
  await tenantTable(scenario.fixture.tenant, 'service_request_submissions')
    .where({ submission_id: recorded.id })
    .update({ submitted_payload: { tier: 'pro', seats: '5', transport: 'connected-monthly' } });
  return recorded;
}

/** The context the provider would get, for doing part of an attempt by hand. */
async function providerContext(scenario: Scenario, submissionId: string) {
  const { fixture } = scenario;
  const row = await submissionRow(scenario, submissionId);
  const version = await tenantTable(fixture.tenant, 'service_request_definition_versions')
    .where({ version_id: row.definition_version_id })
    .first();
  return {
    knex: db,
    tenant: fixture.tenant,
    definitionId: scenario.definitionId,
    definitionVersionId: row.definition_version_id,
    submissionId,
    requesterUserId: fixture.requesterUserId,
    clientId: fixture.clientId,
    payload: row.submitted_payload,
    formSchema: version.form_schema_snapshot,
    config: version.execution_config,
  };
}

const past = (ms = 60_000) => new Date(Date.now() - ms);

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60_000;

/** Backdates a submission and makes it due, as a tracked attempt or as one with no lease. */
async function makeDue(
  scenario: Scenario,
  submissionId: string,
  { ageMs, leased = true }: { ageMs: number; leased?: boolean }
) {
  await tenantTable(scenario.fixture.tenant, 'service_request_submissions')
    .where({ submission_id: submissionId })
    .update({
      created_at: past(ageMs),
      execution_lease_until: leased ? past() : null,
      execution_next_retry_at: leased ? past() : null,
      ...(leased ? {} : { execution_attempts: 0, execution_last_attempt_at: null }),
    });
}

async function expireLease(scenario: Scenario, submissionId: string) {
  await tenantTable(scenario.fixture.tenant, 'service_request_submissions')
    .where({ submission_id: submissionId })
    .update({ execution_lease_until: past(), execution_next_retry_at: past() });
}

const sweep = (scenario: Scenario, knex: Knex = db) =>
  recoverPendingServiceRequestSubmissions({ knex, tenant: scenario.fixture.tenant });

const submissionRow = (scenario: Scenario, submissionId: string) =>
  tenantTable(scenario.fixture.tenant, 'service_request_submissions')
    .where({ submission_id: submissionId })
    .first();

const tickets = (scenario: Scenario) => tenantTable(scenario.fixture.tenant, 'tickets').select('ticket_id');
const runs = (scenario: Scenario) => tenantTable(scenario.fixture.tenant, 'workflow_runs').select('*');

async function outcomeAudits(scenario: Scenario, submissionId: string) {
  const rows = await tenantTable(scenario.fixture.tenant, 'audit_logs')
    .where({ record_id: submissionId })
    .whereIn('operation', [
      'service_request_submission_execution_succeeded',
      'service_request_submission_execution_failed',
    ])
    .select('operation');
  return rows.map((row: { operation: string }) => row.operation.replace('service_request_submission_execution_', ''));
}

/** A run recorded by an attempt that died around the engine hand-off. */
async function insertRecordedRun(scenario: Scenario, submissionId: string, recordedEngineId: boolean) {
  const runId = uuidv4();
  await tenantTable(scenario.fixture.tenant, 'workflow_runs').insert({
    run_id: runId,
    tenant: scenario.fixture.tenant,
    workflow_id: scenario.workflowId,
    workflow_version: 1,
    status: 'RUNNING',
    engine: 'temporal',
    input_json: {},
    trigger_fire_key: `service-request:${submissionId}`,
    temporal_workflow_id: recordedEngineId ? `workflow-runtime-v2:run:${runId}` : null,
    started_at: new Date().toISOString(),
  });
  return runId;
}

/** Holds the first caller until released; `reached` resolves when it gets there. */
function gate() {
  let release!: () => void;
  let arrived!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<void>((resolve) => { arrived = resolve; });
  let used = false;
  const pass = async () => {
    if (used) return;
    used = true;
    arrived();
    await released;
  };
  return { pass, reached, release };
}

describe('service request execution recovery', () => {
  beforeAll(async () => {
    db = await createTestDbConnection({ runSeeds: false });
    job.knex = db;
    await initServiceRequestFixtures(db);
    process.env.ALGA_LICENSE_DISTRIBUTION_ENABLED = 'true';
    process.env.STRIPE_SECRET_KEY = 'sk_test_recovery';
    process.env.STRIPE_APPLIANCE_PRO_CONNECTED_MONTHLY_PRICE_ID = 'price_test_recovery';
  });

  beforeEach(async () => {
    resetServiceRequestProviderRegistry();
    registerServiceRequestProviders(await getServiceRequestEnterpriseProviderRegistrations());
    engine.received.clear();
    engine.starts.length = 0;
    engine.failWith = null;
    engine.onStart = null;
    stripe.calls.length = 0;
  stripe.retrieved.length = 0;
    published.submitted.length = 0;
    published.searchUpdates.length = 0;
    auditFault.failSucceededTimes = 0;
    job.enterpriseAvailable = true;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await cleanupServiceRequestTenants();
  });

  afterAll(async () => {
    resetServiceRequestProviderRegistry();
    await db?.destroy();
  });

  describe('a stop between saving and executing', () => {
    it.each([
      ['ticket-only', 1, 0],
      ['workflow-only', 0, 1],
      ['ticket-plus-workflow', 1, 1],
    ] as const)('%s: one sweep finishes the request', async (mode, ticketCount, runCount) => {
      const scenario = await createScenario(mode);
      const { id } = await record(scenario);

      await expect(sweep(scenario)).resolves.toEqual({ retried: 0, completed: 0, abandoned: 0, errors: 0 });
      await expireLease(scenario, id);
      await expect(sweep(scenario)).resolves.toEqual({ retried: 1, completed: 0, abandoned: 0, errors: 0 });
      await expect(sweep(scenario)).resolves.toEqual({ retried: 0, completed: 0, abandoned: 0, errors: 0 });

      const row = await submissionRow(scenario, id);
      expect(row).toMatchObject({
        execution_status: 'succeeded',
        execution_attempts: 2,
        execution_lease_until: null,
        execution_next_retry_at: null,
      });
      expect(await tickets(scenario)).toHaveLength(ticketCount);
      expect(await runs(scenario)).toHaveLength(runCount);
      expect(engine.starts).toHaveLength(runCount);
      expect(stripe.calls).toHaveLength(0);
      expect(await outcomeAudits(scenario, id)).toEqual(['succeeded']);
      expect(published.submitted).toEqual([{ submissionId: id, executionStatus: 'succeeded' }]);
    });
  });

  describe('a stop after the ticket was created', () => {
    it.each(['ticket-only', 'ticket-plus-workflow'] as const)('%s: keeps that ticket', async (mode) => {
      const scenario = await createScenario(mode);
      const { id } = await record(scenario);
      const done = await ticketOnlyExecutionProvider.execute(await providerContext(scenario, id));
      expect(done.status).toBe('succeeded');
      expect((await submissionRow(scenario, id)).execution_status).toBe('pending');

      await expireLease(scenario, id);
      await sweep(scenario);

      const row = await submissionRow(scenario, id);
      expect(row).toMatchObject({ execution_status: 'succeeded', created_ticket_id: done.createdTicketId });
      expect(await tickets(scenario)).toHaveLength(1);
      const created = await runs(scenario);
      expect(created).toHaveLength(mode === 'ticket-plus-workflow' ? 1 : 0);
      if (mode === 'ticket-plus-workflow') {
        expect(created[0].input_json).toEqual({ ticketReference: done.createdTicketId });
        expect(row.workflow_execution_id).toBe(created[0].run_id);
        expect(engine.starts).toEqual([created[0].run_id]);
      }
    });
  });

  describe('a stop after the run was recorded', () => {
    it.each([
      ['before the engine received it', false, false, 1],
      ['after the engine received it, before that was recorded', true, false, 0],
      ['after the engine id was recorded', true, true, 0],
    ] as const)('%s: keeps one run', async (_name, engineHasIt, recordedEngineId, newStarts) => {
      const scenario = await createScenario('workflow-only');
      const { id } = await record(scenario);
      const runId = await insertRecordedRun(scenario, id, recordedEngineId);
      if (engineHasIt) engine.received.add(runId);

      await expireLease(scenario, id);
      await sweep(scenario);

      expect(await submissionRow(scenario, id)).toMatchObject({
        execution_status: 'succeeded',
        workflow_execution_id: runId,
      });
      const [run, ...others] = await runs(scenario);
      expect(others).toEqual([]);
      expect(run).toMatchObject({
        run_id: runId,
        status: 'RUNNING',
        temporal_workflow_id: `workflow-runtime-v2:run:${runId}`,
      });
      expect(engine.starts).toHaveLength(newStarts);
    });

    it('does not fail the run while the engine is unreachable, and finishes once it is back', async () => {
      const scenario = await createScenario('workflow-only');
      const { id } = await record(scenario);
      const runId = await insertRecordedRun(scenario, id, false);
      engine.failWith = new Error('connect ECONNREFUSED 127.0.0.1:7233');

      await expireLease(scenario, id);
      await sweep(scenario);

      expect(await submissionRow(scenario, id)).toMatchObject({
        execution_status: 'pending',
        workflow_execution_id: runId,
      });
      expect((await runs(scenario))[0].status).toBe('RUNNING');

      engine.failWith = null;
      await expireLease(scenario, id);
      await sweep(scenario);

      expect((await submissionRow(scenario, id)).execution_status).toBe('succeeded');
      expect(await runs(scenario)).toHaveLength(1);
      expect(engine.starts).toEqual([runId]);
    });

    it('fails the request when the engine refuses the recorded run', async () => {
      const scenario = await createScenario('workflow-only');
      const { id } = await record(scenario);
      const runId = await insertRecordedRun(scenario, id, false);
      engine.failWith = new Error('workflow type is not registered');

      await expireLease(scenario, id);
      await sweep(scenario);

      expect(await submissionRow(scenario, id)).toMatchObject({
        execution_status: 'failed',
        workflow_execution_id: runId,
        execution_error_summary: 'The workflow could not be started.',
      });
      expect((await runs(scenario))[0].status).toBe('FAILED');
    });
  });

  describe('a request left unfinished for more than 7 days', () => {
    const cases = (['ticket-only', 'workflow-only', 'ticket-plus-workflow'] as const).flatMap(
      (mode) => [[mode, 'with a lease', true], [mode, 'with no lease', false]] as const
    );

    it.each(cases)('%s %s, just over: fails without running anything', async (mode, _name, leased) => {
      const scenario = await createScenario(mode);
      const { id } = await record(scenario);
      await makeDue(scenario, id, { ageMs: SEVEN_DAYS_MS + 60_000, leased });

      await expect(sweep(scenario)).resolves.toEqual({ retried: 0, completed: 0, abandoned: 1, errors: 0 });

      const row = await submissionRow(scenario, id);
      expect(row).toMatchObject({
        execution_status: 'failed',
        execution_lease_until: null,
        execution_next_retry_at: null,
      });
      expect(row.execution_error_summary).toBe(
        'This request was left unfinished for more than 7 days, so it was not run automatically. '
          + 'Check whether the work is still needed before submitting it again.'
      );
      expect(await tickets(scenario)).toHaveLength(0);
      expect(await runs(scenario)).toHaveLength(0);
      expect(engine.starts).toHaveLength(0);
      expect(await outcomeAudits(scenario, id)).toEqual(['failed']);
      expect(published.searchUpdates).toEqual([{ submissionId: id, executionStatus: 'failed' }]);
      expect(published.submitted).toEqual([]);
    });

    it.each(cases)('%s %s, just under: is recovered', async (mode, _name, leased) => {
      const scenario = await createScenario(mode);
      const { id } = await record(scenario);
      await makeDue(scenario, id, { ageMs: SEVEN_DAYS_MS - 60_000, leased });

      await expect(sweep(scenario)).resolves.toEqual({ retried: 1, completed: 0, abandoned: 0, errors: 0 });

      expect((await submissionRow(scenario, id)).execution_status).toBe('succeeded');
      expect(await tickets(scenario)).toHaveLength(mode === 'workflow-only' ? 0 : 1);
      expect(await runs(scenario)).toHaveLength(mode === 'ticket-only' ? 0 : 1);
      expect(engine.starts).toHaveLength(mode === 'ticket-only' ? 0 : 1);
      expect(published.submitted).toEqual([{ submissionId: id, executionStatus: 'succeeded' }]);
    });

    it.each(['ticket-only', 'ticket-plus-workflow'] as const)(
      '%s: keeps and mentions the ticket already recorded',
      async (mode) => {
        const scenario = await createScenario(mode);
        const { id } = await record(scenario);
        const done = await ticketOnlyExecutionProvider.execute(await providerContext(scenario, id));
        await makeDue(scenario, id, { ageMs: SEVEN_DAYS_MS + 60_000 });

        await sweep(scenario);

        const row = await submissionRow(scenario, id);
        expect(row).toMatchObject({ execution_status: 'failed', created_ticket_id: done.createdTicketId });
        expect(row.execution_error_summary).toContain('A ticket is already recorded on it.');
        expect(row.execution_error_summary).not.toContain('workflow run');
        expect(await tickets(scenario)).toHaveLength(1);
        expect(await runs(scenario)).toHaveLength(0);
        expect(published.submitted).toEqual([]);
      }
    );

    it('keeps and mentions a workflow run already recorded', async () => {
      const scenario = await createScenario('workflow-only');
      const { id } = await record(scenario);
      const runId = await insertRecordedRun(scenario, id, false);
      await tenantTable(scenario.fixture.tenant, 'service_request_submissions')
        .where({ submission_id: id })
        .update({ workflow_execution_id: runId });
      await makeDue(scenario, id, { ageMs: SEVEN_DAYS_MS + 60_000 });

      await sweep(scenario);

      const row = await submissionRow(scenario, id);
      expect(row).toMatchObject({ execution_status: 'failed', workflow_execution_id: runId });
      expect(row.execution_error_summary).toContain('A workflow run is already recorded on it.');
      expect(await runs(scenario)).toHaveLength(1);
      expect(engine.starts).toHaveLength(0);
    });
  });

  describe('license orders', () => {
    const INTERRUPTED =
      'This license order was interrupted before the customer was sent to the payment page. '
      + 'Check Stripe for this request. If it was not paid, the customer can order again.';

    async function interruptedOrder(stamp: string | null) {
      const scenario = await createScenario('license-order-stripe');
      vi.stubEnv('MASTER_BILLING_TENANT_ID', scenario.fixture.tenant);
      const { id } = await recordOrder(scenario);
      await tenantTable(scenario.fixture.tenant, 'service_request_submissions')
        .where({ submission_id: id })
        .update({ workflow_execution_id: stamp });
      return { scenario, id };
    }

    it.each([
      ['with no stamp', null, 'failed'],
      ['with an issued license', 'license-issued-ABC', 'succeeded'],
    ] as const)('an interrupted order %s settles without calling Stripe', async (_name, stamp, status) => {
      const { scenario, id } = await interruptedOrder(stamp);
      await expireLease(scenario, id);

      await expect(sweep(scenario)).resolves.toEqual({
        retried: 0,
        completed: status === 'succeeded' ? 1 : 0,
        abandoned: status === 'failed' ? 1 : 0,
        errors: 0,
      });

      expect(await submissionRow(scenario, id)).toMatchObject({
        execution_status: status,
        execution_error_summary: status === 'failed' ? INTERRUPTED : null,
        workflow_execution_id: stamp,
      });
      expect(stripe.calls).toHaveLength(0);
      expect(await outcomeAudits(scenario, id)).toEqual([status]);
      expect(published.submitted).toEqual([{ submissionId: id, executionStatus: status }]);
    });

    it.each([
      ['recent', 0],
      ['over 7 days old', SEVEN_DAYS_MS + 60_000],
    ])('an interrupted %s order with a checkout stamp waits for payment and asks Stripe', async (_name, ageMs) => {
      const { scenario, id } = await interruptedOrder('stripe_session_cs_earlier');
      await makeDue(scenario, id, { ageMs });

      await expect(sweep(scenario)).resolves.toEqual({ retried: 0, completed: 0, abandoned: 0, errors: 0 });

      expect(await submissionRow(scenario, id)).toMatchObject({
        execution_status: 'awaiting_payment',
        execution_error_summary: null,
        workflow_execution_id: 'stripe_session_cs_earlier',
      });
      expect(stripe.retrieved).toEqual(['cs_earlier']);
      expect(stripe.calls).toHaveLength(0);
      expect(published.submitted).toEqual([]);
    });

    it.each([null])(
      'an unissued order over 7 days old (stamp %s) gives both reasons',
      async (stamp) => {
        const { scenario, id } = await interruptedOrder(stamp);
        await makeDue(scenario, id, { ageMs: SEVEN_DAYS_MS + 60_000 });

        await sweep(scenario);

        const row = await submissionRow(scenario, id);
        expect(row).toMatchObject({ execution_status: 'failed', workflow_execution_id: stamp });
        expect(row.execution_error_summary).toBe(
          'This request was left unfinished for more than 7 days, so it was not run automatically. '
            + `Check whether the work is still needed before submitting it again. ${INTERRUPTED}`
        );
        expect(stripe.calls).toHaveLength(0);
        expect(published.searchUpdates).toEqual([{ submissionId: id, executionStatus: 'failed' }]);
        expect(published.submitted).toEqual([]);
      }
    );

    it('an issued order over 7 days old succeeds without announcing a submission', async () => {
      const { scenario, id } = await interruptedOrder('license-issued-ABC');
      await makeDue(scenario, id, { ageMs: SEVEN_DAYS_MS + 60_000, leased: false });

      await expect(sweep(scenario)).resolves.toEqual({ retried: 0, completed: 1, abandoned: 0, errors: 0 });

      expect((await submissionRow(scenario, id)).execution_status).toBe('succeeded');
      expect(stripe.calls).toHaveLength(0);
      expect(published.searchUpdates).toEqual([{ submissionId: id, executionStatus: 'succeeded' }]);
      expect(published.submitted).toEqual([]);
    });

    it('an issued order with its attempts used up succeeds', async () => {
      const { scenario, id } = await interruptedOrder('license-issued-ABC');
      await tenantTable(scenario.fixture.tenant, 'service_request_submissions')
        .where({ submission_id: id })
        .update({ execution_attempts: MAX_EXECUTION_ATTEMPTS });
      await expireLease(scenario, id);

      await expect(sweep(scenario)).resolves.toEqual({ retried: 0, completed: 1, abandoned: 0, errors: 0 });

      expect((await submissionRow(scenario, id)).execution_status).toBe('succeeded');
      expect(stripe.calls).toHaveLength(0);
    });

    it('a live order sends Stripe an idempotency key for the submission', async () => {
      const { scenario, id } = await interruptedOrder(null);
      const provider = (await getServiceRequestEnterpriseProviderRegistrations()).executionProviders!
        .find((candidate) => candidate.key === 'license-order-stripe')!;

      // The live submit's call; the fixture's form has no order questions to submit through.
      await expect(provider.execute(await providerContext(scenario, id))).resolves.toMatchObject({
        status: 'awaiting_payment',
        workflowExecutionId: 'stripe_session_cs_test_recovery',
        redirectUrl: 'https://checkout.stripe.com/c/pay/cs_test_recovery',
      });

      expect(stripe.calls).toHaveLength(1);
      expect(stripe.calls[0].options).toEqual({ idempotencyKey: `service-request:${id}` });
    });
  });

  describe('concurrent sweeps on separate connections', () => {
    it.each(['ticket-only', 'ticket-plus-workflow'] as const)('%s: one side effect, one outcome', async (mode) => {
      const scenario = await createScenario(mode);
      const { id } = await record(scenario);
      await expireLease(scenario, id);
      const other = await createTestDbConnection({ runSeeds: false, recreate: false });
      try {
        const results = await Promise.all([sweep(scenario), sweep(scenario, other)]);
        expect(results.reduce((sum, result) => sum + result.retried, 0)).toBe(1);
      } finally {
        await other.destroy();
      }

      expect((await submissionRow(scenario, id)).execution_status).toBe('succeeded');
      expect(await tickets(scenario)).toHaveLength(1);
      expect(await runs(scenario)).toHaveLength(mode === 'ticket-only' ? 0 : 1);
      expect(engine.starts).toHaveLength(mode === 'ticket-only' ? 0 : 1);
      expect(await outcomeAudits(scenario, id)).toEqual(['succeeded']);
    });

    it('skips a row another transaction holds', async () => {
      const scenario = await createScenario('ticket-only');
      const { id } = await record(scenario);
      await expireLease(scenario, id);
      const other = await createTestDbConnection({ runSeeds: false, recreate: false });
      try {
        await other.transaction(async (trx) => {
          await tenantDb(trx, scenario.fixture.tenant).table('service_request_submissions')
            .where({ submission_id: id })
            .forUpdate()
            .first();
          await expect(sweep(scenario)).resolves.toEqual({ retried: 0, completed: 0, abandoned: 0, errors: 0 });
        });
      } finally {
        await other.destroy();
      }
    });
  });

  describe('a first attempt that is still running', () => {
    it('is left alone while its lease is live, and is not failed by a takeover', async () => {
      const scenario = await createScenario('workflow-only');
      const { id, execute } = await record(scenario);
      const hold = gate();
      engine.onStart = hold.pass;
      const first = execute();
      await hold.reached;

      await expect(sweep(scenario)).resolves.toEqual({ retried: 0, completed: 0, abandoned: 0, errors: 0 });

      // The lease lapses while the first attempt is inside the engine hand-off. The takeover
      // cannot confirm the run, so it neither starts it again nor fails it.
      await expireLease(scenario, id);
      await expect(sweep(scenario)).resolves.toEqual({ retried: 1, completed: 0, abandoned: 0, errors: 0 });
      const [taken] = await runs(scenario);
      expect(taken.status).toBe('RUNNING');
      expect(await submissionRow(scenario, id)).toMatchObject({
        execution_status: 'pending',
        execution_attempts: 2,
        workflow_execution_id: taken.run_id,
      });

      hold.release();
      await expect(first).resolves.toMatchObject({ executionStatus: 'pending' });
      expect(published.submitted).toEqual([]);

      await expireLease(scenario, id);
      await sweep(scenario);

      expect((await submissionRow(scenario, id)).execution_status).toBe('succeeded');
      expect(await runs(scenario)).toHaveLength(1);
      expect(engine.starts).toEqual([taken.run_id]);
      expect(await outcomeAudits(scenario, id)).toEqual(['succeeded']);
    });

    it.each(['succeeded', 'failed'] as const)(
      'finishing late as %s after a takeover settled changes nothing',
      async (lateStatus) => {
        const scenario = await createScenario('ticket-only');
        const { id, execute } = await record(scenario);
        const hold = gate();
        const real = ticketOnlyExecutionProvider.execute;
        vi.spyOn(ticketOnlyExecutionProvider, 'execute').mockImplementationOnce(async (context) => {
          const result = await real(context);
          await hold.pass();
          return lateStatus === 'succeeded' ? result : { status: 'failed', errorSummary: 'Late failure.' };
        });
        const first = execute();
        await hold.reached;

        await expireLease(scenario, id);
        await sweep(scenario);
        const settled = await submissionRow(scenario, id);
        expect(settled.execution_status).toBe('succeeded');

        hold.release();
        await expect(first).resolves.toMatchObject({
          executionStatus: 'succeeded',
          createdTicketId: settled.created_ticket_id,
        });
        expect(await submissionRow(scenario, id)).toEqual(settled);
        expect(await tickets(scenario)).toHaveLength(1);
        expect(await outcomeAudits(scenario, id)).toEqual(['succeeded']);
        expect(published.submitted).toHaveLength(1);
      }
    );

    it('does not overwrite a cancellation, and keeps the ticket and run it created', async () => {
      const scenario = await createScenario('ticket-plus-workflow');
      const { id, execute } = await record(scenario);
      const hold = gate();
      engine.onStart = hold.pass;
      const first = execute();
      await hold.reached;

      await cancelServiceRequestSubmission({ knex: db, tenant: scenario.fixture.tenant, submissionId: id });
      await expireLease(scenario, id);
      await expect(sweep(scenario)).resolves.toEqual({ retried: 0, completed: 0, abandoned: 0, errors: 0 });

      hold.release();
      await expect(first).resolves.toMatchObject({ executionStatus: 'cancelled' });

      const [ticket] = await tickets(scenario);
      const [run] = await runs(scenario);
      expect(await submissionRow(scenario, id)).toMatchObject({
        execution_status: 'cancelled',
        created_ticket_id: ticket.ticket_id,
        workflow_execution_id: run.run_id,
      });
      expect(await outcomeAudits(scenario, id)).toEqual([]);
      expect(published.submitted).toEqual([]);
    });
  });

  it('backs off between retries, then fails the request with a reason staff can read', async () => {
    const scenario = await createScenario('ticket-only');
    const { id } = await record(scenario);
    const waitMinutes = async () => {
      const row = await submissionRow(scenario, id);
      return Math.round(
        (row.execution_next_retry_at.getTime() - row.execution_last_attempt_at.getTime()) / 60_000
      );
    };
    const expireLeaseOnly = () =>
      tenantTable(scenario.fixture.tenant, 'service_request_submissions')
        .where({ submission_id: id })
        .update({ execution_lease_until: past() });

    // No attempt can record its outcome.
    auditFault.failSucceededTimes = Number.MAX_SAFE_INTEGER;
    expect(await waitMinutes()).toBe(2);
    for (const [attempt, wait] of [[2, 10], [3, 30]] as const) {
      await expireLease(scenario, id);
      await expect(sweep(scenario)).resolves.toMatchObject({ retried: 1, errors: 1 });
      expect((await submissionRow(scenario, id)).execution_attempts).toBe(attempt);
      expect(await waitMinutes()).toBe(wait);
      // The lease has lapsed but the backoff has not.
      await expireLeaseOnly();
      await expect(sweep(scenario)).resolves.toEqual({ retried: 0, completed: 0, abandoned: 0, errors: 0 });
    }
    await expireLease(scenario, id);
    await sweep(scenario);
    expect(await submissionRow(scenario, id)).toMatchObject({
      execution_status: 'pending',
      execution_attempts: MAX_EXECUTION_ATTEMPTS,
      execution_next_retry_at: null,
    });

    await expireLeaseOnly();
    await expect(sweep(scenario)).resolves.toEqual({ retried: 0, completed: 0, abandoned: 1, errors: 0 });

    const detail = await getServiceRequestSubmissionDetailForDefinition(
      db,
      scenario.fixture.tenant,
      scenario.definitionId,
      id
    );
    expect(detail).toMatchObject({ execution_status: 'failed' });
    expect(detail!.execution_error_summary).toContain(`tried ${MAX_EXECUTION_ATTEMPTS} times`);
    expect(await tickets(scenario)).toHaveLength(1);
    expect(detail!.created_ticket_id).toBe((await tickets(scenario))[0].ticket_id);
    expect(await outcomeAudits(scenario, id)).toEqual(['failed']);
    expect(published.submitted).toEqual([{ submissionId: id, executionStatus: 'failed' }]);
  });

  it('sweeping one tenant leaves another tenant\'s due request unchanged', async () => {
    const first = await createScenario('ticket-only');
    const second = await createScenario('ticket-only');
    const a = await record(first);
    const b = await record(second);
    await expireLease(first, a.id);
    await expireLease(second, b.id);
    const due = async () =>
      (await tenantsWithRecoverableServiceRequests(tenantDb(db, '__test_fanout__'), db))
        .map((row) => row.tenant)
        .sort();
    expect(await due()).toEqual([first.fixture.tenant, second.fixture.tenant].sort());
    const before = await submissionRow(second, b.id);

    await sweep(first);

    expect((await submissionRow(first, a.id)).execution_status).toBe('succeeded');
    expect(await submissionRow(second, b.id)).toEqual(before);
    expect(await tickets(second)).toHaveLength(0);
    expect(await due()).toEqual([second.fixture.tenant]);
  });

  it.each(['cancelled', 'succeeded', 'failed'])('never touches a %s request', async (status) => {
    const scenario = await createScenario('ticket-plus-workflow');
    const { id } = await record(scenario);
    await tenantTable(scenario.fixture.tenant, 'service_request_submissions')
      .where({ submission_id: id })
      .update({ execution_status: status });
    await expireLease(scenario, id);
    const before = await submissionRow(scenario, id);

    await expect(sweep(scenario)).resolves.toEqual({ retried: 0, completed: 0, abandoned: 0, errors: 0 });

    expect(await submissionRow(scenario, id)).toEqual(before);
    expect(await tickets(scenario)).toHaveLength(0);
    expect(await runs(scenario)).toHaveLength(0);
    expect(await outcomeAudits(scenario, id)).toEqual([]);
  });

  it('takes over a request with no lease only once it is ten minutes old', async () => {
    const scenario = await createScenario('ticket-only');
    const { id } = await record(scenario);
    const untracked = (createdAt: Date) =>
      tenantTable(scenario.fixture.tenant, 'service_request_submissions')
        .where({ submission_id: id })
        .update({
          execution_attempts: 0,
          execution_lease_until: null,
          execution_last_attempt_at: null,
          execution_next_retry_at: null,
          created_at: createdAt,
        });

    await untracked(past(9 * 60_000));
    await expect(sweep(scenario)).resolves.toMatchObject({ retried: 0 });
    await untracked(past(11 * 60_000));
    await expect(sweep(scenario)).resolves.toMatchObject({ retried: 1 });

    expect(await submissionRow(scenario, id)).toMatchObject({
      execution_status: 'succeeded',
      execution_attempts: 2,
    });
  });

  describe('the scheduled job', () => {
    const run = (scenario: Scenario) => serviceRequestRecoveryHandler({ tenantId: scenario.fixture.tenant });

    it('registers the Enterprise providers before sweeping', async () => {
      vi.stubEnv('EDITION', 'enterprise');
      const scenario = await createScenario('workflow-only');
      const { id } = await record(scenario);
      await expireLease(scenario, id);
      // As in a process where app initialization has not registered them yet.
      resetServiceRequestProviderRegistry();

      await run(scenario);

      expect((await submissionRow(scenario, id)).execution_status).toBe('succeeded');
    });

    it('leaves requests alone when the Enterprise providers cannot be loaded', async () => {
      vi.stubEnv('EDITION', 'enterprise');
      const scenario = await createScenario('workflow-only');
      const { id } = await record(scenario);
      await expireLease(scenario, id);
      resetServiceRequestProviderRegistry();
      job.enterpriseAvailable = false;
      const before = await submissionRow(scenario, id);

      await expect(run(scenario)).rejects.toThrow('recovery skipped');

      expect(await submissionRow(scenario, id)).toEqual(before);
    });

    it('recovers ticket requests in Community Edition without Enterprise providers', async () => {
      vi.stubEnv('EDITION', 'community');
      vi.stubEnv('NEXT_PUBLIC_EDITION', 'community');
      const scenario = await createScenario('ticket-only');
      const { id } = await record(scenario);
      await expireLease(scenario, id);
      resetServiceRequestProviderRegistry();
      job.enterpriseAvailable = false;

      await run(scenario);

      expect((await submissionRow(scenario, id)).execution_status).toBe('succeeded');
      expect(await tickets(scenario)).toHaveLength(1);
    });
  });
});
