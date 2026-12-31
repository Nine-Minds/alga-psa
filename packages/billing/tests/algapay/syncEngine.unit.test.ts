import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  AlgaPayAuthError,
  AlgaPayConfigurationError,
  AlgaPayConflictError,
  AlgaPayNotFoundError,
  AlgaPayRateLimitError,
  AlgaPayServerError,
  AlgaPayTransportError,
  AlgaPayValidationError,
  formatEventCursor,
  type AlgaPayClient,
  type AlgaPayCompleteSnapshot,
  type AlgaPayEventEnvelope,
  type ListEventsResponse,
} from '@alga-psa/shared/lib/algapay';
import type {
  AlgapayAttemptReservationRow,
  AlgapayCommandOutboxRow,
  AlgapayConnectionRow,
  AlgapayDeliveryRecordRow,
  AlgapayEventInboxRow,
} from '@alga-psa/db';
import {
  ALGAPAY_PROVIDER,
  AlgaPayConnectionError,
  AlgaPayPublishGateError,
  AlgaPaySyncEngine,
  algaPayCredentialsSecretName,
  classifyOutboxCommandError,
  computeNextAttemptDelayMs,
  createAlgaPaySyncHandlerRegistry,
  decodeAlgaPaySchemaVersion,
  deriveInstallationRef,
  deriveTenantRef,
  encodeAlgaPaySchemaVersion,
  evaluateCommandDispatchGate,
  getAlgaPaySyncObservability,
  sanitizeSyncDetail,
  sanitizeSyncErrorCode,
  type AlgaPayServerConfig,
  type AlgaPaySyncStore,
  type AlgaPaySyncTx,
} from '../../src/services/algapay';
import { createMemorySecrets, createMemoryStore } from './memoryStore';

const CONFIG: AlgaPayServerConfig = {
  environment: 'sandbox',
  installationId: 'unit-install-s5',
};

