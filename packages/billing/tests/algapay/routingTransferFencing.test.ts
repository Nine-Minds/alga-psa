import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { EmulatorHost } from '../../../emulators/host/src/index';
import algapay from '../../../emulators/algapay/src/index';
import {
  AlgaPayClient,
  type CreatePaymentRequestRequest,
} from '@alga-psa/shared/lib/algapay';
import {
  ALGAPAY_PROVIDER,
  AlgaPayConnectionError,
  AlgaPayConnectionService,
  AlgaPayPublishGate,
  AlgaPayPublishGateError,
  algaPayCredentialsSecretName,
  algaPayPollHandleSecretName,
  assertAlgaPayPublishAllowed,
  assertDelegationRoutingImmutable,
  createServerAlgaPayPublishGate,
  deriveInstallationRef,
  pinInvoiceDelegation,
  pinInvoiceDelegationInTx,
  resolveExistingDelegationRoute,
  resolveNewInvoiceRoute,
  withAlgaPayPublishGate,
  type AlgaPayServerConfig,
} from '../../src/services/algapay';
import { createMemorySecrets, createMemoryStore } from './memoryStore';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const CONFIG_OLD: AlgaPayServerConfig = { environment: 'sandbox', installationId: 'install-old-1' };
const CONFIG_NEW: AlgaPayServerConfig = { environment: 'sandbox', installationId: 'install-new-2' };

let host: EmulatorHost;
let controlUrl: string;
let apiBaseUrl: string;
const now = () => host.clock.now();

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

function makeClientFactory(opts: { fetch?: typeof fetch } = {}) {
  return (accessToken?: string, clientOpts?: { writerGeneration?: number }) =>
    new AlgaPayClient({
      environment: 'sandbox',
      baseUrl: apiBaseUrl,
      accessToken,
      writerGeneration: clientOpts?.writerGeneration,
      clock: now,
      fetch: opts.fetch,
      sleep: async () => undefined,
      rng: () => 0.5,
      retry: { maxAttempts: 1, timeoutMs: 5000 },
    });
}

function build(
  config: AlgaPayServerConfig = CONFIG_OLD,
  existing?: { db: ReturnType<typeof createMemoryStore>; secrets: ReturnType<typeof createMemorySecrets> },
  opts: { fetch?: typeof fetch } = {},
) {
  const secrets = existing?.secrets ?? createMemorySecrets();
  const db = existing?.db ?? createMemoryStore(now);
  const clientFactory = makeClientFactory(opts);
  const service = new AlgaPayConnectionService({
    config,
    store: db.store,
    secrets: secrets.secrets,
    clock: now,
    clientFactory,
  });
  const gate = new AlgaPayPublishGate({
    config,
    store: db.store,
    secrets: secrets.secrets,
    clock: now,
    clientFactory,
  });
  return { service, gate, secrets, db, config, clientFactory };
}

async function connectMerchant(
  s: ReturnType<typeof build>,
  tenant: string,
  options: {
    additional?: boolean;
    merchant?: { merchant_id: string; display_name: string; country?: string; supported_currencies?: string[] };
    grants?: string[];
    enabledCapabilities?: Record<string, boolean>;
  } = {},
) {
  const started = options.additional
    ? await s.service.connectAdditionalMerchant(tenant)
    : await s.service.start(tenant);
  const connId = started.view.connectionId;
  const saved = (await s.secrets.secrets.get(tenant, algaPayPollHandleSecretName(connId)))!;
  const handle = saved.startsWith('{') ? (JSON.parse(saved) as { handle: string }).handle : saved;
  await control('algapay/actions/approve-onboarding', {
    pollHandle: handle,
    ...(options.merchant ? { merchant: options.merchant } : {}),
    ...(options.grants ? { grants: options.grants } : {}),
    ...(options.enabledCapabilities ? { enabledCapabilities: options.enabledCapabilities } : {}),
  });
  const view = await s.service.poll(tenant, connId);
  const mappings = await s.db.store.listMappings(tenant, { connectionId: connId });
  return { view, mapping: mappings[0] };
}

function samplePaymentRequest(externalReference: string): CreatePaymentRequestRequest {
  return {
    external_reference: externalReference,
    revision: 1,
    customer_reference: 'cust_demo_001',
    display_reference: `INV-${externalReference.slice(0, 8)}`,
    amount: 12500,
    currency: 'USD',
    due_date: '2027-01-15',
    time_zone: 'America/New_York',
    allowed_methods: ['ach_debit', 'card'],
    collection: {
      mode: 'manual',
      authority_until: new Date(now().getTime() + 12 * 60 * 60 * 1000).toISOString(),
    },
    delivery: {
      original: 'psa',
      reminders: 'algapay',
      receipts: 'algapay',
    },
  };
}

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [algapay], controlPort: 0, ports: { algapay: 0 }, seed: 29 });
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

