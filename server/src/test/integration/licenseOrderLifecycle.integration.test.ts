/**
 * A license order from checkout to issued license, against real PostgreSQL. The
 * providers, sweep, payments webhook, delivery activity and issuance start are
 * real; Stripe, the Temporal client, secrets and the event bus are stand-ins.
 */
import { createRequire } from 'node:module';
import path, { resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import Stripe from 'stripe';
import { withTransaction } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  cleanupServiceRequestTenants,
  createPublishedDefinition,
  createWorkflowFixture,
  initServiceRequestFixtures,
  tenantTable,
  type WorkflowFixture,
} from '../../../test-utils/serviceRequestWorkflowFixtures';
import {
  cancelServiceRequestSubmission,
  deleteServiceRequestSubmission,
  getSubmissionPaymentLink,
  submitPortalServiceRequest,
} from '../../lib/service-requests/submissionService';
import {
  recoverPendingServiceRequestSubmissions,
  tenantsWithRecoverableServiceRequests,
} from '../../lib/service-requests/submissionRecovery';
import {
  registerServiceRequestProviders,
  resetServiceRequestProviderRegistry,
} from '../../lib/service-requests/providers/registry';
import {
  getClientServiceRequestSubmissionDetail,
  listClientServiceRequestSubmissions,
} from '../../lib/service-requests/submissionHistory';
import { tenantDb } from '@alga-psa/db';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import type { ServiceRequestReadScope } from '@alga-psa/authorization/serviceRequestReadAuthorization';
import { getServiceRequestEnterpriseProviderRegistrations } from '../../../../ee/server/src/lib/service-requests/providers';
import { purchaseApplianceLicense } from '../../../../ee/server/src/lib/actions/applianceLicenseActions';
import {
  formatReconciliationSummary,
  reconcileLicenseOrders,
  summarizeReconciliationFindings,
} from '../../../../ee/server/scripts/reconcileLicenseOrdersLogic';
import { POST as stripeWebhook } from '../../../../packages/integrations/src/webhooks/stripe/payments';

const nodeRequire = createRequire(import.meta.url);
const permissionsDir = path.resolve(__dirname, '../../../migrations/utils/permissions');
const { DEFAULT_ROLES } = nodeRequire(path.join(permissionsDir, 'roleGrants.cjs'));
const { syncPermissionCatalog } = nodeRequire(path.join(permissionsDir, 'syncPermissionCatalog.cjs'));

const PLATFORM_SECRET = 'whsec_platform';

/** Named at run time: a static import would make the server project depend on the worker. */
const workerActivities = () => import(
  /* @vite-ignore */
  resolve(__dirname, '../../../../ee/temporal-workflows/src/activities/appliance-license-activities.ts')
);

const h = vi.hoisted(() => ({
  knex: null as any,
  sessions: new Map<string, any>(),
  /** PaymentIntents, invoices and subscriptions, which sessions name by id. */
  objects: new Map<string, any>(),
  startArgs: [] as any[],
  created: 0,
  stripeDown: false,
  /** Temporal runs by workflow id. */
  runs: new Map<string, string>(),
  starts: [] as string[],
  startFails: false,
  /** Runs when a checkout has been created, before the order is settled. */
  onCheckout: null as null | ((submissionId: string) => Promise<void>),
  submitted: [] as Array<{ submissionId: string; executionStatus: string }>,
  search: [] as Array<{ submissionId: string; executionStatus: string }>,
  rawEvents: [] as unknown[],
  retrieveOptions: [] as unknown[],
  sessionUser: null as any,
  authUser: null as any,
  tenant: '',
}));

vi.mock('stripe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('stripe')>();
  return {
    default: class {
      /** Signature checks are Stripe's own; only the API calls are faked. */
      static webhooks = actual.default.webhooks;
      webhooks = actual.default.webhooks;
      checkout = {
        sessions: {
          create: async (params: any) => {
            const id = `cs_test_${++h.created}_${Math.random().toString(36).slice(2, 8)}`;
            // As Stripe shapes them: a subscription checkout pays through its invoice.
            const oneOff = params.mode === 'payment';
            h.objects.set(`pi_${id}`, { id: `pi_${id}`, object: 'payment_intent', status: 'processing' });
            if (!oneOff) {
              h.objects.set(`in_${id}`, { id: `in_${id}`, object: 'invoice', payment_intent: `pi_${id}` });
              h.objects.set(`sub_${id}`, { id: `sub_${id}`, object: 'subscription', latest_invoice: `in_${id}` });
            }
            const nowSec = Math.floor(Date.now() / 1000);
            const session = {
              id,
              mode: params.mode,
              url: `https://checkout.stripe.com/c/pay/${id}`,
              status: 'open',
              payment_status: 'unpaid',
              created: nowSec,
              expires_at: nowSec + 86_400,
              payment_intent: oneOff ? `pi_${id}` : null,
              invoice: oneOff ? null : `in_${id}`,
              subscription: oneOff ? null : `sub_${id}`,
              metadata: params.metadata,
            };
            h.sessions.set(id, session);
            await h.onCheckout?.(params.metadata.service_request_submission_id);
            return session;
          },
          retrieve: async (id: string, params?: { expand?: string[] }, options?: unknown) => {
            h.retrieveOptions.push(options);
            if (h.stripeDown) throw new Error('Stripe is unreachable');
            const session = h.sessions.get(id);
            if (!session) throw new Error(`No such checkout session: ${id}`);
            const result = structuredClone(session);
            for (const path of params?.expand ?? []) {
              let node: any = result;
              for (const key of path.split('.')) {
                if (typeof node[key] === 'string') node[key] = structuredClone(h.objects.get(node[key]));
                node = node[key];
                if (!node) break;
              }
            }
            return result;
          },
        },
      };
    },
  };
});
vi.mock('../../../../ee/server/src/lib/temporal/client', () => ({
  getTemporalClient: vi.fn(async () => ({
    workflow: {
      start: async (_type: string, options: any) => {
        if (h.startFails) throw new Error('Temporal is unreachable');
        const existing = h.runs.get(options.workflowId);
        // Temporal's default lets a closed run's id start again.
        const rejectsReuse = options.workflowIdReusePolicy === 'REJECT_DUPLICATE';
        if (existing && (existing === 'RUNNING' || rejectsReuse)) {
          throw Object.assign(new Error('already started'), { name: 'WorkflowExecutionAlreadyStartedError' });
        }
        h.runs.set(options.workflowId, 'RUNNING');
        h.starts.push(options.workflowId);
        h.startArgs.push(options.args[0]);
        return { workflowId: options.workflowId };
      },
      getHandle: (workflowId: string) => ({
        describe: async () => {
          const status = h.runs.get(workflowId);
          if (!status) throw Object.assign(new Error('not found'), { name: 'WorkflowNotFoundError' });
          return { status: { name: status } };
        },
      }),
    },
  })),
}));
vi.mock('@enterprise/lib/workflows/applianceLicenseIssuanceTemporal', () =>
  import('../../../../ee/server/src/lib/workflows/applianceLicenseIssuanceTemporal'));
