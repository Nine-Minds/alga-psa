import { tenantDb, type AlgapayAdjustmentEffectRow } from '@alga-psa/db';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { deriveInvoiceStatus } from './balanceDue';
import { assertAlgaPayDelegatedInvoiceMutationAllowedInTx } from '../services/algapay/delegationMutationGuard';
import { lockCreditRowsInCanonicalOrder } from './creditRowLock';
import { requireRefundCreditIssuance, type RefundCreditSource } from './refundCreditApplication';
import { creditNoticesByAdjustment, recordAdjustmentNotices } from '../services/algapay/adjustmentNoticeIntents';

/**
 * Canonical reversal of the credits applied to an invoice — the single
 * primitive behind void, unfinalize, and hard-delete. The ledger is the
 * source of truth: `credit_application` transactions carry
 * `metadata.applied_credits` provenance, and a reversal restores those exact
 * amounts to `credit_tracking` and writes one auditable `credit_adjustment`
 * per application with `metadata.reversal_of` linking back.
 *
 * Contract:
 * - The caller must already be inside a transaction and must have locked the
 *   invoice row (`SELECT … FOR UPDATE` on `invoices`) before calling. The
 *   primitive then locks the referenced `credit_tracking` rows in stable
 *   `credit_id` order — the shared invoice-row-then-credit-rows lock order
 *   that every writer of these tables follows to avoid deadlocks.
 * - Repeat-safe: applications already reversed (a completed
 *   `credit_adjustment` whose `metadata.reversal_of` names the application
 *   transaction) are skipped, so unfinalize → re-finalize → unfinalize cycles
 *   never restore the same application twice.
 * - All application transactions are reversed, not only the first.
 * - Historical `credit_application` / `credit_adjustment` / `credit_allocations`
 *   rows are never deleted here — they are ledger evidence. Active-versus-
 *   reversed state is determined by the explicit `reversal_of` link.
 * - Malformed or missing provenance fails the transaction instead of silently
 *   losing customer credit.
 * - `invoices.credit_applied` retains any consumed cash adjustment. These
 *   offsets are permanent price corrections, outside the spendable pool.
 */

export interface RestoredCredit {
  creditId: string;
  amount: number;
}

export interface ReversedCreditApplication {
  /** The `credit_application` transaction that was reversed. */
  transactionId: string;
  /** Sum restored to the credit pool for this application. */
  restoredAmount: number;
  /** Per-credit restored amounts (mirrors the application's provenance). */
  restoredCredits: RestoredCredit[];
}

export interface CreditReversalResult {
  reversedApplications: ReversedCreditApplication[];
  totalRestored: number;
}

function parseTransactionMetadata(
  metadata: unknown,
  transactionId: string
): Record<string, unknown> | null {
  if (metadata == null) {
    return null;
  }
  if (typeof metadata === 'string') {
    try {
      return JSON.parse(metadata) as Record<string, unknown>;
    } catch {
      throw new Error(
        `Credit transaction ${transactionId} has unparseable metadata; refusing to reverse without provenance`
      );
    }
  }
  if (typeof metadata === 'object') {
    return metadata as Record<string, unknown>;
  }
  return null;
}

/**
 * Validate and flatten one application's `metadata.applied_credits`. Fails
 * fast on missing or malformed provenance — restoring a guessed amount (or
 * silently restoring nothing) would permanently lose or invent customer
 * credit.
 */