describe('S4 — Merchant mappings, default selection, and immutable invoice routing', () => {
  it('syncs merchant mappings on exchange, assigns first default automatically, and switches defaults for future obligations only', async () => {
    const s = build();
    const first = await connectMerchant(s, TENANT_A, {
      merchant: { merchant_id: 'merch_alpha', display_name: 'Alpha MSP' },
    });
    expect(first.mapping).toMatchObject({
      connection_id: first.view.connectionId,
      merchant_ref: 'merch_alpha',
      provider: ALGAPAY_PROVIDER,
      is_default: true,
      status: 'active',
      writer_generation: 1,
    });
    expect(first.view.writerGeneration).toBe(1);

    // Pin invoice 1 to Merchant Alpha (current default).
    const invoice1 = randomUUID();
    const pinned1 = await pinInvoiceDelegation(s.db.store, s.config, {
      tenant: TENANT_A,
      invoiceId: invoice1,
    });
    expect(pinned1.created).toBe(true);
    expect(pinned1.delegation).toMatchObject({
      connection_id: first.view.connectionId,
      mapping_id: first.mapping.mapping_id,
      merchant_ref: 'merch_alpha',
      provider: ALGAPAY_PROVIDER,
      writer_generation: 1,
    });

    // Connect a second merchant for the same tenant: default stays Merchant Alpha until explicitly changed.
    const second = await connectMerchant(s, TENANT_A, {
      additional: true,
      merchant: { merchant_id: 'merch_beta', display_name: 'Beta MSP' },
    });
    expect(second.mapping).toMatchObject({
      connection_id: second.view.connectionId,
      merchant_ref: 'merch_beta',
      provider: ALGAPAY_PROVIDER,
      is_default: false,
      status: 'active',
      writer_generation: 1,
    });

    // Existing S3 start() still resumes without creating a third connection.
    const resumed = await s.service.start(TENANT_A);
    expect(resumed.approval).toBeNull();
    expect(s.db.rows()).toHaveLength(2);

    // Switch default to Merchant Beta.
    const switched = await s.service.setDefaultMerchant(TENANT_A, second.mapping.mapping_id);
    expect(switched).toMatchObject({
      mappingId: second.mapping.mapping_id,
      connectionId: second.view.connectionId,
      isDefault: true,
      status: 'active',
      merchantDisplayName: 'Beta MSP',
      usable: true,
    });
    // View never exposes raw merchant_ref or secrets.
    expect(JSON.stringify(switched)).not.toContain('merch_beta');

    const listed = await s.service.listMerchantMappings(TENANT_A);
    expect(listed).toHaveLength(2);
    expect(listed.find((m) => m.mappingId === first.mapping.mapping_id)?.isDefault).toBe(false);
    expect(listed.find((m) => m.mappingId === second.mapping.mapping_id)?.isDefault).toBe(true);

    // Existing invoice 1 delegation keeps its pinned Merchant Alpha route and NEVER falls back to Beta.
    const resolved1 = await resolveExistingDelegationRoute(s.db.store, s.config, TENANT_A, {
      delegationId: pinned1.delegation.delegation_id,
    });
    expect(resolved1).toMatchObject({
      connectionId: first.view.connectionId,
      mappingId: first.mapping.mapping_id,
      merchantRef: 'merch_alpha',
      provider: ALGAPAY_PROVIDER,
    });

    // New invoice 2 routes to the new default (Merchant Beta).
    const newRoute = await resolveNewInvoiceRoute(s.db.store, s.config, TENANT_A);
    expect(newRoute).toMatchObject({
      connectionId: second.view.connectionId,
      mappingId: second.mapping.mapping_id,
      merchantRef: 'merch_beta',
      provider: ALGAPAY_PROVIDER,
    });
    const invoice2 = randomUUID();
    const pinned2 = await pinInvoiceDelegation(s.db.store, s.config, {
      tenant: TENANT_A,
      invoiceId: invoice2,
    });
    expect(pinned2.delegation.merchant_ref).toBe('merch_beta');
    expect(pinned2.delegation.mapping_id).toBe(second.mapping.mapping_id);

    // Attempting to re-route invoice 1 to Merchant Beta is explicitly rejected with `immutable_routing`.
    expect(() =>
      assertDelegationRoutingImmutable(pinned1.delegation, {
        connectionId: second.view.connectionId,
        mappingId: second.mapping.mapping_id,
        merchantRef: 'merch_beta',
        provider: ALGAPAY_PROVIDER,
      }),
    ).toThrow(AlgaPayPublishGateError);

    await expect(
      pinInvoiceDelegation(s.db.store, s.config, {
        tenant: TENANT_A,
        invoiceId: invoice1,
        route: {
          connectionId: second.view.connectionId,
          mappingId: second.mapping.mapping_id,
          merchantRef: 'merch_beta',
          provider: ALGAPAY_PROVIDER,
        },
      }),
    ).rejects.toMatchObject({ code: 'immutable_routing' });

    await expect(
      assertAlgaPayPublishAllowed(s.db.store, s.config, {
        tenant: TENANT_A,
        delegationId: pinned1.delegation.delegation_id,
        merchantRef: 'merch_beta',
      }),
    ).rejects.toMatchObject({ code: 'immutable_routing' });
  });

  it('rejects switching default to another tenant, non-active mapping, or unusable/revoked connection', async () => {
    const s = build();
    const a = await connectMerchant(s, TENANT_A, {
      merchant: { merchant_id: 'merch_a', display_name: 'Tenant A' },
    });
    const b = await connectMerchant(s, TENANT_B, {
      merchant: { merchant_id: 'merch_b', display_name: 'Tenant B' },
    });

    // Cross-tenant rejection.
    await expect(s.service.setDefaultMerchant(TENANT_B, a.mapping.mapping_id)).rejects.toMatchObject({
      code: 'not_found',
    });

    // Transferring mapping rejection.
    await s.service.initiateTransfer(TENANT_A, a.view.connectionId);
    await expect(s.service.setDefaultMerchant(TENANT_A, a.mapping.mapping_id)).rejects.toMatchObject({
      code: 'mapping_not_active',
    });

    // Revoked connection retires mapping while preserving rows and rejects default selection.
    await s.service.revoke(TENANT_B, b.view.connectionId);
    const retiredB = await s.db.store.findMappingById(TENANT_B, b.mapping.mapping_id);
    expect(retiredB).toMatchObject({ status: 'retired', is_default: false });
    await expect(s.service.setDefaultMerchant(TENANT_B, b.mapping.mapping_id)).rejects.toMatchObject({
      code: 'mapping_not_active',
    });
  });
});