vi.mock('@alga-psa/core/secrets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/core/secrets')>();
  return {
    ...actual,
    getSecretProviderInstance: vi.fn(async () => ({
      getAppSecret: async (name: string) =>
        name === 'stripe_payment_webhook_secret' ? PLATFORM_SECRET : name === 'stripe_secret_key' ? 'sk_test_fake' : undefined,
      getTenantSecret: async () => undefined,
    })),
  };
});
vi.mock('../../../../packages/integrations/src/webhooks/stripe/paymentsTenants', () => ({
  listEnabledStripeConnections: async () => [],
  findEnabledStripeConnection: async () => null,
}));
vi.mock('@alga-psa/db/admin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db/admin')>();
  return { ...actual, getAdminConnection: vi.fn(async () => h.knex) };
});
vi.mock('@temporalio/activity', () => ({
  Context: { current: () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }) },
}));
vi.mock('../../../../ee/temporal-workflows/src/services/email-service', () => ({ emailService: {} }));
vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    getSession: vi.fn(async () => h.sessionUser),
    withAuth: (action: any) => (...args: any[]) => action(h.authUser, { tenant: h.tenant }, ...args),
  };
});
vi.mock('../../lib/db/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/db/db')>();
  return { ...actual, getConnection: vi.fn(async () => h.knex) };
});
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: vi.fn(async () => ({ t: (key: string) => key })),
}));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async () => ({ knex: h.knex, tenant: h.tenant })) };
});
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/event-bus/publishers')>();
  return {
    ...actual,
    publishEvent: vi.fn(async (event: any) => {
      h.rawEvents.push(event);
      if (event.eventType === 'SERVICE_REQUEST_SUBMISSION_UPDATED') {
        h.search.push({ submissionId: event.payload.submissionId, executionStatus: event.payload.executionStatus });
      }
    }),
    publishWorkflowEvent: vi.fn(async (event: any) => {
      h.rawEvents.push(event);
      if (event.eventType === 'SERVICE_REQUEST_SUBMITTED') {
        h.submitted.push({
          submissionId: event.payload.submissionId,
          executionStatus: event.payload.executionStatus,
        });
      }
    }),
  };
});

import { submitOnBehalfServiceRequestAction } from '../../app/msp/service-requests/onBehalfActions';
import { CLIENT_SUBMISSION_KEY_FIELD_NAME } from '../../components/service-requests/clientSubmissionKey';
import { ApiServiceRequestController } from '../../lib/api/controllers/ApiServiceRequestController';

const EIGHT_DAYS_MS = 8 * 24 * 60 * 60_000;
let db: Knex;

interface Order {
  fixture: WorkflowFixture;
  definitionId: string;
  id: string;
  redirectUrl?: string;
  sessionId: string;
}

async function newScenario() {
  const fixture = await createWorkflowFixture();
  const definitionId = uuidv4();
  await createPublishedDefinition({
    tenant: fixture.tenant,
    definitionId,
    versionId: uuidv4(),
    executionProvider: 'license-order-stripe',
    executionConfig: {},
  });
  vi.stubEnv('MASTER_BILLING_TENANT_ID', fixture.tenant);
  vi.stubEnv('ALGA_LICENSE_DISTRIBUTION_ENABLED', 'true');
  h.tenant = fixture.tenant;
  return { fixture, definitionId };
}

/** Records an order as the real callers do. The fixture's form has no order questions. */
async function record(scenario: { fixture: WorkflowFixture; definitionId: string }) {
  const { fixture, definitionId } = scenario;
  const recorded = await withTransaction(db, (trx) =>
    submitPortalServiceRequest({
      knex: trx,
      tenant: fixture.tenant,
      definitionId,
      requesterUserId: fixture.requesterUserId,
      clientId: fixture.clientId,
      payload: { request_title: 'License' },
      deferExecution: true,
    })
  );
  await tenantTable(fixture.tenant, 'service_request_submissions')
    .where({ submission_id: recorded.submissionId })
    .update({ submitted_payload: { tier: 'pro', seats: '5', transport: 'connected-monthly' } });
  return { id: recorded.submissionId, execute: () => recorded.runDeferredExecution!(db) };
}

type Transport = 'connected-monthly' | 'airgap-annual';

/** A connected license is a subscription checkout; an air-gapped one is a one-off payment. */
const MODES = [
  ['subscription', 'connected-monthly'],
  ['payment', 'airgap-annual'],
] as const;

async function placeOrder(
  scenario?: Awaited<ReturnType<typeof newScenario>>,
  transport: Transport = 'connected-monthly'
): Promise<Order> {
  const s = scenario ?? (await newScenario());
  // The recorded payload is read back from the row by the sweep; the live call gets it from memory.
  const { fixture, definitionId } = s;
  const recorded = await record(s);
  const provider = (await getServiceRequestEnterpriseProviderRegistrations()).executionProviders!
    .find((candidate) => candidate.key === 'license-order-stripe')!;
  const execute = provider.execute.bind(provider);
  const spy = vi.spyOn(provider, 'execute').mockImplementation((context) =>
    execute({ ...context, payload: { tier: 'pro', seats: '5', transport } }));
  const result = await recorded.execute();
  spy.mockRestore();
  return {
    fixture,
    definitionId,
    id: recorded.id,
    redirectUrl: result.redirectUrl,
    sessionId: String(result.workflowExecutionId).replace('stripe_session_', ''),
  };
}

function row(order: Order) {
  return tenantTable(order.fixture.tenant, 'service_request_submissions').where({ submission_id: order.id }).first();
}

function patch(order: Order, changes: Record<string, unknown>) {
  return tenantTable(order.fixture.tenant, 'service_request_submissions')
    .where({ submission_id: order.id })
    .update(changes);
}

async function history(order: Order): Promise<string[]> {
  const rows = await tenantTable(order.fixture.tenant, 'audit_logs')
    .where({ table_name: 'service_request_submissions', record_id: order.id })
    .orderBy('timestamp', 'asc')
    .select('operation');
  return rows.map((entry: any) => String(entry.operation).replace('service_request_submission_', ''));
}

const successes = async (order: Order) => (await history(order)).filter((op) => op === 'execution_succeeded');

async function sweep(order: Order) {
  await patch(order, { execution_next_retry_at: new Date(Date.now() - 1000) })
    .where({ execution_status: 'awaiting_payment' });
  return recoverPendingServiceRequestSubmissions({ knex: db, tenant: order.fixture.tenant });
}

function session(order: Order, changes: Record<string, unknown>) {
  Object.assign(h.sessions.get(order.sessionId), changes);
}

const PAID = { status: 'complete', payment_status: 'paid' };
const UNCONFIRMED = { status: 'complete', payment_status: 'unpaid' };

