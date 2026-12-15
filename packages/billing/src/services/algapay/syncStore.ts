import type { Knex } from 'knex';
import {
  algapayTables,
  type AlgapayAttemptReservationRow,
  type AlgapayCommandOutboxRow,
  type AlgapayCommandStatus,
  type AlgapayCommunicationKind,
  type AlgapayDeliveryRecordRow,
  type AlgapayEventInboxRow,
} from '@alga-psa/db';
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
}

export interface AlgaPaySyncTx extends AlgaPayConnectionTx, Omit<AlgaPaySyncReads, 'latest'> {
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
): AlgaPaySyncReads {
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
  };
}

function buildSyncTx(
  trx: Knex.Transaction,
  baseTx: AlgaPayConnectionTx,
  now: () => Date,
  options?: CreateKnexAlgaPaySyncStoreOptions,
): AlgaPaySyncTx {
  const reads = syncReadsFor(trx, { ...baseTx, latest: baseTx.findLatest });

  return {
    ...baseTx,
    findCommandById: reads.findCommandById,
    findCommandByIdempotencyKey: reads.findCommandByIdempotencyKey,
    listCommandsByConnection: reads.listCommandsByConnection,
    listCommandsByTenant: reads.listCommandsByTenant,
    listEventIdsInInbox: reads.listEventIdsInInbox,
    listEventInboxByConnection: reads.listEventInboxByConnection,
    listQuarantinedEventsByTenant: reads.listQuarantinedEventsByTenant,
    listDelegationsByTenant: reads.listDelegationsByTenant,
    listEventCursorsByTenant: reads.listEventCursorsByTenant,
    listActiveAttemptReservationsByTenant: reads.listActiveAttemptReservationsByTenant,
    findDeliveryRecordByCommunication: reads.findDeliveryRecordByCommunication,
    findDeliveryRecordBySendReference: reads.findDeliveryRecordBySendReference,
    findDeliveryRecordByProviderMessageId: reads.findDeliveryRecordByProviderMessageId,
    listDeliveryRecordsByDelegation: reads.listDeliveryRecordsByDelegation,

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
          status: 'pending',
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

      const dueRows = (await query
        .andWhere(function whereDueOrExpiredLease() {
          this.where(function whereDuePending() {
            this.where('status', 'pending').andWhere('next_attempt_at', '<=', options.now);
          }).orWhere(function whereStaleInFlight() {
            this.where('status', 'in_flight').andWhere('updated_at', '<=', options.leaseCutoff);
          });
        })
        .orderBy('next_attempt_at', 'asc')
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

      const [row] = await algapayTables(trx, tenant)
        .commandOutbox()
        .where({ connection_id: connectionId, command_id: commandId })
        .update(updatePayload as never)
        .returning('*');
      if (!row) {
        throw new Error(`AlgaPay outbox command ${commandId} not found for connection ${connectionId}.`);
      }
      return row as AlgapayCommandOutboxRow;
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
      const safePatch: Record<string, unknown> = { updated_at: now() };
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
      const [row] = await algapayTables(trx, t)
        .invoiceDelegations()
        .where({ connection_id: cid, delegation_id: did })
        .update(safePatch as never)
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

export function createKnexAlgaPaySyncStore(
  knex: Knex | Knex.Transaction,
  now: () => Date = () => new Date(),
  options?: CreateKnexAlgaPaySyncStoreOptions,
): AlgaPaySyncStore {
  const baseStore = createKnexAlgaPayConnectionStore(knex, now);
  const reads = syncReadsFor(knex, baseStore);

  return {
    ...baseStore,
    ...reads,
    async connectionTransaction(tenant, connectionId, fn) {
      return knex.transaction(async (trx) => {
        await trx.raw('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
          `algapay:sync:${tenant}:${connectionId}`,
        ]);
        return fn(createKnexAlgaPaySyncTx(trx, now, options));
      });
    },
  };
}
