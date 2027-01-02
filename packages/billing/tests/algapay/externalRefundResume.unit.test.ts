import { describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import {
  ALGAPAY_EXTERNAL_REFUND_RESUME,
  externalRefundResumeKey,
  isStaffResolvedExternalRefund,
  matchesPostedRequestAmountPaid,
  queueExternalRefundResumeInTx,
} from '../../src/services/algapay/externalRefundResume';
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
});