/** Sets the status of the PaymentIntent behind the order's checkout, in either mode. */
function intent(order: Order, status: string) {
  h.objects.get(`pi_${order.sessionId}`).status = status;
}

async function deliver(order: Order, claimCode = 'CLAIM-1') {
  const { deliverLicenseEmail } = await workerActivities();
  await deliverLicenseEmail({
    tenant: order.fixture.tenant,
    submissionId: order.id,
    transport: 'connected-monthly',
    jwt: 'jwt',
    claimCode,
    exp: Math.floor(Date.now() / 1000) + 86_400,
    tier: 'pro',
  });
}

async function webhook(order: Order, type: string, eventId = `evt_${uuidv4()}`) {
  const raw = JSON.stringify({
    id: eventId,
    object: 'event',
    type,
    data: { object: h.sessions.get(order.sessionId) },
  });
  const signature = Stripe.webhooks.generateTestHeaderString({ payload: raw, secret: PLATFORM_SECRET });
  const response = await stripeWebhook({
    text: async () => raw,
    headers: { get: (name: string) => (name.toLowerCase() === 'stripe-signature' ? signature : null) },
  } as any);
  return { status: response.status, body: await response.json() };
}

/** A subscription session has no payment_intent of its own, so its id keys the issuance. */
const issuanceId = (order: Order) =>
  h.sessions.get(order.sessionId).mode === 'payment'
    ? `license-issue:pi_${order.sessionId}`
    : `license-issue:${order.sessionId}`;

function clientReadScope(tenant: string, clientId: string): ServiceRequestReadScope {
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
  } as unknown as ServiceRequestReadScope;
}

/** What the customer sees of their order. */
async function expectClientSees(order: Order, status: string, operation: string) {
  const detail = await getClientServiceRequestSubmissionDetail(
    db,
    order.fixture.tenant,
    clientReadScope(order.fixture.tenant, order.fixture.clientId),
    order.id
  );
  expect(detail).not.toBeNull();
  expect(detail!.execution_status).toBe(status);
  expect(detail!.audit_events?.map((event) => event.operation)).toContain(operation);
}

beforeAll(async () => {
  db = await createTestDbConnection();
  // The webhook's processed-event table is Enterprise schema, which this database lacks.
  const paymentTables = await import(
    '../../../../ee/server/migrations/20251124120000_create_payment_provider_tables.cjs'
  );
  await (paymentTables.default ?? paymentTables).up(db);
  h.knex = db;
  await initServiceRequestFixtures(db);
}, 300_000);

beforeEach(async () => {
  vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
  vi.stubEnv('STRIPE_APPLIANCE_PRO_CONNECTED_MONTHLY_PRICE_ID', 'price_test');
  vi.stubEnv('STRIPE_APPLIANCE_PRO_AIRGAP_ANNUAL_PRICE_ID', 'price_test_airgap');
  resetServiceRequestProviderRegistry();
  registerServiceRequestProviders(await getServiceRequestEnterpriseProviderRegistrations());
  h.sessions.clear();
  h.objects.clear();
  h.startArgs.length = 0;
  h.runs.clear();
  h.starts.length = 0;
  h.submitted.length = 0;
  h.search.length = 0;
  h.rawEvents.length = 0;
  h.retrieveOptions.length = 0;
  h.startFails = false;
  h.stripeDown = false;
  h.onCheckout = null;
  h.authUser = null;
});

const extraCleanupTenants = new Set<string>();

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const tenant of extraCleanupTenants) {
    for (const table of ['user_roles', 'role_permissions', 'roles', 'permissions', 'contacts']) {
      await tenantTable(tenant, table).del();
    }
    extraCleanupTenants.delete(tenant);
  }
  await cleanupServiceRequestTenants();
});

afterAll(async () => {
  await db?.destroy();
});

describe('checkout created', () => {
  it('S1: waits for payment and sends the customer to pay', async () => {
    const order = await placeOrder();

    expect(order.redirectUrl).toBe(`https://checkout.stripe.com/c/pay/${order.sessionId}`);
    expect(await row(order)).toMatchObject({
      execution_status: 'awaiting_payment',
      workflow_execution_id: `stripe_session_${order.sessionId}`,
      execution_error_summary: null,
    });
    expect(await history(order)).toEqual(['created', 'awaiting_payment']);
    expect(h.search.at(-1)).toEqual({ submissionId: order.id, executionStatus: 'awaiting_payment' });
    expect(h.submitted).toEqual([]);
    await expectClientSees(order, 'awaiting_payment', 'service_request_submission_awaiting_payment');
  });

  it('S2: a stop after the checkout was saved leaves it waiting, not failed', async () => {
    const order = await placeOrder();
    await patch(order, {
      execution_status: 'pending',
      execution_lease_until: new Date(Date.now() - 60_000),
      execution_next_retry_at: null,
    });

    await recoverPendingServiceRequestSubmissions({ knex: db, tenant: order.fixture.tenant });

    expect((await row(order)).execution_status).toBe('awaiting_payment');
    expect(h.created).toBeGreaterThan(0);
    expect(h.sessions.size).toBe(1);
    expect(h.submitted).toEqual([]);
  });

  it.each([
    ['recent', 0],
    ['over 7 days old', EIGHT_DAYS_MS],
  ])('S3: the sweep leaves an open %s order alone, uses stepped polling, and does not bump updated_at', async (_name, age) => {
    const order = await placeOrder();
    await patch(order, { created_at: new Date(Date.now() - (age as number)) });
    const before = await row(order);

    await expect(sweep(order)).resolves.toEqual({ retried: 0, completed: 0, abandoned: 0, errors: 0 });

    const after = await row(order);
    expect(after.execution_status).toBe('awaiting_payment');
    // Fresh open checkout steps at 5 minutes (not ~24 hours).
    const nextRetryMs = new Date(after.execution_next_retry_at).getTime();
    expect(nextRetryMs).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect(nextRetryMs).toBeLessThanOrEqual(Date.now() + 6 * 60_000);
    // Background open polls must not bump updated_at.
    expect(new Date(after.updated_at).getTime()).toBe(new Date(before.updated_at).getTime());
    expect(h.sessions.size).toBe(1);
    expect(h.starts).toEqual([]);
  });

  it('schedules the first check at ~5 minutes so a lost webhook is recovered without waiting for expiry', async () => {
    const beforePlace = Date.now();
    const order = await placeOrder();
    const initial = await row(order);
    const firstCheckMs = new Date(initial.execution_next_retry_at).getTime();
    expect(firstCheckMs).toBeGreaterThanOrEqual(beforePlace + 4 * 60_000);
    expect(firstCheckMs).toBeLessThanOrEqual(Date.now() + 6 * 60_000);

    // Customer pays, webhook is lost; the ~5 minute check recovers and starts issuance.
    session(order, PAID);
    await sweep(order);
    expect(h.starts).toEqual([issuanceId(order)]);
  });

  it('fans the sweep out to a tenant only once its order is due', async () => {
    const order = await placeOrder();
    const due = () => tenantsWithRecoverableServiceRequests(tenantDb(db, order.fixture.tenant), db);

    expect(await due()).toEqual([]);
    await patch(order, { execution_next_retry_at: new Date(Date.now() - 1000) });
    expect(await due()).toContainEqual({ tenant: order.fixture.tenant });
  });

  it('changes nothing while Stripe is unreachable', async () => {
    const order = await placeOrder();
    h.stripeDown = true;

    await expect(sweep(order)).resolves.toEqual({ retried: 0, completed: 0, abandoned: 0, errors: 0 });

    const after = await row(order);
    expect(after.execution_status).toBe('awaiting_payment');
    expect(new Date(after.execution_next_retry_at).getTime()).toBeGreaterThan(Date.now());
  });
});

