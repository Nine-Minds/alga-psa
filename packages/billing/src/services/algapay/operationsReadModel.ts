import type { Knex } from 'knex';
import type { ClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import {
  algapayTables,
  tenantDb,
  type AlgapayAttemptReservationRow,
  type AlgapayBillingProfileAuthorizationRow,
  type AlgapayCommandOutboxRow,
  type AlgapayConnectionRow,
  type AlgapayConnectionStatus,
  type AlgapayDeliveryRecordRow,
  type AlgapayDiscrepancyConflictKind,
  type AlgapayDiscrepancyHistoryEntry,
  type AlgapayDiscrepancyStatus,
  type AlgapayDisputeRow,
  type AlgapayDisputeStatus,
  type AlgapayFeeKind,
  type AlgapayFeeRecordRow,
  type AlgapayInvoiceDelegationRow,
  type AlgapayPayoutRow,
  type AlgapayPayoutStatus,
  type AlgapayReconciliationDiscrepancyRow,
  type AlgapayTransactionIdentityRow,
} from '@alga-psa/db';
import type { Payout } from '@alga-psa/shared/lib/algapay';
import { algaPayPaymentDisplayReference } from './paymentDisplayReference';
import { computeBalanceDue } from '../../lib/balanceDue';
import { normalizeCoordinationState, parseMinorAmount } from './delegationMutationGuard';
import {
  ALGAPAY_OPERATION_REFUND_CREATE,
  buildReconciledRefundIndex,
  isRefundCommandAwaitingIngestion,
} from './refundHandlers';
import {
  getAlgaPaySyncObservabilityFromKnex,
  type AlgaPayConnectionSyncMetrics,
  type AlgaPaySyncObservabilityOptions,
} from './syncObservability';
import { isAlgaPayConnectionUsable } from './types';

/**
 * Staff operations read models for Billing -> Payments and per-invoice AlgaPay timelines
 * (plan pl-9b55ce36, slice S14, feature F013).
 *
 * Shared CE + EE code with ZERO `ee/` imports.
 *
 * Guarantees:
 *  - Strictly tenant-scoped via `tenantDb` / `algapayTables`.
 *  - Enforces MSP client-scope boundaries via `ClientScopeContext` when narrowed.
 *  - Strictly free of payer PII, credentials, bearer tokens, and raw UUID display strings.
 *  - Preserves each record's `currency_code` with zero hardcoded currencies.
 */

const DEFAULT_STALE_SYNC_THRESHOLD_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_EXPIRING_SOON_WINDOW_MS = 4 * 60 * 60 * 1000; // 4 hours (mirrors syncObservability)
const TERMINAL_DELEGATION_STATES = new Set(['paid', 'withdrawn']);
const REVERSAL_TRANSACTION_KINDS = new Set(['refund', 'payment_return', 'dispute_lost']);
const ACTIVE_DELEGATION_STATES = new Set(['pending', 'open', 'partially_paid', 'expired']);

export type AlgaPayCollectionStatus =
  | 'upcoming'
  | 'processing'
  | 'settled'
  | 'failed'
  | 'returned'
  | 'disputed'
  | 'refunded';

export type AlgaPayAlertKind =
  | 'open_discrepancy'
  | 'failed_payment'
  | 'returned_payment'
  | 'open_dispute'
  | 'stale_sync'
  | 'repair_required'
  | 'payout_failed'
  | 'stuck_confirmation'
  | 'authority_expired';

export interface AlgaPayStaffConnectionSyncSummary {
  status: AlgapayConnectionStatus;
  health: string;
  merchantDisplayName: string;
  usable: boolean;
  staleSync: boolean;
  lastSyncAt: string | null;
  lastPolledAt: string | null;
  lastSequence: number;
  oldestPendingCommandAgeMs: number | null;
  pendingCommands: number;
  inFlightCommands: number;
  parkedForCorrectionCommands: number;
  expiredAuthorityCount: number;
  expiringSoonAuthorityCount: number;
  nearestAuthorityExpiresAt: string | null;
  stuckConfirmationCount: number;
  oldestStuckConfirmationAgeMs: number | null;
  openReviewDiscrepancies: number;
  quarantinedEvents: number;
  repairRequired: boolean;
  writerFenced: boolean;
  unknownFinancialSchemaBlocked: boolean;
  remoteRevokeNeedsReconciliation: boolean;
  refundsCapabilityEnabled: boolean;
}

export interface AlgaPayStaffSyncHealth {
  connectionStatus: AlgapayConnectionStatus | null;
  connectionHealth: string | null;
  merchantDisplayName: string | null;
  usable: boolean;
  staleSync: boolean;
  lastSyncAt: string | null;
  lastPolledAt: string | null;
  lastSequence: number;
  oldestPendingCommandAgeMs: number | null;
  pendingCommands: number;
  inFlightCommands: number;
  parkedForCorrectionCommands: number;
  expiredAuthorityCount: number;
  expiringSoonAuthorityCount: number;
  nearestAuthorityExpiresAt: string | null;
  stuckConfirmationCount: number;
  oldestStuckConfirmationAgeMs: number | null;
  reconciliationDiscrepancyCount: number;
  openReviewDiscrepancies: number;
  quarantinedEvents: number;
  repairRequired: boolean;
  writerFenced: boolean;
  unknownFinancialSchemaBlocked: boolean;
  remoteRevokeNeedsReconciliation: boolean;
  refundsCapabilityEnabled: boolean;
  connections: AlgaPayStaffConnectionSyncSummary[];
}

export interface AlgaPayOperationalAlert {
  id: string;
  kind: AlgaPayAlertKind;
  severity: 'error' | 'warning' | 'info';
  count: number;
  title: string;
  detail: string;
  targetTab: 'collections' | 'payouts' | 'review-queue' | 'connection';
  invoiceId?: string;
  invoiceNumber?: string | null;
  clientName?: string | null;
  evidenceDueBy?: string | null;
}

export interface AlgaPayCollectionItem {
  itemKey: string;
  status: AlgaPayCollectionStatus;
  invoiceId: string;
  invoiceNumber: string;
  clientName: string;
  delegationState: string;
  paymentReference: string | null;
  paymentDisplayReference?: string;
  transactionReference: string | null;
  method: string | null;
  amountMinor: number;
  feeAmountMinor: number;
  currencyCode: string;
  occurredAt: string;
  dueDate: string | null;
  scheduledAutopay: boolean;
  hasActiveReservation: boolean;
  achPendingSuppressesDunning: boolean;
  failureCode: string | null;
  failureDetail: string | null;
  recoveryStatus: 'recovered' | 'needs_recovery' | null;
  disputeStatus: AlgapayDisputeStatus | null;
  disputeReason: string | null;
  disputeEvidenceDueBy: string | null;
  refundedAmountMinor: number;
  alreadyRefundedOrReversedMinor: number;
  pendingRefundMinor: number;
  remainingRefundableMinor: number;
  canRefund: boolean;
  canWithdraw: boolean;
}

export interface AlgaPayFeeSummaryItem {
  currencyCode: string;
  processingMinor: number;
  returnMinor: number;
  disputeMinor: number;
  payoutMinor: number;
  totalMinor: number;
  recordCount: number;
}

export interface AlgaPayFeeRecordView {
  feeKey: string;
  feeKind: AlgapayFeeKind;
  invoiceId: string | null;
  invoiceNumber: string | null;
  clientName: string | null;
  transactionReference: string;
  amountMinor: number;
  currencyCode: string;
  method: string | null;
  occurredAt: string;
}

export interface AlgaPayPayoutLinkedPaymentView {
  paymentReference: string;
  transactionReference: string | null;
  invoiceId: string | null;
  invoiceNumber: string | null;
  clientName: string | null;
  amountMinor: number | null;
  currencyCode: string;
}

export interface AlgaPayPayoutView {
  payoutId: string;
  status: AlgapayPayoutStatus;
  currencyCode: string;
  grossAmountMinor: number;
  feeAmountMinor: number;
  netAmountMinor: number;
  arrivalDate: string;
  paidAt: string | null;
  failureReason: string | null;
  paymentCount: number;
  linkedPayments: AlgaPayPayoutLinkedPaymentView[];
}

export interface AlgaPayDiscrepancyHistoryView {
  action: string;
  at: string;
  actorName: string;
  note: string;
}

export interface AlgaPayReviewDiscrepancyView {
  discrepancyId: string;
  status: AlgapayDiscrepancyStatus;
  conflictKind: AlgapayDiscrepancyConflictKind;
  invoiceId: string | null;
  invoiceNumber: string | null;
  clientName: string | null;
  transactionReference: string | null;
  expectedAmountMinor: number | null;
  actualAmountMinor: number | null;
  expectedCurrency: string | null;
  actualCurrency: string | null;
  detail: string;
  createdAt: string;
  resolvedAt: string | null;
  resolvedByName: string | null;
  history: AlgaPayDiscrepancyHistoryView[];
}

export interface AlgaPayOperationsSummaryCounts {
  upcoming: number;
  processing: number;
  settled: number;
  failed: number;
  returned: number;
  disputed: number;
  refunded: number;
  openDiscrepancies: number;
  resolvedDiscrepancies: number;
  openDisputes: number;
  payoutCount: number;
  failedPayoutCount: number;
}

export interface AlgaPayOperationsOverview {
  observedAt: string;
  hasConnection: boolean;
  syncHealth: AlgaPayStaffSyncHealth;
  alerts: AlgaPayOperationalAlert[];
  collections: AlgaPayCollectionItem[];
  feeSummary: AlgaPayFeeSummaryItem[];
  feeRecords: AlgaPayFeeRecordView[];
  payouts: AlgaPayPayoutView[];
  reviewQueue: AlgaPayReviewDiscrepancyView[];
  summaryCounts: AlgaPayOperationsSummaryCounts;
}

export type AlgaPayInvoiceTimelineEventKind =
  | 'delegation'
  | 'delivery'
  | 'reservation'
  | 'payment_processing'
  | 'payment_settled'
  | 'payment_failed'
  | 'payment_returned'
  | 'refund_requested'
  | 'refund_succeeded'
  | 'refund_failed'
  | 'dispute_opened'
  | 'dispute_resolved'
  | 'fee'
  | 'payout'
  | 'discrepancy'
  | 'discrepancy_resolved';

export interface AlgaPayInvoiceTimelineEvent {
  eventKey: string;
  kind: AlgaPayInvoiceTimelineEventKind;
  occurredAt: string;
  title: string;
  detail: string | null;
  status: string;
  amountMinor: number | null;
  currencyCode: string | null;
  reference: string | null;
  actorName: string | null;
  paymentDisplayReference?: string;
  suppressesDunning?: boolean;
  evidenceDueBy?: string | null;
}

export interface AlgaPayRefundablePaymentView {
  paymentId: string;
  paymentDisplayReference?: string;
  transactionId: string;
  method: string | null;
  grossAmountMinor: number;
  alreadyRefundedOrReversedMinor: number;
  pendingRefundMinor: number;
  remainingRefundableMinor: number;
  currencyCode: string;
  settledAt: string | null;
  eligible: boolean;
  ineligibleReason: string | null;
}

export interface AlgaPayInvoiceTimelineAlert {
  id: string;
  kind:
    | 'pending_ach'
    | 'active_dispute'
    | 'failed_payment'
    | 'returned_payment'
    | 'open_discrepancy'
    | 'stale_sync';
  severity: 'error' | 'warning' | 'info';
  title: string;
  detail: string;
  evidenceDueBy?: string | null;
}

export interface AlgaPayInvoiceTimelineView {
  invoiceId: string;
  invoiceNumber: string;
  clientName: string;
  currencyCode: string;
  delegationState: string;
  revision: number;
  achPendingSuppressesDunning: boolean;
  pendingPayment: {
    paymentReference: string;
    method: string;
    amountMinor: number;
    currencyCode: string;
    startedAt: string;
  } | null;
  activeDispute: {
    status: AlgapayDisputeStatus;
    amountMinor: number;
    currencyCode: string;
    reason: string;
    evidenceDueBy: string | null;
    openedAt: string | null;
    resolvedAt: string | null;
  } | null;
  staleSync: boolean;
  alerts: AlgaPayInvoiceTimelineAlert[];
  fees: AlgaPayFeeRecordView[];
  totalFeesMinor: number;
  payouts: Array<{
    payoutId: string;
    status: AlgapayPayoutStatus;
    arrivalDate: string;
    paidAt: string | null;
    grossAmountMinor: number;
    feeAmountMinor: number;
    netAmountMinor: number;
    currencyCode: string;
    failureReason: string | null;
  }>;
  discrepancies: AlgaPayReviewDiscrepancyView[];
  refundablePayments: AlgaPayRefundablePaymentView[];
  timeline: AlgaPayInvoiceTimelineEvent[];
  refundsCapabilityEnabled: boolean;
  connectionUsable: boolean;
}

export interface AlgaPayOperationsQueryOptions extends AlgaPaySyncObservabilityOptions {
  reviewStatus?: 'open' | 'resolved' | 'all';
  conflictKind?: AlgapayDiscrepancyConflictKind | 'all';
  staleSyncThresholdMs?: number;
}

interface InvoiceMetaRow {
  invoice_id: string;
  invoice_number: string | null;
  client_id: string;
  client_name: string | null;
  currency_code: string | null;
  due_date: Date | string | null;
  total_amount: number | string | null;
  credit_applied: number | string | null;
  status: string;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function toMs(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

async function resolveDefaultCurrencyCode(
  knex: Knex | Knex.Transaction,
  tenant: string,
  connections: ReadonlyArray<AlgapayConnectionRow | null | undefined>,
): Promise<string> {
  const settings = (await tenantDb(knex, tenant)
    .table('default_billing_settings')
    .first('default_currency_code')) as { default_currency_code?: string | null } | undefined;
  const fromSettings = settings?.default_currency_code?.trim().toUpperCase();
  if (fromSettings && /^[A-Z]{3}$/.test(fromSettings)) return fromSettings;

  for (const connection of connections) {
    const merchantCurrencies = connection?.capabilities?.merchant?.supported_currencies;
    if (Array.isArray(merchantCurrencies) && merchantCurrencies.length > 0) {
      const first = String(merchantCurrencies[0]).trim().toUpperCase();
      if (/^[A-Z]{3}$/.test(first)) return first;
    }
  }
  return '';
}

function pickCurrencyCode(...candidates: ReadonlyArray<string | null | undefined>): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim().toUpperCase();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return '';
}

function toDateOnly(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return value.slice(0, 10);
  }
  const iso = toIso(value);
  return iso ? iso.slice(0, 10) : null;
}

function toMinor(value: string | number | null | undefined): number {
  const parsed = parseMinorAmount(value);
  return parsed ?? 0;
}

function asMeta(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function readStringField(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function normalizeDiscrepancyHistory(raw: unknown): AlgapayDiscrepancyHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is AlgapayDiscrepancyHistoryEntry =>
      Boolean(entry && typeof entry === 'object' && typeof (entry as { action?: unknown }).action === 'string'),
  );
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuidString(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value.trim());
}

/**
 * Resolves staff `user_id` UUIDs to human-readable display names.
 * Never returns a raw UUID or payer email.
 */
export async function resolveStaffDisplayNames(
  knex: Knex | Knex.Transaction,
  tenant: string,
  userIds: ReadonlyArray<string | null | undefined>,
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(userIds.filter((id): id is string => isUuidString(id)))];
  const map = new Map<string, string>();
  if (uniqueIds.length === 0) return map;

  const rows = await tenantDb(knex, tenant)
    .table('users')
    .whereIn('user_id', uniqueIds)
    .select<Array<{ user_id: string; first_name: string | null; last_name: string | null }>>(
      'user_id',
      'first_name',
      'last_name',
    );

  for (const row of rows) {
    const fullName = [row.first_name, row.last_name]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .join(' ')
      .trim();
    map.set(row.user_id, fullName || 'Staff member');
  }
  return map;
}

