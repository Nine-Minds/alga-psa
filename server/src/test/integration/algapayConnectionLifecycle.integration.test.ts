import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { EmulatorHost } from '@alga-psa/emulator-host';
import algapay from '@alga-psa/emulator-algapay';
import { AlgaPayClient, type CreatePaymentRequestRequest } from '@alga-psa/shared/lib/algapay';
import {
  ALGAPAY_PROVIDER,
  AlgaPayConnectionService,
  AlgaPayPublishGate,
  algaPayCredentialsSecretName,
  algaPayPollHandleSecretName,
  assertAlgaPayConnectionUsable,
  assertAlgaPayPublishAllowed,
  createKnexAlgaPayConnectionStore,
  deriveInstallationRef,
  pinInvoiceDelegation,
  pinInvoiceDelegationInTx,
  resolveExistingDelegationRoute,
  resolveNewInvoiceRoute,
  type AlgaPaySecretStore,
  type AlgaPayServerConfig,
} from '@alga-psa/billing/services/algapay';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { readAlgaPayPollHandle } from '../../../test-utils/algapay';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * AlgaPay connection lifecycle, merchant routing, installation transfer, and stale-writer fencing
 * (plan pl-9b55ce36, slices S3 + S4, feature F003 + F004, test T001) on migrated PostgreSQL
 * against the S1 AlgaPay sandbox simulator.
 *
 * Covers the full T001 contract:
 *  - Connect two tenants to a simulated merchant and keep secrets out of DB rows.
 *  - Resume pending verification from local state.
 *  - Connect a second merchant and switch the tenant's default merchant (future obligations only;
 *    existing invoice delegation retains pinned (connection_id, mapping_id, merchant_ref, provider)
 *    and rejects reassignment).
 *  - Reject cross-tenant reads and writes at both service/publish-gate and PostgreSQL FK levels.
 *  - Perform authorized installation transfer (reauthorize -> approve -> exchange rotating
 *    writer_generation 1 -> 2), prove publishing is refused prior to reconciliation, reconcile
 *    existing delegation references and event cursor via GET /v1/snapshot, and prove generation 2
 *    can publish.
 *  - Prove a restored/replaced old writer (generation 1 local state and generation 1 credentials
 *    against the simulator) is refused at the single publish gate and locally fenced.
 *  - Prove a revoked connection is refused at the single publish gate while mapping, delegation,
 *    and financial history survive and the other tenant remains usable.
 *
 * Run: npx vitest run --root server src/test/integration/algapayConnectionLifecycle.integration.test.ts
 */

wireLocalTestDbEnv();
const describeDb = await describeWithDb();
const databaseName = `algapay_lifecycle_test_${randomUUID().replaceAll('-', '')}`;
const FK_VIOLATION = '23503';
let db: Knex;
let host: EmulatorHost;
let controlUrl: string;
let apiBaseUrl: string;

const CONFIG_PRIMARY: AlgaPayServerConfig = { environment: 'sandbox', installationId: 'integration-install' };
const CONFIG_TARGET: AlgaPayServerConfig = { environment: 'sandbox', installationId: 'integration-install-v2' };