describe('issuing', () => {
  it('S4: succeeds only once the license is delivered, with one history entry', async () => {
    const order = await placeOrder();
    session(order, PAID);
    await webhook(order, 'checkout.session.completed');

    expect((await row(order)).execution_status).toBe('awaiting_payment');
    expect(h.starts).toEqual([issuanceId(order)]);
    expect(h.submitted).toEqual([]);

    await deliver(order);

    expect(await row(order)).toMatchObject({
      execution_status: 'succeeded',
      workflow_execution_id: 'license-issued-connected:CLAIM-1',
    });
    expect(await successes(order)).toHaveLength(1);
    expect(h.submitted).toEqual([{ submissionId: order.id, executionStatus: 'succeeded' }]);
  });

  it.each([
    ['S5: under 7 days old, and announced', 0, true],
    ['S6: over 7 days old, and not announced', EIGHT_DAYS_MS, false],
  ])('a failed order that is then issued succeeds (%s)', async (_name, age, announced) => {
    const order = await placeOrder();
    await patch(order, {
      execution_status: 'failed',
      execution_error_summary: 'Interrupted before payment.',
      created_at: new Date(Date.now() - (age as number)),
    });
    h.search.length = 0;

    await deliver(order);

    expect(await row(order)).toMatchObject({ execution_status: 'succeeded', execution_error_summary: null });
    expect(await successes(order)).toHaveLength(1);
    expect(h.search).toEqual([{ submissionId: order.id, executionStatus: 'succeeded' }]);
    expect(h.submitted).toEqual(announced ? [{ submissionId: order.id, executionStatus: 'succeeded' }] : []);
  });

  it('records the license on an order that is issued before the live attempt settles', async () => {
    const scenario = await newScenario();
    h.onCheckout = async (submissionId) => {
      await deliver({ fixture: scenario.fixture, id: submissionId } as Order);
    };

    const order = await placeOrder(scenario);

    expect(await row(order)).toMatchObject({
      execution_status: 'succeeded',
      workflow_execution_id: 'license-issued-connected:CLAIM-1',
    });
  });

  it('S8: a cancelled order stays cancelled and still records the license', async () => {
    const order = await placeOrder();
    await cancelServiceRequestSubmission({ knex: db, tenant: order.fixture.tenant, submissionId: order.id });

    await deliver(order);

    expect(await row(order)).toMatchObject({
      execution_status: 'cancelled',
      workflow_execution_id: 'license-issued-connected:CLAIM-1',
    });
    expect(await successes(order)).toHaveLength(0);
    expect(h.submitted).toEqual([]);
  });

  it('S9: a retried delivery keeps one success entry and the same stamp', async () => {
    const order = await placeOrder();

    await deliver(order);
    h.search.length = 0;
    await deliver(order);

    expect(await successes(order)).toHaveLength(1);
    expect((await row(order)).workflow_execution_id).toBe('license-issued-connected:CLAIM-1');
    // Published again in case the first attempt stopped after its commit.
    expect(h.search).toEqual([{ submissionId: order.id, executionStatus: 'succeeded' }]);
  });

  it('S10: the same webhook twice starts issuance once', async () => {
    const order = await placeOrder();
    session(order, PAID);

    await webhook(order, 'checkout.session.completed', 'evt_same');
    h.runs.clear();
    await webhook(order, 'checkout.session.completed', 'evt_same');

    expect(h.starts).toEqual([issuanceId(order)]);
  });

  it('S11: a different event for an issued session starts no second run', async () => {
    const order = await placeOrder();
    session(order, PAID);
    await webhook(order, 'checkout.session.completed');
    await deliver(order);
    // Temporal has forgotten the run.
    h.runs.clear();

    const again = await webhook(order, 'checkout.session.async_payment_succeeded');

    expect(again.status).toBe(200);
    expect(h.starts).toEqual([issuanceId(order)]);
  });

  it('S12: a failed start answers 503 and the redelivery issues once', async () => {
    const order = await placeOrder();
    session(order, PAID);
    h.startFails = true;

    const first = await webhook(order, 'checkout.session.completed', 'evt_retry');
    expect(first.status).toBe(503);

    h.startFails = false;
    const second = await webhook(order, 'checkout.session.completed', 'evt_retry');
    const third = await webhook(order, 'checkout.session.completed', 'evt_retry');

    expect([second.status, third.status]).toEqual([200, 200]);
    expect(h.starts).toEqual([issuanceId(order)]);
  });

  it('S13: a lost webhook is covered by the sweep, which starts issuance once', async () => {
    const order = await placeOrder();
    session(order, PAID);

    await sweep(order);
    await sweep(order);

    expect(h.starts).toEqual([issuanceId(order)]);
    expect((await row(order)).execution_status).toBe('awaiting_payment');
  });

  it.each(['FAILED', 'TIMED_OUT', 'TERMINATED', 'COMPLETED'])(
    'reports a paid order as failed when its issuance run is %s and nothing was issued',
    async (state) => {
      const order = await placeOrder();
      session(order, PAID);
      await webhook(order, 'checkout.session.completed');
      h.runs.set(issuanceId(order), state);

      await sweep(order);

      const after = await row(order);
      expect(after.execution_status).toBe('failed');
      expect(after.execution_error_summary).toContain('license was not issued');
      expect(h.starts).toHaveLength(1);
      // Announcing the failure would use up the event a later success needs.
      expect(h.submitted).toEqual([]);

      await deliver(order);
      expect((await row(order)).execution_status).toBe('succeeded');
    }
  );

  it('turns an order an old worker stamped without a status into succeeded, without asking Stripe', async () => {
    const order = await placeOrder();
    await patch(order, { workflow_execution_id: 'license-issued-airgap:2027-01-01' });
    h.stripeDown = true;

    await expect(sweep(order)).resolves.toEqual({ retried: 0, completed: 1, abandoned: 0, errors: 0 });

    expect((await row(order)).execution_status).toBe('succeeded');
    expect(h.submitted).toEqual([{ submissionId: order.id, executionStatus: 'succeeded' }]);
  });

  it('S14: a late checkout stamp never replaces the issued license', async () => {
    const order = await placeOrder();
    await deliver(order);
    h.sessionUser = { user: { id: order.fixture.requesterUserId } };

    await purchaseApplianceLicense({
      submissionId: order.id,
      clientId: order.fixture.clientId,
      tier: 'pro',
      seats: 5,
      transport: 'connected-monthly',
    });

    expect((await row(order)).workflow_execution_id).toBe('license-issued-connected:CLAIM-1');
  });
});

