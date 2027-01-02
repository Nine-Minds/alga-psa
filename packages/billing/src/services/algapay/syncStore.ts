import type { Knex } from 'knex';
import {
  algapayAdjustmentTables,
  algapayTables,
  tenantDb,
  type AlgapayAttemptReservationRow,
  type AlgapayBillingProfileAuthorizationRow,
  type AlgapayCommandOutboxRow,
  type AlgapayCommandStatus,
  type AlgapayCommunicationKind,
  type AlgapayConsentStatus,
  type AlgapayDeliveryRecordRow,
  type AlgapayEventInboxRow,
  type AlgapayInvoiceCapApprovalRow,
  type AlgapayInvoiceDelegationRow,
  type AlgapayOnlinePaymentMethod,
  type AlgapayScheduleTiming,
} from '@alga-psa/db';
import { REFUND_ENTITLEMENT_ALREADY_PAID } from './adjustmentRefundConflict';
import { ALGAPAY_OPERATION_REFUND_CREATE, readRefundAcknowledgment } from './refundHandlers';
import { computeBalanceDue } from '../../lib/balanceDue';
import {
  resolveInvoiceCollectionOwner,
  type InvoiceCollectionOwnerResolution,
} from '../invoiceCollectionOwner';
import { hasAlgaPayExternalRefundHold } from './externalRefundHold';
import {
  createKnexAlgaPayConnectionStore,
  type AlgaPayConnectionReads,
  type AlgaPayConnectionStore,
  type AlgaPayConnectionTx,
} from './connectionStore';

/**
 * Persistence port & Knex implementation for the AlgaPay outbound sync engine
 * (plan pl-9b55ce36, slice S5).
 *
 * Composes `AlgaPayConnectionStore` with tenant- and connection-scoped accessors for:
 *  - `algapay_command_outbox` (enqueue with idempotency dedupe, claim + lease recovery, finalize)
 *  - `algapay_event_inbox` (seen-ID lookup, idempotent insert, status updates)
 *  - `algapay_event_cursors` (via `AlgaPayConnectionTx`)
 *  - `algapay_attempt_reservations` (read-only queries for observability)
 *
 * Per-connection sync transactions serialize work via PostgreSQL transaction advisory lock
 * `pg_advisory_xact_lock(hashtextextended('algapay:sync:' || tenant || ':' || connectionId, 0))`.
 */

export interface AlgapayCommandEnqueueInput {
  connectionId: string;
  delegationId?: string | null;
  operation: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  nextAttemptAt?: Date;
  initialStatus?: 'held_for_credit';
}

export interface AlgapayCommandUpdatePatch {
  status?: AlgapayCommandStatus;
  attempt_count?: number;
  next_attempt_at?: Date;
  last_error_code?: string | null;
  completed_at?: Date | null;
  payload?: Record<string, unknown>;
}

export interface AlgapayEventInboxInsert {
  connection_id: string;
  event_id: string;
  sequence: number;
  schema_version: number;
  event_type: string;
  external_reference: string | null;
  request_id: string | null;
  request_revision: number | null;
  occurred_at: Date;
  payload: Record<string, unknown>;
  status: AlgapayEventInboxRow['status'];
  applied_at: Date | null;
}

export type AlgapayAttemptReservationStatus = AlgapayAttemptReservationRow['status'];

export interface AlgapayAttemptReservationInsert {
  connection_id: string;
  delegation_id: string;
  attempt_ref: string;
  revision: number;
  amount_minor: number;
  currency_code: string;
  status?: AlgapayAttemptReservationStatus;
  expires_at: Date;
  resolved_at?: Date | null;
}

export type AlgapayAttemptReservationInsertResult =
  | {
      reservation: AlgapayAttemptReservationRow;
      created: true;
      conflictReason: null;
    }
  | {
      reservation: AlgapayAttemptReservationRow | null;
      created: false;
      conflictReason: 'duplicate_attempt' | 'active_reservation_exists' | 'conflict';
    };

export interface AlgapayAttemptReservationUpdatePatch {
  status: AlgapayAttemptReservationStatus;
  resolved_at?: Date | null;
}

export interface AlgaPayLiveInvoiceState {
  invoice_id: string;
  client_id?: string | null;
  billing_profile_id?: string | null;
  due_date?: Date | string | null;
  status: string | null;
  finalized_at: Date | string | null;
  invoice_type: string | null;
  payment_method?: string | null;
  currency_code: string | null;
  total_amount: number;
  credit_applied: number;
  total_paid: number;
  balance_due: number;
  /** A refund made outside Alga is awaiting finance review. */
  external_refund_hold?: boolean;
}

export interface AlgapayProfileAuthorizationPatch {
  authorization_reference?: string | null;
  method?: AlgapayOnlinePaymentMethod | null;
  masked_label?: string | null;
  consent_status?: AlgapayConsentStatus;
  max_amount_minor?: number | null;
  currency_code?: string | null;
  schedule_timing?: AlgapayScheduleTiming;
  advance_notice_days?: number;
  next_attempt_at?: Date | null;
  authorized_at?: Date | null;
  revoked_at?: Date | null;
  revoked_reason?: string | null;
  revoked_by_user_id?: string | null;
}

const TERMINAL_RESERVATION_STATUSES = new Set<AlgapayAttemptReservationStatus>([
  'resolved',
  'released',
  'expired',
]);

export interface AlgapayDeliveryRecordInsert {
  connection_id: string;
  delegation_id: string;
  communication_key: string;
  communication_kind: AlgapayCommunicationKind;
  owner: 'psa' | 'algapay';
  send_reference: string;
  resend_count?: number;
  status?: string;
  acknowledged_at?: Date | null;
  remote_delivery_id?: string | null;
  provider_message_id?: string | null;
  bounce_reason?: string | null;
  delay_reason?: string | null;
}