function formatActorName(actorId: string | null | undefined, staffNames: Map<string, string>): string {
  if (!actorId) return 'System';
  if (staffNames.has(actorId)) return staffNames.get(actorId)!;
  if (UUID_PATTERN.test(actorId.trim())) return 'Staff member';
  if (actorId.startsWith('ap_actor_')) return 'Staff member';
  return actorId;
}

function isConnectionSyncStale(
  conn: AlgapayConnectionRow,
  metrics: AlgaPayConnectionSyncMetrics | undefined,
  nowMs: number,
  thresholdMs: number,
): boolean {
  if (conn.status === 'disconnected' || conn.status === 'pending_authorization') {
    return false;
  }
  if (
    conn.status === 'offline' ||
    conn.health === 'degraded' ||
    conn.health === 'disconnected' ||
    Boolean(conn.capabilities?.sync?.repair_required) ||
    Boolean(conn.capabilities?.writer_fenced)
  ) {
    return true;
  }
  const lastSyncMs = conn.last_sync_at ? new Date(conn.last_sync_at).getTime() : null;
  const lastPollMs = metrics?.lastPolledAt ? Date.parse(metrics.lastPolledAt) : null;
  const freshestMs = Math.max(
    lastSyncMs !== null && Number.isFinite(lastSyncMs) ? lastSyncMs : -1,
    lastPollMs !== null && Number.isFinite(lastPollMs) ? lastPollMs : -1,
  );
  if (freshestMs < 0) return true;
  return nowMs - freshestMs > thresholdMs;
}

function connectionSupportsRefunds(conn: AlgapayConnectionRow): boolean {
  if (!isAlgaPayConnectionUsable(conn)) return false;
  if (conn.capabilities?.remote_revoke_pending || conn.capabilities?.writer_fenced) return false;
  if (conn.capabilities?.enabled?.refunds !== true) return false;
  const granted = conn.grants?.granted;
  if (Array.isArray(granted) && !granted.includes('refunds:write')) return false;
  return true;
}

async function loadScopedInvoicesMap(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceIds: ReadonlyArray<string>,
  clientScope?: ClientScopeContext,
): Promise<{ invoicesById: Map<string, InvoiceMetaRow>; narrowed: boolean }> {
  const uniqueIds = [...new Set(invoiceIds.filter((id) => Boolean(id)))];
  const narrowing = clientScope ? await clientScope.narrowing('client', 'c') : { narrowed: false, apply: <T>(q: T) => q };
  const invoicesById = new Map<string, InvoiceMetaRow>();
  if (uniqueIds.length === 0) {
    return { invoicesById, narrowed: narrowing.narrowed };
  }

  const db = tenantDb(knex, tenant);
  const query = db.table('invoices as i');
  db.tenantJoin(query, 'clients as c', 'c.client_id', 'i.client_id');
  query
    .whereIn('i.invoice_id', uniqueIds)
    .select(
      'i.invoice_id',
      'i.invoice_number',
      'i.client_id',
      'c.client_name',
      'i.currency_code',
      'i.due_date',
      'i.total_amount',
      'i.credit_applied',
      'i.status',
    );

  if (narrowing.narrowed) {
    narrowing.apply(query);
  }

  const rows = (await query) as InvoiceMetaRow[];
  for (const row of rows) {
    invoicesById.set(row.invoice_id, row);
  }
  return { invoicesById, narrowed: narrowing.narrowed };
}

function mapDiscrepancyRow(
  row: AlgapayReconciliationDiscrepancyRow,
  invoicesById: Map<string, InvoiceMetaRow>,
  staffNames: Map<string, string>,
): AlgaPayReviewDiscrepancyView {
  const inv = row.invoice_id ? invoicesById.get(row.invoice_id) : undefined;
  const history = normalizeDiscrepancyHistory(row.history).map((entry) => ({
    action: entry.action,
    at: entry.at,
    actorName: formatActorName(entry.actor_id, staffNames),
    note: entry.note,
  }));

  return {
    discrepancyId: row.discrepancy_id,
    status: row.status,
    conflictKind: row.conflict_kind,
    invoiceId: row.invoice_id,
    invoiceNumber: inv?.invoice_number ?? (row.invoice_id ? 'Invoice' : null),
    clientName: inv?.client_name ?? null,
    transactionReference: row.transaction_id ?? row.original_transaction_id ?? null,
    expectedAmountMinor: parseMinorAmount(row.expected_amount_minor),
    actualAmountMinor: parseMinorAmount(row.actual_amount_minor),
    expectedCurrency: row.expected_currency ? row.expected_currency.toUpperCase() : null,
    actualCurrency: row.actual_currency ? row.actual_currency.toUpperCase() : null,
    detail: row.detail,
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    resolvedAt: toIso(row.resolved_at),
    resolvedByName: row.resolved_by ? formatActorName(row.resolved_by, staffNames) : null,
    history,
  };
}

/**
 * Computes the complete staff Billing -> Payments overview, collections, payouts,
 * fee ledger, sync health, alerts, and manual review queue.
 */
