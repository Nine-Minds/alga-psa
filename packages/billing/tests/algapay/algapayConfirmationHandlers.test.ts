import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  AlgaPayConflictError,
  type AlgaPayCompleteSnapshot,
  type AlgaPayEventEnvelope,
  type ConfirmationResponse,
  type Payment,
  type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import type {
  AlgapayAttemptReservationRow,
  AlgapayBillingProfileAuthorizationRow,
  AlgapayCommandOutboxRow,
  AlgapayConnectionRow,
  AlgapayInvoiceDelegationRow,
} from '@alga-psa/db';
import {
  ALGAPAY_OPERATION_CONFIRMATION_APPROVE,
  ALGAPAY_OPERATION_CONFIRMATION_DEFER,
  ALGAPAY_OPERATION_CONFIRMATION_RECONCILE,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
  applyAlgaPayReservationEventUpdate,
  buildAlgaPayConfirmationApproveIdempotencyKey,
  buildAlgaPayConfirmationDeferIdempotencyKey,
  createAlgaPayAttemptReservationSnapshotReconciler,
  createAlgaPayConfirmationApproveHandler,
  createAlgaPayConfirmationDeferHandler,
  createAlgaPayConfirmationReconcileHandler,
  createAlgaPayConfirmationRequestedEventHandler,
  createAlgaPaySyncHandlerRegistry,
  evaluateAlgaPayConfirmationPreconditions,
  getAlgaPaySyncHandlerRegistry,
  registerAlgaPayConfirmationHandlers,
  type AlgaPayCommandHandlerContext,
  type AlgaPayLiveInvoiceState,
  type AlgaPaySyncStore,
  type AlgaPaySyncTx,
} from '../../src/services/algapay';
import type { InvoiceCollectionOwnerResolution } from '../../src/services/invoiceCollectionOwner';

const TENANT = '11111111-1111-4111-8111-111111111111';
const CONN_ID = '22222222-2222-4222-8222-222222222222';
const DEL_ID = '33333333-3333-4333-8333-333333333333';
const INV_ID = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2027-01-10T12:00:00.000Z');
const FUTURE_AUTHORITY = new Date('2027-01-11T12:00:00.000Z');
const FUTURE_DEADLINE = '2027-01-10T12:15:00.000Z';

