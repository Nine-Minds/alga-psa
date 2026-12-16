import { buildRecurringServicePeriodScheduleKey } from '@alga-psa/shared/billingClients/recurringServicePeriodKeys';
import { AMP_BILLING_TABLES, parseFormatVersion } from '@alga-psa/migration-spec';

// Older packages remain readable, but lack tax, user and usage coverage.
export function supportsFullTransfer(version: unknown): boolean {
  const parsed = typeof version === 'string' && parseFormatVersion(version);
  return Boolean(parsed && parsed.major === 2 && parsed.minor === 6);
}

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
  'default_currency_code', 'is_tax_exempt', 'is_inactive', 'region_code', 'billing_cycle', 'payment_terms',
  'billing_email', 'invoice_delivery_method', 'preferred_payment_method',
] as const;

export function clientBillingDefaults(extension: unknown) {
  const billing = JSON.parse(String(extension))?.billing;
  if (!billing || typeof billing.default_currency_code !== 'string' || !/^[A-Z]{3}$/.test(billing.default_currency_code)
    || typeof billing.is_tax_exempt !== 'boolean' || typeof billing.billing_cycle !== 'string'
    || clientBillingFields.some(key => billing[key] !== null &&
      typeof billing[key] !== (['is_tax_exempt', 'is_inactive'].includes(key) ? 'boolean' : 'string'))) {
    throw new Error('Missing or invalid client billing defaults');
  }
  return Object.fromEntries(clientBillingFields.map(key => [key, billing[key]]));
}

export function locationTaxRegion(extension: unknown) {
  const { region_code } = JSON.parse(String(extension));
  if (region_code !== null && typeof region_code !== 'string') throw new Error('Missing location tax region');
  return region_code;
}

export function contactInactive(extension: unknown) {
  const { is_inactive } = JSON.parse(String(extension));
  if (is_inactive !== null && typeof is_inactive !== 'boolean') throw new Error('Missing contact activity state');
  return is_inactive;
}

// Rebuild the key from destination identities. A source run key is execution
// state and must never be used to schedule or deduplicate a destination run.
export function recurringSchedule(tenant: string, row: Record<string, unknown>) {
  const { obligation_id, cadence_owner, due_position } = row;
  if (typeof obligation_id !== 'string' || (cadence_owner !== 'client' && cadence_owner !== 'contract')
    || (due_position !== 'advance' && due_position !== 'arrears')) throw new Error('Invalid recurring schedule');
  return buildRecurringServicePeriodScheduleKey({ tenant, obligationId: obligation_id, cadenceOwner: cadence_owner, duePosition: due_position });
}

export function supportedPeriod(periodKey: unknown, timing: unknown): boolean {
  if (!/^period:\d{4}-\d{2}-\d{2}:\d{4}-\d{2}-\d{2}$/.test(String(periodKey))) return false;
  if (timing == null) return true;
  const metadata = typeof timing === 'string' ? JSON.parse(timing) : timing;
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata) &&
    Object.entries(metadata).every(([key, value]) =>
      (key === 'boundarySource' && value === 'assignment_start_date') ||
      (key === 'anchorDate' && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z)?$/.test(value)));
}
