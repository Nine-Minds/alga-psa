import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import {
  ALGAPAY_DEFAULT_AUTHORITY_MS,
  ALGAPAY_V1_FIXTURES,
  AlgaPayAuthError,
  AlgaPayClient,
  AlgaPayConfigurationError,
  AlgaPayConflictError,
  AlgaPayCursorExpiredError,
  AlgaPayNotFoundError,
  AlgaPayTransportError,
  AlgaPayValidationError,
  evaluateEventBatch,
  loadAlgaPayV1Fixtures,
} from '@alga-psa/shared/lib/algapay';
import algapay from '../src/index';
import type { AlgaPayEmulatorCore } from '../src/core';

async function expectRejects<T extends Error>(
  promise: Promise<unknown>,
  ctor: abstract new (...args: never[]) => T,
  assert?: (err: T) => void,
): Promise<T> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ctor);
  const typed = caught as T;
  assert?.(typed);
  return typed;
}

let host: EmulatorHost;
let controlUrl: string;
let apiBaseUrl: string;

async function controlPost<T = unknown>(pathSuffix: string, body: unknown = {}): Promise<T> {
  const res = await fetch(`${controlUrl}/control/${pathSuffix}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; result?: T; error?: string };
  if (!res.ok || !json.ok) {
    throw new Error(`Control POST ${pathSuffix} failed (${res.status}): ${json.error ?? JSON.stringify(json)}`);
  }
  return json.result as T;
}

async function controlGet<T = unknown>(pathSuffix: string): Promise<T> {
  const res = await fetch(`${controlUrl}/control/${pathSuffix}`);
  const json = (await res.json()) as { ok: boolean; result?: T; error?: string };
  if (!res.ok || !json.ok) {
    throw new Error(`Control GET ${pathSuffix} failed (${res.status}): ${json.error ?? JSON.stringify(json)}`);
  }
  return json.result as T;
}

function makeClient(opts: {
  accessToken?: string;
  writerGeneration?: number;
  maxAttempts?: number;
  sleeps?: number[];
  clock?: () => Date;
} = {}): AlgaPayClient {
  return new AlgaPayClient({
    environment: 'sandbox',
    baseUrl: apiBaseUrl,
    accessToken: opts.accessToken,
    writerGeneration: opts.writerGeneration,
    clock: opts.clock ?? (() => host.clock.now()),
    sleep: async (ms) => {
      opts.sleeps?.push(ms);
    },
    rng: () => 0.5,
    retry: {
      maxAttempts: opts.maxAttempts ?? 4,
      initialDelayMs: 50,
      maxDelayMs: 10_000,
      maxTotalRetryDelayMs: 30_000,
      timeoutMs: 5_000,
    },
  });
}

async function seedDefaultConnection(overrides: Record<string, unknown> = {}) {
  return controlPost<{
    connection: { connection_id: string; writer_generation: number };
    credentials: { access_token: string; refresh_token: string; expires_at: string };
  }>('algapay/seed/connection', overrides);
}

beforeAll(async () => {
  host = new EmulatorHost({
    emulators: [algapay],
    controlPort: 0,
    ports: { algapay: 0 },
    seed: 42,
  });
  const started = await host.start();
  controlUrl = `http://127.0.0.1:${started.controlPort}`;
  apiBaseUrl = `http://127.0.0.1:${started.ports.algapay}/v1`;
});

afterAll(async () => {
  await host.stop();
});

beforeEach(async () => {
  host.clock.resetOffset();
  await host.reset('algapay');
});