function createMemorySyncStore(now: () => Date) {
  const base = createMemoryStore(now);
  let commands = new Map<string, AlgapayCommandOutboxRow>();
  let inbox = new Map<string, AlgapayEventInboxRow>();
  let deliveries = new Map<string, AlgapayDeliveryRecordRow>();
  let reservations: AlgapayAttemptReservationRow[] = [];
  let seq = 0;

  const inboxKey = (tenant: string, connectionId: string, eventId: string) =>
    `${tenant}:${connectionId}:${eventId}`;

  const reads = {
    async findCommandById(tenant: string, connectionId: string, commandId: string) {
      const c = commands.get(commandId);
      return c && c.tenant === tenant && c.connection_id === connectionId ? c : null;
    },
    async findCommandByIdempotencyKey(tenant: string, connectionId: string, idempotencyKey: string) {
      for (const c of commands.values()) {
        if (
          c.tenant === tenant &&
          c.connection_id === connectionId &&
          c.idempotency_key === idempotencyKey
        ) {
          return c;
        }
      }
      return null;
    },
    async listCommandsByConnection(
      tenant: string,
      connectionId: string,
      filter?: { statuses?: readonly AlgapayCommandOutboxRow['status'][] },
    ) {
      return [...commands.values()]
        .filter((c) => {
          if (c.tenant !== tenant || c.connection_id !== connectionId) return false;
          if (filter?.statuses && !filter.statuses.includes(c.status)) return false;
          return true;
        })
        .sort(
          (a, b) =>
            a.next_attempt_at.getTime() - b.next_attempt_at.getTime() ||
            a.created_at.getTime() - b.created_at.getTime(),
        );
    },
    async listCommandsByTenant(tenant: string) {
      return [...commands.values()]
        .filter((c) => c.tenant === tenant)
        .sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
    },
    async listEventIdsInInbox(
      tenant: string,
      connectionId: string,
      eventIds: readonly string[],
      options?: { maxSequence?: number },
    ) {
      const found = new Set<string>();
      for (const id of eventIds) {
        const row = inbox.get(inboxKey(tenant, connectionId, id));
        if (!row) continue;
        if (options?.maxSequence !== undefined && Number(row.sequence) > options.maxSequence) {
          continue;
        }
        found.add(id);
      }
      return found;
    },
    async listEventInboxByConnection(
      tenant: string,
      connectionId: string,
      filter?: { status?: AlgapayEventInboxRow['status'] },
    ) {
      return [...inbox.values()]
        .filter((r) => {
          if (r.tenant !== tenant || r.connection_id !== connectionId) return false;
          if (filter?.status && r.status !== filter.status) return false;
          return true;
        })
        .sort((a, b) => Number(a.sequence) - Number(b.sequence));
    },
    async listQuarantinedEventsByTenant(tenant: string) {
      return [...inbox.values()].filter((r) => r.tenant === tenant && r.status === 'quarantined');
    },
    async listDelegationsByTenant(tenant: string) {
      return base
        .delegations()
        .filter((d) => d.tenant === tenant)
        .map((d) => ({
          connection_id: d.connection_id,
          delegation_id: d.delegation_id,
          state: d.state,
          authority_expires_at: d.authority_expires_at,
        }));
    },
    async findDelegationByRemoteRequestId(
      tenant: string,
      connectionId: string,
      remoteRequestId: string,
    ) {
      return (
        base
          .delegations()
          .find(
            (d) =>
              d.tenant === tenant &&
              d.connection_id === connectionId &&
              d.remote_request_id === remoteRequestId,
          ) ?? null
      );
    },
    async listEventCursorsByTenant(tenant: string) {
      return base
        .cursors()
        .filter((c) => c.tenant === tenant)
        .map((c) => ({
          connection_id: c.connection_id,
          cursor: c.cursor,
          last_sequence: c.last_sequence,
          last_polled_at: c.last_polled_at,
        }));
    },
    async listActiveAttemptReservationsByTenant(tenant: string) {
      return reservations.filter(
        (r) => r.tenant === tenant && (r.status === 'reserved' || r.status === 'confirmed'),
      );
    },
    async findAttemptReservationByAttemptRef(
      tenant: string,
      connectionId: string,
      attemptRef: string,
    ) {
      return (
        reservations.find(
          (r) =>
            r.tenant === tenant &&
            r.connection_id === connectionId &&
            r.attempt_ref === attemptRef,
        ) ?? null
      );
    },
    async listActiveAttemptReservationsByDelegation(
      tenant: string,
      connectionId: string,
      delegationId: string,
    ) {
      return reservations.filter(
        (r) =>
          r.tenant === tenant &&
          r.connection_id === connectionId &&
          r.delegation_id === delegationId &&
          (r.status === 'reserved' || r.status === 'confirmed'),
      );
    },
    async listActiveAttemptReservationsByConnection(tenant: string, connectionId: string) {
      return reservations.filter(
        (r) =>
          r.tenant === tenant &&
          r.connection_id === connectionId &&
          (r.status === 'reserved' || r.status === 'confirmed'),
      );
    },
    async getLiveInvoiceState(_tenant: string, _invoiceId: string) {
      return null;
    },
    async resolveExclusiveCollectionOwner(_tenant: string, _invoiceId: string) {
      return { owner: 'algapay' as const, reason: 'delegated' as const };
    },
    async findDeliveryRecordByCommunication(
      tenant: string,
      connectionId: string,
      delegationId: string,
      communicationKey: string,
    ) {
      for (const d of deliveries.values()) {
        if (
          d.tenant === tenant &&
          d.connection_id === connectionId &&
          d.delegation_id === delegationId &&
          d.communication_key === communicationKey
        ) {
          return d;
        }
      }
      return null;
    },
    async findDeliveryRecordBySendReference(
      tenant: string,
      connectionId: string,
      sendReference: string,
    ) {
      for (const d of deliveries.values()) {
        if (
          d.tenant === tenant &&
          d.connection_id === connectionId &&
          d.send_reference === sendReference
        ) {
          return d;
        }
      }
      return null;
    },
    async findDeliveryRecordByProviderMessageId(tenant: string, providerMessageId: string) {
      for (const d of deliveries.values()) {
        if (d.tenant === tenant && d.provider_message_id === providerMessageId) {
          return d;
        }
      }
      return null;
    },
    async listDeliveryRecordsByDelegation(
      tenant: string,
      connectionId: string,
      delegationId: string,
    ) {
      return [...deliveries.values()].filter(
        (d) => d.tenant === tenant && d.connection_id === connectionId && d.delegation_id === delegationId,
      );
    },
  };

  const store: AlgaPaySyncStore = {
    ...base.store,
    ...reads,
    async connectionTransaction(tenant, _connectionId, fn) {
      return base.store.transaction(tenant, async (baseTx) => {
        const snapCommands = new Map(commands);
        const snapInbox = new Map(inbox);
        const snapReservations = reservations.map((r) => ({ ...r }));
        const snapDeliveries = new Map(deliveries);
        const tx: AlgaPaySyncTx = {
          ...baseTx,
          ...reads,
          async insertCommand(t, input) {
            const existing = await reads.findCommandByIdempotencyKey(
              t,
              input.connectionId,
              input.idempotencyKey,
            );
            if (existing) {
              if (existing.operation !== input.operation) {
                throw new Error('Idempotency key already registered for another operation');
              }
              return { command: existing, created: false };
            }
            const timestamp = now();
            const row: AlgapayCommandOutboxRow = {
              tenant: t,
              connection_id: input.connectionId,
              command_id: randomUUID(),
              delegation_id: input.delegationId ?? null,
              operation: input.operation,
              idempotency_key: input.idempotencyKey,
              payload: structuredClone(input.payload),
              status: 'pending',
              attempt_count: 0,
              next_attempt_at: input.nextAttemptAt ?? timestamp,
              last_error_code: null,
              completed_at: null,
              created_at: new Date(timestamp.getTime() + seq++),
              updated_at: timestamp,
            };
            commands.set(row.command_id, row);
            return { command: row, created: true };
          },
          async claimDueCommands(t, connectionId, options) {
            if (options.limit <= 0) return [];
            if (options.operations && options.operations.length === 0) return [];
            const allowedOperations = options.operations ? new Set(options.operations) : null;
            const excludedCommandIds =
              options.excludeCommandIds && options.excludeCommandIds.length > 0
                ? new Set(options.excludeCommandIds)
                : null;
            const lastWhenTied = new Set(options.lastWhenTiedOperations ?? []);
            const due = [...commands.values()]
              .filter(
                (c) =>
                  c.tenant === t &&
                  c.connection_id === connectionId &&
                  (!allowedOperations || allowedOperations.has(c.operation)) &&
                  (!excludedCommandIds || !excludedCommandIds.has(c.command_id)) &&
                  ((c.status === 'pending' && c.next_attempt_at.getTime() <= options.now.getTime()) ||
                    (c.status === 'in_flight' && c.updated_at.getTime() <= options.leaseCutoff.getTime())),
              )
              .sort(
                (a, b) =>
                  a.next_attempt_at.getTime() - b.next_attempt_at.getTime() ||
                  Number(lastWhenTied.has(a.operation)) - Number(lastWhenTied.has(b.operation)) ||
                  a.created_at.getTime() - b.created_at.getTime() ||
                  a.command_id.localeCompare(b.command_id),
              )
              .slice(0, options.limit);

            return due.map((row) => {
              const next: AlgapayCommandOutboxRow = {
                ...row,
                status: 'in_flight',
                updated_at: options.now,
              };
              commands.set(row.command_id, next);
              return next;
            });
          },
          async updateCommand(t, connectionId, commandId, patch) {
            const row = commands.get(commandId);
            if (!row || row.tenant !== t || row.connection_id !== connectionId) {
              throw new Error('command not found');
            }
            const next: AlgapayCommandOutboxRow = {
              ...row,
              ...(patch.status !== undefined ? { status: patch.status } : {}),
              ...(patch.attempt_count !== undefined ? { attempt_count: patch.attempt_count } : {}),
              ...(patch.next_attempt_at !== undefined ? { next_attempt_at: patch.next_attempt_at } : {}),
              ...(patch.last_error_code !== undefined ? { last_error_code: patch.last_error_code } : {}),
              ...(patch.completed_at !== undefined ? { completed_at: patch.completed_at } : {}),
              ...(patch.payload !== undefined ? { payload: structuredClone(patch.payload) } : {}),
              updated_at: now(),
            };
            commands.set(commandId, next);
            return next;
          },
          async insertEventInbox(t, values) {
            const key = inboxKey(t, values.connection_id, values.event_id);
            if (inbox.has(key)) return { row: null, inserted: false };
            for (const existing of inbox.values()) {
              if (
                existing.tenant === t &&
                existing.connection_id === values.connection_id &&
                Number(existing.sequence) === values.sequence
              ) {
                throw Object.assign(new Error('duplicate sequence'), { code: '23505' });
              }
            }
            const row: AlgapayEventInboxRow = {
              tenant: t,
              ...values,
              payload: structuredClone(values.payload),
              received_at: now(),
            };
            inbox.set(key, row);
            return { row, inserted: true };
          },
          async updateEventInboxStatus(t, connectionId, eventId, status, appliedAt) {
            const key = inboxKey(t, connectionId, eventId);
            const row = inbox.get(key);
            if (!row) throw new Error('inbox row not found');
            const next: AlgapayEventInboxRow = { ...row, status, applied_at: appliedAt };
            inbox.set(key, next);
            return next;
          },
          async insertAttemptReservation(t, values) {
            const dup = reservations.find(
              (r) =>
                r.tenant === t &&
                r.connection_id === values.connection_id &&
                r.attempt_ref === values.attempt_ref,
            );
            if (dup) {
              return { reservation: dup, created: false, conflictReason: 'duplicate_attempt' };
            }
            const targetStatus = values.status ?? 'reserved';
            if (targetStatus === 'reserved' || targetStatus === 'confirmed') {
              const active = reservations.find(
                (r) =>
                  r.tenant === t &&
                  r.connection_id === values.connection_id &&
                  r.delegation_id === values.delegation_id &&
                  (r.status === 'reserved' || r.status === 'confirmed'),
              );
              if (active) {
                return {
                  reservation: active,
                  created: false,
                  conflictReason: 'active_reservation_exists',
                };
              }
            }
            const timestamp = now();
            const row: AlgapayAttemptReservationRow = {
              tenant: t,
              connection_id: values.connection_id,
              reservation_id: randomUUID(),
              delegation_id: values.delegation_id,
              attempt_ref: values.attempt_ref,
              revision: values.revision,
              amount_minor: values.amount_minor,
              currency_code: values.currency_code.toUpperCase(),
              status: targetStatus,
              expires_at: values.expires_at,
              resolved_at: values.resolved_at ?? null,
              created_at: timestamp,
              updated_at: timestamp,
            };
            reservations.push(row);
            return { reservation: row, created: true, conflictReason: null };
          },
          async updateAttemptReservationStatus(t, connectionId, reservationId, patch) {
            const idx = reservations.findIndex(
              (r) =>
                r.tenant === t &&
                r.connection_id === connectionId &&
                r.reservation_id === reservationId,
            );
            if (idx < 0) throw new Error('reservation not found');
            const timestamp = now();
            const isTerminal =
              patch.status === 'resolved' ||
              patch.status === 'released' ||
              patch.status === 'expired';
            const next: AlgapayAttemptReservationRow = {
              ...reservations[idx],
              status: patch.status,
              resolved_at:
                patch.resolved_at !== undefined
                  ? patch.resolved_at
                  : isTerminal
                    ? timestamp
                    : reservations[idx].resolved_at,
              updated_at: timestamp,
            };
            reservations[idx] = next;
            return next;
          },
          async insertDeliveryRecord(t, values) {
            const timestamp = now();
            const row: AlgapayDeliveryRecordRow = {
              tenant: t,
              connection_id: values.connection_id,
              delivery_id: randomUUID(),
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
            };
            deliveries.set(row.delivery_id, row);
            return row;
          },
          async updateDeliveryRecord(t, connectionId, deliveryId, patch) {
            const row = deliveries.get(deliveryId);
            if (!row || row.tenant !== t || row.connection_id !== connectionId) {
              throw new Error('delivery record not found');
            }
            const next: AlgapayDeliveryRecordRow = {
              ...row,
              ...(patch.send_reference !== undefined ? { send_reference: patch.send_reference } : {}),
              ...(patch.resend_count !== undefined ? { resend_count: patch.resend_count } : {}),
              ...(patch.status !== undefined ? { status: patch.status } : {}),
              ...(patch.acknowledged_at !== undefined ? { acknowledged_at: patch.acknowledged_at } : {}),
              ...(patch.remote_delivery_id !== undefined ? { remote_delivery_id: patch.remote_delivery_id } : {}),
              ...(patch.provider_message_id !== undefined ? { provider_message_id: patch.provider_message_id } : {}),
              ...(patch.bounce_reason !== undefined ? { bounce_reason: patch.bounce_reason } : {}),
              ...(patch.delay_reason !== undefined ? { delay_reason: patch.delay_reason } : {}),
              updated_at: now(),
            };
            deliveries.set(deliveryId, next);
            return next;
          },
        };
        try {
          return await fn(tx);
        } catch (err) {
          commands = snapCommands;
          inbox = snapInbox;
          reservations = snapReservations;
          deliveries = snapDeliveries;
          throw err;
        }
      });
    },
  };

  return {
    store,
    base,
    commands: () => [...commands.values()],
    inbox: () => [...inbox.values()],
    addReservation: (res: AlgapayAttemptReservationRow) => reservations.push(res),
    setCommandRaw: (row: AlgapayCommandOutboxRow) => commands.set(row.command_id, row),
  };
}

