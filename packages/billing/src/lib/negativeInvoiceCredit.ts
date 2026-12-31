import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { v4 as uuidv4 } from 'uuid';

export async function numberCreditNote(trx: Knex.Transaction, tenant: string) {
  const { SharedNumberingService } = await import('@alga-psa/shared/services/numberingService');
  return {
    invoice_type: 'credit_note' as const,
    invoice_number: await SharedNumberingService.getNextNumber('CREDIT_NOTE', { knex: trx, tenant }),
  };
}

interface NegativeInvoiceCreditSource {
  invoice_id: string;
  invoice_number: string;
  client_id: string;
  billing_profile_id?: string | null;
  currency_code?: string | null;
  total_amount: number | string;
  refund_origin_leg_id?: string | null;
}

/** Post the issuance and available balance in the transaction finalizing the credit note. */
export async function postNegativeInvoiceCredit(
  trx: Knex.Transaction,
  tenant: string,
  invoice: NegativeInvoiceCreditSource,
  resolveExpiration: () => Promise<string | undefined>,
) {
  const db = tenantDb(trx, tenant);
  const amount = Math.abs(Number(invoice.total_amount));
  const createdAt = new Date().toISOString();
  const expirationDate = invoice.refund_origin_leg_id ? null : await resolveExpiration();
  const currency = String(invoice.currency_code ?? 'USD');
  const previousTransaction = await db.table('transactions')
    .where({ client_id: invoice.client_id })
    .orderBy('created_at', 'desc')
    .first('balance_after');

  const transactionId = uuidv4();
  const creditId = uuidv4();
  const credit = {
    tenant,
    client_id: invoice.client_id,
    billing_profile_id: invoice.billing_profile_id ?? null,
    ...(invoice.refund_origin_leg_id ? { refund_origin_leg_id: invoice.refund_origin_leg_id } : {}),
    transaction_id: transactionId,
    amount,
    created_at: createdAt,
    expiration_date: expirationDate,
    currency_code: currency,
  };

  await db.table('transactions').insert({
    ...credit,
    invoice_id: invoice.invoice_id,
    type: 'credit_issuance_from_negative_invoice',
    status: 'completed',
    description: `Credit issued from negative invoice ${invoice.invoice_number}`,
    balance_after: Number(previousTransaction?.balance_after ?? 0) + amount,
  });
  await db.table('credit_tracking').insert({
    ...credit,
    credit_id: creditId,
    remaining_amount: amount,
    is_expired: false,
    updated_at: createdAt,
  });

  return { transactionId, creditId, amount, currency, createdAt };
}