function makeConnection(overrides: Partial<AlgapayConnectionRow> = {}): AlgapayConnectionRow {
  return {
    tenant: TENANT,
    connection_id: CONN_ID,
    installation_ref: 'inst_unit',
    tenant_ref: 'ten_unit',
    status: 'ready',
    health: 'healthy',
    terms_ref: 'terms_v1',
    grants: {
      granted: [
        'confirmations:write',
        'payment_requests:read',
        'payment_requests:write',
        'payments:read',
        'events:read',
        'snapshot:read',
      ],
    },
    capabilities: {
      enabled: {
        ach_debit: true,
        card: true,
        autopay: true,
        delegated_delivery: true,
        pdf_transfer: false,
        refunds: true,
      },
      sync: { repair_required: false },
    },
    last_sync_at: NOW,
    revoked_at: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeDelegation(
  overrides: Partial<AlgapayInvoiceDelegationRow> = {},
): AlgapayInvoiceDelegationRow {
  return {
    tenant: TENANT,
    connection_id: CONN_ID,
    delegation_id: DEL_ID,
    invoice_id: INV_ID,
    mapping_id: '55555555-5555-4555-8555-555555555555',
    merchant_ref: 'merch_1',
    provider: 'algapay',
    revision: 2,
    state: 'open',
    remote_request_id: 'pr_100',
    hosted_url: 'https://pay.algapay.test/r/tok_1',
    authority_expires_at: FUTURE_AUTHORITY,
    writer_generation: 1,
    effective_amount_minor: 125_000,
    pending_amount_minor: null,
    coordination_state: {},
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeLiveInvoice(
  overrides: Partial<AlgaPayLiveInvoiceState> = {},
): AlgaPayLiveInvoiceState {
  return {
    invoice_id: INV_ID,
    status: 'sent',
    finalized_at: '2027-01-01T00:00:00.000Z',
    invoice_type: 'standard',
    currency_code: 'EUR',
    total_amount: 125_000,
    credit_applied: 0,
    total_paid: 0,
    balance_due: 125_000,
    ...overrides,
  };
}

function makeRemoteRequest(overrides: Partial<PaymentRequest> = {}): PaymentRequest {
  return {
    request_id: 'pr_100',
    external_reference: 'ext_inv_1',
    customer_reference: 'cust_1',
    display_reference: 'INV-100',
    revision: 2,
    state: 'open',
    amount: 125_000,
    amount_paid: 0,
    amount_remaining: 125_000,
    currency: 'EUR',
    due_date: '2027-01-31',
    time_zone: 'UTC',
    allowed_methods: ['ach_debit', 'card'],
    collection: {
      mode: 'automatic',
      authority_until: FUTURE_AUTHORITY.toISOString(),
    },
    authorization_reference: 'authz_1',
    delivery: {
      original: 'psa',
      reminders: 'algapay',
      receipts: 'algapay',
    },
    delivery_status: {
      original: 'sent',
      last_send_reference: null,
      last_sent_at: null,
    },
    hosted_url: 'https://pay.algapay.test/r/tok_1',
    active_attempt_id: null,
    created_at: '2027-01-01T00:00:00.000Z',
    updated_at: NOW.toISOString(),
    withdrawn_at: null,
    ...overrides,
  };
}

function makePayment(overrides: Partial<Payment> = {}): Payment {
  return {
    payment_id: 'pay_1',
    transaction_id: 'txn_1',
    allocation_id: 'alloc_1',
    request_id: 'pr_100',
    external_reference: 'ext_inv_1',
    customer_reference: 'cust_1',
    revision: 2,
    status: 'succeeded',
    method: 'ach_debit',
    amount: 125_000,
    fee_amount: 100,
    net_amount: 124_900,
    currency: 'EUR',
    attempt_id: 'att_1',
    original_transaction_id: null,
    failure_code: null,
    failure_message: null,
    return_code: null,
    return_reason: null,
    created_at: NOW.toISOString(),
    settled_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    ...overrides,
  };
}

function makeConfirmationEvent(
  payloadOverrides: Record<string, unknown> = {},
  eventId = 'evt_conf_1',
): AlgaPayEventEnvelope {
  return {
    event_id: eventId,
    sequence: 10,
    schema_version: '1.0',
    occurred_at: NOW.toISOString(),
    type: 'collection.confirmation_requested',
    external_reference: 'ext_inv_1',
    request_id: 'pr_100',
    revision: 2,
    payload: {
      attempt_id: 'att_1',
      request_id: 'pr_100',
      external_reference: 'ext_inv_1',
      revision: 2,
      amount: 125_000,
      currency: 'EUR',
      deadline: FUTURE_DEADLINE,
      authorization_reference: 'authz_1',
      ...payloadOverrides,
    },
  };
}

function createHarness(opts: {
  connection?: AlgapayConnectionRow | null;
  delegation?: AlgapayInvoiceDelegationRow | null;
  liveInvoice?: AlgaPayLiveInvoiceState | null;
  ownerResolution?: InvoiceCollectionOwnerResolution;
  reservations?: AlgapayAttemptReservationRow[];
  commands?: AlgapayCommandOutboxRow[];
  now?: () => Date;
} = {}) {
  const clock = opts.now ?? (() => NOW);
  let connection = opts.connection === undefined ? makeConnection() : opts.connection;
  const delegation = opts.delegation === undefined ? makeDelegation() : opts.delegation;
  let liveInvoice = opts.liveInvoice === undefined ? makeLiveInvoice() : opts.liveInvoice;
  let ownerResolution: InvoiceCollectionOwnerResolution = opts.ownerResolution ?? {
    owner: 'algapay',
    reason: 'delegated',
  };
  const reservations: AlgapayAttemptReservationRow[] = [...(opts.reservations ?? [])];
  const commands: AlgapayCommandOutboxRow[] = [...(opts.commands ?? [])];

  const tx: AlgaPaySyncTx = {
    findById: vi.fn(async (_t, cid) => (connection && connection.connection_id === cid ? connection : null)),
    update: vi.fn(async (_t, _cid, patch) => {
      connection = { ...connection!, ...patch, updated_at: clock() };
      return connection;
    }),
    findDelegationById: vi.fn(async (_t, did) =>
      delegation && delegation.delegation_id === did ? delegation : null,
    ),
    findDelegationByRemoteRequestId: vi.fn(async (_t, cid, rid) =>
      delegation && delegation.connection_id === cid && delegation.remote_request_id === rid
        ? delegation
        : null,
    ),
    listDelegationsByConnection: vi.fn(async () => (delegation ? [delegation] : [])),
    getLiveInvoiceState: vi.fn(async (_t, invoiceId) =>
      liveInvoice && liveInvoice.invoice_id === invoiceId ? liveInvoice : null,
    ),
    resolveExclusiveCollectionOwner: vi.fn(async () => ownerResolution),
    findAttemptReservationByAttemptRef: vi.fn(async (_t, cid, ref) =>
      reservations.find((r) => r.connection_id === cid && r.attempt_ref === ref) ?? null,
    ),
    listActiveAttemptReservationsByDelegation: vi.fn(async (_t, cid, did) =>
      reservations.filter(
        (r) =>
          r.connection_id === cid &&
          r.delegation_id === did &&
          (r.status === 'reserved' || r.status === 'confirmed'),
      ),
    ),
    listActiveAttemptReservationsByConnection: vi.fn(async (_t, cid) =>
      reservations.filter(
        (r) => r.connection_id === cid && (r.status === 'reserved' || r.status === 'confirmed'),
      ),
    ),
    insertAttemptReservation: vi.fn(async (t, values) => {
      const dup = reservations.find(
        (r) => r.connection_id === values.connection_id && r.attempt_ref === values.attempt_ref,
      );
      if (dup) return { reservation: dup, created: false as const, conflictReason: 'duplicate_attempt' as const };
      const active = reservations.find(
        (r) =>
          r.connection_id === values.connection_id &&
          r.delegation_id === values.delegation_id &&
          (r.status === 'reserved' || r.status === 'confirmed'),
      );
      if (active) {
        return {
          reservation: active,
          created: false as const,
          conflictReason: 'active_reservation_exists' as const,
        };
      }
      const row: AlgapayAttemptReservationRow = {
        tenant: t,
        connection_id: values.connection_id,
        reservation_id: randomUUID(),
        delegation_id: values.delegation_id,
        attempt_ref: values.attempt_ref,
        revision: values.revision,
        amount_minor: values.amount_minor,
        currency_code: values.currency_code.toUpperCase(),
        status: values.status ?? 'reserved',
        expires_at: values.expires_at,
        resolved_at: values.resolved_at ?? null,
        created_at: clock(),
        updated_at: clock(),
      };
      reservations.push(row);
      return { reservation: row, created: true as const, conflictReason: null };
    }),
    updateAttemptReservationStatus: vi.fn(async (_t, cid, rid, patch) => {
      const idx = reservations.findIndex((r) => r.connection_id === cid && r.reservation_id === rid);
      if (idx < 0) throw new Error('reservation not found');
      const isTerminal =
        patch.status === 'resolved' || patch.status === 'released' || patch.status === 'expired';
      const next: AlgapayAttemptReservationRow = {
        ...reservations[idx],
        status: patch.status,
        resolved_at:
          patch.resolved_at !== undefined
            ? patch.resolved_at
            : isTerminal
              ? clock()
              : reservations[idx].resolved_at,
        updated_at: clock(),
      };
      reservations[idx] = next;
      return next;
    }),
    findCommandByIdempotencyKey: vi.fn(async (_t, cid, key) =>
      commands.find((c) => c.connection_id === cid && c.idempotency_key === key) ?? null,
    ),
    listCommandsByConnection: vi.fn(async (_t, cid, filter) =>
      commands.filter(
        (c) =>
          c.connection_id === cid &&
          (!filter?.statuses || filter.statuses.includes(c.status)),
      ),
    ),
    insertCommand: vi.fn(async (t, input) => {
      const existing = commands.find(
        (c) => c.connection_id === input.connectionId && c.idempotency_key === input.idempotencyKey,
      );
      if (existing) return { command: existing, created: false };
      const row: AlgapayCommandOutboxRow = {
        tenant: t,
        connection_id: input.connectionId,
        command_id: randomUUID(),
        delegation_id: input.delegationId ?? null,
        operation: input.operation,
        idempotency_key: input.idempotencyKey,
        payload: structuredClone(input.payload),
        status: 'pending',
        attempt_count: 0,
        next_attempt_at: input.nextAttemptAt ?? clock(),
        last_error_code: null,
        completed_at: null,
        created_at: clock(),
        updated_at: clock(),
      };
      commands.push(row);
      return { command: row, created: true };
    }),
  } as unknown as AlgaPaySyncTx;

  const store: AlgaPaySyncStore = {
    ...tx,
    connectionTransaction: vi.fn(async (_t, _cid, fn) => fn(tx)),
  } as unknown as AlgaPaySyncStore;

  return {
    tx,
    store,
    reservations,
    commands,
    getConnection: () => connection,
    setConnection: (next: AlgapayConnectionRow | null) => {
      connection = next;
    },
    setLiveInvoice: (next: AlgaPayLiveInvoiceState | null) => {
      liveInvoice = next;
    },
    setOwnerResolution: (next: InvoiceCollectionOwnerResolution) => {
      ownerResolution = next;
    },
  };
}

describe('AlgaPay Slice S10 — automatic debit confirmation & reservation handlers', () => {
  it('auto-registers confirmation event, command handlers, and snapshot reconciler on the default registry', () => {
    const registry = getAlgaPaySyncHandlerRegistry();
    expect(registry.resolveEventHandler('collection.confirmation_requested')).toBeDefined();
    expect(registry.getCommandHandler(ALGAPAY_OPERATION_CONFIRMATION_APPROVE)).toBeDefined();
    expect(registry.getCommandHandler(ALGAPAY_OPERATION_CONFIRMATION_DEFER)).toBeDefined();
    expect(registry.getCommandHandler(ALGAPAY_OPERATION_CONFIRMATION_RECONCILE)).toBeDefined();
    expect(
      registry.listSnapshotReconcilers().some((r) => r.name === 'attempt_reservations'),
    ).toBe(true);
    // Confirmation handlers themselves keep payment.* slots free for S11's money-posting handlers.
    const isolated = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayConfirmationHandlers(isolated);
    expect(isolated.resolveEventHandler('payment.succeeded')).toBeUndefined();
    expect(isolated.resolveEventHandler('payment.failed')).toBeUndefined();
  });

  describe('evaluateAlgaPayConfirmationPreconditions', () => {
    const baseInput = () => ({
      now: NOW,
      request: {
        request_id: 'pr_100',
        external_reference: 'ext_inv_1',
        revision: 2,
        amount: 125_000,
        currency: 'EUR',
        deadline: FUTURE_DEADLINE,
      },
      connection: makeConnection(),
      delegation: makeDelegation(),
      expectedExternalReference: 'ext_inv_1',
      liveInvoice: makeLiveInvoice(),
      ownerResolution: { owner: 'algapay' as const, reason: 'delegated' as const },
      activeReservations: [],
      openCommands: [],
    });

    it('approves when all 9 preconditions hold (non-USD currency supported generically)', () => {
      expect(evaluateAlgaPayConfirmationPreconditions(baseInput())).toEqual({
        decision: 'approve',
      });
    });

    it('confirms the exact verified remainder of a finalized online prepayment', () => {
      const input = baseInput();
      input.liveInvoice = makeLiveInvoice({
        invoice_type: 'prepayment',
        payment_method: 'ach_debit',
        total_amount: 150_000,
        credit_applied: 5_000,
        total_paid: 20_000,
        balance_due: 125_000,
      });
      expect(evaluateAlgaPayConfirmationPreconditions(input)).toEqual({ decision: 'approve' });
      input.liveInvoice.payment_method = 'bank_transfer';
      expect(evaluateAlgaPayConfirmationPreconditions(input)).toMatchObject({
        decision: 'defer', reason: 'invoice_not_collectible',
      });
    });

    it.each([
      ['offline connection', (i: ReturnType<typeof baseInput>) => { i.connection = makeConnection({ status: 'offline' }); }, 'connection_not_usable'],
      ['restricted connection', (i: ReturnType<typeof baseInput>) => { i.connection = makeConnection({ status: 'restricted' }); }, 'connection_not_usable'],
      ['revoked connection', (i: ReturnType<typeof baseInput>) => { i.connection = makeConnection({ revoked_at: NOW }); }, 'connection_not_usable'],
      ['writer_fenced connection', (i: ReturnType<typeof baseInput>) => { i.connection = makeConnection({ capabilities: { ...makeConnection().capabilities, writer_fenced: { reason: 'stale_writer_generation', detected_at: NOW.toISOString(), local_writer_generation: 1 } } }); }, 'connection_not_usable'],
      ['repair_required connection', (i: ReturnType<typeof baseInput>) => { i.connection = makeConnection({ capabilities: { ...makeConnection().capabilities, sync: { repair_required: true } } }); }, 'connection_repair_required'],
      ['missing confirmations:write grant', (i: ReturnType<typeof baseInput>) => { i.connection = makeConnection({ grants: { granted: ['events:read'] } }); }, 'missing_confirmations_grant'],
      ['autopay capability disabled', (i: ReturnType<typeof baseInput>) => { i.connection = makeConnection({ capabilities: { ...makeConnection().capabilities, enabled: { ...makeConnection().capabilities.enabled, autopay: false } } }); }, 'autopay_capability_disabled'],
      ['unknown delegation', (i: ReturnType<typeof baseInput>) => { i.delegation = null; }, 'unknown_delegation'],
      ['external_reference mismatch', (i: ReturnType<typeof baseInput>) => { i.expectedExternalReference = 'ext_other'; }, 'external_reference_mismatch'],
      ['paid delegation', (i: ReturnType<typeof baseInput>) => { i.delegation = makeDelegation({ state: 'paid' }); }, 'delegation_terminal_or_expired'],
      ['expired authority', (i: ReturnType<typeof baseInput>) => { i.delegation = makeDelegation({ authority_expires_at: new Date(NOW.getTime() - 1000) }); }, 'authority_expired'],
      ['stale revision', (i: ReturnType<typeof baseInput>) => { i.request.revision = 1; }, 'stale_revision'],
      ['elapsed deadline', (i: ReturnType<typeof baseInput>) => { i.request.deadline = new Date(NOW.getTime() - 1000).toISOString(); }, 'confirmation_deadline_elapsed'],
      ['direct provider owner', (i: ReturnType<typeof baseInput>) => { i.ownerResolution = { owner: 'direct', reason: 'pinned-direct' }; }, 'direct_provider_owner'],
      ['ownership lookup error (fail closed)', (i: ReturnType<typeof baseInput>) => { i.ownerResolution = { owner: 'none', reason: 'provider-error' }; }, 'ownership_lookup_unavailable'],
      ['voided invoice', (i: ReturnType<typeof baseInput>) => { i.liveInvoice = makeLiveInvoice({ status: 'void' }); }, 'invoice_not_collectible'],
      ['paid invoice', (i: ReturnType<typeof baseInput>) => { i.liveInvoice = makeLiveInvoice({ status: 'paid' }); }, 'invoice_not_collectible'],
      ['credit note', (i: ReturnType<typeof baseInput>) => { i.liveInvoice = makeLiveInvoice({ invoice_type: 'credit_note' }); }, 'invoice_not_collectible'],
      ['currency mismatch', (i: ReturnType<typeof baseInput>) => { i.liveInvoice = makeLiveInvoice({ currency_code: 'USD' }); }, 'currency_mismatch'],
      ['balance mismatch', (i: ReturnType<typeof baseInput>) => { i.liveInvoice = makeLiveInvoice({ balance_due: 100_000 }); }, 'balance_mismatch'],
      ['zero balance due', (i: ReturnType<typeof baseInput>) => { i.liveInvoice = makeLiveInvoice({ balance_due: 0 }); }, 'balance_mismatch'],
      ['collection_pending delegation', (i: ReturnType<typeof baseInput>) => { i.delegation = makeDelegation({ state: 'collection_pending' }); }, 'payment_pending'],
      ['competing pending payment', (i: ReturnType<typeof baseInput>) => { i.delegation = makeDelegation({ coordination_state: { pending_payment: { payment_id: 'pay_other', transaction_id: 'txn_other', amount_minor: 125_000, currency: 'EUR', method: 'ach_debit', started_at: NOW.toISOString() } } }); }, 'payment_pending'],
      ['reconciliation_required', (i: ReturnType<typeof baseInput>) => { i.delegation = makeDelegation({ coordination_state: { reconciliation_required: true } }); }, 'pending_local_changes'],
      ['unresolved outside settlement mismatch', (i: ReturnType<typeof baseInput>) => { i.delegation = makeDelegation({ coordination_state: { outside_settlement_mismatches: [{ code: 'outside_payment', amount_minor: 5000, local_balance_after_minor: 120_000, detected_at: NOW.toISOString() }] } }); }, 'pending_local_changes'],
      ['pending amend command', (i: ReturnType<typeof baseInput>) => { i.openCommands = [{ command_id: 'cmd_a', delegation_id: DEL_ID, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND, status: 'pending' }]; }, 'pending_local_changes'],
      ['pending withdraw command', (i: ReturnType<typeof baseInput>) => { i.openCommands = [{ command_id: 'cmd_w', delegation_id: DEL_ID, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW, status: 'in_flight' }]; }, 'pending_local_changes'],
      ['competing active reservation', (i: ReturnType<typeof baseInput>) => { i.activeReservations = [{ reservation_id: 'res_other', status: 'reserved' }]; }, 'active_attempt_reservation'],
    ])('defers on %s -> %s', (_label, mutate, expectedReason) => {
      const input = baseInput();
      mutate(input);
      const res = evaluateAlgaPayConfirmationPreconditions(input);
      expect(res.decision).toBe('defer');
      if (res.decision === 'defer') {
        expect(res.reason).toBe(expectedReason);
      }
    });
  });

  describe('collection.confirmation_requested event handler', () => {
    it('quarantines malformed payloads cleanly without creating reservations or commands', async () => {
      const h = createHarness();
      const handler = createAlgaPayConfirmationRequestedEventHandler();
      const outcome = await handler({
        tenant: TENANT,
        connectionId: CONN_ID,
        event: {
          ...makeConfirmationEvent(),
          payload: { attempt_id: '' },
        },
        tx: h.tx,
        clock: () => NOW,
      });
      expect(outcome).toMatchObject({
        status: 'quarantined',
        discrepancyCode: 'malformed_confirmation_request',
      });
      expect(h.reservations).toHaveLength(0);
      expect(h.commands).toHaveLength(0);
    });

    it('creates a single-use reservation and enqueues confirmation.approve when valid', async () => {
      const h = createHarness();
      const handler = createAlgaPayConfirmationRequestedEventHandler();
      const outcome = await handler({
        tenant: TENANT,
        connectionId: CONN_ID,
        event: makeConfirmationEvent(),
        tx: h.tx,
        clock: () => NOW,
        externalReferenceResolver: () => 'ext_inv_1',
      });

      expect(outcome).toEqual({ status: 'applied' });
      expect(h.reservations).toHaveLength(1);
      expect(h.reservations[0]).toMatchObject({
        attempt_ref: 'att_1',
        status: 'reserved',
        amount_minor: 125_000,
        currency_code: 'EUR',
        revision: 2,
      });
      expect(h.commands).toHaveLength(1);
      expect(h.commands[0]).toMatchObject({
        operation: ALGAPAY_OPERATION_CONFIRMATION_APPROVE,
        idempotency_key: buildAlgaPayConfirmationApproveIdempotencyKey(DEL_ID, 'att_1'),
      });
    });

    it('rejects replayed attempt_id even after prior reservation is resolved or prior attempt was deferred', async () => {
      const h = createHarness();
      const handler = createAlgaPayConfirmationRequestedEventHandler();

      // First: valid attempt -> reserves + enqueues approve
      await handler({
        tenant: TENANT,
        connectionId: CONN_ID,
        event: makeConfirmationEvent({ attempt_id: 'att_replay' }, 'evt_1'),
        tx: h.tx,
        clock: () => NOW,
      });
      h.reservations[0].status = 'resolved';
      h.reservations[0].resolved_at = NOW;

      // Replay with new event_id after terminal status -> ignored, never double-reserved or approved
      const replayOutcome = await handler({
        tenant: TENANT,
        connectionId: CONN_ID,
        event: makeConfirmationEvent({ attempt_id: 'att_replay' }, 'evt_2'),
        tx: h.tx,
        clock: () => NOW,
      });
      expect(replayOutcome).toEqual({ status: 'ignored' });
      expect(h.reservations).toHaveLength(1);
      expect(h.commands).toHaveLength(1);

      // Deferred attempt replay: first deferred due to balance mismatch, then balance restored, then replayed
      h.setLiveInvoice(makeLiveInvoice({ balance_due: 50_000 }));
      const deferOutcome = await handler({
        tenant: TENANT,
        connectionId: CONN_ID,
        event: makeConfirmationEvent({ attempt_id: 'att_deferred_once' }, 'evt_3'),
        tx: h.tx,
        clock: () => NOW,
      });
      expect(deferOutcome).toEqual({ status: 'applied' });
      expect(h.reservations).toHaveLength(1); // no reservation inserted for deferred attempt

      h.setLiveInvoice(makeLiveInvoice({ balance_due: 125_000 }));
      const deferReplayOutcome = await handler({
        tenant: TENANT,
        connectionId: CONN_ID,
        event: makeConfirmationEvent({ attempt_id: 'att_deferred_once' }, 'evt_4'),
        tx: h.tx,
        clock: () => NOW,
      });
      expect(deferReplayOutcome).toEqual({ status: 'ignored' });
      expect(h.reservations).toHaveLength(1);
      expect(h.commands.filter((c) => c.operation === ALGAPAY_OPERATION_CONFIRMATION_APPROVE)).toHaveLength(1);
    });

    it('defers without reserving and enqueues read_status on state drift', async () => {
      const h = createHarness({ liveInvoice: makeLiveInvoice({ balance_due: 90_000 }) });
      const handler = createAlgaPayConfirmationRequestedEventHandler();
      const outcome = await handler({
        tenant: TENANT,
        connectionId: CONN_ID,
        event: makeConfirmationEvent(),
        tx: h.tx,
        clock: () => NOW,
      });

      expect(outcome).toEqual({ status: 'applied' });
      expect(h.reservations).toHaveLength(0);
      expect(h.commands.map((c) => c.operation)).toEqual([
        ALGAPAY_OPERATION_CONFIRMATION_DEFER,
        ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
      ]);
      expect(h.commands[0].idempotency_key).toBe(
        buildAlgaPayConfirmationDeferIdempotencyKey(DEL_ID, 'att_1'),
      );
    });

    it('T023: defers a confirmation without reserving when a competing payment is already in flight', async () => {
      const h = createHarness({
        delegation: makeDelegation({
          coordination_state: {
            pending_payment: {
              payment_id: 'pay_other',
              transaction_id: 'txn_other',
              amount_minor: 125_000,
              currency: 'EUR',
              method: 'ach_debit',
              started_at: NOW.toISOString(),
            },
          },
        }),
      });
      const handler = createAlgaPayConfirmationRequestedEventHandler();
      const outcome = await handler({
        tenant: TENANT,
        connectionId: CONN_ID,
        event: makeConfirmationEvent(),
        tx: h.tx,
        clock: () => NOW,
      });

      expect(outcome).toEqual({ status: 'applied' });
      expect(h.reservations).toHaveLength(0);
      expect(h.commands.map((c) => c.operation)).toEqual([
        ALGAPAY_OPERATION_CONFIRMATION_DEFER,
        ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
      ]);
      expect(h.commands[0].payload).toMatchObject({ reason: 'payment_pending' });
    });

    it('resolves default billing profile for null-profile invoices and approves matching default-profile authorization', async () => {
      const defaultProfileId = '66666666-6666-4666-8666-666666666666';
      const clientId = '77777777-7777-4777-8777-777777777777';
      const authz: AlgapayBillingProfileAuthorizationRow = {
        tenant: TENANT,
        connection_id: CONN_ID,
        billing_profile_id: defaultProfileId,
        client_id: clientId,
        customer_reference: 'cus_default_1',
        authorization_reference: 'authz_default_profile_1',
        method: 'ach_debit',
        masked_label: 'Checking ••••1234',
        consent_status: 'active',
        max_amount_minor: 200_000,
        currency_code: 'EUR',
        schedule_timing: 'finalization',
        advance_notice_days: 0,
        next_attempt_at: NOW,
        authorized_at: new Date('2027-01-01T00:00:00.000Z'),
        revoked_at: null,
        revoked_reason: null,
        revoked_by_user_id: null,
        created_at: NOW,
        updated_at: NOW,
      };

      const h = createHarness({
        liveInvoice: makeLiveInvoice({
          client_id: clientId,
          billing_profile_id: null,
        }),
      });
      h.tx.findDefaultBillingProfileId = vi.fn(async (_t, cid) =>
        cid === clientId ? defaultProfileId : null,
      );
      h.tx.findProfileAuthorizationByProfileId = vi.fn(async (_t, _cid, bpId) =>
        bpId === defaultProfileId ? authz : null,
      );
      h.tx.findProfileAuthorizationByReference = vi.fn(async (_t, _cid, ref) =>
        ref === authz.authorization_reference ? authz : null,
      );

      const handler = createAlgaPayConfirmationRequestedEventHandler();
      const outcome = await handler({
        tenant: TENANT,
        connectionId: CONN_ID,
        event: makeConfirmationEvent({ authorization_reference: authz.authorization_reference }),
        tx: h.tx,
        clock: () => NOW,
      });

      expect(outcome).toEqual({ status: 'applied' });
      expect(h.reservations).toHaveLength(1);
      expect(h.commands).toHaveLength(1);
      expect(h.commands[0].operation).toBe(ALGAPAY_OPERATION_CONFIRMATION_APPROVE);
    });

    it('defers with authorization_mismatch and records discrepancy when authorization_reference belongs to another client, another billing profile, or invoice lacks an effective profile', async () => {
      const clientA = '77777777-7777-4777-8777-777777777777';
      const clientB = '88888888-8888-4888-8888-888888888888';
      const profileA = '66666666-6666-4666-8666-666666666666';
      const profileB = '99999999-9999-4999-8999-999999999999';

      const baseAuthz: AlgapayBillingProfileAuthorizationRow = {
        tenant: TENANT,
        connection_id: CONN_ID,
        billing_profile_id: profileB,
        client_id: clientB,
        customer_reference: 'cus_b',
        authorization_reference: 'authz_other_client',
        method: 'ach_debit',
        masked_label: 'Checking ••••9999',
        consent_status: 'active',
        max_amount_minor: null,
        currency_code: 'EUR',
        schedule_timing: 'finalization',
        advance_notice_days: 0,
        next_attempt_at: NOW,
        authorized_at: new Date('2027-01-01T00:00:00.000Z'),
        revoked_at: null,
        revoked_reason: null,
        revoked_by_user_id: null,
        created_at: NOW,
        updated_at: NOW,
      };

      const cases: Array<{
        label: string;
        liveInvoice: AlgaPayLiveInvoiceState;
        authzByProfile: AlgapayBillingProfileAuthorizationRow | null;
        authzByRef: AlgapayBillingProfileAuthorizationRow | null;
      }> = [
        {
          label: 'different client matched by reference',
          liveInvoice: makeLiveInvoice({ client_id: clientA, billing_profile_id: profileA }),
          authzByProfile: null,
          authzByRef: baseAuthz,
        },
        {
          label: 'different billing profile same client matched by reference',
          liveInvoice: makeLiveInvoice({ client_id: clientA, billing_profile_id: profileA }),
          authzByProfile: null,
          authzByRef: { ...baseAuthz, client_id: clientA, billing_profile_id: profileB },
        },
        {
          label: 'null billing profile with no default profile matched by reference',
          liveInvoice: makeLiveInvoice({ client_id: clientA, billing_profile_id: null }),
          authzByProfile: null,
          authzByRef: { ...baseAuthz, client_id: clientA, billing_profile_id: profileB },
        },
      ];

      const handler = createAlgaPayConfirmationRequestedEventHandler();
      for (const tc of cases) {
        const h = createHarness({ liveInvoice: tc.liveInvoice });
        h.tx.findDefaultBillingProfileId = vi.fn(async () => null);
        h.tx.findProfileAuthorizationByProfileId = vi.fn(async () => tc.authzByProfile);
        h.tx.findProfileAuthorizationByReference = vi.fn(async () => tc.authzByRef);

        const outcome = await handler({
          tenant: TENANT,
          connectionId: CONN_ID,
          event: makeConfirmationEvent({ authorization_reference: 'authz_other_client' }),
          tx: h.tx,
          clock: () => NOW,
        });

        expect(outcome, tc.label).toEqual({ status: 'applied' });
        expect(h.reservations, tc.label).toHaveLength(0);
        expect(h.commands, tc.label).toHaveLength(1);
        expect(h.commands[0], tc.label).toMatchObject({
          operation: ALGAPAY_OPERATION_CONFIRMATION_DEFER,
          payload: expect.objectContaining({ reason: 'authorization_mismatch' }),
        });
        expect(
          h.getConnection()?.capabilities?.sync?.discrepancies?.some(
            (d) => d.code === 'confirmation_deferred_authorization_mismatch',
          ),
          tc.label,
        ).toBe(true);
      }
    });

    it('does not bypass profile authorization checks when authorization_reference is authz_default', async () => {
      const clientId = '77777777-7777-4777-8777-777777777777';
      const profileId = '66666666-6666-4666-8666-666666666666';

      const h = createHarness({
        liveInvoice: makeLiveInvoice({
          client_id: clientId,
          billing_profile_id: profileId,
        }),
      });
      h.tx.findProfileAuthorizationByProfileId = vi.fn(async () => null);
      h.tx.findProfileAuthorizationByReference = vi.fn(async () => null);

      const handler = createAlgaPayConfirmationRequestedEventHandler();
      const outcome = await handler({
        tenant: TENANT,
        connectionId: CONN_ID,
        event: makeConfirmationEvent({ authorization_reference: 'authz_default' }),
        tx: h.tx,
        clock: () => NOW,
      });

      expect(outcome).toEqual({ status: 'applied' });
      expect(h.reservations).toHaveLength(0);
      expect(h.commands).toHaveLength(1);
      expect(h.commands[0]).toMatchObject({
        operation: ALGAPAY_OPERATION_CONFIRMATION_DEFER,
        payload: expect.objectContaining({ reason: 'authorization_not_found' }),
      });

      // Verify TOCTOU in confirmation.approve also refuses authz_default without an authorization row.
      const res: AlgapayAttemptReservationRow = {
        tenant: TENANT,
        connection_id: CONN_ID,
        reservation_id: 'res_authz_default',
        delegation_id: DEL_ID,
        attempt_ref: 'att_authz_default',
        revision: 2,
        amount_minor: 125_000,
        currency_code: 'EUR',
        status: 'reserved',
        expires_at: new Date(FUTURE_DEADLINE),
        resolved_at: null,
        created_at: NOW,
        updated_at: NOW,
      };
      const h2 = createHarness({
        reservations: [res],
        liveInvoice: makeLiveInvoice({
          client_id: clientId,
          billing_profile_id: profileId,
        }),
      });
      h2.tx.findProfileAuthorizationByProfileId = vi.fn(async () => null);
      h2.tx.findProfileAuthorizationByReference = vi.fn(async () => null);

      const submitConfirmation = vi.fn();
      const approveHandler = createAlgaPayConfirmationApproveHandler();
      const approveResult = await approveHandler.execute({
        tenant: TENANT,
        connectionId: CONN_ID,
        command: {
          tenant: TENANT,
          connection_id: CONN_ID,
          command_id: 'cmd_approve_authz_default',
          delegation_id: DEL_ID,
          operation: ALGAPAY_OPERATION_CONFIRMATION_APPROVE,
          idempotency_key: buildAlgaPayConfirmationApproveIdempotencyKey(DEL_ID, 'att_authz_default'),
          payload: {
            version: 1,
            reservation_id: res.reservation_id,
            invoice_id: INV_ID,
            attempt_id: 'att_authz_default',
            request_id: 'pr_100',
            amount: 125_000,
            currency: 'EUR',
            revision: 2,
            deadline: FUTURE_DEADLINE,
            authorization_reference: 'authz_default',
          },
          status: 'in_flight',
          attempt_count: 0,
          next_attempt_at: NOW,
          last_error_code: null,
          completed_at: null,
          created_at: NOW,
          updated_at: NOW,
        },
        client: { submitConfirmation },
        route: { writerGeneration: 1, delegation: makeDelegation() },
        store: h2.store,
        clock: () => NOW,
      } as unknown as AlgaPayCommandHandlerContext);

      expect(approveResult).toEqual({ outcome: 'cancelled', errorCode: 'authorization_not_found' });
      expect(submitConfirmation).not.toHaveBeenCalled();
    });
  });

  describe('confirmation.approve outbound command handler', () => {
    function makeApproveCommand(
      reservationId: string,
      attemptCount = 0,
    ): AlgapayCommandOutboxRow {
      return {
        tenant: TENANT,
        connection_id: CONN_ID,
        command_id: 'cmd_approve_1',
        delegation_id: DEL_ID,
        operation: ALGAPAY_OPERATION_CONFIRMATION_APPROVE,
        idempotency_key: buildAlgaPayConfirmationApproveIdempotencyKey(DEL_ID, 'att_1'),
        payload: {
          version: 1,
          reservation_id: reservationId,
          invoice_id: INV_ID,
          attempt_id: 'att_1',
          request_id: 'pr_100',
          amount: 125_000,
          currency: 'EUR',
          revision: 2,
          deadline: FUTURE_DEADLINE,
          reason: 'Balance reserved transactionally in PSA',
        },
        status: 'in_flight',
        attempt_count: attemptCount,
        next_attempt_at: NOW,
        last_error_code: null,
        completed_at: null,
        created_at: NOW,
        updated_at: NOW,
      };
    }

    function makeReservation(
      overrides: Partial<AlgapayAttemptReservationRow> = {},
    ): AlgapayAttemptReservationRow {
      return {
        tenant: TENANT,
        connection_id: CONN_ID,
        reservation_id: 'res_1',
        delegation_id: DEL_ID,
        attempt_ref: 'att_1',
        revision: 2,
        amount_minor: 125_000,
        currency_code: 'EUR',
        status: 'reserved',
        expires_at: new Date(FUTURE_DEADLINE),
        resolved_at: null,
        created_at: NOW,
        updated_at: NOW,
        ...overrides,
      };
    }

    it.each([0, 1])('rejects changed balance before approving on dispatch attempt %s', async (attemptCount) => {
      const res = makeReservation();
      const h = createHarness({
        reservations: [res],
        liveInvoice: makeLiveInvoice({ balance_due: 0, total_paid: 125_000 }),
      });
      const submitConfirmation = vi.fn();
      const handler = createAlgaPayConfirmationApproveHandler();
      const ctx = {
        tenant: TENANT,
        connectionId: CONN_ID,
        command: makeApproveCommand(res.reservation_id, attemptCount),
        client: { submitConfirmation },
        route: { writerGeneration: 1, delegation: makeDelegation() },
        store: h.store,
        clock: () => NOW,
      } as unknown as AlgaPayCommandHandlerContext;

      const result = await handler.execute(ctx);
      expect(result).toEqual({ outcome: 'cancelled', errorCode: 'balance_mismatch' });
      expect(submitConfirmation).not.toHaveBeenCalled();
      // Reservation stays active until remote confirms defer!
      expect(h.reservations[0].status).toBe('reserved');
      expect(h.commands.map((c) => c.operation)).toEqual([
        ...(attemptCount > 0 ? [ALGAPAY_OPERATION_CONFIRMATION_RECONCILE] : []),
        ALGAPAY_OPERATION_CONFIRMATION_DEFER,
        ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
      ]);
    });

    it('retry (attempt_count > 0): replays exact same Idempotency-Key and body and moves reservation reserved -> confirmed', async () => {
      const res = makeReservation();
      const h = createHarness({
        reservations: [res],
        liveInvoice: makeLiveInvoice(),
      });
      const submitConfirmation = vi.fn(
        async (): Promise<ConfirmationResponse> => ({
          confirmation_id: 'conf_1',
          attempt_id: 'att_1',
          request_id: 'pr_100',
          amount: 125_000,
          currency: 'EUR',
          revision: 2,
          decision: 'approve',
          reason: 'Balance reserved transactionally in PSA',
          status: 'accepted',
          decided_at: NOW.toISOString(),
        }),
      );
      const handler = createAlgaPayConfirmationApproveHandler();
      const cmd = makeApproveCommand(res.reservation_id, 1);
      const ctx = {
        tenant: TENANT,
        connectionId: CONN_ID,
        command: cmd,
        client: { submitConfirmation },
        route: { writerGeneration: 1, delegation: makeDelegation() },
        store: h.store,
        clock: () => NOW,
      } as unknown as AlgaPayCommandHandlerContext;

      const result = await handler.execute(ctx);
      expect(result).toEqual({ outcome: 'succeeded' });
      expect(submitConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          attempt_id: 'att_1',
          request_id: 'pr_100',
          amount: 125_000,
          currency: 'EUR',
          revision: 2,
          decision: 'approve',
        }),
        { idempotencyKey: cmd.idempotency_key },
      );
      expect(h.reservations[0].status).toBe('confirmed');
      expect(h.reservations[0].resolved_at).toBeNull();
    });

    it('onConflict: resolves expired attempt cleanly when remote proves inactive and zero payments', async () => {
      const res = makeReservation();
      const h = createHarness({ reservations: [res] });
      const handler = createAlgaPayConfirmationApproveHandler();
      const ctx = {
        tenant: TENANT,
        connectionId: CONN_ID,
        command: makeApproveCommand(res.reservation_id, 0),
        client: {
          listPayments: vi.fn(async () => ({ data: [], next_page_token: null, has_more: false })),
        },
        route: { writerGeneration: 1, delegation: makeDelegation() },
        store: h.store,
        clock: () => NOW,
      } as unknown as AlgaPayCommandHandlerContext;

      const conflict = new AlgaPayConflictError({
        status: 409,
        code: 'confirmation_conflict',
        message: 'expired',
        currentState: { status: 'expired', attempt_id: 'att_1', request_id: 'pr_100' },
      });

      const resolution = await handler.onConflict!(
        ctx,
        conflict,
        makeRemoteRequest({ active_attempt_id: null }),
      );
      expect(resolution.outcome).toBe('cancelled');
      expect(h.reservations[0].status).toBe('expired');
      expect(h.reservations[0].resolved_at).toEqual(NOW);
    });

    it('onConflict: keeps reservation confirmed when remote payment is processing', async () => {
      const res = makeReservation();
      const h = createHarness({ reservations: [res] });
      const handler = createAlgaPayConfirmationApproveHandler();
      const ctx = {
        tenant: TENANT,
        connectionId: CONN_ID,
        command: makeApproveCommand(res.reservation_id, 0),
        client: {
          listPayments: vi.fn(async () => ({
            data: [makePayment({ status: 'processing', attempt_id: 'att_1' })],
            next_page_token: null,
            has_more: false,
          })),
        },
        route: { writerGeneration: 1, delegation: makeDelegation() },
        store: h.store,
        clock: () => NOW,
      } as unknown as AlgaPayCommandHandlerContext;

      const conflict = new AlgaPayConflictError({
        status: 409,
        code: 'confirmation_conflict',
        message: 'already accepted',
        currentState: { status: 'accepted' },
      });

      const resolution = await handler.onConflict!(
        ctx,
        conflict,
        makeRemoteRequest({ active_attempt_id: 'att_1', state: 'collection_pending' }),
      );
      expect(resolution.outcome).toBe('succeeded');
      expect(h.reservations[0].status).toBe('confirmed');
      expect(h.reservations[0].resolved_at).toBeNull();
    });

    it('onConflict: keeps reservation active and enqueues confirmation.reconcile when remote outcome is ambiguous', async () => {
      const res = makeReservation();
      const h = createHarness({ reservations: [res] });
      const handler = createAlgaPayConfirmationApproveHandler();
      const ctx = {
        tenant: TENANT,
        connectionId: CONN_ID,
        command: makeApproveCommand(res.reservation_id, 0),
        client: {
          listPayments: vi.fn(async () => {
            throw new Error('temporary lookup failure');
          }),
        },
        route: { writerGeneration: 1, delegation: makeDelegation() },
        store: h.store,
        clock: () => NOW,
      } as unknown as AlgaPayCommandHandlerContext;

      const conflict = new AlgaPayConflictError({
        status: 409,
        code: 'confirmation_conflict',
        message: 'conflict',
        currentState: { status: 'pending' },
      });

      const resolution = await handler.onConflict!(
        ctx,
        conflict,
        makeRemoteRequest({ active_attempt_id: 'att_1', state: 'collection_pending' }),
      );
      expect(resolution.outcome).toBe('park');
      expect(h.reservations[0].status).toBe('reserved');
      expect(h.commands.some((c) => c.operation === ALGAPAY_OPERATION_CONFIRMATION_RECONCILE)).toBe(true);
    });
  });

  describe('confirmation.defer & confirmation.reconcile handlers', () => {
    it('confirmation.defer has requiresUsableAuthority=false and no autopay capability requirement, and releases reservation on 200', async () => {
      const res: AlgapayAttemptReservationRow = {
        tenant: TENANT,
        connection_id: CONN_ID,
        reservation_id: 'res_1',
        delegation_id: DEL_ID,
        attempt_ref: 'att_1',
        revision: 2,
        amount_minor: 125_000,
        currency_code: 'EUR',
        status: 'reserved',
        expires_at: new Date(FUTURE_DEADLINE),
        resolved_at: null,
        created_at: NOW,
        updated_at: NOW,
      };
      const h = createHarness({ reservations: [res] });
      const handler = createAlgaPayConfirmationDeferHandler();
      expect(handler.requiresUsableAuthority).toBe(false);
      expect(handler.requiredCapability).toBeUndefined();
      expect(handler.requiredGrant).toBe('confirmations:write');

      const submitConfirmation = vi.fn(async () => ({
        confirmation_id: 'conf_d1',
        attempt_id: 'att_1',
        request_id: 'pr_100',
        amount: 125_000,
        currency: 'EUR',
        revision: 2,
        decision: 'defer',
        reason: 'balance_mismatch',
        status: 'deferred',
        decided_at: NOW.toISOString(),
      }));

      const result = await handler.execute({
        tenant: TENANT,
        connectionId: CONN_ID,
        command: {
          tenant: TENANT,
          connection_id: CONN_ID,
          command_id: 'cmd_d1',
          delegation_id: DEL_ID,
          operation: ALGAPAY_OPERATION_CONFIRMATION_DEFER,
          idempotency_key: buildAlgaPayConfirmationDeferIdempotencyKey(DEL_ID, 'att_1'),
          payload: {
            version: 1,
            attempt_id: 'att_1',
            request_id: 'pr_100',
            amount: 125_000,
            currency: 'EUR',
            revision: 2,
            reason: 'balance_mismatch',
          },
          status: 'in_flight',
          attempt_count: 0,
          next_attempt_at: NOW,
          last_error_code: null,
          completed_at: null,
          created_at: NOW,
          updated_at: NOW,
        },
        client: { submitConfirmation },
        route: { writerGeneration: 1, delegation: makeDelegation() },
        store: h.store,
        clock: () => NOW,
      } as unknown as AlgaPayCommandHandlerContext);

      expect(result).toEqual({ outcome: 'succeeded' });
      expect(h.reservations[0].status).toBe('released');
      expect(h.reservations[0].resolved_at).toEqual(NOW);
    });

    it('confirmation.reconcile resolves expired reservations only after remote proves no payment and inactive attempt', async () => {
      const pastExpiry = new Date(NOW.getTime() - 60_000);
      const res: AlgapayAttemptReservationRow = {
        tenant: TENANT,
        connection_id: CONN_ID,
        reservation_id: 'res_stuck',
        delegation_id: DEL_ID,
        attempt_ref: 'att_stuck',
        revision: 2,
        amount_minor: 125_000,
        currency_code: 'EUR',
        status: 'reserved',
        expires_at: pastExpiry,
        resolved_at: null,
        created_at: new Date(NOW.getTime() - 120_000),
        updated_at: new Date(NOW.getTime() - 120_000),
      };
      const h = createHarness({ reservations: [res] });
      const handler = createAlgaPayConfirmationReconcileHandler();
      expect(handler.category).toBe('read_reconcile');
      expect(handler.requiresUsableAuthority).toBe(false);

      // Case 1: still active remotely -> stays reserved and defers
      const deferRes = await handler.execute({
        tenant: TENANT,
        connectionId: CONN_ID,
        command: {
          tenant: TENANT,
          connection_id: CONN_ID,
          command_id: 'cmd_rec_1',
          delegation_id: DEL_ID,
          operation: ALGAPAY_OPERATION_CONFIRMATION_RECONCILE,
          idempotency_key: 'confirm:reconcile:1',
          payload: { version: 1, attempt_id: 'att_stuck', request_id: 'pr_100', delegation_id: DEL_ID },
          status: 'in_flight',
          attempt_count: 0,
          next_attempt_at: NOW,
          last_error_code: null,
          completed_at: null,
          created_at: NOW,
          updated_at: NOW,
        },
        client: {
          getPaymentRequest: vi.fn(async () => makeRemoteRequest({ active_attempt_id: 'att_stuck', state: 'collection_pending' })),
          listPayments: vi.fn(async () => ({ data: [], next_page_token: null, has_more: false })),
        },
        route: { writerGeneration: 1, delegation: makeDelegation() },
        store: h.store,
        clock: () => NOW,
      } as unknown as AlgaPayCommandHandlerContext);
      expect(deferRes).toMatchObject({ outcome: 'defer', errorCode: 'attempt_still_active_remotely' });
      expect(h.reservations[0].status).toBe('reserved');

      // Case 2: remote confirms inactive and zero payments -> expires with resolved_at
      const doneRes = await handler.execute({
        tenant: TENANT,
        connectionId: CONN_ID,
        command: {
          tenant: TENANT,
          connection_id: CONN_ID,
          command_id: 'cmd_rec_1',
          delegation_id: DEL_ID,
          operation: ALGAPAY_OPERATION_CONFIRMATION_RECONCILE,
          idempotency_key: 'confirm:reconcile:1',
          payload: { version: 1, attempt_id: 'att_stuck', request_id: 'pr_100', delegation_id: DEL_ID },
          status: 'in_flight',
          attempt_count: 1,
          next_attempt_at: NOW,
          last_error_code: null,
          completed_at: null,
          created_at: NOW,
          updated_at: NOW,
        },
        client: {
          getPaymentRequest: vi.fn(async () => makeRemoteRequest({ active_attempt_id: null, state: 'open' })),
          listPayments: vi.fn(async () => ({ data: [], next_page_token: null, has_more: false })),
        },
        route: { writerGeneration: 1, delegation: makeDelegation() },
        store: h.store,
        clock: () => NOW,
      } as unknown as AlgaPayCommandHandlerContext);
      expect(doneRes).toMatchObject({ outcome: 'succeeded' });
      expect(h.reservations[0].status).toBe('expired');
      expect(h.reservations[0].resolved_at).toEqual(NOW);
    });
  });

  describe('reservation event hook & snapshot reconciler', () => {
    it('transitions reserved -> confirmed -> resolved monotonically from events without regressing terminal states', async () => {
      const res: AlgapayAttemptReservationRow = {
        tenant: TENANT,
        connection_id: CONN_ID,
        reservation_id: 'res_evt',
        delegation_id: DEL_ID,
        attempt_ref: 'att_evt',
        revision: 2,
        amount_minor: 125_000,
        currency_code: 'EUR',
        status: 'reserved',
        expires_at: new Date(FUTURE_DEADLINE),
        resolved_at: null,
        created_at: NOW,
        updated_at: NOW,
      };
      const h = createHarness({ reservations: [res] });

      await applyAlgaPayReservationEventUpdate(
        h.tx,
        TENANT,
        CONN_ID,
        {
          event_id: 'e1',
          sequence: 1,
          schema_version: '1.0',
          occurred_at: NOW.toISOString(),
          type: 'collection.confirmation_resolved',
          external_reference: 'ext_inv_1',
          request_id: 'pr_100',
          revision: 2,
          payload: {
            confirmation_id: 'conf_1',
            attempt_id: 'att_evt',
            request_id: 'pr_100',
            revision: 2,
            decision: 'approve',
            reason: null,
            resolved_at: NOW.toISOString(),
          },
        },
        NOW,
      );
      expect(h.reservations[0].status).toBe('confirmed');

      await applyAlgaPayReservationEventUpdate(
        h.tx,
        TENANT,
        CONN_ID,
        {
          event_id: 'e2',
          sequence: 2,
          schema_version: '1.0',
          occurred_at: NOW.toISOString(),
          type: 'payment.succeeded',
          external_reference: 'ext_inv_1',
          request_id: 'pr_100',
          revision: 3,
          payload: {
            payment_id: 'pay_1',
            transaction_id: 'txn_1',
            allocation_id: 'alloc_1',
            attempt_id: 'att_evt',
            method: 'ach_debit',
            amount: 125_000,
            fee_amount: 100,
            net_amount: 124_900,
            currency: 'EUR',
            original_transaction_id: null,
          },
        },
        NOW,
      );
      expect(h.reservations[0].status).toBe('resolved');
      expect(h.reservations[0].resolved_at).toEqual(NOW);

      // Replaying payment.processing after resolved must NOT regress status!
      await applyAlgaPayReservationEventUpdate(
        h.tx,
        TENANT,
        CONN_ID,
        {
          event_id: 'e3',
          sequence: 3,
          schema_version: '1.0',
          occurred_at: NOW.toISOString(),
          type: 'payment.processing',
          external_reference: 'ext_inv_1',
          request_id: 'pr_100',
          revision: 2,
          payload: {
            payment_id: 'pay_1',
            transaction_id: 'txn_1',
            allocation_id: 'alloc_1',
            attempt_id: 'att_evt',
            method: 'ach_debit',
            amount: 125_000,
            fee_amount: 100,
            net_amount: 124_900,
            currency: 'EUR',
            original_transaction_id: null,
          },
        },
        NOW,
      );
      expect(h.reservations[0].status).toBe('resolved');
    });

    it('snapshot reconciler resolves terminal txns, expires absent past-deadline attempts on open requests, and keeps unknown absent requests active with discrepancy + read_reconcile', async () => {
      const rTerminal: AlgapayAttemptReservationRow = {
        tenant: TENANT,
        connection_id: CONN_ID,
        reservation_id: 'res_term',
        delegation_id: DEL_ID,
        attempt_ref: 'att_term',
        revision: 2,
        amount_minor: 125_000,
        currency_code: 'EUR',
        status: 'confirmed',
        expires_at: new Date(FUTURE_DEADLINE),
        resolved_at: null,
        created_at: NOW,
        updated_at: NOW,
      };
      const rAbsent: AlgapayAttemptReservationRow = {
        tenant: TENANT,
        connection_id: CONN_ID,
        reservation_id: 'res_absent',
        delegation_id: DEL_ID,
        attempt_ref: 'att_absent',
        revision: 2,
        amount_minor: 125_000,
        currency_code: 'EUR',
        status: 'reserved',
        expires_at: new Date(NOW.getTime() - 10_000),
        resolved_at: null,
        created_at: NOW,
        updated_at: NOW,
      };
      const h = createHarness({ reservations: [rTerminal, rAbsent] });
      const discrepancies: unknown[] = [];
      const reconciler = createAlgaPayAttemptReservationSnapshotReconciler();

      const snapshot: AlgaPayCompleteSnapshot = {
        snapshot_id: 'snap_1',
        generated_at: NOW.toISOString(),
        high_water_cursor: 'seq:20',
        high_water_sequence: 20,
        open_payment_requests: [],
        transactions: [makePayment({ attempt_id: 'att_term', status: 'failed' })],
        reversals: [],
        page_count: 1,
      };

      await reconciler({
        tenant: TENANT,
        connectionId: CONN_ID,
        snapshot,
        tx: h.tx,
        clock: () => NOW,
        recordDiscrepancy: (d) => discrepancies.push(d),
      });

      expect(h.reservations.find((r) => r.reservation_id === 'res_term')?.status).toBe('resolved');
      expect(h.reservations.find((r) => r.reservation_id === 'res_absent')?.status).toBe('reserved');
      expect(discrepancies).toHaveLength(1);
      expect(
        h.commands.some(
          (c) =>
            c.operation === ALGAPAY_OPERATION_CONFIRMATION_RECONCILE &&
            c.payload.attempt_id === 'att_absent',
        ),
      ).toBe(true);
    });
  });
});
