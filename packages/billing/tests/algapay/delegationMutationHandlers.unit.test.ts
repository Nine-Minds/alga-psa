import { describe, expect, it, vi } from 'vitest';
import {
  AlgaPayConflictError,
  type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import type {
  AlgapayAttemptReservationRow,
  AlgapayCommandOutboxRow,
  AlgapayConnectionRow,
  AlgapayInvoiceDelegationRow,
} from '@alga-psa/db';
import {
  ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
} from '../../src/services/algapay/delegationMutationGuard';
import { createAlgaPayPaymentRequestAmendHandler, registerAlgaPayDelegationMutationHandlers } from '../../src/services/algapay/delegationMutationHandlers';
import {
  createAlgaPaySyncHandlerRegistry,
  getAlgaPaySyncHandlerRegistry,
  type AlgaPayCommandExecutionContext,
} from '../../src/services/algapay/syncRegistry';
import { evaluateCommandDispatchGate } from '../../src/services/algapay/syncPolicy';

const TENANT = '11111111-1111-4111-8111-111111111111';
const CONN_ID = '22222222-2222-4222-8222-222222222222';
const DEL_ID = '33333333-3333-4333-8333-333333333333';
const INV_ID = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2026-12-15T12:00:00.000Z');
const FUTURE = new Date('2027-01-15T12:00:00.000Z');
const PAST = new Date('2026-12-14T12:00:00.000Z');

function makeDelegation(
  overrides: Partial<AlgapayInvoiceDelegationRow> = {},
): AlgapayInvoiceDelegationRow {
  return {
    delegation_id: DEL_ID,
    tenant: TENANT,
    connection_id: CONN_ID,
    invoice_id: INV_ID,
    remote_request_id: 'pr_100',
    hosted_url: 'https://sandbox.pay.algapay.com/r/prtok_100',
    revision: 3,
    state: 'open',
    authority_expires_at: FUTURE,
    writer_generation: 2,
    effective_amount_minor: 10000,
    pending_amount_minor: 7500,
    coordination_state: { pending_action: 'amend_pending' },
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeConnection(overrides: Partial<AlgapayConnectionRow> = {}): AlgapayConnectionRow {
  return {
    connection_id: CONN_ID,
    tenant: TENANT,
    environment: 'sandbox',
    installation_id: 'inst-1',
    remote_connection_id: 'conn_remote_1',
    remote_merchant_id: 'merch_1',
    status: 'ready',
    health: 'healthy',
    writer_generation: 2,
    grants: ['payment_requests:write', 'payment_requests:read', 'events:read'],
    capabilities: { sync: { repair_required: false } } as never,
    last_sync_at: NOW,
    last_error_code: null,
    terms_accepted_at: NOW,
    terms_version: 'v1',
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeRemoteRequest(overrides: Partial<PaymentRequest> = {}): PaymentRequest {
  return {
    request_id: 'pr_100',
    external_reference: 'inv_ref_1',
    customer_reference: 'cust_ref_1',
    display_reference: 'INV-100',
    revision: 4,
    state: 'open',
    amount: 7500,
    amount_paid: 0,
    amount_remaining: 7500,
    currency: 'USD',
    due_date: '2027-01-15',
    time_zone: 'UTC',
    allowed_methods: ['card', 'ach_debit'],
    collection: {
      mode: 'manual',
      authority_until: FUTURE.toISOString(),
    },
    authorization_reference: null,
    delivery: {
      original: 'psa',
      reminders: 'psa',
      receipts: 'algapay',
    },
    delivery_status: {
      original: 'not_sent',
      last_send_reference: null,
      last_sent_at: null,
    },
    hosted_url: 'https://sandbox.pay.algapay.com/r/prtok_100',
    active_attempt_id: null,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    withdrawn_at: null,
    ...overrides,
  };
}

function makeCtx(opts: {
  operation: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
  delegation?: AlgapayInvoiceDelegationRow | null;
  activeReservations?: AlgapayAttemptReservationRow[];
  openCommands?: AlgapayCommandOutboxRow[];
  remoteResponse?: PaymentRequest;
}) {
  const delegation = opts.delegation === undefined ? makeDelegation() : opts.delegation;
  const patchPaymentRequest = vi.fn(async () => opts.remoteResponse ?? makeRemoteRequest());
  const withdrawPaymentRequest = vi.fn(
    async () =>
      opts.remoteResponse ??
      makeRemoteRequest({ state: 'withdrawn', amount_remaining: 0, revision: 4 }),
  );
  const renewPaymentRequest = vi.fn(
    async () =>
      opts.remoteResponse ??
      makeRemoteRequest({
        state: 'open',
        revision: 4,
        amount: 10000,
        amount_remaining: 10000,
        collection: {
          mode: 'manual',
          authority_until: '2027-02-01T00:00:00.000Z',
        },
      }),
  );
  const getPaymentRequest = vi.fn(async () => opts.remoteResponse ?? makeRemoteRequest());

  const command: AlgapayCommandOutboxRow = {
    command_id: 'cmd-1',
    tenant: TENANT,
    connection_id: CONN_ID,
    delegation_id: DEL_ID,
    operation: opts.operation,
    idempotency_key: opts.idempotencyKey ?? `${opts.operation}:key:1`,
    payload: opts.payload,
    status: 'in_flight',
    attempt_count: 1,
    writer_generation: 2,
    next_attempt_at: NOW,
    last_error_code: null,
    created_at: NOW,
    updated_at: NOW,
    completed_at: null,
  };

  const store = {
    findDelegationById: vi.fn(async () => delegation),
    listActiveAttemptReservationsByTenant: vi.fn(async () => opts.activeReservations ?? []),
    listCommandsByConnection: vi.fn(async () => opts.openCommands ?? [command]),
    listActiveAttemptReservationsByDelegation: vi.fn(async () => opts.activeReservations ?? []),
    getLiveInvoiceState: vi.fn(async () => ({ balance_due: 0, status: 'cancelled' })),
    connectionTransaction: async (_tenant: string, _connection: string, fn: (tx: unknown) => unknown) => fn(store),
  };

  const ctx = {
    tenant: TENANT,
    connectionId: CONN_ID,
    connection: makeConnection(),
    command,
    route: {
      connectionId: CONN_ID,
      writerGeneration: 2,
      delegation: delegation ?? undefined,
    },
    client: {
      patchPaymentRequest,
      withdrawPaymentRequest,
      renewPaymentRequest,
      getPaymentRequest,
    },
    store,
    clock: () => NOW,
  } as unknown as AlgaPayCommandExecutionContext;

  return {
    ctx,
    patchPaymentRequest,
    withdrawPaymentRequest,
    renewPaymentRequest,
    getPaymentRequest,
  };
}

describe('AlgaPay S9 delegation mutation command handlers', () => {
  it('auto-registers amend, withdraw, renew, and read_status on the default server registry', () => {
    const registry = getAlgaPaySyncHandlerRegistry();
    expect(registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND)).toBeDefined();
    expect(registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW)).toBeDefined();
    expect(registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW)).toBeDefined();
    expect(registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS)).toBeDefined();
  });

  it('payment_request.amend sends PATCH with If-Match and Idempotency-Key and reconciles effective balance', async () => {
    const registry = registerAlgaPayDelegationMutationHandlers(createAlgaPaySyncHandlerRegistry());
    const handler = registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND)!;
    const { ctx, patchPaymentRequest } = makeCtx({
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
      payload: { version: 1, invoice_id: INV_ID, amount: 7500, if_match_revision: 3 },
      idempotencyKey: 'amend:del:r3:v1',
    });

    const res = await handler.execute(ctx);
    expect(patchPaymentRequest).toHaveBeenCalledWith(
      'pr_100',
      { amount: 7500 },
      { ifMatch: 3, idempotencyKey: 'amend:del:r3:v1' },
    );
    expect(res.delegationPatch).toMatchObject({
      revision: 4,
      effective_amount_minor: 7500,
      pending_amount_minor: null,
    });
  });

  it('parks an amendment when the provider reports a payment outside its pinned ledger balance', async () => {
    const handler = createAlgaPayPaymentRequestAmendHandler();
    const remote = makeRemoteRequest({
      state: 'partially_paid', revision: 5, amount: 15_000, amount_paid: 6_000, amount_remaining: 9_000,
    });
    const { ctx, patchPaymentRequest } = makeCtx({
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
      payload: { version: 1, invoice_id: INV_ID, amount: 7_500, expected_amount_paid: 5_000, if_match_revision: 3 },
      remoteResponse: remote,
    });
    const parked = {
      outcome: 'park',
      errorCode: 'amend_paid_amount_mismatch',
      delegationPatch: expect.objectContaining({
        coordination_state: expect.objectContaining({ reconciliation_required: true }),
      }),
    };
    expect(await handler.execute(ctx)).toMatchObject(parked);
    expect(patchPaymentRequest).not.toHaveBeenCalled();
    expect(await handler.onConflict!(
      ctx,
      new AlgaPayConflictError({ status: 409, code: 'revision_conflict', message: 'Stale revision' }),
      remote,
    )).toMatchObject(parked);
  });

  it('T023: payment_request.amend cancels a stale local version or outdated pending amount server-side without calling AlgaPay', async () => {
    const registry = registerAlgaPayDelegationMutationHandlers(createAlgaPaySyncHandlerRegistry());
    const handler = registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND)!;

    const staleVersion = makeCtx({
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
      payload: {
        version: 1,
        invoice_id: INV_ID,
        amount: 7500,
        if_match_revision: 3,
        local_change_version: 1,
      },
      delegation: makeDelegation({
        pending_amount_minor: 7500,
        coordination_state: {
          pending_action: 'amend_pending',
          pending_local_change_version: 2,
        },
      }),
    });
    expect(await handler.execute(staleVersion.ctx)).toMatchObject({
      outcome: 'cancelled',
      errorCode: 'superseded_by_newer_mutation',
    });
    expect(staleVersion.patchPaymentRequest).not.toHaveBeenCalled();

    const staleAmount = makeCtx({
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
      payload: { version: 1, invoice_id: INV_ID, amount: 7500, if_match_revision: 3 },
      delegation: makeDelegation({
        pending_amount_minor: 5000,
        coordination_state: { pending_action: 'amend_pending' },
      }),
    });
    expect(await handler.execute(staleAmount.ctx)).toMatchObject({
      outcome: 'cancelled',
      errorCode: 'superseded_by_newer_mutation',
    });
    expect(staleAmount.patchPaymentRequest).not.toHaveBeenCalled();
  });

  it('payment_request.amend defers when remote_request_id is null or active reservation exists, and is blocked at authority expiry by dispatch gate', async () => {
    const registry = registerAlgaPayDelegationMutationHandlers(createAlgaPaySyncHandlerRegistry());
    const handler = registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND)!;

    const unpublished = makeCtx({
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
      payload: { version: 1, invoice_id: INV_ID, amount: 7500, if_match_revision: 1 },
      delegation: makeDelegation({ remote_request_id: null }),
    });
    expect(await handler.execute(unpublished.ctx)).toMatchObject({
      outcome: 'defer',
      errorCode: 'awaiting_remote_publish',
    });
    expect(unpublished.patchPaymentRequest).not.toHaveBeenCalled();

    const reserved = makeCtx({
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
      payload: { version: 1, invoice_id: INV_ID, amount: 7500, if_match_revision: 3 },
      activeReservations: [
        {
          reservation_id: 'res-1',
          tenant: TENANT,
          connection_id: CONN_ID,
          delegation_id: DEL_ID,
          attempt_reference: 'att_1',
          amount_minor: 10000,
          currency: 'USD',
          status: 'reserved',
          expires_at: FUTURE,
          created_at: NOW,
          updated_at: NOW,
        },
      ],
    });
    expect(await handler.execute(reserved.ctx)).toMatchObject({
      outcome: 'defer',
      errorCode: 'active_attempt_reservation',
    });
    expect(reserved.patchPaymentRequest).not.toHaveBeenCalled();

    // Authority expiry gate in syncPolicy
    const gateDecision = evaluateCommandDispatchGate({
      connection: makeConnection(),
      delegation: makeDelegation({ authority_expires_at: PAST }),
      category: handler.category,
      requiredGrant: handler.requiredGrant,
      requiresUsableAuthority: handler.requiresUsableAuthority,
      now: NOW,
    });
    expect(gateDecision).toMatchObject({
      allowed: false,
      action: 'block',
      code: 'authority_expired',
    });
  });

  it('payment_request.amend onConflict retries on active_collection_attempt/revision_conflict and parks on amount < amount_paid or paid terminal', async () => {
    const registry = registerAlgaPayDelegationMutationHandlers(createAlgaPaySyncHandlerRegistry());
    const handler = registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND)!;
    const { ctx } = makeCtx({
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
      payload: { version: 1, invoice_id: INV_ID, amount: 4000, if_match_revision: 3 },
    });

    // active_collection_attempt -> retry
    const attemptConflict = await handler.onConflict!(
      ctx,
      new AlgaPayConflictError({ status: 409, code: 'active_collection_attempt', message: 'Attempt active' }),
      makeRemoteRequest({ state: 'collection_pending', revision: 4, amount: 10000, amount_remaining: 10000 }),
    );
    expect(attemptConflict).toMatchObject({ outcome: 'retry', errorCode: 'active_collection_attempt' });

    // revision_conflict with compatible canonical state -> retry with reconciled revision
    const revConflict = await handler.onConflict!(
      ctx,
      new AlgaPayConflictError({ status: 409, code: 'revision_conflict', message: 'Stale revision' }),
      makeRemoteRequest({ state: 'open', revision: 5, amount: 10000, amount_paid: 0, amount_remaining: 10000 }),
    );
    expect(revConflict).toMatchObject({
      outcome: 'retry',
      errorCode: 'revision_conflict',
      delegationPatch: expect.objectContaining({ revision: 5 }),
    });

    // amount < amount_paid -> park + reconciliation_required
    const belowPaid = await handler.onConflict!(
      ctx,
      new AlgaPayConflictError({ status: 409, code: 'conflict', message: 'Below paid' }),
      makeRemoteRequest({ state: 'partially_paid', revision: 5, amount: 10000, amount_paid: 6000, amount_remaining: 4000 }),
    );
    expect(belowPaid).toMatchObject({
      outcome: 'park',
      errorCode: 'amend_below_paid',
      delegationPatch: expect.objectContaining({
        coordination_state: expect.objectContaining({ reconciliation_required: true }),
      }),
    });

    // remote already paid -> park + remote_already_settled
    const paidConflict = await handler.onConflict!(
      ctx,
      new AlgaPayConflictError({ status: 409, code: 'conflict', message: 'Already paid' }),
      makeRemoteRequest({ state: 'paid', revision: 5, amount: 10000, amount_paid: 10000, amount_remaining: 0 }),
    );
    expect(paidConflict).toMatchObject({
      outcome: 'park',
      errorCode: 'remote_already_settled',
    });
  });

  it('payment_request.withdraw executes with If-Match and reconciles already-withdrawn 409 as succeeded while parking already-paid', async () => {
    const registry = registerAlgaPayDelegationMutationHandlers(createAlgaPaySyncHandlerRegistry());
    const handler = registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW)!;

    const { ctx, withdrawPaymentRequest } = makeCtx({
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
      payload: {
        version: 1,
        invoice_id: INV_ID,
        reason: 'invoice_voided',
        initiator_reference: 'staff_abc',
        if_match_revision: 3,
      },
      delegation: makeDelegation({ pending_amount_minor: 0, coordination_state: { pending_action: 'withdraw_pending' } }),
      idempotencyKey: 'withdraw:del:r3:v1',
    });

    const res = await handler.execute(ctx);
    expect(withdrawPaymentRequest).toHaveBeenCalledWith(
      'pr_100',
      { reason: 'invoice_voided', initiator_reference: 'staff_abc' },
      { ifMatch: 3, idempotencyKey: 'withdraw:del:r3:v1' },
    );
    expect(res.delegationPatch).toMatchObject({ state: 'withdrawn', effective_amount_minor: 0, pending_amount_minor: null });

    const alreadyWithdrawn = await handler.onConflict!(
      ctx,
      new AlgaPayConflictError({ status: 409, code: 'conflict', message: 'Already withdrawn' }),
      makeRemoteRequest({ state: 'withdrawn', amount_remaining: 0, revision: 4 }),
    );
    expect(alreadyWithdrawn).toMatchObject({ outcome: 'succeeded' });

    const alreadyPaid = await handler.onConflict!(
      ctx,
      new AlgaPayConflictError({ status: 409, code: 'conflict', message: 'Already paid' }),
      makeRemoteRequest({ state: 'paid', amount_paid: 10000, amount_remaining: 0, revision: 4 }),
    );
    expect(alreadyPaid).toMatchObject({ outcome: 'park', errorCode: 'remote_already_settled' });
  });

  it('payment_request.renew blocks when local changes or outside-settlement mismatches are unreconciled, and succeeds once clean', async () => {
    const registry = registerAlgaPayDelegationMutationHandlers(createAlgaPaySyncHandlerRegistry());
    const handler = registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW)!;

    // Blocked by outside settlement mismatch
    const blocked = makeCtx({
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW,
      payload: {
        version: 1,
        invoice_id: INV_ID,
        authority_until: '2027-02-01T00:00:00.000Z',
        if_match_revision: 3,
      },
      delegation: makeDelegation({
        state: 'expired',
        authority_expires_at: PAST,
        pending_amount_minor: null,
        coordination_state: {
          reconciliation_required: true,
          outside_settlement_mismatches: [
            {
              code: 'outside_payment_active_reservation',
              amount_minor: 10000,
              local_balance_after_minor: 0,
              detected_at: NOW.toISOString(),
            },
          ],
        },
      }),
    });
    expect(await handler.execute(blocked.ctx)).toMatchObject({
      outcome: 'defer',
      errorCode: 'renewal_blocked_outside_settlement_mismatch',
    });
    expect(blocked.renewPaymentRequest).not.toHaveBeenCalled();

    // Clean reconciled delegation -> executes POST /renew with If-Match
    const clean = makeCtx({
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW,
      payload: {
        version: 1,
        invoice_id: INV_ID,
        authority_until: '2027-02-01T00:00:00.000Z',
        if_match_revision: 3,
      },
      delegation: makeDelegation({
        state: 'expired',
        authority_expires_at: PAST,
        effective_amount_minor: 10000,
        pending_amount_minor: null,
        coordination_state: { reconciliation_required: false, pending_action: null },
      }),
      idempotencyKey: 'renew:del:r3:n1',
    });
    const renewed = await handler.execute(clean.ctx);
    expect(clean.renewPaymentRequest).toHaveBeenCalledWith(
      'pr_100',
      { authority_until: '2027-02-01T00:00:00.000Z' },
      { ifMatch: 3, idempotencyKey: 'renew:del:r3:n1' },
    );
    expect(renewed.delegationPatch).toMatchObject({
      state: 'open',
      revision: 4,
      authority_expires_at: new Date('2027-02-01T00:00:00.000Z'),
    });
  });

  it('payment_request.read_status is allowed at authority expiry and on restricted connections', async () => {
    const registry = registerAlgaPayDelegationMutationHandlers(createAlgaPaySyncHandlerRegistry());
    const handler = registry.getCommandHandler(ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS)!;

    const gate = evaluateCommandDispatchGate({
      connection: makeConnection({ status: 'restricted' }),
      delegation: makeDelegation({ authority_expires_at: PAST, state: 'expired' }),
      category: handler.category,
      requiredGrant: handler.requiredGrant,
      requiresUsableAuthority: handler.requiresUsableAuthority,
      now: NOW,
    });
    expect(gate).toEqual({ allowed: true });

    const { ctx, getPaymentRequest } = makeCtx({
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
      payload: { version: 1, invoice_id: INV_ID },
      delegation: makeDelegation({ authority_expires_at: PAST, state: 'expired' }),
      remoteResponse: makeRemoteRequest({ state: 'expired', revision: 4, amount: 10000, amount_remaining: 10000 }),
    });
    const res = await handler.execute(ctx);
    expect(getPaymentRequest).toHaveBeenCalledWith('pr_100');
    expect(res.delegationPatch).toMatchObject({
      state: 'expired',
      revision: 4,
      effective_amount_minor: 10000,
    });
  });
});
