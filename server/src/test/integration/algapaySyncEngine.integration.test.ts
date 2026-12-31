import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { EmulatorHost } from '@alga-psa/emulator-host';
import algapay from '@alga-psa/emulator-algapay';
import {
  AlgaPayClient,
  type AlgaPayRetryConfig,
  type CreatePaymentRequestRequest,
  type Payment,
  type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import {
  AlgaPayConnectionService,
  AlgaPaySyncEngine,
  algaPayCredentialsSecretName,
  createAlgaPaySyncHandlerRegistry,
  createKnexAlgaPayConnectionStore,
  createKnexAlgaPaySyncStore,
  pinInvoiceDelegation,
  type AlgaPaySecretStore,
  type AlgaPayServerConfig,
} from '@alga-psa/billing/services/algapay';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { readAlgaPayPollHandle } from '../../../test-utils/algapay';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * Migrated PostgreSQL + S1 AlgaPay sandbox simulator integration tests for Slice S5
 * (plan pl-9b55ce36, feature F005, test T005).
 *
 * Proves:
 *  - Outbox Idempotency-Key replay across lost-response (destroy & 502), 503, and 429 (Retry-After)
 *    with durable attempt_count and next_attempt_at.
 *  - 409 conflict resolution reading canonical remote state instead of blind stale retries.
 *  - 400/422 validation parking (status = 'failed', last_error_code set, not retried).
 *  - Stale-writer and revoked-connection fencing through AlgaPayPublishGate.
 *  - Bounded event polling, duplicate event deduplication, and atomic DB transaction rollback
 *    when an event handler throws.
 *  - Recovery & resume via multi-page GET /v1/snapshot with consistent high_water_cursor across
 *    event-anomaly gap, reorder, unknown financial schema_version ("2.0"), and 410 cursor_expired.
 *  - Full T005 scenario: disconnect during an active guest checkout within authority, defer automatic
 *    debit before expiry while disconnected, advance past authority expiry, block new collections,
 *    reconcile in-flight outcome via replay/snapshot, and allow renewal only after sync completes.
 *  - Payer-data-free observability snapshot with accurate command age, cursor, authority expiry,
 *    stuck confirmations, and reconciliation discrepancy counts.
 *
 * Run: npx vitest run --root server src/test/integration/algapaySyncEngine.integration.test.ts
 */

wireLocalTestDbEnv();
const describeDb = await describeWithDb();
const databaseName = `algapay_sync_test_${randomUUID().replaceAll('-', '')}`;
let db: Knex;
let host: EmulatorHost;
let controlUrl: string;
let apiBaseUrl: string;

const CONFIG: AlgaPayServerConfig = {
  environment: 'sandbox',
  installationId: 'sync-engine-integration-install',
};

async function control<T = any>(path: string, body: unknown = {}): Promise<T> {
  const res = await fetch(`${controlUrl}/control/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; result?: T; error?: string };
  if (!json.ok) throw new Error(`control ${path}: ${json.error}`);
  return json.result as T;
}

async function stateView<T = any>(name: string): Promise<T> {
  const res = await fetch(`${controlUrl}/control/algapay/state/${name}`);
  const json = (await res.json()) as { ok: boolean; data?: T; result?: T; error?: string };
  if (!json.ok) throw new Error(`state ${name}: ${json.error}`);
  return (json.data ?? json.result) as T;
}

function memorySecrets() {
  const data = new Map<string, string>();
  const store: AlgaPaySecretStore = {
    get: async (t, n) => data.get(`${t}/${n}`),
    set: async (t, n, v) => void data.set(`${t}/${n}`, v),
    delete: async (t, n) => void data.delete(`${t}/${n}`),
  };
  return { store, data };
}

async function createInvoice(tenant: string, totalAmount = 12500): Promise<string> {
  const clientId = await createClient(db, tenant, `Sync client ${randomUUID().slice(0, 6)}`);
  const invoiceId = randomUUID();
  await db('invoices').insert({
    tenant,
    invoice_id: invoiceId,
    invoice_number: `SYNC-${invoiceId.slice(0, 8)}`,
    invoice_date: host.clock.now(),
    due_date: host.clock.now(),
    total_amount: totalAmount,
    status: 'sent',
    client_id: clientId,
    currency_code: 'USD',
  });
  return invoiceId;
}

function makePaymentRequestBody(
  externalReference: string,
  overrides: Partial<CreatePaymentRequestRequest> = {},
): CreatePaymentRequestRequest {
  return {
    external_reference: externalReference,
    revision: 1,
    customer_reference: `cust_${externalReference.slice(0, 8)}`,
    display_reference: `INV-${externalReference.slice(0, 8)}`,
    amount: 12500,
    currency: 'USD',
    due_date: '2027-01-15',
    time_zone: 'America/New_York',
    allowed_methods: ['ach_debit', 'card'],
    collection: {
      mode: 'manual',
      authority_until: new Date(host.clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString(),
    },
    delivery: {
      original: 'psa',
      reminders: 'algapay',
      receipts: 'algapay',
    },
    ...overrides,
  };
}

describeDb('AlgaPay outbound sync engine (migrated PostgreSQL + S1 simulator)', () => {
  const secrets = memorySecrets();
  let connService: AlgaPayConnectionService;
  let syncStore: ReturnType<typeof createKnexAlgaPaySyncStore>;

  function makeClientFactory() {
    return (
      accessToken?: string,
      opts?: { writerGeneration?: number; retry?: AlgaPayRetryConfig },
    ) =>
      new AlgaPayClient({
        environment: 'sandbox',
        baseUrl: apiBaseUrl,
        accessToken,
        writerGeneration: opts?.writerGeneration,
        clock: () => host.clock.now(),
        sleep: async () => undefined,
        retry: { maxAttempts: 1, timeoutMs: 5_000, ...(opts?.retry ?? {}) },
      });
  }

  function makeEngine(
    registry = createAlgaPaySyncHandlerRegistry(),
    extra: Partial<ConstructorParameters<typeof AlgaPaySyncEngine>[0]> = {},
  ) {
    return new AlgaPaySyncEngine({
      store: syncStore,
      secrets: secrets.store,
      config: CONFIG,
      registry,
      clock: () => host.clock.now(),
      rng: () => 0.5, // deterministic zero-jitter midpoint for exact delay assertions
      clientFactory: makeClientFactory(),
      outboxPolicy: {
        baseDelayMs: 5_000,
        maxDelayMs: 60_000,
        jitterRatio: 0.25,
        leaseDurationMs: 60_000,
      },
      ...extra,
    });
  }

  async function connectTenant(tenant: string): Promise<{
    connectionId: string;
    remoteConnectionId: string;
  }> {
    const started = await connService.start(tenant);
    const connId = started.view.connectionId;
    const handle = await readAlgaPayPollHandle(secrets.store, tenant, connId);
    await control('algapay/actions/approve-onboarding', { pollHandle: handle });
    await connService.poll(tenant, connId);
    const row = await db('algapay_connections')
      .where({ tenant, connection_id: connId })
      .first();
    return {
      connectionId: connId,
      remoteConnectionId: row.capabilities.remote_connection_id as string,
    };
  }

  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName, runSeeds: false });
    host = new EmulatorHost({
      emulators: [algapay],
      controlPort: 0,
      ports: { algapay: 0 },
      seed: 55,
    });
    const started = await host.start();
    controlUrl = `http://127.0.0.1:${started.controlPort}`;
    apiBaseUrl = `http://127.0.0.1:${started.ports.algapay}/v1`;
    syncStore = createKnexAlgaPaySyncStore(db, () => host.clock.now());
    connService = new AlgaPayConnectionService({
      store: createKnexAlgaPayConnectionStore(db, () => host.clock.now()),
      secrets: secrets.store,
      config: CONFIG,
      clock: () => host.clock.now(),
      clientFactory: makeClientFactory(),
    });
  }, 180_000);

  beforeEach(async () => {
    host.clock.resetOffset();
    await control('algapay/faults/lost-response/disarm').catch(() => undefined);
    await control('algapay/faults/operation-fault/disarm').catch(() => undefined);
    await control('algapay/faults/event-anomaly/disarm').catch(() => undefined);
  });

  afterAll(async () => {
    await host?.stop();
    await db?.destroy();
    const admin = knex({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST || '127.0.0.1',
        port: Number(process.env.DB_PORT || 5432),
        user: process.env.DB_USER_ADMIN || 'postgres',
        password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'),
        database: 'postgres',
      },
      pool: { min: 0, max: 1 },
    });
    try {
      await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]);
    } finally {
      await admin.destroy();
    }
  });

  it('replays outbox commands with stable Idempotency-Key across lost-response, 503, and 429 Retry-After without duplicating mutations', async () => {
    const tenant = await createTenant(db, `Sync Outbox ${randomUUID().slice(0, 6)}`);
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const invoiceId = await createInvoice(tenant);
    const { delegation } = await pinInvoiceDelegation(syncStore, CONFIG, { tenant, invoiceId });

    const registry = createAlgaPaySyncHandlerRegistry();
    registry.registerCommandHandler({
      operation: 'stub.create_payment_request',
      requiredGrant: 'payment_requests:write',
      execute: async ({ client, command }) => {
        const body = command.payload as unknown as CreatePaymentRequestRequest;
        const created = await client.createPaymentRequest(body, {
          idempotencyKey: command.idempotency_key,
        });
        return {
          delegationPatch: {
            remote_request_id: created.request_id,
            revision: created.revision,
            state: created.state,
            authority_expires_at: new Date(created.collection.authority_until),
          },
        };
      },
    });

    const engine = makeEngine(registry);
    const idemKey = `idem_create_${randomUUID()}`;
    const body = makePaymentRequestBody(invoiceId);

    const firstEnqueue = await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: delegation.delegation_id,
      operation: 'stub.create_payment_request',
      idempotencyKey: idemKey,
      payload: body as unknown as Record<string, unknown>,
    });
    expect(firstEnqueue.created).toBe(true);

    // Enqueue deduplication on identical idempotency_key
    const dupEnqueue = await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: delegation.delegation_id,
      operation: 'stub.create_payment_request',
      idempotencyKey: idemKey,
      payload: body as unknown as Record<string, unknown>,
    });
    expect(dupEnqueue.created).toBe(false);
    expect(dupEnqueue.command.command_id).toBe(firstEnqueue.command.command_id);

    // 1. Inject 429 with Retry-After: 30 seconds
    await control('algapay/faults/operation-fault/arm', {
      operation: 'POST /payment-requests',
      status: 429,
      code: 'rate_limited',
      retryAfter: 30,
      remaining: 1,
    });
    const t0 = host.clock.now().getTime();
    const tick1 = await engine.dispatchOutbox(tenant, connectionId);
    expect(tick1).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });

    const after429 = await db('algapay_command_outbox')
      .where({ tenant, command_id: firstEnqueue.command.command_id })
      .first();
    expect(after429.status).toBe('pending');
    expect(after429.attempt_count).toBe(1);
    expect(after429.last_error_code).toBe('rate_limited');
    const after429DueMs = new Date(after429.next_attempt_at).getTime();
    expect(after429DueMs).toBeGreaterThanOrEqual(t0 + 30_000);
    expect(after429DueMs).toBeLessThan(t0 + 35_000);

    // Not due yet at +10s
    host.clock.advance(10_000);
    expect((await engine.dispatchOutbox(tenant, connectionId)).claimed).toBe(0);

    // 2. Advance past Retry-After (+25s -> +35s total) and inject 503
    host.clock.advance(25_000);
    await control('algapay/faults/operation-fault/arm', {
      operation: 'POST /payment-requests',
      status: 503,
      code: 'service_unavailable',
      remaining: 1,
    });
    const t503 = host.clock.now().getTime();
    const tick2 = await engine.dispatchOutbox(tenant, connectionId);
    expect(tick2).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });
    const after503 = await db('algapay_command_outbox')
      .where({ tenant, command_id: firstEnqueue.command.command_id })
      .first();
    expect(after503.attempt_count).toBe(2);
    expect(after503.last_error_code).toBe('service_unavailable');
    // Exponential backoff: base 5_000 * 2^(2-1) = 10_000ms
    const after503DueMs = new Date(after503.next_attempt_at).getTime();
    expect(after503DueMs).toBeGreaterThanOrEqual(t503 + 10_000);
    expect(after503DueMs).toBeLessThan(t503 + 15_000);

    // 3. Advance past backoff and arm lost-response (destroy TCP after server commits!)
    host.clock.advance(15_000);
    await control('algapay/faults/lost-response/arm', {
      operation: 'POST /payment-requests',
      mode: 'destroy',
      remaining: 1,
    });
    const tick3 = await engine.dispatchOutbox(tenant, connectionId);
    expect(tick3).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });
    const afterLost = await db('algapay_command_outbox')
      .where({ tenant, command_id: firstEnqueue.command.command_id })
      .first();
    expect(afterLost.attempt_count).toBe(3);
    expect(afterLost.last_error_code).toBe('transport_error');

    // 4. Advance past backoff (5_000 * 2^2 = 20_000ms) -> replay with identical Idempotency-Key succeeds!
    host.clock.advance(25_000);
    const tick4 = await engine.dispatchOutbox(tenant, connectionId);
    expect(tick4).toMatchObject({ claimed: 1, succeeded: 1, retried: 0 });

    const finalCmd = await db('algapay_command_outbox')
      .where({ tenant, command_id: firstEnqueue.command.command_id })
      .first();
    expect(finalCmd.status).toBe('succeeded');
    expect(finalCmd.last_error_code).toBeNull();
    expect(finalCmd.completed_at).not.toBeNull();

    // Exactly ONE remote payment request was created despite 4 attempts + lost-response!
    const allRequests = await stateView<Array<PaymentRequest & { connection_id: string }>>('payment-requests');
    const mine = allRequests.filter((r) => r.connection_id === remoteConnectionId);
    expect(mine).toHaveLength(1);
    expect(mine[0].external_reference).toBe(invoiceId);

    const updatedDel = await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: delegation.delegation_id })
      .first();
    expect(updatedDel.remote_request_id).toBe(mine[0].request_id);
    expect(updatedDel.state).toBe('open');
  });

  it('resolves 409 conflicts by reading canonical remote state and parks 422 validation errors without retrying', async () => {
    const tenant = await createTenant(db, `Sync Conflict ${randomUUID().slice(0, 6)}`);
    const { connectionId } = await connectTenant(tenant);
    const invoiceId = await createInvoice(tenant);
    const { delegation } = await pinInvoiceDelegation(syncStore, CONFIG, { tenant, invoiceId });

    const conflictSeen = vi.fn();
    const registry = createAlgaPaySyncHandlerRegistry();
    registry.registerCommandHandler({
      operation: 'stub.create',
      execute: async ({ client, command }) => {
        const created = await client.createPaymentRequest(
          command.payload as unknown as CreatePaymentRequestRequest,
          { idempotencyKey: command.idempotency_key },
        );
        return {
          delegationPatch: {
            remote_request_id: created.request_id,
            revision: created.revision,
            state: created.state,
            authority_expires_at: new Date(created.collection.authority_until),
          },
        };
      },
    });
    registry.registerCommandHandler({
      operation: 'stub.patch_stale',
      execute: async ({ client, command, route }) => {
        const reqId = route.delegation!.remote_request_id!;
        const patchPayload = command.payload as { amount: number; ifMatch: number };
        const patched = await client.patchPaymentRequest(
          reqId,
          { amount: patchPayload.amount },
          { ifMatch: patchPayload.ifMatch, idempotencyKey: command.idempotency_key },
        );
        return {
          delegationPatch: { revision: patched.revision, state: patched.state },
        };
      },
      onConflict: async (_ctx, error, currentState) => {
        conflictSeen(error.code, currentState);
        const pr = currentState as PaymentRequest | null;
        if (pr && pr.amount === 14000) {
          return {
            outcome: 'succeeded',
            delegationPatch: { revision: pr.revision, state: pr.state },
          };
        }
        return {
          outcome: 'cancelled',
          errorCode: 'superseded_by_remote_revision',
          delegationPatch: pr ? { revision: pr.revision, state: pr.state } : undefined,
        };
      },
    });
    registry.registerCommandHandler({
      operation: 'stub.bad_validation',
      execute: async ({ client, command, route }) => {
        const reqId = route.delegation!.remote_request_id!;
        // Trigger real 422 from simulator: renew with authority_until in the past
        await client.renewPaymentRequest(
          reqId,
          { authority_until: new Date(host.clock.now().getTime() - 60_000).toISOString() },
          { ifMatch: route.delegation!.revision, idempotencyKey: command.idempotency_key },
        );
      },
    });

    const engine = makeEngine(registry);
    await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: delegation.delegation_id,
      operation: 'stub.create',
      idempotencyKey: `idem_c_${randomUUID()}`,
      payload: makePaymentRequestBody(invoiceId) as unknown as Record<string, unknown>,
    });
    expect((await engine.dispatchOutbox(tenant, connectionId)).succeeded).toBe(1);

    // Advance remote revision out-of-band to rev 2 (amount 14000) so stale If-Match: 1 returns 409
    const delAfterCreate = await syncStore.findDelegationById(tenant, delegation.delegation_id);
    const creds = JSON.parse(
      (await secrets.store.get(tenant, algaPayCredentialsSecretName(connectionId)))!,
    );
    const directClient = makeClientFactory()(creds.access_token, { writerGeneration: 1 });
    await directClient.patchPaymentRequest(
      delAfterCreate!.remote_request_id!,
      { amount: 14000 },
      { ifMatch: 1, idempotencyKey: `idem_oob_${randomUUID()}` },
    );

    // Enqueue stale patch targeting rev 1 -> 409 -> onConflict reads rev 2 (amount 14000) -> 'succeeded'
    const conflictCmd = await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: delegation.delegation_id,
      operation: 'stub.patch_stale',
      idempotencyKey: `idem_stale_${randomUUID()}`,
      payload: { amount: 14000, ifMatch: 1 },
    });
    const conflictTick = await engine.dispatchOutbox(tenant, connectionId);
    expect(conflictTick).toMatchObject({ claimed: 1, succeeded: 1, retried: 0 });
    expect(conflictSeen).toHaveBeenCalledWith(
      'revision_conflict',
      expect.objectContaining({ request_id: delAfterCreate!.remote_request_id, revision: 2, amount: 14000 }),
    );
    const delAfterConflict = await syncStore.findDelegationById(tenant, delegation.delegation_id);
    expect(delAfterConflict!.revision).toBe(2);
    const cmdRow = await db('algapay_command_outbox')
      .where({ tenant, command_id: conflictCmd.command.command_id })
      .first();
    expect(cmdRow.status).toBe('succeeded');

    // Validation error (422) -> parked immediately as 'failed', never retried
    const badCmd = await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: delegation.delegation_id,
      operation: 'stub.bad_validation',
      idempotencyKey: `idem_bad_${randomUUID()}`,
      payload: {},
    });
    const badTick = await engine.dispatchOutbox(tenant, connectionId);
    expect(badTick).toMatchObject({ claimed: 1, parked: 1, retried: 0 });
    const badRow = await db('algapay_command_outbox')
      .where({ tenant, command_id: badCmd.command.command_id })
      .first();
    expect(badRow.status).toBe('failed');
    expect(badRow.last_error_code).toBe('validation_error');

    // Subsequent dispatch ticks do not reclaim parked commands
    host.clock.advance(120_000);
    expect((await engine.dispatchOutbox(tenant, connectionId)).claimed).toBe(0);
  });

  it('fences stale writers and revoked connections through AlgaPayPublishGate and stops dispatching remaining mutations', async () => {
    // 1. Stale writer generation
    const tenantA = await createTenant(db, `Sync Fence ${randomUUID().slice(0, 6)}`);
    const connA = await connectTenant(tenantA);

    const execSpy = vi.fn(async ({ client, command }: any) => {
      await client.upsertCustomer(
        { external_reference: `cust_${command.command_id.slice(0, 8)}` },
        { idempotencyKey: command.idempotency_key },
      );
    });
    const registry = createAlgaPaySyncHandlerRegistry();
    registry.registerCommandHandler({ operation: 'stub.upsert_customer', execute: execSpy });
    const engine = makeEngine(registry);

    await engine.enqueueCommand({
      tenant: tenantA,
      connectionId: connA.connectionId,
      operation: 'stub.upsert_customer',
      idempotencyKey: `idem_f1_${randomUUID()}`,
      payload: {},
    });
    await engine.enqueueCommand({
      tenant: tenantA,
      connectionId: connA.connectionId,
      operation: 'stub.upsert_customer',
      idempotencyKey: `idem_f2_${randomUUID()}`,
      payload: {},
    });

    // Rotate writer generation remotely -> local generation 1 is now stale
    await control('algapay/actions/rotate-writer-generation', {
      connectionId: connA.remoteConnectionId,
    });

    const fenceTick = await engine.dispatchOutbox(tenantA, connA.connectionId);
    expect(fenceTick.stoppedReason).toBe('stale_writer_generation');
    expect(fenceTick.deferred).toBe(2);
    expect(execSpy).toHaveBeenCalledTimes(1); // second command never attempted after fence!

    const connARow = await db('algapay_connections')
      .where({ tenant: tenantA, connection_id: connA.connectionId })
      .first();
    expect(connARow.status).toBe('offline');
    expect(connARow.capabilities.writer_fenced?.reason).toBe('stale_writer_generation');

    // Subsequent tick stops immediately without claiming
    expect((await engine.dispatchOutbox(tenantA, connA.connectionId)).claimed).toBe(0);

    // 2. Revoked connection
    const tenantB = await createTenant(db, `Sync Revoke ${randomUUID().slice(0, 6)}`);
    const connB = await connectTenant(tenantB);
    execSpy.mockClear();

    await engine.enqueueCommand({
      tenant: tenantB,
      connectionId: connB.connectionId,
      operation: 'stub.upsert_customer',
      idempotencyKey: `idem_r1_${randomUUID()}`,
      payload: {},
    });
    await control('algapay/actions/revoke-connection', {
      connectionId: connB.remoteConnectionId,
      reason: 'operator_revoke',
    });

    const revokeTick = await engine.dispatchOutbox(tenantB, connB.connectionId);
    expect(revokeTick.stoppedReason).toBe('connection_revoked');
    const connBRow = await db('algapay_connections')
      .where({ tenant: tenantB, connection_id: connB.connectionId })
      .first();
    expect(connBRow.status).toBe('disconnected');
  });

  it('deduplicates duplicate events, rolls back atomically on handler throw, and recovers via paginated snapshot across gap, reorder, unknown schema 2.0, and 410 cursor_expired', async () => {
    const tenant = await createTenant(db, `Sync Recovery ${randomUUID().slice(0, 6)}`);
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const invoice1 = await createInvoice(tenant, 10000);
    const invoice2 = await createInvoice(tenant, 20000);
    const del1 = (await pinInvoiceDelegation(syncStore, CONFIG, { tenant, invoiceId: invoice1 })).delegation;
    const del2 = (await pinInvoiceDelegation(syncStore, CONFIG, { tenant, invoiceId: invoice2 })).delegation;

    const creds = JSON.parse(
      (await secrets.store.get(tenant, algaPayCredentialsSecretName(connectionId)))!,
    );
    const directClient = makeClientFactory()(creds.access_token, { writerGeneration: 1 });
    const pr1 = await directClient.createPaymentRequest(makePaymentRequestBody(invoice1, { amount: 10000 }));
    const pr2 = await directClient.createPaymentRequest(makePaymentRequestBody(invoice2, { amount: 20000 }));

    let shouldThrowOnPaymentRequestCreated = true;
    const handledEventIds: string[] = [];
    const snapshotReconcilerCalls: Array<{ snapshotId: string; pageCount: number; openCount: number }> = [];

    const registry = createAlgaPaySyncHandlerRegistry();
    registry.registerEventHandler('payment_request.*', async ({ event }) => {
      if (shouldThrowOnPaymentRequestCreated && event.type === 'payment_request.created') {
        throw new Error('simulated handler crash');
      }
      handledEventIds.push(event.event_id);
    });
    registry.registerEventHandler('payment.*', async ({ event }) => {
      handledEventIds.push(event.event_id);
    });
    registry.registerSnapshotReconciler('capture-snapshot', async ({ snapshot }) => {
      snapshotReconcilerCalls.push({
        snapshotId: snapshot.snapshot_id,
        pageCount: snapshot.page_count,
        openCount: snapshot.open_payment_requests.length,
      });
    });

    // Force multi-page snapshots (limit: 1) so we prove multi-page snapshot consistency!
    const engine = makeEngine(registry, {
      snapshotOptions: { limit: 1, maxPages: 50 },
    });

    // 1. Throwing handler rolls back BOTH algapay_event_inbox AND algapay_event_cursors
    await expect(engine.pollEvents(tenant, connectionId)).rejects.toThrow('simulated handler crash');
    expect(await db('algapay_event_inbox').where({ tenant, connection_id: connectionId })).toHaveLength(0);
    expect(await syncStore.findEventCursor(tenant, connectionId)).toBeNull();

    // 2. Duplicate anomaly: handler invoked once per unique event, cursor advances cleanly
    shouldThrowOnPaymentRequestCreated = false;
    await control('algapay/faults/event-anomaly/arm', { kind: 'duplicate', remaining: 1 });
    const dupPoll = await engine.pollEvents(tenant, connectionId, { limit: 10, waitSeconds: 0 });
    expect(dupPoll.duplicatesSkipped).toBe(1);
    expect(dupPoll.eventsAccepted).toBeGreaterThanOrEqual(2);
    expect(new Set(handledEventIds).size).toBe(handledEventIds.length);
    const cursorAfterDup = await syncStore.findEventCursor(tenant, connectionId);
    expect(Number(cursorAfterDup!.last_sequence)).toBe(dupPoll.lastSequence);

    // 3. Gap anomaly -> triggers multi-page GET /v1/snapshot repair -> resumes after high_water_cursor
    await directClient.patchPaymentRequest(pr1.request_id, { amount: 10500 }, { ifMatch: 1 });
    await directClient.patchPaymentRequest(pr2.request_id, { amount: 20500 }, { ifMatch: 1 });
    await control('algapay/faults/event-anomaly/arm', { kind: 'gap', remaining: 1 });

    const gapPoll = await engine.pollEvents(tenant, connectionId);
    expect(gapPoll.repairsTriggered).toBe(1);
    expect(gapPoll.stoppedReason).toBe('caught_up');
    expect(snapshotReconcilerCalls[snapshotReconcilerCalls.length - 1].pageCount).toBeGreaterThan(1);

    // Verify delegations were reconciled from snapshot without rewriting pinned routing
    const recDel1 = await syncStore.findDelegationById(tenant, del1.delegation_id);
    const recDel2 = await syncStore.findDelegationById(tenant, del2.delegation_id);
    expect(recDel1).toMatchObject({
      remote_request_id: pr1.request_id,
      revision: 2,
      merchant_ref: del1.merchant_ref,
      mapping_id: del1.mapping_id,
      provider: del1.provider,
    });
    expect(recDel2).toMatchObject({
      remote_request_id: pr2.request_id,
      revision: 2,
    });

    // 4. Reorder anomaly -> triggers snapshot repair -> resumes cleanly
    await directClient.patchPaymentRequest(pr1.request_id, { amount: 10600 }, { ifMatch: 2 });
    await directClient.patchPaymentRequest(pr2.request_id, { amount: 20600 }, { ifMatch: 2 });
    await control('algapay/faults/event-anomaly/arm', { kind: 'reorder', remaining: 1 });
    const reorderPoll = await engine.pollEvents(tenant, connectionId);
    expect(reorderPoll.repairsTriggered).toBe(1);
    expect(reorderPoll.stoppedReason).toBe('caught_up');

    // 5. Unknown financial schema_version ("2.0") -> quarantined with integer schema_version, handler skipped, snapshot repairs, subsequent 1.0 events resume!
    const v2Emitted = await control<{ event: { event_id: string; sequence: number } }>(
      'algapay/actions/emit-unknown-schema-event',
      {
        connectionId: remoteConnectionId,
        schemaVersion: '2.0',
        type: 'payment.succeeded',
        requestId: pr1.request_id,
        externalReference: invoice1,
      },
    );
    const v2Poll = await engine.pollEvents(tenant, connectionId);
    expect(v2Poll.repairsTriggered).toBe(1);
    expect(handledEventIds).not.toContain(v2Emitted.event.event_id);

    const quarantinedRow = await db('algapay_event_inbox')
      .where({ tenant, connection_id: connectionId, event_id: v2Emitted.event.event_id })
      .first();
    expect(quarantinedRow).toBeDefined();
    expect(quarantinedRow.status).toBe('quarantined');
    expect(quarantinedRow.schema_version).toBe(200);
    expect(quarantinedRow.payload._schema_version).toBe('2.0');
    expect(quarantinedRow.applied_at).toBeNull();

    // New 1.0 event after high_water_cursor polls cleanly!
    await directClient.patchPaymentRequest(pr1.request_id, { amount: 10700 }, { ifMatch: 3 });
    const postV2Poll = await engine.pollEvents(tenant, connectionId);
    expect(postV2Poll.eventsAccepted).toBe(1);
    expect(postV2Poll.repairsTriggered).toBe(0);

    // 6. 410 cursor_expired -> automatic snapshot repair & clean resume after high_water_cursor
    await directClient.patchPaymentRequest(pr1.request_id, { amount: 10800 }, { ifMatch: 4 });
    await control('algapay/actions/expire-event-cursor', { connectionId: remoteConnectionId });
    const expiredPoll = await engine.pollEvents(tenant, connectionId);
    expect(expiredPoll.repairsTriggered).toBe(1);
    expect(expiredPoll.stoppedReason).toBe('caught_up');

    // Subsequent event after 410 recovery polls without error
    await directClient.patchPaymentRequest(pr1.request_id, { amount: 10900 }, { ifMatch: 5 });
    const resumedPoll = await engine.pollEvents(tenant, connectionId);
    expect(resumedPoll.eventsAccepted).toBe(1);
    expect(resumedPoll.repairsTriggered).toBe(0);
  });

  it('T005: disconnects during active guest checkout within authority, defers auto-debit before expiry, blocks new collection past expiry, reconciles in-flight outcome, and renews only after sync', async () => {
    const tenant = await createTenant(db, `Sync T005 ${randomUUID().slice(0, 6)}`);
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const invoiceId = await createInvoice(tenant, 12500);
    const { delegation } = await pinInvoiceDelegation(syncStore, CONFIG, { tenant, invoiceId });

    const reconciledPayments: Array<{ paymentId: string; amount: number; source: 'event' | 'snapshot' }> = [];
    const autoDebitAttempted = vi.fn();
    const newCollectionAttempted = vi.fn();
    const renewAttempted = vi.fn();

    const registry = createAlgaPaySyncHandlerRegistry();
    registry.registerCommandHandler({
      operation: 't005.publish',
      execute: async ({ client, command }) => {
        const created = await client.createPaymentRequest(
          command.payload as unknown as CreatePaymentRequestRequest,
          { idempotencyKey: command.idempotency_key },
        );
        return {
          delegationPatch: {
            remote_request_id: created.request_id,
            revision: created.revision,
            state: created.state,
            authority_expires_at: new Date(created.collection.authority_until),
          },
        };
      },
    });
    registry.registerCommandHandler({
      operation: 't005.auto_debit',
      category: 'automatic_debit',
      execute: async () => {
        autoDebitAttempted();
      },
    });
    registry.registerCommandHandler({
      operation: 't005.new_collection',
      category: 'collection',
      execute: async () => {
        newCollectionAttempted();
      },
    });
    registry.registerCommandHandler({
      operation: 't005.read_reconcile',
      category: 'read_reconcile',
      execute: async ({ client, route }) => {
        const current = await client.getPaymentRequest(route.delegation!.remote_request_id!);
        return {
          delegationPatch: {
            revision: current.revision,
            state: current.state,
            authority_expires_at: new Date(current.collection.authority_until),
          },
        };
      },
    });
    registry.registerCommandHandler({
      operation: 't005.renew',
      category: 'renewal',
      execute: async ({ client, command, route }) => {
        renewAttempted();
        const renewed = await client.renewPaymentRequest(
          route.delegation!.remote_request_id!,
          { reason: 'post_sync_renewal' },
          { ifMatch: route.delegation!.revision, idempotencyKey: command.idempotency_key },
        );
        return {
          delegationPatch: {
            revision: renewed.revision,
            state: renewed.state,
            authority_expires_at: new Date(renewed.collection.authority_until),
          },
        };
      },
    });
    registry.registerEventHandler('payment.succeeded', async ({ event }) => {
      const p = event.payload as { payment_id: string; amount: number };
      reconciledPayments.push({ paymentId: p.payment_id, amount: p.amount, source: 'event' });
    });
    registry.registerSnapshotReconciler('t005-payments', async ({ snapshot }) => {
      for (const tx of snapshot.transactions) {
        if (tx.status === 'succeeded' && !reconciledPayments.some((r) => r.paymentId === tx.payment_id)) {
          reconciledPayments.push({ paymentId: tx.payment_id, amount: tx.amount, source: 'snapshot' });
        }
      }
    });

    const engine = makeEngine(registry);

    // Step 1: Publish request with 24h authority & complete initial sync
    await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: delegation.delegation_id,
      operation: 't005.publish',
      idempotencyKey: `idem_t005_pub_${randomUUID()}`,
      payload: makePaymentRequestBody(invoiceId, { amount: 12500 }) as unknown as Record<string, unknown>,
    });
    expect((await engine.dispatchOutbox(tenant, connectionId)).succeeded).toBe(1);
    await engine.pollEvents(tenant, connectionId);

    const publishedDel = (await syncStore.findDelegationById(tenant, delegation.delegation_id))!;
    expect(publishedDel.remote_request_id).toBeTruthy();

    // Step 2: Disconnect appliance while guest starts checkout WITHIN authority (+1h)
    await engine.markConnectionNeedsRepair(tenant, connectionId, 'offline', { markOffline: true });
    host.clock.advance(60 * 60 * 1000);

    // Partial guest checkout (5000 of 12500) starts within authority so remaining balance can be renewed post-sync
    const guest = await control<{ attempt: { attempt_id: string }; payment: Payment }>(
      'algapay/actions/start-guest-checkout',
      {
        connectionId: remoteConnectionId,
        requestId: publishedDel.remote_request_id,
        method: 'card',
        amount: 5000,
      },
    );

    // Step 3: While disconnected and BEFORE authority expiry (+2h), enqueue automatic debit -> MUST BE DEFERRED!
    host.clock.advance(60 * 60 * 1000);
    const autoDebitCmd = await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: delegation.delegation_id,
      operation: 't005.auto_debit',
      idempotencyKey: `idem_t005_auto_${randomUUID()}`,
      payload: { amount: 7500 },
    });
    const offlineTick = await engine.dispatchOutbox(tenant, connectionId);
    expect(offlineTick.deferred).toBe(1);
    expect(autoDebitAttempted).not.toHaveBeenCalled();

    const autoDebitRow = await db('algapay_command_outbox')
      .where({ tenant, command_id: autoDebitCmd.command.command_id })
      .first();
    expect(autoDebitRow.status).toBe('pending');
    expect(autoDebitRow.last_error_code).toBe('automatic_debit_deferred_offline');

    // Step 4: Advance simulated clock PAST authority expiry (+24h -> 26h total)
    host.clock.advance(24 * 60 * 60 * 1000);

    // In-flight guest checkout completes even after authority expiry (CONTRACT §3)
    await control('algapay/actions/complete-collection-attempt', {
      connectionId: remoteConnectionId,
      attemptId: guest.attempt.attempt_id,
    });

    // Step 5: Reconnect connection (status ready, repair_required STILL true before sync completes!)
    await connService.refreshState(tenant, connectionId);
    const reconnectedConn = await db('algapay_connections')
      .where({ tenant, connection_id: connectionId })
      .first();
    expect(reconnectedConn.status).toBe('ready');
    expect(reconnectedConn.capabilities.sync?.repair_required).toBe(true);

    // Step 6: Before sync completes:
    //  - New collection command is BLOCKED (authority expired)
    //  - Automatic debit is STILL deferred (unsynced)
    //  - Renewal command is BLOCKED/DEFERRED until sync completes!
    //  - Read/reconcile IS permitted even with expired authority!
    const newColCmd = await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: delegation.delegation_id,
      operation: 't005.new_collection',
      idempotencyKey: `idem_t005_col_${randomUUID()}`,
      payload: {},
    });
    const renewCmd = await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: delegation.delegation_id,
      operation: 't005.renew',
      idempotencyKey: `idem_t005_renew_${randomUUID()}`,
      payload: {},
    });
    const readCmd = await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: delegation.delegation_id,
      operation: 't005.read_reconcile',
      idempotencyKey: `idem_t005_read_${randomUUID()}`,
      payload: {},
    });

    const preSyncTick = await engine.dispatchOutbox(tenant, connectionId);
    expect(newCollectionAttempted).not.toHaveBeenCalled();
    expect(autoDebitAttempted).not.toHaveBeenCalled();
    expect(renewAttempted).not.toHaveBeenCalled();
    expect(preSyncTick.succeeded).toBe(1); // read_reconcile succeeded!

    const newColRow = await db('algapay_command_outbox')
      .where({ tenant, command_id: newColCmd.command.command_id })
      .first();
    expect(newColRow.status).toBe('failed');
    expect(newColRow.last_error_code).toBe('authority_expired');

    const renewPreSyncRow = await db('algapay_command_outbox')
      .where({ tenant, command_id: renewCmd.command.command_id })
      .first();
    expect(renewPreSyncRow.status).toBe('pending');
    expect(renewPreSyncRow.last_error_code).toBe('renewal_blocked_until_synced');

    const readRow = await db('algapay_command_outbox')
      .where({ tenant, command_id: readCmd.command.command_id })
      .first();
    expect(readRow.status).toBe('succeeded');

    // Step 7: Reconcile in-flight outcome via replay/snapshot (runConnectionSync runs repair + poll + outbox!)
    // Expire cursor so recovery proves snapshot repair + event resume + post-sync renewal together!
    await control('algapay/actions/expire-event-cursor', { connectionId: remoteConnectionId });
    const syncCycle = await engine.runConnectionSync(tenant, connectionId);
    expect(syncCycle.skipped).toBe(false);
    expect(syncCycle.initialRepair).not.toBeNull();

    // In-flight guest checkout outcome was reconciled
    expect(reconciledPayments).toContainEqual({
      paymentId: guest.payment.payment_id,
      amount: 5000,
      source: 'snapshot',
    });

    // After sync completed:
    //  - Expired automatic debit was blocked by authority_expired (never ran before renewal)
    //  - Renewal executed and succeeded, extending authority_expires_at into the future!
    expect(autoDebitAttempted).not.toHaveBeenCalled();
    expect(renewAttempted).toHaveBeenCalledTimes(1);

    const renewFinalRow = await db('algapay_command_outbox')
      .where({ tenant, command_id: renewCmd.command.command_id })
      .first();
    expect(renewFinalRow.status).toBe('succeeded');

    const renewedDel = (await syncStore.findDelegationById(tenant, delegation.delegation_id))!;
    expect(renewedDel.state).toBe('partially_paid');
    expect(renewedDel.authority_expires_at!.getTime()).toBeGreaterThan(host.clock.now().getTime());
  });

  it('executes read_reconcile behind leading mutations across batch limits on restricted connections in PostgreSQL', async () => {
    const tenant = await createTenant(db, `Sync Restricted HOL ${randomUUID().slice(0, 6)}`);
    const { connectionId } = await connectTenant(tenant);
    const invoiceId = await createInvoice(tenant, 12500);
    const { delegation } = await pinInvoiceDelegation(syncStore, CONFIG, { tenant, invoiceId });

    const mutationSpy = vi.fn(async () => undefined);
    const readSpy = vi.fn(async ({ client, route }: any) => {
      const current = await client.getPaymentRequest(route.delegation!.remote_request_id!);
      return {
        delegationPatch: {
          revision: current.revision,
          state: current.state,
        },
      };
    });

    const registry = createAlgaPaySyncHandlerRegistry();
    registry.registerCommandHandler({
      operation: 'hol.create',
      execute: async ({ client, command }) => {
        const created = await client.createPaymentRequest(
          command.payload as unknown as CreatePaymentRequestRequest,
          { idempotencyKey: command.idempotency_key },
        );
        return {
          delegationPatch: {
            remote_request_id: created.request_id,
            revision: created.revision,
            state: created.state,
            authority_expires_at: new Date(created.collection.authority_until),
          },
        };
      },
    });
    registry.registerCommandHandler({
      operation: 'hol.mutation',
      category: 'mutation',
      execute: mutationSpy,
    });
    registry.registerCommandHandler({
      operation: 'hol.read_reconcile',
      category: 'read_reconcile',
      requiredGrant: 'payment_requests:read',
      execute: readSpy,
    });

    const engine = makeEngine(registry);
    await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: delegation.delegation_id,
      operation: 'hol.create',
      idempotencyKey: `idem_hol_create_${randomUUID()}`,
      payload: makePaymentRequestBody(invoiceId) as unknown as Record<string, unknown>,
    });
    expect((await engine.dispatchOutbox(tenant, connectionId)).succeeded).toBe(1);

    // Advance remote revision out-of-band so read_reconcile visibly reconciles revision 2
    const delAfterCreate = (await syncStore.findDelegationById(tenant, delegation.delegation_id))!;
    const creds = JSON.parse(
      (await secrets.store.get(tenant, algaPayCredentialsSecretName(connectionId)))!,
    );
    const directClient = makeClientFactory()(creds.access_token, { writerGeneration: 1 });
    await directClient.patchPaymentRequest(
      delAfterCreate.remote_request_id!,
      { amount: 13500 },
      { ifMatch: 1, idempotencyKey: `idem_hol_oob_${randomUUID()}` },
    );

    // Move local connection to `restricted` and enqueue a mutation ahead of `read_reconcile`
    await db('algapay_connections')
      .where({ tenant, connection_id: connectionId })
      .update({ status: 'restricted', health: 'degraded' });

    const mutCmd = await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: delegation.delegation_id,
      operation: 'hol.mutation',
      idempotencyKey: `idem_hol_mut_${randomUUID()}`,
      payload: {},
    });
    const readCmd = await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: delegation.delegation_id,
      operation: 'hol.read_reconcile',
      idempotencyKey: `idem_hol_read_${randomUUID()}`,
      payload: {},
    });

    const tick = await engine.dispatchOutbox(tenant, connectionId, { limit: 1 });
    expect(tick).toMatchObject({ claimed: 2, succeeded: 1, deferred: 1, stoppedReason: null });
    expect(mutationSpy).not.toHaveBeenCalled();
    expect(readSpy).toHaveBeenCalledTimes(1);

    const mutRow = await db('algapay_command_outbox')
      .where({ tenant, command_id: mutCmd.command.command_id })
      .first();
    const readRow = await db('algapay_command_outbox')
      .where({ tenant, command_id: readCmd.command.command_id })
      .first();
    expect(mutRow.status).toBe('pending');
    expect(mutRow.last_error_code).toBe('connection_unusable');
    expect(readRow.status).toBe('succeeded');

    const inFlightRows = await db('algapay_command_outbox')
      .where({ tenant, connection_id: connectionId, status: 'in_flight' });
    expect(inFlightRows).toHaveLength(0);

    const reconciledDel = (await syncStore.findDelegationById(tenant, delegation.delegation_id))!;
    expect(reconciledDel.revision).toBe(2);
  });

  it('exposes payer-data-free observability metrics over migrated PostgreSQL tables', async () => {
    const tenant = await createTenant(db, `Sync Obs ${randomUUID().slice(0, 6)}`);
    const { connectionId } = await connectTenant(tenant);
    const invoice1 = await createInvoice(tenant, 15000);
    const invoice2 = await createInvoice(tenant, 25000);
    const del1 = (await pinInvoiceDelegation(syncStore, CONFIG, { tenant, invoiceId: invoice1 })).delegation;
    const del2 = (await pinInvoiceDelegation(syncStore, CONFIG, { tenant, invoiceId: invoice2 })).delegation;

    const now = host.clock.now();
    await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: del1.delegation_id })
      .update({
        state: 'open',
        authority_expires_at: new Date(now.getTime() - 30 * 60 * 1000), // expired
      });
    await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: del2.delegation_id })
      .update({
        state: 'open',
        authority_expires_at: new Date(now.getTime() + 2 * 60 * 60 * 1000), // expiring soon
      });

    // Seed an expired unresolved confirmation reservation
    await db('algapay_attempt_reservations').insert({
      tenant,
      connection_id: connectionId,
      delegation_id: del1.delegation_id,
      attempt_ref: `att_obs_${randomUUID().slice(0, 8)}`,
      revision: 1,
      amount_minor: 15000,
      currency_code: 'USD',
      status: 'confirmed',
      expires_at: new Date(now.getTime() - 60_000),
      created_at: new Date(now.getTime() - 180_000),
      updated_at: now,
    });

    // Seed pending and failed outbox commands (with sensitive payload data that must NEVER appear in observability)
    await db('algapay_command_outbox').insert([
      {
        tenant,
        connection_id: connectionId,
        delegation_id: del1.delegation_id,
        operation: 'stub.pending',
        idempotency_key: `idem_obs_p_${randomUUID()}`,
        payload: JSON.stringify({ payer_email: 'payer@secret-domain.test', payer_name: 'Alice Secret' }),
        status: 'pending',
        attempt_count: 1,
        next_attempt_at: now,
        created_at: new Date(now.getTime() - 45_000),
        updated_at: now,
      },
      {
        tenant,
        connection_id: connectionId,
        delegation_id: del2.delegation_id,
        operation: 'stub.failed',
        idempotency_key: `idem_obs_f_${randomUUID()}`,
        payload: JSON.stringify({ card_last4: '4242' }),
        status: 'failed',
        attempt_count: 1,
        next_attempt_at: now,
        last_error_code: 'validation_error',
        created_at: new Date(now.getTime() - 20_000),
        updated_at: now,
      },
    ]);

    // Seed cursor & quarantined inbox event
    await syncStore.connectionTransaction(tenant, connectionId, async (tx) => {
      await tx.upsertEventCursor(tenant, connectionId, {
        cursor: 'evt_seq_7',
        last_sequence: 7,
        last_polled_at: now,
      });
      await tx.insertEventInbox(tenant, {
        connection_id: connectionId,
        event_id: `evt_obs_q_${randomUUID().slice(0, 8)}`,
        sequence: 8,
        schema_version: 200,
        event_type: 'payment.succeeded',
        external_reference: invoice1,
        request_id: null,
        request_revision: 1,
        occurred_at: now,
        payload: { payer_email: 'inbox-payer@secret.test', _schema_version: '2.0' },
        status: 'quarantined',
        applied_at: null,
      });
    });

    const engine = makeEngine(undefined, { clock: () => now });
    const obs = await engine.getObservability(tenant);

    expect(obs.connections).toHaveLength(1);
    const connObs = obs.connections[0];
    expect(connObs.oldestPendingCommandAgeMs).toBe(45_000);
    expect(connObs.commands).toEqual({ pending: 1, inFlight: 0, parkedForCorrection: 1 });
    expect(connObs.lastCursor).toBe('evt_seq_7');
    expect(connObs.lastSequence).toBe(7);
    expect(connObs.authorityExpiry).toMatchObject({
      activeDelegations: 2,
      expiredCount: 1,
      expiringSoonCount: 1,
    });
    expect(connObs.stuckConfirmations).toEqual({ count: 1, oldestAgeMs: 180_000 });
    expect(connObs.reconciliationDiscrepancies).toMatchObject({
      total: 2, // 1 quarantined event + 1 parked command
      quarantinedEvents: 1,
      parkedCommands: 1,
    });

    const creds = JSON.parse(
      (await secrets.store.get(tenant, algaPayCredentialsSecretName(connectionId)))!,
    );
    const serialized = JSON.stringify(obs);
    expect(serialized).not.toContain('payer@secret-domain.test');
    expect(serialized).not.toContain('Alice Secret');
    expect(serialized).not.toContain('inbox-payer@secret.test');
    expect(serialized).not.toContain(creds.access_token);
    expect(serialized).not.toContain(creds.refresh_token);
  });
});
