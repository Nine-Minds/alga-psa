import type { Knex } from 'knex';
import { tenantDb, type TenantDb } from './tenantDb';

/**
 * AlgaPay local persistence (plan pl-9b55ce36, slice S2).
 *
 * Row types and tenant-scoped table accessors for the `algapay_*` tables. Dark: nothing in a route,
 * action, job or UI calls these yet; later slices build the behaviour on top. Rows hold opaque
 * references and non-secret metadata only — credentials live in the installation secret store.
 *
 * Every table is keyed by `tenant`; children of a connection also carry `connection_id`, and the
 * database enforces `(tenant, connection_id, …)` composite foreign keys.
 */

export type AlgapayConnectionStatus =
  | 'pending_authorization'
  | 'pending_requirements'
  | 'ready'
  | 'restricted'
  | 'offline'
  | 'disconnected';

/**
 * Shape written into `algapay_connections.grants` by the connection lifecycle (slice S3).
 * Non-secret remote state only. Kept in jsonb rather than new columns so the dark slice adds no schema.
 */
export interface AlgapayConnectionGrantsJson {
  granted?: string[];
  [key: string]: unknown;
}

/**
 * Shape written into `algapay_connections.capabilities` (slice S3): enabled capabilities plus the remote
 * merchant summary, verification state, pending requirements, terms and onboarding-flow bookkeeping.
 * Never holds credentials or the poll handle; those live in the installation secret store.
 */
export interface AlgapayConnectionStateJson {
  enabled?: Record<string, boolean>;
  merchant?: {
    merchant_id: string;
    display_name: string;
    country: string;
    supported_currencies: string[];
  } | null;
  verification_state?: string | null;
  pending_requirements?: string[];
  remote_status?: string | null;
  remote_connection_id?: string | null;
  terms?: { terms_id: string; version: string; accepted_at: string } | null;
  degraded_reason?: string | null;
  /** Expiry of the current approval flow; the handle itself is a secret and is never stored here. */
  flow?: { state: 'awaiting_approval' | 'expired' | 'abandoned' | 'none'; expires_at: string | null } | null;
  /**
   * Set at the local cut; cleared only after AlgaPay has confirmed the revoke (a 200 that names this
   * connection as `revoked`) AND the credentials secret has been deleted. Until then the credentials
   * secret exists and may be used only for the remote revoke.
   *
   * `reason` is the stage:
   *  - 'awaiting_remote_revoke'  cut recorded, remote call not yet made
   *  - 'remote_revoke_failed'    transient failure (network, 5xx, 429); a plain retry is expected to work
   *  - 'needs_reconciliation'    unresolved or contradictory remote answer; `detail` says which. NOT a success
   *  - 'cleanup_pending'         AlgaPay confirmed (see `remote_revoke_confirmation`); only deleting the
   *                              credentials secret is outstanding. A retry makes no remote call.
   * `request` and `idempotency_key` are the exact intent; every retry replays both unchanged.
   * `revoke_reason` mirrors `request.reason` (rows cut by the first S3 code only have this).
   * `detail` is a short machine code (never provider text or secrets).
   */
  remote_revoke_pending?: {
    reason: string;
    recorded_at: string;
    revoke_reason?: string;
    request?: { reason: string; initiator_reference?: string };
    idempotency_key?: string;
    detail?: string | null;
    last_attempt_at?: string | null;
    /** Failed transient attempts so far; at the limit the revoke is surfaced for reconciliation. */
    attempts?: number;
    /** The remote connection this revoke targets, fixed at the local cut; a retry never aims elsewhere. */
    target_connection_id?: string;
  } | null;
  /** Written once AlgaPay confirmed the revoke; survives clearing `remote_revoke_pending`. */
  remote_revoke_confirmation?: { remote_revoked_at: string; confirmed_at: string } | null;
  /** Last known remote writer generation aligned with `algapay_merchant_mappings.writer_generation`. */
  writer_generation?: number | null;
  /**
   * Non-secret bookkeeping for an authorized installation transfer or writer rotation (slice S4).
   * While set, outbound publishes are fenced until exchange AND snapshot reconciliation complete.
   */
  transfer?: {
    state: 'awaiting_approval' | 'reconciliation_pending';
    reason: 'transfer' | 'writer_rotation';
    target_installation_ref: string;
    previous_writer_generation: number;
    rotated_writer_generation?: number | null;
    started_at: string;
    exchanged_at?: string | null;
  } | null;
  /** Set when AlgaPay or a sync detects this installation is a stale writer (slice S4). */
  writer_fenced?: {
    reason: 'stale_writer_generation';
    detected_at: string;
    local_writer_generation: number;
  } | null;
  /** Fee schedule last advertised by AlgaPay (contract v1). Absent until approval completes. */
  fee_schedule?: {
    version: string;
    reference: string;
    currency: string;
    effective_at: string;
    card: { percentage_basis_points: number; fixed_amount: number };
    ach_debit: { flat_amount: number };
    return_fee: number;
    dispute_fee: number;
  } | null;
  /** Independent AlgaPay merchant console URL last advertised by GET /connections/current. */
  console_url?: string | null;
  /**
   * Non-secret outbound sync, snapshot-repair, and reconciliation discrepancy bookkeeping (slice S5).
   * Never holds credentials, bearer tokens, or payer PII.
   */
  sync?: {
    repair_required?: boolean;
    repair_reason?: string | null;
    repair_detected_at?: string | null;
    last_snapshot_id?: string | null;
    last_snapshot_at?: string | null;
    last_snapshot_high_water_sequence?: number | null;
    unknown_financial_schema?: {
      event_id: string;
      sequence: number;
      schema_version: string;
      event_type: string;
      detected_at: string;
    } | null;
    discrepancies?: Array<{
      code: string;
      entity_type: 'delegation' | 'event' | 'command' | 'snapshot';
      entity_ref: string;
      detail: string;
      detected_at: string;
    }>;
  } | null;
  [key: string]: unknown;
}