describe('payment is confirmed before a license is issued', () => {
  it('does not issue before payment is confirmed', async () => {
    const order = await placeOrder();
    session(order, { status: 'complete', payment_status: 'unpaid' });

    const response = await webhook(order, 'checkout.session.completed');
    await sweep(order);

    expect(response.status).toBe(200);
    expect(h.starts).toEqual([]);
    const after = await row(order);
    expect(after.execution_status).toBe('awaiting_payment');
    expect(new Date(after.execution_next_retry_at).getTime()).toBeGreaterThan(Date.now());
  });

  it('issues when payment is confirmed later', async () => {
    const order = await placeOrder();
    session(order, { status: 'complete', payment_status: 'unpaid' });
    await webhook(order, 'checkout.session.completed');
    session(order, PAID);

    await webhook(order, 'checkout.session.async_payment_succeeded');

    expect(h.starts).toEqual([issuanceId(order)]);
  });

  it('issues when no payment is required', async () => {
    const order = await placeOrder();
    session(order, { status: 'complete', payment_status: 'no_payment_required' });

    await webhook(order, 'checkout.session.completed');

    expect(h.starts).toEqual([issuanceId(order)]);
  });

  it('marks the order not paid when the payment does not go through', async () => {
    const order = await placeOrder();
    session(order, { status: 'complete', payment_status: 'unpaid' });

    await webhook(order, 'checkout.session.async_payment_failed');

    expect((await row(order)).execution_status).toBe('unpaid');
    expect(h.starts).toEqual([]);
  });
});

describe.each(MODES)('a completed %s checkout whose payment is not confirmed', (_mode, transport) => {
  const completedOrder = async (status: string) => {
    const order = await placeOrder(undefined, transport);
    session(order, UNCONFIRMED);
    intent(order, status);
    return order;
  };

  it.each(['requires_payment_method', 'canceled'])(
    'is not paid once the sweep finds the payment %s',
    async (status) => {
      const order = await completedOrder(status);
      h.search.length = 0;

      await sweep(order);
      await sweep(order);

      expect((await row(order)).execution_status).toBe('unpaid');
      expect(await history(order)).toEqual(['created', 'awaiting_payment', 'payment_not_completed']);
      expect(h.search).toEqual([{ submissionId: order.id, executionStatus: 'unpaid' }]);
      expect(h.starts).toEqual([]);
    }
  );

  it.each(['processing', 'requires_action', 'succeeded', 'something_new'])(
    'keeps waiting while the payment is %s',
    async (status) => {
      const order = await completedOrder(status);

      await sweep(order);

      const after = await row(order);
      expect(after.execution_status).toBe('awaiting_payment');
      expect(new Date(after.execution_next_retry_at).getTime()).toBeGreaterThan(Date.now());
      expect(h.starts).toEqual([]);
    }
  );

  it('keeps waiting when the payment cannot be read', async () => {
    const order = await completedOrder('requires_payment_method');
    h.objects.delete(`pi_${order.sessionId}`);

    await sweep(order);

    expect((await row(order)).execution_status).toBe('awaiting_payment');
  });

  it('is issued under one id by the webhook and the sweep', async () => {
    const viaWebhook = await placeOrder(undefined, transport);
    session(viaWebhook, PAID);
    await webhook(viaWebhook, 'checkout.session.completed');
    await sweep(viaWebhook);
    const viaSweep = await placeOrder(undefined, transport);
    session(viaSweep, PAID);
    await sweep(viaSweep);
    await webhook(viaSweep, 'checkout.session.completed');

    expect(h.starts).toEqual([issuanceId(viaWebhook), issuanceId(viaSweep)]);
    // The sweep reads the session expanded; issuance still gets the ids the webhook would send.
    const subscription = transport === 'connected-monthly';
    expect(h.startArgs.map((args) => args.stripeSubId)).toEqual(
      [viaWebhook, viaSweep].map((order) => (subscription ? `sub_${order.sessionId}` : order.sessionId))
    );
  });
});

describe('checkout ended unpaid', () => {
  it.each(['webhook', 'sweep'])('S7: is not paid (by %s), and the customer can order again', async (path) => {
    const order = await placeOrder();
    session(order, { status: 'expired' });

    if (path === 'webhook') await webhook(order, 'checkout.session.expired');
    else await sweep(order);

    expect((await row(order)).execution_status).toBe('unpaid');
    expect(await history(order)).toEqual(['created', 'awaiting_payment', 'payment_not_completed']);
    expect(h.search.at(-1)).toEqual({ submissionId: order.id, executionStatus: 'unpaid' });
    expect(h.submitted).toEqual([]);

    await expectClientSees(order, 'unpaid', 'service_request_submission_payment_not_completed');

    const again = await placeOrder({ fixture: order.fixture, definitionId: order.definitionId });
    expect((await row(again)).execution_status).toBe('awaiting_payment');
  });

  it.each(['succeeded', 'cancelled', 'failed'])(
    'a late expired or failed-payment event leaves a %s order alone',
    async (status) => {
      const order = await placeOrder();
      await patch(order, { execution_status: status });

      await webhook(order, 'checkout.session.expired');
      await webhook(order, 'checkout.session.async_payment_failed');

      expect((await row(order)).execution_status).toBe(status);
    }
  );

  it('a late expired event leaves an issued order alone', async () => {
    const order = await placeOrder();
    await patch(order, { workflow_execution_id: 'license-issued-connected:CLAIM-1' });

    await webhook(order, 'checkout.session.expired');

    expect((await row(order)).execution_status).toBe('awaiting_payment');
  });
});

describe('records are protected', () => {
  it.each(['awaiting_payment', 'unpaid'])('S15: an %s order cannot be deleted, and can be cancelled', async (status) => {
    const order = await placeOrder();
    await patch(order, { execution_status: status });
    const input = { knex: db, tenant: order.fixture.tenant, submissionId: order.id };

    await expect(deleteServiceRequestSubmission(input)).rejects.toMatchObject({
      reasonCode: 'LICENSE_ORDER_CHECKOUT_IN_FLIGHT',
    });
    await expect(cancelServiceRequestSubmission(input)).resolves.toBe(true);
    expect((await row(order)).execution_status).toBe('cancelled');
  });

  it('Community Edition has no payment hook and leaves such a row alone', async () => {
    const order = await placeOrder();
    resetServiceRequestProviderRegistry();

    await expect(sweep(order)).resolves.toEqual({ retried: 0, completed: 0, abandoned: 0, errors: 0 });

    expect((await row(order)).execution_status).toBe('awaiting_payment');
    expect(h.starts).toEqual([]);
  });
});