describe('AlgaPay v1 consumer contract tests (AlgaPayClient <-> @alga-psa/emulator-algapay)', () => {
  it('validates all shared fixtures and exercises full onboarding, single-use exchange, refresh, abandonment, and expiry', async () => {
    const manifest = loadAlgaPayV1Fixtures();
    expect(manifest.paymentRequests.createSandboxInvoiceRequest.external_reference).toBe('demo-invoice');

    const anonClient = makeClient();
    const started = await anonClient.createConnection(manifest.connections.createRequest);
    expect(started.status).toBe('pending_approval');
    expect(started.environment).toBe('sandbox');

    // Polling before approval stays pending_approval.
    const pending = await anonClient.exchangeConnection({ poll_handle: started.poll_handle });
    expect(pending.status).toBe('pending_approval');

    // Merchant approves access in browser; exchange succeeds ONCE.
    await controlPost('algapay/actions/approve-onboarding', { pollHandle: started.poll_handle });
    const exchanged = await anonClient.exchangeConnection({ poll_handle: started.poll_handle });
    expect(exchanged.status).toBe('approved');
    if (exchanged.status !== 'approved') throw new Error('expected approved');

    // Second exchange of same single-use poll_handle fails with 409 carrying current_state.
    await expectRejects(
      anonClient.exchangeConnection({ poll_handle: started.poll_handle }),
      AlgaPayConflictError,
      (err) => {
        expect(err.code).toBe('approval_already_exchanged');
        expect(err.currentState).toBeDefined();
      },
    );

    // Authorized client reads current connection and refreshes credentials.
    const authedClient = makeClient({
      accessToken: exchanged.credentials.access_token,
      writerGeneration: exchanged.connection.writer_generation,
    });
    const current = await authedClient.getCurrentConnection();
    expect(current.connection_id).toBe(exchanged.connection.connection_id);
    expect(current.writer_generation).toBe(1);
    expect(current.environment).toBe('sandbox');

    const refreshed = await anonClient.refreshCredentials({
      refresh_token: exchanged.credentials.refresh_token,
    });
    expect(refreshed.access_token).not.toBe(exchanged.credentials.access_token);

    // Abandoned flow returns 409 onboarding_abandoned and can be restarted cleanly.
    const abandonedFlow = await anonClient.createConnection(manifest.connections.createRequest);
    await controlPost('algapay/actions/abandon-onboarding', { pollHandle: abandonedFlow.poll_handle });
    await expectRejects(
      anonClient.exchangeConnection({ poll_handle: abandonedFlow.poll_handle }),
      AlgaPayConflictError,
      (err) => {
        expect(err.code).toBe('onboarding_abandoned');
      },
    );

    // Expired flow returns 410 onboarding_expired and can be restarted cleanly.
    const expiringFlow = await anonClient.createConnection(manifest.connections.createRequest);
    host.clock.advance('31m');
    await expectRejects(
      anonClient.exchangeConnection({ poll_handle: expiringFlow.poll_handle }),
      AlgaPayCursorExpiredError,
      (err) => {
        expect(err.code).toBe('onboarding_expired');
      },
    );

    const restarted = await anonClient.createConnection(manifest.connections.createRequest);
    expect(restarted.status).toBe('pending_approval');
  });

  it('enforces multi-connection tenant isolation, grants, capabilities, and shared fixture wire payloads', async () => {
    const connA = await seedDefaultConnection({ tenant_reference: 'ten_alpha' });
    const connB = await seedDefaultConnection({
      tenant_reference: 'ten_beta',
      enabled_capabilities: { pdf_transfer: false },
      grants: ['connections:read', 'customers:write', 'payment_requests:read', 'payment_requests:write'],
    });

    const clientA = makeClient({ accessToken: connA.credentials.access_token, writerGeneration: 1 });
    const clientB = makeClient({ accessToken: connB.credentials.access_token, writerGeneration: 1 });

    // Upsert customer and publish exact synthetic sandbox invoice fixture on Connection A.
    const custA = await clientA.upsertCustomer(ALGAPAY_V1_FIXTURES.customers.upsertMinimalRequest);
    expect(custA.external_reference).toBe('demo-profile');

    const authority24h = new Date(host.clock.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString();
    const prA = await clientA.createPaymentRequest(
      {
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
        collection: {
          ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest.collection,
          authority_until: authority24h,
        },
      },
      { idempotencyKey: 'idem_demo_create_1' },
    );
    expect(prA.external_reference).toBe('demo-invoice');
    expect(prA.amount).toBe(345000);
    expect(prA.currency).toBe('USD');
    expect(prA.revision).toBe(1);

    // Altered Idempotency-Key reuse fails with 409 carrying current_state.
    await expectRejects(
      clientA.createPaymentRequest(
        {
          ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
          amount: 300000,
          collection: {
            ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest.collection,
            authority_until: authority24h,
          },
        },
        { idempotencyKey: 'idem_demo_create_1' },
      ),
      AlgaPayConflictError,
      (err) => {
        expect(err.code).toBe('idempotency_conflict');
        expect(err.currentState).toBeDefined();
      },
    );

    // Connection B cannot read Connection A's payment request (404 isolation).
    await expect(clientB.getPaymentRequest(prA.request_id)).rejects.toBeInstanceOf(AlgaPayNotFoundError);

    // Connection B lacks pdf_transfer capability (403 capability_disabled).
    await expectRejects(
      clientB.createPaymentRequest({
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createConsentedRichRequest,
        collection: {
          ...ALGAPAY_V1_FIXTURES.paymentRequests.createConsentedRichRequest.collection,
          authority_until: authority24h,
        },
      }),
      AlgaPayAuthError,
      (err) => {
        expect(err.status).toBe(403);
        expect(err.code).toBe('capability_disabled');
      },
    );

    // Connection B lacks refunds:write grant (403 missing_grant).
    await expectRejects(
      clientB.createRefund(ALGAPAY_V1_FIXTURES.paymentsPayoutsRefunds.createRefundRequest),
      AlgaPayAuthError,
      (err) => {
        expect(err.status).toBe(403);
        expect(err.code).toBe('missing_grant');
      },
    );

    // Expired access token answers 401 token_expired without retry.
    host.clock.advance('61m');
    await expectRejects(clientA.getCurrentConnection(), AlgaPayAuthError, (err) => {
      expect(err.status).toBe(401);
      expect(err.code).toBe('token_expired');
    });
  });

  it('honors backoff, jitter, Retry-After (delta-seconds & HTTP-date), and Idempotency-Key stability against live operation faults', async () => {
    const seeded = await seedDefaultConnection();
    const sleeps: number[] = [];
    const fixedClientNow = new Date('2027-01-01T12:00:00Z');
    const client = makeClient({
      accessToken: seeded.credentials.access_token,
      writerGeneration: 1,
      sleeps,
      maxAttempts: 5,
      clock: () => fixedClientNow,
    });

    // Inject 429 delta-seconds, then 429 HTTP-date, then 503.
    await controlPost('algapay/faults/operation-fault/arm', {
      operation: 'POST /payment-requests',
      status: 429,
      retryAfter: 2,
      remaining: 1,
    });
    await controlPost('algapay/faults/operation-fault/arm', {
      operation: 'POST /payment-requests',
      status: 429,
      retryAfter: 'Fri, 01 Jan 2027 12:00:04 GMT',
      remaining: 1,
    });
    await controlPost('algapay/faults/operation-fault/arm', {
      operation: 'POST /payment-requests',
      status: 503,
      remaining: 1,
    });

    const pr = await client.createPaymentRequest(
      {
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
        collection: {
          ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest.collection,
          authority_until: new Date(host.clock.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString(),
        },
      },
      { idempotencyKey: 'idem_retry_stable_01' },
    );
    expect(pr.external_reference).toBe('demo-invoice');
    expect(sleeps).toEqual([2000, 4000, 150]);

    // Exactly one payment request was created.
    const storedRequests = await controlGet<Array<{ request_id: string }>>('algapay/state/payment-requests');
    expect(storedRequests).toHaveLength(1);

    // Non-retryable 400/422 never retries.
    const noRetrySleeps: number[] = [];
    const client2 = makeClient({
      accessToken: seeded.credentials.access_token,
      writerGeneration: 1,
      sleeps: noRetrySleeps,
    });
    await controlPost('algapay/faults/operation-fault/arm', {
      operation: 'GET /connections/current',
      status: 422,
      code: 'validation_error',
      remaining: 3,
    });
    await expect(client2.getCurrentConnection()).rejects.toBeInstanceOf(AlgaPayValidationError);
    expect(noRetrySleeps).toEqual([]);
  });

  it('Gate 1 (T005): offline guest checkout within 24h authority, expiry blocks new collections and defers autopay, in-flight completes and renew requires reconciled If-Match', async () => {
    const seeded = await seedDefaultConnection();
    const connId = seeded.connection.connection_id;
    const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1 });

    const authority24h = new Date(host.clock.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString();

    // Publish demo-invoice (24h authority), an untouched invoice, and an autopay invoice.
    const inFlightPr = await client.createPaymentRequest({
      ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
      collection: { mode: 'manual', authority_until: authority24h },
    });
    const untouchedPr = await client.createPaymentRequest({
      ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
      external_reference: 'inv-untouched-expiry',
      display_reference: 'INV-UNTOUCHED',
      collection: { mode: 'manual', authority_until: authority24h },
    });
    const autopayPr = await client.createPaymentRequest({
      ...ALGAPAY_V1_FIXTURES.paymentRequests.createAutopayRequest,
      collection: { mode: 'automatic', authority_until: authority24h },
    });

    // PSA goes offline at T+6h while guest starts a partial checkout within authority.
    host.clock.advance('6h');
    const startedCheckout = await controlPost<{ attempt: { attempt_id: string }; payment: { payment_id: string } }>(
      'algapay/actions/start-guest-checkout',
      {
        connectionId: connId,
        requestId: inFlightPr.request_id,
        method: 'ach_debit',
        amount: 100000,
      },
    );

    // Advance virtual clock past authority_until (T+25h total).
    host.clock.advance('19h');

    // Refresh credentials after 25h elapsed (token TTL is 1h).
    const freshCreds = await client.refreshCredentials({ refresh_token: seeded.credentials.refresh_token });
    const reconnectedClient = makeClient({
      accessToken: freshCreds.access_token,
      writerGeneration: 1,
    });

    // New guest checkout on expired untouched request MUST be blocked with 409 authority_expired.
    const blockedRes = await fetch(`${controlUrl}/control/algapay/actions/start-guest-checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionId: connId, requestId: untouchedPr.request_id }),
    });
    expect(blockedRes.status).toBe(409);

    // Automatic debit attempt past authority cannot be approved (409 authority_expired) and must be deferred.
    const autoReq = await controlPost<{ attempt: { attempt_id: string; revision: number; amount: number; currency: string } }>(
      'algapay/actions/request-confirmation',
      { connectionId: connId, requestId: autopayPr.request_id },
    );
    await expectRejects(
      reconnectedClient.submitConfirmation({
        attempt_id: autoReq.attempt.attempt_id,
        request_id: autopayPr.request_id,
        amount: autoReq.attempt.amount,
        currency: autoReq.attempt.currency,
        revision: autoReq.attempt.revision,
        decision: 'approve',
      }),
      AlgaPayConflictError,
      (err) => {
        expect(err.code).toBe('authority_expired');
      },
    );

    // Status reads still work after authority expiry.
    const expiredRead = await reconnectedClient.getPaymentRequest(untouchedPr.request_id);
    expect(expiredRead.state).toBe('expired');

    // In-flight guest checkout STILL completes after authority_until, advancing revision from 1 -> 2.
    const completed = await controlPost<{ paymentRequest: { revision: number; state: string; amount_remaining: number } }>(
      'algapay/actions/complete-collection-attempt',
      { connectionId: connId, attemptId: startedCheckout.attempt.attempt_id },
    );
    expect(completed.paymentRequest.revision).toBe(2);
    expect(completed.paymentRequest.amount_remaining).toBe(245000);

    // PSA reconnects and tries to renew using stale pre-offline revision 1 -> 409 with current_state!
    await expectRejects(
      reconnectedClient.renewPaymentRequest(inFlightPr.request_id, {}, { ifMatch: 1 }),
      AlgaPayConflictError,
      (err) => {
        expect(err.code).toBe('revision_conflict');
        expect(err.currentState?.revision).toBe(2);
      },
    );

    // Client reconciles incoming events and current request state, then renews with reconciled If-Match: 2.
    const events = await reconnectedClient.listEvents();
    expect(events.data.some((e) => e.type === 'payment.succeeded' && e.request_id === inFlightPr.request_id)).toBe(true);
    const reconciled = await reconnectedClient.getPaymentRequest(inFlightPr.request_id);
    expect(reconciled.revision).toBe(2);

    const renewed = await reconnectedClient.renewPaymentRequest(
      inFlightPr.request_id,
      { reason: 'Reconciled offline partial checkout' },
      { ifMatch: reconciled.revision },
    );
    expect(renewed.revision).toBe(3);
    expect(renewed.state).toBe('partially_paid');
    expect(Date.parse(renewed.collection.authority_until)).toBeGreaterThan(host.clock.now().getTime());
  });

  it('Gate 2: stale automatic debit confirmation (stale revision or expired deadline) is rejected cleanly', async () => {
    const seeded = await seedDefaultConnection();
    const connId = seeded.connection.connection_id;
    const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1 });
    const authority24h = new Date(host.clock.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString();

    const autopayPr = await client.createPaymentRequest({
      ...ALGAPAY_V1_FIXTURES.paymentRequests.createAutopayRequest,
      collection: { mode: 'automatic', authority_until: authority24h },
    });

    // Request confirmation, then advance past deadline -> approve rejected with 409 confirmation_conflict.
    const expiredAttempt = await controlPost<{ attempt: { attempt_id: string } }>(
      'algapay/actions/request-confirmation',
      { connectionId: connId, requestId: autopayPr.request_id, deadlineMsFromNow: 60_000 },
    );
    host.clock.advance('2m');
    await expectRejects(
      client.submitConfirmation({
        attempt_id: expiredAttempt.attempt.attempt_id,
        request_id: autopayPr.request_id,
        amount: autopayPr.amount,
        currency: autopayPr.currency,
        revision: autopayPr.revision,
        decision: 'approve',
      }),
      AlgaPayConflictError,
      (err) => {
        expect(err.code).toBe('confirmation_conflict');
      },
    );

    // Amend invoice to revision 2, then request a stale confirmation referencing revision 1.
    const amended = await client.patchPaymentRequest(
      autopayPr.request_id,
      { amount: 100000, reason: 'Credit applied' },
      { ifMatch: 1 },
    );
    expect(amended.revision).toBe(2);

    const staleAttempt = await controlPost<{ attempt: { attempt_id: string } }>(
      'algapay/actions/request-confirmation',
      { connectionId: connId, requestId: autopayPr.request_id, revision: 1, amount: 125000 },
    );

    // Approving stale revision fails with 409 + current_state showing expected_revision: 2.
    await expectRejects(
      client.submitConfirmation({
        attempt_id: staleAttempt.attempt.attempt_id,
        request_id: autopayPr.request_id,
        amount: 125000,
        currency: 'USD',
        revision: 1,
        decision: 'approve',
      }),
      AlgaPayConflictError,
      (err) => {
        expect(err.code).toBe('confirmation_conflict');
        expect(err.currentState?.expected_revision).toBe(2);
      },
    );

    // Deferring resolves the stale attempt cleanly and frees the request.
    const deferred = await client.submitConfirmation({
      attempt_id: staleAttempt.attempt.attempt_id,
      request_id: autopayPr.request_id,
      amount: 125000,
      currency: 'USD',
      revision: 1,
      decision: 'defer',
      reason: 'Stale revision 1 superseded by revision 2',
    });
    expect(deferred.status).toBe('deferred');
  });

  it('Gate 3: credit amendment and withdrawal racing an active checkout return 409 active_collection_attempt with current_state', async () => {
    const seeded = await seedDefaultConnection();
    const connId = seeded.connection.connection_id;
    const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1 });

    const pr = await client.createPaymentRequest({
      ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
      collection: {
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest.collection,
        authority_until: new Date(host.clock.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString(),
      },
    });
    const checkout = await controlPost<{ attempt: { attempt_id: string } }>(
      'algapay/actions/start-guest-checkout',
      { connectionId: connId, requestId: pr.request_id },
    );

    // PATCH (credit) collides with active attempt.
    await expectRejects(
      client.patchPaymentRequest(pr.request_id, { amount: 250000, reason: 'Credit note' }, { ifMatch: 1 }),
      AlgaPayConflictError,
      (err) => {
        expect(err.code).toBe('active_collection_attempt');
        expect(err.currentState?.active_attempt_id).toBe(checkout.attempt.attempt_id);
      },
    );

    // Withdraw also collides with active attempt.
    await expectRejects(
      client.withdrawPaymentRequest(pr.request_id, { reason: 'Void invoice' }, { ifMatch: 1 }),
      AlgaPayConflictError,
      (err) => {
        expect(err.code).toBe('active_collection_attempt');
      },
    );

    // Second guest checkout is also blocked by exclusive serialization.
    const secondCheckout = await fetch(`${controlUrl}/control/algapay/actions/start-guest-checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionId: connId, requestId: pr.request_id }),
    });
    expect(secondCheckout.status).toBe(409);

    // Once attempt fails, withdrawal succeeds.
    await controlPost('algapay/actions/fail-collection-attempt', {
      connectionId: connId,
      attemptId: checkout.attempt.attempt_id,
    });
    const withdrawn = await client.withdrawPaymentRequest(
      pr.request_id,
      { reason: 'Invoice voided after failed payment' },
      { ifMatch: 1 },
    );
    expect(withdrawn.state).toBe('withdrawn');
    expect(withdrawn.revision).toBe(2);
  });

  it('Gate 4: ambiguous lost-response on delivery and payment-request creation recovers safely without duplication', async () => {
    const seeded = await seedDefaultConnection();
    const connId = seeded.connection.connection_id;

    // 4a: lost-response (destroy) on POST /payment-requests -> client retries automatically with SAME Idempotency-Key.
    const retryingClient = makeClient({
      accessToken: seeded.credentials.access_token,
      writerGeneration: 1,
      maxAttempts: 3,
    });
    await controlPost('algapay/faults/lost-response/arm', {
      operation: 'POST /payment-requests',
      mode: 'destroy',
      remaining: 1,
    });

    const pr = await retryingClient.createPaymentRequest(
      {
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
        collection: {
          ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest.collection,
          authority_until: new Date(host.clock.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString(),
        },
      },
      { idempotencyKey: 'idem_lost_pr_001' },
    );
    const allRequests = await controlGet<Array<{ request_id: string }>>('algapay/state/payment-requests');
    expect(allRequests).toHaveLength(1);
    expect(allRequests[0].request_id).toBe(pr.request_id);

    // 4b: lost-response on delivery -> single-attempt caller sees transport error, checks GET /deliveries/{send_reference} instead of duplicating send.
    const singleAttemptClient = makeClient({
      accessToken: seeded.credentials.access_token,
      writerGeneration: 1,
      maxAttempts: 1,
    });
    await controlPost('algapay/faults/lost-response/arm', {
      operation: 'POST /payment-requests/:id/deliveries',
      mode: 'destroy',
      remaining: 1,
    });

    await expect(
      singleAttemptClient.createDelivery(pr.request_id, ALGAPAY_V1_FIXTURES.deliveries.createOriginalRequest),
    ).rejects.toBeInstanceOf(AlgaPayTransportError);

    // Query delivery status by send_reference before retrying -> already committed!
    const delivery = await singleAttemptClient.getDelivery(
      ALGAPAY_V1_FIXTURES.deliveries.createOriginalRequest.send_reference,
    );
    expect(delivery.status).toBe('sent');
    expect(delivery.request_id).toBe(pr.request_id);

    const allDeliveries = await controlGet<Array<{ send_reference: string }>>('algapay/state/deliveries');
    expect(allDeliveries).toHaveLength(1);

    // Delivery bounce/delay feedback also emits typed events.
    await controlPost('algapay/actions/emit-delivery-feedback', {
      connectionId: connId,
      sendReference: delivery.send_reference,
      status: 'bounced',
      reason: '550 5.1.1 Mailbox unavailable',
    });
    const bounced = await singleAttemptClient.getDelivery(delivery.send_reference);
    expect(bounced.status).toBe('bounced');
    expect(bounced.bounce_reason).toBe('550 5.1.1 Mailbox unavailable');

    // Outbound PATCH /v1/deliveries/:sendReference updates status idempotently and updates request delivery_status.
    const delayedUpdate = await singleAttemptClient.updateDeliveryStatus(
      delivery.send_reference,
      ALGAPAY_V1_FIXTURES.deliveries.updateStatusDelayedRequest,
      { idempotencyKey: 'patch-delay-1' },
    );
    expect(delayedUpdate.status).toBe('delayed');
    expect(delayedUpdate.delay_reason).toBe(ALGAPAY_V1_FIXTURES.deliveries.updateStatusDelayedRequest.delay_reason);

    const deliveredUpdate = await singleAttemptClient.updateDeliveryStatus(
      delivery.send_reference,
      ALGAPAY_V1_FIXTURES.deliveries.updateStatusDeliveredRequest,
      { idempotencyKey: 'patch-delivered-1' },
    );
    expect(deliveredUpdate.status).toBe('delivered');
    expect(deliveredUpdate.bounce_reason).toBeNull();
    expect(deliveredUpdate.delay_reason).toBeNull();
    const updatedPr = await singleAttemptClient.getPaymentRequest(pr.request_id);
    expect(updatedPr.delivery_status.original).toBe('delivered');
  });

  it('Gate 5: detects duplicate, reordered, gapped events and unknown financial schema_version, then repairs via paginated snapshot', async () => {
    const seeded = await seedDefaultConnection();
    const connId = seeded.connection.connection_id;
    const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1 });

    const authority24h = new Date(host.clock.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString();

    // Generate 3 ordered events (PR create, PR amend, PR2 create).
    const pr1 = await client.createPaymentRequest({
      ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
      collection: {
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest.collection,
        authority_until: authority24h,
      },
    });
    await client.patchPaymentRequest(pr1.request_id, { amount: 300000, reason: 'Discount' }, { ifMatch: 1 });
    await client.createPaymentRequest({
      ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
      external_reference: 'inv-second-for-snapshot',
      display_reference: 'INV-SECOND',
      collection: {
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest.collection,
        authority_until: authority24h,
      },
    });

    // 5a: Duplicate event_id -> skipped cleanly without tripping snapshot repair.
    await controlPost('algapay/faults/event-anomaly/arm', { kind: 'duplicate', remaining: 1 });
    const dupBatch = await client.listEvents();
    const dupEval = evaluateEventBatch(dupBatch.data, { lastSequence: 0, seenEventIds: new Set() });
    expect(dupEval.action).toBe('continue');
    expect(dupEval.duplicates).toHaveLength(1);
    expect(dupEval.accepted).toHaveLength(3);

    // 5b: Reordered events -> triggers stop_and_snapshot_repair.
    await controlPost('algapay/faults/event-anomaly/arm', { kind: 'reorder', remaining: 1 });
    const reorderBatch = await client.listEvents();
    const reorderEval = evaluateEventBatch(reorderBatch.data, { lastSequence: 0, seenEventIds: new Set() });
    expect(reorderEval.action).toBe('stop_and_snapshot_repair');
    expect(reorderEval.anomalies[0].kind).toBe('sequence_gap');

    // 5c: Sequence gap -> triggers stop_and_snapshot_repair.
    await controlPost('algapay/faults/event-anomaly/arm', { kind: 'gap', remaining: 1 });
    const gapBatch = await client.listEvents();
    const gapEval = evaluateEventBatch(gapBatch.data, { lastSequence: 0, seenEventIds: new Set() });
    expect(gapEval.action).toBe('stop_and_snapshot_repair');
    expect(gapEval.anomalies[0].kind).toBe('sequence_gap');

    // 5d: Unknown financial schema_version -> triggers stop_and_snapshot_repair.
    await controlPost('algapay/actions/emit-unknown-schema-event', {
      connectionId: connId,
      schemaVersion: '2.0',
      type: 'payment.succeeded',
      requestId: pr1.request_id,
      externalReference: pr1.external_reference,
    });
    const unknownBatch = await client.listEvents({ after: 'evt_seq_3' });
    const unknownEval = evaluateEventBatch(unknownBatch.data, {
      lastSequence: 3,
      seenEventIds: new Set(dupEval.accepted.map((e) => e.event_id)),
    });
    expect(unknownEval.action).toBe('stop_and_snapshot_repair');
    expect(unknownEval.anomalies[0].kind).toBe('unknown_financial_schema_version');

    // Recover via paginated GET /v1/snapshot (limit: 1 forces multiple pages with consistent high_water_cursor).
    const snapshot = await client.fetchCompleteSnapshot({ limit: 1 });
    expect(snapshot.page_count).toBeGreaterThanOrEqual(2);
    expect(snapshot.high_water_sequence).toBe(4);
    expect(snapshot.high_water_cursor).toBe('evt_seq_4');
    expect(snapshot.open_payment_requests).toHaveLength(2);

    // Resume after high_water_cursor -> caught up.
    const resumed = await client.listEvents({ after: snapshot.high_water_cursor });
    expect(resumed.data).toEqual([]);
    expect(resumed.next_cursor).toBe('evt_seq_4');
  });

  it('Gate 6: restored appliance fences stale writer_generation (403) and recovers expired cursor (410) via snapshot', async () => {
    const seeded = await seedDefaultConnection();
    const connId = seeded.connection.connection_id;
    const oldWriterClient = makeClient({
      accessToken: seeded.credentials.access_token,
      writerGeneration: 1,
    });

    await oldWriterClient.createPaymentRequest({
      ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
      collection: {
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest.collection,
        authority_until: new Date(host.clock.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString(),
      },
    });

    // Transfer / reauthorization rotates writer_generation 1 -> 2.
    const reauth = await oldWriterClient.reauthorizeConnection(ALGAPAY_V1_FIXTURES.connections.reauthorizeRequest);
    expect(new URL(reauth.approval_url).origin).toBe(new URL(ALGAPAY_V1_FIXTURES.connections.reauthorizeResponse.approval_url).origin);
    await controlPost('algapay/actions/approve-onboarding', { pollHandle: reauth.poll_handle });
    const rotated = await oldWriterClient.exchangeConnection({ poll_handle: reauth.poll_handle });
    expect(rotated.status).toBe('approved');
    if (rotated.status !== 'approved') throw new Error('expected approved');
    expect(rotated.connection.writer_generation).toBe(2);
    expect(rotated.connection.installation_reference).toBe(ALGAPAY_V1_FIXTURES.connections.reauthorizeRequest.installation_reference);

    // Restored stale appliance (writer_generation 1) is fenced with 403 stale_writer_generation.
    await expectRejects(
      oldWriterClient.upsertCustomer(ALGAPAY_V1_FIXTURES.customers.upsertMinimalRequest),
      AlgaPayAuthError,
      (err) => {
        expect(err.status).toBe(403);
        expect(err.code).toBe('stale_writer_generation');
      },
    );

    // Active writer (writer_generation 2) succeeds.
    const newWriterClient = makeClient({
      accessToken: rotated.credentials.access_token,
      writerGeneration: 2,
    });
    const cust = await newWriterClient.upsertCustomer(ALGAPAY_V1_FIXTURES.customers.upsertMinimalRequest);
    expect(cust.external_reference).toBe('demo-profile');

    // Expire event cursor -> 410 cursor_expired -> snapshot recovery restores consistency.
    await controlPost('algapay/actions/expire-event-cursor', { connectionId: connId });
    await expect(newWriterClient.listEvents({ after: 'evt_seq_1' })).rejects.toBeInstanceOf(
      AlgaPayCursorExpiredError,
    );

    const snapshot = await newWriterClient.fetchCompleteSnapshot();
    expect(snapshot.open_payment_requests).toHaveLength(1);
    const postRecoveryEvents = await newWriterClient.listEvents({ after: snapshot.high_water_cursor });
    expect(postRecoveryEvents.data).toEqual([]);
  });

  it('Gate 7: late return references original_transaction_id and partial refund preserves immutable payment history', async () => {
    const seeded = await seedDefaultConnection();
    const connId = seeded.connection.connection_id;
    const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1 });

    const authority24h = new Date(host.clock.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString();

    const prForRefund = await client.createPaymentRequest({
      ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
      collection: {
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest.collection,
        authority_until: authority24h,
      },
    });
    const checkout1 = await controlPost<{ attempt: { attempt_id: string }; payment: { payment_id: string; transaction_id: string } }>(
      'algapay/actions/start-guest-checkout',
      { connectionId: connId, requestId: prForRefund.request_id, method: 'card' },
    );
    await controlPost('algapay/actions/complete-collection-attempt', {
      connectionId: connId,
      attemptId: checkout1.attempt.attempt_id,
    });

    // Payout includes the settled payment.
    const payout = await controlPost<{ payout: { payout_id: string; gross_amount: number } }>(
      'algapay/actions/emit-payout',
      { connectionId: connId, paymentIds: [checkout1.payment.payment_id] },
    );
    const fetchedPayout = await client.getPayout(payout.payout.payout_id);
    expect(fetchedPayout.gross_amount).toBe(345000);
    expect((await client.listPayouts()).data).toHaveLength(1);

    // Partial refund does NOT mutate original payment amount or transaction_id.
    const refund = await client.createRefund({
      payment_id: checkout1.payment.payment_id,
      amount: 45000,
      currency: 'USD',
      reason: 'Partial SLA credit refund',
    });
    expect(refund.original_transaction_id).toBe(checkout1.payment.transaction_id);
    expect(refund.amount).toBe(45000);

    const paymentAfterRefund = await client.getPayment(checkout1.payment.payment_id);
    expect(paymentAfterRefund.amount).toBe(345000);
    expect(paymentAfterRefund.transaction_id).toBe(checkout1.payment.transaction_id);
    expect(paymentAfterRefund.status).toBe('partially_refunded');

    // Second invoice settles via ACH, then experiences a late return referencing original_transaction_id.
    const prForReturn = await client.createPaymentRequest({
      ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
      external_reference: 'inv-ach-return',
      display_reference: 'INV-ACH-RETURN',
      collection: {
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest.collection,
        authority_until: authority24h,
      },
    });
    const checkout2 = await controlPost<{ attempt: { attempt_id: string }; payment: { payment_id: string; transaction_id: string } }>(
      'algapay/actions/start-guest-checkout',
      { connectionId: connId, requestId: prForReturn.request_id, method: 'ach_debit' },
    );
    await controlPost('algapay/actions/complete-collection-attempt', {
      connectionId: connId,
      attemptId: checkout2.attempt.attempt_id,
    });
    await controlPost('algapay/actions/return-payment', {
      connectionId: connId,
      paymentId: checkout2.payment.payment_id,
      returnCode: 'R01',
      returnReason: 'Insufficient Funds',
    });

    const events = await client.listEvents();
    const returnedEvt = events.data.find((e) => e.type === 'payment.returned');
    expect(returnedEvt).toBeDefined();
    expect(returnedEvt?.type).toBe('payment.returned');
    if (returnedEvt?.type === 'payment.returned') {
      expect(returnedEvt.payload.original_transaction_id).toBe(checkout2.payment.transaction_id);
      expect(returnedEvt.payload.transaction_id).not.toBe(checkout2.payment.transaction_id);
      expect(returnedEvt.payload.return_code).toBe('R01');
    }

    const snap = await client.fetchCompleteSnapshot();
    expect(snap.reversals.map((r) => r.kind).sort()).toEqual(['refund', 'return']);
    expect(snap.transactions.find((t) => t.payment_id === checkout2.payment.payment_id)?.amount).toBe(345000);
  });

  it('refuses writes immediately on revoked connection while preserving financial history, supports snapshot/restore, and enforces sandbox/live isolation', async () => {
    const dataset = await controlPost<{
      connection: { connection_id: string };
      credentials: { access_token: string };
      paymentRequest: { request_id: string };
    }>('algapay/seed/fixture-dataset');

    const client = makeClient({ accessToken: dataset.credentials.access_token, writerGeneration: 1 });
    const checkout = await controlPost<{ attempt: { attempt_id: string }; payment: { payment_id: string } }>(
      'algapay/actions/start-guest-checkout',
      { connectionId: dataset.connection.connection_id, requestId: dataset.paymentRequest.request_id },
    );
    await controlPost('algapay/actions/complete-collection-attempt', {
      connectionId: dataset.connection.connection_id,
      attemptId: checkout.attempt.attempt_id,
    });

    // Core snapshot/restore preserves full state deterministically.
    const core = host.instance('algapay').core as AlgaPayEmulatorCore;
    const savedState = core.snapshot();
    core.reset();
    expect(await controlGet<unknown[]>('algapay/state/connections')).toEqual([]);
    core.restore(savedState);
    expect((await controlGet<unknown[]>('algapay/state/connections')).length).toBe(1);

    // Revoke connection via API.
    const revoked = await client.revokeConnection({ reason: 'Merchant disconnected' });
    expect(revoked.connection.status).toBe('revoked');

    // New writes are immediately refused with 403 connection_revoked.
    await expectRejects(
      client.createPaymentRequest({
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
        external_reference: 'inv-after-revoke',
        collection: {
          ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest.collection,
          authority_until: new Date(host.clock.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString(),
        },
      }),
      AlgaPayAuthError,
      (err) => {
        expect(err.status).toBe(403);
        expect(err.code).toBe('connection_revoked');
      },
    );

    // Financial history remains readable for reconciliation.
    const payment = await client.getPayment(checkout.payment.payment_id);
    expect(payment.amount).toBe(345000);
    expect((await client.listPayments()).data).toHaveLength(1);
    expect((await client.listEvents()).data.some((e) => e.type === 'connection.revoked')).toBe(true);

    // Sandbox vs live mismatch is rejected immediately.
    expect(() => new AlgaPayClient({ environment: 'live', baseUrl: apiBaseUrl })).toThrow(
      AlgaPayConfigurationError,
    );
  });

  it('contains zero EE imports inside packages/emulators/algapay/src', () => {
    const srcDir = path.resolve(__dirname, '../src');
    const files = readdirSync(srcDir)
      .map((entry) => path.join(srcDir, entry))
      .filter((full) => statSync(full).isFile() && full.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);

    const forbidden = /(?:from|import)\s+['"](?:@enterprise|@ee|.*\/ee\/|ee\/)/;
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content, `Unexpected EE import in ${file}`).not.toMatch(forbidden);
    }
  });

  describe('fee schedule (additive contract v1 field)', () => {
    it('advertises the same rates it charges, and changed rates apply to schedule and later charges', async () => {
      const seeded = await seedDefaultConnection();
      const connId = seeded.connection.connection_id;
      const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1 });
      const pr = await client.createPaymentRequest({
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
        collection: { mode: 'manual', authority_until: new Date(host.clock.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString() },
      });

      const before = (await client.getCurrentConnection()).fee_schedule!;
      expect(before).toMatchObject({
        currency: 'USD',
        card: { percentage_basis_points: 290, fixed_amount: 30 },
        ach_debit: { flat_amount: 250 },
        return_fee: 1500,
        dispute_fee: 1500,
      });

      const card1 = await controlPost<{ payment: { fee_amount: number } }>('algapay/actions/start-guest-checkout', {
        connectionId: connId, requestId: pr.request_id, method: 'card', amount: 100000,
      });
      expect(card1.payment.fee_amount).toBe(Math.round((100000 * before.card.percentage_basis_points) / 10_000) + before.card.fixed_amount);

      await controlPost('algapay/actions/set-fee-schedule', {
        connectionId: connId, cardPercentageBasisPoints: 100, cardFixedAmount: 10, achFlatAmount: 99, returnFee: 2000, disputeFee: 2500,
      });
      const after = (await client.getCurrentConnection()).fee_schedule!;
      expect(after.version).not.toBe(before.version);
      expect(after.reference).not.toBe(before.reference);
      expect(after).toMatchObject({
        card: { percentage_basis_points: 100, fixed_amount: 10 },
        ach_debit: { flat_amount: 99 },
        return_fee: 2000,
        dispute_fee: 2500,
      });

      // A second checkout on the same request after the first is withdrawn from the active attempt slot.
      await controlPost('algapay/actions/complete-collection-attempt', { connectionId: connId, attemptId: (card1 as any).attempt.attempt_id });
      const ach = await controlPost<{ payment: { fee_amount: number } }>('algapay/actions/start-guest-checkout', {
        connectionId: connId, requestId: pr.request_id, method: 'ach_debit', amount: 50000,
      });
      expect(ach.payment.fee_amount).toBe(99);
    });

    it('is absent while verification is pending and present once the merchant is verified', async () => {
      const seeded = await seedDefaultConnection({ status: 'pending_verification', verification_state: 'pending' });
      const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1 });
      expect((await client.getCurrentConnection()).fee_schedule ?? null).toBeNull();

      const verified = await seedDefaultConnection({ connection_id: 'conn_verified_fees' });
      const verifiedClient = makeClient({ accessToken: verified.credentials.access_token, writerGeneration: 1 });
      expect((await verifiedClient.getCurrentConnection()).fee_schedule).toMatchObject({ currency: 'USD' });
    });

    it('older payloads without a fee schedule still parse', () => {
      const { currentResponse, currentWithFeeScheduleResponse } = ALGAPAY_V1_FIXTURES.connections;
      expect(currentResponse.fee_schedule).toBeUndefined();
      expect(currentWithFeeScheduleResponse.fee_schedule?.card.percentage_basis_points).toBe(290);
    });
  });

  describe('payer sessions and authorization revocation (S13 additive v1)', () => {
    it('creates a hosted payer session, emits authorization.created, and revokes idempotently while blocking further automatic debits', async () => {
      const seeded = await seedDefaultConnection();
      const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1 });

      await client.upsertCustomer(
        { external_reference: 'prof_s13_001' },
        { idempotencyKey: 'idem_cust_s13_1' },
      );

      const session = await client.createPayerSession(
        {
          customer_reference: 'prof_s13_001',
          purpose: 'autopay_authorization',
          allowed_methods: ['ach_debit', 'card'],
          currency: 'USD',
          max_amount: 100_000,
        },
        { idempotencyKey: 'idem_psess_1' },
      );
      expect(session.hosted_url).toMatch(/^https:\/\/sandbox\.pay\.algapay\.com\/p\//);
      expect(session.customer_reference).toBe('prof_s13_001');

      // Replaying with the same Idempotency-Key returns the identical session
      const sessionReplay = await client.createPayerSession(
        {
          customer_reference: 'prof_s13_001',
          purpose: 'autopay_authorization',
          allowed_methods: ['ach_debit', 'card'],
          currency: 'USD',
          max_amount: 100_000,
        },
        { idempotencyKey: 'idem_psess_1' },
      );
      expect(sessionReplay.session_id).toBe(session.session_id);

      // Simulate payer completing authorization on hosted surface
      const { authorization } = await controlPost<{
        authorization: { authorization_reference: string; status: string; masked_label: string };
      }>('algapay/actions/complete-payer-authorization', {
        connectionId: seeded.connection.connection_id,
        sessionId: session.session_id,
        method: 'ach_debit',
        maskedLabel: 'Checking ••••4821',
        maxAmount: 100_000,
        currency: 'USD',
      });
      expect(authorization.status).toBe('active');
      expect(authorization.masked_label).toBe('Checking ••••4821');

      const eventsAfterCreate = (await client.listEvents()).data;
      expect(eventsAfterCreate.some((e) => e.type === 'authorization.created')).toBe(true);

      // Revoke authorization via API (idempotent)
      const revoked = await client.revokeAuthorization(
        authorization.authorization_reference,
        { reason: 'Payer revoked in portal', initiator_reference: 'usr_1' },
        { idempotencyKey: 'idem_authz_rev_1' },
      );
      expect(revoked.authorization.status).toBe('revoked');
      expect(revoked.authorization.revoked_at).toBeTruthy();

      const revokedReplay = await client.revokeAuthorization(
        authorization.authorization_reference,
        { reason: 'Payer revoked in portal', initiator_reference: 'usr_1' },
        { idempotencyKey: 'idem_authz_rev_1' },
      );
      expect(revokedReplay.authorization.revoked_at).toBe(revoked.authorization.revoked_at);

      // Altered body under same key -> 409 idempotency_conflict
      await expectRejects(
        client.revokeAuthorization(
          authorization.authorization_reference,
          { reason: 'Different reason' },
          { idempotencyKey: 'idem_authz_rev_1' },
        ),
        AlgaPayConflictError,
        (err) => expect(err.code).toBe('idempotency_conflict'),
      );

      // Creating a new automatic payment request with the revoked authorization is rejected
      await expectRejects(
        client.createPaymentRequest({
          ...ALGAPAY_V1_FIXTURES.paymentRequests.createAutopayRequest,
          external_reference: 'inv_s13_after_revoke',
          customer_reference: 'prof_s13_001',
          authorization_reference: authorization.authorization_reference,
          collection: {
            ...ALGAPAY_V1_FIXTURES.paymentRequests.createAutopayRequest.collection,
            authority_until: new Date(host.clock.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString(),
          },
        }),
        AlgaPayConflictError,
        (err) => expect(err.code).toBe('conflict'),
      );

      const revokedEvents = (await client.listEvents()).data.filter(
        (e) => e.type === 'authorization.revoked',
      );
      expect(revokedEvents).toHaveLength(1);
    });
  });
});