export interface AlgapayDeliveryRecordPatch {
  send_reference?: string;
  resend_count?: number;
  status?: string;
  acknowledged_at?: Date | null;
  remote_delivery_id?: string | null;
  provider_message_id?: string | null;
  bounce_reason?: string | null;
  delay_reason?: string | null;
}
export interface AlgaPaySyncReads extends AlgaPayConnectionReads {
  findCommandById(
    tenant: string,
    connectionId: string,
    commandId: string,
  ): Promise<AlgapayCommandOutboxRow | null>;
  findCommandByIdempotencyKey(
    tenant: string,
    connectionId: string,
    idempotencyKey: string,
  ): Promise<AlgapayCommandOutboxRow | null>;
  listCommandsByConnection(
    tenant: string,
    connectionId: string,
    filter?: { statuses?: readonly AlgapayCommandStatus[] },
  ): Promise<AlgapayCommandOutboxRow[]>;
  listCommandsByTenant(tenant: string): Promise<AlgapayCommandOutboxRow[]>;
  listEventIdsInInbox(
    tenant: string,
    connectionId: string,
    eventIds: readonly string[],
    options?: { maxSequence?: number },
  ): Promise<Set<string>>;
  listEventInboxByConnection(
    tenant: string,
    connectionId: string,
    filter?: { status?: AlgapayEventInboxRow['status'] },
  ): Promise<AlgapayEventInboxRow[]>;
  listQuarantinedEventsByTenant(tenant: string): Promise<AlgapayEventInboxRow[]>;
  listDelegationsByTenant(tenant: string): Promise<
    Array<{
      connection_id: string;
      delegation_id: string;
      state: string;
      authority_expires_at: Date | null;
    }>
  >;
  /**
   * Unlocked lookup by remote payment-request ID so callers can resolve `invoice_id`
   * and lock `invoices` (`FOR UPDATE`) before locking `algapay_invoice_delegations`.
   */
  findDelegationByRemoteRequestId(
    tenant: string,
    connectionId: string,
    remoteRequestId: string,
  ): Promise<AlgapayInvoiceDelegationRow | null>;
  listEventCursorsByTenant(
    tenant: string,
  ): Promise<
    Array<{
      connection_id: string;
      cursor: string | null;
      last_sequence: string | number;
      last_polled_at: Date | null;
    }>
  >;
  listActiveAttemptReservationsByTenant(tenant: string): Promise<AlgapayAttemptReservationRow[]>;
  listOpenReconciliationDiscrepanciesByTenant?(
    tenant: string,
  ): Promise<
    Array<{
      connection_id: string;
      discrepancy_id: string;
      conflict_kind: string;
      dedupe_key: string;
    }>
  >;
  findAttemptReservationByAttemptRef(
    tenant: string,
    connectionId: string,
    attemptRef: string,
  ): Promise<AlgapayAttemptReservationRow | null>;
  listActiveAttemptReservationsByDelegation(
    tenant: string,
    connectionId: string,
    delegationId: string,
  ): Promise<AlgapayAttemptReservationRow[]>;
  listActiveAttemptReservationsByConnection(
    tenant: string,
    connectionId: string,
  ): Promise<AlgapayAttemptReservationRow[]>;
  getLiveInvoiceState(tenant: string, invoiceId: string): Promise<AlgaPayLiveInvoiceState | null>;
  resolveExclusiveCollectionOwner(
    tenant: string,
    invoiceId: string,
  ): Promise<InvoiceCollectionOwnerResolution>;
  findDeliveryRecordByCommunication(
    tenant: string,
    connectionId: string,
    delegationId: string,
    communicationKey: string,
  ): Promise<AlgapayDeliveryRecordRow | null>;
  findDeliveryRecordBySendReference(
    tenant: string,
    connectionId: string,
    sendReference: string,
  ): Promise<AlgapayDeliveryRecordRow | null>;
  findDeliveryRecordByProviderMessageId(
    tenant: string,
    providerMessageId: string,
  ): Promise<AlgapayDeliveryRecordRow | null>;
  listDeliveryRecordsByDelegation(
    tenant: string,
    connectionId: string,
    delegationId: string,
  ): Promise<AlgapayDeliveryRecordRow[]>;
  findDefaultBillingProfileId?(
    tenant: string,
    clientId: string,
  ): Promise<string | null>;
  findProfileAuthorizationByProfileId?(
    tenant: string,
    connectionId: string,
    billingProfileId: string,
  ): Promise<AlgapayBillingProfileAuthorizationRow | null>;
  findProfileAuthorizationByCustomerRef?(
    tenant: string,
    connectionId: string,
    customerReference: string,
  ): Promise<AlgapayBillingProfileAuthorizationRow | null>;
  findProfileAuthorizationByReference?(
    tenant: string,
    connectionId: string,
    authorizationReference: string,
  ): Promise<AlgapayBillingProfileAuthorizationRow | null>;
  findActiveInvoiceCapApproval?(
    tenant: string,
    connectionId: string,
    delegationId: string,
    revision: number,
  ): Promise<AlgapayInvoiceCapApprovalRow | null>;
  hasDirectAutopayMandateForProfile?(
    tenant: string,
    billingProfileId: string,
  ): Promise<boolean>;
}

export interface AlgaPaySyncTx extends AlgaPayConnectionTx, Omit<AlgaPaySyncReads, 'latest'> {
  /** Underlying PostgreSQL transaction when backed by Knex (omitted in pure in-memory unit mocks). */
  knexTx?: Knex.Transaction;
  insertCommand(
    tenant: string,
    input: AlgapayCommandEnqueueInput,
  ): Promise<{ command: AlgapayCommandOutboxRow; created: boolean }>;
  claimDueCommands(
    tenant: string,
    connectionId: string,
    options: {
      now: Date;
      limit: number;
      leaseCutoff: Date;
      operations?: readonly string[];
      excludeCommandIds?: readonly string[];
      /**
       * Operations claimed after all others due at the same instant. A read queued with the
       * mutation it reconciles must observe that mutation's remote result.
       */
      lastWhenTiedOperations?: readonly string[];
    },
  ): Promise<AlgapayCommandOutboxRow[]>;
  updateCommand(
    tenant: string,
    connectionId: string,
    commandId: string,
    patch: AlgapayCommandUpdatePatch,
  ): Promise<AlgapayCommandOutboxRow>;
  insertEventInbox(
    tenant: string,
    values: AlgapayEventInboxInsert,
  ): Promise<{ row: AlgapayEventInboxRow | null; inserted: boolean }>;
  updateEventInboxStatus(
    tenant: string,
    connectionId: string,
    eventId: string,
    status: AlgapayEventInboxRow['status'],
    appliedAt: Date | null,
  ): Promise<AlgapayEventInboxRow>;
  insertAttemptReservation(
    tenant: string,
    values: AlgapayAttemptReservationInsert,
  ): Promise<AlgapayAttemptReservationInsertResult>;
  updateAttemptReservationStatus(
    tenant: string,
    connectionId: string,
    reservationId: string,
    patch: AlgapayAttemptReservationUpdatePatch,
  ): Promise<AlgapayAttemptReservationRow>;
  insertDeliveryRecord(
    tenant: string,
    values: AlgapayDeliveryRecordInsert,
  ): Promise<AlgapayDeliveryRecordRow>;
  updateDeliveryRecord(
    tenant: string,
    connectionId: string,
    deliveryId: string,
    patch: AlgapayDeliveryRecordPatch,
  ): Promise<AlgapayDeliveryRecordRow>;
  updateProfileAuthorization?(
    tenant: string,
    connectionId: string,
    billingProfileId: string,
    patch: AlgapayProfileAuthorizationPatch,
  ): Promise<AlgapayBillingProfileAuthorizationRow | null>;
  invalidateInvoiceCapApprovals?(
    tenant: string,
    connectionId: string,
    delegationId: string,
    reason: string,
  ): Promise<number>;
  publishInvoiceDocuments?(tenant: string, invoiceId: string): Promise<number>;
}

export interface CreateKnexAlgaPaySyncStoreOptions {
  /**
   * Optional callback invoked inside a sync transaction to make generated
   * invoice documents visible in the client portal when delivery is acknowledged.
   */
  publishInvoiceDocuments?: (
    trx: Knex.Transaction,
    tenant: string,
    invoiceId: string,
  ) => Promise<number>;
}

export interface AlgaPaySyncStore extends AlgaPayConnectionStore, AlgaPaySyncReads {
  /** Non-transaction root Knex handle for post-commit callbacks when backed by Knex. */
  rootKnex?: Knex;
  /** Serializes sync work for a single `(tenant, connectionId)` inside one DB transaction. */
  connectionTransaction<T>(
    tenant: string,
    connectionId: string,
    fn: (tx: AlgaPaySyncTx) => Promise<T>,
  ): Promise<T>;
}

