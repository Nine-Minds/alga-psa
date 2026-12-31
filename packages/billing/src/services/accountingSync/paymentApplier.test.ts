import { describe, expect, it, vi, beforeEach } from 'vitest';

// These are single-call unit tests, so canned mocks suffice. For multi-step
// sequences against stateful QBO behavior (CDC replay, balances, races), use
// the simulator in ./testing/qboSimulator.ts — see ./testing/README.md.

// Mock recordExternalPayment/reverseExternalPayment before importing the module under test
vi.mock('./recordExternalPayment', () => ({
  recordExternalPayment: vi.fn(async () => ({ success: true, paymentId: 'pay-1', paymentRecorded: true })),
  reverseExternalPayment: vi.fn(async () => ({ success: true, paymentId: 'rev-1', paymentRecorded: true })),
  isNonPayableInvoiceStatus: (status: string | null | undefined) =>
    status === 'cancelled' || status === 'draft' || status === 'void',
  computeBalanceDue: vi.fn(
    ({ totalAmount, creditApplied, totalPaid }: { totalAmount: number; creditApplied: number; totalPaid: number }) =>
      totalAmount - creditApplied - totalPaid
  )
}));

import { applyExternalPaymentChange } from './paymentApplier';
import { emptyCycleStats } from './accountingSync.types';
import type { AccountingExternalChange } from '@alga-psa/types';
import { recordExternalPayment, reverseExternalPayment } from './recordExternalPayment';

function makeFakeLedger(existing: any = null, tombstoned: any[] = []) {
  const ledger: any = {
    findByExternalId: vi.fn(async (entityType?: string) => (entityType === 'credit_application' ? null : existing)),
    findTombstonedByExternalId: vi.fn(async () => tombstoned),
    findByAlgaId: vi.fn(async () => undefined),
    insert: vi.fn(async () => ({})),
    update: vi.fn(async () => undefined),
    withKnex: vi.fn()
  };
  // withKnex returns a new ledger-like object that shares insert/update
  ledger.withKnex.mockImplementation(() => ({
    insert: ledger.insert,
    update: ledger.update,
    findByExternalId: ledger.findByExternalId,
    findTombstonedByExternalId: ledger.findTombstonedByExternalId,
    findByAlgaId: ledger.findByAlgaId,
    withKnex: ledger.withKnex
  }));
  return ledger;
}

function makeFakeExceptions() {
  return {
    createOrUpdate: vi.fn(async () => ({ created: true })),
    resolve: vi.fn(async () => undefined)
  };
}

/** knex.transaction that immediately calls the callback with itself.
 *  Also handles table queries — defaults to returning a 'sent' (non-settled) invoice
 *  so the double-entry guard passes through in normal tests.
 */
function makeFakeKnex(invoiceRow: any = { status: 'sent', total_amount: 20000, credit_applied: 0 }) {
  const query: any = {
    where: vi.fn(() => query),
    select: vi.fn(() => query),
    first: vi.fn(async () => invoiceRow)
  };
  const trx: any = Object.assign(vi.fn(() => query), {
    transaction: vi.fn(async (cb: any) => cb(trx)),
    fn: { now: vi.fn() }
  });
  return trx;
}

function makeInvoiceChange(overrides: Partial<AccountingExternalChange> = {}): AccountingExternalChange {
  return {
    entityType: 'Payment',
    externalId: 'pay-ext-001',
    syncToken: '3',
    deleted: false,
    payload: {
      PaymentRefNum: 'REF-001',
      TotalAmt: 200.0,
      UnappliedAmt: 0,
      Line: [
        {
          Amount: 200.0,
          LinkedTxn: [{ TxnType: 'Invoice', TxnId: 'inv-ext-001' }]
        }
      ]
    },
    ...overrides
  };
}

