import { AMP_BILLING_TABLES } from '@alga-psa/migration-spec';

/** Actual importer capability, independent of deployment model or edition.
 * Carrying financial rows is useful for partial imports, but cannot restore a
 * fresh tenant's balances. This guard applies to legacy workspace restores.
 */
export function unsupportedWorkspaceBilling(counts: Readonly<Record<string, number | undefined>>): string[] {
  return AMP_BILLING_TABLES.filter(entity => (counts[entity] ?? 0) > 0);
}

export function assertWorkspaceBillingSupported(counts: Readonly<Record<string, number | undefined>>): void {
  const entities = unsupportedWorkspaceBilling(counts);
  if (entities.length === 0) return;
  throw new Error(
    `Workspace restore cannot apply billing entities: ${entities.join(', ')}. ` +
    'Keep the source and package. Have the installation operator run --check-transfer and ' +
    'use --transfer with a compatible tenant-owner export for billing restoration and balance reconciliation. ' +
    'Do not remove financial rows or relabel the package to bypass this check. ' +
    'Ordinary partial imports are separate and do not restore a tenant.',
  );
}

/** Only declarative client defaults cross the boundary. In particular,
 * auto-invoicing and provider configuration are never copied. */
export const clientBillingFields = [
  'default_currency_code', 'is_tax_exempt', 'billing_cycle', 'payment_terms',
  'billing_email', 'invoice_delivery_method', 'preferred_payment_method',
] as const;

export function clientBillingDefaults(extension: unknown) {
  const billing = JSON.parse(String(extension))?.billing;
  if (!billing || typeof billing.default_currency_code !== 'string' || !/^[A-Z]{3}$/.test(billing.default_currency_code)
    || typeof billing.is_tax_exempt !== 'boolean' || typeof billing.billing_cycle !== 'string'
    || clientBillingFields.some(key => key !== 'is_tax_exempt' && billing[key] !== null && typeof billing[key] !== 'string')) {
    throw new Error('Missing or invalid client billing defaults');
  }
  return Object.fromEntries(clientBillingFields.map(key => [key, billing[key]]));
}