function syncReadsFor(
  conn: Knex | Knex.Transaction,
  baseReads: AlgaPayConnectionReads,
  lock: boolean,
): AlgaPaySyncReads {
  const maybeLock = <T extends Knex.QueryBuilder>(qb: T): T => (lock ? (qb.forUpdate() as T) : qb);

  return {
    ...baseReads,
    async findCommandById(tenant, connectionId, commandId) {
      const row = await algapayTables(conn, tenant)
        .commandOutbox()
        .where({ connection_id: connectionId, command_id: commandId })
        .first();
      return (row as AlgapayCommandOutboxRow | undefined) ?? null;
    },
    async findCommandByIdempotencyKey(tenant, connectionId, idempotencyKey) {
      const row = await algapayTables(conn, tenant)
        .commandOutbox()
        .where({ connection_id: connectionId, idempotency_key: idempotencyKey })
        .first();
      return (row as AlgapayCommandOutboxRow | undefined) ?? null;
    },
    async listCommandsByConnection(tenant, connectionId, filter) {
      let qb = algapayTables(conn, tenant)
        .commandOutbox()
        .where({ connection_id: connectionId })
        .orderBy('next_attempt_at', 'asc')
        .orderBy('created_at', 'asc');
      if (filter?.statuses && filter.statuses.length > 0) {
        qb = qb.whereIn('status', [...filter.statuses]);
      }
      const rows = await qb;
      return rows as AlgapayCommandOutboxRow[];
    },
    async listCommandsByTenant(tenant) {
      const rows = await algapayTables(conn, tenant)
        .commandOutbox()
        .orderBy('created_at', 'asc');
      return rows as AlgapayCommandOutboxRow[];
    },
    async listEventIdsInInbox(tenant, connectionId, eventIds, options) {
      if (eventIds.length === 0) return new Set<string>();
      let qb = algapayTables(conn, tenant)
        .eventInbox()
        .where({ connection_id: connectionId })
        .whereIn('event_id', [...eventIds]);
      if (options?.maxSequence !== undefined) {
        qb = qb.andWhere('sequence', '<=', options.maxSequence);
      }
      const rows = await qb.select('event_id');
      return new Set((rows as Array<{ event_id: string }>).map((r) => r.event_id));
    },
    async listEventInboxByConnection(tenant, connectionId, filter) {
      let qb = algapayTables(conn, tenant)
        .eventInbox()
        .where({ connection_id: connectionId })
        .orderBy('sequence', 'asc');
      if (filter?.status) {
        qb = qb.where({ status: filter.status });
      }
      const rows = await qb;
      return rows as AlgapayEventInboxRow[];
    },
    async listQuarantinedEventsByTenant(tenant) {
      const rows = await algapayTables(conn, tenant)
        .eventInbox()
        .where({ status: 'quarantined' })
        .orderBy('received_at', 'asc');
      return rows as AlgapayEventInboxRow[];
    },
    async listDelegationsByTenant(tenant) {
      const rows = await algapayTables(conn, tenant)
        .invoiceDelegations()
        .select('connection_id', 'delegation_id', 'state', 'authority_expires_at');
      return rows as Array<{
        connection_id: string;
        delegation_id: string;
        state: string;
        authority_expires_at: Date | null;
      }>;
    },
    async findDelegationByRemoteRequestId(tenant, connectionId, remoteRequestId) {
      // Intentionally unlocked so callers can lock `invoices` before `algapay_invoice_delegations`.
      const row = await algapayTables(conn, tenant)
        .invoiceDelegations()
        .where({ connection_id: connectionId, remote_request_id: remoteRequestId })
        .first();
      return (row as AlgapayInvoiceDelegationRow | undefined) ?? null;
    },
    async listEventCursorsByTenant(tenant) {
      const rows = await algapayTables(conn, tenant)
        .eventCursors()
        .select('connection_id', 'cursor', 'last_sequence', 'last_polled_at');
      return rows as Array<{
        connection_id: string;
        cursor: string | null;
        last_sequence: string | number;
        last_polled_at: Date | null;
      }>;
    },
    async listActiveAttemptReservationsByTenant(tenant) {
      const rows = await algapayTables(conn, tenant)
        .attemptReservations()
        .whereIn('status', ['reserved', 'confirmed'])
        .orderBy('created_at', 'asc');
      return rows as AlgapayAttemptReservationRow[];
    },
    async listOpenReconciliationDiscrepanciesByTenant(tenant) {
      const rows = await algapayTables(conn, tenant)
        .reconciliationDiscrepancies()
        .where({ status: 'open' })
        .select('connection_id', 'discrepancy_id', 'conflict_kind', 'dedupe_key');
      return rows as Array<{
        connection_id: string;
        discrepancy_id: string;
        conflict_kind: string;
        dedupe_key: string;
      }>;
    },
    async findAttemptReservationByAttemptRef(tenant, connectionId, attemptRef) {
      const row = await maybeLock(
        algapayTables(conn, tenant)
          .attemptReservations()
          .where({ connection_id: connectionId, attempt_ref: attemptRef }),
      ).first();
      return (row as AlgapayAttemptReservationRow | undefined) ?? null;
    },
    async listActiveAttemptReservationsByDelegation(tenant, connectionId, delegationId) {
      const rows = await maybeLock(
        algapayTables(conn, tenant)
          .attemptReservations()
          .where({ connection_id: connectionId, delegation_id: delegationId })
          .whereIn('status', ['reserved', 'confirmed'])
          .orderBy('created_at', 'asc')
          .orderBy('reservation_id', 'asc'),
      );
      return rows as AlgapayAttemptReservationRow[];
    },
    async listActiveAttemptReservationsByConnection(tenant, connectionId) {
      const rows = await maybeLock(
        algapayTables(conn, tenant)
          .attemptReservations()
          .where({ connection_id: connectionId })
          .whereIn('status', ['reserved', 'confirmed'])
          .orderBy('created_at', 'asc')
          .orderBy('reservation_id', 'asc'),
      );
      return rows as AlgapayAttemptReservationRow[];
    },
    async getLiveInvoiceState(tenant, invoiceId) {
      const db = tenantDb(conn, tenant);
      const invoiceQuery = db
        .table('invoices')
        .where({ invoice_id: invoiceId })
        .select(
          'invoice_id',
          'client_id',
          'billing_profile_id',
          'due_date',
          'status',
          'finalized_at',
          'invoice_type',
          'payment_method',
          'currency_code',
          'total_amount',
          'credit_applied',
        );
      const invoice = (await maybeLock(invoiceQuery).first()) as
        | {
            invoice_id: string;
            client_id?: string | null;
            billing_profile_id?: string | null;
            due_date?: Date | string | null;
            status: string | null;
            finalized_at: Date | string | null;
            invoice_type: string | null;
            payment_method: string | null;
            currency_code: string | null;
            total_amount: string | number | null;
            credit_applied: string | number | null;
          }
        | undefined;
      if (!invoice) return null;

      let effectiveBillingProfileId = invoice.billing_profile_id ?? null;
      if (!effectiveBillingProfileId && invoice.client_id) {
        const def = (await db
          .table('client_billing_profiles')
          .where({ client_id: invoice.client_id, is_default: true })
          .first('billing_profile_id')) as { billing_profile_id?: string | null } | undefined;
        effectiveBillingProfileId = def?.billing_profile_id ?? null;
      }

      const paymentSumRow = (await db
        .table('invoice_payments')
        .where({ invoice_id: invoiceId })
        .sum('amount as total')
        .first()) as { total?: string | number | null } | undefined;

      const totalAmount = Number(invoice.total_amount);
      const creditApplied = Number(invoice.credit_applied ?? 0);
      const totalPaid = Number(paymentSumRow?.total);
      if (invoice.total_amount == null || !paymentSumRow ||
          ![totalAmount, creditApplied, totalPaid].every(Number.isSafeInteger)) return null;
      const balanceDue = computeBalanceDue({
        totalAmount,
        creditApplied,
        totalPaid,
      });

      return {
        invoice_id: invoice.invoice_id,
        client_id: invoice.client_id ?? null,
        billing_profile_id: effectiveBillingProfileId,
        due_date: invoice.due_date ?? null,
        status: invoice.status ?? null,
        finalized_at: invoice.finalized_at ?? null,
        invoice_type: invoice.invoice_type ?? null,
        payment_method: invoice.payment_method ?? null,
        currency_code: invoice.currency_code ?? null,
        total_amount: totalAmount,
        credit_applied: creditApplied,
        total_paid: totalPaid,
        balance_due: balanceDue,
        external_refund_hold: await hasAlgaPayExternalRefundHold(conn, tenant, invoiceId),
      };
    },
    async resolveExclusiveCollectionOwner(tenant, invoiceId) {
      return resolveInvoiceCollectionOwner({
        tenantId: tenant,
        invoiceId,
        purpose: 'autopay',
        knex: conn,
        failClosedOnDirectLookupError: true,
      });
    },
    async findDeliveryRecordByCommunication(tenant, connectionId, delegationId, communicationKey) {
      const row = await algapayTables(conn, tenant)
        .deliveryRecords()
        .where({
          connection_id: connectionId,
          delegation_id: delegationId,
          communication_key: communicationKey,
        })
        .first();
      return (row as AlgapayDeliveryRecordRow | undefined) ?? null;
    },
    async findDeliveryRecordBySendReference(tenant, connectionId, sendReference) {
      const row = await algapayTables(conn, tenant)
        .deliveryRecords()
        .where({
          connection_id: connectionId,
          send_reference: sendReference,
        })
        .first();
      return (row as AlgapayDeliveryRecordRow | undefined) ?? null;
    },
    async findDeliveryRecordByProviderMessageId(tenant, providerMessageId) {
      const row = await algapayTables(conn, tenant)
        .deliveryRecords()
        .where({ provider_message_id: providerMessageId })
        .orderBy('updated_at', 'desc')
        .first();
      return (row as AlgapayDeliveryRecordRow | undefined) ?? null;
    },
    async listDeliveryRecordsByDelegation(tenant, connectionId, delegationId) {
      const rows = await algapayTables(conn, tenant)
        .deliveryRecords()
        .where({
          connection_id: connectionId,
          delegation_id: delegationId,
        })
        .orderBy('created_at', 'asc');
      return rows as AlgapayDeliveryRecordRow[];
    },
    async findDefaultBillingProfileId(tenant, clientId) {
      const def = (await tenantDb(conn, tenant)
        .table('client_billing_profiles')
        .where({ client_id: clientId, is_default: true })
        .first('billing_profile_id')) as { billing_profile_id?: string | null } | undefined;
      return def?.billing_profile_id ?? null;
    },
    async findProfileAuthorizationByProfileId(tenant, connectionId, billingProfileId) {
      const row = await maybeLock(
        algapayTables(conn, tenant)
          .billingProfileAuthorizations()
          .where({ connection_id: connectionId, billing_profile_id: billingProfileId }),
      ).first();
      return (row as AlgapayBillingProfileAuthorizationRow | undefined) ?? null;
    },
    async findProfileAuthorizationByCustomerRef(tenant, connectionId, customerReference) {
      const row = await maybeLock(
        algapayTables(conn, tenant)
          .billingProfileAuthorizations()
          .where({ connection_id: connectionId, customer_reference: customerReference }),
      ).first();
      return (row as AlgapayBillingProfileAuthorizationRow | undefined) ?? null;
    },
    async findProfileAuthorizationByReference(tenant, connectionId, authorizationReference) {
      const row = await maybeLock(
        algapayTables(conn, tenant)
          .billingProfileAuthorizations()
          .where({ connection_id: connectionId, authorization_reference: authorizationReference }),
      ).first();
      return (row as AlgapayBillingProfileAuthorizationRow | undefined) ?? null;
    },
    async findActiveInvoiceCapApproval(tenant, connectionId, delegationId, revision) {
      const row = await algapayTables(conn, tenant)
        .invoiceCapApprovals()
        .where({
          connection_id: connectionId,
          delegation_id: delegationId,
          approved_revision: revision,
          status: 'active',
        })
        .first();
      return (row as AlgapayInvoiceCapApprovalRow | undefined) ?? null;
    },
    async hasDirectAutopayMandateForProfile(tenant, billingProfileId) {
      if (typeof conn.raw === 'function') {
        const reg = await conn.raw<{ rows?: Array<{ exists?: boolean }> }>(
          "SELECT to_regclass('public.billing_profile_autopay') IS NOT NULL AS exists",
        );
        if (!reg?.rows?.[0]?.exists) return false;
      }
      const row = await tenantDb(conn, tenant)
        .table('billing_profile_autopay')
        .where({ billing_profile_id: billingProfileId, is_enabled: true })
        .first('billing_profile_id');
      return Boolean(row);
    },
  };
}