async function seedReadyConnection(
  mem: ReturnType<typeof createMemorySyncStore>,
  secrets: ReturnType<typeof createMemorySecrets>,
  tenant: string,
  now: Date,
) {
  return mem.store.transaction(tenant, async (tx) => {
    const conn = await tx.insert(tenant, {
      installation_ref: deriveInstallationRef(CONFIG),
      tenant_ref: deriveTenantRef(CONFIG, tenant),
      status: 'ready',
      health: 'healthy',
      grants: { granted: ['events:read', 'snapshot:read', 'payment_requests:write', 'payment_requests:read'] },
      capabilities: {
        enabled: { ach_debit: true, card: true, autopay: true },
        writer_generation: 1,
        remote_connection_id: 'conn_remote_1',
      },
    });
    const updated = await tx.update(tenant, conn.connection_id, { last_sync_at: now });
    const mapping = await tx.insertMapping(tenant, {
      connection_id: conn.connection_id,
      merchant_ref: 'merch_1',
      provider: ALGAPAY_PROVIDER,
      is_default: true,
      writer_generation: 1,
      status: 'active',
    });
    await secrets.secrets.set(
      tenant,
      algaPayCredentialsSecretName(conn.connection_id),
      JSON.stringify({
        access_token: 'ap_sandbox_unit_access_token_12345',
        refresh_token: 'ap_rt_sandbox_unit_refresh_token_12345',
        token_type: 'Bearer',
        expires_at: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
      }),
    );
    return { conn: updated, mapping };
  });
}

describe('AlgaPaySyncHandlerRegistry', () => {
  it('registers, resolves, and protects against duplicate command, event, and snapshot handlers', () => {
    const reg = createAlgaPaySyncHandlerRegistry();
    const cmdFn = vi.fn(async () => undefined);
    reg.registerCommandHandler({ operation: 'op.test', execute: cmdFn });
    expect(reg.getCommandHandler('op.test')?.execute).toBe(cmdFn);
    expect(reg.listCommandOperations()).toEqual(['op.test']);
    expect(reg.listCommandOperationsByCategory('mutation')).toEqual(['op.test']);
    expect(reg.listCommandOperationsByCategory('read_reconcile')).toEqual([]);

    reg.registerCommandHandler({ operation: 'op.read', category: 'read_reconcile', execute: cmdFn });
    expect(reg.listCommandOperationsByCategory('read_reconcile')).toEqual(['op.read']);

    expect(() => reg.registerCommandHandler({ operation: 'op.test', execute: cmdFn })).toThrow(
      /duplicate command handler/i,
    );
    expect(() => reg.registerCommandHandler({ operation: '   ', execute: cmdFn })).toThrow(/non-empty/i);

    const replacement = vi.fn(async () => undefined);
    reg.registerCommandHandler({ operation: 'op.test', execute: replacement }, { replace: true });
    expect(reg.getCommandHandler('op.test')?.execute).toBe(replacement);

    const exact = vi.fn(async () => undefined);
    const shortPrefix = vi.fn(async () => undefined);
    const longPrefix = vi.fn(async () => undefined);
    const fallback = vi.fn(async () => undefined);

    reg.registerEventHandler('payment.succeeded', exact);
    reg.registerEventHandler('payment.*', shortPrefix);
    reg.registerEventPrefixHandler('payment.re', longPrefix);
    reg.registerEventHandler('*', fallback);

    expect(reg.resolveEventHandler('payment.succeeded')).toBe(exact);
    expect(reg.resolveEventHandler('payment.returned')).toBe(longPrefix);
    expect(reg.resolveEventHandler('payment.failed')).toBe(shortPrefix);
    expect(reg.resolveEventHandler('delivery.sent')).toBe(fallback);

    expect(() => reg.registerEventHandler('payment.succeeded', exact)).toThrow(/duplicate event handler/i);
    expect(() => reg.registerEventPrefixHandler('payment.', shortPrefix)).toThrow(
      /duplicate event prefix handler/i,
    );
    expect(() => reg.registerEventFallbackHandler(fallback)).toThrow(/duplicate fallback/i);

    const recA = vi.fn(async () => undefined);
    const recB = vi.fn(async () => undefined);
    reg.registerSnapshotReconciler('a', recA);
    reg.registerSnapshotReconciler('b', recB);
    expect(reg.listSnapshotReconcilers().map((r) => r.name)).toEqual(['a', 'b']);
    expect(() => reg.registerSnapshotReconciler('a', recA)).toThrow(/duplicate snapshot reconciler/i);
  });
});

