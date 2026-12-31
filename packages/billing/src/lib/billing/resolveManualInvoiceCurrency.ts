import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

export class MissingManualInvoiceCurrencyError extends Error {
  constructor(
    message = 'No currency code is configured for this manual invoice, client, or tenant billing settings',
  ) {
    super(message);
    this.name = 'MissingManualInvoiceCurrencyError';
  }
}

function normalizeCurrencyCode(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim().toUpperCase();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolves the currency code for a manual invoice in precedence order:
 *   1. Explicit requested currency code
 *   2. Client default currency code
 *   3. Tenant default billing settings currency code
 *
 * Throws `MissingManualInvoiceCurrencyError` when none of the three sources
 * yields a non-empty currency code rather than falling back to a hardcoded currency.
 */
export async function resolveManualInvoiceCurrency(
  trx: Knex | Knex.Transaction,
  tenant: string,
  clientDefaultCurrency: string | null | undefined,
  requestedCurrencyCode?: string | null,
): Promise<string> {
  const direct = normalizeCurrencyCode(requestedCurrencyCode) ?? normalizeCurrencyCode(clientDefaultCurrency);
  if (direct) {
    return direct;
  }

  const billingSettings = await tenantDb(trx, tenant)
    .table('default_billing_settings')
    .select('default_currency_code')
    .first();

  const tenantDefault = normalizeCurrencyCode(billingSettings?.default_currency_code);
  if (tenantDefault) {
    return tenantDefault;
  }

  throw new MissingManualInvoiceCurrencyError();
}