function extractAppliedCredits(txn: {
  transaction_id: string;
  metadata: unknown;
}): RestoredCredit[] {
  const metadata = parseTransactionMetadata(txn.metadata, txn.transaction_id);
  const appliedCredits = metadata?.applied_credits;
  if (!Array.isArray(appliedCredits)) {
    throw new Error(
      `Credit application transaction ${txn.transaction_id} has no applied_credits provenance; refusing to reverse it blind`
    );
  }

  return appliedCredits.map((entry: any, index: number): RestoredCredit => {
    const creditId = entry?.creditId;
    const amount = Number(entry?.amount);
    if (typeof creditId !== 'string' || creditId.length === 0) {
      throw new Error(
        `Credit application transaction ${txn.transaction_id} applied_credits[${index}] is missing a creditId`
      );
    }
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error(
        `Credit application transaction ${txn.transaction_id} applied_credits[${index}] has an invalid amount (${String(entry?.amount)})`
      );
    }
    return { creditId, amount };
  });
}

export async function reverseCreditApplicationsForInvoice(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
  /** Null for system-driven reversals (accounting-sync external void). */
  userId: string | null,
  reason: string,
  /** The invoice remains finalized. Lifecycle callers already coordinate withdrawal. */
  keepFinalized = false,
): Promise<CreditReversalResult> {
  const now = new Date().toISOString();
  const db = tenantDb(trx, tenant);

  const effects = await db.table<AlgapayAdjustmentEffectRow>('algapay_adjustment_effects')
    .whereIn('effect_kind', ['credit_application', 'consumed_adjustment'])
    .whereIn('transaction_id', db.table('transactions').where({ invoice_id: invoiceId }).select('transaction_id'))
    .select('*');
  const offsets = effects.filter((effect) => effect.effect_kind === 'consumed_adjustment');
  const offsetTransactionIds = new Set(offsets.map((effect) => effect.transaction_id));
  const offsetAmount = offsets.reduce((total, effect) => total + Number(effect.amount_minor), 0);

  // Every credit_application for this invoice — not only the first.
  // Deterministic order keeps reversal audit rows reproducible.
  const creditAppTxns = await db
    .table('transactions')
    .where({ invoice_id: invoiceId, type: 'credit_application' })
    .orderBy([
      { column: 'created_at', order: 'asc' },
      { column: 'transaction_id', order: 'asc' },
    ])
    .select('*');

  const applicationIds = new Set(creditAppTxns.map(({ transaction_id }) => transaction_id));
  if (effects.some(({ effect_kind, transaction_id }) => effect_kind === 'credit_application' &&
    (!applicationIds.has(transaction_id) || offsetTransactionIds.has(transaction_id)))) {
    throw new Error(`Invalid refund credit application effects for invoice ${invoiceId}`);
  }

  // Idempotency boundary: an application already reversed by a completed
  // credit_adjustment (metadata.reversal_of) must not be restored again, or
  // repeated unfinalize/re-finalize cycles would over-credit the client. A draw
  // on refund credit stays restored whatever later happens to that row's status.
  const linkedApplicationIds = new Set(effects
    .filter(({ effect_kind }) => effect_kind === 'credit_application')
    .map(({ transaction_id }) => transaction_id));
  let alreadyReversedIds = new Set<string>();
  if (creditAppTxns.length > 0) {
    const adjustments = await db
      .table('transactions')
      .where({ invoice_id: invoiceId, type: 'credit_adjustment', status: 'completed' })
      .select('transaction_id', 'metadata');
    const reversalOf = (adj: any) => parseTransactionMetadata(adj.metadata, adj.transaction_id)?.reversal_of;
    alreadyReversedIds = new Set(
      adjustments
        .map(reversalOf)
        .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
    );
    if (linkedApplicationIds.size > 0) {
      const anyStatus = await db
        .table('transactions')
        .where({ invoice_id: invoiceId, type: 'credit_adjustment' })
        .select('transaction_id', 'metadata');
      for (const id of anyStatus.map(reversalOf)) {
        if (typeof id === 'string' && linkedApplicationIds.has(id)) alreadyReversedIds.add(id);
      }
    }
  }

  // Validate provenance for every active application up front so nothing is
  // mutated when any of them would fail.
  const activeApplications = creditAppTxns
    .filter((txn: any) => !alreadyReversedIds.has(txn.transaction_id) && !offsetTransactionIds.has(txn.transaction_id))
    .map((txn: any) => ({ txn, appliedCredits: extractAppliedCredits(txn) }));

  // Finalized unapplication uses the same ledger reversal as void and
  // unfinalize. Coordinate the restored balance before locking credit rows.
  let reopenedStatus: string | undefined;
  if (keepFinalized && activeApplications.length > 0) {
    const invoice = await db.table('invoices').where({ invoice_id: invoiceId })
      .forUpdate().first('status', 'finalized_at', 'total_amount');
    if (!invoice?.finalized_at || ['draft', 'void', 'cancelled'].includes(invoice.status)) {
      throw new Error('Only an active finalized invoice can reopen collection after credit reversal.');
    }
    const payments = await db.table('invoice_payments').where({ invoice_id: invoiceId })
      .sum('amount as total').first();
    const totalPaid = Number(payments?.total);
    if (!payments || !Number.isSafeInteger(totalPaid)) {
      throw new Error('Cannot verify the invoice payment total for credit reversal.');
    }
    const balance = { totalAmount: Number(invoice.total_amount), creditApplied: offsetAmount, totalPaid };
    await assertAlgaPayDelegatedInvoiceMutationAllowedInTx({
      trx,
      tenant,
      invoiceId,
      mutationKind: 'credit_reversal',
      actorUserId: userId,
      reason: 'credit_application_reversed',
      ...balance,
    });
    reopenedStatus = deriveInvoiceStatus({ ...balance, currentStatus: invoice.status });
  }
  if (keepFinalized && activeApplications.length === 0) {
    return { reversedApplications: [], totalRestored: 0 };
  }

  // Lock the referenced credit rows in stable credit_id order (the invoice row
  // is already locked by the caller — invoice first, then credit rows). A
  // missing credit row means the provenance points at credit we can no longer
  // restore; fail rather than silently dropping it.
  const creditIds = Array.from(
    new Set(
      activeApplications.flatMap(({ appliedCredits }) =>
        appliedCredits.filter((c) => c.amount > 0).map((c) => c.creditId)
      )
    )
  ).sort();

  const lockedCredits = new Map<string, RefundCreditSource>();
  if (creditIds.length > 0) {
    const lockedRows = await lockCreditRowsInCanonicalOrder(
      db.table<RefundCreditSource & { tenant: string }>('credit_tracking').whereIn('credit_id', creditIds)
    ).select('*');
    if (lockedRows.length !== creditIds.length) {
      const found = new Set(lockedRows.map((row: any) => String(row.credit_id)));
      const missing = creditIds.filter((id) => !found.has(id));
      throw new Error(
        `Cannot reverse credit applications for invoice ${invoiceId}: credit_tracking rows missing for credit id(s) ${missing.join(', ')}`
      );
    }
    for (const row of lockedRows) lockedCredits.set(row.credit_id, row);
  }

  const restoredByCredit = new Map<string, number>();
  for (const { txn, appliedCredits } of activeApplications) {
    const protectedCredits = appliedCredits.flatMap((applied) => {
      const credit = lockedCredits.get(applied.creditId);
      return credit?.refund_origin_leg_id ? [{ applied, credit }] : [];
    });
    const applicationEffects = effects.filter((effect) =>
      effect.effect_kind === 'credit_application' && effect.transaction_id === txn.transaction_id);
    if (protectedCredits.length === 0 && applicationEffects.length === 0) continue;

    const invalid = () => new Error(`Invalid refund credit application provenance for transaction ${txn.transaction_id}`);
    const [allocation, ...extraAllocations] = await db.table('credit_allocations')
      .where({ transaction_id: txn.transaction_id, invoice_id: invoiceId })
      .select('allocation_id', 'amount', 'billing_profile_id');
    if (
      !allocation || extraAllocations.length > 0 ||
      Number(allocation.amount) !== -Number(txn.amount) ||
      Number(allocation.amount) !== appliedCredits.reduce((total, credit) => total + credit.amount, 0) ||
      allocation.billing_profile_id !== txn.billing_profile_id ||
      applicationEffects.length !== protectedCredits.length ||
      new Set(appliedCredits.map(({ creditId }) => creditId)).size !== appliedCredits.length
    ) throw invalid();

    const metadata = parseTransactionMetadata(txn.metadata, txn.transaction_id);
    const sourceTransactions = new Map((metadata?.applied_credits as Array<{ creditId: string; transactionId?: string }>)
      .map(({ creditId, transactionId }) => [creditId, transactionId]));
    for (const { applied, credit } of protectedCredits) {
      const issuance = await requireRefundCreditIssuance(trx, tenant, credit);
      const effect = applicationEffects.find(({ leg_id }) => leg_id === issuance.leg_id);
      const restored = (restoredByCredit.get(applied.creditId) ?? 0) + applied.amount;
      if (
        !effect || effect.adjustment_id !== issuance.adjustment_id ||
        effect.attempt_id !== issuance.attempt_id ||
        effect.credit_allocation_id !== allocation.allocation_id ||
        effect.source_effect_key !== allocation.allocation_id ||
        Number(effect.amount_minor) !== applied.amount ||
        sourceTransactions.get(applied.creditId) !== issuance.transaction_id ||
        !Number.isSafeInteger(applied.amount) || applied.amount <= 0 ||
        credit.client_id !== txn.client_id ||
        credit.currency_code !== txn.currency_code ||
        credit.billing_profile_id !== txn.billing_profile_id ||
        Number(credit.remaining_amount) + restored > Number(issuance.amount_minor)
      ) throw invalid();
      restoredByCredit.set(applied.creditId, restored);
    }
  }

  const reversedApplications: ReversedCreditApplication[] = [];
  let totalRestored = 0;

  for (const { txn, appliedCredits } of activeApplications) {
    let restoredForApplication = 0;

    for (const applied of appliedCredits) {
      if (applied.amount === 0) {
        continue;
      }
      // Restore the credit pool. The derived client balance comes from
      // credit_tracking.remaining_amount, so this IS the balance restore.
      await db
        .table('credit_tracking')
        .where({ credit_id: applied.creditId })
        .increment('remaining_amount', applied.amount)
        .update({ updated_at: now });
      restoredForApplication += applied.amount;
    }

    if (restoredForApplication > 0) {
      // One auditable reversal record per application; reversal_of is the
      // idempotency link consulted above.
      await db.table('transactions').insert({
        transaction_id: uuidv4(),
        client_id: txn.client_id,
        invoice_id: invoiceId,
        amount: restoredForApplication,
        type: 'credit_adjustment',
        status: 'completed',
        description: `Credit application reversed (${reason})`,
        created_at: now,
        balance_after: null,
        tenant,
        metadata: {
          reversal_of: txn.transaction_id,
          reason,
          reversed_by: userId,
          restored_credits: appliedCredits,
        },
        currency_code: txn.currency_code ?? null,
      });

      reversedApplications.push({
        transactionId: txn.transaction_id,
        restoredAmount: restoredForApplication,
        restoredCredits: appliedCredits,
      });
      totalRestored += restoredForApplication;
    }
  }

  await recordAdjustmentNotices(trx, tenant, reversedApplications.flatMap(({ transactionId }) =>
    creditNoticesByAdjustment('credit_restored', transactionId, invoiceId, effects.filter((effect) =>
      effect.effect_kind === 'credit_application' && effect.transaction_id === transactionId))));

  // Remove spendable applications while retaining any consumed cash offset.
  await db
    .table('invoices')
    .where({ invoice_id: invoiceId })
    .update({ credit_applied: offsetAmount, updated_at: now, ...(reopenedStatus ? { status: reopenedStatus } : {}) });

  return { reversedApplications, totalRestored };
}
