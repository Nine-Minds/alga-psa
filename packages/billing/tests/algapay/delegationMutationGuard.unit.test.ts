import { describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import type {
  AlgapayAttemptReservationRow,
  AlgapayCommandOutboxRow,
  AlgapayConnectionRow,
  AlgapayInvoiceDelegationRow,
} from '@alga-psa/db';
import type { PaymentRequest } from '@alga-psa/shared/lib/algapay';
import {
  ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
  AlgaPayDelegationMutationBlockedError,
  assertAlgaPayDelegatedInvoiceMutationAllowedInTx,
  buildDelegationPatchFromLifecycleEvent,
  buildDelegationPatchFromRemoteRequest,
  evaluateRenewalPreconditions,
  findAlgaPayVoidBlocker,
  guardAlgaPayDelegatedInvoiceMutationInTx,
  isDelegationAuthorityExpired,
} from '../../src/services/algapay/delegationMutationGuard';

const TENANT = '11111111-1111-4111-8111-111111111111';
const INVOICE_ID = '22222222-2222-4222-8222-222222222222';
const DELEGATION_ID = '33333333-3333-4333-8333-333333333333';
const CONNECTION_ID = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2026-12-15T12:00:00.000Z');
const FUTURE = new Date('2027-01-15T12:00:00.000Z');
const PAST = new Date('2026-12-14T12:00:00.000Z');

interface FakeDbState {
  delegations: AlgapayInvoiceDelegationRow[];
  reservations: AlgapayAttemptReservationRow[];
  outbox: AlgapayCommandOutboxRow[];
  connections: AlgapayConnectionRow[];
  discrepancies?: Array<Record<string, any>>;
}

function makeConnection(overrides: Partial<AlgapayConnectionRow> = {}): AlgapayConnectionRow {
  return {
    connection_id: CONNECTION_ID,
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

function makeDelegation(
  overrides: Partial<AlgapayInvoiceDelegationRow> = {},
): AlgapayInvoiceDelegationRow {
  return {
    delegation_id: DELEGATION_ID,
    tenant: TENANT,
    connection_id: CONNECTION_ID,
    invoice_id: INVOICE_ID,
    remote_request_id: 'pr_100',
    hosted_url: 'https://sandbox.pay.algapay.com/r/prtok_100',
    revision: 3,
    state: 'open',
    authority_expires_at: FUTURE,
    writer_generation: 2,
    effective_amount_minor: 10000,
    pending_amount_minor: null,
    coordination_state: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeReservation(
  overrides: Partial<AlgapayAttemptReservationRow> = {},
): AlgapayAttemptReservationRow {
  return {
    reservation_id: '55555555-5555-4555-8555-555555555555',
    tenant: TENANT,
    connection_id: CONNECTION_ID,
    delegation_id: DELEGATION_ID,
    attempt_reference: 'att_1',
    amount_minor: 10000,
    currency: 'USD',
    status: 'reserved',
    expires_at: FUTURE,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeOutboxRow(
  overrides: Partial<AlgapayCommandOutboxRow> = {},
): AlgapayCommandOutboxRow {
  return {
    command_id: '66666666-6666-4666-8666-666666666666',
    tenant: TENANT,
    connection_id: CONNECTION_ID,
    delegation_id: DELEGATION_ID,
    operation: 'payment_request.publish',
    idempotency_key: 'publish:del:rev:1',
    payload: { amount: 10000 },
    status: 'pending',
    attempt_count: 0,
    writer_generation: 2,
    next_attempt_at: NOW,
    last_error_code: null,
    created_at: NOW,
    updated_at: NOW,
    completed_at: null,
    ...overrides,
  };
}

function makeRemoteRequest(overrides: Partial<PaymentRequest> = {}): PaymentRequest {
  return {
    request_id: 'pr_100',
    merchant_id: 'merch_1',
    customer_id: 'cust_1',
    external_reference: 'inv_ref_1',
    revision: 4,
    state: 'open',
    amount: 7500,
    amount_paid: 0,
    amount_remaining: 7500,
    currency: 'USD',
    hosted_url: 'https://sandbox.pay.algapay.com/r/prtok_100',
    collection: {
      authority_until: FUTURE.toISOString(),
      allowed_methods: ['card', 'ach_debit'],
      autopay_enabled: false,
    },
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    ...overrides,
  };
}

/**
 * Lightweight in-memory Knex transaction double that supports `tenantDb(trx, tenant).table(...)`
 * and `createKnexAlgaPaySyncTx(trx)` queries used by the canonical guard.
 */
function createFakeTrx(state: FakeDbState): Knex.Transaction {
  const getTable = (name: string): Record<string, any>[] => {
    switch (name) {
      case 'algapay_invoice_delegations':
        return state.delegations as unknown as Record<string, any>[];
      case 'algapay_attempt_reservations':
        return state.reservations as unknown as Record<string, any>[];
      case 'algapay_command_outbox':
        return state.outbox as unknown as Record<string, any>[];
      case 'algapay_connections':
        return state.connections as unknown as Record<string, any>[];
      case 'algapay_reconciliation_discrepancies':
        return (state.discrepancies ?? []) as Record<string, any>[];
      default:
        return [];
    }
  };

  function makeBuilder(tableName: string) {
    const filters: Array<(row: Record<string, any>) => boolean> = [];
    let pendingInsert: Record<string, any> | null = null;
    let conflictCols: string[] | null = null;
    let sumAmounts = false;

    const matchRows = () => getTable(tableName).filter((row) => filters.every((fn) => fn(row)));

    const normalizeCol = (col: string) => (col.includes('.') ? col.split('.').pop()! : col);

    let pendingUpdate: Record<string, any> | null = null;
    const applyUpdate = () => {
      const rows = matchRows();
      for (const row of rows) {
        for (const [k, v] of Object.entries(pendingUpdate ?? {})) {
          if (typeof v === 'string' && (k === 'coordination_state' || k === 'capabilities' || k === 'payload')) {
            try {
              row[k] = JSON.parse(v);
            } catch {
              row[k] = v;
            }
          } else {
            row[k] = v;
          }
        }
      }
      pendingUpdate = null;
      return rows;
    };

    const builder: any = {
      where(cond: Record<string, any> | string, opOrVal?: any, maybeVal?: any) {
        if (typeof cond === 'string') {
          const key = normalizeCol(cond);
          if (maybeVal !== undefined && String(opOrVal).toLowerCase() === 'like') {
            const prefix = String(maybeVal).replace(/%$/, '');
            filters.push((row) => typeof row[key] === 'string' && row[key].startsWith(prefix));
          } else {
            filters.push((row) => row[key] === opOrVal);
          }
        } else if (cond && typeof cond === 'object') {
          filters.push((row) =>
            Object.entries(cond).every(([k, v]) => row[normalizeCol(k)] === v),
          );
        }
        return builder;
      },
      whereNot(col: string, val: any) {
        const key = normalizeCol(col);
        filters.push((row) => row[key] !== val);
        return builder;
      },
      whereIn(col: string, vals: any[]) {
        const key = normalizeCol(col);
        filters.push((row) => vals.includes(row[key]));
        return builder;
      },
      forUpdate() {
        return builder;
      },
      orderBy() {
        return builder;
      },
      select() {
        return builder;
      },
      sum() {
        sumAmounts = true;
        return builder;
      },
      async first() {
        if (sumAmounts) return { total: matchRows().reduce((total, row) => total + Number(row.amount), 0) };
        return matchRows()[0];
      },
      update(patch: Record<string, any>) {
        pendingUpdate = patch;
        return builder;
      },
      insert(row: Record<string, any>) {
        pendingInsert = { ...row };
        if (typeof pendingInsert.payload === 'string') {
          pendingInsert.payload = JSON.parse(pendingInsert.payload);
        }
        if (tableName === 'algapay_command_outbox' && !pendingInsert.command_id) {
          pendingInsert.command_id = `cmd-${state.outbox.length + 1}`;
        }
        return builder;
      },
      onConflict(cols: string[]) {
        conflictCols = cols;
        return builder;
      },
      ignore() {
        return builder;
      },
      async returning() {
        if (pendingUpdate) {
          return applyUpdate();
        }
        if (!pendingInsert) return [];
        const rows = getTable(tableName);
        if (conflictCols) {
          const dup = rows.find((r) => conflictCols!.every((c) => r[c] === pendingInsert![c]));
          if (dup) return [];
        }
        rows.push(pendingInsert);
        return [pendingInsert];
      },
      then(resolve: (val: any) => void, reject?: (err: any) => void) {
        if (pendingUpdate) {
          return Promise.resolve(applyUpdate().length).then(resolve, reject);
        }
        if (pendingInsert) {
          return builder.returning().then(resolve, reject);
        }
        return Promise.resolve(matchRows()).then(resolve, reject);
      },
    };
    return builder;
  }

  const trxFn: any = (tableName: string) => makeBuilder(tableName);
  trxFn.client = { config: { client: 'pg' } };
  trxFn.raw = (sql: string) => sql;
  return trxFn as Knex.Transaction;
}

describe('delegationMutationGuard pure helpers', () => {
  it('detects authority expiry strictly at authority_expires_at <= now', () => {
    expect(isDelegationAuthorityExpired({ state: 'open', authority_expires_at: FUTURE }, NOW)).toBe(false);
    expect(isDelegationAuthorityExpired({ state: 'open', authority_expires_at: NOW }, NOW)).toBe(true);
    expect(isDelegationAuthorityExpired({ state: 'open', authority_expires_at: PAST }, NOW)).toBe(true);
    expect(isDelegationAuthorityExpired({ state: 'expired', authority_expires_at: FUTURE }, NOW)).toBe(true);
  });

  it('blocks renewal on terminal state, unpublished, active reservation, outside mismatch, reconciliation flag, pending commands, and balance divergence', () => {
    const clean = makeDelegation({ state: 'expired', effective_amount_minor: 10000, pending_amount_minor: null });

    expect(
      evaluateRenewalPreconditions({
        delegation: clean,
        activeReservations: [],
        openCommands: [],
      }),
    ).toEqual({ allowed: true });

    expect(
      evaluateRenewalPreconditions({
        delegation: { ...clean, state: 'paid' },
        activeReservations: [],
        openCommands: [],
      }),
    ).toMatchObject({ allowed: false, code: 'renewal_terminal_state' });

    expect(
      evaluateRenewalPreconditions({
        delegation: { ...clean, remote_request_id: null },
        activeReservations: [],
        openCommands: [],
      }),
    ).toMatchObject({ allowed: false, code: 'renewal_awaiting_remote_publish' });

    expect(
      evaluateRenewalPreconditions({
        delegation: clean,
        activeReservations: [{ status: 'confirmed' }],
        openCommands: [],
      }),
    ).toMatchObject({ allowed: false, code: 'renewal_blocked_active_reservation' });

    expect(
      evaluateRenewalPreconditions({
        delegation: {
          ...clean,
          coordination_state: {
            outside_settlement_mismatches: [
              {
                code: 'outside_payment_active_reservation',
                amount_minor: 5000,
                local_balance_after_minor: 5000,
                detected_at: NOW.toISOString(),
              },
            ],
          },
        },
        activeReservations: [],
        openCommands: [],
      }),
    ).toMatchObject({ allowed: false, code: 'renewal_blocked_outside_settlement_mismatch' });

    expect(
      evaluateRenewalPreconditions({
        delegation: { ...clean, coordination_state: { reconciliation_required: true } },
        activeReservations: [],
        openCommands: [],
      }),
    ).toMatchObject({ allowed: false, code: 'renewal_blocked_reconciliation_required' });

    expect(
      evaluateRenewalPreconditions({
        delegation: clean,
        activeReservations: [],
        openCommands: [
          { command_id: 'c1', operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND, status: 'pending' },
        ],
      }),
    ).toMatchObject({ allowed: false, code: 'renewal_blocked_unreconciled_changes' });

    expect(
      evaluateRenewalPreconditions({
        delegation: { ...clean, effective_amount_minor: 10000, pending_amount_minor: 7500 },
        activeReservations: [],
        openCommands: [],
      }),
    ).toMatchObject({ allowed: false, code: 'renewal_blocked_unreconciled_changes' });
  });

  it('clears pending_amount_minor when remote PaymentRequest or lifecycle event aligns, and flags remote_already_settled on conflict', () => {
    const existing = makeDelegation({
      effective_amount_minor: 10000,
      pending_amount_minor: 7500,
      coordination_state: { pending_action: 'amend_pending' },
    });
    const aligned = buildDelegationPatchFromRemoteRequest(existing, makeRemoteRequest({ amount: 7500, amount_remaining: 7500 }), NOW.toISOString(), {
      clearAmendPending: true,
    });
    expect(aligned.effective_amount_minor).toBe(7500);
    expect(aligned.pending_amount_minor).toBeNull();
    expect(aligned.coordination_state?.pending_action).toBeNull();

    const paidConflict = buildDelegationPatchFromLifecycleEvent(
      existing,
      {
        request_id: 'pr_100',
        revision: 5,
        state: 'paid',
        amount: 10000,
        amount_remaining: 0,
        authority_until: FUTURE.toISOString(),
      },
      NOW.toISOString(),
    );
    expect(paidConflict.coordination_state?.reconciliation_required).toBe(true);
    expect(paidConflict.coordination_state?.blocked_reason).toBe('remote_already_settled');
  });
});

describe('guardAlgaPayDelegatedInvoiceMutationInTx decision matrix', () => {
  it('is a fast no-op for non-delegated invoices', async () => {
    const state: FakeDbState = { delegations: [], reservations: [], outbox: [], connections: [] };
    const trx = createFakeTrx(state);

    const res = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx,
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'credit_apply',
      totalAmount: 10000,
      creditApplied: 2500,
      totalPaid: 0,
      now: NOW,
    });
    expect(res).toEqual({ delegated: false, allowed: true });
    expect(state.outbox).toHaveLength(0);
  });

  it('always blocks hard_delete on delegated invoices', async () => {
    const state: FakeDbState = {
      delegations: [makeDelegation()],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
    };
    const trx = createFakeTrx(state);

    const res = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx,
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'hard_delete',
      now: NOW,
    });
    expect(res).toMatchObject({
      delegated: true,
      allowed: false,
      code: 'delegated_delete_forbidden',
    });
  });

  it.each([
    'credit_apply',
    'void',
    'unfinalize',
    'manual_item_edit',
    'payment_reversal',
    'refund',
    'header_edit',
    'tax_source_change',
    'status_change',
  ] as const)('blocks conflicting %s when an active attempt reservation exists', async (mutationKind) => {
    const state: FakeDbState = {
      delegations: [makeDelegation()],
      reservations: [makeReservation({ status: 'reserved' })],
      outbox: [],
      connections: [makeConnection()],
    };
    const trx = createFakeTrx(state);

    await expect(
      assertAlgaPayDelegatedInvoiceMutationAllowedInTx({
        trx,
        tenant: TENANT,
        invoiceId: INVOICE_ID,
        mutationKind,
        totalAmount: 10000,
        creditApplied: 2500,
        totalPaid: 0,
        targetStatus: 'overdue',
        now: NOW,
      }),
    ).rejects.toBeInstanceOf(AlgaPayDelegationMutationBlockedError);
    expect(state.outbox).toHaveLength(0);
  });

  it('accepts outside_payment immediately during an active reservation, flags mismatch, and records connection discrepancy', async () => {
    const state: FakeDbState = {
      delegations: [makeDelegation()],
      reservations: [makeReservation({ status: 'confirmed' })],
      outbox: [],
      connections: [makeConnection()],
    };
    const trx = createFakeTrx(state);

    const res = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx,
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'outside_payment',
      totalAmount: 10000,
      creditApplied: 0,
      totalPaid: 10000,
      outsidePayment: { paymentId: 'pay-1', method: 'check', amountMinor: 10000 },
      now: NOW,
    });

    expect(res).toMatchObject({
      delegated: true,
      allowed: true,
      action: 'flagged_reconciliation',
      reconciliationRequired: true,
      pendingAmountMinor: 0,
      effectiveAmountMinor: 10000,
    });
    expect(state.outbox).toHaveLength(0);
    expect(state.delegations[0].pending_amount_minor).toBe(0);
    expect(state.delegations[0].coordination_state?.reconciliation_required).toBe(true);
    expect(state.delegations[0].coordination_state?.outside_settlement_mismatches?.[0]?.code).toBe(
      'outside_payment_active_reservation',
    );
    expect(state.connections[0].capabilities?.sync?.discrepancies?.[0]?.code).toBe(
      'outside_payment_active_reservation',
    );
  });

  it('accepts outside_payment with usable authority and enqueues amend (partial) or withdraw (settled)', async () => {
    // Partial check payment -> amend
    const partialState: FakeDbState = {
      delegations: [makeDelegation()],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
    };
    const partialRes = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(partialState),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'outside_payment',
      totalAmount: 10000,
      creditApplied: 0,
      totalPaid: 4000,
      outsidePayment: { paymentId: 'pay-1', method: 'check', amountMinor: 4000 },
      now: NOW,
    });
    expect(partialRes).toMatchObject({
      allowed: true,
      action: 'enqueued_amend',
      pendingAmountMinor: 6000,
    });
    expect(partialState.outbox[0]).toMatchObject({
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
      payload: expect.objectContaining({ version: 1, amount: 6000, if_match_revision: 3 }),
    });

    // Full check payment -> withdraw
    const fullState: FakeDbState = {
      delegations: [makeDelegation()],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
    };
    const fullRes = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(fullState),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'outside_payment',
      totalAmount: 10000,
      creditApplied: 0,
      totalPaid: 10000,
      outsidePayment: { paymentId: 'pay-2', method: 'check', amountMinor: 10000 },
      now: NOW,
    });
    expect(fullRes).toMatchObject({
      allowed: true,
      action: 'enqueued_withdraw',
      pendingAmountMinor: 0,
    });
    expect(fullState.outbox[0].operation).toBe(ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW);
  });

  it('flags outside_payment overpayment, authority expiry, and offline connection without rejecting payment', async () => {
    const expiredState: FakeDbState = {
      delegations: [makeDelegation({ authority_expires_at: PAST })],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
    };
    const expiredRes = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(expiredState),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'outside_payment',
      totalAmount: 10000,
      creditApplied: 0,
      totalPaid: 5000,
      outsidePayment: { method: 'check', amountMinor: 5000 },
      now: NOW,
    });
    expect(expiredRes).toMatchObject({ allowed: true, action: 'flagged_reconciliation', reconciliationRequired: true });
    expect(expiredState.delegations[0].coordination_state?.outside_settlement_mismatches?.[0]?.code).toBe(
      'outside_payment_authority_expired',
    );

    const overpaidState: FakeDbState = {
      delegations: [makeDelegation()],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
    };
    const overpaidRes = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(overpaidState),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'outside_payment',
      totalAmount: 10000,
      creditApplied: 0,
      totalPaid: 12000,
      outsidePayment: { method: 'wire', amountMinor: 12000 },
      now: NOW,
    });
    expect(overpaidRes).toMatchObject({ allowed: true, reconciliationRequired: true });
    expect(overpaidState.delegations[0].coordination_state?.outside_settlement_mismatches?.[0]?.code).toBe(
      'outside_payment_overpayment',
    );
  });

  it('handles credit_apply: partial amends, full withdraws, expired authority defers without dispatching, and pre-publish updates cleanly', async () => {
    // 1. Partial credit with usable authority -> amend
    const s1: FakeDbState = {
      delegations: [makeDelegation()],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
    };
    const r1 = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(s1),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'credit_apply',
      totalAmount: 10000,
      creditApplied: 3000,
      totalPaid: 0,
      now: NOW,
    });
    expect(r1).toMatchObject({
      allowed: true,
      action: 'enqueued_amend',
      pendingAmountMinor: 7000,
    });

    // 2. Full credit -> withdraw
    const s2: FakeDbState = {
      delegations: [makeDelegation()],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
    };
    const r2 = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(s2),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'credit_apply',
      totalAmount: 10000,
      creditApplied: 10000,
      totalPaid: 0,
      now: NOW,
    });
    expect(r2).toMatchObject({
      allowed: true,
      action: 'enqueued_withdraw',
      pendingAmountMinor: 0,
    });

    // 3. Expired authority -> queues authority_update_pending without enqueuing amend
    const s3: FakeDbState = {
      delegations: [makeDelegation({ authority_expires_at: PAST })],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
    };
    const r3 = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(s3),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'credit_apply',
      totalAmount: 10000,
      creditApplied: 2000,
      totalPaid: 0,
      now: NOW,
    });
    expect(r3).toMatchObject({
      allowed: true,
      action: 'queued_authority_update',
      pendingAmountMinor: 8000,
      reconciliationRequired: true,
    });
    expect(s3.outbox).toHaveLength(0);
    expect(s3.delegations[0].coordination_state?.pending_action).toBe('authority_update_pending');

    // 4. Unsent pre-publish (attempt_count === 0) on full credit cancels publish & marks withdrawn
    const s4: FakeDbState = {
      delegations: [makeDelegation({ remote_request_id: null, state: 'pending', effective_amount_minor: null, pending_amount_minor: 10000 })],
      reservations: [],
      outbox: [makeOutboxRow({ attempt_count: 0, status: 'pending' })],
      connections: [makeConnection()],
    };
    const r4 = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(s4),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'credit_apply',
      totalAmount: 10000,
      creditApplied: 10000,
      totalPaid: 0,
      now: NOW,
    });
    expect(r4).toMatchObject({ allowed: true, action: 'withdrawn_pre_publish' });
    expect(s4.outbox[0].status).toBe('cancelled');
    expect(s4.delegations[0].state).toBe('withdrawn');

    // 5. In-flight pre-publish (attempt_count > 0) MUST NOT cancel publish blindly; enqueues withdraw
    const s5: FakeDbState = {
      delegations: [makeDelegation({ remote_request_id: null, state: 'pending' })],
      reservations: [],
      outbox: [makeOutboxRow({ attempt_count: 1, status: 'in_flight' })],
      connections: [makeConnection()],
    };
    const r5 = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(s5),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'void',
      reason: 'Customer cancelled',
      now: NOW,
    });
    expect(r5).toMatchObject({
      allowed: true,
      action: 'enqueued_withdraw',
    });
    expect(s5.outbox[0].status).toBe('in_flight');
    expect(s5.outbox[1].operation).toBe(ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW);
  });

  it('T023: refreshes delegated amount/version and invalidates hosted_url after credit, reversal, void and refund mutations', async () => {
    const scenarios: Array<{
      label: string;
      mutationKind: 'credit_apply' | 'payment_reversal' | 'refund' | 'void';
      state: FakeDbState;
      run: (state: FakeDbState) => Promise<any>;
      expectedPending: number;
      expectedAction: string;
    }> = [];

    const makeState = () => ({
      delegations: [
        makeDelegation({
          effective_amount_minor: 10000,
          pending_amount_minor: null,
          coordination_state: { pending_local_change_version: 4 },
        }),
      ],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
    });

    for (const mutationKind of ['credit_apply', 'payment_reversal', 'refund'] as const) {
      const state = makeState();
      scenarios.push({
        label: mutationKind,
        mutationKind,
        state,
        run: () =>
          guardAlgaPayDelegatedInvoiceMutationInTx({
            trx: createFakeTrx(state),
            tenant: TENANT,
            invoiceId: INVOICE_ID,
            mutationKind,
            totalAmount: 10000,
            creditApplied: mutationKind === 'credit_apply' ? 3000 : 0,
            totalPaid: mutationKind === 'payment_reversal' || mutationKind === 'refund' ? 3000 : 0,
            now: NOW,
          }),
        expectedPending: 7000,
        expectedAction: 'enqueued_amend',
      });
    }

    const voidState = makeState();
    scenarios.push({
      label: 'void',
      mutationKind: 'void',
      state: voidState,
      run: () =>
        guardAlgaPayDelegatedInvoiceMutationInTx({
          trx: createFakeTrx(voidState),
          tenant: TENANT,
          invoiceId: INVOICE_ID,
          mutationKind: 'void',
          reason: 'Customer cancelled',
          now: NOW,
        }),
      expectedPending: 0,
      expectedAction: 'enqueued_withdraw',
    });

    for (const scenario of scenarios) {
      const res = await scenario.run(scenario.state);
      expect(res, scenario.label).toMatchObject({
        allowed: true,
        action: scenario.expectedAction,
        pendingAmountMinor: scenario.expectedPending,
      });
      const delegation = scenario.state.delegations[0];
      expect(Number(delegation.pending_amount_minor), scenario.label).toBe(scenario.expectedPending);
      expect(delegation.hosted_url, scenario.label).toBeNull();
      expect(delegation.coordination_state?.pending_local_change_version, scenario.label).toBe(5);
      expect(delegation.coordination_state?.last_local_mutation_kind, scenario.label).toBe(
        scenario.mutationKind,
      );
    }
  });

  it('T023: suppresses hosted_url restoration while a pending local balance amendment remains, then restores when aligned', () => {
    const existing = makeDelegation({
      effective_amount_minor: 10000,
      pending_amount_minor: 7000,
      coordination_state: { pending_action: 'amend_pending', pending_local_change_version: 1 },
      hosted_url: null,
    });

    const staleRemotePatch = buildDelegationPatchFromRemoteRequest(
      existing,
      makeRemoteRequest({ amount: 10000, amount_remaining: 10000, revision: 4 }),
      NOW.toISOString(),
    );
    expect(staleRemotePatch.hosted_url).toBeUndefined();
    expect(staleRemotePatch.pending_amount_minor).toBe(7000);
    expect(staleRemotePatch.coordination_state?.pending_action).toBe('amend_pending');

    const alignedPatch = buildDelegationPatchFromRemoteRequest(
      existing,
      makeRemoteRequest({ amount: 7000, amount_remaining: 7000, revision: 5 }),
      NOW.toISOString(),
      { clearAmendPending: true },
    );
    expect(alignedPatch.hosted_url).toBe('https://sandbox.pay.algapay.com/r/prtok_100');
    expect(alignedPatch.pending_amount_minor).toBeNull();
    expect(alignedPatch.coordination_state?.pending_action).toBeNull();
  });

  it('queues pending revocation on unfinalize of an active delegation and allows unfinalize once withdrawn', async () => {
    const activeState: FakeDbState = {
      delegations: [makeDelegation({ state: 'open' })],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
    };
    const blocked = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(activeState),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'unfinalize',
      now: NOW,
    });
    expect(blocked).toMatchObject({
      delegated: true,
      allowed: false,
      code: 'unfinalize_revocation_pending',
      pendingRevocationQueued: true,
    });
    expect(activeState.outbox[0].operation).toBe(ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW);
    expect(activeState.delegations[0].coordination_state?.pending_action).toBe('withdraw_pending');

    // Once withdrawn, unfinalize proceeds cleanly.
    const withdrawnState: FakeDbState = {
      delegations: [makeDelegation({ state: 'withdrawn', effective_amount_minor: 0 })],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
    };
    const allowed = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(withdrawnState),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'unfinalize',
      now: NOW,
    });
    expect(allowed).toMatchObject({ delegated: true, allowed: true });
  });

  it('findAlgaPayVoidBlocker detects active reservations and remote paid state', async () => {
    const reservedState: FakeDbState = {
      delegations: [makeDelegation()],
      reservations: [makeReservation({ status: 'confirmed' })],
      outbox: [],
      connections: [],
    };
    expect(await findAlgaPayVoidBlocker(createFakeTrx(reservedState), TENANT, INVOICE_ID)).toMatchObject({
      code: 'active_attempt_reservation',
    });

    const paidState: FakeDbState = {
      delegations: [makeDelegation({ state: 'paid' })],
      reservations: [],
      outbox: [],
      connections: [],
    };
    expect(await findAlgaPayVoidBlocker(createFakeTrx(paidState), TENANT, INVOICE_ID)).toMatchObject({
      code: 'remote_already_settled',
    });
  });

  it('suppresses overdue transitions (status_change & header_edit) while an ACH/AlgaPay payment is pending', async () => {
    const pendingState: FakeDbState = {
      delegations: [
        makeDelegation({
          state: 'collection_pending',
          coordination_state: {
            pending_payment: {
              payment_id: 'pay_pending_1',
              transaction_id: 'txn_pending_1',
              amount_minor: 10000,
              currency: 'USD',
              method: 'ach_debit',
              started_at: NOW.toISOString(),
            },
          },
        }),
      ],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
    };

    const statusChangeRes = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(pendingState),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'status_change',
      targetStatus: 'overdue',
      now: NOW,
    });
    expect(statusChangeRes).toMatchObject({
      delegated: true,
      allowed: false,
      code: 'payment_pending',
    });

    const headerEditOverdue = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(pendingState),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'header_edit',
      targetStatus: 'overdue',
      now: NOW,
    });
    expect(headerEditOverdue).toMatchObject({
      delegated: true,
      allowed: false,
      code: 'payment_pending',
    });

    // Once pending state clears (e.g. payment.failed), overdue transition is allowed again.
    const clearedState: FakeDbState = {
      delegations: [makeDelegation({ state: 'open', coordination_state: { pending_payment: null } })],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
    };
    const clearedRes = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(clearedState),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'status_change',
      targetStatus: 'overdue',
      now: NOW,
    });
    expect(clearedRes).toMatchObject({
      delegated: true,
      allowed: true,
    });
  });

  it('allows credit_apply during an open outside-refund hold on a paid delegation, while still blocking active reservations and pending payments', async () => {
    const openExternalRefund = {
      tenant: TENANT,
      connection_id: CONNECTION_ID,
      delegation_id: DELEGATION_ID,
      invoice_id: INVOICE_ID,
      discrepancy_id: '77777777-7777-4777-8777-777777777777',
      conflict_kind: 'other',
      dedupe_key: 'external_refund:txn_ref_1',
      status: 'open',
    };

    const heldState: FakeDbState = {
      delegations: [
        makeDelegation({
          state: 'paid',
          effective_amount_minor: 0,
          pending_amount_minor: 10000,
          hosted_url: 'https://sandbox.pay.algapay.com/r/prtok_old',
          coordination_state: {
            reconciliation_required: true,
            pending_action: 'reconciliation_required',
            blocked_reason: 'remote_already_settled',
            remote_amount_remaining_minor: 0,
          },
        }),
      ],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
      discrepancies: [openExternalRefund],
    };

    const partialCredit = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(heldState),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'credit_apply',
      currentBalanceDue: 10000,
      totalAmount: 50000,
      creditApplied: 3000,
      totalPaid: 40000,
      now: NOW,
    });
    expect(partialCredit).toMatchObject({
      delegated: true,
      allowed: true,
      action: 'noop',
      pendingAmountMinor: 7000,
      reconciliationRequired: true,
    });
    expect(heldState.outbox).toEqual([]);
    expect(heldState.delegations[0].hosted_url).toBeNull();
    expect(heldState.delegations[0].pending_amount_minor).toBe(7000);

    // Full credit to zero during an open outside-refund hold also succeeds as noop.
    const fullCredit = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(heldState),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'credit_apply',
      currentBalanceDue: 7000,
      totalAmount: 50000,
      creditApplied: 10000,
      totalPaid: 40000,
      now: NOW,
    });
    expect(fullCredit).toMatchObject({
      delegated: true,
      allowed: true,
      action: 'noop',
      pendingAmountMinor: 0,
    });
    expect(heldState.outbox).toEqual([]);

    // Active attempt reservation still blocks credit_apply even with an open outside-refund hold.
    const withReservation: FakeDbState = {
      ...heldState,
      reservations: [makeReservation()],
    };
    const blockedByRes = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(withReservation),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'credit_apply',
      currentBalanceDue: 10000,
      totalAmount: 50000,
      creditApplied: 3000,
      totalPaid: 40000,
      now: NOW,
    });
    expect(blockedByRes).toMatchObject({
      delegated: true,
      allowed: false,
      code: 'active_attempt_reservation',
    });

    // Pending payment (e.g. ACH processing) still blocks credit_apply even with an open hold.
    const withPendingPayment: FakeDbState = {
      ...heldState,
      delegations: [
        makeDelegation({
          state: 'collection_pending',
          coordination_state: { pending_payment: { transaction_id: 'txn_p', allocation_id: 'alloc_p', method: 'ach_debit', amount_minor: 10000, currency: 'USD', started_at: NOW.toISOString() } },
        }),
      ],
    };
    const blockedByPending = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(withPendingPayment),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'credit_apply',
      currentBalanceDue: 10000,
      totalAmount: 50000,
      creditApplied: 3000,
      totalPaid: 40000,
      now: NOW,
    });
    expect(blockedByPending).toMatchObject({
      delegated: true,
      allowed: false,
      code: 'delegation_state_conflict',
    });

    // Once the outside-refund hold is resolved, credit_apply on a paid delegation is rejected again.
    const resolvedState: FakeDbState = {
      ...heldState,
      discrepancies: [{ ...openExternalRefund, status: 'resolved' }],
    };
    const blockedAfterResolve = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(resolvedState),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'credit_apply',
      currentBalanceDue: 10000,
      totalAmount: 50000,
      creditApplied: 3000,
      totalPaid: 40000,
      now: NOW,
    });
    expect(blockedAfterResolve).toMatchObject({
      delegated: true,
      allowed: false,
      code: 'remote_already_settled',
    });
  });

  it('keeps credit_apply to zero as a local noop with zero outbox commands while an outside-refund hold is open on a partially_paid delegation', async () => {
    const heldPartiallyPaid: FakeDbState = {
      delegations: [
        makeDelegation({
          state: 'partially_paid',
          effective_amount_minor: 30000,
          pending_amount_minor: 35000,
          hosted_url: 'https://sandbox.pay.algapay.com/r/prtok_partial',
          coordination_state: {
            remote_amount_paid_minor: 20000,
            remote_amount_remaining_minor: 30000,
          },
        }),
      ],
      reservations: [],
      outbox: [],
      connections: [makeConnection()],
      discrepancies: [
        {
          tenant: TENANT,
          connection_id: CONNECTION_ID,
          delegation_id: DELEGATION_ID,
          invoice_id: INVOICE_ID,
          discrepancy_id: '77777777-7777-4777-8777-777777777778',
          conflict_kind: 'other',
          dedupe_key: 'external_refund:txn_partial_1',
          status: 'open',
        },
      ],
    };

    const fullCreditToZero = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: createFakeTrx(heldPartiallyPaid),
      tenant: TENANT,
      invoiceId: INVOICE_ID,
      mutationKind: 'credit_apply',
      currentBalanceDue: 35000,
      totalAmount: 50000,
      creditApplied: 35000,
      totalPaid: 15000,
      now: NOW,
    });

    expect(fullCreditToZero).toMatchObject({
      delegated: true,
      allowed: true,
      action: 'noop',
      pendingAmountMinor: 0,
      effectiveAmountMinor: 30000,
    });
    expect(heldPartiallyPaid.outbox).toEqual([]);
    expect(heldPartiallyPaid.delegations[0].hosted_url).toBeNull();
    expect(heldPartiallyPaid.delegations[0].pending_amount_minor).toBe(0);
    expect(heldPartiallyPaid.delegations[0].state).toBe('partially_paid');
  });
});