export interface AlgapayConnectionRow {
  tenant: string;
  connection_id: string;
  installation_ref: string;
  tenant_ref: string;
  status: AlgapayConnectionStatus;
  health: string;
  terms_ref: string | null;
  grants: AlgapayConnectionGrantsJson;
  capabilities: AlgapayConnectionStateJson;
  last_sync_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface AlgapayMerchantMappingRow {
  tenant: string;
  connection_id: string;
  mapping_id: string;
  merchant_ref: string;
  provider: string;
  is_default: boolean;
  /** Rotates on installation transfer; stale writers are fenced by it. */
  writer_generation: number;
  status: 'active' | 'transferring' | 'retired';
  created_at: Date;
  updated_at: Date;
}

export type AlgapayOnlinePaymentMethod = 'ach_debit' | 'card';

export type AlgapayDeliveryMode = 'automatic' | 'local' | 'delegated' | 'nonpayment';

/**
 * Non-secret per-level AlgaPay collection and data-sharing preference overrides (slices S7–S8).
 * Stored in nullable `algapay_preferences` JSONB columns on `default_billing_settings`,
 * `client_billing_settings`, `client_billing_profiles`, and `invoices`.
 * Null/omitted fields inherit from the parent level (MSP -> client -> billing profile -> invoice).
 */
export interface AlgapayPreferencesJson {
  enabled?: boolean | null;
  allowed_methods?: AlgapayOnlinePaymentMethod[] | null;
  share_contact?: boolean | null;
  share_description?: boolean | null;
  share_pdf?: boolean | null;
  delivery_mode?: AlgapayDeliveryMode | null;
}

export type AlgapayDelegationPendingAction =
  | 'amend_pending'
  | 'withdraw_pending'
  | 'authority_update_pending'
  | 'reconciliation_required';

/**
 * Non-secret, payer-PII-free record of an outside-settlement or remote-settlement mismatch
 * awaiting explicit reconciliation before authority renewal (slice S9, F007).
 */
export interface AlgapayOutsideSettlementMismatch {
  code: string;
  payment_id?: string | null;
  method?: string | null;
  amount_minor: number;
  local_balance_after_minor: number;
  effective_amount_minor?: number | null;
  detected_at: string;
  reconciled_at?: string | null;
  reconciled_by?: string | null;
  resolution_note?: string | null;
}

export interface AlgapayPendingPaymentJson {
  payment_id: string;
  transaction_id: string;
  allocation_id: string;
  attempt_id?: string | null;
  method: string;
  amount_minor: number;
  currency: string;
  started_at: string;
}

export interface AlgapayActiveDisputeJson {
  dispute_id: string;
  payment_id: string;
  original_transaction_id: string;
  amount_minor: number;
  currency: string;
  reason: string;
  evidence_due_by?: string | null;
  opened_at: string;
}

/** Bound to the tenant and invoice of the enclosing delegation row. */
export interface DirectAutopayEnrollmentBinding {
  billing_profile_id: string;
  payment_method_id: string;
  /** Exact PostgreSQL epoch seconds, including microseconds. */
  authorized_at_epoch: string;
}

/**
 * Non-secret, payer-PII-free delegation coordination state persisted in
 * `algapay_invoice_delegations.coordination_state` (slice S9, F007; extended S11, F011).
 */
export interface AlgapayDelegationCoordinationStateJson {
  /** The initial publication hold completed automatic credit resolution. */
  initial_credit_resolved?: true;
  /** Initial AlgaPay publication was cancelled in favor of direct collection. */
  initial_credit_released_to_direct?: true;
  /** Legacy marker. Carries no authority for exceptional scheduling. */
  initial_credit_released_to_direct_autopay?: true;
  initial_credit_direct_enrollment?: DirectAutopayEnrollmentBinding;
  pending_action?: AlgapayDelegationPendingAction | null;
  /** Latest posted repayment requiring a fresh, manual collection request. */
  repayment_hold_adjustment_id?: string;
  repayment_outstanding_minor?: number;
  /**
   * Retired remote payment-request IDs replaced by a newer manual request.
   * Intentionally reused by both repayment release and external-refund resume
   * so settlement, retired-request withdrawal, and autopay guards share one field.
   */
  repayment_retired_request_ids?: string[];
  /**
   * Revision of the latest manual replacement request (repayment release or
   * external-refund resume). Intentionally reused so autopay suppression and
   * per-request paid-amount checks apply identically to both replacement flows.
   */
  repayment_manual_request_revision?: number;
  repayment_release_command_id?: string;
  /** Command ID of the latest external-refund resume command that activated or adopted the request. */
  external_refund_resume_command_id?: string;
  /** Canonical request evidence, tied to the hold and remote revision. */
  repayment_remote_status?: {
    adjustment_id: string;
    revision: number;
    state: string;
    currency: string;
    amount_paid: number;
    amount_remaining: number;
    active_attempt_id: string | null;
  } | null;
  /** Monotonic local mutation counter blocking renewal until synced/reconciled. */
  pending_local_change_version?: number | null;
  /** Short machine error/block reason code (never secrets or payer PII). */
  blocked_reason?: string | null;
  /** Last known remote paid amount in integer minor units. */
  remote_amount_paid_minor?: number | null;
  /** Last known remote remaining amount in integer minor units. */
  remote_amount_remaining_minor?: number | null;
  /** True when explicit reconciliation is required before renewing collection authority. */
  reconciliation_required?: boolean;
  /** Mismatches from outside settlements or remote conflicts preserved for review. */
  outside_settlement_mismatches?: AlgapayOutsideSettlementMismatch[];
  /** Active in-flight payment (e.g. pending ACH) suppressing reminders, dunning & checkout. */
  pending_payment?: AlgapayPendingPaymentJson | null;
  /** Active open dispute on a payment for this delegation (cleared when won/lost). */
  active_dispute?: AlgapayActiveDisputeJson | null;
  /** Outcome of the most recently resolved dispute ('won' | 'lost'). */
  last_dispute_outcome?: 'won' | 'lost' | null;
  /** Last local mutation kind applied to this delegated invoice. */
  last_local_mutation_kind?: string | null;
  last_local_mutation_at?: string | null;
  /** Timestamp of the most recent remote state sync/reconciliation. */
  last_reconciled_at?: string | null;
}

export interface AlgapayInvoiceDelegationRow {
  tenant: string;
  connection_id: string;
  delegation_id: string;
  invoice_id: string;
  mapping_id: string;
  /** Pinned at delegation time. */
  merchant_ref: string;
  provider: string;
  revision: number;
  state: string;
  remote_request_id: string | null;
  hosted_url: string | null;
  authority_expires_at: Date | null;
  writer_generation: number;
  /** Last balance (minor units) confirmed at AlgaPay. */
  effective_amount_minor: string | number | null;
  /** Local balance due (minor units) awaiting remote sync/reconciliation; null when aligned. */
  pending_amount_minor: string | number | null;
  /** Non-secret, payer-PII-free coordination bookkeeping. */
  coordination_state: AlgapayDelegationCoordinationStateJson | null;
  created_at: Date;
  updated_at: Date;
}

export type AlgapayCommandStatus = 'held_for_credit' | 'pending' | 'in_flight' | 'succeeded' | 'failed' | 'cancelled';

export interface AlgapayCommandOutboxRow {
  tenant: string;
  connection_id: string;
  command_id: string;
  delegation_id: string | null;
  operation: string;
  idempotency_key: string;
  payload: Record<string, unknown>;
  status: AlgapayCommandStatus;
  attempt_count: number;
  next_attempt_at: Date;
  last_error_code: string | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface AlgapayEventInboxRow {
  tenant: string;
  connection_id: string;
  event_id: string;
  /** Per-connection delivery order. */
  sequence: string | number;
  schema_version: number;
  event_type: string;
  external_reference: string | null;
  request_id: string | null;
  request_revision: number | null;
  occurred_at: Date;
  payload: Record<string, unknown>;
  status: 'received' | 'applied' | 'quarantined' | 'ignored';
  received_at: Date;
  applied_at: Date | null;
}

export interface AlgapayEventCursorRow {
  tenant: string;
  connection_id: string;
  cursor: string | null;
  last_sequence: string | number;
  last_polled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export type AlgapayCommunicationKind = 'original' | 'revision' | 'reminder' | 'receipt';

export interface AlgapayDeliveryRecordRow {
  tenant: string;
  connection_id: string;
  delivery_id: string;
  delegation_id: string;
  /** 'original' | 'revision:<n>' | 'reminder:<n>' | 'receipt:<transaction id>' — one owner row each. */
  communication_key: string;
  communication_kind: AlgapayCommunicationKind;
  owner: 'psa' | 'algapay';
  send_reference: string;
  resend_count: number;
  status: string;
  acknowledged_at: Date | null;
  remote_delivery_id?: string | null;
  provider_message_id?: string | null;
  bounce_reason?: string | null;
  delay_reason?: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface AlgapayAttemptReservationRow {
  tenant: string;
  connection_id: string;
  reservation_id: string;
  delegation_id: string;
  attempt_ref: string;
  revision: number;
  amount_minor: string | number;
  currency_code: string;
  status: 'reserved' | 'confirmed' | 'resolved' | 'released' | 'expired';
  expires_at: Date;
  resolved_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface AlgapayTransactionIdentityRow {
  tenant: string;
  connection_id: string;
  transaction_id: string;
  delegation_id: string | null;
  /** Corrections name the original transaction. */
  original_transaction_id: string | null;
  transaction_kind: string;
  amount_minor: string | number;
  currency_code: string;
  first_event_id: string | null;
  applied_at: Date | null;
  /** Non-secret, payer-PII-free transaction metadata (payment_id, method, failure/return codes). */
  metadata?: Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
}

export interface AlgapayAllocationIdentityRow {
  tenant: string;
  connection_id: string;
  allocation_id: string;
  transaction_id: string;
  invoice_id: string;
  amount_minor: string | number;
  currency_code: string;
  applied_at: Date | null;
  /** Linked `invoice_payments.payment_id` written when this allocation settled or reversed AR. */
  alga_payment_id?: string | null;
  created_at: Date;
  updated_at: Date;
}

export type AlgapayFeeKind = 'processing' | 'return' | 'dispute' | 'payout';

export interface AlgapayFeeRecordRow {
  tenant: string;
  connection_id: string;
  fee_id: string;
  transaction_id: string;
  original_transaction_id: string | null;
  fee_kind: AlgapayFeeKind;
  invoice_id: string | null;
  delegation_id: string | null;
  amount_minor: string | number;
  currency_code: string;
  method: string | null;
  occurred_at: Date;
  source_event_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export type AlgapayPayoutStatus = 'pending' | 'in_transit' | 'paid' | 'failed' | 'canceled';

export interface AlgapayPayoutRow {
  tenant: string;
  connection_id: string;
  payout_id: string;
  status: AlgapayPayoutStatus;
  currency_code: string;
  gross_amount_minor: string | number;
  fee_amount_minor: string | number;
  net_amount_minor: string | number;
  payment_ids: string[];
  transaction_ids: string[];
  arrival_date: string;
  paid_at: Date | null;
  failure_reason: string | null;
  last_event_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export type AlgapayDisputeStatus = 'opened' | 'won' | 'lost';

export interface AlgapayDisputeRow {
  tenant: string;
  connection_id: string;
  dispute_id: string;
  payment_id: string;
  transaction_id: string;
  allocation_id: string;
  original_transaction_id: string;
  delegation_id: string | null;
  invoice_id: string | null;
  status: AlgapayDisputeStatus;
  amount_minor: string | number;
  currency_code: string;
  reason: string;
  evidence_due_by: Date | null;
  opened_at: Date | null;
  resolved_at: Date | null;
  resolution_transaction_id: string | null;
  resolution_allocation_id: string | null;
  last_event_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export type AlgapayDiscrepancyStatus = 'open' | 'resolved';

export type AlgapayDiscrepancyConflictKind =
  | 'currency'
  | 'identity'
  | 'balance'
  | 'overpayment'
  | 'non_payable_invoice'
  | 'reversal_mismatch'
  | 'payout_failed'
  | 'dispute_opened'
  | 'other';

export interface AlgapayDiscrepancyHistoryEntry {
  action: string;
  at: string;
  actor_id: string | null;
  note: string;
  metadata?: Record<string, unknown>;
}

export interface AlgapayReconciliationDiscrepancyRow {
  tenant: string;
  connection_id: string;
  discrepancy_id: string;
  dedupe_key: string;
  status: AlgapayDiscrepancyStatus;
  conflict_kind: AlgapayDiscrepancyConflictKind;
  delegation_id: string | null;
  invoice_id: string | null;
  event_id: string | null;
  transaction_id: string | null;
  allocation_id: string | null;
  original_transaction_id: string | null;
  expected_amount_minor: string | number | null;
  actual_amount_minor: string | number | null;
  expected_currency: string | null;
  actual_currency: string | null;
  detail: string;
  history: AlgapayDiscrepancyHistoryEntry[];
  resolved_at: Date | null;
  resolved_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export type AlgapayConsentStatus = 'pending' | 'active' | 'revoked';
export type AlgapayScheduleTiming = 'due_date' | 'finalization';
export type AlgapayCapApprovalStatus = 'active' | 'revoked' | 'invalidated';

export interface AlgapayBillingProfileAuthorizationRow {
  tenant: string;
  connection_id: string;
  billing_profile_id: string;
  client_id: string;
  customer_reference: string;
  authorization_reference: string | null;
  method: AlgapayOnlinePaymentMethod | null;
  masked_label: string | null;
  consent_status: AlgapayConsentStatus;
  max_amount_minor: string | number | null;
  currency_code: string | null;
  schedule_timing: AlgapayScheduleTiming;
  advance_notice_days: number;
  next_attempt_at: Date | null;
  authorized_at: Date | null;
  revoked_at: Date | null;
  revoked_reason: string | null;
  revoked_by_user_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface AlgapayInvoiceCapApprovalRow {
  tenant: string;
  connection_id: string;
  approval_id: string;
  delegation_id: string;
  invoice_id: string;
  billing_profile_id: string;
  approved_revision: number;
  approved_amount_minor: string | number;
  currency_code: string;
  approved_by_user_id: string;
  approved_at: Date;
  status: AlgapayCapApprovalStatus;
  invalidated_at: Date | null;
  invalidation_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export const ALGAPAY_TABLES = {
  connections: 'algapay_connections',
  merchantMappings: 'algapay_merchant_mappings',
  invoiceDelegations: 'algapay_invoice_delegations',
  commandOutbox: 'algapay_command_outbox',
  eventInbox: 'algapay_event_inbox',
  eventCursors: 'algapay_event_cursors',
  deliveryRecords: 'algapay_delivery_records',
  attemptReservations: 'algapay_attempt_reservations',
  transactionIdentities: 'algapay_transaction_identities',
  allocationIdentities: 'algapay_allocation_identities',
  feeRecords: 'algapay_fee_records',
  payouts: 'algapay_payouts',
  disputes: 'algapay_disputes',
  reconciliationDiscrepancies: 'algapay_reconciliation_discrepancies',
  billingProfileAuthorizations: 'algapay_billing_profile_authorizations',
  invoiceCapApprovals: 'algapay_invoice_cap_approvals',
} as const;

/** Tenant-scoped query builders for the AlgaPay tables. */
export function algapayTables(conn: Knex | Knex.Transaction, tenant: string | null | undefined) {
  const db: TenantDb = tenantDb(conn, tenant);
  return {
    tenant: db.tenant,
    connections: () => db.table<AlgapayConnectionRow>(ALGAPAY_TABLES.connections),
    merchantMappings: () => db.table<AlgapayMerchantMappingRow>(ALGAPAY_TABLES.merchantMappings),
    invoiceDelegations: () => db.table<AlgapayInvoiceDelegationRow>(ALGAPAY_TABLES.invoiceDelegations),
    commandOutbox: () => db.table<AlgapayCommandOutboxRow>(ALGAPAY_TABLES.commandOutbox),
    eventInbox: () => db.table<AlgapayEventInboxRow>(ALGAPAY_TABLES.eventInbox),
    eventCursors: () => db.table<AlgapayEventCursorRow>(ALGAPAY_TABLES.eventCursors),
    deliveryRecords: () => db.table<AlgapayDeliveryRecordRow>(ALGAPAY_TABLES.deliveryRecords),
    attemptReservations: () => db.table<AlgapayAttemptReservationRow>(ALGAPAY_TABLES.attemptReservations),
    transactionIdentities: () => db.table<AlgapayTransactionIdentityRow>(ALGAPAY_TABLES.transactionIdentities),
    allocationIdentities: () => db.table<AlgapayAllocationIdentityRow>(ALGAPAY_TABLES.allocationIdentities),
    feeRecords: () => db.table<AlgapayFeeRecordRow>(ALGAPAY_TABLES.feeRecords),
    payouts: () => db.table<AlgapayPayoutRow>(ALGAPAY_TABLES.payouts),
    disputes: () => db.table<AlgapayDisputeRow>(ALGAPAY_TABLES.disputes),
    reconciliationDiscrepancies: () =>
      db.table<AlgapayReconciliationDiscrepancyRow>(ALGAPAY_TABLES.reconciliationDiscrepancies),
    billingProfileAuthorizations: () =>
      db.table<AlgapayBillingProfileAuthorizationRow>(ALGAPAY_TABLES.billingProfileAuthorizations),
    invoiceCapApprovals: () =>
      db.table<AlgapayInvoiceCapApprovalRow>(ALGAPAY_TABLES.invoiceCapApprovals),
  };
}
