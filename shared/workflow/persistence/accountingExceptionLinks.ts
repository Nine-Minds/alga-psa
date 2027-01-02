export type AccountingExceptionProvider = 'quickbooks_online' | 'xero';

export const ACCOUNTING_EXCEPTION_TASK_TYPES = [
  'accounting_sync_drift',
  'accounting_sync_unmapped_payment',
  'accounting_sync_export_error',
  'accounting_sync_customer_unlinked',
  'accounting_connection_expired',
] as const;

export type AccountingExceptionTaskType = (typeof ACCOUNTING_EXCEPTION_TASK_TYPES)[number];

export const ACCOUNTING_EXCEPTIONS_URL_SCOPE = 'accounting-exceptions';
export const ACCOUNTING_EXCEPTIONS_TASK_SCOPE = 'accounting_exceptions';
export const ACCOUNTING_EXCEPTIONS_CHANGED_EVENT = 'accounting-exceptions-changed';

export function isAccountingExceptionProvider(value: unknown): value is AccountingExceptionProvider {
  return value === 'quickbooks_online' || value === 'xero';
}

export function isAccountingExceptionTaskType(value: unknown): value is AccountingExceptionTaskType {
  return (
    typeof value === 'string' &&
    (ACCOUNTING_EXCEPTION_TASK_TYPES as readonly string[]).includes(value)
  );
}

export function accountingProviderLabel(adapterType: string | null | undefined): 'QuickBooks' | 'Xero' {
  return adapterType === 'xero' ? 'Xero' : 'QuickBooks';
}

/**
 * Canonical User Activities deep-link for a provider + organisation's open accounting exceptions.
 * Falls back to `/msp/user-activities` when provider or realm is missing/unsupported.
 */
export function buildAccountingExceptionsActivitiesHref(params: {
  adapterType?: string | null;
  targetRealm?: string | null;
}): string {
  const realm = typeof params.targetRealm === 'string' ? params.targetRealm.trim() : '';
  if (!isAccountingExceptionProvider(params.adapterType) || !realm) {
    return '/msp/user-activities';
  }
  const search = new URLSearchParams({
    scope: ACCOUNTING_EXCEPTIONS_URL_SCOPE,
    provider: params.adapterType,
    realm,
  });
  return `/msp/user-activities?${search.toString()}`;
}