describe('S4 — Authorized installation transfer, reconciliation, and stale-writer fencing', () => {
  it('blocks publishes while transferring and after exchange until snapshot reconciliation succeeds', async () => {
    const sOld = build(CONFIG_OLD);
    const connected = await connectMerchant(sOld, TENANT_A, {
      merchant: { merchant_id: 'merch_xfer', display_name: 'Transfer MSP' },
    });

    // Publish an open payment request under writer generation 1 so snapshot has live state to reconcile.
    const invoiceId = randomUUID();
    const { delegation } = await pinInvoiceDelegation(sOld.db.store, sOld.config, {
      tenant: TENANT_A,
      invoiceId,
    });
    const createdReq = await sOld.gate.execute(
      { tenant: TENANT_A, delegationId: delegation.delegation_id, requiredGrant: 'payment_requests:write' },
      ({ client }) => client.createPaymentRequest(samplePaymentRequest(invoiceId)),
    );
    expect(createdReq.revision).toBe(1);

    // Snapshot a restored/old writer's gen-1 credentials before transfer rotates to gen 2.
    const oldCredsRaw = (await sOld.secrets.secrets.get(
      TENANT_A,
      algaPayCredentialsSecretName(connected.view.connectionId),
    ))!;

    // Amend remote payment request to revision 2 to verify reconciliation updates local delegation state.
    await sOld.gate.execute(
      { tenant: TENANT_A, delegationId: delegation.delegation_id },
      ({ client }) => client.patchPaymentRequest(createdReq.request_id, { amount: 15000 }, { ifMatch: 1 }),
    );

    // Step 1: Initiate transfer to new installation CONFIG_NEW.
    const sNew = build(CONFIG_NEW, { db: sOld.db, secrets: sOld.secrets });
    const initiated = await sNew.service.initiateTransfer(TENANT_A, connected.view.connectionId, {
      reason: 'transfer',
    });
    expect(initiated.approval.approvalUrl).toMatch(/^https?:\/\//);
    expect(initiated.view.transferState).toBe('awaiting_approval');
    expect(initiated.view.usable).toBe(false);

    // Mapping is immediately `transferring` -> publish gate refuses!
    const mappingDuringApproval = await sNew.db.store.findMappingById(TENANT_A, connected.mapping.mapping_id);
    expect(mappingDuringApproval?.status).toBe('transferring');
    await expect(
      sOld.gate.assertAllowed({ tenant: TENANT_A, delegationId: delegation.delegation_id }),
    ).rejects.toMatchObject({ code: 'transfer_reconciliation_pending' });

    // Step 2: Approve & complete transfer exchange (writer_generation rotates 1 -> 2).
    const handle = (await sNew.secrets.secrets.get(TENANT_A, algaPayPollHandleSecretName(connected.view.connectionId)))!;
    await control('algapay/actions/approve-onboarding', { pollHandle: handle });
    const exchanged = await sNew.service.completeTransferExchange(TENANT_A, connected.view.connectionId);
    expect(exchanged.writerGeneration).toBe(2);
    expect(exchanged.transferState).toBe('reconciliation_pending');
    expect(exchanged.usable).toBe(false);

    const connAfterExchange = await sNew.db.store.findById(TENANT_A, connected.view.connectionId);
    expect(connAfterExchange?.installation_ref).toBe(deriveInstallationRef(CONFIG_NEW));

    // Mapping MUST remain `transferring` until reconciliation completes!
    const mappingAfterExchange = await sNew.db.store.findMappingById(TENANT_A, connected.mapping.mapping_id);
    expect(mappingAfterExchange).toMatchObject({ status: 'transferring', writer_generation: 2 });
    await expect(
      sNew.gate.assertAllowed({ tenant: TENANT_A, delegationId: delegation.delegation_id }),
    ).rejects.toMatchObject({ code: 'transfer_reconciliation_pending' });

    // If snapshot fails during reconciliation, mapping stays `transferring` and blocked!
    await control('algapay/faults/operation-fault/arm', { operation: 'GET /snapshot', status: 503 });
    await expect(sNew.service.reconcileTransfer(TENANT_A, connected.view.connectionId)).rejects.toBeTruthy();
    expect((await sNew.db.store.findMappingById(TENANT_A, connected.mapping.mapping_id))?.status).toBe('transferring');
    await expect(
      sNew.gate.assertAllowed({ tenant: TENANT_A, delegationId: delegation.delegation_id }),
    ).rejects.toMatchObject({ code: 'transfer_reconciliation_pending' });

    // Step 3: Reconcile succeeds -> updates delegation, upserts cursor, unblocks writer generation 2.
    const reconciled = await sNew.service.reconcileTransfer(TENANT_A, connected.view.connectionId);
    expect(reconciled.writerGeneration).toBe(2);
    expect(reconciled.reconciledDelegationCount).toBe(1);
    expect(reconciled.highWaterSequence).toBeGreaterThan(0);
    expect(reconciled.view.transferState).toBeNull();
    expect(reconciled.view.usable).toBe(true);

    const reconciledDelegation = await sNew.db.store.findDelegationById(TENANT_A, delegation.delegation_id);
    expect(reconciledDelegation).toMatchObject({
      connection_id: connected.view.connectionId,
      mapping_id: connected.mapping.mapping_id,
      merchant_ref: 'merch_xfer',
      provider: ALGAPAY_PROVIDER,
      remote_request_id: createdReq.request_id,
      revision: 2,
      state: 'open',
      writer_generation: 2,
    });
    expect(reconciledDelegation?.authority_expires_at).toBeInstanceOf(Date);

    const cursor = await sNew.db.store.findEventCursor(TENANT_A, connected.view.connectionId);
    expect(cursor).toMatchObject({
      cursor: reconciled.highWaterCursor,
      last_sequence: reconciled.highWaterSequence,
    });

    // New writer (gen 2) can now publish cleanly!
    const invoiceAfter = randomUUID();
    const publishedByNew = await sNew.gate.execute(
      { tenant: TENANT_A, connectionId: connected.view.connectionId },
      ({ client, route }) => {
        expect(route.writerGeneration).toBe(2);
        return client.createPaymentRequest(samplePaymentRequest(invoiceAfter));
      },
    );
    expect(publishedByNew.external_reference).toBe(invoiceAfter);

    // Local stale-writer check refuses caller claiming writerGeneration 1 against active generation 2.
    await expect(
      sNew.gate.assertAllowed({
        tenant: TENANT_A,
        delegationId: delegation.delegation_id,
        writerGeneration: 1,
      }),
    ).rejects.toMatchObject({ code: 'stale_writer_generation' });

    // Old installation identity (CONFIG_OLD) against the rotated row is refused with `identity_mismatch`.
    await expect(
      sOld.gate.assertAllowed({ tenant: TENANT_A, delegationId: delegation.delegation_id }),
    ).rejects.toMatchObject({ code: 'identity_mismatch' });

    // Restored DB copy (has gen-1 DB row + gen-1 credentials, matching CONFIG_OLD):
    // First outbound call hits simulator with X-Writer-Generation: 1 -> 403 stale_writer_generation
    // -> gate fences the local restored copy immediately so subsequent calls never even hit network!
    const restored = build(CONFIG_OLD);
    const restoredConn = await restored.db.store.transaction(TENANT_A, async (tx) => {
      const c = await tx.insert(TENANT_A, {
        installation_ref: deriveInstallationRef(CONFIG_OLD),
        tenant_ref: connAfterExchange!.tenant_ref,
        status: 'ready',
        health: 'healthy',
        grants: { granted: ['payment_requests:write'] },
        capabilities: {
          remote_connection_id: connAfterExchange!.capabilities.remote_connection_id,
          writer_generation: 1,
          enabled: { ach_debit: true, card: true },
        },
      });
      const m = await tx.insertMapping(TENANT_A, {
        connection_id: c.connection_id,
        merchant_ref: 'merch_xfer',
        provider: ALGAPAY_PROVIDER,
        is_default: true,
        writer_generation: 1,
        status: 'active',
      });
      return { c, m };
    });
    await restored.secrets.secrets.set(
      TENANT_A,
      algaPayCredentialsSecretName(restoredConn.c.connection_id),
      oldCredsRaw,
    );

    let networkCalls = 0;
    const restoredSpied = build(CONFIG_OLD, { db: restored.db, secrets: restored.secrets }, {
      fetch: async (input, init) => {
        networkCalls += 1;
        return fetch(input, init);
      },
    });

    await expect(
      restoredSpied.gate.execute(
        { tenant: TENANT_A, connectionId: restoredConn.c.connection_id },
        ({ client }) => client.createPaymentRequest(samplePaymentRequest(randomUUID())),
      ),
    ).rejects.toMatchObject({ code: 'stale_writer_generation' });
    expect(networkCalls).toBe(1);

    // Local DB row is now fenced and mapping retired: subsequent calls are refused locally with ZERO network calls!
    const fencedConn = await restored.db.store.findById(TENANT_A, restoredConn.c.connection_id);
    expect(fencedConn?.status).toBe('offline');
    expect(fencedConn?.capabilities.degraded_reason).toBe('stale_writer_generation');
    expect(fencedConn?.capabilities.writer_fenced?.reason).toBe('stale_writer_generation');
    expect((await restored.db.store.findMappingById(TENANT_A, restoredConn.m.mapping_id))?.status).toBe('retired');

    await expect(
      restoredSpied.gate.execute(
        { tenant: TENANT_A, connectionId: restoredConn.c.connection_id },
        ({ client }) => client.createPaymentRequest(samplePaymentRequest(randomUUID())),
      ),
    ).rejects.toMatchObject({ code: 'stale_writer_generation' });
    expect(networkCalls).toBe(1); // zero extra network requests!
  });

  it('rejects reconciliation when snapshot has a delegation reference mismatch and keeps mapping transferring', async () => {
    const s = build(CONFIG_OLD);
    const connected = await connectMerchant(s, TENANT_A);
    const invoiceId = randomUUID();
    const { delegation } = await pinInvoiceDelegation(s.db.store, s.config, {
      tenant: TENANT_A,
      invoiceId,
    });
    // Publish a remote payment request with invoiceId as external_reference -> creates real req_1.
    const req = await s.gate.execute(
      { tenant: TENANT_A, delegationId: delegation.delegation_id },
      ({ client }) => client.createPaymentRequest(samplePaymentRequest(invoiceId)),
    );
    // Corrupt local delegation to claim a different remote_request_id while matching invoiceId.
    await s.db.store.transaction(TENANT_A, (tx) =>
      tx.updateDelegationReconciliation(TENANT_A, connected.view.connectionId, delegation.delegation_id, {
        remote_request_id: 'req_wrong_id',
      }),
    );

    await s.service.initiateTransfer(TENANT_A, connected.view.connectionId, { reason: 'writer_rotation' });
    const handle = (await s.secrets.secrets.get(TENANT_A, algaPayPollHandleSecretName(connected.view.connectionId)))!;
    await control('algapay/actions/approve-onboarding', { pollHandle: handle });
    await s.service.completeTransferExchange(TENANT_A, connected.view.connectionId);

    await expect(s.service.reconcileTransfer(TENANT_A, connected.view.connectionId)).rejects.toMatchObject({
      code: 'identity_mismatch',
    });
    // Mapping remains transferring and cursor is not advanced!
    expect((await s.db.store.findMappingById(TENANT_A, connected.mapping.mapping_id))?.status).toBe('transferring');
    expect(await s.db.store.findEventCursor(TENANT_A, connected.view.connectionId)).toBeNull();
    expect(req.request_id).not.toBe('req_wrong_id');
  });

  it('enforces cross-tenant isolation, grants, capabilities, and remote revocation fencing at the single publish gate', async () => {
    const s = build(CONFIG_OLD);
    const a = await connectMerchant(s, TENANT_A, {
      grants: ['connections:read', 'connections:write', 'payment_requests:read'],
      enabledCapabilities: { ach_debit: true, card: false },
    });
    const b = await connectMerchant(s, TENANT_B);

    // Cross-tenant connection / mapping rejected as not_found.
    await expect(
      s.gate.assertAllowed({ tenant: TENANT_B, connectionId: a.view.connectionId }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      s.gate.assertAllowed({ tenant: TENANT_B, mappingId: a.mapping.mapping_id }),
    ).rejects.toMatchObject({ code: 'not_found' });

    // Missing grant rejected locally before any network call.
    await expect(
      s.gate.assertAllowed({
        tenant: TENANT_A,
        connectionId: a.view.connectionId,
        requiredGrant: 'payment_requests:write',
      }),
    ).rejects.toMatchObject({ code: 'missing_grant' });

    // Disabled capability rejected locally before any network call.
    await expect(
      s.gate.assertAllowed({
        tenant: TENANT_A,
        connectionId: a.view.connectionId,
        requiredCapability: 'card',
      }),
    ).rejects.toMatchObject({ code: 'capability_disabled' });

    // Enabled capability + present grant passes.
    const allowed = await s.gate.assertAllowed({
      tenant: TENANT_A,
      connectionId: a.view.connectionId,
      requiredGrant: 'payment_requests:read',
      requiredCapability: 'ach_debit',
    });
    expect(allowed.connectionId).toBe(a.view.connectionId);

    // Remote revocation (simulator revokes B out-of-band) -> publish gate marks B disconnected & retires mapping.
    const remoteConnIdB = (await s.db.store.findById(TENANT_B, b.view.connectionId))!.capabilities.remote_connection_id!;
    await control('algapay/actions/revoke-connection', { connectionId: remoteConnIdB });

    await expect(
      withAlgaPayPublishGate(
        { config: s.config, store: s.db.store, secrets: s.secrets.secrets, clock: now, clientFactory: s.clientFactory },
        { tenant: TENANT_B, connectionId: b.view.connectionId },
        ({ client }) => client.createPaymentRequest(samplePaymentRequest(randomUUID())),
      ),
    ).rejects.toMatchObject({ code: 'connection_revoked' });

    const localB = await s.db.store.findById(TENANT_B, b.view.connectionId);
    expect(localB?.status).toBe('disconnected');
    expect(localB?.revoked_at).toBeTruthy();
    expect((await s.db.store.findMappingById(TENANT_B, b.mapping.mapping_id))?.status).toBe('retired');
    expect(await s.secrets.secrets.get(TENANT_B, algaPayCredentialsSecretName(b.view.connectionId))).toBeUndefined();

    // Subsequent call on B is refused locally with connection_revoked while A remains unaffected.
    await expect(
      s.gate.assertAllowed({ tenant: TENANT_B, connectionId: b.view.connectionId }),
    ).rejects.toMatchObject({ code: 'connection_revoked' });
    await expect(
      s.gate.assertAllowed({ tenant: TENANT_A, connectionId: a.view.connectionId }),
    ).resolves.toMatchObject({ connectionId: a.view.connectionId });
  });

  it('fences a stale writer locally if refreshState sees an out-of-band remote writer_generation rotation', async () => {
    const s = build(CONFIG_OLD);
    const connected = await connectMerchant(s, TENANT_A);
    const remoteId = (await s.db.store.findById(TENANT_A, connected.view.connectionId))!.capabilities.remote_connection_id!;

    // Another copy rotates writer_generation remotely while keeping the same installation_reference.
    await control('algapay/actions/rotate-writer-generation', { connectionId: remoteId });

    const refreshed = await s.service.refreshState(TENANT_A, connected.view.connectionId);
    expect(refreshed.status).toBe('offline');
    expect(refreshed.writerFenced).toBe(true);
    expect(refreshed.usable).toBe(false);
    expect((await s.db.store.findMappingById(TENANT_A, connected.mapping.mapping_id))?.status).toBe('retired');

    await expect(
      s.gate.assertAllowed({ tenant: TENANT_A, connectionId: connected.view.connectionId }),
    ).rejects.toMatchObject({ code: 'stale_writer_generation' });
  });

  it('enforces merchantRef and provider expectations in the default-mapping resolution branch', async () => {
    const s = build(CONFIG_OLD);
    const connected = await connectMerchant(s, TENANT_A, {
      merchant: { merchant_id: 'merch_default_alpha', display_name: 'Default Alpha' },
    });

    // Matching merchantRef + provider against tenant default succeeds.
    const matched = await assertAlgaPayPublishAllowed(s.db.store, s.config, {
      tenant: TENANT_A,
      merchantRef: 'merch_default_alpha',
      provider: ALGAPAY_PROVIDER,
    });
    expect(matched).toMatchObject({
      connectionId: connected.view.connectionId,
      mappingId: connected.mapping.mapping_id,
      merchantRef: 'merch_default_alpha',
      provider: ALGAPAY_PROVIDER,
    });

    // Mismatched merchantRef or provider on default resolution throws immutable_routing.
    await expect(
      assertAlgaPayPublishAllowed(s.db.store, s.config, {
        tenant: TENANT_A,
        merchantRef: 'merch_expected_other',
      }),
    ).rejects.toMatchObject({ code: 'immutable_routing' });

    await expect(
      assertAlgaPayPublishAllowed(s.db.store, s.config, {
        tenant: TENANT_A,
        provider: 'other_provider',
      }),
    ).rejects.toMatchObject({ code: 'immutable_routing' });

    // pinInvoiceDelegation with mismatched route.merchantRef or route.provider rejects and inserts nothing.
    const invoice1 = randomUUID();
    await expect(
      pinInvoiceDelegation(s.db.store, s.config, {
        tenant: TENANT_A,
        invoiceId: invoice1,
        route: { merchantRef: 'merch_expected_other' },
      }),
    ).rejects.toMatchObject({ code: 'immutable_routing' });

    await expect(
      pinInvoiceDelegation(s.db.store, s.config, {
        tenant: TENANT_A,
        invoiceId: invoice1,
        route: { provider: 'other_provider' },
      }),
    ).rejects.toMatchObject({ code: 'immutable_routing' });

    expect(await s.db.store.findDelegationByInvoiceId(TENANT_A, invoice1)).toBeNull();
  });

  it('recovers from an interrupted cross-installation transfer exchange (409 approval_already_exchanged) and completes reconciliation', async () => {
    const sOld = build(CONFIG_OLD);
    const connected = await connectMerchant(sOld, TENANT_A, {
      merchant: { merchant_id: 'merch_crash_rec', display_name: 'Crash Recovery MSP' },
    });
    const invoiceId = randomUUID();
    const { delegation } = await pinInvoiceDelegation(sOld.db.store, sOld.config, {
      tenant: TENANT_A,
      invoiceId,
    });
    const remoteReq = await sOld.gate.execute(
      { tenant: TENANT_A, delegationId: delegation.delegation_id },
      ({ client }) => client.createPaymentRequest(samplePaymentRequest(invoiceId)),
    );

    // Initiate cross-installation transfer to CONFIG_NEW.
    const sNew = build(CONFIG_NEW, { db: sOld.db, secrets: sOld.secrets });
    await sNew.service.initiateTransfer(TENANT_A, connected.view.connectionId, { reason: 'transfer' });
    const handleName = algaPayPollHandleSecretName(connected.view.connectionId);
    const handle = (await sNew.secrets.secrets.get(TENANT_A, handleName))!;
    await control('algapay/actions/approve-onboarding', { pollHandle: handle });

    // Simulate a crash after remote exchangeConnection succeeded and rotated credentials were persisted,
    // before the DB transaction committed (so DB still has pre-transfer installation_ref & awaiting_approval).
    let crashOnce = true;
    const baseStore = sNew.db.store;
    const crashingStore: typeof baseStore = {
      ...baseStore,
      transaction: (tenant, fn) =>
        baseStore.transaction(tenant, (tx) =>
          fn({
            ...tx,
            update: async (t, id, patch) => {
              if (crashOnce && patch.capabilities?.transfer?.state === 'reconciliation_pending') {
                crashOnce = false;
                throw new Error('simulated crash before DB commit');
              }
              return tx.update(t, id, patch);
            },
          }),
        ),
    };
    const crashingService = new AlgaPayConnectionService({
      config: CONFIG_NEW,
      store: crashingStore,
      secrets: sNew.secrets.secrets,
      clock: now,
      clientFactory: sNew.clientFactory,
    });

    await expect(crashingService.completeTransferExchange(TENANT_A, connected.view.connectionId)).rejects.toThrow(
      'simulated crash before DB commit',
    );

    // DB rolled back: still pre-transfer installation_ref and transfer.state = 'awaiting_approval',
    // while poll handle and rotated gen-2 credentials are both present in the secret store.
    const rowAfterCrash = (await sNew.db.store.findById(TENANT_A, connected.view.connectionId))!;
    expect(rowAfterCrash.installation_ref).toBe(deriveInstallationRef(CONFIG_OLD));
    expect(rowAfterCrash.capabilities.transfer?.state).toBe('awaiting_approval');
    expect(await sNew.secrets.secrets.get(TENANT_A, handleName)).toBe(handle);

    // Retry completeTransferExchange / poll: simulator answers 409 approval_already_exchanged,
    // service recovers via getCurrentConnection() + assertTransferIdentity(), advances transfer to
    // reconciliation_pending with rotated_writer_generation=2, and keeps mapping `transferring`.
    const recovered = await sNew.service.completeTransferExchange(TENANT_A, connected.view.connectionId);
    expect(recovered.transferState).toBe('reconciliation_pending');
    expect(recovered.writerGeneration).toBe(2);
    expect(recovered.usable).toBe(false);
    expect(await sNew.secrets.secrets.get(TENANT_A, handleName)).toBeUndefined();

    const rowAfterRecovery = (await sNew.db.store.findById(TENANT_A, connected.view.connectionId))!;
    expect(rowAfterRecovery.installation_ref).toBe(deriveInstallationRef(CONFIG_NEW));
    expect(rowAfterRecovery.capabilities.transfer).toMatchObject({
      state: 'reconciliation_pending',
      rotated_writer_generation: 2,
    });
    expect(await sNew.db.store.findMappingById(TENANT_A, connected.mapping.mapping_id)).toMatchObject({
      status: 'transferring',
      writer_generation: 2,
    });

    // Still fenced before snapshot reconciliation.
    await expect(
      sNew.gate.assertAllowed({ tenant: TENANT_A, delegationId: delegation.delegation_id }),
    ).rejects.toMatchObject({ code: 'transfer_reconciliation_pending' });

    // Reconcile transfer via snapshot -> unblocks generation 2 and allows publishing.
    const reconciled = await sNew.service.reconcileTransfer(TENANT_A, connected.view.connectionId);
    expect(reconciled.writerGeneration).toBe(2);
    expect(reconciled.reconciledDelegationCount).toBe(1);
    expect(reconciled.view.transferState).toBeNull();
    expect(reconciled.view.usable).toBe(true);

    const updatedDel = await sNew.db.store.findDelegationById(TENANT_A, delegation.delegation_id);
    expect(updatedDel).toMatchObject({
      remote_request_id: remoteReq.request_id,
      writer_generation: 2,
    });

    const newInvoice = randomUUID();
    const published = await sNew.gate.execute(
      { tenant: TENANT_A, connectionId: connected.view.connectionId },
      ({ client, route }) => {
        expect(route.writerGeneration).toBe(2);
        return client.createPaymentRequest(samplePaymentRequest(newInvoice));
      },
    );
    expect(published.external_reference).toBe(newInvoice);
  });

  it('exports the canonical publish gate and routing surface from services/algapay/index.ts', () => {
    expect(typeof assertAlgaPayPublishAllowed).toBe('function');
    expect(typeof resolveNewInvoiceRoute).toBe('function');
    expect(typeof resolveExistingDelegationRoute).toBe('function');
    expect(typeof pinInvoiceDelegation).toBe('function');
    expect(typeof pinInvoiceDelegationInTx).toBe('function');
    expect(typeof AlgaPayPublishGate).toBe('function');
    expect(typeof withAlgaPayPublishGate).toBe('function');
    expect(typeof createServerAlgaPayPublishGate).toBe('function');
  });
});