describe('paymentApplier', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(recordExternalPayment).mockResolvedValue({
      success: true,
      paymentId: 'pay-1',
      paymentRecorded: true
    });
    vi.mocked(reverseExternalPayment).mockResolvedValue({
      success: true,
      paymentId: 'rev-1',
      paymentRecorded: true
    });
  });

  it('new payment with single allocation inserts mapping and increments paymentsApplied', async () => {
    const invoiceMapping = { id: 'imap-1', alga_entity_id: 'alga-inv-1', external_entity_id: 'inv-ext-001', sync_status: 'synced', metadata: {} };
    const ledger = makeFakeLedger(null);
    // findByExternalId: first call (payment lookup) → null; subsequent call (invoice lookup) → invoiceMapping
    ledger.findByExternalId
      .mockResolvedValueOnce(null)         // credit_application echo probe
      .mockResolvedValueOnce(null)         // payment mapping not found
      .mockResolvedValueOnce(invoiceMapping); // invoice mapping found

    const exceptions = makeFakeExceptions();
    const stats = emptyCycleStats();

    await applyExternalPaymentChange(
      {
        knex: makeFakeKnex(),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions,
        stats
      },
      makeInvoiceChange()
    );

    expect(ledger.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        algaEntityType: 'invoice_payment',
        externalEntityId: 'pay-ext-001'
      })
    );
    expect(stats.paymentsApplied).toBe(1);
    expect(stats.paymentsReversed).toBe(0);
    // Provenance is explicit: imports are never eligible for a customer confirmation email.
    expect(recordExternalPayment).toHaveBeenCalledWith(
      expect.anything(),
      't1',
      expect.objectContaining({ source: 'accounting_sync' })
    );
  });

  // alga-2026-0003364: reversing a synced payment "in AlgaPSA only" tombstones
  // its mapping, so the live lookup finds nothing and the payment looks brand
  // new on the next cycle. Re-applying it would hand back exactly the money the
  // operator just took away.
  it('a payment reversed in AlgaPSA only is never re-applied by a later sync', async () => {
    const ledger = makeFakeLedger(null, [
      {
        id: 'pmap-1',
        alga_entity_id: 'pay-1',
        external_entity_id: 'pay-ext-001',
        sync_status: 'reversed',
        deleted_at: '2026-11-19T00:00:00.000Z',
        metadata: {
          locally_reversed: true,
          locally_reversed_by: 'user-1',
          locally_reversed_at: '2026-11-19T00:00:00.000Z'
        }
      }
    ]);
    const exceptions = makeFakeExceptions();
    const stats = emptyCycleStats();

    await applyExternalPaymentChange(
      {
        knex: makeFakeKnex(),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions,
        stats
      },
      makeInvoiceChange()
    );

    expect(recordExternalPayment).not.toHaveBeenCalled();
    expect(ledger.insert).not.toHaveBeenCalled();
    expect(stats.paymentsApplied).toBe(0);
    expect(stats.paymentsSkipped).toBe(1);
    // Filed, not silent: the two sides disagree on purpose and that is visible.
    expect(exceptions.createOrUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId: 'pay-ext-001',
        context: expect.objectContaining({ reason: 'locally_reversed', alga_payment_id: 'pay-1' })
      })
    );
  });

  it('idempotent: same sync token on existing mapping → skip', async () => {
    const existing = {
      id: 'pmap-1',
      alga_entity_id: 'pay-1',
      sync_status: 'synced',
      metadata: { sync_token: '3', allocations: [], deleted: false }
    };
    const ledger = makeFakeLedger(existing);
    const exceptions = makeFakeExceptions();
    const stats = emptyCycleStats();

    await applyExternalPaymentChange(
      {
        knex: makeFakeKnex(),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions,
        stats
      },
      makeInvoiceChange({ syncToken: '3' })
    );

    expect(recordExternalPayment).not.toHaveBeenCalled();
    expect(stats.paymentsSkipped).toBe(1);
  });

  it('edit (changed sync_token) reverses old allocations and reapplies', async () => {
    const previousAlgaPaymentId = 'old-pay-id';
    const existing = {
      id: 'pmap-1',
      alga_entity_id: 'old-pay-id',
      sync_status: 'synced',
      metadata: {
        sync_token: '2',
        deleted: false,
        allocations: [
          { invoiceId: 'alga-inv-1', externalInvoiceId: 'inv-ext-001', amountCents: 15000, algaPaymentId: previousAlgaPaymentId }
        ]
      }
    };
    const invoiceMapping = { id: 'imap-1', alga_entity_id: 'alga-inv-1', external_entity_id: 'inv-ext-001', sync_status: 'synced', metadata: {} };
    const ledger = makeFakeLedger(existing);
    // first call returns existing payment mapping, second call (invoice lookup) returns invoice mapping
    ledger.findByExternalId
      .mockResolvedValueOnce(null)         // credit_application echo probe
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce(invoiceMapping);

    const exceptions = makeFakeExceptions();
    const stats = emptyCycleStats();

    await applyExternalPaymentChange(
      {
        knex: makeFakeKnex(),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions,
        stats
      },
      makeInvoiceChange({ syncToken: '4' }) // changed token
    );

    expect(reverseExternalPayment).toHaveBeenCalled();
    expect(recordExternalPayment).toHaveBeenCalled();
    expect(stats.paymentsApplied).toBe(1);
    expect(stats.paymentsReversed).toBe(1);
  });

  it('delete reverses all recorded allocations', async () => {
    const existing = {
      id: 'pmap-1',
      alga_entity_id: 'old-pay-id',
      sync_status: 'synced',
      metadata: {
        sync_token: '3',
        deleted: false,
        allocations: [
          { invoiceId: 'alga-inv-1', externalInvoiceId: 'inv-ext-001', amountCents: 20000, algaPaymentId: 'pay-old' }
        ]
      }
    };
    const ledger = makeFakeLedger(existing);
    const exceptions = makeFakeExceptions();
    const stats = emptyCycleStats();

    await applyExternalPaymentChange(
      {
        knex: makeFakeKnex(),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions,
        stats
      },
      makeInvoiceChange({ deleted: true })
    );

    expect(reverseExternalPayment).toHaveBeenCalled();
    expect(stats.paymentsReversed).toBe(1);
  });

  it('unmapped linked invoice → exception created, nothing applied', async () => {
    const ledger = makeFakeLedger(null); // payment not in ledger
    ledger.findByExternalId
      .mockResolvedValueOnce(null)  // credit_application echo probe
      .mockResolvedValueOnce(null)  // payment mapping
      .mockResolvedValueOnce(null); // invoice mapping — unmapped!

    const exceptions = makeFakeExceptions();
    const stats = emptyCycleStats();

    await applyExternalPaymentChange(
      {
        knex: makeFakeKnex(),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions,
        stats
      },
      makeInvoiceChange()
    );

    expect(recordExternalPayment).not.toHaveBeenCalled();
    expect(exceptions.createOrUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'accounting_sync_unmapped_payment' })
    );
    expect(stats.unmappedIgnored).toBe(1);
    expect(stats.exceptionsCreated).toBe(1);
  });

  it('no Line entries → skip (paymentsSkipped)', async () => {
    const ledger = makeFakeLedger(null);
    const exceptions = makeFakeExceptions();
    const stats = emptyCycleStats();

    await applyExternalPaymentChange(
      {
        knex: makeFakeKnex(),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions,
        stats
      },
      makeInvoiceChange({ payload: { PaymentRefNum: 'REF-001', Line: [] } })
    );

    expect(recordExternalPayment).not.toHaveBeenCalled();
    expect(stats.paymentsSkipped).toBe(1);
  });

  it('multi-allocation payment inserts mapping with all allocations in metadata', async () => {
    const invMap1 = { id: 'imap-1', alga_entity_id: 'alga-inv-1', external_entity_id: 'inv-ext-001', sync_status: 'synced', metadata: {} };
    const invMap2 = { id: 'imap-2', alga_entity_id: 'alga-inv-2', external_entity_id: 'inv-ext-002', sync_status: 'synced', metadata: {} };

    let recordCallCount = 0;
    vi.mocked(recordExternalPayment).mockImplementation(async () => {
      recordCallCount++;
      return { success: true, paymentId: `pay-${recordCallCount}`, paymentRecorded: true };
    });

    const ledger = makeFakeLedger(null);
    ledger.findByExternalId
      .mockResolvedValueOnce(null)    // credit_application echo probe
      .mockResolvedValueOnce(null)    // payment mapping
      .mockResolvedValueOnce(invMap1) // invoice 1 mapping
      .mockResolvedValueOnce(invMap2); // invoice 2 mapping

    const exceptions = makeFakeExceptions();
    const stats = emptyCycleStats();

    const multiLineChange = makeInvoiceChange({
      payload: {
        PaymentRefNum: 'REF-MULTI',
        TotalAmt: 300.0,
        UnappliedAmt: 0,
        Line: [
          { Amount: 100.0, LinkedTxn: [{ TxnType: 'Invoice', TxnId: 'inv-ext-001' }] },
          { Amount: 200.0, LinkedTxn: [{ TxnType: 'Invoice', TxnId: 'inv-ext-002' }] }
        ]
      }
    });

    await applyExternalPaymentChange(
      {
        knex: makeFakeKnex(),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions,
        stats
      },
      multiLineChange
    );

    expect(recordExternalPayment).toHaveBeenCalledTimes(2);
    const insertCall = ledger.insert.mock.calls[0][0];
    // metadata should contain both allocations
    expect(insertCall.metadata.allocations).toHaveLength(2);
    expect(insertCall.metadata.sync_token).toBe('3');
    expect(stats.paymentsApplied).toBe(1);
  });

  it('passes QBO TxnDate through as the payment date (month-boundary correctness)', async () => {
    const invMap = { id: 'imap-1', alga_entity_id: 'alga-inv-1', external_entity_id: 'inv-ext-001', sync_status: 'synced', metadata: {} };
    const ledger = makeFakeLedger(null);
    ledger.findByExternalId
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(invMap);

    await applyExternalPaymentChange(
      {
        knex: makeFakeKnex(),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions: makeFakeExceptions(),
        stats: emptyCycleStats()
      },
      makeInvoiceChange({
        payload: {
          PaymentRefNum: 'REF-EOM',
          TotalAmt: 200.0,
          TxnDate: '2026-07-31',
          Line: [{ Amount: 200.0, LinkedTxn: [{ TxnType: 'Invoice', TxnId: 'inv-ext-001' }] }]
        }
      })
    );

    expect(recordExternalPayment).toHaveBeenCalledWith(
      expect.anything(),
      't1',
      expect.objectContaining({
        paymentDate: new Date('2026-07-31'),
        transactionMetadata: expect.objectContaining({ qbo_txn_date: '2026-07-31' })
      })
    );
  });

  it('labels credit-application payments distinctly from cash payments', async () => {
    const invMap = { id: 'imap-1', alga_entity_id: 'alga-inv-1', external_entity_id: 'inv-ext-001', sync_status: 'synced', metadata: {} };
    const ledger = makeFakeLedger(null);
    ledger.findByExternalId
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(invMap);

    await applyExternalPaymentChange(
      {
        knex: makeFakeKnex(),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions: makeFakeExceptions(),
        stats: emptyCycleStats()
      },
      makeInvoiceChange({
        payload: {
          TotalAmt: 0,
          Line: [
            { Amount: 150.0, LinkedTxn: [{ TxnType: 'Invoice', TxnId: 'inv-ext-001' }] },
            { Amount: 150.0, LinkedTxn: [{ TxnType: 'CreditMemo', TxnId: 'cm-ext-9' }] }
          ]
        }
      })
    );

    expect(recordExternalPayment).toHaveBeenCalledWith(
      expect.anything(),
      't1',
      expect.objectContaining({
        notes: expect.stringMatching(/^QuickBooks credit applied /),
        transactionMetadata: expect.objectContaining({ qbo_payment_kind: 'credit_application' })
      })
    );
  });

  it('cash payments keep the plain payment label', async () => {
    const invMap = { id: 'imap-1', alga_entity_id: 'alga-inv-1', external_entity_id: 'inv-ext-001', sync_status: 'synced', metadata: {} };
    const ledger = makeFakeLedger(null);
    ledger.findByExternalId
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(invMap);

    await applyExternalPaymentChange(
      {
        knex: makeFakeKnex(),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions: makeFakeExceptions(),
        stats: emptyCycleStats()
      },
      makeInvoiceChange()
    );

    expect(recordExternalPayment).toHaveBeenCalledWith(
      expect.anything(),
      't1',
      expect.objectContaining({
        notes: expect.stringMatching(/^QuickBooks payment /),
        transactionMetadata: expect.objectContaining({ qbo_payment_kind: 'payment' })
      })
    );
  });

  it('inserted mapping metadata includes sync_token and allocations', async () => {
    const invMap = { id: 'imap-1', alga_entity_id: 'alga-inv-1', external_entity_id: 'inv-ext-001', sync_status: 'synced', metadata: {} };
    const ledger = makeFakeLedger(null);
    ledger.findByExternalId
      .mockResolvedValueOnce(null)         // credit_application echo probe
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(invMap);

    const exceptions = makeFakeExceptions();
    const stats = emptyCycleStats();

    await applyExternalPaymentChange(
      {
        knex: makeFakeKnex(),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions,
        stats
      },
      makeInvoiceChange({ syncToken: '7' })
    );

    const insertCall = ledger.insert.mock.calls[0][0];
    expect(insertCall.metadata.sync_token).toBe('7');
    expect(Array.isArray(insertCall.metadata.allocations)).toBe(true);
    expect(insertCall.metadata.allocations[0].amountCents).toBe(20000); // 200.0 * 100
  });
});