describe('idempotent remote revoke', () => {
  it('replaying with the same key, or revoking again with a new key, returns 200 with the original revoked_at', async () => {
    const seeded = await seedDefaultConnection();
    const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1 });
    const first = await client.revokeConnection({ reason: 'Merchant disconnected' }, { idempotencyKey: 'idem_revoke_a' });
    expect(first.connection.status).toBe('revoked');
    expect(first.connection.revoked_at).toBeTruthy();

    host.clock.advance?.(60_000);
    const replay = await client.revokeConnection({ reason: 'Merchant disconnected' }, { idempotencyKey: 'idem_revoke_a' });
    expect(replay.connection.revoked_at).toBe(first.connection.revoked_at);
    const newKey = await client.revokeConnection({ reason: 'Merchant disconnected' }, { idempotencyKey: 'idem_revoke_b' });
    expect(newKey.connection.status).toBe('revoked');
    expect(newKey.connection.revoked_at).toBe(first.connection.revoked_at);
    const differentReasonNewKey = await client.revokeConnection({ reason: 'Different text' }, { idempotencyKey: 'idem_revoke_c' });
    expect(differentReasonNewKey.connection.revoked_at).toBe(first.connection.revoked_at);

    const events = (await client.listEvents()).data.filter((e) => e.type === 'connection.revoked');
    expect(events).toHaveLength(1);
  });

  it('the same key with a different body is an idempotency conflict', async () => {
    const seeded = await seedDefaultConnection();
    const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1 });
    await client.revokeConnection({ reason: 'one' }, { idempotencyKey: 'idem_revoke_x' });
    await expectRejects(
      client.revokeConnection({ reason: 'two' }, { idempotencyKey: 'idem_revoke_x' }),
      AlgaPayConflictError,
      (err) => expect(err.code).toBe('idempotency_conflict'),
    );
  });

  it('credentials of a revoked connection still authenticate for revoke and GET current, but every other write fails', async () => {
    const seeded = await seedDefaultConnection();
    const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1 });
    await client.revokeConnection({ reason: 'cut' }, { idempotencyKey: 'idem_revoke_1' });
    expect((await client.getCurrentConnection()).status).toBe('revoked');
    expect((await client.revokeConnection({ reason: 'cut' }, { idempotencyKey: 'idem_revoke_2' })).connection.status).toBe('revoked');
    await expectRejects(
      client.createPaymentRequest({
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
        external_reference: 'inv-after-revoke-2',
        collection: {
          ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest.collection,
          authority_until: new Date(host.clock.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString(),
        },
      }),
      AlgaPayAuthError,
      (err) => expect(err.code).toBe('connection_revoked'),
    );
  });

  it('an out-of-band (control) revoke is then confirmed by a 200 on the API revoke', async () => {
    const seeded = await seedDefaultConnection();
    const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1 });
    const out = await controlPost<{ connection: { revoked_at: string } }>('algapay/actions/revoke-connection', {
      connectionId: seeded.connection.connection_id,
    });
    const res = await client.revokeConnection({ reason: 'cut' }, { idempotencyKey: 'idem_revoke_oob' });
    expect(res.connection.revoked_at).toBe(out.connection.revoked_at);
  });

  it('lost-response fault: the revoke is applied, the caller sees a failure, and a same-key replay returns the original answer', async () => {
    const seeded = await seedDefaultConnection();
    const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1, maxAttempts: 1 });
    await controlPost('algapay/faults/lost-response/arm', { operation: 'POST /connections/current/revoke', mode: 'destroy' });
    await expectRejects(client.revokeConnection({ reason: 'cut' }, { idempotencyKey: 'idem_lost' }), AlgaPayTransportError);
    const replay = await client.revokeConnection({ reason: 'cut' }, { idempotencyKey: 'idem_lost' });
    expect(replay.connection.status).toBe('revoked');
    expect(replay.connection.revoked_at).toBeTruthy();
  });

  it('refresh 404 fault surfaces as not found', async () => {
    const seeded = await seedDefaultConnection();
    const client = makeClient({ maxAttempts: 1 });
    await controlPost('algapay/faults/operation-fault/arm', { operation: 'POST /connections/credentials/refresh', status: 404 });
    await expectRejects(client.refreshCredentials({ refresh_token: seeded.credentials.refresh_token }), AlgaPayNotFoundError);
  });

  it('refresh of a revoked connection is refused with connection_revoked', async () => {
    const seeded = await seedDefaultConnection();
    const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1 });
    await client.revokeConnection({ reason: 'cut' }, { idempotencyKey: 'idem_r' });
    await expectRejects(
      makeClient().refreshCredentials({ refresh_token: seeded.credentials.refresh_token }),
      AlgaPayAuthError,
      (err) => expect(err.code).toBe('connection_revoked'),
    );
  });

  it('revoke-response-anomaly fault tampers with the 200 after applying the revoke; the stored replay stays correct', async () => {
    const seeded = await seedDefaultConnection();
    const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1, maxAttempts: 1 });

    await controlPost('algapay/faults/revoke-response-anomaly/arm', { kind: 'not_revoked' });
    const notRevoked = await client.revokeConnection({ reason: 'cut' }, { idempotencyKey: 'idem_anom' });
    expect(notRevoked.connection.status).toBe('active');

    await controlPost('algapay/faults/revoke-response-anomaly/arm', { kind: 'wrong_connection_id' });
    const wrongId = await client.revokeConnection({ reason: 'cut' }, { idempotencyKey: 'idem_anom' });
    expect(wrongId.connection.connection_id).not.toBe(seeded.connection.connection_id);

    await controlPost('algapay/faults/revoke-response-anomaly/arm', { kind: 'malformed' });
    await expectRejects(client.revokeConnection({ reason: 'cut' }, { idempotencyKey: 'idem_anom' }), AlgaPayTransportError);

    const clean = await client.revokeConnection({ reason: 'cut' }, { idempotencyKey: 'idem_anom' });
    expect(clean.connection).toMatchObject({ status: 'revoked', connection_id: seeded.connection.connection_id });
  });

  it('an Idempotency-Key alone never authorizes a replay; a revoked connection\'s token does', async () => {
    const seeded = await seedDefaultConnection();
    const client = makeClient({ accessToken: seeded.credentials.access_token, writerGeneration: 1 });
    const first = await client.revokeConnection({ reason: 'cut' }, { idempotencyKey: 'idem_auth' });
    const anonymous = makeClient({ maxAttempts: 1 });
    await expectRejects(anonymous.revokeConnection({ reason: 'cut' }, { idempotencyKey: 'idem_auth' }), AlgaPayAuthError);
    const other = await seedDefaultConnection({ connection_id: 'conn_other_auth' });
    const otherClient = makeClient({ accessToken: other.credentials.access_token, writerGeneration: 1 });
    const res = await otherClient.revokeConnection({ reason: 'cut' }, { idempotencyKey: 'idem_auth' });
    expect(res.connection.connection_id).toBe('conn_other_auth');
    expect(res.connection.connection_id).not.toBe(first.connection.connection_id);
  });
});
