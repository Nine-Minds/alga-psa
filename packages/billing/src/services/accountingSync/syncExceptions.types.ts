import type {
  AccountingExceptionScopeFilter,
} from '@shared/workflow/persistence/accountingExceptionScope';
import type { WorkflowTaskSubject } from '@shared/workflow/persistence/workflowTaskAccess';

export const SYNC_EXCEPTION_TASK_TYPES = [
  'accounting_sync_drift',
  'accounting_sync_unmapped_payment',
  'accounting_sync_export_error',
  'accounting_sync_customer_unlinked',
  'accounting_connection_expired',
] as const;

export type SyncExceptionType = (typeof SYNC_EXCEPTION_TASK_TYPES)[number];

export interface SyncExceptionUnmappedInvoiceRef {
  external_invoice_id: string;
  external_invoice_number?: string | null;
}

export interface SyncExceptionRecordLinks {
  client_href?: string | null;
  invoice_href?: string | null;
  batch_href?: string | null;
  settings_href?: string | null;
}

export interface SyncExceptionContext {
  adapter_type?: 'quickbooks_online' | 'xero' | string;
  provider_label?: string;
  realm?: string | null;
  organisation_name?: string | null;
  direction?: 'inbound' | 'outbound';
  occurred_at?: string | null;
  first_seen_at?: string | null;
  last_seen_at?: string | null;
  summary_code?: string | null;
  what_happened?: string | null;
  impact?: string | null;
  next_step?: string | null;
  alga_client_id?: string | null;
  client_name?: string | null;
  provider_customer_name?: string | null;
  alga_invoice_id?: string | null;
  alga_invoice_number?: string | null;
  alga_payment_id?: string | null;
  external_payment_id?: string | null;
  payment_reference?: string | null;
  external_invoice_id?: string | null;
  external_invoice_number?: string | null;
  unmapped_external_invoices?: SyncExceptionUnmappedInvoiceRef[];
  amount_cents?: number | null;
  currency_code?: string | null;
  external_sync_token?: string | null;
  external_updated_at?: string | null;
  record_links?: SyncExceptionRecordLinks | null;
  [key: string]: unknown;
}

export interface SyncExceptionScopeOptions {
  adapterType?: string | null;
  targetRealm?: string | null;
  realmAliases?: string[];
}

export interface AccountingExceptionCountOptions extends AccountingExceptionScopeFilter {
  subject?: WorkflowTaskSubject;
}

export interface SyncExceptionInput {
  type: SyncExceptionType;
  /** Alga-side entity kind the exception is about ('invoice', 'payment', 'client', 'connection', ...) */
  entityType: string;
  /** Stable identifier used for dedupe (one open exception per entity+type+provider+realm) */
  entityId: string;
  title: string;
  context: SyncExceptionContext;
}

export type SyncExceptionContextResolver = (
  current: Record<string, unknown>
) => { context: Record<string, unknown>; complete: boolean } | undefined;

export interface SyncExceptionService {
  /**
   * File an exception, deduplicated to one open task per entity+type+provider+realm:
   * an existing open task gets its context updated instead of a duplicate.
   * Returns whether a new task was created.
   */
  createOrUpdate(
    input: SyncExceptionInput,
    mergeContext?: (previous: Record<string, unknown>, incoming: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<{ created: boolean }>;

  /** Close the open exception for an entity+type (optionally scoped by provider+realm). */
  resolve(
    type: SyncExceptionType,
    entityType: string,
    entityId: string,
    resolveContextOrScope?: SyncExceptionContextResolver | SyncExceptionScopeOptions,
    scope?: SyncExceptionScopeOptions,
  ): Promise<void>;
}