// ── Double-entry / over-application guard (§7) ──────────────────────────────

/**
 * Build a fake knex that answers the invoices query (for the over-application guard)
 * AND supports knex.transaction (used by the happy path).
 */
function makeKnexWithInvoice(invoiceRow: any): any {
  const query: any = {
    where: vi.fn(() => query),
    select: vi.fn(() => query),
    first: vi.fn(async () => invoiceRow)
  };
  const table = vi.fn(() => query);
  const trx: any = Object.assign(table, {
    transaction: vi.fn(async (cb: any) => cb(trx)),
    fn: { now: vi.fn() }
  });
  return trx;
}

describe('paymentApplier — non-payable invoice guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(recordExternalPayment).mockResolvedValue({
      success: true,
      paymentId: 'pay-1',
      paymentRecorded: true
    });
    vi.mocked(reverseExternalPayment).mockResolvedValue({
      success: true,
      paymentId: 'rev-1',
      paymentRecorded: true
    });
  });

  it('NEW payment targeting a cancelled mapped invoice creates an exception and does not apply', async () => {
    const invoiceMapping = {
      id: 'imap-1',
      alga_entity_id: 'alga-inv-1',
      external_entity_id: 'inv-ext-001',
      sync_status: 'synced',
      metadata: {}
    };
    const cancelledInvoice = { status: 'cancelled', total_amount: 20000, credit_applied: 0 };

    const ledger = makeFakeLedger(null);
    ledger.findByExternalId
      .mockResolvedValueOnce(null)           // credit_application echo probe
      .mockResolvedValueOnce(null)           // payment not in ledger (NEW)
      .mockResolvedValueOnce(invoiceMapping); // invoice mapping found

    const exceptions = makeFakeExceptions();
    const stats = emptyCycleStats();

    await applyExternalPaymentChange(
      {
        knex: makeKnexWithInvoice(cancelledInvoice),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions,
        stats
      },
      makeInvoiceChange()
    );

    expect(recordExternalPayment).not.toHaveBeenCalled();
    expect(reverseExternalPayment).not.toHaveBeenCalled();
    expect(ledger.insert).not.toHaveBeenCalled();
    expect(exceptions.createOrUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'accounting_sync_unmapped_payment',
        entityType: 'external_payment',
        entityId: 'pay-ext-001',
        context: expect.objectContaining({
          reason: 'targets_non_payable_invoice',
          targets: [
            expect.objectContaining({
              alga_invoice_id: 'alga-inv-1',
              external_invoice_id: 'inv-ext-001',
              invoice_status: 'cancelled'
            })
          ]
        })
      })
    );
    expect(stats.paymentsSkipped).toBe(1);
    expect(stats.exceptionsCreated).toBe(1);
  });

  it('edited mapped payment targeting a draft invoice creates an exception before reversing old allocations', async () => {
    const existing = {
      id: 'pmap-1',
      alga_entity_id: 'old-pay-id',
      sync_status: 'synced',
      metadata: {
        sync_token: '2',
        deleted: false,
        allocations: [
          { invoiceId: 'alga-inv-1', externalInvoiceId: 'inv-ext-001', amountCents: 15000, algaPaymentId: 'pay-old' }
        ]
      }
    };
    const invoiceMapping = {
      id: 'imap-1',
      alga_entity_id: 'alga-inv-1',
      external_entity_id: 'inv-ext-001',
      sync_status: 'synced',
      metadata: {}
    };

    const ledger = makeFakeLedger(existing);
    ledger.findByExternalId
      .mockResolvedValueOnce(null)          // credit_application echo probe
      .mockResolvedValueOnce(existing)      // existing payment mapping
      .mockResolvedValueOnce(invoiceMapping); // invoice mapping found

    const exceptions = makeFakeExceptions();
    const stats = emptyCycleStats();

    await applyExternalPaymentChange(
      {
        knex: makeKnexWithInvoice({ status: 'draft', total_amount: 20000, credit_applied: 0 }),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions,
        stats
      },
      makeInvoiceChange({ syncToken: '4' })
    );

    expect(reverseExternalPayment).not.toHaveBeenCalled();
    expect(recordExternalPayment).not.toHaveBeenCalled();
    expect(ledger.update).not.toHaveBeenCalled();
    expect(exceptions.createOrUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'accounting_sync_unmapped_payment',
        context: expect.objectContaining({
          reason: 'targets_non_payable_invoice',
          targets: [
            expect.objectContaining({
              invoice_status: 'draft'
            })
          ]
        })
      })
    );
    expect(stats.paymentsSkipped).toBe(1);
    expect(stats.paymentsReversed).toBe(0);
    expect(stats.exceptionsCreated).toBe(1);
  });
});