describe('syncPolicy helpers', () => {
  it('encodes and decodes wire schema_version strings into safe PostgreSQL integers', () => {
    expect(encodeAlgaPaySchemaVersion('1.0')).toBe(100);
    expect(encodeAlgaPaySchemaVersion('2.0')).toBe(200);
    expect(encodeAlgaPaySchemaVersion('1.2')).toBe(102);
    expect(encodeAlgaPaySchemaVersion('3')).toBe(300);
    expect(encodeAlgaPaySchemaVersion('future-vNext')).toBe(0);
    expect(decodeAlgaPaySchemaVersion(100)).toBe('1.0');
    expect(decodeAlgaPaySchemaVersion(200)).toBe('2.0');
    expect(decodeAlgaPaySchemaVersion(0)).toBe('unknown');
  });

  it('computes bounded exponential backoff with symmetric jitter and honors Retry-After', () => {
    // rng = 0.5 -> zero jitter offset
    expect(computeNextAttemptDelayMs(1, { rng: () => 0.5 })).toBe(1_000);
    expect(computeNextAttemptDelayMs(2, { rng: () => 0.5 })).toBe(2_000);
    expect(computeNextAttemptDelayMs(3, { rng: () => 0.5 })).toBe(4_000);
    // rng = 0 -> -25% jitter, rng = 1 -> +25% jitter
    expect(computeNextAttemptDelayMs(1, { rng: () => 0 })).toBe(750);
    expect(computeNextAttemptDelayMs(1, { rng: () => 1 })).toBe(1_250);
    // Max delay cap
    expect(computeNextAttemptDelayMs(20, { rng: () => 0.5 })).toBe(300_000);
    // Retry-After overrides smaller exponential delay and respects maxRetryAfterMs cap
    expect(computeNextAttemptDelayMs(1, { retryAfterMs: 45_000, rng: () => 0.5 })).toBe(45_000);
    expect(computeNextAttemptDelayMs(1, { retryAfterMs: 999_999_999, rng: () => 0.5 })).toBe(600_000);
  });

  it('classifies transient, 409 conflict, validation park, fenced, and offline errors accurately', () => {
    expect(
      classifyOutboxCommandError(new AlgaPayTransportError({ message: 'socket hang up', timedOut: true })),
    ).toEqual({
      kind: 'transient',
      code: 'transport_timeout',
      retryAfterMs: null,
    });
    expect(
      classifyOutboxCommandError(new AlgaPayRateLimitError({ message: 'slow down', retryAfterMs: 12_000 })),
    ).toEqual({
      kind: 'transient',
      code: 'rate_limited',
      retryAfterMs: 12_000,
    });
    expect(
      classifyOutboxCommandError(
        new AlgaPayServerError({ status: 503, code: 'service_unavailable', message: 'busy' }),
      ),
    ).toEqual({
      kind: 'transient',
      code: 'service_unavailable',
      retryAfterMs: null,
    });

    const conflict = new AlgaPayConflictError({ code: 'revision_conflict', message: 'stale' });
    expect(classifyOutboxCommandError(conflict)).toEqual({
      kind: 'conflict',
      code: 'revision_conflict',
      error: conflict,
    });

    expect(
      classifyOutboxCommandError(new AlgaPayValidationError({ status: 422, message: 'bad amount' })),
    ).toEqual({ kind: 'park', code: 'validation_error' });
    expect(classifyOutboxCommandError(new AlgaPayNotFoundError({ message: 'missing' }))).toEqual({
      kind: 'park',
      code: 'not_found',
    });
    expect(classifyOutboxCommandError(new AlgaPayConfigurationError('bad url'))).toEqual({
      kind: 'park',
      code: 'configuration_error',
    });

    expect(
      classifyOutboxCommandError(new AlgaPayPublishGateError('stale_writer_generation', 'fenced')),
    ).toEqual({ kind: 'fenced', code: 'stale_writer_generation', stopConnection: true });
    expect(
      classifyOutboxCommandError(
        new AlgaPayAuthError({ status: 403, code: 'connection_revoked', message: 'revoked' }),
      ),
    ).toEqual({ kind: 'fenced', code: 'connection_revoked', stopConnection: true });
    expect(
      classifyOutboxCommandError(new AlgaPayConnectionError('credentials_rejected', 'expired')),
    ).toEqual({
      kind: 'offline',
      code: 'credentials_rejected',
      stopConnection: true,
      markRepairRequired: true,
    });
  });

  it('enforces offline, unsynced, fenced, and authority-expiry dispatch gates (T005 policy)', () => {
    const now = new Date('2026-12-13T12:00:00Z');
    const futureExpiry = new Date('2026-12-14T12:00:00Z');
    const pastExpiry = new Date('2026-12-12T12:00:00Z');

    const readyConn: Pick<AlgapayConnectionRow, 'status' | 'revoked_at' | 'last_sync_at' | 'capabilities'> = {
      status: 'ready',
      revoked_at: null,
      last_sync_at: now,
      capabilities: {},
    };

    // Offline connection defers automatic debit even BEFORE authority expiry
    expect(
      evaluateCommandDispatchGate({
        connection: { ...readyConn, status: 'offline' },
        delegation: { authority_expires_at: futureExpiry, state: 'open' },
        category: 'automatic_debit',
        now,
      }),
    ).toEqual({
      allowed: false,
      action: 'defer',
      code: 'automatic_debit_deferred_offline',
      stopConnection: false,
    });

    // Ready but repair_required blocks renewal until synced
    expect(
      evaluateCommandDispatchGate({
        connection: { ...readyConn, capabilities: { sync: { repair_required: true } } },
        delegation: { authority_expires_at: pastExpiry, state: 'open' },
        category: 'renewal',
        now,
      }),
    ).toEqual({
      allowed: false,
      action: 'defer',
      code: 'renewal_blocked_until_synced',
      stopConnection: false,
    });

    // Expired authority blocks new collection, allows read_reconcile and post-sync renewal
    expect(
      evaluateCommandDispatchGate({
        connection: readyConn,
        delegation: { authority_expires_at: pastExpiry, state: 'open' },
        category: 'collection',
        now,
      }),
    ).toEqual({
      allowed: false,
      action: 'block',
      code: 'authority_expired',
      stopConnection: false,
    });

    expect(
      evaluateCommandDispatchGate({
        connection: readyConn,
        delegation: { authority_expires_at: pastExpiry, state: 'open' },
        category: 'read_reconcile',
        now,
      }),
    ).toEqual({ allowed: true });

    expect(
      evaluateCommandDispatchGate({
        connection: readyConn,
        delegation: { authority_expires_at: pastExpiry, state: 'open' },
        category: 'renewal',
        now,
      }),
    ).toEqual({ allowed: true });

    // Restricted and pending_requirements defer non-read_reconcile without stopping the connection
    for (const status of ['restricted', 'pending_requirements'] as const) {
      expect(
        evaluateCommandDispatchGate({
          connection: { ...readyConn, status },
          delegation: { authority_expires_at: futureExpiry, state: 'open' },
          category: 'mutation',
          now,
        }),
      ).toEqual({
        allowed: false,
        action: 'defer',
        code: 'connection_unusable',
        stopConnection: false,
      });

      expect(
        evaluateCommandDispatchGate({
          connection: { ...readyConn, status },
          delegation: { authority_expires_at: pastExpiry, state: 'open' },
          category: 'read_reconcile',
          now,
        }),
      ).toEqual({ allowed: true });
    }

    // Offline, pending_authorization, and disconnected connections still stop the connection
    for (const status of ['offline', 'pending_authorization'] as const) {
      expect(
        evaluateCommandDispatchGate({
          connection: { ...readyConn, status },
          delegation: { authority_expires_at: futureExpiry, state: 'open' },
          category: 'mutation',
          now,
        }),
      ).toEqual({
        allowed: false,
        action: 'defer',
        code: 'connection_offline',
        stopConnection: true,
      });

      expect(
        evaluateCommandDispatchGate({
          connection: { ...readyConn, status },
          delegation: { authority_expires_at: futureExpiry, state: 'open' },
          category: 'read_reconcile',
          now,
        }),
      ).toEqual({
        allowed: false,
        action: 'defer',
        code: 'connection_offline',
        stopConnection: true,
      });
    }

    expect(
      evaluateCommandDispatchGate({
        connection: { ...readyConn, status: 'disconnected' },
        delegation: { authority_expires_at: futureExpiry, state: 'open' },
        category: 'read_reconcile',
        now,
      }),
    ).toEqual({
      allowed: false,
      action: 'defer',
      code: 'connection_revoked',
      stopConnection: true,
    });
  });

  it('redacts credentials, emails, and account numbers from sync diagnostics', () => {
    const raw =
      'Failed for payer jane.doe@example.com with Bearer secret_jwt_token ap_sandbox_abc123456 card 4111111111111111';
    const sanitized = sanitizeSyncDetail(raw);
    expect(sanitized).not.toContain('jane.doe@example.com');
    expect(sanitized).not.toContain('secret_jwt_token');
    expect(sanitized).not.toContain('ap_sandbox_abc123456');
    expect(sanitized).not.toContain('4111111111111111');
    expect(sanitizeSyncErrorCode('Bearer ap_live_secret12345')).not.toContain('ap_live_secret12345');
  });
});