describe('S19: the operator script for orders left in the wrong state', () => {
  const getStripe = async () => new (Stripe as any)('sk_test_fake');

  /** The two wrong states, one row for each checkout outcome, and rows it must not touch. */
  async function seed() {
    const scenario = await newScenario();
    const order = (transport?: Transport) => placeOrder(scenario, transport);
    const unissued = async (checkout: Record<string, unknown>, transport?: Transport) => {
      const placed = await order(transport);
      session(placed, checkout);
      await patch(placed, { execution_status: 'succeeded' });
      return placed;
    };
    const rows = {
      expired: await unissued({ status: 'expired' }),
      open: await unissued({ status: 'open' }),
      paid: await unissued(PAID),
      processing: await unissued(UNCONFIRMED),
      declined: await unissued(UNCONFIRMED),
      declinedOneOff: await unissued(UNCONFIRMED, 'airgap-annual'),
      unreadable: await unissued({}),
      issued: await order(),
      cancelled: await order(),
    };
    intent(rows.declined, 'requires_payment_method');
    intent(rows.declinedOneOff, 'canceled');
    h.sessions.delete(rows.unreadable.sessionId);
    await patch(rows.issued, {
      execution_status: 'failed',
      execution_error_summary: 'Interrupted.',
      workflow_execution_id: 'license-issued-connected:OLD',
    });
    await patch(rows.cancelled, { execution_status: 'cancelled', workflow_execution_id: 'license-issued-airgap:x' });
    h.submitted.length = 0;
    return { tenant: scenario.fixture.tenant, rows };
  }

  const statuses = async (rows: Record<string, Order>) =>
    Object.fromEntries(
      await Promise.all(Object.entries(rows).map(async ([name, order]) => [name, (await row(order)).execution_status]))
    );

  it('only reports without --apply', async () => {
    const { tenant, rows } = await seed();
    const before = await statuses(rows);

    const findings = await reconcileLicenseOrders({ knex: db, getStripe, apply: false, tenant });

    const by = new Map(findings.map((finding) => [finding.submissionId, finding]));
    expect(findings).toHaveLength(8);
    expect([rows.processing, rows.declined, rows.declinedOneOff].map((order) => by.get(order.id)?.stripeState))
      .toEqual(['processing', 'payment_failed', 'payment_failed']);
    expect(by.has(rows.cancelled.id)).toBe(false);
    expect(
      Object.fromEntries(Object.entries(rows).map(([name, order]) => [name, by.get(order.id)?.correctTo]))
    ).toEqual({
      expired: 'unpaid',
      open: 'awaiting_payment',
      paid: 'failed',
      processing: 'awaiting_payment',
      declined: 'unpaid',
      declinedOneOff: 'unpaid',
      unreadable: null,
      issued: 'succeeded',
      cancelled: undefined,
    });
    expect(findings.some((finding) => finding.applied)).toBe(false);
    expect(summarizeReconciliationFindings(findings)).toEqual({
      wrongState: 7,
      unreadable: 1,
      corrected: 0,
    });
    expect(formatReconciliationSummary(findings, false)).toEqual([
      'REPORT ONLY: 7 license order(s) in the wrong state; 1 unreadable (could not read checkout from Stripe, skipped)',
    ]);
    expect(await statuses(rows)).toEqual(before);
    expect(await successes(rows.issued)).toHaveLength(0);
  });

  it('corrects them with --apply, naming the correction in history, and issues nothing', async () => {
    const { tenant, rows } = await seed();

    const appliedFindings = await reconcileLicenseOrders({ knex: db, getStripe, apply: true, tenant });

    expect(summarizeReconciliationFindings(appliedFindings)).toEqual({
      wrongState: 7,
      unreadable: 1,
      corrected: 7,
    });
    expect(formatReconciliationSummary(appliedFindings, true)).toEqual([
      'APPLY: 7 license order(s) in the wrong state; 1 unreadable (could not read checkout from Stripe, skipped)',
      'Corrected: 7',
    ]);
    expect(await statuses(rows)).toEqual({
      expired: 'unpaid',
      open: 'awaiting_payment',
      paid: 'failed',
      processing: 'awaiting_payment',
      declined: 'unpaid',
      declinedOneOff: 'unpaid',
      unreadable: 'succeeded',
      issued: 'succeeded',
      cancelled: 'cancelled',
    });
    const openRow = await row(rows.open);
    const openNextRetryMs = new Date(openRow.execution_next_retry_at).getTime();
    expect(openNextRetryMs).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect(openNextRetryMs).toBeLessThanOrEqual(Date.now() + 6 * 60_000);
    const entry = await tenantTable(tenant, 'audit_logs')
      .where({ record_id: rows.issued.id, operation: 'service_request_submission_execution_succeeded' })
      .first();
    expect(entry.details).toMatchObject({ correction: 'reconcile-license-orders' });
    expect(h.starts).toEqual([]);
    expect(h.submitted).toEqual([]);

    // A second run finds only what it could not read.
    const again = await reconcileLicenseOrders({ knex: db, getStripe, apply: true, tenant });
    expect(again.map((finding) => finding.submissionId)).toEqual([rows.unreadable.id]);
    expect(summarizeReconciliationFindings(again)).toEqual({
      wrongState: 0,
      unreadable: 1,
      corrected: 0,
    });
    expect(formatReconciliationSummary(again, true)).toEqual([
      'APPLY: 0 license order(s) in the wrong state; 1 unreadable (could not read checkout from Stripe, skipped)',
      'Corrected: 0',
    ]);
  });
});