describe('paymentApplier — over-application guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(recordExternalPayment).mockResolvedValue({
      success: true,
      paymentId: 'pay-1',
      paymentRecorded: true
    });
  });

  it('NEW payment targeting a fully-settled (status=paid) invoice → exception + nothing applied', async () => {
    const invoiceMapping = {
      id: 'imap-1',
      alga_entity_id: 'alga-inv-1',
      external_entity_id: 'inv-ext-001',
      sync_status: 'synced',
      metadata: {}
    };
    const settledInvoice = { status: 'paid', total_amount: 20000, credit_applied: 0 };

    const ledger = makeFakeLedger(null);
    ledger.findByExternalId
      .mockResolvedValueOnce(null)          // credit_application echo probe
      .mockResolvedValueOnce(null)          // payment not in ledger (NEW)
      .mockResolvedValueOnce(invoiceMapping); // invoice mapping found

    const exceptions = makeFakeExceptions();
    const stats = emptyCycleStats();

    await applyExternalPaymentChange(
      {
        knex: makeKnexWithInvoice(settledInvoice),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions,
        stats
      },
      makeInvoiceChange()
    );

    expect(recordExternalPayment).not.toHaveBeenCalled();
    expect(exceptions.createOrUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'accounting_sync_unmapped_payment',
        context: expect.objectContaining({ reason: 'over_application' })
      })
    );
    expect(stats.paymentsSkipped).toBe(1);
    expect(stats.exceptionsCreated).toBe(1);
  });

  it('NEW payment targeting a partially-paid invoice → applies normally', async () => {
    const invoiceMapping = {
      id: 'imap-1',
      alga_entity_id: 'alga-inv-1',
      external_entity_id: 'inv-ext-001',
      sync_status: 'synced',
      metadata: {}
    };
    const partialInvoice = { status: 'partially_applied', total_amount: 50000, credit_applied: 0 };

    const ledger = makeFakeLedger(null);
    ledger.findByExternalId
      .mockResolvedValueOnce(null)          // credit_application echo probe
      .mockResolvedValueOnce(null)          // payment not in ledger (NEW)
      .mockResolvedValueOnce(invoiceMapping); // invoice mapping found

    const exceptions = makeFakeExceptions();
    const stats = emptyCycleStats();

    await applyExternalPaymentChange(
      {
        knex: makeKnexWithInvoice(partialInvoice),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions,
        stats
      },
      makeInvoiceChange()
    );

    expect(recordExternalPayment).toHaveBeenCalled();
    expect(stats.paymentsApplied).toBe(1);
    expect(exceptions.createOrUpdate).not.toHaveBeenCalled();
  });

  it('absorbs echoed pushed AlgaPay payment even when QBO bumps SyncToken without reversing or double-posting', async () => {
    const existingMapping = {
      id: 'map-algapay-1',
      alga_entity_id: 'alga-pay-1',
      external_entity_id: 'pay-ext-100',
      sync_status: 'synced',
      metadata: {
        pushed: true,
        origin: 'algapay',
        sync_token: '0',
        allocations: [
          {
            invoiceId: 'alga-inv-1',
            externalInvoiceId: 'inv-ext-001',
            amountCents: 20000,
            paymentRowId: 'alga-pay-1',
          },
        ],
      },
    };
    const invoiceMapping = {
      id: 'imap-1',
      alga_entity_id: 'alga-inv-1',
      external_entity_id: 'inv-ext-001',
      sync_status: 'synced',
      metadata: {},
    };
    const ledger = makeFakeLedger(existingMapping);
    ledger.findByExternalId
      .mockResolvedValueOnce(null)             // credit_application echo probe
      .mockResolvedValueOnce(existingMapping)  // payment mapping (SyncToken bumped 0 -> 3)
      .mockResolvedValueOnce(invoiceMapping);  // invoice mapping

    const exceptions = makeFakeExceptions();
    const stats = emptyCycleStats();

    await applyExternalPaymentChange(
      {
        knex: makeFakeKnex(),
        tenantId: 't1',
        adapterType: 'quickbooks_online',
        targetRealm: 'r1',
        ledger: ledger as any,
        exceptions,
        stats,
      },
      makeInvoiceChange({
        syncToken: '3',
        payload: {
          PaymentRefNum: 'txn_algapay_123',
          TotalAmt: 200.0,
          Line: [{ Amount: 200.0, LinkedTxn: [{ TxnType: 'Invoice', TxnId: 'inv-ext-001' }] }],
        },
      }),
    );

    expect(recordExternalPayment).not.toHaveBeenCalled();
    expect(reverseExternalPayment).not.toHaveBeenCalled();
    expect(ledger.update).toHaveBeenCalledWith(
      'map-algapay-1',
      expect.objectContaining({
        syncStatus: 'synced',
        metadata: expect.objectContaining({ sync_token: '3', origin: 'algapay', pushed: true }),
      }),
    );
    expect(stats.paymentsSkipped).toBe(1);
    expect(stats.paymentsApplied).toBe(0);
    expect(exceptions.createOrUpdate).not.toHaveBeenCalled();
  });
});
