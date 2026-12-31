import { buildRecurringServicePeriodScheduleKey } from '@alga-psa/shared/billingClients/recurringServicePeriodKeys';
import { AMP_BILLING_TABLES, parseFormatVersion } from '@alga-psa/migration-spec';
import { FULL_TRANSFER_MINIMUM_MINOR } from './types';
import { REVERSAL_REFERENCE_PREFIX } from '@alga-psa/billing/lib/payments/paymentSources';

export { FULL_TRANSFER_MINIMUM_MINOR };

export function supportsFullTransfer(version: unknown): boolean {
  const parsed = typeof version === 'string' && parseFormatVersion(version);
  return Boolean(parsed && parsed.major === 2 && parsed.minor >= FULL_TRANSFER_MINIMUM_MINOR);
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
  'billing_type', 'credit_limit', 'tax_id_number', 'tax_exemption_certificate',
] as const;

/** The billing profile a ticket, an asset or a location bills through, as a package identity. */
export function billingProfileReference(extension: unknown): string | null {
  const profile = JSON.parse(String(extension ?? 'null'))?.billing_profile_package_record_id ?? null;
  if (profile !== null && typeof profile !== 'string') throw new Error('Invalid billing profile reference');
  return profile;
}

/** The records an asset came from, by the asset's own column: package identities in its extension. */
export const assetOriginFields = {
  vendor_id: { field: 'supplier_package_record_id', target: 'suppliers' },
  service_id: { field: 'service_package_record_id', target: 'services' },
  stock_unit_id: { field: 'inventory_unit_package_record_id', target: 'inventory_units' },
} as const;
export function assetOrigin(extension: unknown, column: keyof typeof assetOriginFields): string | null {
  const origin = JSON.parse(String(extension ?? 'null'))?.[assetOriginFields[column].field] ?? null;
  if (origin !== null && typeof origin !== 'string') throw new Error('Invalid asset origin');
  return origin;
}

/** The client's nominated billing contact, as a package identity the ledger can
 * resolve. A native UUID would be another tenant's row. */
export function clientBillingContact(extension: unknown): string | null {
  const contact = JSON.parse(String(extension))?.billing?.billing_contact_package_record_id ?? null;
  if (contact !== null && typeof contact !== 'string') throw new Error('Invalid client billing contact');
  return contact;
}

export function clientBillingDefaults(extension: unknown) {
  const billing = JSON.parse(String(extension))?.billing;
  if (!billing || typeof billing.default_currency_code !== 'string' || !/^[A-Z]{3}$/.test(billing.default_currency_code)
    || typeof billing.is_tax_exempt !== 'boolean' || typeof billing.billing_cycle !== 'string'
    || (billing.credit_limit != null && !Number.isSafeInteger(billing.credit_limit))
    || clientBillingFields.some(key => key !== 'credit_limit' && billing[key] !== null &&
      typeof billing[key] !== (['is_tax_exempt', 'is_inactive'].includes(key) ? 'boolean' : 'string'))) {
    throw new Error('Missing or invalid client billing defaults');
  }
  return Object.fromEntries(clientBillingFields.map(key => [key, billing[key] ?? null]));
}

export function locationTaxRegion(extension: unknown) {
  const { region_code } = JSON.parse(String(extension));
  if (region_code !== null && typeof region_code !== 'string') throw new Error('Missing location tax region');
  return region_code;
}

/**
 * The location fields invoice delivery and invoice display read: which address
 * is the billing one, which is the default, whether it is still in use, and the
 * address's own email. Restoring a reduced projection silently re-routes an
 * invoice to a different recipient.
 */
export const locationBillingFields = ['email', 'is_active', 'is_default', 'is_billing_address'] as const;

export function locationBillingDetails(extension: unknown) {
  const billing = JSON.parse(String(extension));
  for (const key of locationBillingFields) {
    const value = billing[key];
    if (value !== null && typeof value !== (key === 'email' ? 'string' : 'boolean')) {
      throw new Error('Missing or invalid location billing details');
    }
  }
  return Object.fromEntries(locationBillingFields.map(key => [key, billing[key]]));
}

