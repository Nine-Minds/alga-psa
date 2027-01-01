export type DeliverableSyncOperationType =
  | 'export_invoice'
  | 'export_credit_memo'
  | 'export_vendor_bill'
  | 'apply_credit'
  | 'record_payment'
  | 'void_invoice';

export const ALGAPAY_ACCOUNTING_OPERATIONS = [
  'algapay_cash_correction',
  'algapay_spendable_credit',
  'algapay_repayment_reversal',
] as const;

export type AlgaPayAccountingOperationType = typeof ALGAPAY_ACCOUNTING_OPERATIONS[number];
export type SyncOperationType = DeliverableSyncOperationType | AlgaPayAccountingOperationType;

export type SyncOperationStatus = 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped';

export interface AccountingSyncOperation {
  op_id: string;
  tenant: string;
  adapter_type: string;
  target_realm: string | null;
  target_organisation_id?: string | null;
  algapay_effect_id?: string | null;
  operation: SyncOperationType;
  alga_entity_type: string;
  alga_entity_id: string;
  status: SyncOperationStatus;
  attempts: number;
  last_error: string | null;
  payload: Record<string, unknown> | null;
  created_at: string;
  processed_at: string | null;
}

export interface EnqueueSyncOperationInput {
  tenant: string;
  adapterType: string;
  /** Immutable target realm — every queued operation is exact to one realm. */
  targetRealm: string;
  operation: DeliverableSyncOperationType;
  algaEntityType: string;
  algaEntityId: string;
  payload?: Record<string, unknown> | null;
}

export type SyncCycleStatus = 'running' | 'succeeded' | 'failed' | 'aborted';

export interface AccountingSyncCycleStats {
  paymentsApplied: number;
  paymentsReversed: number;
  paymentsSkipped: number;
  driftFound: number;
  /** Invoices voided in the provider and, in turn, voided in Alga this cycle. */
  externalVoidsApplied: number;
  customersUpdated: number;
  opsProcessed: number;
  opsFailed: number;
  unmappedIgnored: number;
  exceptionsCreated: number;
  refundReceiptsSeen: number;
  truncated: boolean;
}

export function emptyCycleStats(): AccountingSyncCycleStats {
  return {
    paymentsApplied: 0,
    paymentsReversed: 0,
    paymentsSkipped: 0,
    driftFound: 0,
    externalVoidsApplied: 0,
    customersUpdated: 0,
    opsProcessed: 0,
    opsFailed: 0,
    unmappedIgnored: 0,
    exceptionsCreated: 0,
    refundReceiptsSeen: 0,
    truncated: false
  };
}

export interface AccountingSyncCycleRecord {
  cycle_id: string;
  tenant: string;
  adapter_type: string;
  target_realm: string;
  status: SyncCycleStatus;
  started_at: string;
  finished_at: string | null;
  cursor_before: string | null;
  cursor_after: string | null;
  stats: AccountingSyncCycleStats | null;
  error: string | null;
}

/** Mapping-ledger sync_status values used by the sync engine. */
export const MAPPING_SYNC_STATUS = {
  synced: 'synced',
  drift: 'drift',
  externalVoided: 'external_voided',
  voided: 'voided'
} as const;

export interface AdjustmentSyncScope {
  knex: import('knex').Knex;
  tenantId: string;
  adapterType: string;
  targetRealm: string;
}

export interface AdjustmentSyncWork {
  operationId: string;
  effectId: string;
  step: 'correction' | 'cash_note_refund' | 'credit_application' | 'credit_restoration';
  /** Stable identity within the step, retained from the financial ledger. */
  reference: string;
  state: 'waiting' | 'blocked' | 'ready' | 'review';
  reason?: string;
  remoteIds?: Record<string, string>;
  allocationId?: string;
  targetInvoiceId?: string;
  amountMinor?: number;
  currency?: string;
}

export interface AdjustmentSyncPlan {
  work: AdjustmentSyncWork[];
  /** Original exports held until their eligibility and destination are verified. */
  heldInvoices: Set<string>;
  heldPayments: Set<string>;
  allowedOriginals: Set<string>;
}
