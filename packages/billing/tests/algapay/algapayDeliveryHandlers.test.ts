import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  AlgaPayNotFoundError,
  AlgaPayServerError,
  AlgaPayTransportError,
  type AlgaPayCompleteSnapshot,
  type AlgaPayEventEnvelope,
  type DeliveryRecord,
} from '@alga-psa/shared/lib/algapay';
import type {
  AlgapayDeliveryRecordRow,
  AlgapayInvoiceDelegationRow,
} from '@alga-psa/db';
import {
  ALGAPAY_OPERATION_DELIVERY_CREATE,
  ALGAPAY_OPERATION_DELIVERY_STATUS_UPDATE,
  AlgaPayDeliveryOwnerConflictError,
  AlgaPayPublishGate,
  createAlgaPayDeliveryCreateHandler,
  createAlgaPayDeliveryEventHandler,
  createAlgaPayDeliverySnapshotReconciler,
  createAlgaPayDeliveryStatusUpdateHandler,
  createAlgaPaySyncHandlerRegistry,
  deriveInstallationRef,
  dispatchOrRecoverAlgaPayDelivery,
  getAlgaPaySyncHandlerRegistry,
  prepareAlgaPayDeliveryRecordInTx,
  registerAlgaPayDeliveryHandlers,
  type AlgaPayConnectionStore,
  type AlgaPaySyncTx,
} from '../../src/services/algapay';

const TENANT = '11111111-1111-4111-8111-111111111111';
const CONN_ID = '22222222-2222-4222-8222-222222222222';
const DEL_ID = '33333333-3333-4333-8333-333333333333';
const INV_ID = '44444444-4444-4444-8444-444444444444';

function sampleRemoteDelivery(overrides: Partial<DeliveryRecord> = {}): DeliveryRecord {
  return {
    delivery_id: 'deliv_remote_001',
    send_reference: 'send_test_001',
    request_id: 'pr_remote_001',
    external_reference: 'inv_opaque_001',
    revision: 1,
    communication_type: 'original',
    owner: 'algapay',
    status: 'sent',
    occurred_at: '2027-01-01T12:00:00Z',
    updated_at: '2027-01-01T12:00:00Z',
    bounce_reason: null,
    delay_reason: null,
    ...overrides,
  };
}

function makeFakeDeliveryTx(initial: AlgapayDeliveryRecordRow[] = []) {
  const rows = new Map<string, AlgapayDeliveryRecordRow>(
    initial.map((r) => [r.delivery_id, structuredClone(r)]),
  );
  const delegations = new Map<string, AlgapayInvoiceDelegationRow>();
  const publishedInvoices: string[] = [];
  const now = () => new Date('2027-01-01T12:05:00Z');

  const tx = {
    async findDeliveryRecordByCommunication(
      tenant: string,
      connectionId: string,
      delegationId: string,
      communicationKey: string,
    ) {
      for (const r of rows.values()) {
        if (
          r.tenant === tenant &&
          r.connection_id === connectionId &&
          r.delegation_id === delegationId &&
          r.communication_key === communicationKey
        ) {
          return structuredClone(r);
        }
      }
      return null;
    },
    async findDeliveryRecordBySendReference(
      tenant: string,
      connectionId: string,
      sendReference: string,
    ) {
      for (const r of rows.values()) {
        if (
          r.tenant === tenant &&
          r.connection_id === connectionId &&
          r.send_reference === sendReference
        ) {
          return structuredClone(r);
        }
      }
      return null;
    },
    async insertDeliveryRecord(tenant: string, values: any) {
      const row: AlgapayDeliveryRecordRow = {
        tenant,
        connection_id: values.connection_id,
        delivery_id: randomUUID(),
        delegation_id: values.delegation_id,
        communication_key: values.communication_key,
        communication_kind: values.communication_kind,
        owner: values.owner,
        send_reference: values.send_reference,
        resend_count: values.resend_count ?? 0,
        status: values.status ?? 'pending',
        acknowledged_at: values.acknowledged_at ?? null,
        remote_delivery_id: values.remote_delivery_id ?? null,
        provider_message_id: values.provider_message_id ?? null,
        bounce_reason: values.bounce_reason ?? null,
        delay_reason: values.delay_reason ?? null,
        created_at: now(),
        updated_at: now(),
      };
      rows.set(row.delivery_id, row);
      return structuredClone(row);
    },
    async updateDeliveryRecord(tenant: string, connectionId: string, deliveryId: string, patch: any) {
      const existing = rows.get(deliveryId);
      if (!existing || existing.tenant !== tenant || existing.connection_id !== connectionId) {
        throw new Error('delivery not found');
      }
      const next: AlgapayDeliveryRecordRow = {
        ...existing,
        ...patch,
        updated_at: now(),
      };
      rows.set(deliveryId, next);
      return structuredClone(next);
    },
    async findDelegationById(tenant: string, delegationId: string) {
      const found = delegations.get(delegationId);
      return found && found.tenant === tenant ? found : null;
    },
    async listDelegationsByConnection(tenant: string, connectionId: string) {
      return [...delegations.values()].filter(
        (d) => d.tenant === tenant && d.connection_id === connectionId,
      );
    },
    async publishInvoiceDocuments(_tenant: string, invoiceId: string) {
      publishedInvoices.push(invoiceId);
      return 1;
    },
  } as unknown as AlgaPaySyncTx;

  return {
    tx,
    rows,
    delegations,
    publishedInvoices,
    addDelegation: (d: Partial<AlgapayInvoiceDelegationRow> = {}) => {
      const row: AlgapayInvoiceDelegationRow = {
        tenant: TENANT,
        connection_id: CONN_ID,
        delegation_id: DEL_ID,
        invoice_id: INV_ID,
        mapping_id: '55555555-5555-4555-8555-555555555555',
        merchant_ref: 'merch_1',
        provider: 'algapay',
        revision: 1,
        state: 'open',
        remote_request_id: 'pr_remote_001',
        hosted_url: 'https://sandbox.pay.algapay.com/r/tok_1',
        authority_expires_at: new Date('2027-01-02T12:00:00Z'),
        writer_generation: 1,
        created_at: now(),
        updated_at: now(),
        ...d,
      };
      delegations.set(row.delegation_id, row);
      return row;
    },
  };
}

