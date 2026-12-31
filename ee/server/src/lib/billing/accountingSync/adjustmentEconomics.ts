import { isDeepStrictEqual } from 'node:util';
import type { Knex } from 'knex';
import { tenantDb, type AlgapayAdjustmentEffectRow } from '@alga-psa/db';
import type { AdjustmentAccountingEconomics } from '@alga-psa/types';
import type {
  AccountingSyncOperation, AdjustmentSyncWork,
} from '@alga-psa/billing/services/accountingSync/accountingSync.types';
import { AdjustmentQuoteError, minor, sumMinor } from '@alga-psa/billing/services/algapay/adjustmentQuoteCalculation';

function exactMinor(value: unknown): number {
  return minor(value, 'reconciliation', Number.MIN_SAFE_INTEGER);
}

export async function readExpectedEconomics(
  conn: Knex, operation: AccountingSyncOperation, work: AdjustmentSyncWork[], pending: AdjustmentSyncWork[] = [],
) {
  try {
    return await readEconomics(conn, operation, work, pending);
  } catch (error) {
    if (error instanceof AdjustmentQuoteError) return;
    throw error;
  }
}

async function readEconomics(
  conn: Knex, operation: AccountingSyncOperation, work: AdjustmentSyncWork[], pending: AdjustmentSyncWork[],
) {
  const db = tenantDb(conn, operation.tenant);
  const payload = operation.payload;
  if (!payload || !operation.algapay_effect_id) return;
  const source = payload.source as { invoiceId: string; paymentId: string } | undefined;
  const currency = payload.currency;
  if (!source || typeof currency !== 'string') return;
  const effect = await db.table<AlgapayAdjustmentEffectRow>('algapay_adjustment_effects')
    .where({ effect_id: operation.algapay_effect_id }).first();
  if (!effect || effect.effect_id !== payload.effectId || effect.adjustment_id !== payload.adjustmentId ||
    effect.leg_id !== payload.legId) return;
  const correction = work.find(step => step.step === 'correction');
  if (!correction?.remoteIds?.invoice) return;
  const invoiceLinks = new Map([[source.invoiceId, correction.remoteIds.invoice]]);
  for (const step of work) {
    if (!step.targetInvoiceId) continue;
    if (!step.remoteIds?.invoice) {
      // A later pending step can still be waiting for its invoice mapping.
      // Back out its local credit below, even though there is no remote invoice to compare.
      if (pending.includes(step)) continue;
      return;
    }
    invoiceLinks.set(step.targetInvoiceId, step.remoteIds.invoice);
  }
  // Undo local activity that has yet to reach the provider. A pending draw
  // adds back to the remote receivable and a pending restoration subtracts.
  const receivableDeltas = new Map<string, number>();
  for (const step of pending) {
    if (!step.targetInvoiceId || (step.step !== 'credit_application' && step.step !== 'credit_restoration')) return;
    const amount = minor(step.amountMinor, 'reconciliation', 1);
    const delta = step.step === 'credit_application' ? amount : -amount;
    receivableDeltas.set(step.targetInvoiceId, sumMinor([receivableDeltas.get(step.targetInvoiceId) ?? 0, delta]));
  }
  if (new Set(invoiceLinks.values()).size !== invoiceLinks.size) return;
  const payment = await db.table('invoice_payments')
    .where({ payment_id: source.paymentId, invoice_id: source.invoiceId }).first('amount');
  if (!payment) return;
  const sourcePaymentMinor = exactMinor(payment.amount);
  const effectMinor = exactMinor(effect.amount_minor);
  if (sourcePaymentMinor <= 0 || effectMinor <= 0 || effectMinor !== payload.confirmedAmountMinor) return;
  let sourceInvoiceMinor = 0;
  const receivables: [string, number][] = [];
  for (const [invoiceId, remoteId] of invoiceLinks) {
    const invoice = await db.table('invoices').where({
      invoice_id: invoiceId, client_id: payload.clientId, currency_code: currency,
    }).first('total_amount', 'credit_applied', 'status');
    if (!invoice) return;
    const totalAmount = exactMinor(invoice.total_amount);
    if (invoiceId === source.invoiceId) sourceInvoiceMinor = totalAmount;
    // Restoring credit from a voided or unfinalized invoice does not make
    // that invoice collectible again.
    if (['draft', 'cancelled', 'void'].includes(invoice.status)) {
      receivables.push([remoteId, 0]);
      continue;
    }
    const paymentSum = await db.table('invoice_payments').where({ invoice_id: invoiceId }).sum({ amount: 'amount' }).first();
    receivables.push([remoteId, Math.max(0, sumMinor([
      totalAmount, -exactMinor(invoice.credit_applied ?? 0), -exactMinor(paymentSum?.amount ?? 0),
      receivableDeltas.get(invoiceId) ?? 0,
    ]))]);
  }

  const spendable = operation.operation === 'algapay_spendable_credit';
  if (effect.effect_kind !== (spendable ? 'credit_issuance' : 'cash_reversal')) return;
  if (!spendable) {
    const reversal = await db.table('invoice_payments')
      .where({ payment_id: effect.reversal_payment_id, invoice_id: source.invoiceId }).first('amount');
    if (!reversal || exactMinor(reversal.amount) !== -effectMinor) return;
  }
  let remainingCreditMinor = 0;
  let creditActivity: { applicationIds: string[]; restorationIds: string[] } | undefined;
  if (spendable) {
    const tracking = await db.table('credit_tracking').where({
      credit_id: effect.credit_tracking_id, refund_origin_leg_id: effect.leg_id,
      client_id: payload.clientId, billing_profile_id: payload.billingProfileId,
    }).first('remaining_amount');
    if (!tracking) return;
    remainingCreditMinor = sumMinor([
      exactMinor(tracking.remaining_amount), ...receivableDeltas.values(),
    ]);
    const applications = await db.table<AlgapayAdjustmentEffectRow>('algapay_adjustment_effects')
      .where({ adjustment_id: effect.adjustment_id, leg_id: effect.leg_id, effect_kind: 'credit_application' })
      .select('effect_id', 'transaction_id').orderBy('effect_id');
    const restorations = await db.table('transactions').where({ type: 'credit_adjustment', status: 'completed' })
      .whereRaw("metadata ->> 'reversal_of' = ANY(?::text[])", [applications.map(row => row.transaction_id)])
      .select('transaction_id').orderBy('transaction_id');
    creditActivity = {
      applicationIds: applications.map(row => row.effect_id),
      restorationIds: restorations.map(row => row.transaction_id as string),
    };
    if (!isDeepStrictEqual(creditActivity.applicationIds,
      work.filter(step => step.step === 'credit_application').map(step => step.effectId).sort()) ||
      !isDeepStrictEqual(creditActivity.restorationIds,
        work.filter(step => step.step === 'credit_restoration').map(step => step.reference.split(':')[1]).sort())) return;
  }
  const repayment = operation.operation === 'algapay_repayment_reversal';
  const taxReductionMinor = exactMinor(payload.taxReductionMinor);
  const priceReduction = exactMinor(payload.priceReductionMinor);
  if (priceReduction !== (repayment ? 0 : effectMinor) || taxReductionMinor < 0 ||
    taxReductionMinor > priceReduction || remainingCreditMinor < 0 || remainingCreditMinor > effectMinor) return;
  const economics: AdjustmentAccountingEconomics = {
    currency, sourceInvoiceMinor, sourcePaymentMinor, effectMinor,
    cashMovementMinor: spendable ? 0 : -effectMinor,
    taxReductionMinor, revenueReductionMinor: priceReduction - taxReductionMinor,
    remainingCreditMinor, openReceivablesMinor: Object.fromEntries(receivables),
  };
  return { economics, creditActivity: creditActivity ?? null };
}

