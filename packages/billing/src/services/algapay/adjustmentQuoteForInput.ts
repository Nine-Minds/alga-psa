import { currencyFractionDigits, isSupportedCurrency } from '@alga-psa/core/formatters';
import { algapayTables } from '@alga-psa/db';
import { CreateRefundRequestSchema } from '@alga-psa/shared/lib/algapay';
import type { Knex } from 'knex';
import type { z } from 'zod';
import type { adjustmentQuoteInput } from './adjustmentActionInput';
import { quoteAlgaPayAdjustment, type AdjustmentQuoteResult } from './adjustmentQuote';
import { readAlgaPayAdjustmentQuoteMapping } from './adjustmentQuoteMapping';
import { assertDelegationMatchesMapping } from './routing';
import { AlgaPayPublishGateError, isAlgaPayConnectionUsable } from './types';

type Input = z.output<typeof adjustmentQuoteInput>;
type Quote = Extract<AdjustmentQuoteResult, { kind: 'quoted' }>['quote'];

/** Validate the local refund route without creating a command or consulting the processor. */
export async function canReserveAlgaPayCash(
  trx: Knex.Transaction, tenant: string, quote: Quote, reason: string,
): Promise<boolean> {
  const { source, amounts } = quote;
  const pay = algapayTables(trx, tenant);
  const [connection, delegation, payment] = await Promise.all([
    pay.connections().where({ connection_id: source.connectionId }).first(),
    pay.invoiceDelegations().where({
      connection_id: source.connectionId, delegation_id: source.delegationId, invoice_id: source.invoiceId,
    }).first(),
    pay.transactionIdentities().where({ connection_id: source.connectionId, transaction_id: source.transactionId }).first(),
  ]);
  const method = payment?.metadata?.method;
  const grants = connection?.grants?.granted;
  if (!connection || !delegation || !isAlgaPayConnectionUsable(connection)
    || connection.capabilities?.enabled?.refunds !== true
    || !Array.isArray(grants) || !grants.includes('refunds:write')
    || source.remotePaymentId !== source.remotePaymentId.trim()
    || (method !== 'card' && method !== 'ach_debit')) return false;

  const mapping = await pay.merchantMappings().where({
    connection_id: source.connectionId, mapping_id: delegation.mapping_id, status: 'active',
  }).first();
  const generation = connection.capabilities.writer_generation;
  if (!mapping || typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1
    || mapping.writer_generation !== generation || delegation.writer_generation !== generation) return false;
  try {
    assertDelegationMatchesMapping(delegation, mapping);
  } catch (error) {
    if (error instanceof AlgaPayPublishGateError) return false;
    throw error;
  }

  return CreateRefundRequestSchema.safeParse({
    payment_id: source.remotePaymentId, amount: amounts.cash, currency: source.currency, reason,
  }).success;
}

/** Keep the action preview and the locked submission on the same calculation and eligibility path. */
export async function quoteAlgaPayAdjustmentForInput(
  trx: Knex.Transaction, tenant: string, input: Input, currency: string,
): Promise<AdjustmentQuoteResult | { kind: 'cash_unavailable' }> {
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
  if (result.kind === 'quoted' && mode !== 'credit' && !await canReserveAlgaPayCash(trx, tenant, result.quote, input.reason)) {
    return { kind: 'cash_unavailable' };
  }
  return result;
}