function buildSyncTx(
  trx: Knex.Transaction,
  baseTx: AlgaPayConnectionTx,
  now: () => Date,
  options?: CreateKnexAlgaPaySyncStoreOptions,
): AlgaPaySyncTx {
  const reads = syncReadsFor(trx, { ...baseTx, latest: baseTx.findLatest }, true);

  return {
    ...baseTx,
    knexTx: trx,
    findCommandById: reads.findCommandById,
    findCommandByIdempotencyKey: reads.findCommandByIdempotencyKey,
    listCommandsByConnection: reads.listCommandsByConnection,
    listCommandsByTenant: reads.listCommandsByTenant,
    listEventIdsInInbox: reads.listEventIdsInInbox,
    listEventInboxByConnection: reads.listEventInboxByConnection,
    listQuarantinedEventsByTenant: reads.listQuarantinedEventsByTenant,
    listDelegationsByTenant: reads.listDelegationsByTenant,
    findDelegationByRemoteRequestId: reads.findDelegationByRemoteRequestId,
    listEventCursorsByTenant: reads.listEventCursorsByTenant,
    listActiveAttemptReservationsByTenant: reads.listActiveAttemptReservationsByTenant,
    listOpenReconciliationDiscrepanciesByTenant: reads.listOpenReconciliationDiscrepanciesByTenant,
    findAttemptReservationByAttemptRef: reads.findAttemptReservationByAttemptRef,
    listActiveAttemptReservationsByDelegation: reads.listActiveAttemptReservationsByDelegation,
    listActiveAttemptReservationsByConnection: reads.listActiveAttemptReservationsByConnection,
    getLiveInvoiceState: reads.getLiveInvoiceState,
    resolveExclusiveCollectionOwner: reads.resolveExclusiveCollectionOwner,
    findDeliveryRecordByCommunication: reads.findDeliveryRecordByCommunication,
    findDeliveryRecordBySendReference: reads.findDeliveryRecordBySendReference,
    findDeliveryRecordByProviderMessageId: reads.findDeliveryRecordByProviderMessageId,
    listDeliveryRecordsByDelegation: reads.listDeliveryRecordsByDelegation,
    findDefaultBillingProfileId: reads.findDefaultBillingProfileId,
    findProfileAuthorizationByProfileId: reads.findProfileAuthorizationByProfileId,
    findProfileAuthorizationByCustomerRef: reads.findProfileAuthorizationByCustomerRef,
    findProfileAuthorizationByReference: reads.findProfileAuthorizationByReference,
    findActiveInvoiceCapApproval: reads.findActiveInvoiceCapApproval,
    hasDirectAutopayMandateForProfile: reads.hasDirectAutopayMandateForProfile,

    async insertCommand(tenant, input) {
      const existing = await reads.findCommandByIdempotencyKey(
        tenant,
        input.connectionId,
        input.idempotencyKey,
      );
      if (existing) {
        if (existing.operation !== input.operation) {
          throw new Error(
            `Idempotency key "${input.idempotencyKey}" is already registered for operation "${existing.operation}", cannot reuse for "${input.operation}".`,
          );
        }
        return { command: existing, created: false };
      }

      const timestamp = now();
      const [row] = await algapayTables(trx, tenant)
        .commandOutbox()
        .insert({
          tenant,
          connection_id: input.connectionId,
          delegation_id: input.delegationId ?? null,
          operation: input.operation,
          idempotency_key: input.idempotencyKey,
          payload: JSON.stringify(input.payload),
          status: input.initialStatus ?? 'pending',
          attempt_count: 0,
          next_attempt_at: input.nextAttemptAt ?? timestamp,
          created_at: timestamp,
          updated_at: timestamp,
        } as never)
        .onConflict(['tenant', 'connection_id', 'idempotency_key'])
        .ignore()
        .returning('*');

      if (row) {
        return { command: row as AlgapayCommandOutboxRow, created: true };
      }

      const raced = await reads.findCommandByIdempotencyKey(
        tenant,
        input.connectionId,
        input.idempotencyKey,
      );
      if (!raced) {
        throw new Error(`Failed to persist or retrieve outbox command for key "${input.idempotencyKey}".`);
      }
      if (raced.operation !== input.operation) {
        throw new Error(
          `Idempotency key "${input.idempotencyKey}" is already registered for operation "${raced.operation}", cannot reuse for "${input.operation}".`,
        );
      }
      return { command: raced, created: false };
    },

    async claimDueCommands(tenant, connectionId, options) {
      if (options.limit <= 0) return [];
      if (options.operations && options.operations.length === 0) return [];

      let query = algapayTables(trx, tenant)
        .commandOutbox()
        .where({ connection_id: connectionId });

      if (options.operations) {
        query = query.whereIn('operation', [...options.operations]);
      }
      if (options.excludeCommandIds && options.excludeCommandIds.length > 0) {
        query = query.whereNotIn('command_id', [...options.excludeCommandIds]);
      }

      query.andWhere(function whereDueOrExpiredLease() {
        this.where(function whereDuePending() {
          this.where('status', 'pending').andWhere('next_attempt_at', '<=', options.now);
        }).orWhere(function whereStaleInFlight() {
          this.where('status', 'in_flight').andWhere('updated_at', '<=', options.leaseCutoff);
        });
      });
      // The connection lock serializes claims with evidence ingestion. A paid
      // entitlement can still have an acknowledged command with local work.
      const contradictoryPayout = trx('algapay_adjustment_attempts as successor')
        .join('algapay_adjustment_attempts as paid', function () {
          this.on('paid.tenant', '=', 'successor.tenant')
            .andOn('paid.adjustment_id', '=', 'successor.adjustment_id')
            .andOn('paid.leg_id', '=', 'successor.leg_id')
            .andOn('paid.connection_id', '=', 'successor.connection_id');
        })
        .where({ 'successor.tenant': tenant, 'successor.connection_id': connectionId })
        .whereRaw('?? = ??', ['successor.command_id', 'algapay_command_outbox.command_id'])
        .whereRaw("paid.outcome_evidence->'contradictory_success' IS NOT NULL")
        .select(trx.raw('1'));
      if (!options.operations || options.operations.includes(ALGAPAY_OPERATION_REFUND_CREATE)) {
        const acknowledged = await query.clone().where('operation', ALGAPAY_OPERATION_REFUND_CREATE)
          .whereRaw("payload->>'remote_refund_id' IS NOT NULL")
          .whereExists(contradictoryPayout);
        const replayable: string[] = [];
        for (const command of acknowledged) {
          const attempt = await algapayAdjustmentTables(trx, tenant).attempts().findOne({
            connection_id: connectionId, command_id: command.command_id,
          });
          if (attempt && await readRefundAcknowledgment(trx, tenant, command, attempt)) {
            replayable.push(command.command_id);
          }
        }
        query.andWhere(eligible => eligible.whereNot('operation', ALGAPAY_OPERATION_REFUND_CREATE)
          .orWhereNotExists(contradictoryPayout).orWhereIn('command_id', replayable));
      }

      const lastWhenTied = options.lastWhenTiedOperations ?? [];
      const dueRows = (await query
        .orderBy('next_attempt_at', 'asc')
        // `created_at` has millisecond precision and `command_id` is random, so neither can order
        // two commands queued together.
        .modify((qb) => {
          if (lastWhenTied.length > 0) {
            qb.orderByRaw(
              `CASE WHEN operation IN (${lastWhenTied.map(() => '?').join(', ')}) THEN 1 ELSE 0 END`,
              [...lastWhenTied],
            );
          }
        })
        .orderBy('created_at', 'asc')
        .orderBy('command_id', 'asc')
        .limit(options.limit)
        .forUpdate()) as AlgapayCommandOutboxRow[];

      if (dueRows.length === 0) return [];

      const ids = dueRows.map((r) => r.command_id);
      const claimed = (await algapayTables(trx, tenant)
        .commandOutbox()
        .where({ connection_id: connectionId })
        .whereIn('command_id', ids)
        .update({
          status: 'in_flight',
          updated_at: options.now,
        } as never)
        .returning('*')) as AlgapayCommandOutboxRow[];

      // Preserve deterministic dispatch order.
      const byId = new Map(claimed.map((r) => [r.command_id, r]));
      return ids.flatMap((id) => {
        const row = byId.get(id);
        return row ? [row] : [];
      });
    },

    async updateCommand(tenant, connectionId, commandId, patch) {
      const updatePayload: Record<string, unknown> = {
        updated_at: now(),
      };
      if (patch.status !== undefined) updatePayload.status = patch.status;
      if (patch.attempt_count !== undefined) updatePayload.attempt_count = patch.attempt_count;
      if (patch.next_attempt_at !== undefined) updatePayload.next_attempt_at = patch.next_attempt_at;
      if (patch.last_error_code !== undefined) updatePayload.last_error_code = patch.last_error_code;
      if (patch.completed_at !== undefined) updatePayload.completed_at = patch.completed_at;
      if (patch.payload !== undefined) updatePayload.payload = JSON.stringify(patch.payload);

      const command = () => algapayTables(trx, tenant).commandOutbox()
        .where({ connection_id: connectionId, command_id: commandId });
      // A stale dispatch lease must not put a retired refund back in the queue.
      const [row] = await command().whereRaw('last_error_code IS DISTINCT FROM ?', [REFUND_ENTITLEMENT_ALREADY_PAID])
        .update(updatePayload as never).returning('*');
      if (row) return row as AlgapayCommandOutboxRow;
      const retired = await command().where({ last_error_code: REFUND_ENTITLEMENT_ALREADY_PAID }).first();
      if (retired) return retired;
      throw new Error(`AlgaPay outbox command ${commandId} not found for connection ${connectionId}.`);
    },

    async insertEventInbox(tenant, values) {
      const timestamp = now();
      const [row] = await algapayTables(trx, tenant)
        .eventInbox()
        .insert({
          tenant,
          connection_id: values.connection_id,
          event_id: values.event_id,
          sequence: values.sequence,
          schema_version: values.schema_version,
          event_type: values.event_type,
          external_reference: values.external_reference,
          request_id: values.request_id,
          request_revision: values.request_revision,
          occurred_at: values.occurred_at,
          payload: JSON.stringify(values.payload),
          status: values.status,
          received_at: timestamp,
          applied_at: values.applied_at,
        } as never)
        .onConflict(['tenant', 'connection_id', 'event_id'])
        .ignore()
        .returning('*');

      if (!row) {
        return { row: null, inserted: false };
      }
      return { row: row as AlgapayEventInboxRow, inserted: true };
    },

    async updateEventInboxStatus(tenant, connectionId, eventId, status, appliedAt) {
      const [row] = await algapayTables(trx, tenant)
        .eventInbox()
        .where({ connection_id: connectionId, event_id: eventId })
        .update({
          status,
          applied_at: appliedAt,
        } as never)
        .returning('*');
      if (!row) {
        throw new Error(`AlgaPay event inbox row ${eventId} not found for connection ${connectionId}.`);
      }
      return row as AlgapayEventInboxRow;
    },

    async insertAttemptReservation(tenant, values) {
      const timestamp = now();
      const targetStatus = values.status ?? 'reserved';
      const resolvedAt =
        values.resolved_at !== undefined
          ? values.resolved_at
          : TERMINAL_RESERVATION_STATUSES.has(targetStatus)
            ? timestamp
            : null;

      // Catch conflicts on BOTH `(tenant, connection_id, attempt_ref)` and the active
      // partial unique index `(tenant, connection_id, delegation_id) WHERE status IN ('reserved', 'confirmed')`
      // without aborting the surrounding PostgreSQL transaction.
      const [row] = await algapayTables(trx, tenant)
        .attemptReservations()
        .insert({
          tenant,
          connection_id: values.connection_id,
          delegation_id: values.delegation_id,
          attempt_ref: values.attempt_ref,
          revision: values.revision,
          amount_minor: values.amount_minor,
          currency_code: values.currency_code.toUpperCase(),
          status: targetStatus,
          expires_at: values.expires_at,
          resolved_at: resolvedAt,
          created_at: timestamp,
          updated_at: timestamp,
        } as never)
        .onConflict()
        .ignore()
        .returning('*');

      if (row) {
        return {
          reservation: row as AlgapayAttemptReservationRow,
          created: true,
          conflictReason: null,
        };
      }

      const duplicate = await reads.findAttemptReservationByAttemptRef(
        tenant,
        values.connection_id,
        values.attempt_ref,
      );
      if (duplicate) {
        return {
          reservation: duplicate,
          created: false,
          conflictReason: 'duplicate_attempt',
        };
      }

      const active = await reads.listActiveAttemptReservationsByDelegation(
        tenant,
        values.connection_id,
        values.delegation_id,
      );
      if (active.length > 0) {
        return {
          reservation: active[0],
          created: false,
          conflictReason: 'active_reservation_exists',
        };
      }

      return {
        reservation: null,
        created: false,
        conflictReason: 'conflict',
      };
    },

    async updateAttemptReservationStatus(tenant, connectionId, reservationId, patch) {
      const timestamp = now();
      const updatePayload: Record<string, unknown> = {
        status: patch.status,
        updated_at: timestamp,
      };
      if (patch.resolved_at !== undefined) {
        updatePayload.resolved_at = patch.resolved_at;
      } else if (TERMINAL_RESERVATION_STATUSES.has(patch.status)) {
        updatePayload.resolved_at = timestamp;
      }

      const [row] = await algapayTables(trx, tenant)
        .attemptReservations()
        .where({ connection_id: connectionId, reservation_id: reservationId })
        .update(updatePayload as never)
        .returning('*');
      if (!row) {
        throw new Error(
          `AlgaPay attempt reservation ${reservationId} not found for connection ${connectionId}.`,
        );
      }
      return row as AlgapayAttemptReservationRow;
    },

    async insertDeliveryRecord(tenant, values) {
      const timestamp = now();
      const [row] = await algapayTables(trx, tenant)
        .deliveryRecords()
        .insert({
          tenant,
          connection_id: values.connection_id,
          delegation_id: values.delegation_id,
          communication_key: values.communication_key,
          communication_kind: values.communication_kind,
          owner: values.owner,
          send_reference: values.send_reference,
          resend_count: values.resend_count ?? 0,
          status: values.status ?? 'pending',
          acknowledged_at: values.acknowledged_at ?? null,
          remote_delivery_id: values.remote_delivery_id ?? null,
          provider_message_id: values.provider_message_id ?? null,
          bounce_reason: values.bounce_reason ?? null,
          delay_reason: values.delay_reason ?? null,
          created_at: timestamp,
          updated_at: timestamp,
        } as never)
        .returning('*');
      return row as AlgapayDeliveryRecordRow;
    },

    async updateDeliveryRecord(tenant, connectionId, deliveryId, patch) {
      const updatePayload: Record<string, unknown> = {
        updated_at: now(),
      };
      if (patch.send_reference !== undefined) updatePayload.send_reference = patch.send_reference;
      if (patch.resend_count !== undefined) updatePayload.resend_count = patch.resend_count;
      if (patch.status !== undefined) updatePayload.status = patch.status;
      if (patch.acknowledged_at !== undefined) updatePayload.acknowledged_at = patch.acknowledged_at;
      if (patch.remote_delivery_id !== undefined) updatePayload.remote_delivery_id = patch.remote_delivery_id;
      if (patch.provider_message_id !== undefined) updatePayload.provider_message_id = patch.provider_message_id;
      if (patch.bounce_reason !== undefined) updatePayload.bounce_reason = patch.bounce_reason;
      if (patch.delay_reason !== undefined) updatePayload.delay_reason = patch.delay_reason;

      const [row] = await algapayTables(trx, tenant)
        .deliveryRecords()
        .where({ connection_id: connectionId, delivery_id: deliveryId })
        .update(updatePayload as never)
        .returning('*');
      if (!row) {
        throw new Error(`AlgaPay delivery record ${deliveryId} not found for connection ${connectionId}.`);
      }
      return row as AlgapayDeliveryRecordRow;
    },

    async updateProfileAuthorization(tenant, connectionId, billingProfileId, patch) {
      const updatePayload: Record<string, unknown> = {
        updated_at: now(),
      };
      if (patch.authorization_reference !== undefined) {
        updatePayload.authorization_reference = patch.authorization_reference;
      }
      if (patch.method !== undefined) updatePayload.method = patch.method;
      if (patch.masked_label !== undefined) updatePayload.masked_label = patch.masked_label;
      if (patch.consent_status !== undefined) updatePayload.consent_status = patch.consent_status;
      if (patch.max_amount_minor !== undefined) updatePayload.max_amount_minor = patch.max_amount_minor;
      if (patch.currency_code !== undefined) updatePayload.currency_code = patch.currency_code;
      if (patch.schedule_timing !== undefined) updatePayload.schedule_timing = patch.schedule_timing;
      if (patch.advance_notice_days !== undefined) {
        updatePayload.advance_notice_days = patch.advance_notice_days;
      }
      if (patch.next_attempt_at !== undefined) updatePayload.next_attempt_at = patch.next_attempt_at;
      if (patch.authorized_at !== undefined) updatePayload.authorized_at = patch.authorized_at;
      if (patch.revoked_at !== undefined) updatePayload.revoked_at = patch.revoked_at;
      if (patch.revoked_reason !== undefined) updatePayload.revoked_reason = patch.revoked_reason;
      if (patch.revoked_by_user_id !== undefined) {
        updatePayload.revoked_by_user_id = patch.revoked_by_user_id;
      }

      const [row] = await algapayTables(trx, tenant)
        .billingProfileAuthorizations()
        .where({ connection_id: connectionId, billing_profile_id: billingProfileId })
        .update(updatePayload as never)
        .returning('*');
      return (row as AlgapayBillingProfileAuthorizationRow | undefined) ?? null;
    },

    async invalidateInvoiceCapApprovals(tenant, connectionId, delegationId, reason) {
      const timestamp = now();
      const updated = await algapayTables(trx, tenant)
        .invoiceCapApprovals()
        .where({
          connection_id: connectionId,
          delegation_id: delegationId,
          status: 'active',
        })
        .update({
          status: 'invalidated',
          invalidated_at: timestamp,
          invalidation_reason: reason,
          updated_at: timestamp,
        } as never);
      return Number(updated ?? 0);
    },

    ...(options?.publishInvoiceDocuments
      ? {
          publishInvoiceDocuments(tenant: string, invoiceId: string) {
            return options.publishInvoiceDocuments!(trx, tenant, invoiceId);
          },
        }
      : {}),
  };
}

