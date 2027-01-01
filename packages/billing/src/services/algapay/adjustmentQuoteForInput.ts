import { currencyFractionDigits, isSupportedCurrency } from '@alga-psa/core/formatters';
import { algapayTables, tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import type { z } from 'zod';
import type { adjustmentQuoteInput } from './adjustmentActionInput';
import { quoteAlgaPayAdjustment, type AdjustmentQuoteResult } from './adjustmentQuote';
import { readAlgaPayAdjustmentQuoteMapping } from './adjustmentQuoteMapping';
import { RefundCreateCommandPayloadSchema } from './refundHandlers';
import { REPAYMENT_CLOSE_GRANTS } from './repaymentRequestClosure';
import { sanitizeSyncDetail } from './syncPolicy';
import { assertDelegationMatchesMapping } from './routing';
import { ALGAPAY_PROVIDER, AlgaPayPublishGateError, isAlgaPayConnectionUsable } from './types';

type Input = z.output<typeof adjustmentQuoteInput>;
type Quote = Extract<AdjustmentQuoteResult, { kind: 'quoted' }>['quote'];

export type CashEligibilityError =
  | 'pending_ach'
  | 'ach_service_confirmation'
  | 'unsupported_cash_method'
  | 'refund_connection_unavailable'
  | 'refunds_disabled'
  | 'missing_refund_grant'
  | 'missing_request_grant'
  | 'refund_writer_unavailable'
  | 'invalid_refund_payload';

type CashRoute = Pick<Quote, 'source'> & { amounts: { cash: number } };

/**
 * AlgaPay v1 provides a merchant-wide refunds capability and no method-specific
 * refund capability or refund limits. Use the v1 amount schema and settled
 * payment, allocation and invoice capacity. ACH support needs service confirmation.
 *
 * Refund events and snapshot reversals do not echo initiator_reference. The
 * outbound attempt identity survives in the local command and ledger linkage.
 * Outcome handling needs authoritative refund/reversal evidence before posting.
 */
export function cashRefundPayload(quote: CashRoute, reason: string) {
  const { source, amounts } = quote;
  return {
    version: 1 as const,
    invoice_id: source.invoiceId,
    payment_id: source.remotePaymentId,
    original_transaction_id: source.transactionId,
    amount: amounts.cash,
    currency: source.currency,
    reason: sanitizeSyncDetail(reason, 500),
  };
}

/** Check local route evidence. Submission holds the route stable until commit. */
export async function cashEligibilityError(
  trx: Knex.Transaction, tenant: string, quote: CashRoute, reason: string, lockRoute: boolean,
  mode: Input['mode'],
): Promise<CashEligibilityError | null> {
  const { source } = quote;
  const pay = algapayTables(trx, tenant);
  const [posting, payment] = await Promise.all([
    pay.transactionIdentities().where({
      connection_id: source.connectionId, delegation_id: source.delegationId, transaction_id: source.transactionId,
    }).first('metadata'),
    tenantDb(trx, tenant).table('invoice_payments').where({
      invoice_id: source.invoiceId, payment_id: source.paymentId,
    }).first('metadata'),
  ]);
  const method = posting?.metadata?.method;
  const recordedMethod = payment?.metadata?.algapay_method;
  if (!payment || (recordedMethod != null && recordedMethod !== method)) return 'unsupported_cash_method';
  if (method === 'ach_debit') return 'ach_service_confirmation';
  if (method !== 'card') return 'unsupported_cash_method';

  const connectionQuery = pay.connections().where({ connection_id: source.connectionId });
  const connection = await (lockRoute ? connectionQuery.forShare() : connectionQuery).first();
  if (!connection || !isAlgaPayConnectionUsable(connection)) return 'refund_connection_unavailable';
  if (connection.capabilities?.enabled?.refunds !== true) return 'refunds_disabled';
  const grants = connection.grants?.granted;
  if (!Array.isArray(grants) || !grants.includes('refunds:write')) return 'missing_refund_grant';
  // A repayment closes the old payment request first. Without these it would wait forever.
  if (mode === 'repayment' && !REPAYMENT_CLOSE_GRANTS.every(grant => grants.includes(grant))) {
    return 'missing_request_grant';
  }

  const delegationQuery = pay.invoiceDelegations().where({
    connection_id: source.connectionId, delegation_id: source.delegationId, invoice_id: source.invoiceId,
  });
  const delegation = await (lockRoute ? delegationQuery.forShare() : delegationQuery).first();
  if (!delegation) return 'refund_writer_unavailable';

  const mappingQuery = pay.merchantMappings().where({
    connection_id: source.connectionId, mapping_id: delegation.mapping_id, status: 'active',
  });
  const mapping = await (lockRoute ? mappingQuery.forShare() : mappingQuery).first();
  const generation = connection.capabilities.writer_generation;
  const merchant = connection.capabilities.merchant?.merchant_id;
  if (!mapping || mapping.provider !== ALGAPAY_PROVIDER || (merchant && mapping.merchant_ref !== merchant)
    || typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1
    || mapping.writer_generation !== generation || delegation.writer_generation !== generation) {
    return 'refund_writer_unavailable';
  }
  try {
    assertDelegationMatchesMapping(delegation, mapping);
  } catch (error) {
    if (error instanceof AlgaPayPublishGateError) return 'refund_writer_unavailable';
    throw error;
  }

  const payload = cashRefundPayload(quote, reason);
  return payload.payment_id === payload.payment_id.trim()
    && payload.original_transaction_id === payload.original_transaction_id.trim()
    && RefundCreateCommandPayloadSchema.safeParse(payload).success ? null : 'invalid_refund_payload';
}

export async function isPendingAlgaPayAdjustmentAch(trx: Knex.Transaction, tenant: string, source: Input['source']) {
  const pay = algapayTables(trx, tenant);
  // Pending attempts have an allocation identity but no posted invoice payment.
  const pending = await pay.allocationIdentities().where({
    connection_id: source.connectionId, invoice_id: source.invoiceId, allocation_id: source.allocationId,
  }).whereNull('applied_at').whereNull('alga_payment_id').first();
  if (!pending) return false;
  const txn = await pay.transactionIdentities().where({
    connection_id: source.connectionId, transaction_id: pending.transaction_id, transaction_kind: 'payment_processing',
  }).whereNull('applied_at').first();
  return txn?.metadata?.method === 'ach_debit' && txn.metadata.status === 'processing';
}

/** Keep the action preview and the locked submission on the same calculation and eligibility path. */
export async function quoteAlgaPayAdjustmentForInput(
  trx: Knex.Transaction, tenant: string, input: Input, currency: string, lockRoute = false,
): Promise<AdjustmentQuoteResult | { kind: 'cash_unavailable'; code: CashEligibilityError }> {
  if (!isSupportedCurrency(currency)) {
    return { kind: 'unavailable', code: 'ineligible_invoice', message: 'Resolve the original invoice currency.' };
  }
  const { source, gross, cash, futureCredit, mode } = input;
  const amounts = { currency, fractionDigits: currencyFractionDigits(currency, 'en'), gross, cash, futureCredit };
  const result = await quoteAlgaPayAdjustment(trx, tenant, source, input.mode === 'repayment'
    ? { ...amounts, mode: input.mode }
    : {
      ...amounts,
      mode: input.mode,
      selection: input.selection.kind === 'custom'
        ? { ...input.selection, mapping: await readAlgaPayAdjustmentQuoteMapping(trx, tenant, source.invoiceId) }
        : input.selection,
    });
  if (mode !== 'credit') {
    if (result.kind === 'quoted') {
      const code = await cashEligibilityError(trx, tenant, result.quote, input.reason, lockRoute, mode);
      if (code) return { kind: 'cash_unavailable', code };
    } else if (result.kind === 'unavailable' && result.code === 'ineligible_settlement'
      && await isPendingAlgaPayAdjustmentAch(trx, tenant, source)) {
      return { kind: 'cash_unavailable', code: 'pending_ach' };
    }
  }
  return result;
}