describe('AlgaPaySyncEngine event poller & outbox unit behavior', () => {
  it('rolls back both event inbox and cursor atomically when an event handler throws', async () => {
    const now = new Date('2026-12-13T12:00:00Z');
    const mem = createMemorySyncStore(() => now);
    const secrets = createMemorySecrets();
    const tenant = randomUUID();
    const { conn } = await seedReadyConnection(mem, secrets, tenant, now);

    const registry = createAlgaPaySyncHandlerRegistry();
    registry.registerEventHandler('payment.succeeded', async () => {
      throw new Error('simulated local DB failure');
    });

    const page: ListEventsResponse = {
      data: [
        {
          event_id: 'evt_1',
          sequence: 1,
          schema_version: '1.0',
          occurred_at: now.toISOString(),
          type: 'payment.succeeded',
          external_reference: 'inv_1',
          request_id: 'pr_1',
          revision: 1,
          payload: {
            payment_id: 'pay_1',
            transaction_id: 'txn_1',
            allocation_id: 'alloc_1',
            attempt_id: null,
            method: 'card',
            amount: 5000,
            fee_amount: 175,
            net_amount: 4825,
            currency: 'USD',
            original_transaction_id: null,
          },
        },
      ],
      next_cursor: formatEventCursor(1),
      has_more: false,
    };

    const fakeClient = {
      listEvents: vi.fn(async () => page),
    } as unknown as AlgaPayClient;

    const engine = new AlgaPaySyncEngine({
      store: mem.store,
      secrets: secrets.secrets,
      config: CONFIG,
      registry,
      clock: () => now,
      clientFactory: () => fakeClient,
    });

    await expect(engine.pollEvents(tenant, conn.connection_id)).rejects.toThrow(
      'simulated local DB failure',
    );
    expect(mem.inbox()).toHaveLength(0);
    expect(await mem.store.findEventCursor(tenant, conn.connection_id)).toBeNull();
  });

  it('scopes dispatchOutbox to requested operations without failing unrelated pending commands', async () => {
    const now = new Date('2026-12-13T12:00:00Z');
    const mem = createMemorySyncStore(() => now);
    const secrets = createMemorySecrets();
    const tenant = randomUUID();
    const { conn } = await seedReadyConnection(mem, secrets, tenant, now);

    const executed: string[] = [];
    const publishOnlyRegistry = createAlgaPaySyncHandlerRegistry();
    publishOnlyRegistry.registerCommandHandler({
      operation: 'payment_request.publish',
      execute: async (ctx) => {
        executed.push(ctx.command.operation);
      },
    });

    const deliveryCmdId = randomUUID();
    const publishCmdId = randomUUID();
    mem.setCommandRaw({
      tenant,
      connection_id: conn.connection_id,
      command_id: deliveryCmdId,
      delegation_id: null,
      operation: 'delivery.create',
      idempotency_key: 'idem_delivery_1',
      payload: {},
      status: 'pending',
      attempt_count: 0,
      next_attempt_at: new Date(now.getTime() - 1_000),
      last_error_code: null,
      completed_at: null,
      created_at: now,
      updated_at: now,
    });
    mem.setCommandRaw({
      tenant,
      connection_id: conn.connection_id,
      command_id: publishCmdId,
      delegation_id: null,
      operation: 'payment_request.publish',
      idempotency_key: 'idem_publish_1',
      payload: {},
      status: 'pending',
      attempt_count: 0,
      next_attempt_at: now,
      last_error_code: null,
      completed_at: null,
      created_at: now,
      updated_at: now,
    });

    const engine = new AlgaPaySyncEngine({
      store: mem.store,
      secrets: secrets.secrets,
      config: CONFIG,
      registry: publishOnlyRegistry,
      clock: () => now,
      clientFactory: () => ({}) as AlgaPayClient,
    });

    const summary = await engine.dispatchOutbox(tenant, conn.connection_id, {
      limit: 5,
      operations: ['payment_request.publish'],
    });

    expect(summary).toMatchObject({ claimed: 1, succeeded: 1, parked: 0, deferred: 0 });
    expect(executed).toEqual(['payment_request.publish']);

    const untouchedDelivery = await mem.store.findCommandById(tenant, conn.connection_id, deliveryCmdId);
    expect(untouchedDelivery?.status).toBe('pending');
    expect(untouchedDelivery?.last_error_code).toBeNull();
  });

  it('quarantines unknown financial schema_version with integer encoding and triggers snapshot repair', async () => {
    const now = new Date('2026-12-13T12:00:00Z');
    const mem = createMemorySyncStore(() => now);
    const secrets = createMemorySecrets();
    const tenant = randomUUID();
    const { conn } = await seedReadyConnection(mem, secrets, tenant, now);

    const handlerSpy = vi.fn(async () => undefined);
    const reconcilerSpy = vi.fn(async () => undefined);
    const registry = createAlgaPaySyncHandlerRegistry();
    registry.registerEventHandler('payment.*', handlerSpy);
    registry.registerSnapshotReconciler('test-reconciler', reconcilerSpy);

    const v2Event: AlgaPayEventEnvelope = {
      event_id: 'evt_v2_1',
      sequence: 1,
      schema_version: '2.0',
      occurred_at: now.toISOString(),
      type: 'payment.succeeded',
      external_reference: 'inv_1',
      request_id: 'pr_1',
      revision: 1,
      payload: { future_field: true },
    };

    let pollCount = 0;
    const fakeSnapshot: AlgaPayCompleteSnapshot = {
      snapshot_id: 'snap_unit_1',
      generated_at: now.toISOString(),
      high_water_cursor: formatEventCursor(1),
      high_water_sequence: 1,
      open_payment_requests: [],
      transactions: [],
      reversals: [],
      page_count: 1,
    };

    const fakeClient = {
      listEvents: vi.fn(async () => {
        pollCount += 1;
        if (pollCount === 1) {
          return { data: [v2Event], next_cursor: formatEventCursor(1), has_more: false };
        }
        return { data: [], next_cursor: formatEventCursor(1), has_more: false };
      }),
      fetchCompleteSnapshot: vi.fn(async () => fakeSnapshot),
    } as unknown as AlgaPayClient;

    const engine = new AlgaPaySyncEngine({
      store: mem.store,
      secrets: secrets.secrets,
      config: CONFIG,
      registry,
      clock: () => now,
      clientFactory: () => fakeClient,
    });

    const result = await engine.pollEvents(tenant, conn.connection_id);
    expect(handlerSpy).not.toHaveBeenCalled();
    expect(reconcilerSpy).toHaveBeenCalledTimes(1);
    expect(result.repairsTriggered).toBe(1);
    expect(result.lastSequence).toBe(1);
    expect(result.lastCursor).toBe('evt_seq_1');

    const inboxRows = mem.inbox();
    expect(inboxRows).toHaveLength(1);
    expect(inboxRows[0].status).toBe('quarantined');
    expect(inboxRows[0].schema_version).toBe(200);
    expect(inboxRows[0].payload._schema_version).toBe('2.0');
    expect(inboxRows[0].applied_at).toBeNull();
  });

  it('reclaims stale in_flight commands after lease expiry', async () => {
    let currentTime = new Date('2026-12-13T12:00:00Z');
    const mem = createMemorySyncStore(() => currentTime);
    const secrets = createMemorySecrets();
    const tenant = randomUUID();
    const { conn } = await seedReadyConnection(mem, secrets, tenant, currentTime);

    const execSpy = vi.fn(async () => undefined);
    const registry = createAlgaPaySyncHandlerRegistry();
    registry.registerCommandHandler({ operation: 'test.noop', execute: execSpy });

    const fakeClient = {} as unknown as AlgaPayClient;
    const engine = new AlgaPaySyncEngine({
      store: mem.store,
      secrets: secrets.secrets,
      config: CONFIG,
      registry,
      clock: () => currentTime,
      outboxPolicy: { leaseDurationMs: 30_000 },
      clientFactory: () => fakeClient,
    });

    const { command } = await engine.enqueueCommand({
      tenant,
      connectionId: conn.connection_id,
      operation: 'test.noop',
      idempotencyKey: 'idem_lease_1',
      payload: { ok: true },
    });

    // Simulate crashed worker leaving command in_flight at T0
    mem.setCommandRaw({
      ...command,
      status: 'in_flight',
      updated_at: new Date('2026-12-13T12:00:00Z'),
    });

    // Before lease expiry (+10s): not reclaimed
    currentTime = new Date('2026-12-13T12:00:10Z');
    const early = await engine.dispatchOutbox(tenant, conn.connection_id);
    expect(early.claimed).toBe(0);
    expect(execSpy).not.toHaveBeenCalled();

    // After lease expiry (+35s): reclaimed and executed
    currentTime = new Date('2026-12-13T12:00:35Z');
    const recovered = await engine.dispatchOutbox(tenant, conn.connection_id);
    expect(recovered.claimed).toBe(1);
    expect(recovered.succeeded).toBe(1);
    expect(execSpy).toHaveBeenCalledTimes(1);
  });

  it('re-polling after an un-repaired unknown financial schema_version (2.0) still stops instead of treating it as a duplicate', async () => {
    const t0 = new Date('2026-12-13T12:00:00Z');
    let currentTime = t0;
    const mem = createMemorySyncStore(() => currentTime);
    const secrets = createMemorySecrets();
    const tenant = randomUUID();
    const { conn } = await seedReadyConnection(mem, secrets, tenant, t0);

    const handlerSpy = vi.fn(async () => undefined);
    const registry = createAlgaPaySyncHandlerRegistry();
    registry.registerEventHandler('payment.*', handlerSpy);

    const v2Event: AlgaPayEventEnvelope = {
      event_id: 'evt_v2_unrepaired',
      sequence: 1,
      schema_version: '2.0',
      occurred_at: t0.toISOString(),
      type: 'payment.succeeded',
      external_reference: 'inv_1',
      request_id: 'pr_1',
      revision: 1,
      payload: { future_field: true },
    };

    const fakeClient = {
      listEvents: vi.fn(async () => ({
        data: [v2Event],
        next_cursor: formatEventCursor(1),
        has_more: false,
      })),
    } as unknown as AlgaPayClient;

    const engine = new AlgaPaySyncEngine({
      store: mem.store,
      secrets: secrets.secrets,
      config: CONFIG,
      registry,
      clock: () => currentTime,
      clientFactory: () => fakeClient,
    });

    // First poll with autoRepair: false -> quarantines 2.0 event, cursor stays at 0
    const first = await engine.pollEvents(tenant, conn.connection_id, { autoRepair: false });
    expect(first.stoppedReason).toBe('unknown_financial_schema_version');
    expect(first.lastSequence).toBe(0);
    expect(first.duplicatesSkipped).toBe(0);
    expect(first.eventsQuarantined).toBe(1);

    // Advance clock and re-poll before snapshot repair has succeeded
    currentTime = new Date('2026-12-13T12:05:00Z');
    const second = await engine.pollEvents(tenant, conn.connection_id, { autoRepair: false });
    expect(second.stoppedReason).toBe('unknown_financial_schema_version');
    expect(second.lastSequence).toBe(0);
    expect(second.duplicatesSkipped).toBe(0);
    expect(handlerSpy).not.toHaveBeenCalled();

    // last_sync_at must NOT have advanced to 12:05 and repair_required stays true
    const refreshedConn = (await mem.store.findById(tenant, conn.connection_id))!;
    expect(refreshedConn.last_sync_at?.toISOString()).toBe(t0.toISOString());
    expect(refreshedConn.capabilities.sync?.repair_required).toBe(true);
    expect(refreshedConn.capabilities.sync?.repair_reason).toBe('unknown_financial_schema_version');
  });

  it('never leaves claimed commands stranded in_flight when onConflict throws', async () => {
    const now = new Date('2026-12-13T12:00:00Z');
    const mem = createMemorySyncStore(() => now);
    const secrets = createMemorySecrets();
    const tenant = randomUUID();
    const { conn } = await seedReadyConnection(mem, secrets, tenant, now);

    const secondSpy = vi.fn(async () => undefined);
    const registry = createAlgaPaySyncHandlerRegistry();
    registry.registerCommandHandler({
      operation: 'op.conflict_throw',
      execute: async () => {
        throw new AlgaPayConflictError({
          code: 'revision_conflict',
          message: 'stale',
          currentState: { request_id: 'pr_1', revision: 2 },
        });
      },
      onConflict: async () => {
        throw new AlgaPayServerError({
          status: 503,
          code: 'service_unavailable',
          message: 'transient error inside onConflict',
        });
      },
    });
    registry.registerCommandHandler({
      operation: 'op.second',
      execute: secondSpy,
    });

    const fakeClient = {
      getPaymentRequest: vi.fn(async () => {
        throw new AlgaPayServerError({ status: 503, code: 'service_unavailable', message: 'busy' });
      }),
    } as unknown as AlgaPayClient;

    const engine = new AlgaPaySyncEngine({
      store: mem.store,
      secrets: secrets.secrets,
      config: CONFIG,
      registry,
      clock: () => now,
      rng: () => 0.5,
      clientFactory: () => fakeClient,
    });

    const first = await engine.enqueueCommand({
      tenant,
      connectionId: conn.connection_id,
      operation: 'op.conflict_throw',
      idempotencyKey: 'idem_ct_1',
      payload: {},
    });
    const second = await engine.enqueueCommand({
      tenant,
      connectionId: conn.connection_id,
      operation: 'op.second',
      idempotencyKey: 'idem_ct_2',
      payload: {},
    });

    const tick = await engine.dispatchOutbox(tenant, conn.connection_id);
    expect(tick).toMatchObject({ claimed: 2, retried: 1, succeeded: 1 });
    expect(secondSpy).toHaveBeenCalledTimes(1);

    const firstRow = (await mem.store.findCommandById(tenant, conn.connection_id, first.command.command_id))!;
    const secondRow = (await mem.store.findCommandById(tenant, conn.connection_id, second.command.command_id))!;
    expect(firstRow.status).toBe('pending');
    expect(firstRow.attempt_count).toBe(1);
    expect(firstRow.last_error_code).toBe('service_unavailable');
    expect(secondRow.status).toBe('succeeded');
    expect(mem.commands().filter((c) => c.status === 'in_flight')).toHaveLength(0);
  });

  it('re-throws and fences locally when GET /payment-requests/{id} inside 409 conflict resolution returns 403 stale_writer_generation', async () => {
    const now = new Date('2026-12-13T12:00:00Z');
    const mem = createMemorySyncStore(() => now);
    const secrets = createMemorySecrets();
    const tenant = randomUUID();
    const { conn } = await seedReadyConnection(mem, secrets, tenant, now);

    const onConflictSpy = vi.fn();
    const secondSpy = vi.fn();
    const registry = createAlgaPaySyncHandlerRegistry();
    registry.registerCommandHandler({
      operation: 'op.conflict_fence',
      getRemoteRequestId: () => 'pr_fenced',
      execute: async () => {
        throw new AlgaPayConflictError({
          code: 'revision_conflict',
          message: 'stale',
          currentState: { request_id: 'pr_fenced', revision: 2 },
        });
      },
      onConflict: onConflictSpy,
    });
    registry.registerCommandHandler({
      operation: 'op.after_fence',
      execute: secondSpy,
    });

    const fakeClient = {
      getPaymentRequest: vi.fn(async () => {
        throw new AlgaPayAuthError({
          status: 403,
          code: 'stale_writer_generation',
          message: 'writer generation 1 is stale',
        });
      }),
    } as unknown as AlgaPayClient;

    const engine = new AlgaPaySyncEngine({
      store: mem.store,
      secrets: secrets.secrets,
      config: CONFIG,
      registry,
      clock: () => now,
      clientFactory: () => fakeClient,
    });

    await engine.enqueueCommand({
      tenant,
      connectionId: conn.connection_id,
      operation: 'op.conflict_fence',
      idempotencyKey: 'idem_cf_1',
      payload: {},
    });
    await engine.enqueueCommand({
      tenant,
      connectionId: conn.connection_id,
      operation: 'op.after_fence',
      idempotencyKey: 'idem_cf_2',
      payload: {},
    });

    const tick = await engine.dispatchOutbox(tenant, conn.connection_id);
    expect(tick.stoppedReason).toBe('stale_writer_generation');
    expect(tick.deferred).toBe(2);
    expect(onConflictSpy).not.toHaveBeenCalled();
    expect(secondSpy).not.toHaveBeenCalled();

    // Connection must be fenced locally and zero commands stranded in_flight
    const connAfter = (await mem.store.findById(tenant, conn.connection_id))!;
    expect(connAfter.status).toBe('offline');
    expect(connAfter.capabilities.writer_fenced?.reason).toBe('stale_writer_generation');
    expect(mem.commands().filter((c) => c.status === 'in_flight')).toHaveLength(0);
    expect(mem.commands().every((c) => c.status === 'pending')).toBe(true);
  });

  it('allows read_reconcile commands on restricted connections while deferring mutations', async () => {
    const now = new Date('2026-12-13T12:00:00Z');
    const mem = createMemorySyncStore(() => now);
    const secrets = createMemorySecrets();
    const tenant = randomUUID();
    const { conn, mapping } = await seedReadyConnection(mem, secrets, tenant, now);

    // Move connection to `restricted` and create a delegation with expired authority
    const delegation = await mem.store.transaction(tenant, async (tx) => {
      await tx.update(tenant, conn.connection_id, { status: 'restricted', health: 'degraded' });
      return tx.insertDelegation(tenant, {
        connection_id: conn.connection_id,
        invoice_id: randomUUID(),
        mapping_id: mapping.mapping_id,
        merchant_ref: mapping.merchant_ref,
        provider: ALGAPAY_PROVIDER,
        remote_request_id: 'pr_restricted_1',
        state: 'collection_pending',
        authority_expires_at: new Date(now.getTime() - 60_000),
      });
    });

    const readSpy = vi.fn(async ({ client, route }: any) => {
      const pr = await client.getPaymentRequest(route.delegation.remote_request_id);
      return { delegationPatch: { revision: pr.revision, state: pr.state } };
    });
    const mutationSpy = vi.fn(async () => undefined);

    const registry = createAlgaPaySyncHandlerRegistry();
    registry.registerCommandHandler({
      operation: 'op.read_reconcile',
      category: 'read_reconcile',
      requiredGrant: 'payment_requests:read',
      execute: readSpy,
    });
    registry.registerCommandHandler({
      operation: 'op.mutation',
      category: 'mutation',
      execute: mutationSpy,
    });

    const fakeClient = {
      getPaymentRequest: vi.fn(async () => ({
        request_id: 'pr_restricted_1',
        revision: 3,
        state: 'paid',
      })),
    } as unknown as AlgaPayClient;

    const engine = new AlgaPaySyncEngine({
      store: mem.store,
      secrets: secrets.secrets,
      config: CONFIG,
      registry,
      clock: () => now,
      clientFactory: () => fakeClient,
    });

    const readCmd = await engine.enqueueCommand({
      tenant,
      connectionId: conn.connection_id,
      delegationId: delegation.delegation_id,
      operation: 'op.read_reconcile',
      idempotencyKey: 'idem_rr_1',
      payload: {},
    });
    const mutCmd = await engine.enqueueCommand({
      tenant,
      connectionId: conn.connection_id,
      delegationId: delegation.delegation_id,
      operation: 'op.mutation',
      idempotencyKey: 'idem_mut_1',
      payload: {},
    });

    const tick = await engine.dispatchOutbox(tenant, conn.connection_id);
    expect(tick).toMatchObject({ claimed: 2, succeeded: 1, deferred: 1, stoppedReason: null });
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(mutationSpy).not.toHaveBeenCalled();

    const readRow = (await mem.store.findCommandById(tenant, conn.connection_id, readCmd.command.command_id))!;
    const mutRow = (await mem.store.findCommandById(tenant, conn.connection_id, mutCmd.command.command_id))!;
    expect(readRow.status).toBe('succeeded');
    expect(mutRow.status).toBe('pending');
    expect(mutRow.last_error_code).toBe('connection_unusable');

    const updatedDel = (await mem.store.findDelegationById(tenant, delegation.delegation_id))!;
    expect(updatedDel.revision).toBe(3);
    expect(updatedDel.state).toBe('paid');
  });

  it('does not starve read_reconcile when a mutation is enqueued ahead of it on a restricted connection', async () => {
    const now = new Date('2026-12-13T12:00:00Z');
    const mem = createMemorySyncStore(() => now);
    const secrets = createMemorySecrets();
    const tenant = randomUUID();
    const { conn, mapping } = await seedReadyConnection(mem, secrets, tenant, now);

    const delegation = await mem.store.transaction(tenant, async (tx) => {
      await tx.update(tenant, conn.connection_id, { status: 'restricted', health: 'degraded' });
      return tx.insertDelegation(tenant, {
        connection_id: conn.connection_id,
        invoice_id: randomUUID(),
        mapping_id: mapping.mapping_id,
        merchant_ref: mapping.merchant_ref,
        provider: ALGAPAY_PROVIDER,
        remote_request_id: 'pr_restricted_hol_1',
        state: 'collection_pending',
        authority_expires_at: new Date(now.getTime() - 60_000),
      });
    });

    const mutationSpy = vi.fn(async () => undefined);
    const readSpy = vi.fn(async ({ client, route }: any) => {
      const pr = await client.getPaymentRequest(route.delegation.remote_request_id);
      return { delegationPatch: { revision: pr.revision, state: pr.state } };
    });

    const registry = createAlgaPaySyncHandlerRegistry();
    registry.registerCommandHandler({
      operation: 'op.mutation',
      category: 'mutation',
      execute: mutationSpy,
    });
    registry.registerCommandHandler({
      operation: 'op.read_reconcile',
      category: 'read_reconcile',
      requiredGrant: 'payment_requests:read',
      execute: readSpy,
    });

    const fakeClient = {
      getPaymentRequest: vi.fn(async () => ({
        request_id: 'pr_restricted_hol_1',
        revision: 4,
        state: 'paid',
      })),
    } as unknown as AlgaPayClient;

    const engine = new AlgaPaySyncEngine({
      store: mem.store,
      secrets: secrets.secrets,
      config: CONFIG,
      registry,
      clock: () => now,
      clientFactory: () => fakeClient,
    });

    // Enqueue mutation BEFORE read_reconcile
    const mutCmd = await engine.enqueueCommand({
      tenant,
      connectionId: conn.connection_id,
      delegationId: delegation.delegation_id,
      operation: 'op.mutation',
      idempotencyKey: 'idem_hol_mut_1',
      payload: {},
    });
    const readCmd = await engine.enqueueCommand({
      tenant,
      connectionId: conn.connection_id,
      delegationId: delegation.delegation_id,
      operation: 'op.read_reconcile',
      idempotencyKey: 'idem_hol_rr_1',
      payload: {},
    });

    const tick = await engine.dispatchOutbox(tenant, conn.connection_id);
    expect(tick).toMatchObject({ claimed: 2, succeeded: 1, deferred: 1, stoppedReason: null });
    expect(mutationSpy).not.toHaveBeenCalled();
    expect(readSpy).toHaveBeenCalledTimes(1);

    const mutRow = (await mem.store.findCommandById(tenant, conn.connection_id, mutCmd.command.command_id))!;
    const readRow = (await mem.store.findCommandById(tenant, conn.connection_id, readCmd.command.command_id))!;
    expect(mutRow.status).toBe('pending');
    expect(mutRow.last_error_code).toBe('connection_unusable');
    expect(readRow.status).toBe('succeeded');
    expect(mem.commands().filter((c) => c.status === 'in_flight')).toHaveLength(0);

    const updatedDel = (await mem.store.findDelegationById(tenant, delegation.delegation_id))!;
    expect(updatedDel.revision).toBe(4);
    expect(updatedDel.state).toBe('paid');
  });

  it.each(['restricted', 'pending_requirements'] as const)(
    'prevents cross-batch head-of-line starvation of read_reconcile on %s connections when mutations fill the batch limit',
    async (status) => {
      const now = new Date('2026-12-13T12:00:00Z');
      const mem = createMemorySyncStore(() => now);
      const secrets = createMemorySecrets();
      const tenant = randomUUID();
      const { conn, mapping } = await seedReadyConnection(mem, secrets, tenant, now);

      const delegation = await mem.store.transaction(tenant, async (tx) => {
        await tx.update(tenant, conn.connection_id, { status, health: 'degraded' });
        return tx.insertDelegation(tenant, {
          connection_id: conn.connection_id,
          invoice_id: randomUUID(),
          mapping_id: mapping.mapping_id,
          merchant_ref: mapping.merchant_ref,
          provider: ALGAPAY_PROVIDER,
          remote_request_id: `pr_${status}_batch_1`,
          state: 'collection_pending',
          authority_expires_at: new Date(now.getTime() - 60_000),
        });
      });

      const mutationSpy = vi.fn(async () => undefined);
      const readSpy = vi.fn(async ({ client, route }: any) => {
        const pr = await client.getPaymentRequest(route.delegation.remote_request_id);
        return { delegationPatch: { revision: pr.revision, state: pr.state } };
      });

      const registry = createAlgaPaySyncHandlerRegistry();
      registry.registerCommandHandler({
        operation: 'op.mutation',
        category: 'mutation',
        execute: mutationSpy,
      });
      registry.registerCommandHandler({
        operation: 'op.read_reconcile',
        category: 'read_reconcile',
        requiredGrant: 'payment_requests:read',
        execute: readSpy,
      });

      const fakeClient = {
        getPaymentRequest: vi.fn(async () => ({
          request_id: `pr_${status}_batch_1`,
          revision: 5,
          state: 'paid',
        })),
      } as unknown as AlgaPayClient;

      const engine = new AlgaPaySyncEngine({
        store: mem.store,
        secrets: secrets.secrets,
        config: CONFIG,
        registry,
        clock: () => now,
        clientFactory: () => fakeClient,
      });

      // Enqueue two mutations ahead of read_reconcile and dispatch with { limit: 1 }
      const mutCmd1 = await engine.enqueueCommand({
        tenant,
        connectionId: conn.connection_id,
        delegationId: delegation.delegation_id,
        operation: 'op.mutation',
        idempotencyKey: `idem_${status}_mut_1`,
        payload: {},
      });
      const mutCmd2 = await engine.enqueueCommand({
        tenant,
        connectionId: conn.connection_id,
        delegationId: delegation.delegation_id,
        operation: 'op.mutation',
        idempotencyKey: `idem_${status}_mut_2`,
        payload: {},
      });
      const readCmd = await engine.enqueueCommand({
        tenant,
        connectionId: conn.connection_id,
        delegationId: delegation.delegation_id,
        operation: 'op.read_reconcile',
        idempotencyKey: `idem_${status}_rr_1`,
        payload: {},
      });

      const tick = await engine.dispatchOutbox(tenant, conn.connection_id, { limit: 1 });
      expect(tick).toMatchObject({ claimed: 2, succeeded: 1, deferred: 1, stoppedReason: null });
      expect(mutationSpy).not.toHaveBeenCalled();
      expect(readSpy).toHaveBeenCalledTimes(1);

      const mutRow1 = (await mem.store.findCommandById(tenant, conn.connection_id, mutCmd1.command.command_id))!;
      const mutRow2 = (await mem.store.findCommandById(tenant, conn.connection_id, mutCmd2.command.command_id))!;
      const readRow = (await mem.store.findCommandById(tenant, conn.connection_id, readCmd.command.command_id))!;
      expect(mutRow1.status).toBe('pending');
      expect(mutRow1.last_error_code).toBe('connection_unusable');
      expect(mutRow2.status).toBe('pending');
      expect(readRow.status).toBe('succeeded');
      expect(mem.commands().filter((c) => c.status === 'in_flight')).toHaveLength(0);

      const updatedDel = (await mem.store.findDelegationById(tenant, delegation.delegation_id))!;
      expect(updatedDel.revision).toBe(5);
      expect(updatedDel.state).toBe('paid');
    },
  );

  it('returns clean skipped result from runConnectionSync when initialRepair hits fencing, revocation, or missing credentials', async () => {
    const now = new Date('2026-12-13T12:00:00Z');
    const mem = createMemorySyncStore(() => now);
    const secrets = createMemorySecrets();
    const tenant = randomUUID();
    const { conn } = await seedReadyConnection(mem, secrets, tenant, now);

    // Mark repair_required so runConnectionSync runs initialRepair first
    await mem.store.connectionTransaction(tenant, conn.connection_id, async (tx) => {
      await tx.update(tenant, conn.connection_id, {
        capabilities: {
          ...(conn.capabilities ?? {}),
          sync: { repair_required: true, repair_reason: 'sequence_gap' },
        },
      });
    });

    const fakeClient = {
      fetchCompleteSnapshot: vi.fn(async () => {
        throw new AlgaPayAuthError({
          status: 403,
          code: 'stale_writer_generation',
          message: 'fenced during snapshot',
        });
      }),
    } as unknown as AlgaPayClient;

    const engine = new AlgaPaySyncEngine({
      store: mem.store,
      secrets: secrets.secrets,
      config: CONFIG,
      clock: () => now,
      clientFactory: () => fakeClient,
    });

    const res = await engine.runConnectionSync(tenant, conn.connection_id);
    expect(res).toEqual({
      connectionId: conn.connection_id,
      skipped: true,
      skipReason: 'stale_writer_generation',
      initialRepair: null,
      poll: null,
      outbox: null,
    });
  });
});