export function compareEconomics(expected: AdjustmentAccountingEconomics, observed: AdjustmentAccountingEconomics) {
  const differences: { field: string; expected: number | string | null; observed: number | string | null; deltaMinor?: string }[] = [];
  if (expected.currency !== observed.currency) {
    differences.push({ field: 'currency', expected: expected.currency, observed: observed.currency ?? null });
  }
  const compare = (field: string, local: number | undefined, remote: unknown) => {
    const value = typeof remote === 'number' && Number.isSafeInteger(remote) ? remote : null;
    if (value === null || local !== value) differences.push({
      field, expected: local ?? null, observed: value,
      ...(value !== null && local !== undefined && expected.currency === observed.currency
        ? { deltaMinor: String(BigInt(value) - BigInt(local)) } : {}),
    });
  };
  for (const key of ['sourceInvoiceMinor', 'sourcePaymentMinor', 'effectMinor', 'cashMovementMinor',
    'taxReductionMinor', 'revenueReductionMinor', 'remainingCreditMinor'] as const) {
    compare(key, expected[key], observed[key]);
  }
  const remoteReceivables = observed.openReceivablesMinor ?? {};
  for (const id of new Set([...Object.keys(expected.openReceivablesMinor), ...Object.keys(remoteReceivables)])) {
    compare(`openReceivablesMinor.${id}`, expected.openReceivablesMinor[id], remoteReceivables[id]);
  }
  return differences;
}