export async function getAlgaPayOperationsOverview(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientScope?: ClientScopeContext,
  options: AlgaPayOperationsQueryOptions = {},
): Promise<AlgaPayOperationsOverview> {
  const now = (options.clock ?? (() => new Date()))();
  const nowMs = now.getTime();
  const staleSyncThresholdMs = options.staleSyncThresholdMs ?? DEFAULT_STALE_SYNC_THRESHOLD_MS;
  const tables = algapayTables(knex, tenant);

  const [
    observability,
    connections,
    delegations,
    transactions,
    allocations,
    feeRows,
    payoutRows,
    disputeRows,
    discrepancyRows,
    activeReservations,
    refundCommands,
    activeAuthorizations,
  ] = await Promise.all([
    getAlgaPaySyncObservabilityFromKnex(knex, tenant, options),
    tables.connections().orderBy('created_at', 'desc'),
    tables.invoiceDelegations().orderBy('updated_at', 'desc'),
    tables.transactionIdentities().orderBy('created_at', 'desc'),
    tables.allocationIdentities().orderBy('created_at', 'desc'),
    tables.feeRecords().orderBy('occurred_at', 'desc'),
    tables.payouts().orderBy('arrival_date', 'desc').orderBy('created_at', 'desc'),
    tables.disputes().orderBy('opened_at', 'desc').orderBy('created_at', 'desc'),
    tables.reconciliationDiscrepancies().orderBy('created_at', 'desc'),
    tables.attemptReservations().whereIn('status', ['reserved', 'confirmed']),
    tables
      .commandOutbox()
      .where({ operation: ALGAPAY_OPERATION_REFUND_CREATE })
      .whereIn('status', ['pending', 'in_flight', 'succeeded']),
    tables.billingProfileAuthorizations().where({ consent_status: 'active' }),
  ]);

  const defaultCurrencyCode = await resolveDefaultCurrencyCode(knex, tenant, connections);

  const metricsByConn = new Map(observability.connections.map((m) => [m.connectionId, m]));
  const connById = new Map(connections.map((c) => [c.connection_id, c]));

  // Collect every invoice_id referenced across delegations, allocations, fees, disputes, discrepancies.
  const allInvoiceIds: string[] = [];
  for (const d of delegations) allInvoiceIds.push(d.invoice_id);
  for (const a of allocations) allInvoiceIds.push(a.invoice_id);
  for (const f of feeRows) if (f.invoice_id) allInvoiceIds.push(f.invoice_id);
  for (const disp of disputeRows) if (disp.invoice_id) allInvoiceIds.push(disp.invoice_id);
  for (const disc of discrepancyRows) if (disc.invoice_id) allInvoiceIds.push(disc.invoice_id);

  const { invoicesById, narrowed } = await loadScopedInvoicesMap(knex, tenant, allInvoiceIds, clientScope);

  // Sum recorded invoice payments for scoped invoices so upcoming balance is accurate.
  const scopedInvoiceIds = [...invoicesById.keys()];
  const paidByInvoiceId = new Map<string, number>();
  if (scopedInvoiceIds.length > 0) {
    const paymentSums = await tenantDb(knex, tenant)
      .table('invoice_payments')
      .whereIn('invoice_id', scopedInvoiceIds)
      .groupBy('invoice_id')
      .select<Array<{ invoice_id: string; total: string | number | null }>>(
        'invoice_id',
        knex.raw('COALESCE(SUM(amount), 0) as total'),
      );
    for (const row of paymentSums) {
      paidByInvoiceId.set(row.invoice_id, Number.parseInt(String(row.total ?? '0'), 10) || 0);
    }
  }

  // Resolve staff names for all discrepancy history actors and resolved_by users.
  const staffActorIds: Array<string | null | undefined> = [];
  for (const disc of discrepancyRows) {
    staffActorIds.push(disc.resolved_by);
    for (const entry of normalizeDiscrepancyHistory(disc.history)) {
      staffActorIds.push(entry.actor_id);
    }
  }
  const staffNames = await resolveStaffDisplayNames(knex, tenant, staffActorIds);

  // Index helper maps.
  const delegationById = new Map<string, AlgapayInvoiceDelegationRow>();
  const scopedDelegations: AlgapayInvoiceDelegationRow[] = [];
  for (const del of delegations) {
    if (invoicesById.has(del.invoice_id)) {
      delegationById.set(del.delegation_id, del);
      scopedDelegations.push(del);
    }
  }

  const allocationByTxnId = new Map<string, string>();
  for (const alloc of allocations) {
    if (!allocationByTxnId.has(alloc.transaction_id)) {
      allocationByTxnId.set(alloc.transaction_id, alloc.invoice_id);
    }
  }

  const activeReservationDelegations = new Set(activeReservations.map((r) => r.delegation_id));
  const activeAuthClientIds = new Set(activeAuthorizations.map((a) => a.client_id));

  // Refund commands still reserving refundable balance:
  // all 'pending' and 'in_flight' commands, plus 'succeeded' commands not yet ingested
  // into algapay_transaction_identities as an applied 'refund' or 'refund_failed' row.
  const reconciledRefunds = buildReconciledRefundIndex(transactions);
  const awaitingRefundCommands = refundCommands
    .filter((cmd) => isRefundCommandAwaitingIngestion(cmd, reconciledRefunds))
    .map((cmd) => {
      const p = asMeta(cmd.payload);
      return {
        paymentId: readStringField(p, 'payment_id'),
        originalTransactionId: readStringField(p, 'original_transaction_id'),
        amountMinor: toMinor(p.amount as number | string | null),
      };
    });

  // Reversal sums per original_transaction_id.
  const reversedByOrigTxnId = new Map<string, number>();
  const refundedByOrigTxnId = new Map<string, number>();
  const settledInvoiceIds = new Set<string>();
  const txnById = new Map<string, AlgapayTransactionIdentityRow>();
  const txnByPaymentId = new Map<string, AlgapayTransactionIdentityRow>();

  for (const txn of transactions) {
    txnById.set(txn.transaction_id, txn);
    const meta = asMeta(txn.metadata);
    const pid = readStringField(meta, 'payment_id');
    if (pid && txn.transaction_kind === 'payment') {
      txnByPaymentId.set(pid, txn);
    }
    if (txn.transaction_kind === 'payment' && txn.applied_at) {
      const invId =
        (txn.delegation_id ? delegationById.get(txn.delegation_id)?.invoice_id : undefined) ??
        allocationByTxnId.get(txn.transaction_id);
      if (invId) settledInvoiceIds.add(invId);
    }
    if (txn.original_transaction_id && txn.applied_at && REVERSAL_TRANSACTION_KINDS.has(txn.transaction_kind)) {
      const amt = toMinor(txn.amount_minor);
      reversedByOrigTxnId.set(
        txn.original_transaction_id,
        (reversedByOrigTxnId.get(txn.original_transaction_id) ?? 0) + amt,
      );
      if (txn.transaction_kind === 'refund') {
        refundedByOrigTxnId.set(
          txn.original_transaction_id,
          (refundedByOrigTxnId.get(txn.original_transaction_id) ?? 0) + amt,
        );
      }
    }
  }

  // Fee totals per transaction_id.
  const feeAmountByTxnId = new Map<string, number>();
  for (const fee of feeRows) {
    feeAmountByTxnId.set(
      fee.transaction_id,
      (feeAmountByTxnId.get(fee.transaction_id) ?? 0) + toMinor(fee.amount_minor),
    );
  }

  // Disputes indexed by payment_id and original_transaction_id.
  const disputeByPaymentId = new Map<string, AlgapayDisputeRow>();
  const openDisputePaymentIds = new Set<string>();
  for (const disp of disputeRows) {
    if (!disputeByPaymentId.has(disp.payment_id)) {
      disputeByPaymentId.set(disp.payment_id, disp);
    }
    if (disp.status === 'opened') {
      openDisputePaymentIds.add(disp.payment_id);
    }
  }

  // Client-scoped discrepancies & reservations (computed before syncHealth so narrowed
  // MSP callers never observe tenant-wide counts from out-of-scope clients).
  const scopedDiscrepancies = discrepancyRows.filter((row) => {
    if (!narrowed) return true;
    return Boolean(row.invoice_id && invoicesById.has(row.invoice_id));
  });
  const scopedReservations = narrowed
    ? activeReservations.filter((r) => delegationById.has(r.delegation_id))
    : activeReservations;

  // ── 1. Sync health summary ────────────────────────────────────────────────
  const primaryConn =
    connections.find((c) => isAlgaPayConnectionUsable(c)) ??
    connections.find((c) => c.status !== 'disconnected') ??
    connections[0] ??
    null;

  const expiringSoonWindowMs = options.expiringSoonWindowMs ?? DEFAULT_EXPIRING_SOON_WINDOW_MS;
  const stuckThresholdMs = options.stuckConfirmationThresholdMs;

  let scopedTotalExpiredAuthority = 0;
  let scopedTotalExpiringSoonAuthority = 0;
  let scopedNearestExpiryMs: number | null = null;
  let scopedTotalStuckConfirmations = 0;
  let scopedOldestStuckAgeMs: number | null = null;
  let scopedTotalReconciliationDiscrepancies = 0;

  const connSummaries: AlgaPayStaffConnectionSyncSummary[] = connections.map((conn) => {
    const m = metricsByConn.get(conn.connection_id);
    const repairRequired = m?.reconciliationDiscrepancies.repairRequired ?? false;
    const writerFenced = m?.reconciliationDiscrepancies.writerFenced ?? false;
    const unknownFinancialSchemaBlocked =
      m?.reconciliationDiscrepancies.unknownFinancialSchemaBlocked ?? false;
    const remoteRevokeNeedsReconciliation =
      m?.reconciliationDiscrepancies.remoteRevokeNeedsReconciliation ?? false;

    let expiredAuthorityCount = m?.authorityExpiry.expiredCount ?? 0;
    let expiringSoonAuthorityCount = m?.authorityExpiry.expiringSoonCount ?? 0;
    let nearestAuthorityExpiresAt = m?.authorityExpiry.nearestExpiresAt ?? null;
    let stuckConfirmationCount = m?.stuckConfirmations.count ?? 0;
    let oldestStuckConfirmationAgeMs = m?.stuckConfirmations.oldestAgeMs ?? null;
    let openReviewDiscrepancies = m?.reconciliationDiscrepancies.openReviewDiscrepancies ?? 0;
    let quarantinedEvents = m?.reconciliationDiscrepancies.quarantinedEvents ?? 0;

    if (narrowed) {
      expiredAuthorityCount = 0;
      expiringSoonAuthorityCount = 0;
      let connNearestExpiryMs: number | null = null;
      for (const del of scopedDelegations) {
        if (del.connection_id !== conn.connection_id) continue;
        if (TERMINAL_DELEGATION_STATES.has(del.state)) continue;
        const expiryMs = toMs(del.authority_expires_at);
        if (expiryMs === null) continue;
        if (expiryMs <= nowMs) {
          expiredAuthorityCount += 1;
        } else {
          if (connNearestExpiryMs === null || expiryMs < connNearestExpiryMs) {
            connNearestExpiryMs = expiryMs;
          }
          if (expiryMs - nowMs <= expiringSoonWindowMs) {
            expiringSoonAuthorityCount += 1;
          }
        }
      }
      nearestAuthorityExpiresAt =
        connNearestExpiryMs === null ? null : new Date(connNearestExpiryMs).toISOString();
      scopedTotalExpiredAuthority += expiredAuthorityCount;
      scopedTotalExpiringSoonAuthority += expiringSoonAuthorityCount;
      if (
        connNearestExpiryMs !== null &&
        (scopedNearestExpiryMs === null || connNearestExpiryMs < scopedNearestExpiryMs)
      ) {
        scopedNearestExpiryMs = connNearestExpiryMs;
      }

      stuckConfirmationCount = 0;
      let connOldestStuckCreatedMs: number | null = null;
      for (const res of scopedReservations) {
        if (res.connection_id !== conn.connection_id) continue;
        const expiresMs = toMs(res.expires_at);
        const createdMs = toMs(res.created_at);
        const pastExpiry = expiresMs !== null && expiresMs <= nowMs;
        const pastThreshold =
          stuckThresholdMs !== undefined &&
          createdMs !== null &&
          nowMs - createdMs >= stuckThresholdMs;
        if (pastExpiry || pastThreshold) {
          stuckConfirmationCount += 1;
          if (
            createdMs !== null &&
            (connOldestStuckCreatedMs === null || createdMs < connOldestStuckCreatedMs)
          ) {
            connOldestStuckCreatedMs = createdMs;
          }
        }
      }
      oldestStuckConfirmationAgeMs =
        connOldestStuckCreatedMs === null ? null : Math.max(0, nowMs - connOldestStuckCreatedMs);
      scopedTotalStuckConfirmations += stuckConfirmationCount;
      if (
        oldestStuckConfirmationAgeMs !== null &&
        (scopedOldestStuckAgeMs === null || oldestStuckConfirmationAgeMs > scopedOldestStuckAgeMs)
      ) {
        scopedOldestStuckAgeMs = oldestStuckConfirmationAgeMs;
      }

      openReviewDiscrepancies = scopedDiscrepancies.filter(
        (d) => d.connection_id === conn.connection_id && d.status === 'open',
      ).length;
      quarantinedEvents = 0;

      const connFlagDiscrepancies =
        (repairRequired ? 1 : 0) +
        (writerFenced ? 1 : 0) +
        (remoteRevokeNeedsReconciliation ? 1 : 0) +
        (unknownFinancialSchemaBlocked ? 1 : 0);
      scopedTotalReconciliationDiscrepancies += openReviewDiscrepancies + connFlagDiscrepancies;
    }

    return {
      status: conn.status,
      health: conn.health,
      merchantDisplayName: conn.capabilities?.merchant?.display_name || 'AlgaPay Merchant',
      usable: isAlgaPayConnectionUsable(conn),
      staleSync: isConnectionSyncStale(conn, m, nowMs, staleSyncThresholdMs),
      lastSyncAt: m?.lastSyncAt ?? toIso(conn.last_sync_at),
      lastPolledAt: m?.lastPolledAt ?? null,
      lastSequence: m?.lastSequence ?? 0,
      oldestPendingCommandAgeMs: m?.oldestPendingCommandAgeMs ?? null,
      pendingCommands: m?.commands.pending ?? 0,
      inFlightCommands: m?.commands.inFlight ?? 0,
      parkedForCorrectionCommands: m?.commands.parkedForCorrection ?? 0,
      expiredAuthorityCount,
      expiringSoonAuthorityCount,
      nearestAuthorityExpiresAt,
      stuckConfirmationCount,
      oldestStuckConfirmationAgeMs,
      openReviewDiscrepancies,
      quarantinedEvents,
      repairRequired,
      writerFenced,
      unknownFinancialSchemaBlocked,
      remoteRevokeNeedsReconciliation,
      refundsCapabilityEnabled: connectionSupportsRefunds(conn),
    };
  });

  const primarySummary = primaryConn
    ? connSummaries.find(
        (_, idx) => connections[idx]?.connection_id === primaryConn.connection_id,
      ) ?? connSummaries[0]
    : null;

  const syncHealth: AlgaPayStaffSyncHealth = {
    connectionStatus: primarySummary?.status ?? null,
    connectionHealth: primarySummary?.health ?? null,
    merchantDisplayName: primarySummary?.merchantDisplayName ?? null,
    usable: connSummaries.some((c) => c.usable),
    staleSync: connSummaries.some((c) => c.staleSync),
    lastSyncAt: primarySummary?.lastSyncAt ?? null,
    lastPolledAt: primarySummary?.lastPolledAt ?? null,
    lastSequence: primarySummary?.lastSequence ?? 0,
    oldestPendingCommandAgeMs: observability.totals.oldestPendingCommandAgeMs,
    pendingCommands: observability.totals.pendingCommands,
    inFlightCommands: observability.totals.inFlightCommands,
    parkedForCorrectionCommands: observability.totals.parkedForCorrectionCommands,
    expiredAuthorityCount: narrowed
      ? scopedTotalExpiredAuthority
      : observability.totals.expiredAuthorityCount,
    expiringSoonAuthorityCount: narrowed
      ? scopedTotalExpiringSoonAuthority
      : observability.totals.expiringSoonAuthorityCount,
    nearestAuthorityExpiresAt: narrowed
      ? scopedNearestExpiryMs === null
        ? null
        : new Date(scopedNearestExpiryMs).toISOString()
      : observability.totals.nearestAuthorityExpiresAt,
    stuckConfirmationCount: narrowed
      ? scopedTotalStuckConfirmations
      : observability.totals.stuckConfirmationCount,
    oldestStuckConfirmationAgeMs: narrowed
      ? scopedOldestStuckAgeMs
      : observability.totals.oldestStuckConfirmationAgeMs,
    reconciliationDiscrepancyCount: narrowed
      ? scopedTotalReconciliationDiscrepancies
      : observability.totals.reconciliationDiscrepancyCount,
    openReviewDiscrepancies: connSummaries.reduce((acc, c) => acc + c.openReviewDiscrepancies, 0),
    quarantinedEvents: connSummaries.reduce((acc, c) => acc + c.quarantinedEvents, 0),
    repairRequired: connSummaries.some((c) => c.repairRequired),
    writerFenced: connSummaries.some((c) => c.writerFenced),
    unknownFinancialSchemaBlocked: connSummaries.some((c) => c.unknownFinancialSchemaBlocked),
    remoteRevokeNeedsReconciliation: connSummaries.some((c) => c.remoteRevokeNeedsReconciliation),
    refundsCapabilityEnabled: connSummaries.some((c) => c.refundsCapabilityEnabled),
    connections: connSummaries,
  };

  // ── 2. Collections & payment states ───────────────────────────────────────
  const collections: AlgaPayCollectionItem[] = [];
  const processingDelegationIds = new Set<string>();

  // 2a. Pending/processing payments from delegation coordination_state or `payment_processing` txns
  const emittedProcessingPaymentIds = new Set<string>();
  for (const del of scopedDelegations) {
    const inv = invoicesById.get(del.invoice_id);
    if (!inv) continue;
    const coord = normalizeCoordinationState(del.coordination_state);
    if (coord.pending_payment) {
      processingDelegationIds.add(del.delegation_id);
      emittedProcessingPaymentIds.add(coord.pending_payment.payment_id);
      const method = coord.pending_payment.method;
      collections.push({
        itemKey: `processing:${del.delegation_id}:${coord.pending_payment.payment_id}`,
        status: 'processing',
        invoiceId: inv.invoice_id,
        invoiceNumber: inv.invoice_number ?? 'Invoice',
        clientName: inv.client_name ?? 'Client',
        delegationState: del.state,
        paymentReference: coord.pending_payment.payment_id,
        transactionReference: coord.pending_payment.transaction_id,
        method,
        amountMinor: coord.pending_payment.amount_minor,
        feeAmountMinor: feeAmountByTxnId.get(coord.pending_payment.transaction_id) ?? 0,
        currencyCode: pickCurrencyCode(
          coord.pending_payment.currency,
          inv.currency_code,
          defaultCurrencyCode,
        ),
        occurredAt: coord.pending_payment.started_at,
        dueDate: toDateOnly(inv.due_date),
        scheduledAutopay: activeAuthClientIds.has(inv.client_id),
        hasActiveReservation: activeReservationDelegations.has(del.delegation_id),
        achPendingSuppressesDunning:
          method === 'ach_debit' || del.state === 'collection_pending',
        failureCode: null,
        failureDetail: null,
        recoveryStatus: null,
        disputeStatus: null,
        disputeReason: null,
        disputeEvidenceDueBy: null,
        refundedAmountMinor: 0,
        alreadyRefundedOrReversedMinor: 0,
        pendingRefundMinor: 0,
        remainingRefundableMinor: 0,
        canRefund: false,
        canWithdraw: false,
      });
    }
  }

  // 2b. Transaction-derived states (processing fallback, settled, failed, returned, refunded)
  for (const txn of transactions) {
    const del = txn.delegation_id ? delegationById.get(txn.delegation_id) : undefined;
    const invId = del?.invoice_id ?? allocationByTxnId.get(txn.transaction_id);
    if (!invId) continue;
    const inv = invoicesById.get(invId);
    if (!inv) continue; // Out-of-scope client or unknown invoice

    const meta = asMeta(txn.metadata);
    const paymentId = readStringField(meta, 'payment_id');
    const method = readStringField(meta, 'method');
    const amountMinor = toMinor(txn.amount_minor);
    const currencyCode = pickCurrencyCode(txn.currency_code, inv.currency_code, defaultCurrencyCode);
    const occurredAt = toIso(txn.applied_at) ?? toIso(txn.created_at) ?? now.toISOString();
    const conn = connById.get(txn.connection_id);
    const feeMinor = feeAmountByTxnId.get(txn.transaction_id) ?? 0;

    if (txn.transaction_kind === 'payment_processing' && !txn.applied_at) {
      if (paymentId && emittedProcessingPaymentIds.has(paymentId)) continue;
      if (del) processingDelegationIds.add(del.delegation_id);
      collections.push({
        itemKey: `processing:${txn.transaction_id}`,
        status: 'processing',
        invoiceId: inv.invoice_id,
        invoiceNumber: inv.invoice_number ?? 'Invoice',
        clientName: inv.client_name ?? 'Client',
        delegationState: del?.state ?? 'collection_pending',
        paymentReference: paymentId,
        transactionReference: txn.transaction_id,
        method,
        amountMinor,
        feeAmountMinor: feeMinor,
        currencyCode,
        occurredAt,
        dueDate: toDateOnly(inv.due_date),
        scheduledAutopay: activeAuthClientIds.has(inv.client_id),
        hasActiveReservation: del ? activeReservationDelegations.has(del.delegation_id) : false,
        achPendingSuppressesDunning:
          method === 'ach_debit' || del?.state === 'collection_pending',
        failureCode: null,
        failureDetail: null,
        recoveryStatus: null,
        disputeStatus: null,
        disputeReason: null,
        disputeEvidenceDueBy: null,
        refundedAmountMinor: 0,
        alreadyRefundedOrReversedMinor: 0,
        pendingRefundMinor: 0,
        remainingRefundableMinor: 0,
        canRefund: false,
        canWithdraw: false,
      });
    } else if (txn.transaction_kind === 'payment' && txn.applied_at) {
      const reversedMinor = reversedByOrigTxnId.get(txn.transaction_id) ?? 0;
      const pendingRefundMinor = awaitingRefundCommands
        .filter(
          (cmd) =>
            (paymentId !== null && cmd.paymentId === paymentId) ||
            cmd.originalTransactionId === txn.transaction_id,
        )
        .reduce((acc, cmd) => acc + cmd.amountMinor, 0);
      const remainingRefundableMinor = Math.max(0, amountMinor - reversedMinor - pendingRefundMinor);
      const refundedAmountMinor = refundedByOrigTxnId.get(txn.transaction_id) ?? 0;
      const linkedDispute = paymentId ? disputeByPaymentId.get(paymentId) : undefined;
      const hasOpenDispute = paymentId ? openDisputePaymentIds.has(paymentId) : false;

      collections.push({
        itemKey: `settled:${txn.transaction_id}`,
        status: 'settled',
        invoiceId: inv.invoice_id,
        invoiceNumber: inv.invoice_number ?? 'Invoice',
        clientName: inv.client_name ?? 'Client',
        delegationState: del?.state ?? 'paid',
        paymentReference: paymentId,
        paymentDisplayReference: algaPayPaymentDisplayReference(txn.connection_id, txn.transaction_id),
        transactionReference: txn.transaction_id,
        method,
        amountMinor,
        feeAmountMinor: feeMinor,
        currencyCode,
        occurredAt,
        dueDate: toDateOnly(inv.due_date),
        scheduledAutopay: false,
        hasActiveReservation: false,
        achPendingSuppressesDunning: false,
        failureCode: null,
        failureDetail: null,
        recoveryStatus: null,
        disputeStatus: linkedDispute?.status ?? null,
        disputeReason: linkedDispute?.reason ?? null,
        disputeEvidenceDueBy: toIso(linkedDispute?.evidence_due_by),
        refundedAmountMinor,
        alreadyRefundedOrReversedMinor: reversedMinor,
        pendingRefundMinor,
        remainingRefundableMinor,
        canRefund:
          Boolean(paymentId) &&
          remainingRefundableMinor > 0 &&
          !hasOpenDispute &&
          Boolean(conn && connectionSupportsRefunds(conn)),
        canWithdraw: false,
      });
    } else if (txn.transaction_kind === 'payment_failed' || txn.transaction_kind === 'refund_failed') {
      const failureCode = readStringField(meta, 'failure_code') ??
        (txn.transaction_kind === 'refund_failed' ? 'refund_failed' : 'payment_failed');
      const failureDetail =
        readStringField(meta, 'failure_message') ??
        readStringField(meta, 'reason') ??
        (txn.transaction_kind === 'refund_failed'
          ? 'AlgaPay refund failed.'
          : 'Payment attempt failed.');
      const recovered =
        txn.transaction_kind === 'payment_failed' && settledInvoiceIds.has(inv.invoice_id);

      collections.push({
        itemKey: `failed:${txn.transaction_id}`,
        status: 'failed',
        invoiceId: inv.invoice_id,
        invoiceNumber: inv.invoice_number ?? 'Invoice',
        clientName: inv.client_name ?? 'Client',
        delegationState: del?.state ?? 'open',
        paymentReference: paymentId,
        transactionReference: txn.transaction_id,
        method,
        amountMinor,
        feeAmountMinor: feeMinor,
        currencyCode,
        occurredAt,
        dueDate: toDateOnly(inv.due_date),
        scheduledAutopay: activeAuthClientIds.has(inv.client_id),
        hasActiveReservation: del ? activeReservationDelegations.has(del.delegation_id) : false,
        achPendingSuppressesDunning: false,
        failureCode,
        failureDetail,
        recoveryStatus:
          txn.transaction_kind === 'payment_failed'
            ? recovered
              ? 'recovered'
              : 'needs_recovery'
            : 'needs_recovery',
        disputeStatus: null,
        disputeReason: null,
        disputeEvidenceDueBy: null,
        refundedAmountMinor: 0,
        alreadyRefundedOrReversedMinor: 0,
        pendingRefundMinor: 0,
        remainingRefundableMinor: 0,
        canRefund: false,
        canWithdraw: Boolean(
          del &&
            !recovered &&
            del.state !== 'paid' &&
            del.state !== 'withdrawn' &&
            !activeReservationDelegations.has(del.delegation_id),
        ),
      });
    } else if (txn.transaction_kind === 'payment_return' && txn.applied_at) {
      const returnCode = readStringField(meta, 'return_code');
      const returnReason = readStringField(meta, 'return_reason') ?? returnCode;
      collections.push({
        itemKey: `returned:${txn.transaction_id}`,
        status: 'returned',
        invoiceId: inv.invoice_id,
        invoiceNumber: inv.invoice_number ?? 'Invoice',
        clientName: inv.client_name ?? 'Client',
        delegationState: del?.state ?? 'open',
        paymentReference: paymentId,
        transactionReference: txn.transaction_id,
        method: method ?? 'ach_debit',
        amountMinor,
        feeAmountMinor: feeMinor,
        currencyCode,
        occurredAt,
        dueDate: toDateOnly(inv.due_date),
        scheduledAutopay: false,
        hasActiveReservation: false,
        achPendingSuppressesDunning: false,
        failureCode: returnCode,
        failureDetail: returnReason,
        recoveryStatus: settledInvoiceIds.has(inv.invoice_id) && del?.state === 'paid' ? 'recovered' : 'needs_recovery',
        disputeStatus: null,
        disputeReason: null,
        disputeEvidenceDueBy: null,
        refundedAmountMinor: 0,
        alreadyRefundedOrReversedMinor: 0,
        pendingRefundMinor: 0,
        remainingRefundableMinor: 0,
        canRefund: false,
        canWithdraw: Boolean(
          del &&
            del.state !== 'paid' &&
            del.state !== 'withdrawn' &&
            !activeReservationDelegations.has(del.delegation_id),
        ),
      });
    } else if (txn.transaction_kind === 'refund' && txn.applied_at) {
      const refundReason = readStringField(meta, 'reason');
      collections.push({
        itemKey: `refunded:${txn.transaction_id}`,
        status: 'refunded',
        invoiceId: inv.invoice_id,
        invoiceNumber: inv.invoice_number ?? 'Invoice',
        clientName: inv.client_name ?? 'Client',
        delegationState: del?.state ?? 'paid',
        paymentReference: paymentId,
        transactionReference: txn.transaction_id,
        method,
        amountMinor,
        feeAmountMinor: feeMinor,
        currencyCode,
        occurredAt,
        dueDate: toDateOnly(inv.due_date),
        scheduledAutopay: false,
        hasActiveReservation: false,
        achPendingSuppressesDunning: false,
        failureCode: null,
        failureDetail: refundReason,
        recoveryStatus: null,
        disputeStatus: null,
        disputeReason: null,
        disputeEvidenceDueBy: null,
        refundedAmountMinor: amountMinor,
        alreadyRefundedOrReversedMinor: amountMinor,
        pendingRefundMinor: 0,
        remainingRefundableMinor: 0,
        canRefund: false,
        canWithdraw: false,
      });
    }
  }

  // 2c. Disputes from `algapay_disputes`
  const scopedDisputes: AlgapayDisputeRow[] = [];
  for (const disp of disputeRows) {
    const del = disp.delegation_id ? delegationById.get(disp.delegation_id) : undefined;
    const invId = disp.invoice_id ?? del?.invoice_id ?? allocationByTxnId.get(disp.original_transaction_id);
    if (!invId) continue;
    const inv = invoicesById.get(invId);
    if (!inv) continue;
    scopedDisputes.push(disp);

    const feeMinor =
      (feeAmountByTxnId.get(disp.transaction_id) ?? 0) +
      (disp.resolution_transaction_id ? feeAmountByTxnId.get(disp.resolution_transaction_id) ?? 0 : 0);

    collections.push({
      itemKey: `disputed:${disp.dispute_id}`,
      status: 'disputed',
      invoiceId: inv.invoice_id,
      invoiceNumber: inv.invoice_number ?? 'Invoice',
      clientName: inv.client_name ?? 'Client',
      delegationState: del?.state ?? 'open',
      paymentReference: disp.payment_id,
      transactionReference: disp.transaction_id,
      method: null,
      amountMinor: toMinor(disp.amount_minor),
      feeAmountMinor: feeMinor,
      currencyCode: pickCurrencyCode(disp.currency_code, inv.currency_code, defaultCurrencyCode),
      occurredAt: toIso(disp.opened_at) ?? toIso(disp.created_at) ?? now.toISOString(),
      dueDate: toDateOnly(inv.due_date),
      scheduledAutopay: false,
      hasActiveReservation: false,
      achPendingSuppressesDunning: false,
      failureCode: null,
      failureDetail: disp.reason,
      recoveryStatus: disp.status === 'opened' ? 'needs_recovery' : null,
      disputeStatus: disp.status,
      disputeReason: disp.reason,
      disputeEvidenceDueBy: toIso(disp.evidence_due_by),
      refundedAmountMinor: 0,
      alreadyRefundedOrReversedMinor: 0,
      pendingRefundMinor: 0,
      remainingRefundableMinor: 0,
      canRefund: false,
      canWithdraw: false,
    });
  }

  // 2d. Upcoming collections (active non-terminal delegations without an active processing payment)
  for (const del of scopedDelegations) {
    if (!ACTIVE_DELEGATION_STATES.has(del.state.toLowerCase())) continue;
    if (processingDelegationIds.has(del.delegation_id)) continue;
    const inv = invoicesById.get(del.invoice_id);
    if (!inv) continue;

    const totalPaid = paidByInvoiceId.get(inv.invoice_id) ?? 0;
    const localBalanceDue = computeBalanceDue({
      totalAmount: Number(inv.total_amount ?? 0),
      creditApplied: Number(inv.credit_applied ?? 0),
      totalPaid,
    });
    const effectiveMinor = parseMinorAmount(del.effective_amount_minor);
    const amountMinor = effectiveMinor !== null && effectiveMinor > 0 ? effectiveMinor : Math.max(0, localBalanceDue);
    if (amountMinor <= 0) continue;

    const coord = normalizeCoordinationState(del.coordination_state);
    const hasReservation = activeReservationDelegations.has(del.delegation_id);

    collections.push({
      itemKey: `upcoming:${del.delegation_id}`,
      status: 'upcoming',
      invoiceId: inv.invoice_id,
      invoiceNumber: inv.invoice_number ?? 'Invoice',
      clientName: inv.client_name ?? 'Client',
      delegationState: del.state,
      paymentReference: null,
      transactionReference: null,
      method: null,
      amountMinor,
      feeAmountMinor: 0,
      currencyCode: pickCurrencyCode(inv.currency_code, defaultCurrencyCode),
      occurredAt: toIso(del.updated_at) ?? toIso(del.created_at) ?? now.toISOString(),
      dueDate: toDateOnly(inv.due_date),
      scheduledAutopay: activeAuthClientIds.has(inv.client_id),
      hasActiveReservation: hasReservation,
      achPendingSuppressesDunning: false,
      failureCode: null,
      failureDetail: null,
      recoveryStatus: null,
      disputeStatus: null,
      disputeReason: null,
      disputeEvidenceDueBy: null,
      refundedAmountMinor: 0,
      alreadyRefundedOrReversedMinor: 0,
      pendingRefundMinor: 0,
      remainingRefundableMinor: 0,
      canRefund: false,
      canWithdraw:
        !hasReservation &&
        coord.pending_action !== 'withdraw_pending' &&
        del.state !== 'paid' &&
        del.state !== 'withdrawn',
    });
  }

  collections.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));

  // ── 3. Separate fee ledger ────────────────────────────────────────────────
  const feeRecords: AlgaPayFeeRecordView[] = [];
  const feeSummaryByCurrency = new Map<string, AlgaPayFeeSummaryItem>();

  for (const fee of feeRows) {
    const inv = fee.invoice_id ? invoicesById.get(fee.invoice_id) : undefined;
    if (narrowed && (!fee.invoice_id || !inv)) {
      continue;
    }
    const currencyCode = pickCurrencyCode(fee.currency_code, inv?.currency_code, defaultCurrencyCode);
    const amountMinor = toMinor(fee.amount_minor);
    feeRecords.push({
      feeKey: `${fee.fee_kind}:${fee.transaction_id}:${fee.fee_id}`,
      feeKind: fee.fee_kind,
      invoiceId: fee.invoice_id,
      invoiceNumber: inv?.invoice_number ?? (fee.invoice_id ? 'Invoice' : null),
      clientName: inv?.client_name ?? null,
      transactionReference: fee.transaction_id,
      amountMinor,
      currencyCode,
      method: fee.method,
      occurredAt: toIso(fee.occurred_at) ?? toIso(fee.created_at) ?? now.toISOString(),
    });

    const summary = feeSummaryByCurrency.get(currencyCode) ?? {
      currencyCode,
      processingMinor: 0,
      returnMinor: 0,
      disputeMinor: 0,
      payoutMinor: 0,
      totalMinor: 0,
      recordCount: 0,
    };
    if (fee.fee_kind === 'processing') summary.processingMinor += amountMinor;
    else if (fee.fee_kind === 'return') summary.returnMinor += amountMinor;
    else if (fee.fee_kind === 'dispute') summary.disputeMinor += amountMinor;
    else if (fee.fee_kind === 'payout') summary.payoutMinor += amountMinor;
    summary.totalMinor += amountMinor;
    summary.recordCount += 1;
    feeSummaryByCurrency.set(currencyCode, summary);
  }

  const feeSummary = [...feeSummaryByCurrency.values()].sort((a, b) =>
    a.currencyCode.localeCompare(b.currencyCode),
  );

  // ── 4. Payout list & detail with resolved invoice/client links ────────────
  const payouts: AlgaPayPayoutView[] = [];
  for (const payout of payoutRows) {
    const paymentIds = Array.isArray(payout.payment_ids) ? payout.payment_ids : [];
    const transactionIds = Array.isArray(payout.transaction_ids) ? payout.transaction_ids : [];
    const currencyCode = pickCurrencyCode(payout.currency_code, defaultCurrencyCode);
    const linkedPayments: AlgaPayPayoutLinkedPaymentView[] = [];
    const seenPaymentRefs = new Set<string>();

    for (let i = 0; i < Math.max(paymentIds.length, transactionIds.length); i += 1) {
      const pid = paymentIds[i] ?? null;
      const tid = transactionIds[i] ?? null;
      const txn = (tid ? txnById.get(tid) : undefined) ?? (pid ? txnByPaymentId.get(pid) : undefined);
      const del = txn?.delegation_id ? delegationById.get(txn.delegation_id) : undefined;
      const invId = del?.invoice_id ?? (txn ? allocationByTxnId.get(txn.transaction_id) : undefined) ?? null;
      const inv = invId ? invoicesById.get(invId) : undefined;

      if (narrowed && !inv) {
        continue;
      }

      const refKey = pid ?? tid ?? `idx_${i}`;
      if (seenPaymentRefs.has(refKey)) continue;
      seenPaymentRefs.add(refKey);

      linkedPayments.push({
        paymentReference: pid ?? tid ?? 'Payment',
        transactionReference: tid ?? txn?.transaction_id ?? null,
        invoiceId: inv?.invoice_id ?? null,
        invoiceNumber: inv?.invoice_number ?? null,
        clientName: inv?.client_name ?? null,
        amountMinor: txn ? toMinor(txn.amount_minor) : null,
        currencyCode: (txn?.currency_code || inv?.currency_code || currencyCode).toUpperCase(),
      });
    }

    // When client-scoped, omit payouts that have zero linked payments in the caller's scope.
    if (narrowed && linkedPayments.length === 0) {
      continue;
    }

    payouts.push({
      payoutId: payout.payout_id,
      status: payout.status,
      currencyCode,
      grossAmountMinor: toMinor(payout.gross_amount_minor),
      feeAmountMinor: toMinor(payout.fee_amount_minor),
      netAmountMinor: toMinor(payout.net_amount_minor),
      arrivalDate: toDateOnly(payout.arrival_date) ?? String(payout.arrival_date),
      paidAt: toIso(payout.paid_at),
      failureReason: payout.failure_reason ?? null,
      paymentCount: narrowed ? linkedPayments.length : Math.max(paymentIds.length, linkedPayments.length),
      linkedPayments,
    });
  }

  // ── 5. Manual Review Queue (discrepancies) ────────────────────────────────
  const openDiscrepancyCount = scopedDiscrepancies.filter((d) => d.status === 'open').length;
  const resolvedDiscrepancyCount = scopedDiscrepancies.filter((d) => d.status === 'resolved').length;

  const statusFilter = options.reviewStatus ?? 'all';
  const kindFilter = options.conflictKind ?? 'all';

  const reviewQueue: AlgaPayReviewDiscrepancyView[] = scopedDiscrepancies
    .filter((row) => {
      if (statusFilter !== 'all' && row.status !== statusFilter) return false;
      if (kindFilter !== 'all' && row.conflict_kind !== kindFilter) return false;
      return true;
    })
    .map((row) => mapDiscrepancyRow(row, invoicesById, staffNames));

  // ── 6. Operational alerts summary ─────────────────────────────────────────
  const alerts: AlgaPayOperationalAlert[] = [];

  if (openDiscrepancyCount > 0) {
    alerts.push({
      id: 'alert-open-discrepancies',
      kind: 'open_discrepancy',
      severity: 'error',
      count: openDiscrepancyCount,
      title: `${openDiscrepancyCount} reconciliation conflict${openDiscrepancyCount === 1 ? '' : 's'} require review`,
      detail: 'Quarantined currency, balance, identity, or settlement conflicts are waiting in the manual review queue.',
      targetTab: 'review-queue',
    });
  }

  const openDisputes = scopedDisputes.filter((d) => d.status === 'opened');
  if (openDisputes.length > 0) {
    const earliestEvidenceDue = openDisputes
      .map((d) => toIso(d.evidence_due_by))
      .filter((iso): iso is string => Boolean(iso))
      .sort()[0] ?? null;
    const firstDisputeInv = openDisputes[0].invoice_id
      ? invoicesById.get(openDisputes[0].invoice_id)
      : undefined;
    alerts.push({
      id: 'alert-open-disputes',
      kind: 'open_dispute',
      severity: 'error',
      count: openDisputes.length,
      title: `${openDisputes.length} open payment dispute${openDisputes.length === 1 ? '' : 's'}`,
      detail: earliestEvidenceDue
        ? `Dispute evidence response required before ${earliestEvidenceDue.slice(0, 10)}.`
        : 'Review disputed payments and respond in the AlgaPay Merchant Console.',
      targetTab: 'collections',
      invoiceId: firstDisputeInv?.invoice_id,
      invoiceNumber: firstDisputeInv?.invoice_number ?? null,
      clientName: firstDisputeInv?.client_name ?? null,
      evidenceDueBy: earliestEvidenceDue,
    });
  }

  const unrecoveredFailed = collections.filter(
    (c) => c.status === 'failed' && c.recoveryStatus === 'needs_recovery',
  );
  if (unrecoveredFailed.length > 0) {
    alerts.push({
      id: 'alert-failed-payments',
      kind: 'failed_payment',
      severity: 'warning',
      count: unrecoveredFailed.length,
      title: `${unrecoveredFailed.length} failed payment${unrecoveredFailed.length === 1 ? '' : 's'} need recovery`,
      detail: 'Follow up with the client or collect via another method to recover unpaid balances.',
      targetTab: 'collections',
      invoiceId: unrecoveredFailed[0].invoiceId,
      invoiceNumber: unrecoveredFailed[0].invoiceNumber,
      clientName: unrecoveredFailed[0].clientName,
    });
  }

  const returnedItems = collections.filter(
    (c) => c.status === 'returned' && c.recoveryStatus === 'needs_recovery',
  );
  if (returnedItems.length > 0) {
    alerts.push({
      id: 'alert-returned-payments',
      kind: 'returned_payment',
      severity: 'warning',
      count: returnedItems.length,
      title: `${returnedItems.length} returned ACH payment${returnedItems.length === 1 ? '' : 's'}`,
      detail: 'Returned bank payments reversed invoice receivables and require client follow-up.',
      targetTab: 'collections',
      invoiceId: returnedItems[0].invoiceId,
      invoiceNumber: returnedItems[0].invoiceNumber,
      clientName: returnedItems[0].clientName,
    });
  }

  const failedPayouts = payouts.filter((p) => p.status === 'failed');
  if (failedPayouts.length > 0) {
    alerts.push({
      id: 'alert-failed-payouts',
      kind: 'payout_failed',
      severity: 'error',
      count: failedPayouts.length,
      title: `${failedPayouts.length} failed payout${failedPayouts.length === 1 ? '' : 's'}`,
      detail: failedPayouts[0].failureReason || 'A settlement payout failed at the destination bank.',
      targetTab: 'payouts',
    });
  }

  if (syncHealth.repairRequired || syncHealth.writerFenced || syncHealth.unknownFinancialSchemaBlocked) {
    alerts.push({
      id: 'alert-repair-required',
      kind: 'repair_required',
      severity: 'error',
      count: 1,
      title: 'AlgaPay sync requires reconciliation',
      detail: syncHealth.writerFenced
        ? 'This installation has been fenced by a newer authorized writer.'
        : syncHealth.unknownFinancialSchemaBlocked
          ? 'Sync paused after receiving an unknown financial event schema version.'
          : 'Snapshot repair or connection reconciliation is required before new mutations can proceed.',
      targetTab: 'connection',
    });
  } else if (syncHealth.staleSync) {
    alerts.push({
      id: 'alert-stale-sync',
      kind: 'stale_sync',
      severity: 'warning',
      count: 1,
      title: 'AlgaPay sync is stale or degraded',
      detail: 'Recent payment and payout updates may be delayed until sync recovers.',
      targetTab: 'connection',
    });
  }

  if (syncHealth.stuckConfirmationCount > 0) {
    alerts.push({
      id: 'alert-stuck-confirmations',
      kind: 'stuck_confirmation',
      severity: 'warning',
      count: syncHealth.stuckConfirmationCount,
      title: `${syncHealth.stuckConfirmationCount} stuck collection confirmation${syncHealth.stuckConfirmationCount === 1 ? '' : 's'}`,
      detail: 'An automatic debit reservation passed its deadline without a final settlement outcome.',
      targetTab: 'collections',
    });
  }

  if (syncHealth.expiredAuthorityCount > 0) {
    alerts.push({
      id: 'alert-expired-authority',
      kind: 'authority_expired',
      severity: 'info',
      count: syncHealth.expiredAuthorityCount,
      title: `${syncHealth.expiredAuthorityCount} invoice${syncHealth.expiredAuthorityCount === 1 ? '' : 's'} with expired collection authority`,
      detail: 'Reconcile and renew collection authority on affected invoices to resume online checkout.',
      targetTab: 'collections',
    });
  }

  const summaryCounts: AlgaPayOperationsSummaryCounts = {
    upcoming: collections.filter((c) => c.status === 'upcoming').length,
    processing: collections.filter((c) => c.status === 'processing').length,
    settled: collections.filter((c) => c.status === 'settled').length,
    failed: collections.filter((c) => c.status === 'failed').length,
    returned: collections.filter((c) => c.status === 'returned').length,
    disputed: collections.filter((c) => c.status === 'disputed').length,
    refunded: collections.filter((c) => c.status === 'refunded').length,
    openDiscrepancies: openDiscrepancyCount,
    resolvedDiscrepancies: resolvedDiscrepancyCount,
    openDisputes: openDisputes.length,
    payoutCount: payouts.length,
    failedPayoutCount: failedPayouts.length,
  };

  return {
    observedAt: observability.observedAt,
    hasConnection: connections.length > 0,
    syncHealth,
    alerts,
    collections,
    feeSummary,
    feeRecords,
    payouts,
    reviewQueue,
    summaryCounts,
  };
}

