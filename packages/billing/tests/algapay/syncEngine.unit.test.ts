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
  const reservations: AlgapayAttemptReservationRow[] = [];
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
    async listEventIdsInInbox(tenant: string, connectionId: string, eventIds: readonly string[]) {
      const found = new Set<string>();
      for (const id of eventIds) {
        if (inbox.has(inboxKey(tenant, connectionId, id))) found.add(id);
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
  };

  const store: AlgaPaySyncStore = {
    ...base.store,
    ...reads,
    async connectionTransaction(tenant, _connectionId, fn) {
      return base.store.transaction(tenant, async (baseTx) => {
        const snapCommands = new Map(commands);
        const snapInbox = new Map(inbox);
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
            const due = [...commands.values()]
              .filter(
                (c) =>
                  c.tenant === t &&
                  c.connection_id === connectionId &&
                  ((c.status === 'pending' && c.next_attempt_at.getTime() <= options.now.getTime()) ||
                    (c.status === 'in_flight' && c.updated_at.getTime() <= options.leaseCutoff.getTime())),
              )
              .sort(
                (a, b) =>
                  a.next_attempt_at.getTime() - b.next_attempt_at.getTime() ||
                  a.created_at.getTime() - b.created_at.getTime(),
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
        };
        try {
          return await fn(tx);
        } catch (err) {
          commands = snapCommands;
          inbox = snapInbox;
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
      markRepairRequired: true,
    });
    expect(
      classifyOutboxCommandError(new AlgaPayRateLimitError({ message: 'slow down', retryAfterMs: 12_000 })),
    ).toEqual({
      kind: 'transient',
      code: 'rate_limited',
      retryAfterMs: 12_000,
      markRepairRequired: false,
    });
    expect(
      classifyOutboxCommandError(
        new AlgaPayServerError({ status: 503, code: 'service_unavailable', message: 'busy' }),
      ),
    ).toEqual({
      kind: 'transient',
      code: 'service_unavailable',
      retryAfterMs: null,
      markRepairRequired: false,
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