describe('AlgaPay Slice S8 ambiguous-timeout recovery, retry vs resend, and handlers', () => {
  it('queries GET /v1/deliveries/{send_reference} on ambiguous transport failure and adopts committed delivery with zero duplicate POST', async () => {
    const committed = sampleRemoteDelivery();
    const createDelivery = vi.fn().mockRejectedValueOnce(
      new AlgaPayTransportError({ message: 'socket hang up', timedOut: true }),
    );
    const getDelivery = vi.fn().mockResolvedValueOnce(committed);

    const res = await dispatchOrRecoverAlgaPayDelivery({
      client: { createDelivery, getDelivery },
      requestId: 'pr_remote_001',
      request: {
        send_reference: committed.send_reference,
        communication_type: 'original',
        owner: 'algapay',
      },
      idempotencyKey: `delivery:create:${committed.send_reference}`,
    });

    expect(res).toEqual({
      record: committed,
      recovered: true,
      postAttempts: 1,
      getProbes: 1,
    });
    expect(createDelivery).toHaveBeenCalledTimes(1);
    expect(getDelivery).toHaveBeenCalledTimes(1);
    expect(getDelivery).toHaveBeenCalledWith(committed.send_reference);
  });

  it('retries POST with identical send_reference and Idempotency-Key ONLY when GET confirms 404 not_found', async () => {
    const committed = sampleRemoteDelivery();
    const createDelivery = vi
      .fn()
      .mockRejectedValueOnce(new AlgaPayServerError({ status: 502, code: 'bad_gateway', message: 'lost' }))
      .mockResolvedValueOnce(committed);
    const getDelivery = vi
      .fn()
      .mockRejectedValueOnce(new AlgaPayNotFoundError({ status: 404, message: 'not found' }));

    const idemKey = `delivery:create:${committed.send_reference}`;
    const res = await dispatchOrRecoverAlgaPayDelivery({
      client: { createDelivery, getDelivery },
      requestId: 'pr_remote_001',
      request: {
        send_reference: committed.send_reference,
        communication_type: 'original',
        owner: 'algapay',
      },
      idempotencyKey: idemKey,
    });

    expect(res).toEqual({
      record: committed,
      recovered: false,
      postAttempts: 2,
      getProbes: 1,
    });
    expect(createDelivery).toHaveBeenCalledTimes(2);
    expect(createDelivery.mock.calls[0]).toEqual(createDelivery.mock.calls[1]);
  });

  it('probes GET first on retry (checkRemoteFirst) and skips POST when already committed', async () => {
    const committed = sampleRemoteDelivery();
    const createDelivery = vi.fn();
    const getDelivery = vi.fn().mockResolvedValueOnce(committed);

    const res = await dispatchOrRecoverAlgaPayDelivery({
      client: { createDelivery, getDelivery },
      requestId: 'pr_remote_001',
      request: {
        send_reference: committed.send_reference,
        communication_type: 'original',
        owner: 'algapay',
      },
      idempotencyKey: `delivery:create:${committed.send_reference}`,
      checkRemoteFirst: true,
    });

    expect(res.recovered).toBe(true);
    expect(createDelivery).not.toHaveBeenCalled();
    expect(getDelivery).toHaveBeenCalledTimes(1);
  });

  it('distinguishes retry (reuses send_reference, keeps resend_count) from intentional resend (fresh send_reference, increments resend_count, keeps single owner)', async () => {
    const fake = makeFakeDeliveryTx();

    // First send
    const first = await prepareAlgaPayDeliveryRecordInTx(fake.tx, {
      tenant: TENANT,
      connectionId: CONN_ID,
      delegationId: DEL_ID,
      communicationKind: 'original',
      communicationKey: 'original',
      owner: 'algapay',
    });
    expect(first.created).toBe(true);
    expect(first.resent).toBe(false);
    expect(first.record.resend_count).toBe(0);

    // Retry -> identical send_reference, resend_count stays 0
    const retry = await prepareAlgaPayDeliveryRecordInTx(fake.tx, {
      tenant: TENANT,
      connectionId: CONN_ID,
      delegationId: DEL_ID,
      communicationKind: 'original',
      communicationKey: 'original',
      owner: 'algapay',
      isResend: false,
    });
    expect(retry.created).toBe(false);
    expect(retry.resent).toBe(false);
    expect(retry.record.send_reference).toBe(first.record.send_reference);
    expect(retry.record.resend_count).toBe(0);

    // Intentional resend -> new send_reference, resend_count increments to 1, owner preserved
    const resend = await prepareAlgaPayDeliveryRecordInTx(fake.tx, {
      tenant: TENANT,
      connectionId: CONN_ID,
      delegationId: DEL_ID,
      communicationKind: 'original',
      communicationKey: 'original',
      owner: 'algapay',
      isResend: true,
    });
    expect(resend.created).toBe(false);
    expect(resend.resent).toBe(true);
    expect(resend.record.send_reference).not.toBe(first.record.send_reference);
    expect(resend.record.resend_count).toBe(1);
    expect(resend.record.owner).toBe('algapay');

    // Cross-owner switch rejected
    await expect(
      prepareAlgaPayDeliveryRecordInTx(fake.tx, {
        tenant: TENANT,
        connectionId: CONN_ID,
        delegationId: DEL_ID,
        communicationKind: 'original',
        communicationKey: 'original',
        owner: 'psa',
        isResend: true,
      }),
    ).rejects.toBeInstanceOf(AlgaPayDeliveryOwnerConflictError);
  });

  it('inbound delivery events update delivery status, reasons, publish docs on sent/delivered, and quarantine owner conflicts', async () => {
    const fake = makeFakeDeliveryTx();
    fake.addDelegation();
    const handler = createAlgaPayDeliveryEventHandler();

    // 1. delivery.sent creates/updates record and publishes invoice documents
    const sentEvent: AlgaPayEventEnvelope = {
      event_id: 'evt_1',
      sequence: 1,
      schema_version: '1.0',
      occurred_at: '2027-01-01T12:01:00Z',
      type: 'delivery.sent',
      external_reference: 'inv_opaque_001',
      request_id: 'pr_remote_001',
      revision: 1,
      payload: {
        delivery_id: 'deliv_remote_001',
        send_reference: 'send_orig_001',
        request_id: 'pr_remote_001',
        communication_type: 'original',
        owner: 'algapay',
        status: 'sent',
      },
    };
    const r1 = await handler({
      tenant: TENANT,
      connectionId: CONN_ID,
      event: sentEvent,
      tx: fake.tx,
      clock: () => new Date('2027-01-01T12:01:00Z'),
    });
    expect(r1).toEqual({ status: 'applied' });
    expect(fake.publishedInvoices).toEqual([INV_ID]);

    // 2. delivery.bounced updates bounce_reason without republishing
    const bouncedEvent: AlgaPayEventEnvelope = {
      ...sentEvent,
      event_id: 'evt_2',
      sequence: 2,
      type: 'delivery.bounced',
      payload: {
        ...sentEvent.payload,
        status: 'bounced',
        bounce_reason: '550 5.1.1 Mailbox unavailable',
      },
    };
    const r2 = await handler({
      tenant: TENANT,
      connectionId: CONN_ID,
      event: bouncedEvent,
      tx: fake.tx,
      clock: () => new Date('2027-01-01T12:02:00Z'),
    });
    expect(r2).toEqual({ status: 'applied' });
    const afterBounce = [...fake.rows.values()][0];
    expect(afterBounce.status).toBe('bounced');
    expect(afterBounce.bounce_reason).toBe('550 5.1.1 Mailbox unavailable');
    expect(fake.publishedInvoices).toEqual([INV_ID]);

    // 3. delivery.delayed updates delay_reason
    const delayedEvent: AlgaPayEventEnvelope = {
      ...sentEvent,
      event_id: 'evt_3',
      sequence: 3,
      type: 'delivery.delayed',
      payload: {
        ...sentEvent.payload,
        status: 'delayed',
        delay_reason: 'MX greylisting',
      },
    };
    await handler({
      tenant: TENANT,
      connectionId: CONN_ID,
      event: delayedEvent,
      tx: fake.tx,
      clock: () => new Date('2027-01-01T12:03:00Z'),
    });
    const afterDelay = [...fake.rows.values()][0];
    expect(afterDelay.status).toBe('delayed');
    expect(afterDelay.delay_reason).toBe('MX greylisting');

    // 4. Conflicting owner in event is quarantined
    const conflictEvent: AlgaPayEventEnvelope = {
      ...sentEvent,
      event_id: 'evt_4',
      sequence: 4,
      type: 'delivery.delivered',
      payload: {
        ...sentEvent.payload,
        owner: 'psa',
        status: 'delivered',
      },
    };
    const r4 = await handler({
      tenant: TENANT,
      connectionId: CONN_ID,
      event: conflictEvent,
      tx: fake.tx,
      clock: () => new Date('2027-01-01T12:04:00Z'),
    });
    expect(r4).toMatchObject({
      status: 'quarantined',
      discrepancyCode: 'delivery_owner_conflict',
    });
  });

  it('reconciles a legacy local acknowledgement without publishing an inferred attachment', async () => {
    const fake = makeFakeDeliveryTx();
    fake.addDelegation();
    const handler = createAlgaPayDeliveryEventHandler();
    const event: AlgaPayEventEnvelope = {
      event_id: 'evt_legacy_local',
      sequence: 1,
      schema_version: '1.0',
      occurred_at: '2027-01-01T12:01:00Z',
      type: 'delivery.sent',
      external_reference: 'inv_opaque_001',
      request_id: 'pr_remote_001',
      revision: 1,
      payload: {
        delivery_id: 'deliv_remote_legacy',
        send_reference: 'send_legacy_local',
        request_id: 'pr_remote_001',
        communication_type: 'original',
        owner: 'psa',
        status: 'sent',
      },
    };
    const context = { tenant: TENANT, connectionId: CONN_ID, tx: fake.tx, clock: () => new Date(event.occurred_at) };

    await expect(handler({ ...context, event })).resolves.toEqual({ status: 'applied' });
    expect([...fake.rows.values()][0]).toMatchObject({ status: 'sent', owner: 'psa' });
    expect(fake.publishedInvoices).toEqual([]);

    await expect(handler({ ...context, event })).resolves.toEqual({ status: 'applied' });
    expect(fake.publishedInvoices).toEqual([]);
  });

  it('snapshot reconciler reconciles delivery_status and detects owner mismatches', async () => {
    const fake = makeFakeDeliveryTx();
    fake.addDelegation();
    const reconciler = createAlgaPayDeliverySnapshotReconciler();
    const discrepancies: unknown[] = [];

    const snapshot: AlgaPayCompleteSnapshot = {
      snapshot_id: 'snap_1',
      generated_at: '2027-01-01T13:00:00Z',
      high_water_cursor: 'evt_seq_5',
      high_water_sequence: 5,
      page_count: 1,
      transactions: [],
      reversals: [],
      open_payment_requests: [
        {
          request_id: 'pr_remote_001',
          external_reference: 'inv_opaque_001',
          customer_reference: 'cus_1',
          display_reference: 'INV-100',
          revision: 1,
          state: 'open',
          amount: 10000,
          amount_paid: 0,
          amount_remaining: 10000,
          currency: 'USD',
          due_date: '2027-01-15',
          time_zone: 'UTC',
          allowed_methods: ['ach_debit', 'card'],
          collection: { mode: 'manual', authority_until: '2027-01-02T12:00:00Z' },
          authorization_reference: null,
          delivery: { original: 'algapay', reminders: 'none', receipts: 'none' },
          delivery_status: {
            original: 'delivered',
            last_send_reference: 'send_snap_001',
            last_sent_at: '2027-01-01T12:30:00Z',
          },
          hosted_url: 'https://sandbox.pay.algapay.com/r/tok_1',
          active_attempt_id: null,
          created_at: '2027-01-01T12:00:00Z',
          updated_at: '2027-01-01T12:30:00Z',
          withdrawn_at: null,
        },
      ],
    };

    await reconciler({
      tenant: TENANT,
      connectionId: CONN_ID,
      snapshot,
      tx: fake.tx,
      clock: () => new Date('2027-01-01T13:00:00Z'),
      recordDiscrepancy: (d) => discrepancies.push(d),
    });

    expect(discrepancies).toHaveLength(0);
    const created = [...fake.rows.values()][0];
    expect(created).toMatchObject({
      owner: 'algapay',
      send_reference: 'send_snap_001',
      status: 'delivered',
    });
    expect(fake.publishedInvoices).toEqual([INV_ID]);

    // Invoice finalized with delivery.original='psa' but later sent explicitly via delegated
    // mode (existing.owner='algapay'): matching last_send_reference proves the remote delivery
    // is existing's own send, so reconcile status cleanly with ZERO false mismatch.
    snapshot.open_payment_requests[0].delivery.original = 'psa';
    snapshot.open_payment_requests[0].delivery_status.original = 'bounced';
    await reconciler({
      tenant: TENANT,
      connectionId: CONN_ID,
      snapshot,
      tx: fake.tx,
      clock: () => new Date('2027-01-01T13:05:00Z'),
      recordDiscrepancy: (d) => discrepancies.push(d),
    });
    expect(discrepancies).toHaveLength(0);
    expect([...fake.rows.values()][0]).toMatchObject({
      owner: 'algapay',
      send_reference: 'send_snap_001',
      status: 'bounced',
    });

    // Different send_reference with a conflicting owner DOES record delivery_owner_mismatch
    // without mutating existing.owner.
    snapshot.open_payment_requests[0].delivery_status.last_send_reference = 'send_other_owner_002';
    snapshot.open_payment_requests[0].delivery_status.original = 'delivered';
    await reconciler({
      tenant: TENANT,
      connectionId: CONN_ID,
      snapshot,
      tx: fake.tx,
      clock: () => new Date('2027-01-01T13:10:00Z'),
      recordDiscrepancy: (d) => discrepancies.push(d),
    });
    expect(discrepancies).toHaveLength(1);
    expect(discrepancies[0]).toMatchObject({ code: 'delivery_owner_mismatch' });
    expect([...fake.rows.values()][0]).toMatchObject({
      owner: 'algapay',
      status: 'bounced',
    });
  });

  it('singleAttempt publish gate uses default AlgaPayClient with maxAttempts=1 so GET /deliveries/{send_reference} runs on the very first ambiguous failure', async () => {
    const committed = sampleRemoteDelivery({ send_reference: 'send_single_attempt_001' });
    const config = {
      environment: 'sandbox' as const,
      baseUrl: 'https://sandbox.algapay.test/v1',
      installationId: 'inst-single-attempt-test',
    };
    const now = new Date('2027-01-01T12:00:00Z');
    const mappingId = '55555555-5555-4555-8555-555555555555';
    const connection = {
      tenant: TENANT,
      connection_id: CONN_ID,
      environment: 'sandbox',
      installation_ref: deriveInstallationRef(config),
      tenant_ref: 'ten_test',
      status: 'ready',
      health: 'healthy',
      grants: { granted: ['deliveries:write', 'deliveries:read'] },
      capabilities: { enabled: { delegated_delivery: true, pdf_transfer: true } },
      connected_at: now,
      revoked_at: null,
      created_at: now,
      updated_at: now,
    };
    const mapping = {
      tenant: TENANT,
      mapping_id: mappingId,
      connection_id: CONN_ID,
      merchant_ref: 'merch_1',
      provider: 'algapay',
      is_default: true,
      status: 'active',
      writer_generation: 1,
      created_at: now,
      updated_at: now,
    };
    const delegation = {
      tenant: TENANT,
      connection_id: CONN_ID,
      delegation_id: DEL_ID,
      invoice_id: INV_ID,
      mapping_id: mappingId,
      merchant_ref: 'merch_1',
      provider: 'algapay',
      revision: 1,
      state: 'open',
      remote_request_id: 'pr_remote_001',
      hosted_url: 'https://sandbox.pay.algapay.com/r/tok_1',
      authority_expires_at: new Date('2027-01-02T12:00:00Z'),
      writer_generation: 1,
      created_at: now,
      updated_at: now,
    };

    const store = {
      findById: vi.fn(async () => connection),
      findMappingById: vi.fn(async () => mapping),
      findDelegationById: vi.fn(async () => delegation),
    } as unknown as AlgaPayConnectionStore;

    const secrets = {
      get: vi.fn(async () =>
        JSON.stringify({
          access_token: 'tok_test_123',
          refresh_token: 'ref_test_123',
          token_type: 'Bearer',
          expires_at: '2027-01-01T14:00:00Z',
        }),
      ),
      set: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    };

    const calls: Array<{ method: string; url: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, url });

      if (method === 'POST' && url.endsWith('/payment-requests/pr_remote_001/deliveries')) {
        // Simulate lost response after server commit on the first attempt.
        throw new TypeError('terminated');
      }
      if (method === 'GET' && url.endsWith('/deliveries/send_single_attempt_001')) {
        return new Response(JSON.stringify(committed), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch call: ${method} ${url}`);
    }) as unknown as typeof globalThis.fetch;

    // Intentionally omit `clientFactory` to test the REAL default `createAlgaPayClient` wiring!
    const gate = new AlgaPayPublishGate({
      store,
      secrets,
      config,
      clock: () => now,
      singleAttempt: true,
      fetch: fetchMock,
    });

    const res = await gate.execute(
      {
        tenant: TENANT,
        connectionId: CONN_ID,
        delegationId: DEL_ID,
        requiredGrant: ['deliveries:write', 'deliveries:read'],
        requiredCapability: 'delegated_delivery',
      },
      ({ client }) =>
        dispatchOrRecoverAlgaPayDelivery({
          client,
          requestId: 'pr_remote_001',
          request: {
            send_reference: 'send_single_attempt_001',
            communication_type: 'original',
            owner: 'algapay',
          },
          idempotencyKey: 'delivery:create:send_single_attempt_001',
          retryOnConfirmedNotFound: true,
        }),
    );

    expect(res).toEqual({
      record: committed,
      recovered: true,
      postAttempts: 1,
      getProbes: 1,
    });
    // Strictly 1 POST followed immediately by 1 GET (never retried 4x internally by AlgaPayClient).
    expect(calls).toEqual([
      { method: 'POST', url: 'https://sandbox.algapay.test/v1/payment-requests/pr_remote_001/deliveries' },
      { method: 'GET', url: 'https://sandbox.algapay.test/v1/deliveries/send_single_attempt_001' },
    ]);
  });

  it('registers S8 delivery command handlers, event handlers, and snapshot reconciler on the default sync registry', () => {
    const registry = getAlgaPaySyncHandlerRegistry();
    expect(registry.getCommandHandler(ALGAPAY_OPERATION_DELIVERY_CREATE)).toBeDefined();
    expect(registry.getCommandHandler(ALGAPAY_OPERATION_DELIVERY_STATUS_UPDATE)).toBeDefined();
    expect(registry.resolveEventHandler('delivery.sent')).toBeDefined();
    expect(registry.resolveEventHandler('delivery.delivered')).toBeDefined();
    expect(registry.resolveEventHandler('delivery.bounced')).toBeDefined();
    expect(registry.resolveEventHandler('delivery.delayed')).toBeDefined();
    expect(
      registry.listSnapshotReconcilers().some((entry) => entry.name === 'delivery_status'),
    ).toBe(true);

    // Explicit registration on a fresh registry also works cleanly
    const fresh = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayDeliveryHandlers(fresh);
    expect(fresh.getCommandHandler(ALGAPAY_OPERATION_DELIVERY_CREATE)).toBeDefined();
    expect(createAlgaPayDeliveryCreateHandler().operation).toBe(ALGAPAY_OPERATION_DELIVERY_CREATE);
    expect(createAlgaPayDeliveryStatusUpdateHandler().operation).toBe(
      ALGAPAY_OPERATION_DELIVERY_STATUS_UPDATE,
    );
  });
});
