import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isSupportedCurrency } from '@alga-psa/core';

/**
 * Explicit fallback billing currency used when a tenant has not configured
 * `default_billing_settings.default_currency_code` (and no contract or client
 * currency is present). Centralizing it here keeps every billing, preview,
 * snapshot, and quote path consistent without scattering literal `'USD'` values.
 */
export const DEFAULT_BILLING_CURRENCY = 'USD' as const;

/**
 * The tenant's explicitly configured default billing currency
 * (`default_billing_settings.default_currency_code`), or null when none is
 * configured. Use this when missing tenant configuration must block (e.g.
 * AMP/pricebook CSV imports with blank currency cells or default_rate-only API writes).
 */
export async function getTenantDefaultCurrency(
  trx: Knex | Knex.Transaction,
  tenant: string,
): Promise<string | null> {
  if (typeof trx !== 'function') return null;
  const row = await tenantDb(trx, tenant)
    .table('default_billing_settings')
    .first('default_currency_code');
  const code = typeof row?.default_currency_code === 'string' ? row.default_currency_code.trim() : '';
  return code && isSupportedCurrency(code) ? code : null;
}

/**
 * The effective tenant default billing currency: the configured tenant currency
 * when present, falling back to `DEFAULT_BILLING_CURRENCY` so unconfigured
 * existing tenants are not blocked from invoicing, previewing, or quoting.
 */
export async function getEffectiveTenantDefaultCurrency(
  trx: Knex | Knex.Transaction,
  tenant: string,
): Promise<string> {
  return (await getTenantDefaultCurrency(trx, tenant)) ?? DEFAULT_BILLING_CURRENCY;
}