/** Tenant defaults every client without an override is billed by. Preferences of a payment provider are not among them. */
export const tenantBillingDefaultFields = [
  'zero_dollar_invoice_handling', 'suppress_zero_dollar_invoices', 'enable_credit_expiration', 'credit_expiration_days',
  'credit_expiration_notification_days', 'credit_auto_apply_enabled', 'credit_application_order', 'credit_service_type_restriction_mode',
  'default_renewal_mode', 'default_notice_period_days', 'renewal_due_date_action_policy', 'default_quote_validity_days', 'default_payment_terms',
] as const;
/** The same defaults that name another record. They travel as package identities. */
export const tenantBillingDefaultReferences = {
  renewal_ticket_board_id: 'work_boards',
  renewal_ticket_status_id: 'work_statuses',
  renewal_ticket_priority: 'work_priorities',
  renewal_ticket_assignee_id: 'people',
  default_time_entry_service_id: 'services',
} as const;

/** Tenant-wide declarative billing policy: the currency amounts are quoted in,
 * the tax source a client with no override inherits, and the number sequences a
 * restored invoice or quote must not collide with. No provider credentials. */
export interface WorkspaceBillingPolicy {
  currency: string | null;
  taxSource: string | null;
  allowExternalTaxOverride: boolean | null;
  /** `null` when the source never saved billing settings. */
  defaults: Record<string, unknown> | null;
  defaultReferences: Partial<Record<keyof typeof tenantBillingDefaultReferences, string | null>>;
  /** Service types prepaid credit may pay for, as package identities. */
  creditServiceTypes: string[] | null;
  defaultTaxRate: string | null;
  numbering: Array<{ entity_kind: string; prefix: string | null; prefix_date_format: string | null; padding_length: number | null; initial_value: number; last_number: number }>;
}

export function workspaceBillingPolicy(extension: unknown): WorkspaceBillingPolicy {
  const parsed = JSON.parse(String(extension));
  const numbering = Array.isArray(parsed.numbering) ? parsed.numbering : [];
  for (const row of numbering) {
    if (typeof row?.entity_kind !== 'string' || !Number.isSafeInteger(row.initial_value) || !Number.isSafeInteger(row.last_number)) {
      throw new Error('Invalid numbering sequence');
    }
  }
  if (parsed.defaults === undefined || (parsed.defaults !== null
    && tenantBillingDefaultFields.some(field => !Object.hasOwn(parsed.defaults, field)))) {
    throw new Error('Missing tenant billing defaults');
  }
  return {
    // By name, never as a whole: the row it becomes part of also has a tenant column.
    defaults: parsed.defaults && Object.fromEntries(tenantBillingDefaultFields.map(field => [field, parsed.defaults[field]])),
    defaultReferences: parsed.defaultReferences ?? {},
    creditServiceTypes: parsed.creditServiceTypes ?? null,
    defaultTaxRate: parsed.defaultTaxRate ?? null,
    currency: parsed.currency ?? null,
    taxSource: parsed.taxSource ?? null,
    allowExternalTaxOverride: parsed.allowExternalTaxOverride ?? null,
    numbering,
  };
}

/**
 * The accounting sync keys a reversal by writing `reversal:<payment row>` into
 * the offsetting row's reference, with no row metadata. Carried verbatim that
 * marker names a payment row in the source installation, so on restore it is
 * re-pointed at the row it actually offsets here. A reference that is not a
 * marker is the producer's own text and travels untouched.
 */
export function restoredReversalReference(reference: unknown, paymentRowId: string | null): string | null {
  const text = reference == null ? null : String(reference);
  if (text == null || !text.startsWith(REVERSAL_REFERENCE_PREFIX) || !paymentRowId) return text;
  return `${REVERSAL_REFERENCE_PREFIX}${paymentRowId}`;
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