describe('client portal Last updated tracks license order status transitions', () => {
  const earlier = new Date('2026-12-20T10:00:00.000Z');

  it.each([
    ['succeeded', async (order: Order) => { await deliver(order); }],
    ['unpaid', async (order: Order) => {
      session(order, { status: 'expired' });
      await webhook(order, 'checkout.session.expired');
    }],
    ['cancelled', async (order: Order) => {
      await cancelServiceRequestSubmission({ knex: db, tenant: order.fixture.tenant, submissionId: order.id });
    }],
  ] as const)(
    'returns updated_at strictly after submitted_at on list and detail after transitioning to %s',
    async (expectedStatus, transition) => {
      const order = await placeOrder();
      await patch(order, { created_at: earlier, updated_at: earlier });

      await transition(order);

      const scope = clientReadScope(order.fixture.tenant, order.fixture.clientId);
      const list = await listClientServiceRequestSubmissions(db, order.fixture.tenant, scope);
      const listRow = list.find((entry) => entry.submission_id === order.id);
      const detail = await getClientServiceRequestSubmissionDetail(db, order.fixture.tenant, scope, order.id);

      expect(listRow).toBeDefined();
      expect(listRow?.execution_status).toBe(expectedStatus);
      expect(listRow?.updated_at).toBeDefined();
      expect(listRow?.submitted_at).toBeDefined();
      if (listRow?.updated_at && listRow?.submitted_at) {
        expect(new Date(listRow.updated_at).getTime()).toBeGreaterThan(new Date(listRow.submitted_at).getTime());
      }

      expect(detail).not.toBeNull();
      expect(detail?.execution_status).toBe(expectedStatus);
      expect(detail?.updated_at).toBeDefined();
      expect(detail?.submitted_at).toBeDefined();
      if (detail?.updated_at && detail?.submitted_at) {
        expect(new Date(detail.updated_at).getTime()).toBeGreaterThan(new Date(detail.submitted_at).getTime());
      }
    }
  );

  it('strips updated_at from list and detail when redacted by field policy', async () => {
    const order = await placeOrder();
    await patch(order, { created_at: earlier, updated_at: earlier });
    await deliver(order);

    const baseScope = clientReadScope(order.fixture.tenant, order.fixture.clientId);
    const redactedScope = {
      ...baseScope,
      subject: {
        tenant: order.fixture.tenant,
        userId: order.fixture.requesterUserId,
        userType: 'client',
      },
      requestCache: new RequestLocalAuthorizationCache(),
      rules: [
        {
          id: 'hide-updated-at',
          resource: 'service_request_submission',
          action: 'read',
          redactedFields: ['updated_at'],
        },
      ],
    } as unknown as ServiceRequestReadScope;

    const list = await listClientServiceRequestSubmissions(db, order.fixture.tenant, redactedScope);
    const listRow = list.find((entry) => entry.submission_id === order.id);
    const detail = await getClientServiceRequestSubmissionDetail(db, order.fixture.tenant, redactedScope, order.id);

    expect(listRow).toBeDefined();
    expect(listRow).not.toHaveProperty('updated_at');
    expect(detail).not.toBeNull();
    expect(detail).not.toHaveProperty('updated_at');
  });
});