/**
 * Computes the complete chronological AlgaPay timeline, financial detail, alerts,
 * and refundable settled payments for a single invoice.
 *
 * Caller must verify client scope (`clientScope.permits('client', invoice.client_id)`)
 * or pass `clientScope` here so out-of-scope invoices are never returned.
 */
export async function getAlgaPayInvoiceTimeline(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  options: {
    clientScope?: ClientScopeContext;
    clock?: () => Date;
    staleSyncThresholdMs?: number;
  } = {},
): Promise<AlgaPayInvoiceTimelineView | null> {
  const now = (options.clock ?? (() => new Date()))();
  const nowMs = now.getTime();
  const staleSyncThresholdMs = options.staleSyncThresholdMs ?? DEFAULT_STALE_SYNC_THRESHOLD_MS;

  const { invoicesById } = await loadScopedInvoicesMap(knex, tenant, [invoiceId], options.clientScope);
  const inv = invoicesById.get(invoiceId);
  if (!inv) {
    return null;
  }

  const tables = algapayTables(knex, tenant);
  const delegation = await tables.invoiceDelegations().where({ invoice_id: invoiceId }).first();
  if (!delegation) {
    return null;
  }

  const [
    connection,
    cursor,
    deliveries,
    reservations,
    commands,
    transactions,
    allocations,
    fees,
    disputes,
    discrepancies,
    allPayouts,
  ] = await Promise.all([
    tables.connections().where({ connection_id: delegation.connection_id }).first(),
    tables.eventCursors().where({ connection_id: delegation.connection_id }).first(),
    tables
      .deliveryRecords()
      .where({ connection_id: delegation.connection_id, delegation_id: delegation.delegation_id })
      .orderBy('created_at', 'asc'),
    tables
      .attemptReservations()
      .where({ connection_id: delegation.connection_id, delegation_id: delegation.delegation_id })
      .orderBy('created_at', 'asc'),
    tables
      .commandOutbox()
      .where({ connection_id: delegation.connection_id, delegation_id: delegation.delegation_id })
      .orderBy('created_at', 'asc'),
    tables
      .transactionIdentities()
      .where({ connection_id: delegation.connection_id, delegation_id: delegation.delegation_id })
      .orderBy('created_at', 'asc'),
    tables
      .allocationIdentities()
      .where({ connection_id: delegation.connection_id, invoice_id: invoiceId })
      .orderBy('created_at', 'asc'),
    tables
      .feeRecords()
      .where({ connection_id: delegation.connection_id })
      .andWhere((qb) => {
        qb.where({ invoice_id: invoiceId }).orWhere({ delegation_id: delegation.delegation_id });
      })
      .orderBy('occurred_at', 'asc'),
    tables
      .disputes()
      .where({ connection_id: delegation.connection_id })
      .andWhere((qb) => {
        qb.where({ invoice_id: invoiceId }).orWhere({ delegation_id: delegation.delegation_id });
      })
      .orderBy('created_at', 'asc'),
    tables
      .reconciliationDiscrepancies()
      .where({ connection_id: delegation.connection_id })
      .andWhere((qb) => {
        qb.where({ invoice_id: invoiceId }).orWhere({ delegation_id: delegation.delegation_id });
      })
      .orderBy('created_at', 'asc'),
    tables
      .payouts()
      .where({ connection_id: delegation.connection_id })
      .orderBy('arrival_date', 'desc'),
  ]);

  const defaultCurrencyCode = await resolveDefaultCurrencyCode(knex, tenant, [connection]);
  const currencyCode = pickCurrencyCode(inv.currency_code, defaultCurrencyCode);
  const coord = normalizeCoordinationState(delegation.coordination_state);

  // Resolve staff names for discrepancy actors
  const actorIds: Array<string | null | undefined> = [];
  for (const disc of discrepancies) {
    actorIds.push(disc.resolved_by);
    for (const h of normalizeDiscrepancyHistory(disc.history)) {
      actorIds.push(h.actor_id);
    }
  }
  const staffNames = await resolveStaffDisplayNames(knex, tenant, actorIds);

  // Identify payment_ids and transaction_ids linked to this invoice
  const invoiceTxnIds = new Set<string>(transactions.map((t) => t.transaction_id));
  for (const a of allocations) invoiceTxnIds.add(a.transaction_id);

  const invoicePaymentIds = new Set<string>();
  for (const t of transactions) {
    const pid = readStringField(asMeta(t.metadata), 'payment_id');
    if (pid) invoicePaymentIds.add(pid);
  }
  if (coord.pending_payment?.payment_id) {
    invoicePaymentIds.add(coord.pending_payment.payment_id);
  }

  // Payouts referencing this invoice's payments/transactions
  const linkedPayouts = allPayouts.filter((p) => {
    const pIds = Array.isArray(p.payment_ids) ? p.payment_ids : [];
    const tIds = Array.isArray(p.transaction_ids) ? p.transaction_ids : [];
    return pIds.some((id) => invoicePaymentIds.has(id)) || tIds.some((id) => invoiceTxnIds.has(id));
  });

  // Compute pending refunds across 'pending', 'in_flight', and unreconciled 'succeeded' commands
  const reconciledRefunds = buildReconciledRefundIndex(transactions);
  const awaitingRefundCommands = commands
    .filter((cmd) => isRefundCommandAwaitingIngestion(cmd, reconciledRefunds))
    .map((cmd) => {
      const p = asMeta(cmd.payload);
      return {
        paymentId: readStringField(p, 'payment_id'),
        originalTransactionId: readStringField(p, 'original_transaction_id'),
        amountMinor: toMinor(p.amount as number | string | null),
      };
    });

  // Compute reversed/refunded totals per original_transaction_id
  const reversedByOrigTxnId = new Map<string, number>();
  for (const t of transactions) {
    if (t.original_transaction_id && t.applied_at && REVERSAL_TRANSACTION_KINDS.has(t.transaction_kind)) {
      reversedByOrigTxnId.set(
        t.original_transaction_id,
        (reversedByOrigTxnId.get(t.original_transaction_id) ?? 0) + toMinor(t.amount_minor),
      );
    }
  }

  const openDisputePaymentIds = new Set(
    disputes.filter((d) => d.status === 'opened').map((d) => d.payment_id),
  );
  const connUsable = Boolean(connection && isAlgaPayConnectionUsable(connection));
  const refundsCapEnabled = Boolean(connection && connectionSupportsRefunds(connection));

  const refundablePayments: AlgaPayRefundablePaymentView[] = [];
  for (const txn of transactions) {
    if (txn.transaction_kind !== 'payment' || !txn.applied_at) continue;
    const meta = asMeta(txn.metadata);
    const paymentId = readStringField(meta, 'payment_id');
    if (!paymentId) continue;

    const grossAmountMinor = toMinor(txn.amount_minor);
    const alreadyReversed = reversedByOrigTxnId.get(txn.transaction_id) ?? 0;
    const pendingRefundMinor = awaitingRefundCommands
      .filter(
        (cmd) =>
          cmd.paymentId === paymentId || cmd.originalTransactionId === txn.transaction_id,
      )
      .reduce((acc, cmd) => acc + cmd.amountMinor, 0);
    const remainingRefundableMinor = Math.max(0, grossAmountMinor - alreadyReversed - pendingRefundMinor);
    const hasOpenDispute = openDisputePaymentIds.has(paymentId);

    let ineligibleReason: string | null = null;
    if (!connUsable) {
      ineligibleReason = 'AlgaPay connection is unavailable.';
    } else if (!refundsCapEnabled) {
      ineligibleReason = 'Refunds capability is not enabled for this AlgaPay connection.';
    } else if (hasOpenDispute) {
      ineligibleReason = 'Cannot refund while an open dispute exists for this payment.';
    } else if (remainingRefundableMinor <= 0) {
      ineligibleReason = 'This payment has no remaining refundable balance.';
    }

    refundablePayments.push({
      paymentId,
      paymentDisplayReference: algaPayPaymentDisplayReference(txn.connection_id, txn.transaction_id),
      transactionId: txn.transaction_id,
      method: readStringField(meta, 'method'),
      grossAmountMinor,
      alreadyRefundedOrReversedMinor: alreadyReversed,
      pendingRefundMinor,
      remainingRefundableMinor,
      currencyCode: (txn.currency_code || currencyCode).toUpperCase(),
      settledAt: toIso(txn.applied_at),
      eligible: ineligibleReason === null,
      ineligibleReason,
    });
  }

  // Build chronological timeline
  const timeline: AlgaPayInvoiceTimelineEvent[] = [];

  timeline.push({
    eventKey: `delegation:created:${delegation.delegation_id}`,
    kind: 'delegation',
    occurredAt: toIso(delegation.created_at) ?? now.toISOString(),
    title: 'Invoice delegated to AlgaPay',
    detail: `Revision ${delegation.revision} · State: ${delegation.state}`,
    status: delegation.state,
    amountMinor: parseMinorAmount(delegation.effective_amount_minor) ?? parseMinorAmount(delegation.pending_amount_minor),
    currencyCode,
    reference: null,
    actorName: null,
  });

  for (const cmd of commands) {
    if (cmd.operation === ALGAPAY_OPERATION_REFUND_CREATE) {
      const p = asMeta(cmd.payload);
      timeline.push({
        eventKey: `cmd:refund:${cmd.command_id}`,
        kind: 'refund_requested',
        occurredAt: toIso(cmd.created_at) ?? now.toISOString(),
        title:
          cmd.status === 'failed'
            ? 'Refund request blocked'
            : cmd.status === 'succeeded'
              ? 'Refund submitted to AlgaPay'
              : 'Refund request queued',
        detail: readStringField(p, 'reason') ?? cmd.last_error_code,
        status: cmd.status,
        amountMinor: parseMinorAmount(p.amount as number | string | null),
        currencyCode: (readStringField(p, 'currency') || currencyCode).toUpperCase(),
        reference: readStringField(p, 'payment_id'),
        actorName: null,
      });
    } else if (
      cmd.operation === 'payment_request.withdraw' ||
      cmd.operation === 'payment_request.amend' ||
      cmd.operation === 'payment_request.renew'
    ) {
      const p = asMeta(cmd.payload);
      const label =
        cmd.operation === 'payment_request.withdraw'
          ? 'Collection withdrawal'
          : cmd.operation === 'payment_request.amend'
            ? 'Balance amendment'
            : 'Collection authority renewal';
      timeline.push({
        eventKey: `cmd:delegation:${cmd.command_id}`,
        kind: 'delegation',
        occurredAt: toIso(cmd.completed_at) ?? toIso(cmd.created_at) ?? now.toISOString(),
        title: `${label} (${cmd.status})`,
        detail: readStringField(p, 'reason') ?? cmd.last_error_code,
        status: cmd.status,
        amountMinor: parseMinorAmount(p.amount as number | string | null),
        currencyCode,
        reference: null,
        actorName: null,
      });
    }
  }

  for (const deliv of deliveries) {
    const issueDetail = deliv.bounce_reason
      ? `Bounced: ${deliv.bounce_reason}`
      : deliv.delay_reason
        ? `Delayed: ${deliv.delay_reason}`
        : `Owner: ${deliv.owner === 'algapay' ? 'AlgaPay' : 'AlgaPSA'}`;
    timeline.push({
      eventKey: `delivery:${deliv.delivery_id}`,
      kind: 'delivery',
      occurredAt: toIso(deliv.acknowledged_at) ?? toIso(deliv.created_at) ?? now.toISOString(),
      title: `Invoice ${deliv.communication_kind} delivery (${deliv.status})`,
      detail: issueDetail,
      status: deliv.status,
      amountMinor: null,
      currencyCode: null,
      reference: deliv.send_reference,
      actorName: null,
    });
  }

  for (const res of reservations) {
    timeline.push({
      eventKey: `reservation:${res.reservation_id}`,
      kind: 'reservation',
      occurredAt: toIso(res.resolved_at) ?? toIso(res.created_at) ?? now.toISOString(),
      title: `Collection attempt reservation (${res.status})`,
      detail: `Revision ${res.revision}`,
      status: res.status,
      amountMinor: toMinor(res.amount_minor),
      currencyCode: (res.currency_code || currencyCode).toUpperCase(),
      reference: res.attempt_ref,
      actorName: null,
    });
  }

  const emittedProcessingTxns = new Set<string>();
  for (const txn of transactions) {
    const meta = asMeta(txn.metadata);
    const paymentRef = readStringField(meta, 'payment_id') ?? txn.transaction_id;
    const method = readStringField(meta, 'method');
    const amt = toMinor(txn.amount_minor);
    const curr = (txn.currency_code || currencyCode).toUpperCase();
    const at = toIso(txn.applied_at) ?? toIso(txn.created_at) ?? now.toISOString();

    if (txn.transaction_kind === 'payment_processing') {
      emittedProcessingTxns.add(txn.transaction_id);
      const isAch = method === 'ach_debit' || delegation.state === 'collection_pending';
      timeline.push({
        eventKey: `txn:processing:${txn.transaction_id}`,
        kind: 'payment_processing',
        occurredAt: toIso(txn.created_at) ?? at,
        title: isAch ? 'ACH payment pending settlement' : 'Payment processing',
        detail: isAch
          ? 'Reminders, dunning, and competing checkout are suppressed while ACH clears.'
          : 'Awaiting settlement confirmation from AlgaPay.',
        status: 'processing',
        amountMinor: amt,
        currencyCode: curr,
        reference: paymentRef,
        actorName: null,
        suppressesDunning: isAch,
      });
    } else if (txn.transaction_kind === 'payment' && txn.applied_at) {
      timeline.push({
        eventKey: `txn:settled:${txn.transaction_id}`,
        kind: 'payment_settled',
        occurredAt: at,
        title: 'Payment settled',
        detail: method ? `Method: ${method === 'ach_debit' ? 'ACH debit' : method}` : null,
        status: 'settled',
        amountMinor: amt,
        currencyCode: curr,
        reference: paymentRef,
        paymentDisplayReference: algaPayPaymentDisplayReference(txn.connection_id, txn.transaction_id),
        actorName: null,
      });
    } else if (txn.transaction_kind === 'payment_failed') {
      const code = readStringField(meta, 'failure_code');
      const msg = readStringField(meta, 'failure_message');
      timeline.push({
        eventKey: `txn:failed:${txn.transaction_id}`,
        kind: 'payment_failed',
        occurredAt: at,
        title: 'Payment attempt failed',
        detail: [code, msg].filter(Boolean).join(' — ') || 'Collection attempt failed and invoice remains open for recovery.',
        status: 'failed',
        amountMinor: amt,
        currencyCode: curr,
        reference: paymentRef,
        actorName: null,
      });
    } else if (txn.transaction_kind === 'payment_return') {
      const code = readStringField(meta, 'return_code');
      const reason = readStringField(meta, 'return_reason');
      timeline.push({
        eventKey: `txn:returned:${txn.transaction_id}`,
        kind: 'payment_returned',
        occurredAt: at,
        title: 'ACH payment returned',
        detail: [code, reason].filter(Boolean).join(' — ') || 'Payment was returned by the bank.',
        status: 'returned',
        amountMinor: amt,
        currencyCode: curr,
        reference: paymentRef,
        actorName: null,
      });
    } else if (txn.transaction_kind === 'refund' && txn.applied_at) {
      timeline.push({
        eventKey: `txn:refund:${txn.transaction_id}`,
        kind: 'refund_succeeded',
        occurredAt: at,
        title: 'Refund completed',
        detail: readStringField(meta, 'reason'),
        status: 'refunded',
        amountMinor: amt,
        currencyCode: curr,
        reference: readStringField(meta, 'refund_id') ?? paymentRef,
        actorName: null,
      });
    } else if (txn.transaction_kind === 'refund_failed') {
      timeline.push({
        eventKey: `txn:refund_failed:${txn.transaction_id}`,
        kind: 'refund_failed',
        occurredAt: at,
        title: 'Refund failed',
        detail: readStringField(meta, 'failure_message') ?? readStringField(meta, 'reason'),
        status: 'failed',
        amountMinor: amt,
        currencyCode: curr,
        reference: readStringField(meta, 'refund_id') ?? paymentRef,
        actorName: null,
      });
    }
  }

  // If pending_payment exists in coordination_state without a processing txn row yet
  if (coord.pending_payment && !emittedProcessingTxns.has(coord.pending_payment.transaction_id)) {
    const isAch =
      coord.pending_payment.method === 'ach_debit' || delegation.state === 'collection_pending';
    timeline.push({
      eventKey: `coord:pending:${coord.pending_payment.payment_id}`,
      kind: 'payment_processing',
      occurredAt: coord.pending_payment.started_at,
      title: isAch ? 'ACH payment pending settlement' : 'Payment processing',
      detail: isAch
        ? 'Reminders, dunning, and competing checkout are suppressed while ACH clears.'
        : 'Awaiting settlement confirmation from AlgaPay.',
      status: 'processing',
      amountMinor: coord.pending_payment.amount_minor,
      currencyCode: (coord.pending_payment.currency || currencyCode).toUpperCase(),
      reference: coord.pending_payment.payment_id,
      actorName: null,
      suppressesDunning: isAch,
    });
  }

  for (const disp of disputes) {
    const dispCurrency = (disp.currency_code || currencyCode).toUpperCase();
    const evidenceDueBy = toIso(disp.evidence_due_by);
    timeline.push({
      eventKey: `dispute:opened:${disp.dispute_id}`,
      kind: 'dispute_opened',
      occurredAt: toIso(disp.opened_at) ?? toIso(disp.created_at) ?? now.toISOString(),
      title: 'Payment dispute opened',
      detail: disp.reason,
      status: 'opened',
      amountMinor: toMinor(disp.amount_minor),
      currencyCode: dispCurrency,
      reference: disp.dispute_id,
      actorName: null,
      evidenceDueBy,
    });

    if (disp.status !== 'opened') {
      timeline.push({
        eventKey: `dispute:resolved:${disp.dispute_id}`,
        kind: 'dispute_resolved',
        occurredAt: toIso(disp.resolved_at) ?? toIso(disp.updated_at) ?? now.toISOString(),
        title: disp.status === 'won' ? 'Dispute resolved (won)' : 'Dispute resolved (lost)',
        detail:
          disp.status === 'won'
            ? 'Funds retained; no receivables reversal required.'
            : 'Dispute lost; offsetting receivables reversal recorded.',
        status: disp.status,
        amountMinor: toMinor(disp.amount_minor),
        currencyCode: dispCurrency,
        reference: disp.dispute_id,
        actorName: null,
      });
    }
  }

  const feeViews: AlgaPayFeeRecordView[] = fees.map((f) => {
    const curr = (f.currency_code || currencyCode).toUpperCase();
    const occurredAt = toIso(f.occurred_at) ?? toIso(f.created_at) ?? now.toISOString();
    timeline.push({
      eventKey: `fee:${f.fee_id}`,
      kind: 'fee',
      occurredAt,
      title: `AlgaPay ${f.fee_kind} fee recorded`,
      detail: f.method ? `Method: ${f.method}` : null,
      status: f.fee_kind,
      amountMinor: toMinor(f.amount_minor),
      currencyCode: curr,
      reference: f.transaction_id,
      actorName: null,
    });
    return {
      feeKey: `${f.fee_kind}:${f.transaction_id}:${f.fee_id}`,
      feeKind: f.fee_kind,
      invoiceId,
      invoiceNumber: inv.invoice_number ?? 'Invoice',
      clientName: inv.client_name ?? 'Client',
      transactionReference: f.transaction_id,
      amountMinor: toMinor(f.amount_minor),
      currencyCode: curr,
      method: f.method,
      occurredAt,
    };
  });

  const payoutViews = linkedPayouts.map((p) => {
    const curr = (p.currency_code || currencyCode).toUpperCase();
    const at = toIso(p.paid_at) ?? toIso(p.updated_at) ?? toIso(p.created_at) ?? now.toISOString();
    timeline.push({
      eventKey: `payout:${p.payout_id}`,
      kind: 'payout',
      occurredAt: at,
      title: `Payout ${p.status}`,
      detail: p.failure_reason || `Arrival date: ${toDateOnly(p.arrival_date) ?? p.arrival_date}`,
      status: p.status,
      amountMinor: toMinor(p.net_amount_minor),
      currencyCode: curr,
      reference: p.payout_id,
      actorName: null,
    });
    return {
      payoutId: p.payout_id,
      status: p.status,
      arrivalDate: toDateOnly(p.arrival_date) ?? String(p.arrival_date),
      paidAt: toIso(p.paid_at),
      grossAmountMinor: toMinor(p.gross_amount_minor),
      feeAmountMinor: toMinor(p.fee_amount_minor),
      netAmountMinor: toMinor(p.net_amount_minor),
      currencyCode: curr,
      failureReason: p.failure_reason ?? null,
    };
  });

  const discrepancyViews: AlgaPayReviewDiscrepancyView[] = discrepancies.map((disc) => {
    const view = mapDiscrepancyRow(disc, invoicesById, staffNames);
    timeline.push({
      eventKey: `discrepancy:${disc.discrepancy_id}`,
      kind: 'discrepancy',
      occurredAt: view.createdAt,
      title: `Reconciliation conflict quarantined (${disc.conflict_kind.replace(/_/g, ' ')})`,
      detail: disc.detail,
      status: disc.status,
      amountMinor: view.actualAmountMinor,
      currencyCode: view.actualCurrency ?? currencyCode,
      reference: view.transactionReference,
      actorName: null,
    });
    for (let idx = 0; idx < view.history.length; idx += 1) {
      const h = view.history[idx];
      if (h.action === 'detected') continue;
      timeline.push({
        eventKey: `discrepancy:history:${disc.discrepancy_id}:${idx}`,
        kind: 'discrepancy_resolved',
        occurredAt: h.at,
        title: h.action === 'staff_resolved' ? 'Discrepancy resolved by staff' : `Discrepancy update (${h.action.replace(/_/g, ' ')})`,
        detail: h.note,
        status: disc.status,
        amountMinor: null,
        currencyCode: null,
        reference: view.transactionReference,
        actorName: h.actorName,
      });
    }
    return view;
  });

  // Sort timeline chronologically (oldest -> newest)
  timeline.sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));

  // Inline invoice alerts
  const alerts: AlgaPayInvoiceTimelineAlert[] = [];
  const pendingPayment = coord.pending_payment
    ? {
        paymentReference: coord.pending_payment.payment_id,
        method: coord.pending_payment.method,
        amountMinor: coord.pending_payment.amount_minor,
        currencyCode: (coord.pending_payment.currency || currencyCode).toUpperCase(),
        startedAt: coord.pending_payment.started_at,
      }
    : null;
  const achPendingSuppressesDunning = Boolean(
    pendingPayment &&
      (pendingPayment.method === 'ach_debit' || delegation.state === 'collection_pending'),
  );

  if (achPendingSuppressesDunning && pendingPayment) {
    alerts.push({
      id: 'invoice-alert-pending-ach',
      kind: 'pending_ach',
      severity: 'info',
      title: 'ACH payment pending settlement',
      detail: 'Payment reminders, dunning, and competing online checkout are suppressed while this bank debit clears.',
    });
  }

  const latestOpenDispute = disputes.find((d) => d.status === 'opened') ?? null;
  const activeDispute = latestOpenDispute
    ? {
        status: latestOpenDispute.status,
        amountMinor: toMinor(latestOpenDispute.amount_minor),
        currencyCode: (latestOpenDispute.currency_code || currencyCode).toUpperCase(),
        reason: latestOpenDispute.reason,
        evidenceDueBy: toIso(latestOpenDispute.evidence_due_by),
        openedAt: toIso(latestOpenDispute.opened_at),
        resolvedAt: toIso(latestOpenDispute.resolved_at),
      }
    : null;

  if (activeDispute) {
    alerts.push({
      id: 'invoice-alert-active-dispute',
      kind: 'active_dispute',
      severity: 'error',
      title: 'Open payment dispute',
      detail: activeDispute.evidenceDueBy
        ? `${activeDispute.reason} · Evidence due by ${activeDispute.evidenceDueBy.slice(0, 10)}.`
        : activeDispute.reason,
      evidenceDueBy: activeDispute.evidenceDueBy,
    });
  }

  const hasSettledPayment = transactions.some(
    (t) => t.transaction_kind === 'payment' && Boolean(t.applied_at),
  );
  const failedTxns = transactions.filter((t) => t.transaction_kind === 'payment_failed');
  if (failedTxns.length > 0 && !hasSettledPayment) {
    const lastFailed = failedTxns[failedTxns.length - 1];
    const meta = asMeta(lastFailed.metadata);
    alerts.push({
      id: 'invoice-alert-failed-payment',
      kind: 'failed_payment',
      severity: 'warning',
      title: 'Payment attempt failed',
      detail:
        readStringField(meta, 'failure_message') ??
        readStringField(meta, 'failure_code') ??
        'A previous collection attempt failed. Follow up with the client to retry payment.',
    });
  }

  const returnedTxns = transactions.filter((t) => t.transaction_kind === 'payment_return');
  if (returnedTxns.length > 0 && delegation.state !== 'paid') {
    const lastReturned = returnedTxns[returnedTxns.length - 1];
    const meta = asMeta(lastReturned.metadata);
    alerts.push({
      id: 'invoice-alert-returned-payment',
      kind: 'returned_payment',
      severity: 'warning',
      title: 'ACH payment returned',
      detail:
        readStringField(meta, 'return_reason') ??
        readStringField(meta, 'return_code') ??
        'A settled bank debit was returned and receivables were reversed.',
    });
  }

  const openDiscrepancies = discrepancyViews.filter((d) => d.status === 'open');
  if (openDiscrepancies.length > 0) {
    alerts.push({
      id: 'invoice-alert-open-discrepancies',
      kind: 'open_discrepancy',
      severity: 'error',
      title: `${openDiscrepancies.length} open reconciliation conflict${openDiscrepancies.length === 1 ? '' : 's'}`,
      detail: openDiscrepancies[0].detail,
    });
  }

  const staleSync = connection
    ? isConnectionSyncStale(
        connection,
        cursor
          ? ({
              lastPolledAt: toIso(cursor.last_polled_at),
            } as AlgaPayConnectionSyncMetrics)
          : undefined,
        nowMs,
        staleSyncThresholdMs,
      )
    : false;
  if (staleSync) {
    alerts.push({
      id: 'invoice-alert-stale-sync',
      kind: 'stale_sync',
      severity: 'warning',
      title: 'AlgaPay sync is stale or degraded',
      detail: 'Latest payment status may be delayed until sync recovers.',
    });
  }

  const totalFeesMinor = feeViews.reduce((acc, f) => acc + f.amountMinor, 0);

  return {
    invoiceId,
    invoiceNumber: inv.invoice_number ?? 'Invoice',
    clientName: inv.client_name ?? 'Client',
    currencyCode,
    delegationState: delegation.state,
    revision: Number(delegation.revision ?? 0),
    achPendingSuppressesDunning,
    pendingPayment,
    activeDispute,
    staleSync,
    alerts,
    fees: feeViews,
    totalFeesMinor,
    payouts: payoutViews,
    discrepancies: discrepancyViews,
    refundablePayments,
    timeline,
    refundsCapabilityEnabled: refundsCapEnabled,
    connectionUsable: connUsable,
  };
}