describe('getAlgaPaySyncObservability', () => {
  it('computes accurate metrics without exposing payer PII or credentials', async () => {
    const now = new Date('2026-12-13T12:00:00Z');
    const mem = createMemorySyncStore(() => now);
    const secrets = createMemorySecrets();
    const tenant = randomUUID();
    const { conn, mapping } = await seedReadyConnection(mem, secrets, tenant, now);

    // Seed cursor, delegations (expired, expiring soon, terminal paid), commands, quarantined event, stuck reservation
    await mem.store.connectionTransaction(tenant, conn.connection_id, async (tx) => {
      await tx.upsertEventCursor(tenant, conn.connection_id, {
        cursor: 'evt_seq_42',
        last_sequence: 42,
        last_polled_at: new Date(now.getTime() - 5_000),
      });
      await tx.insertDelegation(tenant, {
        connection_id: conn.connection_id,
        invoice_id: randomUUID(),
        mapping_id: mapping.mapping_id,
        merchant_ref: mapping.merchant_ref,
        provider: ALGAPAY_PROVIDER,
        state: 'open',
        authority_expires_at: new Date(now.getTime() - 60_000), // expired
      });
      await tx.insertDelegation(tenant, {
        connection_id: conn.connection_id,
        invoice_id: randomUUID(),
        mapping_id: mapping.mapping_id,
        merchant_ref: mapping.merchant_ref,
        provider: ALGAPAY_PROVIDER,
        state: 'open',
        authority_expires_at: new Date(now.getTime() + 60 * 60 * 1000), // expiring soon (<4h)
      });
      await tx.insertDelegation(tenant, {
        connection_id: conn.connection_id,
        invoice_id: randomUUID(),
        mapping_id: mapping.mapping_id,
        merchant_ref: mapping.merchant_ref,
        provider: ALGAPAY_PROVIDER,
        state: 'paid',
        authority_expires_at: new Date(now.getTime() - 120_000), // terminal -> excluded
      });
      await tx.insertEventInbox(tenant, {
        connection_id: conn.connection_id,
        event_id: 'evt_q_1',
        sequence: 43,
        schema_version: 200,
        event_type: 'payment.succeeded',
        external_reference: 'inv_x',
        request_id: 'pr_x',
        request_revision: 1,
        occurred_at: now,
        payload: { payer_email: 'hidden@payer.test', _schema_version: '2.0' },
        status: 'quarantined',
        applied_at: null,
      });
      await tx.update(tenant, conn.connection_id, {
        capabilities: {
          ...(conn.capabilities ?? {}),
          sync: {
            repair_required: false,
            discrepancies: [
              {
                code: 'delegation_identity_mismatch',
                entity_type: 'delegation',
                entity_ref: 'del_1',
                detail: 'mismatch',
                detected_at: now.toISOString(),
              },
            ],
          },
        },
      });
    });

    mem.setCommandRaw({
      tenant,
      connection_id: conn.connection_id,
      command_id: randomUUID(),
      delegation_id: null,
      operation: 'op.pending',
      idempotency_key: 'idem_obs_1',
      payload: { email: 'secret-payer@example.com' },
      status: 'pending',
      attempt_count: 1,
      next_attempt_at: now,
      last_error_code: 'service_unavailable',
      completed_at: null,
      created_at: new Date(now.getTime() - 90_000),
      updated_at: now,
    });
    mem.setCommandRaw({
      tenant,
      connection_id: conn.connection_id,
      command_id: randomUUID(),
      delegation_id: null,
      operation: 'op.failed',
      idempotency_key: 'idem_obs_2',
      payload: {},
      status: 'failed',
      attempt_count: 1,
      next_attempt_at: now,
      last_error_code: 'validation_error',
      completed_at: null,
      created_at: new Date(now.getTime() - 30_000),
      updated_at: now,
    });

    mem.addReservation({
      tenant,
      connection_id: conn.connection_id,
      reservation_id: randomUUID(),
      delegation_id: randomUUID(),
      attempt_ref: 'att_stuck_1',
      revision: 1,
      amount_minor: 5000,
      currency_code: 'USD',
      status: 'confirmed',
      expires_at: new Date(now.getTime() - 120_000),
      resolved_at: null,
      created_at: new Date(now.getTime() - 300_000),
      updated_at: now,
    });

    const report = await getAlgaPaySyncObservability(mem.store, tenant, { clock: () => now });
    expect(report.connections).toHaveLength(1);
    const c = report.connections[0];
    expect(c.oldestPendingCommandAgeMs).toBe(90_000);
    expect(c.commands).toEqual({ pending: 1, inFlight: 0, parkedForCorrection: 1 });
    expect(c.lastCursor).toBe('evt_seq_42');
    expect(c.lastSequence).toBe(42);
    expect(c.authorityExpiry).toEqual({
      activeDelegations: 2,
      nearestExpiresAt: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
      expiredCount: 1,
      expiringSoonCount: 1,
    });
    expect(c.stuckConfirmations).toEqual({ count: 1, oldestAgeMs: 300_000 });
    expect(c.reconciliationDiscrepancies).toEqual({
      total: 3, // 1 quarantined event + 1 parked command + 1 snapshot discrepancy
      quarantinedEvents: 1,
      parkedCommands: 1,
      snapshotDiscrepancies: 1,
      openReviewDiscrepancies: 0,
      repairRequired: false,
      unknownFinancialSchemaBlocked: false,
      writerFenced: false,
      remoteRevokeNeedsReconciliation: false,
    });

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('hidden@payer.test');
    expect(serialized).not.toContain('secret-payer@example.com');
    expect(serialized).not.toContain('ap_sandbox_unit_access_token_12345');
    expect(serialized).not.toContain('ap_rt_sandbox_unit_refresh_token_12345');
  });
});