describe('payment links for staff on-behalf and v1 API license orders', () => {
  async function newStaffLicenseScenario() {
    const scenario = await newScenario();
    const { fixture, definitionId } = scenario;
    extraCleanupTenants.add(fixture.tenant);

    const licenseFormSchema = {
      fields: [
        { key: 'tier', type: 'select', label: 'Tier', required: true, options: [{ label: 'Pro', value: 'pro' }] },
        { key: 'seats', type: 'short-text', label: 'Number of seats', required: true },
        {
          key: 'transport',
          type: 'select',
          label: 'License delivery',
          required: true,
          options: [
            { label: 'Connected monthly', value: 'connected-monthly' },
            { label: 'Air-gapped annual', value: 'airgap-annual' },
          ],
        },
      ],
    };
    await tenantTable(fixture.tenant, 'service_request_definitions')
      .where({ definition_id: definitionId })
      .update({ form_schema: licenseFormSchema });
    await tenantTable(fixture.tenant, 'service_request_definition_versions')
      .where({ definition_id: definitionId })
      .update({ form_schema_snapshot: licenseFormSchema });

    const technicianId = uuidv4();
    const contactId = uuidv4();
    await tenantTable(fixture.tenant, 'users').insert({
      tenant: fixture.tenant,
      user_id: technicianId,
      username: `tech-${technicianId.slice(0, 8)}`,
      hashed_password: 'not-used',
      email: `tech-${technicianId.slice(0, 8)}@example.com`,
      user_type: 'internal',
    });
    await tenantTable(fixture.tenant, 'contacts').insert({
      tenant: fixture.tenant,
      contact_name_id: contactId,
      full_name: 'Buyer Contact',
      email: `buyer-${contactId.slice(0, 8)}@example.com`,
      client_id: fixture.clientId,
    });
    await tenantTable(fixture.tenant, 'roles').insert(
      DEFAULT_ROLES.psa
        .filter((role: any) => !role.legacy)
        .map((role: any) => ({
          tenant: fixture.tenant,
          role_name: role.roleName,
          description: `${role.roleName} (${role.msp ? 'msp' : 'client'})`,
          msp: role.msp,
          client: role.client,
        }))
    );
    await syncPermissionCatalog(db, fixture.tenant, 'psa');
    const techRole = await tenantTable(fixture.tenant, 'roles')
      .where({ role_name: 'Technician', msp: true, client: false })
      .first('role_id');
    await tenantTable(fixture.tenant, 'user_roles').insert({
      tenant: fixture.tenant,
      user_id: technicianId,
      role_id: techRole.role_id,
    });

    h.authUser = { user_id: technicianId, tenant: fixture.tenant, user_type: 'internal', roles: [] };

    return { ...scenario, technicianId, contactId };
  }

  async function submitViaApi(
    s: Awaited<ReturnType<typeof newStaffLicenseScenario>>,
    clientSubmissionKey?: string
  ) {
    const controller = new ApiServiceRequestController();
    const request = new NextRequest(
      `http://localhost/api/v1/service-requests/${s.definitionId}/submissions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: s.fixture.clientId,
          contactId: s.contactId,
          payload: { tier: 'pro', seats: '5', transport: 'connected-monthly' },
          ...(clientSubmissionKey ? { clientSubmissionKey } : {}),
        }),
      }
    );
    Object.assign(request, {
      context: { tenant: s.fixture.tenant, userId: s.technicianId, user: h.authUser },
    });
    vi.spyOn(controller as any, 'authenticate').mockResolvedValue(request);
    const response = await controller.submit()(request);
    return { status: response.status, body: await response.json() };
  }

  function submitViaStaff(
    s: Awaited<ReturnType<typeof newStaffLicenseScenario>>,
    clientSubmissionKey?: string
  ) {
    const form = new FormData();
    form.set('tier', 'pro');
    form.set('seats', '5');
    form.set('transport', 'connected-monthly');
    if (clientSubmissionKey) form.set(CLIENT_SUBMISSION_KEY_FIELD_NAME, clientSubmissionKey);
    return submitOnBehalfServiceRequestAction(s.fixture.clientId, s.contactId, s.definitionId, form);
  }

  it('1: staff on-behalf order returns awaiting_payment with paymentLink (url and expiresAt)', async () => {
    const s = await newStaffLicenseScenario();
    const outcome = await submitViaStaff(s);

    expect(outcome.status).toBe('success');
    if (outcome.status !== 'success') throw new Error('expected success');
    expect(outcome.executionStatus).toBe('awaiting_payment');
    expect(outcome.replayed).toBe(false);
    expect(outcome.ticketId).toBeNull();
    expect(outcome.paymentLink).not.toBeNull();

    const stored = await tenantTable(s.fixture.tenant, 'service_request_submissions')
      .where({ submission_id: outcome.submissionId })
      .first();
    const sessionId = String(stored.workflow_execution_id).replace('stripe_session_', '');
    const stripeSession = h.sessions.get(sessionId);
    expect(outcome.paymentLink).toEqual({
      url: stripeSession.url,
      expiresAt: new Date(stripeSession.expires_at * 1000).toISOString(),
    });
    // Fresh order must not make a second Stripe retrieve call.
    expect(h.retrieveOptions).toHaveLength(0);
  });

  it('2 & 3: API order returns 201 with paymentLink; replay returns 200 with same link and creates no second session', async () => {
    const s = await newStaffLicenseScenario();
    const key = uuidv4();

    const first = await submitViaApi(s, key);
    expect(first.status).toBe(201);
    expect(first.body.data.executionStatus).toBe('awaiting_payment');
    expect(first.body.data.ticketId).toBeNull();
    expect(first.body.data.paymentLink).toMatchObject({
      url: expect.stringMatching(/^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/),
      expiresAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
    expect(h.sessions.size).toBe(1);

    const replay = await submitViaApi(s, key);
    expect(replay.status).toBe(200);
    expect(replay.body.data.submissionId).toBe(first.body.data.submissionId);
    expect(replay.body.data.executionStatus).toBe('awaiting_payment');
    expect(replay.body.data.paymentLink).toEqual(first.body.data.paymentLink);
    expect(h.sessions.size).toBe(1);
    expect(h.retrieveOptions.at(-1)).toEqual({ timeout: 10_000, maxNetworkRetries: 0 });
  });

  it('4: replay returns paymentLink: null when checkout is expired, paid, processing, past expiry, non-https, or submission is unpaid/cancelled/succeeded', async () => {
    const s = await newStaffLicenseScenario();
    const key = uuidv4();
    const first = await submitViaApi(s, key);
    const submissionId = first.body.data.submissionId as string;
    const stored = await tenantTable(s.fixture.tenant, 'service_request_submissions')
      .where({ submission_id: submissionId })
      .first();
    const sessionId = String(stored.workflow_execution_id).replace('stripe_session_', '');
    const baseSession = structuredClone(h.sessions.get(sessionId));

    // Expired checkout
    h.sessions.set(sessionId, { ...structuredClone(baseSession), status: 'expired' });
    expect((await submitViaApi(s, key)).body.data.paymentLink).toBeNull();

    // Paid checkout (before webhook flips status)
    h.sessions.set(sessionId, { ...structuredClone(baseSession), ...PAID });
    expect((await submitViaApi(s, key)).body.data.paymentLink).toBeNull();

    // Processing checkout (async payment not yet confirmed)
    h.sessions.set(sessionId, { ...structuredClone(baseSession), ...UNCONFIRMED });
    expect((await submitViaApi(s, key)).body.data.paymentLink).toBeNull();

    // Open checkout whose expires_at is in the past
    h.sessions.set(sessionId, {
      ...structuredClone(baseSession),
      expires_at: Math.floor(Date.now() / 1000) - 10,
    });
    expect((await submitViaApi(s, key)).body.data.paymentLink).toBeNull();

    // Open checkout with non-https URL
    h.sessions.set(sessionId, {
      ...structuredClone(baseSession),
      url: 'http://checkout.stripe.com/c/pay/insecure',
    });
    expect((await submitViaApi(s, key)).body.data.paymentLink).toBeNull();

    // Restore open checkout, then test non-awaiting_payment DB statuses
    h.sessions.set(sessionId, structuredClone(baseSession));
    for (const status of ['unpaid', 'cancelled', 'succeeded'] as const) {
      await tenantTable(s.fixture.tenant, 'service_request_submissions')
        .where({ submission_id: submissionId })
        .update({ execution_status: status });
      const replayed = await submitViaApi(s, key);
      expect(replayed.status).toBe(200);
      expect(replayed.body.data.executionStatus).toBe(status);
      expect(replayed.body.data.paymentLink).toBeNull();
    }
  });

  it('5: replay when Stripe is unreachable returns 200 with paymentLink: null and leaves the DB row unchanged', async () => {
    const s = await newStaffLicenseScenario();
    const key = uuidv4();
    const first = await submitViaApi(s, key);
    const submissionId = first.body.data.submissionId as string;

    const beforeRow = await tenantTable(s.fixture.tenant, 'service_request_submissions')
      .where({ submission_id: submissionId })
      .first();

    h.stripeDown = true;
    const replay = await submitViaApi(s, key);
    expect(replay.status).toBe(200);
    expect(replay.body.data).toEqual({
      submissionId,
      executionStatus: 'awaiting_payment',
      ticketId: null,
      paymentLink: null,
    });

    const afterRow = await tenantTable(s.fixture.tenant, 'service_request_submissions')
      .where({ submission_id: submissionId })
      .first();
    expect(afterRow).toEqual(beforeRow);
  });

  it('6: after payment webhook and license delivery, order is succeeded and payment link is null', async () => {
    const s = await newStaffLicenseScenario();
    const key = uuidv4();
    const first = await submitViaApi(s, key);
    const submissionId = first.body.data.submissionId as string;
    const stored = await tenantTable(s.fixture.tenant, 'service_request_submissions')
      .where({ submission_id: submissionId })
      .first();
    const sessionId = String(stored.workflow_execution_id).replace('stripe_session_', '');
    const order: Order = {
      fixture: s.fixture,
      definitionId: s.definitionId,
      id: submissionId,
      redirectUrl: first.body.data.paymentLink.url,
      sessionId,
    };

    session(order, PAID);
    await webhook(order, 'checkout.session.completed');
    await deliver(order);

    expect((await row(order)).execution_status).toBe('succeeded');
    expect(await getSubmissionPaymentLink({ knex: db, tenant: s.fixture.tenant, submissionId })).toBeNull();
    const replay = await submitViaApi(s, key);
    expect(replay.status).toBe(200);
    expect(replay.body.data.executionStatus).toBe('succeeded');
    expect(replay.body.data.paymentLink).toBeNull();
  });

  it('7: checkout URL never appears in the submission row, audit/history rows, or published events', async () => {
    const s = await newStaffLicenseScenario();
    const key = uuidv4();
    const first = await submitViaApi(s, key);
    const checkoutUrl = first.body.data.paymentLink.url as string;
    expect(checkoutUrl).toContain('https://checkout.stripe.com/c/pay/');

    await submitViaApi(s, key);
    await getSubmissionPaymentLink({
      knex: db,
      tenant: s.fixture.tenant,
      submissionId: first.body.data.submissionId,
    });

    const submissionRow = await tenantTable(s.fixture.tenant, 'service_request_submissions')
      .where({ submission_id: first.body.data.submissionId })
      .first();
    const auditRows = await tenantTable(s.fixture.tenant, 'audit_logs').select('*');

    expect(JSON.stringify(submissionRow)).not.toContain(checkoutUrl);
    expect(JSON.stringify(auditRows)).not.toContain(checkoutUrl);
    expect(JSON.stringify(h.rawEvents)).not.toContain(checkoutUrl);
  });
});