async function control<T = any>(path: string, body: unknown = {}): Promise<T> {
  const res = await fetch(`${controlUrl}/control/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; result?: T; error?: string };
  if (!json.ok) throw new Error(`control ${path}: ${json.error}`);
  return json.result as T;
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

async function createInvoice(tenant: string): Promise<string> {
  const clientId = await createClient(db, tenant, `AlgaPay client ${randomUUID().slice(0, 6)}`);
  const invoiceId = randomUUID();
  await db('invoices').insert({
    tenant,
    invoice_id: invoiceId,
    invoice_number: `ALGAPAY-${invoiceId.slice(0, 8)}`,
    invoice_date: new Date(),
    due_date: new Date(),
    total_amount: 12500,
    status: 'sent',
    client_id: clientId,
    currency_code: 'USD',
  });
  return invoiceId;
}

function samplePaymentRequest(externalReference: string): CreatePaymentRequestRequest {
  return {
    external_reference: externalReference,
    revision: 1,
    customer_reference: 'cust_t001_001',
    display_reference: `INV-${externalReference.slice(0, 8)}`,
    amount: 12500,
    currency: 'USD',
    due_date: '2027-01-15',
    time_zone: 'America/New_York',
    allowed_methods: ['ach_debit', 'card'],
    collection: {
      mode: 'manual',
      authority_until: new Date(host.clock.now().getTime() + 12 * 60 * 60 * 1000).toISOString(),
    },
    delivery: {
      original: 'psa',
      reminders: 'algapay',
      receipts: 'algapay',
    },
  };
}

describeDb('AlgaPay connection lifecycle, routing, transfer & fencing (database + simulator)', () => {
  const secrets = memorySecrets();
  let service: AlgaPayConnectionService;
  let gate: AlgaPayPublishGate;
  let store: ReturnType<typeof createKnexAlgaPayConnectionStore>;

  function makeClientFactory(opts: { fetch?: typeof fetch } = {}) {
    return (accessToken?: string, clientOpts?: { writerGeneration?: number }) =>
      new AlgaPayClient({
        environment: 'sandbox',
        baseUrl: apiBaseUrl,
        accessToken,
        writerGeneration: clientOpts?.writerGeneration,
        clock: () => host.clock.now(),
        fetch: opts.fetch,
        sleep: async () => undefined,
        retry: { maxAttempts: 1, timeoutMs: 5000 },
      });
  }

  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName, runSeeds: false });
    host = new EmulatorHost({ emulators: [algapay], controlPort: 0, ports: { algapay: 0 }, seed: 11 });
    const started = await host.start();
    controlUrl = `http://127.0.0.1:${started.controlPort}`;
    apiBaseUrl = `http://127.0.0.1:${started.ports.algapay}/v1`;
    store = createKnexAlgaPayConnectionStore(db, () => host.clock.now());
    const clientFactory = makeClientFactory();
    service = new AlgaPayConnectionService({
      store,
      secrets: secrets.store,
      config: CONFIG_PRIMARY,
      clock: () => host.clock.now(),
      clientFactory,
    });
    gate = new AlgaPayPublishGate({
      store,
      secrets: secrets.store,
      config: CONFIG_PRIMARY,
      clock: () => host.clock.now(),
      clientFactory,
    });
  }, 180_000);

  beforeEach(() => {
    host.clock.resetOffset();
  });

  afterAll(async () => {
    await host?.stop();
    await db?.destroy();
    const admin = knex({ client: 'pg', connection: {
      host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'), database: 'postgres',
    }, pool: { min: 0, max: 1 } });
    try { await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]); }
    finally { await admin.destroy(); }
  });

  async function connectTenant(
    tenant: string,
    options: {
      additional?: boolean;
      merchant?: { merchant_id: string; display_name: string };
      svc?: AlgaPayConnectionService;
    } = {},
  ) {
    const svc = options.svc ?? service;
    const started = options.additional ? await svc.connectAdditionalMerchant(tenant) : await svc.start(tenant);
    const connId = started.view.connectionId;
    const handle = await readAlgaPayPollHandle(secrets.store, tenant, connId);
    await control('algapay/actions/approve-onboarding', {
      pollHandle: handle,
      ...(options.merchant ? { merchant: options.merchant } : {}),
    });
    return svc.poll(tenant, connId);
  }

  it('connects two tenants, resumes pending verification, rejects cross-tenant writes and revokes without touching financial rows', async () => {
    const tenantA = await createTenant(db, `AlgaPay A ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `AlgaPay B ${randomUUID().slice(0, 6)}`);

    const a = await connectTenant(tenantA);
    const b = await connectTenant(tenantB);
    expect(a.status).toBe('ready');
    expect(b.status).toBe('ready');
    expect(a.connectionId).not.toBe(b.connectionId);
    expect(a.merchant?.displayName).toBeTruthy();

    // Synced merchant mappings exist and default is assigned automatically for each tenant.
    const mappingsA = await db('algapay_merchant_mappings').where({ tenant: tenantA, connection_id: a.connectionId });
    expect(mappingsA).toHaveLength(1);
    expect(mappingsA[0]).toMatchObject({
      provider: ALGAPAY_PROVIDER,
      is_default: true,
      status: 'active',
      writer_generation: 1,
    });

    // No credential or handle reached any column of either row.
    const rows = await db('algapay_connections').whereIn('tenant', [tenantA, tenantB]);
    const creds = secrets.data.get(`${tenantA}/${algaPayCredentialsSecretName(a.connectionId)}`)!;
    expect(creds).toBeTruthy();
    const { access_token, refresh_token } = JSON.parse(creds);
    expect(JSON.stringify(rows)).not.toContain(access_token);
    expect(JSON.stringify(rows)).not.toContain(refresh_token);

    // Resume pending verification from local state.
    await db('algapay_connections').where({ tenant: tenantA, connection_id: a.connectionId }).update({ status: 'pending_requirements' });
    await expect(assertAlgaPayConnectionUsable(store, tenantA)).rejects.toMatchObject({ code: 'connection_unusable' });
    const resumed = await service.start(tenantA);
    expect(resumed.approval).toBeNull();
    expect(resumed.view.connectionId).toBe(a.connectionId);
    expect(resumed.view.status).toBe('ready');
    expect(await db('algapay_connections').where({ tenant: tenantA })).toHaveLength(1);

    // Cross-tenant: service/gate lookups miss, and the schema rejects a child row of A's connection under B.
    await expect(service.revoke(tenantB, a.connectionId)).rejects.toMatchObject({ code: 'not_found' });
    expect(await service.getStatus(tenantB, a.connectionId)).toBeNull();
    await expect(gate.assertAllowed({ tenant: tenantB, connectionId: a.connectionId })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      db('algapay_merchant_mappings').insert({
        tenant: tenantB, connection_id: a.connectionId, merchant_ref: 'm', provider: 'sandbox',
      }),
    ).rejects.toMatchObject({ code: FK_VIOLATION });

    // Financial and mapping rows survive revoke, while the revoked mapping is marked retired + non-default.
    await db('algapay_transaction_identities').insert({
      tenant: tenantA, connection_id: a.connectionId, transaction_id: 'txn-keep', transaction_kind: 'payment',
      amount_minor: 1000, currency_code: 'USD',
    });
    const revoked = await service.revoke(tenantA);
    expect(revoked.status).toBe('disconnected');
    await expect(assertAlgaPayConnectionUsable(store, tenantA)).rejects.toMatchObject({ code: 'connection_unusable' });
    await expect(gate.assertAllowed({ tenant: tenantA, connectionId: a.connectionId })).rejects.toMatchObject({
      code: 'connection_revoked',
    });
    expect(secrets.data.has(`${tenantA}/${algaPayCredentialsSecretName(a.connectionId)}`)).toBe(false);
    const row = await db('algapay_connections').where({ tenant: tenantA, connection_id: a.connectionId }).first();
    expect(row.status).toBe('disconnected');
    expect(row.revoked_at).toBeTruthy();
    expect(await db('algapay_transaction_identities').where({ tenant: tenantA, transaction_id: 'txn-keep' })).toHaveLength(1);
    const mappingsAfterRevoke = await db('algapay_merchant_mappings').where({ tenant: tenantA, connection_id: a.connectionId });
    expect(mappingsAfterRevoke).toHaveLength(1);
    expect(mappingsAfterRevoke[0]).toMatchObject({ status: 'retired', is_default: false });

    // Tenant B is unaffected.
    await expect(assertAlgaPayConnectionUsable(store, tenantB)).resolves.toMatchObject({ status: 'ready' });
    await expect(gate.assertAllowed({ tenant: tenantB, connectionId: b.connectionId })).resolves.toMatchObject({
      connectionId: b.connectionId,
    });

    // Reconnecting after revoke starts a new row; history is kept.
    const again = await service.start(tenantA);
    expect(again.approval).not.toBeNull();
    expect(await db('algapay_connections').where({ tenant: tenantA })).toHaveLength(2);
  }, 120_000);

  it('keeps the credentials until the remote revoke succeeds; retries (even concurrently) finish it in the database', async () => {
    const tenantA = await createTenant(db, `AlgaPay R ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `AlgaPay S ${randomUUID().slice(0, 6)}`);
    const a = await connectTenant(tenantA);
    const credKey = `${tenantA}/${algaPayCredentialsSecretName(a.connectionId)}`;

    let down = true;
    const flaky = new AlgaPayConnectionService({
      store,
      secrets: secrets.store,
      config: CONFIG_PRIMARY,
      clock: () => host.clock.now(),
      clientFactory: (accessToken) =>
        new AlgaPayClient({
          environment: 'sandbox', baseUrl: apiBaseUrl, accessToken, clock: () => host.clock.now(),
          fetch: async (input, init) => {
            if (down && String(input).includes('/revoke')) throw new TypeError('network down');
            return fetch(input, init);
          },
          sleep: async () => undefined, retry: { maxAttempts: 1, timeoutMs: 5000 },
        }),
    });

    const view = await flaky.revoke(tenantA);
    expect(view.remoteRevokePending).toBe(true);
    let row = await db('algapay_connections').where({ tenant: tenantA, connection_id: a.connectionId }).first();
    expect(row).toMatchObject({ status: 'disconnected', health: 'revoked' });
    expect(row.revoked_at).toBeTruthy();
    expect(row.capabilities.remote_revoke_pending).toMatchObject({ reason: 'remote_revoke_failed', detail: 'transport_failure' });
    const intent = row.capabilities.remote_revoke_pending;
    expect(intent.idempotency_key).toMatch(/^idem_revoke_/);
    expect(intent.request).toMatchObject({ reason: expect.any(String) });
    expect(secrets.data.has(credKey)).toBe(true);
    await expect(assertAlgaPayConnectionUsable(store, tenantA)).rejects.toMatchObject({ code: 'connection_unusable' });
    await expect(gate.assertAllowed({ tenant: tenantA, connectionId: a.connectionId })).rejects.toMatchObject({
      code: 'remote_revoke_pending',
    });

    // Another tenant cannot retry it.
    await expect(flaky.retryRemoteRevoke(tenantB, a.connectionId)).rejects.toMatchObject({ code: 'not_found' });
    expect(secrets.data.has(credKey)).toBe(true);

    down = false;
    const results = await Promise.all([1, 2, 3].map(() => flaky.retryRemoteRevoke(tenantA, a.connectionId)));
    for (const r of results) expect(r.remoteRevokePending).toBe(false);
    row = await db('algapay_connections').where({ tenant: tenantA, connection_id: a.connectionId }).first();
    expect(row.capabilities.remote_revoke_pending ?? null).toBeNull();
    // Confirmation outlives the pending state and carries the remote revoked_at.
    expect(row.capabilities.remote_revoke_confirmation?.remote_revoked_at).toBeTruthy();
    expect(secrets.data.has(credKey)).toBe(false);
  }, 120_000);

  it('T001: switches default merchant for future obligations only, rotates installation with snapshot reconciliation, fences stale writers and revoked connections', async () => {
    const tenantA = await createTenant(db, `AlgaPay T001 A ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `AlgaPay T001 B ${randomUUID().slice(0, 6)}`);

    // 1. Connect two tenants to simulated merchants on migrated PostgreSQL.
    const connA1 = await connectTenant(tenantA, {
      merchant: { merchant_id: 'merch_t001_a1', display_name: 'Tenant A Primary' },
    });
    const connB = await connectTenant(tenantB, {
      merchant: { merchant_id: 'merch_t001_b1', display_name: 'Tenant B Primary' },
    });
    const mappingA1 = (await store.listMappings(tenantA, { connectionId: connA1.connectionId }))[0];
    expect(mappingA1).toMatchObject({
      merchant_ref: 'merch_t001_a1',
      provider: ALGAPAY_PROVIDER,
      is_default: true,
      status: 'active',
      writer_generation: 1,
    });

    // Resume pending verification for Tenant A without duplicating rows.
    await db('algapay_connections')
      .where({ tenant: tenantA, connection_id: connA1.connectionId })
      .update({ status: 'pending_requirements' });
    const resumed = await service.start(tenantA);
    expect(resumed.approval).toBeNull();
    expect(resumed.view.status).toBe('ready');

    // Pin invoice 1 to Merchant A1 inside a pure-local Knex transaction (S7 pattern) and publish it.
    const invoice1 = await createInvoice(tenantA);
    const { delegation: del1 } = await db.transaction(async (trx) => {
      const trxStore = createKnexAlgaPayConnectionStore(trx, () => host.clock.now());
      return trxStore.transaction(tenantA, (tx) =>
        pinInvoiceDelegationInTx(tx, CONFIG_PRIMARY, {
          tenant: tenantA,
          invoiceId: invoice1,
          requiredGrant: 'payment_requests:write',
        }),
      );
    });
    expect(del1).toMatchObject({
      connection_id: connA1.connectionId,
      mapping_id: mappingA1.mapping_id,
      merchant_ref: 'merch_t001_a1',
      provider: ALGAPAY_PROVIDER,
      writer_generation: 1,
    });

    const remoteReq1 = await gate.execute(
      { tenant: tenantA, delegationId: del1.delegation_id, requiredGrant: 'payment_requests:write' },
      ({ client }) => client.createPaymentRequest(samplePaymentRequest(invoice1)),
    );
    // Amend remote request to revision 2 so transfer snapshot reconciliation visibly updates local state.
    await gate.execute(
      { tenant: tenantA, delegationId: del1.delegation_id },
      ({ client }) => client.patchPaymentRequest(remoteReq1.request_id, { amount: 14000 }, { ifMatch: 1 }),
    );

    // 2. Connect a second merchant for Tenant A and switch default to Merchant A2.
    const connA2 = await connectTenant(tenantA, {
      additional: true,
      merchant: { merchant_id: 'merch_t001_a2', display_name: 'Tenant A Secondary' },
    });
    const mappingA2 = (await store.listMappings(tenantA, { connectionId: connA2.connectionId }))[0];
    expect(mappingA2).toMatchObject({
      merchant_ref: 'merch_t001_a2',
      is_default: false,
      status: 'active',
    });

    const switched = await service.setDefaultMerchant(tenantA, mappingA2.mapping_id);
    expect(switched).toMatchObject({ mappingId: mappingA2.mapping_id, isDefault: true });

    // Verify DB partial unique index holds: only mappingA2 is default.
    const dbMappingsA = await db('algapay_merchant_mappings').where({ tenant: tenantA });
    expect(dbMappingsA.filter((m) => m.is_default)).toHaveLength(1);
    expect(dbMappingsA.find((m) => m.is_default).mapping_id).toBe(mappingA2.mapping_id);

    // Existing delegation 1 keeps its pinned Merchant A1 route and rejects reassignment.
    const resolvedDel1 = await resolveExistingDelegationRoute(store, CONFIG_PRIMARY, tenantA, {
      delegationId: del1.delegation_id,
    });
    expect(resolvedDel1).toMatchObject({
      connectionId: connA1.connectionId,
      mappingId: mappingA1.mapping_id,
      merchantRef: 'merch_t001_a1',
      provider: ALGAPAY_PROVIDER,
    });
    await expect(
      pinInvoiceDelegation(store, CONFIG_PRIMARY, {
        tenant: tenantA,
        invoiceId: invoice1,
        route: {
          connectionId: connA2.connectionId,
          mappingId: mappingA2.mapping_id,
          merchantRef: 'merch_t001_a2',
          provider: ALGAPAY_PROVIDER,
        },
      }),
    ).rejects.toMatchObject({ code: 'immutable_routing' });

    // New obligation (invoice 2) routes to the new default (Merchant A2).
    const invoice2 = await createInvoice(tenantA);
    const newRoute = await resolveNewInvoiceRoute(store, CONFIG_PRIMARY, tenantA);
    expect(newRoute).toMatchObject({
      connectionId: connA2.connectionId,
      mappingId: mappingA2.mapping_id,
      merchantRef: 'merch_t001_a2',
      provider: ALGAPAY_PROVIDER,
    });
    const { delegation: del2 } = await pinInvoiceDelegation(store, CONFIG_PRIMARY, {
      tenant: tenantA,
      invoiceId: invoice2,
    });
    expect(del2.mapping_id).toBe(mappingA2.mapping_id);
    expect(del2.merchant_ref).toBe('merch_t001_a2');

    // 3. Cross-tenant reads/writes rejected at both service/gate and database levels.
    await expect(service.setDefaultMerchant(tenantB, mappingA2.mapping_id)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      assertAlgaPayPublishAllowed(store, CONFIG_PRIMARY, {
        tenant: tenantB,
        delegationId: del1.delegation_id,
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      db('algapay_invoice_delegations').insert({
        tenant: tenantB,
        connection_id: connA1.connectionId,
        invoice_id: invoice1,
        mapping_id: mappingA1.mapping_id,
        merchant_ref: 'merch_t001_a1',
        provider: ALGAPAY_PROVIDER,
      }),
    ).rejects.toMatchObject({ code: FK_VIOLATION });

    // 4. Authorized installation transfer of connA1 (generation 1 -> 2) onto CONFIG_TARGET.
    // Capture gen-1 credentials and connection metadata before transfer to simulate a restored old copy.
    const oldCredsRaw = (await secrets.store.get(tenantA, algaPayCredentialsSecretName(connA1.connectionId)))!;
    const connA1Before = (await store.findById(tenantA, connA1.connectionId))!;

    const targetService = new AlgaPayConnectionService({
      store,
      secrets: secrets.store,
      config: CONFIG_TARGET,
      clock: () => host.clock.now(),
      clientFactory: makeClientFactory(),
    });
    const targetGate = new AlgaPayPublishGate({
      store,
      secrets: secrets.store,
      config: CONFIG_TARGET,
      clock: () => host.clock.now(),
      clientFactory: makeClientFactory(),
    });

    const initiated = await targetService.initiateTransfer(tenantA, connA1.connectionId, { reason: 'transfer' });
    expect(initiated.view.transferState).toBe('awaiting_approval');

    // Publishing is refused while transferring (before exchange).
    await expect(
      gate.assertAllowed({ tenant: tenantA, delegationId: del1.delegation_id }),
    ).rejects.toMatchObject({ code: 'transfer_reconciliation_pending' });

    // Approve & exchange transfer -> writer_generation rotates 1 -> 2, still blocked pending reconciliation.
    const transferHandle = (await secrets.store.get(tenantA, algaPayPollHandleSecretName(connA1.connectionId)))!;
    await control('algapay/actions/approve-onboarding', { pollHandle: transferHandle });
    const exchanged = await targetService.completeTransferExchange(tenantA, connA1.connectionId);
    expect(exchanged.writerGeneration).toBe(2);
    expect(exchanged.transferState).toBe('reconciliation_pending');

    await expect(
      targetGate.assertAllowed({ tenant: tenantA, delegationId: del1.delegation_id }),
    ).rejects.toMatchObject({ code: 'transfer_reconciliation_pending' });

    // Reconcile via GET /v1/snapshot -> updates delegation + event cursor + unblocks generation 2.
    const reconciled = await targetService.reconcileTransfer(tenantA, connA1.connectionId);
    expect(reconciled.writerGeneration).toBe(2);
    expect(reconciled.reconciledDelegationCount).toBe(1);
    expect(reconciled.highWaterSequence).toBeGreaterThan(0);

    const dbDel1 = await db('algapay_invoice_delegations')
      .where({ tenant: tenantA, delegation_id: del1.delegation_id })
      .first();
    expect(dbDel1).toMatchObject({
      connection_id: connA1.connectionId,
      mapping_id: mappingA1.mapping_id,
      merchant_ref: 'merch_t001_a1',
      provider: ALGAPAY_PROVIDER,
      remote_request_id: remoteReq1.request_id,
      revision: 2,
      state: 'open',
      writer_generation: 2,
    });
    expect(dbDel1.authority_expires_at).toBeTruthy();

    const dbCursor = await db('algapay_event_cursors')
      .where({ tenant: tenantA, connection_id: connA1.connectionId })
      .first();
    expect(dbCursor).toMatchObject({
      cursor: reconciled.highWaterCursor,
      last_sequence: String(reconciled.highWaterSequence),
    });

    // Generation 2 on CONFIG_TARGET can now publish!
    const invoice3 = await createInvoice(tenantA);
    const publishedGen2 = await targetGate.execute(
      { tenant: tenantA, connectionId: connA1.connectionId, requiredGrant: 'payment_requests:write' },
      ({ client, route }) => {
        expect(route.writerGeneration).toBe(2);
        return client.createPaymentRequest(samplePaymentRequest(invoice3));
      },
    );
    expect(publishedGen2.external_reference).toBe(invoice3);

    // 5. Old writer (generation 1 local state / old installation / restored DB copy with gen-1 creds) is refused & fenced.
    // 5a. Old writer presenting generation 1 against live DB generation 2 is refused locally.
    await expect(
      targetGate.assertAllowed({
        tenant: tenantA,
        delegationId: del1.delegation_id,
        writerGeneration: 1,
      }),
    ).rejects.toMatchObject({ code: 'stale_writer_generation' });

    // 5b. Old installation CONFIG_PRIMARY against rotated row is refused with identity_mismatch.
    await expect(
      gate.assertAllowed({ tenant: tenantA, delegationId: del1.delegation_id }),
    ).rejects.toMatchObject({ code: 'identity_mismatch' });

    // 5c. Restored DB snapshot with gen-1 row + gen-1 credentials on CONFIG_PRIMARY hits simulator
    //     with X-Writer-Generation: 1 -> 403 stale_writer_generation -> locally fenced immediately!
    const restoredConnId = randomUUID();
    const restoredMappingId = randomUUID();
    await db('algapay_connections').insert({
      tenant: tenantA,
      connection_id: restoredConnId,
      installation_ref: deriveInstallationRef(CONFIG_PRIMARY),
      tenant_ref: connA1Before.tenant_ref,
      status: 'ready',
      health: 'healthy',
      grants: JSON.stringify({ granted: ['payment_requests:write'] }),
      capabilities: JSON.stringify({
        remote_connection_id: connA1Before.capabilities.remote_connection_id,
        writer_generation: 1,
        enabled: { ach_debit: true, card: true },
      }),
    });
    await db('algapay_merchant_mappings').insert({
      tenant: tenantA,
      connection_id: restoredConnId,
      mapping_id: restoredMappingId,
      merchant_ref: 'merch_t001_a1',
      provider: ALGAPAY_PROVIDER,
      is_default: false,
      writer_generation: 1,
      status: 'active',
    });
    await secrets.store.set(tenantA, algaPayCredentialsSecretName(restoredConnId), oldCredsRaw);

    let restoredNetworkCalls = 0;
    const restoredGate = new AlgaPayPublishGate({
      store,
      secrets: secrets.store,
      config: CONFIG_PRIMARY,
      clock: () => host.clock.now(),
      clientFactory: makeClientFactory({
        fetch: async (input, init) => {
          restoredNetworkCalls += 1;
          return fetch(input, init);
        },
      }),
    });

    await expect(
      restoredGate.execute(
        { tenant: tenantA, connectionId: restoredConnId },
        ({ client }) => client.createPaymentRequest(samplePaymentRequest(randomUUID())),
      ),
    ).rejects.toMatchObject({ code: 'stale_writer_generation' });
    expect(restoredNetworkCalls).toBe(1);

    const fencedDbRow = await db('algapay_connections')
      .where({ tenant: tenantA, connection_id: restoredConnId })
      .first();
    expect(fencedDbRow.status).toBe('offline');
    expect(fencedDbRow.capabilities.degraded_reason).toBe('stale_writer_generation');
    expect(fencedDbRow.capabilities.writer_fenced?.reason).toBe('stale_writer_generation');

    const fencedDbMapping = await db('algapay_merchant_mappings')
      .where({ tenant: tenantA, mapping_id: restoredMappingId })
      .first();
    expect(fencedDbMapping).toMatchObject({ status: 'retired', is_default: false });

    // Second attempt on restored copy is refused locally with ZERO additional network calls.
    await expect(
      restoredGate.execute(
        { tenant: tenantA, connectionId: restoredConnId },
        ({ client }) => client.createPaymentRequest(samplePaymentRequest(randomUUID())),
      ),
    ).rejects.toMatchObject({ code: 'stale_writer_generation' });
    expect(restoredNetworkCalls).toBe(1);

    // 6. Revoke connA1 on target installation: refused at publish gate while delegation & financial rows survive,
    //    and Tenant B remains completely usable.
    await db('algapay_transaction_identities').insert({
      tenant: tenantA,
      connection_id: connA1.connectionId,
      transaction_id: 'txn-t001-keep',
      delegation_id: del1.delegation_id,
      transaction_kind: 'payment',
      amount_minor: 14000,
      currency_code: 'USD',
    });
    const revokedA1 = await targetService.revoke(tenantA, connA1.connectionId);
    expect(revokedA1.status).toBe('disconnected');

    await expect(
      targetGate.assertAllowed({ tenant: tenantA, delegationId: del1.delegation_id }),
    ).rejects.toMatchObject({ code: 'connection_revoked' });

    // Delegation, mapping, and transaction rows survive revocation intact.
    expect(
      await db('algapay_invoice_delegations').where({ tenant: tenantA, delegation_id: del1.delegation_id }),
    ).toHaveLength(1);
    expect(
      await db('algapay_transaction_identities').where({ tenant: tenantA, transaction_id: 'txn-t001-keep' }),
    ).toHaveLength(1);
    const retiredA1Mapping = await db('algapay_merchant_mappings')
      .where({ tenant: tenantA, mapping_id: mappingA1.mapping_id })
      .first();
    expect(retiredA1Mapping).toMatchObject({ status: 'retired', is_default: false });

    // Tenant B can still publish cleanly!
    const invoiceB = await createInvoice(tenantB);
    const publishedB = await gate.execute(
      { tenant: tenantB, connectionId: connB.connectionId, requiredGrant: 'payment_requests:write' },
      ({ client }) => client.createPaymentRequest(samplePaymentRequest(invoiceB)),
    );
    expect(publishedB.external_reference).toBe(invoiceB);
  }, 120_000);
});