/**
 * Upserts remote `Payout` objects returned by `AlgaPayClient.listPayouts()` into `algapay_payouts`
 * within tenant scope, preserving any failure reasons recorded by `payout.failed` events.
 */
export async function upsertAlgaPayPayoutsFromRemote(
  knex: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  remotePayouts: ReadonlyArray<Payout>,
  now: Date = new Date(),
): Promise<number> {
  if (remotePayouts.length === 0) return 0;
  const tables = algapayTables(knex, tenant);
  let upserted = 0;

  for (const payout of remotePayouts) {
    const existing = await tables
      .payouts()
      .where({ connection_id: connectionId, payout_id: payout.payout_id })
      .first();

    const paidAt = payout.paid_at ? new Date(payout.paid_at) : null;
    if (existing) {
      await tables
        .payouts()
        .where({ connection_id: connectionId, payout_id: payout.payout_id })
        .update({
          status: payout.status,
          currency_code: payout.currency.toUpperCase(),
          gross_amount_minor: payout.gross_amount,
          fee_amount_minor: payout.fee_amount,
          net_amount_minor: payout.net_amount,
          payment_ids: JSON.stringify(payout.payment_ids),
          transaction_ids: JSON.stringify(payout.transaction_ids),
          arrival_date: payout.arrival_date,
          paid_at: paidAt ?? existing.paid_at,
          updated_at: now,
        } as never);
    } else {
      await tables.payouts().insert({
        tenant,
        connection_id: connectionId,
        payout_id: payout.payout_id,
        status: payout.status,
        currency_code: payout.currency.toUpperCase(),
        gross_amount_minor: payout.gross_amount,
        fee_amount_minor: payout.fee_amount,
        net_amount_minor: payout.net_amount,
        payment_ids: JSON.stringify(payout.payment_ids),
        transaction_ids: JSON.stringify(payout.transaction_ids),
        arrival_date: payout.arrival_date,
        paid_at: paidAt,
        failure_reason: null,
        last_event_id: null,
        created_at: now,
        updated_at: now,
      } as never);
    }
    upserted += 1;
  }

  return upserted;
}
