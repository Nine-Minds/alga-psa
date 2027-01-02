import { describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import {
  ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
  buildAlgaPayWithdrawIdempotencyKey,
  deriveAlgaPayInitiatorRef,
} from '../../src/services/algapay/delegationMutationGuard';
import {
  ALGAPAY_EXTERNAL_REFUND_RESUME,
  createAlgaPayExternalRefundResumeHandler,
  externalRefundResumeKey,
  isStaffResolvedExternalRefund,
  matchesPostedRequestAmountPaid,
  queueExternalRefundResumeInTx,
} from '../../src/services/algapay/externalRefundResume';
import { createKnexAlgaPaySyncTx } from '../../src/services/algapay/syncStore';
import { createMemoryStore } from './memoryStore';

const TENANT = '11111111-1111-4111-8111-111111111111';
const INVOICE_ID = '22222222-2222-4222-8222-222222222222';
const DELEGATION_ID = '33333333-3333-4333-8333-333333333333';
const CONNECTION_ID = '44444444-4444-4444-8444-444444444444';
const ACTOR_ID = '55555555-5555-4555-8555-555555555555';
const DISC_1 = '66666666-6666-4666-8666-666666666666';
const DISC_2 = '77777777-7777-4777-8777-777777777777';
const CMD_1 = '88888888-8888-4888-8888-888888888888';
const NOW = new Date('2026-12-20T12:00:00.000Z');

interface FakeState {
  invoices: Array<Record<string, any>>;
  payments: Array<Record<string, any>>;
  delegations: Array<Record<string, any>>;
  discrepancies: Array<Record<string, any>>;
  outbox: Array<Record<string, any>>;
  adjustments?: Array<Record<string, any>>;
  legs?: Array<Record<string, any>>;
}

function createFakeTrx(state: FakeState): Knex.Transaction {
  const getTable = (name: string): Array<Record<string, any>> => {
    switch (name) {
      case 'invoices':
        return state.invoices;
      case 'invoice_payments':
        return state.payments;
      case 'algapay_invoice_delegations':
        return state.delegations;
      case 'algapay_reconciliation_discrepancies':
        return state.discrepancies;
      case 'algapay_command_outbox':
        return state.outbox;
      case 'algapay_adjustments':
        return state.adjustments ?? [];
      case 'algapay_adjustment_legs':
        return state.legs ?? [];
      default:
        return [];
    }
  };

  function makeBuilder(tableName: string) {
    const filters: Array<(row: Record<string, any>) => boolean> = [];
    let pendingInsert: Record<string, any> | null = null;
    let pendingUpdate: Record<string, any> | null = null;
    let conflictCols: string[] | null = null;
    let ignoreConflict = false;
    let sumField: string | null = null;

    const normalizeCol = (col: string) => (col.includes('.') ? col.split('.').pop()! : col);
    const matchRows = () => getTable(tableName).filter(row => filters.every(fn => fn(row)));

    const applyUpdate = () => {
      const rows = matchRows();
      for (const row of rows) {
        for (const [k, v] of Object.entries(pendingUpdate ?? {})) {
          if (typeof v === 'string' && (k === 'payload' || k === 'coordination_state')) {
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

    const execute = async () => {
      if (pendingInsert) {
        const table = getTable(tableName);
        const draft = pendingInsert;
        pendingInsert = null;
        if (conflictCols && ignoreConflict) {
          const dup = table.find(row => conflictCols!.every(col => row[col] === draft[col]));
          if (dup) return [];
        }
        const inserted = { ...draft };
        if (tableName === 'algapay_command_outbox' && !inserted.command_id) {
          inserted.command_id = `00000000-0000-4000-8000-${String(table.length + 1).padStart(12, '0')}`;
        }
        table.push(inserted);
        return [inserted];
      }
      if (pendingUpdate) {
        return applyUpdate();
      }
      return matchRows();
    };

    const builder: any = {
      where(cond: Record<string, any> | string, opOrVal?: any, maybeVal?: any) {
        if (typeof cond === 'string') {
          const key = normalizeCol(cond);
          if (maybeVal !== undefined && String(opOrVal).toLowerCase() === 'like') {
            const prefix = String(maybeVal).replace(/%$/, '');
            filters.push(row => typeof row[key] === 'string' && row[key].startsWith(prefix));
          } else {
            filters.push(row => row[key] === opOrVal);
          }
        } else if (cond && typeof cond === 'object') {
          filters.push(row => Object.entries(cond).every(([k, v]) => row[normalizeCol(k)] === v));
        }
        return builder;
      },
      whereNot(col: string, val: any) {
        const key = normalizeCol(col);
        filters.push(row => row[key] !== val);
        return builder;
      },
      whereIn(col: string, vals: any[]) {
        const key = normalizeCol(col);
        filters.push(row => vals.includes(row[key]));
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
      sum(expr: string) {
        sumField = expr.split(/\s+/)[0];
        return builder;
      },
      insert(rawRow: Record<string, any> | Record<string, any>[]) {
        const row = Array.isArray(rawRow) ? rawRow[0] : rawRow;
        pendingInsert = { ...row };
        if (typeof pendingInsert.payload === 'string') {
          pendingInsert.payload = JSON.parse(pendingInsert.payload);
        }
        return builder;
      },
      update(patch: Record<string, any>) {
        pendingUpdate = patch;
        return builder;
      },
      onConflict(cols: string[]) {
        conflictCols = cols;
        return builder;
      },
      ignore() {
        ignoreConflict = true;
        return builder;
      },
      returning() {
        return execute();
      },
      async first() {
        if (sumField) {
          const total = matchRows().reduce((acc, row) => acc + Number(row[sumField!] ?? 0), 0);
          return { total };
        }
        return matchRows()[0];
      },
      then(resolve: (val: any) => any, reject?: (err: any) => any) {
        return execute().then(resolve, reject);
      },
    };

    return builder;
  }

  const fn: any = (tableName: string) => makeBuilder(tableName);
  fn.isTransaction = true;
  return fn as Knex.Transaction;
}

function baseState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    invoices: [
      {
        tenant: TENANT,
        invoice_id: INVOICE_ID,
        client_id: '99999999-9999-4999-8999-999999999999',
        billing_profile_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        status: 'sent',
        finalized_at: NOW,
        invoice_type: 'standard',
        payment_method: 'card',
        currency_code: 'USD',
        total_amount: 50000,
        credit_applied: 0,
      },
    ],
    payments: [
      { tenant: TENANT, invoice_id: INVOICE_ID, amount: 50000 },
      { tenant: TENANT, invoice_id: INVOICE_ID, amount: -10000 },
    ],
    delegations: [
      {
        tenant: TENANT,
        connection_id: CONNECTION_ID,
        delegation_id: DELEGATION_ID,
        invoice_id: INVOICE_ID,
        remote_request_id: 'pr_1',
        revision: 1,
        state: 'paid',
        coordination_state: {
          reconciliation_required: true,
          blocked_reason: 'remote_already_settled',
        },
      },
    ],
    discrepancies: [
      {
        tenant: TENANT,
        connection_id: CONNECTION_ID,
        delegation_id: DELEGATION_ID,
        invoice_id: INVOICE_ID,
        discrepancy_id: DISC_1,
        conflict_kind: 'other',
        dedupe_key: 'external_refund:txn_ref_1',
        status: 'resolved',
        resolved_by: ACTOR_ID,
        resolved_at: NOW,
        history: [{ action: 'staff_resolved', at: NOW.toISOString(), actor_id: ACTOR_ID, note: 'Still owed.' }],
      },
    ],
    outbox: [],
    ...overrides,
  };
}

describe('externalRefundResume unit checks', () => {
  it('builds deterministic initial and successor idempotency keys', () => {
    expect(externalRefundResumeKey(DELEGATION_ID, DISC_1)).toBe(
      `external-refund-resume:${DELEGATION_ID}:${DISC_1}`,
    );
    expect(externalRefundResumeKey(DELEGATION_ID, DISC_1, CMD_1)).toBe(
      `external-refund-resume:${DELEGATION_ID}:after:${CMD_1}`,
    );
  });

  it('matches remote amount_paid against either gross posted payments or net of refunds', () => {
    const posted = { grossPaidMinor: 50000, netOfRefundsMinor: 40000 };
    expect(matchesPostedRequestAmountPaid(50000, posted)).toBe(true);
    expect(matchesPostedRequestAmountPaid(40000, posted)).toBe(true);
    expect(matchesPostedRequestAmountPaid(45000, posted)).toBe(false);
    expect(matchesPostedRequestAmountPaid(0, posted)).toBe(false);

    // Replacement request with no payments yet matches 0 only.
    expect(matchesPostedRequestAmountPaid(0, { grossPaidMinor: 0, netOfRefundsMinor: 0 })).toBe(true);
    expect(matchesPostedRequestAmountPaid(100, { grossPaidMinor: 0, netOfRefundsMinor: 0 })).toBe(false);
  });

  it('distinguishes staff-resolved external refunds from open and system-resolved items', () => {
    expect(
      isStaffResolvedExternalRefund({
        status: 'resolved',
        resolved_by: ACTOR_ID,
        history: [{ action: 'staff_resolved', at: NOW.toISOString(), actor_id: ACTOR_ID, note: 'ok' }],
      }),
    ).toBe(true);
    expect(
      isStaffResolvedExternalRefund({
        status: 'open',
        resolved_by: null,
        history: [{ action: 'external_refund_detected', at: NOW.toISOString(), actor_id: null, note: 'detected' }],
      }),
    ).toBe(false);
    expect(
      isStaffResolvedExternalRefund({
        status: 'resolved',
        resolved_by: null,
        history: [{ action: 'matched_refund_command', at: NOW.toISOString(), actor_id: null, note: 'matched' }],
      }),
    ).toBe(false);
  });

  it('enforces the externalRefundReplacement rotation permit in memoryStore', async () => {
    const mem = createMemoryStore(() => NOW);
    const { delegationId, connectionId } = await mem.store.transaction(TENANT, async tx => {
      const conn = await tx.insert(TENANT, {
        installation_ref: 'inst_1',
        tenant_ref: 'ten_1',
        status: 'ready',
        health: 'healthy',
        capabilities: {},
        grants: { granted: ['payment_requests:read', 'payment_requests:write'] },
      });
      const mapping = await tx.insertMapping(TENANT, {
        connection_id: conn.connection_id,
        merchant_ref: 'merch_1',
        provider: 'algapay',
        is_default: true,
      });
      const delegation = await tx.insertDelegation(TENANT, {
        connection_id: conn.connection_id,
        invoice_id: INVOICE_ID,
        mapping_id: mapping.mapping_id,
        merchant_ref: mapping.merchant_ref,
        provider: mapping.provider,
        remote_request_id: 'pr_old',
        revision: 2,
        state: 'paid',
        coordination_state: {
          repayment_retired_request_ids: ['pr_earlier'],
        },
      });
      return { delegationId: delegation.delegation_id, connectionId: conn.connection_id };
    });

    // Rejects wrong previousRequestId.
    await mem.store.transaction(TENANT, async tx => {
      const unchanged = await tx.updateDelegationReconciliation(TENANT, connectionId, delegationId, {
        externalRefundReplacement: { commandId: CMD_1, previousRequestId: 'pr_wrong' },
        remote_request_id: 'pr_new',
        revision: 3,
      });
      expect(unchanged.remote_request_id).toBe('pr_old');
    });

    // Rejects non-increasing revision.
    await mem.store.transaction(TENANT, async tx => {
      const unchanged = await tx.updateDelegationReconciliation(TENANT, connectionId, delegationId, {
        externalRefundReplacement: { commandId: CMD_1, previousRequestId: 'pr_old' },
        remote_request_id: 'pr_new',
        revision: 2,
      });
      expect(unchanged.remote_request_id).toBe('pr_old');
    });

    // Rejects rotating to a previously retired request ID.
    await mem.store.transaction(TENANT, async tx => {
      const unchanged = await tx.updateDelegationReconciliation(TENANT, connectionId, delegationId, {
        externalRefundReplacement: { commandId: CMD_1, previousRequestId: 'pr_old' },
        remote_request_id: 'pr_earlier',
        revision: 3,
      });
      expect(unchanged.remote_request_id).toBe('pr_old');
    });

    // Rejects when a repayment hold is active.
    await mem.store.transaction(TENANT, async tx => {
      await tx.updateDelegationReconciliation(TENANT, connectionId, delegationId, {
        coordination_state: {
          repayment_hold_adjustment_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          repayment_retired_request_ids: ['pr_earlier'],
        },
      });
      const unchanged = await tx.updateDelegationReconciliation(TENANT, connectionId, delegationId, {
        externalRefundReplacement: { commandId: CMD_1, previousRequestId: 'pr_old' },
        remote_request_id: 'pr_new',
        revision: 3,
      });
      expect(unchanged.remote_request_id).toBe('pr_old');
      // Clear repayment hold for valid rotation test below.
      await tx.updateDelegationReconciliation(TENANT, connectionId, delegationId, {
        coordination_state: {
          repayment_retired_request_ids: ['pr_earlier'],
        },
      });
    });

    // Permits valid external-refund rotation.
    await mem.store.transaction(TENANT, async tx => {
      const rotated = await tx.updateDelegationReconciliation(TENANT, connectionId, delegationId, {
        externalRefundReplacement: { commandId: CMD_1, previousRequestId: 'pr_old' },
        remote_request_id: 'pr_new',
        revision: 3,
        state: 'open',
        hosted_url: 'https://sandbox.pay.algapay.com/r/prtok_new',
        effective_amount_minor: 10000,
        pending_amount_minor: null,
        coordination_state: {
          external_refund_resume_command_id: CMD_1,
          repayment_retired_request_ids: ['pr_earlier', 'pr_old'],
          repayment_manual_request_revision: 3,
        },
      });
      expect(rotated.remote_request_id).toBe('pr_new');
      expect(rotated.revision).toBe(3);
      expect(rotated.hosted_url).toBe('https://sandbox.pay.algapay.com/r/prtok_new');
      expect('externalRefundReplacement' in rotated).toBe(false);
    });
  });

  it('queues one resume command with deterministic key and covered discrepancies, never freezing amount', async () => {
    const state = baseState({
      discrepancies: [
        {
          tenant: TENANT,
          connection_id: CONNECTION_ID,
          delegation_id: DELEGATION_ID,
          invoice_id: INVOICE_ID,
          discrepancy_id: DISC_1,
          conflict_kind: 'other',
          dedupe_key: 'external_refund:txn_ref_1',
          status: 'resolved',
          resolved_by: ACTOR_ID,
          resolved_at: new Date('2026-12-20T11:00:00.000Z'),
          history: [{ action: 'staff_resolved', at: NOW.toISOString(), actor_id: ACTOR_ID, note: '1' }],
        },
        {
          tenant: TENANT,
          connection_id: CONNECTION_ID,
          delegation_id: DELEGATION_ID,
          invoice_id: INVOICE_ID,
          discrepancy_id: DISC_2,
          conflict_kind: 'other',
          dedupe_key: 'external_refund:txn_ref_2',
          status: 'resolved',
          resolved_by: ACTOR_ID,
          resolved_at: NOW,
          history: [{ action: 'staff_resolved', at: NOW.toISOString(), actor_id: ACTOR_ID, note: '2' }],
        },
      ],
    });
    const trx = createFakeTrx(state);

    const first = await queueExternalRefundResumeInTx(trx, TENANT, INVOICE_ID, ACTOR_ID, NOW, {
      lastResolvedDiscrepancyId: DISC_2,
    });
    expect(first).toMatchObject({ queued: true, connectionId: CONNECTION_ID });
    expect(state.outbox).toHaveLength(1);
    expect(state.outbox[0]).toMatchObject({
      operation: ALGAPAY_EXTERNAL_REFUND_RESUME,
      idempotency_key: `external-refund-resume:${DELEGATION_ID}:${DISC_2}`,
      payload: {
        invoice_id: INVOICE_ID,
        actor_user_id: ACTOR_ID,
        last_resolved_discrepancy_id: DISC_2,
        covered_discrepancy_ids: [DISC_1, DISC_2],
      },
    });
    // Live balance must NOT be frozen in payload at enqueue time.
    expect(state.outbox[0].payload).not.toHaveProperty('amount');

    // Calling again deduplicates cleanly.
    const second = await queueExternalRefundResumeInTx(trx, TENANT, INVOICE_ID, ACTOR_ID, NOW, {
      lastResolvedDiscrepancyId: DISC_2,
    });
    expect(second.commandId).toBe(first.commandId);
    expect(state.outbox).toHaveLength(1);
  });

  it('queues nothing when preconditions are not met', async () => {
    // 1. Another open external_refund:* hold exists.
    const openHold = baseState();
    openHold.discrepancies.push({
      tenant: TENANT,
      connection_id: CONNECTION_ID,
      delegation_id: DELEGATION_ID,
      invoice_id: INVOICE_ID,
      discrepancy_id: DISC_2,
      conflict_kind: 'other',
      dedupe_key: 'external_refund:txn_ref_2',
      status: 'open',
      resolved_by: null,
      history: [],
    });
    expect(await queueExternalRefundResumeInTx(createFakeTrx(openHold), TENANT, INVOICE_ID, ACTOR_ID, NOW))
      .toEqual({ queued: false, reason: 'external_refund_hold_open' });

    // 2. Balance due is zero (credited to zero).
    const zeroBalance = baseState();
    zeroBalance.invoices[0].credit_applied = 10000;
    expect(await queueExternalRefundResumeInTx(createFakeTrx(zeroBalance), TENANT, INVOICE_ID, ACTOR_ID, NOW))
      .toEqual({ queued: false, reason: 'nothing_due' });

    // 3. Invoice is not collectible (void / offline / draft / credit_note).
    for (const patch of [
      { status: 'void' },
      { status: 'draft' },
      { invoice_type: 'credit_note' },
      { payment_method: 'check' },
    ]) {
      const nonCollectible = baseState();
      Object.assign(nonCollectible.invoices[0], patch);
      expect(await queueExternalRefundResumeInTx(createFakeTrx(nonCollectible), TENANT, INVOICE_ID, ACTOR_ID, NOW))
        .toEqual({ queued: false, reason: 'invoice_not_collectible' });
    }

    // 4. No delegation exists.
    const noDelegation = baseState({ delegations: [] });
    expect(await queueExternalRefundResumeInTx(createFakeTrx(noDelegation), TENANT, INVOICE_ID, ACTOR_ID, NOW))
      .toEqual({ queued: false, reason: 'no_delegation' });

    // 5. Repayment hold is active.
    const repaymentHold = baseState();
    repaymentHold.delegations[0].coordination_state = {
      repayment_hold_adjustment_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    };
    expect(await queueExternalRefundResumeInTx(createFakeTrx(repaymentHold), TENANT, INVOICE_ID, ACTOR_ID, NOW))
      .toEqual({ queued: false, reason: 'repayment_hold_active' });

    // 6. System release only (`matched_refund_command`) queues nothing.
    const systemOnly = baseState({
      discrepancies: [
        {
          tenant: TENANT,
          connection_id: CONNECTION_ID,
          delegation_id: DELEGATION_ID,
          invoice_id: INVOICE_ID,
          discrepancy_id: DISC_1,
          conflict_kind: 'other',
          dedupe_key: 'external_refund:txn_ref_1',
          status: 'resolved',
          resolved_by: null,
          resolved_at: NOW,
          history: [{ action: 'matched_refund_command', at: NOW.toISOString(), actor_id: null, note: 'system' }],
        },
      ],
    });
    expect(await queueExternalRefundResumeInTx(createFakeTrx(systemOnly), TENANT, INVOICE_ID, ACTOR_ID, NOW))
      .toEqual({ queued: false, reason: 'no_unresumed_external_refund' });
  });

  it('queues payment_request.withdraw idempotently at $0 on a live non-terminal delegation once the last hold resolves, and respects all guards', async () => {
    const liveZeroState = (overrides: Partial<FakeState> = {}): FakeState => {
      const state = baseState({
        invoices: [
          {
            tenant: TENANT,
            invoice_id: INVOICE_ID,
            client_id: '99999999-9999-4999-8999-999999999999',
            billing_profile_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            status: 'paid',
            finalized_at: NOW,
            invoice_type: 'standard',
            payment_method: 'card',
            currency_code: 'USD',
            total_amount: 50000,
            credit_applied: 35000,
          },
        ],
        payments: [
          { tenant: TENANT, invoice_id: INVOICE_ID, amount: 20000 },
          { tenant: TENANT, invoice_id: INVOICE_ID, amount: -5000 },
        ],
        delegations: [
          {
            tenant: TENANT,
            connection_id: CONNECTION_ID,
            delegation_id: DELEGATION_ID,
            invoice_id: INVOICE_ID,
            remote_request_id: 'pr_partial_1',
            revision: 2,
            state: 'partially_paid',
            hosted_url: 'https://sandbox.pay.algapay.com/r/prtok_live',
            effective_amount_minor: 30000,
            pending_amount_minor: 0,
            coordination_state: {
              pending_local_change_version: 4,
              remote_amount_paid_minor: 20000,
              remote_amount_remaining_minor: 30000,
            },
          },
        ],
        ...overrides,
      });
      return state;
    };

    // 1. Live partially_paid delegation at $0 (status: 'paid') queues withdrawal, cancels unsent amend/renew, and deduplicates.
    const state = liveZeroState({
      outbox: [
        {
          tenant: TENANT,
          connection_id: CONNECTION_ID,
          delegation_id: DELEGATION_ID,
          command_id: '99999999-9999-4999-8999-000000000001',
          operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
          idempotency_key: 'amend:old',
          status: 'pending',
          attempt_count: 0,
          payload: {},
        },
        {
          tenant: TENANT,
          connection_id: CONNECTION_ID,
          delegation_id: DELEGATION_ID,
          command_id: '99999999-9999-4999-8999-000000000002',
          operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW,
          idempotency_key: 'renew:old',
          status: 'pending',
          attempt_count: 0,
          payload: {},
        },
      ],
    });
    const trx = createFakeTrx(state);
    const first = await queueExternalRefundResumeInTx(trx, TENANT, INVOICE_ID, ACTOR_ID, NOW, {
      lastResolvedDiscrepancyId: DISC_1,
    });
    expect(first).toMatchObject({ queued: true, connectionId: CONNECTION_ID });

    const withdraws = state.outbox.filter(cmd => cmd.operation === ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW);
    expect(withdraws).toHaveLength(1);
    expect(withdraws[0]).toMatchObject({
      command_id: first.commandId,
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
      idempotency_key: buildAlgaPayWithdrawIdempotencyKey(DELEGATION_ID, 2, 5),
      payload: {
        version: 1,
        invoice_id: INVOICE_ID,
        if_match_revision: 2,
        local_change_version: 5,
        requires_zero_balance: true,
        initiator_reference: deriveAlgaPayInitiatorRef(ACTOR_ID),
      },
    });
    expect(state.outbox.filter(cmd => cmd.operation !== ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW).every(
      cmd => cmd.status === 'cancelled' && cmd.last_error_code === 'superseded_by_withdrawal',
    )).toBe(true);
    expect(state.delegations[0]).toMatchObject({
      hosted_url: null,
      pending_amount_minor: 0,
      coordination_state: {
        pending_action: 'withdraw_pending',
        pending_local_change_version: 5,
        blocked_reason: null,
      },
    });

    // Re-calling while withdraw is pending reuses the open withdraw idempotently without bumping change version.
    const second = await queueExternalRefundResumeInTx(trx, TENANT, INVOICE_ID, ACTOR_ID, NOW, {
      lastResolvedDiscrepancyId: DISC_1,
    });
    expect(second).toEqual(first);
    expect(state.outbox.filter(cmd => cmd.operation === ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW)).toHaveLength(1);
    expect(state.delegations[0].coordination_state.pending_local_change_version).toBe(5);

    // 2. Another open external_refund:* hold still blocks withdrawal.
    const anotherHold = liveZeroState();
    anotherHold.discrepancies.push({
      tenant: TENANT,
      connection_id: CONNECTION_ID,
      delegation_id: DELEGATION_ID,
      invoice_id: INVOICE_ID,
      discrepancy_id: DISC_2,
      conflict_kind: 'other',
      dedupe_key: 'external_refund:txn_ref_2',
      status: 'open',
      resolved_by: null,
      history: [],
    });
    expect(await queueExternalRefundResumeInTx(createFakeTrx(anotherHold), TENANT, INVOICE_ID, ACTOR_ID, NOW))
      .toEqual({ queued: false, reason: 'external_refund_hold_open' });
    expect(anotherHold.outbox).toEqual([]);

    // 3. Terminal delegations ('paid' or 'withdrawn') at $0 queue nothing and return nothing_due.
    for (const terminalState of ['paid', 'withdrawn'] as const) {
      const terminal = liveZeroState();
      terminal.delegations[0].state = terminalState;
      expect(await queueExternalRefundResumeInTx(createFakeTrx(terminal), TENANT, INVOICE_ID, ACTOR_ID, NOW))
        .toEqual({ queued: false, reason: 'nothing_due' });
      expect(terminal.outbox).toEqual([]);
    }

    // 4. Repayment hold active at $0 queues nothing.
    const repHeld = liveZeroState();
    repHeld.delegations[0].coordination_state.repayment_hold_adjustment_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    expect(await queueExternalRefundResumeInTx(createFakeTrx(repHeld), TENANT, INVOICE_ID, ACTOR_ID, NOW))
      .toEqual({ queued: false, reason: 'repayment_hold_active' });
    expect(repHeld.outbox).toEqual([]);

    // 5. System-only release (matched_refund_command) at $0 queues nothing.
    const sysOnly = liveZeroState({
      discrepancies: [
        {
          tenant: TENANT,
          connection_id: CONNECTION_ID,
          delegation_id: DELEGATION_ID,
          invoice_id: INVOICE_ID,
          discrepancy_id: DISC_1,
          conflict_kind: 'other',
          dedupe_key: 'external_refund:txn_ref_1',
          status: 'resolved',
          resolved_by: null,
          resolved_at: NOW,
          history: [{ action: 'matched_refund_command', at: NOW.toISOString(), actor_id: null, note: 'system' }],
        },
      ],
    });
    expect(await queueExternalRefundResumeInTx(createFakeTrx(sysOnly), TENANT, INVOICE_ID, ACTOR_ID, NOW))
      .toEqual({ queued: false, reason: 'no_unresumed_external_refund' });
    expect(sysOnly.outbox).toEqual([]);
  });

  it('enqueues payment_request.withdraw and never POSTs when resume_after_external_refund executes at $0 on a live delegation', async () => {
    const handler = createAlgaPayExternalRefundResumeHandler();

    const runHandler = async (state: FakeState) => {
      const trx = createFakeTrx(state);
      const createPaymentRequest = vi.fn();
      const getPaymentRequest = vi.fn();
      const withdrawPaymentRequest = vi.fn();
      const ctx = {
        tenant: TENANT,
        connectionId: CONNECTION_ID,
        command: {
          command_id: CMD_1,
          tenant: TENANT,
          connection_id: CONNECTION_ID,
          delegation_id: DELEGATION_ID,
          operation: ALGAPAY_EXTERNAL_REFUND_RESUME,
          idempotency_key: externalRefundResumeKey(DELEGATION_ID, DISC_1),
          status: 'in_flight',
          attempt_count: 1,
          payload: {
            invoice_id: INVOICE_ID,
            actor_user_id: ACTOR_ID,
            last_resolved_discrepancy_id: DISC_1,
            covered_discrepancy_ids: [DISC_1],
          },
        },
        collectionEnabled: true,
        referenceConfig: { installationId: 'inst-test', environment: 'sandbox' },
        clock: () => NOW,
        route: { writerGeneration: 1 },
        client: { createPaymentRequest, getPaymentRequest, withdrawPaymentRequest },
        store: {
          findDelegationById: async () => state.delegations[0] ?? null,
          connectionTransaction: async (_t: string, _c: string, fn: (tx: any) => Promise<any>) =>
            fn(createKnexAlgaPaySyncTx(trx, () => NOW)),
        },
      } as any;

      const result = await handler.execute(ctx);
      return { result, createPaymentRequest, getPaymentRequest, withdrawPaymentRequest };
    };

    // Live partially_paid delegation credited to $0 (status: 'paid'): queues withdrawal, cancels resume as nothing_due, zero POSTs.
    const liveState = baseState({
      invoices: [
        {
          tenant: TENANT,
          invoice_id: INVOICE_ID,
          client_id: '99999999-9999-4999-8999-999999999999',
          billing_profile_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'paid',
          finalized_at: NOW,
          invoice_type: 'standard',
          payment_method: 'card',
          currency_code: 'USD',
          total_amount: 50000,
          credit_applied: 35000,
        },
      ],
      payments: [
        { tenant: TENANT, invoice_id: INVOICE_ID, amount: 20000 },
        { tenant: TENANT, invoice_id: INVOICE_ID, amount: -5000 },
      ],
      delegations: [
        {
          tenant: TENANT,
          connection_id: CONNECTION_ID,
          delegation_id: DELEGATION_ID,
          invoice_id: INVOICE_ID,
          remote_request_id: 'pr_partial_1',
          revision: 3,
          state: 'partially_paid',
          hosted_url: 'https://sandbox.pay.algapay.com/r/prtok_live',
          effective_amount_minor: 30000,
          pending_amount_minor: 0,
          coordination_state: { pending_local_change_version: 2 },
        },
      ],
    });
    const liveRun = await runHandler(liveState);
    expect(liveRun.result).toEqual({ outcome: 'cancelled', errorCode: 'nothing_due' });
    expect(liveRun.createPaymentRequest).not.toHaveBeenCalled();
    expect(liveRun.getPaymentRequest).not.toHaveBeenCalled();
    expect(liveState.outbox).toHaveLength(1);
    expect(liveState.outbox[0]).toMatchObject({
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
      payload: {
        invoice_id: INVOICE_ID,
        if_match_revision: 3,
        local_change_version: 3,
        requires_zero_balance: true,
      },
    });
    expect(liveState.delegations[0]).toMatchObject({
      hosted_url: null,
      pending_amount_minor: 0,
      coordination_state: { pending_action: 'withdraw_pending', pending_local_change_version: 3 },
    });

    // If a new external_refund:* hold is open at $0, handler defers instead of queueing a withdrawal.
    const heldState = baseState({
      invoices: [
        {
          tenant: TENANT,
          invoice_id: INVOICE_ID,
          client_id: '99999999-9999-4999-8999-999999999999',
          billing_profile_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'paid',
          finalized_at: NOW,
          invoice_type: 'standard',
          payment_method: 'card',
          currency_code: 'USD',
          total_amount: 50000,
          credit_applied: 35000,
        },
      ],
      payments: [
        { tenant: TENANT, invoice_id: INVOICE_ID, amount: 20000 },
        { tenant: TENANT, invoice_id: INVOICE_ID, amount: -5000 },
      ],
      delegations: [
        {
          tenant: TENANT,
          connection_id: CONNECTION_ID,
          delegation_id: DELEGATION_ID,
          invoice_id: INVOICE_ID,
          remote_request_id: 'pr_partial_1',
          revision: 3,
          state: 'partially_paid',
          coordination_state: {},
        },
      ],
      discrepancies: [
        {
          tenant: TENANT,
          connection_id: CONNECTION_ID,
          delegation_id: DELEGATION_ID,
          invoice_id: INVOICE_ID,
          discrepancy_id: DISC_2,
          conflict_kind: 'other',
          dedupe_key: 'external_refund:txn_ref_2',
          status: 'open',
          resolved_by: null,
          history: [],
        },
      ],
    });
    const heldRun = await runHandler(heldState);
    expect(heldRun.result).toEqual({ outcome: 'defer', errorCode: 'external_refund_held', delayMs: 60_000 });
    expect(heldState.outbox).toEqual([]);
    expect(heldRun.createPaymentRequest).not.toHaveBeenCalled();

    // Terminal delegation ('paid') at $0 cancels with nothing_due and queues no withdrawal.
    const paidState = baseState({
      invoices: [
        {
          tenant: TENANT,
          invoice_id: INVOICE_ID,
          client_id: '99999999-9999-4999-8999-999999999999',
          billing_profile_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'paid',
          finalized_at: NOW,
          invoice_type: 'standard',
          payment_method: 'card',
          currency_code: 'USD',
          total_amount: 50000,
          credit_applied: 10000,
        },
      ],
    });
    const paidRun = await runHandler(paidState);
    expect(paidRun.result).toEqual({ outcome: 'cancelled', errorCode: 'nothing_due' });
    expect(paidState.outbox).toEqual([]);
    expect(paidRun.createPaymentRequest).not.toHaveBeenCalled();
  });
});