/**
 * Wraps an existing `Knex.Transaction` into an `AlgaPaySyncTx` without spawning a nested
 * transaction. Used by callers (such as S7 invoice finalization) that need to atomically
 * pin a delegation and enqueue its outbox command inside their own DB transaction.
 */
export function createKnexAlgaPaySyncTx(
  trx: Knex.Transaction,
  now: () => Date = () => new Date(),
  options?: CreateKnexAlgaPaySyncStoreOptions,
): AlgaPaySyncTx {
  const baseTx: AlgaPayConnectionTx = {
    findLatest: (t) =>
      algapayTables(trx, t)
        .connections()
        .orderBy('created_at', 'desc')
        .orderBy('connection_id', 'desc')
        .forUpdate()
        .first()
        .then((r) => (r as never) ?? null),
    findById: (t, id) =>
      algapayTables(trx, t)
        .connections()
        .where({ connection_id: id })
        .forUpdate()
        .first()
        .then((r) => (r as never) ?? null),
    listConnections: (t) =>
      algapayTables(trx, t)
        .connections()
        .orderBy('created_at', 'desc')
        .orderBy('connection_id', 'desc')
        .forUpdate() as never,
    listMappings: (t, filter) => {
      let qb = algapayTables(trx, t)
        .merchantMappings()
        .orderBy('created_at', 'asc')
        .orderBy('mapping_id', 'asc');
      if (filter?.connectionId) qb = qb.where({ connection_id: filter.connectionId });
      if (filter?.status) qb = qb.where({ status: filter.status });
      return qb.forUpdate() as never;
    },
    findMappingById: (t, id) =>
      algapayTables(trx, t)
        .merchantMappings()
        .where({ mapping_id: id })
        .forUpdate()
        .first()
        .then((r) => (r as never) ?? null),
    findMappingByMerchant: (t, cid, mref, prov) =>
      algapayTables(trx, t)
        .merchantMappings()
        .where({ connection_id: cid, merchant_ref: mref, provider: prov })
        .forUpdate()
        .first()
        .then((r) => (r as never) ?? null),
    findDefaultMapping: (t) =>
      algapayTables(trx, t)
        .merchantMappings()
        .where({ is_default: true, status: 'active' })
        .forUpdate()
        .first()
        .then((r) => (r as never) ?? null),
    findDelegationById: (t, id) =>
      algapayTables(trx, t)
        .invoiceDelegations()
        .where({ delegation_id: id })
        .forUpdate()
        .first()
        .then((r) => (r as never) ?? null),
    findDelegationByInvoiceId: (t, invoiceId) =>
      algapayTables(trx, t)
        .invoiceDelegations()
        .where({ invoice_id: invoiceId })
        .forUpdate()
        .first()
        .then((r) => (r as never) ?? null),
    listDelegationsByConnection: (t, cid) =>
      algapayTables(trx, t)
        .invoiceDelegations()
        .where({ connection_id: cid })
        .orderBy('created_at', 'asc')
        .orderBy('delegation_id', 'asc')
        .forUpdate() as never,
    findEventCursor: (t, cid) =>
      algapayTables(trx, t)
        .eventCursors()
        .where({ connection_id: cid })
        .forUpdate()
        .first()
        .then((r) => (r as never) ?? null),
    async insert(t, values) {
      const [row] = await algapayTables(trx, t)
        .connections()
        .insert({ ...values, tenant: t } as never)
        .returning('*');
      return row as never;
    },
    async update(t, cid, patch) {
      const [row] = await algapayTables(trx, t)
        .connections()
        .where({ connection_id: cid })
        .update({ ...patch, updated_at: now() } as never)
        .returning('*');
      return row as never;
    },
    async insertMapping(t, values) {
      const [row] = await algapayTables(trx, t)
        .merchantMappings()
        .insert({ ...values, tenant: t } as never)
        .returning('*');
      return row as never;
    },
    async updateMapping(t, cid, mid, patch) {
      const [row] = await algapayTables(trx, t)
        .merchantMappings()
        .where({ connection_id: cid, mapping_id: mid })
        .update({ ...patch, updated_at: now() } as never)
        .returning('*');
      return row as never;
    },
    async clearDefaultMappings(t, exceptMappingId) {
      let qb = algapayTables(trx, t).merchantMappings().where({ is_default: true });
      if (exceptMappingId) qb = qb.whereNot('mapping_id', exceptMappingId);
      await qb.update({ is_default: false, updated_at: now() } as never);
    },
    async updateMappingsByConnection(t, cid, patch) {
      const rows = await algapayTables(trx, t)
        .merchantMappings()
        .where({ connection_id: cid })
        .update({ ...patch, updated_at: now() } as never)
        .returning('*');
      return rows as never;
    },
    async insertDelegation(t, values) {
      const insertValues: Record<string, unknown> = { ...values, tenant: t };
      if ('coordination_state' in values) {
        insertValues.coordination_state =
          values.coordination_state == null ? null : JSON.stringify(values.coordination_state);
      }
      const [row] = await algapayTables(trx, t)
        .invoiceDelegations()
        .insert(insertValues as never)
        .returning('*');
      return row as never;
    },
    async updateDelegationReconciliation(t, cid, did, patch) {
      const delegationQuery = () => algapayTables(trx, t).invoiceDelegations()
        .where({ connection_id: cid, delegation_id: did });
      const current = await delegationQuery().forUpdate().first();
      if (!current) throw new Error('AlgaPay delegation disappeared during reconciliation.');
      const previous = current.coordination_state;
      const replacement = patch.repaymentReplacement;
      const externalRefundReplacement = patch.externalRefundReplacement;
      if (replacement && externalRefundReplacement) return current;
      const validReplacementTarget = Boolean(
        patch.remote_request_id &&
        patch.remote_request_id !== current.remote_request_id &&
        !previous?.repayment_retired_request_ids?.includes(patch.remote_request_id) &&
        patch.revision !== undefined &&
        patch.revision > current.revision,
      );
      const repaymentRotating = Boolean(
        replacement &&
        previous?.repayment_hold_adjustment_id === replacement.adjustmentId &&
        current.remote_request_id === replacement.previousRequestId &&
        validReplacementTarget,
      );
      const externalRefundRotating = Boolean(
        externalRefundReplacement &&
        !previous?.repayment_hold_adjustment_id &&
        current.remote_request_id === externalRefundReplacement.previousRequestId &&
        validReplacementTarget,
      );
      if ((replacement && !repaymentRotating) || (externalRefundReplacement && !externalRefundRotating)) {
        return current;
      }
      const rotating = repaymentRotating || externalRefundRotating;
      if (!rotating && patch.remote_request_id && previous?.repayment_retired_request_ids?.includes(patch.remote_request_id)) return current;
      if (patch.revision != null && patch.revision < current.revision) return current;
      const incomingVersion = Number(patch.coordination_state?.pending_local_change_version ?? 0);
      const currentVersion = Number(current.coordination_state?.pending_local_change_version ?? 0);
      if (patch.coordination_state && incomingVersion < currentVersion) {
        const terminalConflict = ['withdrawn', 'paid'].includes(patch.state ?? '') &&
          Number(current.pending_amount_minor) > 0;
        patch = {
          ...patch,
          hosted_url: null,
          pending_amount_minor: current.pending_amount_minor,
          coordination_state: {
            ...current.coordination_state,
            ...(terminalConflict ? {
              pending_action: 'reconciliation_required',
              reconciliation_required: true,
              blocked_reason: 'terminal_request_with_local_balance',
            } : {}),
          },
        };
      }
      const hold = !rotating && previous?.repayment_hold_adjustment_id;
      if (hold && 'remote_request_id' in patch && patch.remote_request_id !== current.remote_request_id) {
        // A delayed command response cannot redirect a held invoice to another request.
        patch = {
          hosted_url: null,
          coordination_state: {
            ...current.coordination_state,
            reconciliation_required: true,
            blocked_reason: 'repayment_request_identity_mismatch',
          },
        };
      }
      if (hold && 'coordination_state' in patch && !patch.coordination_state?.repayment_hold_adjustment_id) {
        patch.coordination_state = {
          ...patch.coordination_state,
          repayment_hold_adjustment_id: hold,
          repayment_remote_status: current.coordination_state?.repayment_remote_status,
        };
      }
      if (!rotating && previous?.repayment_manual_request_revision && 'coordination_state' in patch &&
          !patch.coordination_state?.repayment_manual_request_revision) {
        patch.coordination_state = {
          ...patch.coordination_state,
          repayment_manual_request_revision: previous.repayment_manual_request_revision,
          repayment_retired_request_ids: previous.repayment_retired_request_ids,
          repayment_release_command_id: previous.repayment_release_command_id,
          repayment_outstanding_minor: previous.repayment_outstanding_minor,
          ...(previous.external_refund_resume_command_id
            ? { external_refund_resume_command_id: previous.external_refund_resume_command_id }
            : {}),
        };
      }
      const safePatch: Record<string, unknown> = { updated_at: now() };
      if (hold || patch.coordination_state?.repayment_hold_adjustment_id) patch.hosted_url = null;
      if ('remote_request_id' in patch) safePatch.remote_request_id = patch.remote_request_id;
      if ('hosted_url' in patch) safePatch.hosted_url = patch.hosted_url;
      if ('revision' in patch) safePatch.revision = patch.revision;
      if ('state' in patch) safePatch.state = patch.state;
      if ('authority_expires_at' in patch) safePatch.authority_expires_at = patch.authority_expires_at;
      if ('writer_generation' in patch) safePatch.writer_generation = patch.writer_generation;
      if ('effective_amount_minor' in patch) safePatch.effective_amount_minor = patch.effective_amount_minor;
      if ('pending_amount_minor' in patch) safePatch.pending_amount_minor = patch.pending_amount_minor;
      if ('coordination_state' in patch) {
        safePatch.coordination_state =
          patch.coordination_state == null ? null : JSON.stringify(patch.coordination_state);
      }
      const [row] = await delegationQuery().update(safePatch as never)
        .returning('*');
      return row as never;
    },
    async upsertEventCursor(t, cid, values) {
      const timestamp = now();
      const [row] = await algapayTables(trx, t)
        .eventCursors()
        .insert({
          tenant: t,
          connection_id: cid,
          cursor: values.cursor,
          last_sequence: values.last_sequence,
          last_polled_at: values.last_polled_at ?? timestamp,
          updated_at: timestamp,
        } as never)
        .onConflict(['tenant', 'connection_id'])
        .merge({
          cursor: values.cursor,
          last_sequence: values.last_sequence,
          last_polled_at: values.last_polled_at ?? timestamp,
          updated_at: timestamp,
        } as never)
        .returning('*');
      return row as never;
    },
  };
  return buildSyncTx(trx, baseTx, now, options);
}

export async function lockAlgaPayConnectionSync(trx: Knex.Transaction, tenant: string, connectionId: string) {
  await trx.raw('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
    `algapay:sync:${tenant}:${connectionId}`,
  ]);
}

export function createKnexAlgaPaySyncStore(
  knex: Knex | Knex.Transaction,
  now: () => Date = () => new Date(),
  options?: CreateKnexAlgaPaySyncStoreOptions,
): AlgaPaySyncStore {
  const baseStore = createKnexAlgaPayConnectionStore(knex, now);
  const reads = syncReadsFor(knex, baseStore, false);
  const rootKnex = (knex as { isTransaction?: boolean }).isTransaction ? undefined : (knex as Knex);

  return {
    ...baseStore,
    ...reads,
    rootKnex,
    async connectionTransaction(tenant, connectionId, fn) {
      return knex.transaction(async (trx) => {
        await lockAlgaPayConnectionSync(trx, tenant, connectionId);
        return fn(createKnexAlgaPaySyncTx(trx, now, options));
      });
    },
  };
}
