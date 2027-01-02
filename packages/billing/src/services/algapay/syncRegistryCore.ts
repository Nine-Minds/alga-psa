import type { AdjustmentAccountingConnections } from '../accountingSync/algapayAccounting';
import type { Knex } from 'knex';
import type {
  AlgaPayClient,
  AlgaPayCompleteSnapshot,
  AlgaPayConflictError,
  AlgaPayEventEnvelope,
  AlgaPayGrant,
  EnabledCapabilities,
  PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import type { AlgapayCommandOutboxRow, AlgapayInvoiceDelegationRow } from '@alga-psa/db';
import type { AlgapayDelegationReconciliationPatch } from './connectionStore';
import type { ResolvedAlgaPayRoute } from './routing';
import type { AlgaPayCommandCategory } from './syncPolicy';
import type { AlgaPaySyncStore, AlgaPaySyncTx } from './syncStore';
import type { AlgaPayServerConfig } from './connectionConfig';

/**
 * Typed handler registry core for the AlgaPay outbound sync engine (plan pl-9b55ce36, slice S5).
 *
 * Later slices (S7–S11) plug command handlers, event handlers, and snapshot reconcilers into
 * this registry without modifying the sync engine. S5 itself registers zero business handlers.
 */

export interface AlgaPayCommandHandlerContext {
  tenant: string;
  connectionId: string;
  command: AlgapayCommandOutboxRow;
  client: AlgaPayClient;
  route: ResolvedAlgaPayRoute;
  store: AlgaPaySyncStore;
  referenceConfig?: Pick<AlgaPayServerConfig, 'environment' | 'installationId'>;
  clock: () => Date;
  externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string;
  /** `alga-pay` decision resolved before dispatch; undefined when the caller did not supply one. */
  collectionEnabled?: boolean;
  /** True when the `alga-pay` flag lookup failed and could not be determined. */
  collectionUnknown?: boolean;
}

export interface AlgaPayCommandExecutionResult {
  outcome?: 'succeeded' | 'defer' | 'park' | 'cancelled';
  errorCode?: string;
  delayMs?: number;
  detail?: string;
  delegationPatch?: AlgapayDelegationReconciliationPatch;
}

export type AlgaPayConflictResolution =
  | {
      outcome: 'succeeded';
      delegationPatch?: AlgapayDelegationReconciliationPatch;
    }
  | {
      outcome: 'cancelled';
      errorCode?: string;
      delegationPatch?: AlgapayDelegationReconciliationPatch;
    }
  | {
      outcome: 'retry';
      delayMs?: number;
      errorCode?: string;
      payload?: Record<string, unknown>;
      delegationPatch?: AlgapayDelegationReconciliationPatch;
    }
  | {
      outcome: 'park';
      errorCode: string;
      detail?: string;
      delegationPatch?: AlgapayDelegationReconciliationPatch;
    };

export interface AlgaPayCommandHandler {
  /** Outbox `operation` key (e.g. "payment_request.create", "payment_request.renew"). */
  operation: string;
  /** Semantic category used by pre-dispatch authority/offline/sync gates. Defaults to 'mutation'. */
  category?: AlgaPayCommandCategory;
  /** Optional AlgaPay grants checked by `AlgaPayPublishGate`. */
  requiredGrant?: AlgaPayGrant | readonly AlgaPayGrant[];
  /** Optional AlgaPay capabilities checked by `AlgaPayPublishGate`. */
  requiredCapability?: keyof EnabledCapabilities | ReadonlyArray<keyof EnabledCapabilities>;
  /** Override whether delegation `authority_expires_at > now` is required before execution. */
  requiresUsableAuthority?: boolean;
  /** Override whether incoming events/snapshot must be synced before execution. */
  requiresSyncedState?: boolean;
  /** Optional extractor returning the remote request ID for 409 canonical state fetches. */
  getRemoteRequestId?: (
    command: AlgapayCommandOutboxRow,
    route: ResolvedAlgaPayRoute,
  ) => string | null | undefined;
  /** Executes the outbound operation using the publish-gated client and resolved route. */
  execute: (ctx: AlgaPayCommandHandlerContext) => Promise<AlgaPayCommandExecutionResult | void>;
  /**
   * Optional 409 conflict resolver invoked with canonical remote state from `error.currentState`
   * and/or `GET /v1/payment-requests/{id}`. If omitted, 409 conflicts are parked for correction.
   */
  onConflict?: (
    ctx: AlgaPayCommandHandlerContext,
    error: AlgaPayConflictError,
    currentState: PaymentRequest | Record<string, unknown> | null,
  ) => Promise<AlgaPayConflictResolution>;
  /**
   * Optional hook for a command the engine ends as `failed` or `cancelled`, whatever
   * the cause, including before `execute` runs. `tx` is the transaction writing that status.
   */
  onAbandoned?: (ctx: {
    tenant: string;
    connectionId: string;
    command: AlgapayCommandOutboxRow;
    tx: AlgaPaySyncTx;
    clock: () => Date;
  }) => Promise<void>;
}

export interface AlgaPayEventHandlerContext {
  accountingConnections?: AdjustmentAccountingConnections;
  tenant: string;
  connectionId: string;
  event: AlgaPayEventEnvelope;
  /** Active transaction shared with inbox insertion and cursor advancement. */
  tx: AlgaPaySyncTx;
  clock: () => Date;
  /** Non-transaction root Knex handle for post-commit callbacks when available. */
  rootKnex?: Knex;
  collectionEnabled?: boolean;
  collectionUnknown?: boolean;
  /** Optional resolver mapping a local delegation row to its remote `external_reference`. */
  externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string;
  /**
   * Registers a side-effect callback (workflow events, accounting sync push, terminal
   * notifications) that executes strictly AFTER the enclosing DB transaction commits.
   * Never invoked if the transaction rolls back.
   */
  onAfterCommit?: (callback: () => Promise<void>) => void;
}

export type AlgaPayEventHandlerOutcome =
  | void
  | { status: 'applied' }
  | { status: 'ignored' }
  | { status: 'quarantined'; discrepancyCode: string; detail: string };

export type AlgaPayEventHandler = (
  ctx: AlgaPayEventHandlerContext,
) => Promise<AlgaPayEventHandlerOutcome>;

export interface AlgaPaySnapshotDiscrepancyInput {
  code: string;
  entityType: 'delegation' | 'event' | 'command' | 'snapshot';
  entityRef: string;
  detail: string;
}

export interface AlgaPaySnapshotReconcilerContext {
  accountingConnections?: AdjustmentAccountingConnections;
  tenant: string;
  connectionId: string;
  snapshot: AlgaPayCompleteSnapshot;
  /** Active transaction shared with delegation reconciliation and cursor advancement. */
  tx: AlgaPaySyncTx;
  clock: () => Date;
  /** Records a non-secret reconciliation discrepancy without aborting the snapshot transaction. */
  recordDiscrepancy: (input: AlgaPaySnapshotDiscrepancyInput) => void;
  /** Non-transaction root Knex handle for post-commit callbacks when available. */
  rootKnex?: Knex;
  collectionEnabled?: boolean;
  collectionUnknown?: boolean;
  /** Optional resolver mapping a local delegation row to its remote `external_reference`. */
  externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string;
  /**
   * Registers a side-effect callback executed strictly AFTER the snapshot transaction commits.
   */
  onAfterCommit?: (callback: () => Promise<void>) => void;
}

export type AlgaPaySnapshotReconciler = (
  ctx: AlgaPaySnapshotReconcilerContext,
) => Promise<void>;

export interface RegisterHandlerOptions {
  replace?: boolean;
}

export class AlgaPaySyncHandlerRegistry {
  private readonly commandHandlers = new Map<string, AlgaPayCommandHandler>();
  private readonly exactEventHandlers = new Map<string, AlgaPayEventHandler>();
  private readonly prefixEventHandlers = new Map<string, AlgaPayEventHandler>();
  private fallbackEventHandler: AlgaPayEventHandler | null = null;
  private readonly snapshotReconcilers = new Map<string, AlgaPaySnapshotReconciler>();

  registerCommandHandler(handler: AlgaPayCommandHandler, options: RegisterHandlerOptions = {}): this {
    const op = handler.operation.trim();
    if (!op) {
      throw new Error('AlgaPaySyncHandlerRegistry: command handler operation must be non-empty.');
    }
    if (!options.replace && this.commandHandlers.has(op)) {
      throw new Error(`AlgaPaySyncHandlerRegistry: duplicate command handler for operation "${op}".`);
    }
    this.commandHandlers.set(op, { ...handler, operation: op });
    return this;
  }

  getCommandHandler(operation: string): AlgaPayCommandHandler | undefined {
    return this.commandHandlers.get(operation);
  }

  listCommandOperations(): string[] {
    return [...this.commandHandlers.keys()];
  }

  listCommandOperationsByCategory(category: AlgaPayCommandCategory): string[] {
    const operations: string[] = [];
    for (const [operation, handler] of this.commandHandlers.entries()) {
      if ((handler.category ?? 'mutation') === category) {
        operations.push(operation);
      }
    }
    return operations;
  }

  registerEventHandler(
    eventType: string,
    handler: AlgaPayEventHandler,
    options: RegisterHandlerOptions = {},
  ): this {
    const key = eventType.trim();
    if (!key) {
      throw new Error('AlgaPaySyncHandlerRegistry: eventType must be non-empty.');
    }
    if (key === '*') {
      return this.registerEventFallbackHandler(handler, options);
    }
    if (key.endsWith('*')) {
      return this.registerEventPrefixHandler(key.slice(0, -1), handler, options);
    }
    if (!options.replace && this.exactEventHandlers.has(key)) {
      throw new Error(`AlgaPaySyncHandlerRegistry: duplicate event handler for "${key}".`);
    }
    this.exactEventHandlers.set(key, handler);
    return this;
  }

  registerEventPrefixHandler(
    prefix: string,
    handler: AlgaPayEventHandler,
    options: RegisterHandlerOptions = {},
  ): this {
    const key = prefix.trim();
    if (!key) {
      throw new Error('AlgaPaySyncHandlerRegistry: event prefix must be non-empty.');
    }
    if (!options.replace && this.prefixEventHandlers.has(key)) {
      throw new Error(`AlgaPaySyncHandlerRegistry: duplicate event prefix handler for "${key}".`);
    }
    this.prefixEventHandlers.set(key, handler);
    return this;
  }

  registerEventFallbackHandler(
    handler: AlgaPayEventHandler,
    options: RegisterHandlerOptions = {},
  ): this {
    if (!options.replace && this.fallbackEventHandler) {
      throw new Error('AlgaPaySyncHandlerRegistry: duplicate fallback event handler.');
    }
    this.fallbackEventHandler = handler;
    return this;
  }

  /**
   * Resolves the most specific event handler for `eventType`:
   * exact match -> longest matching prefix -> wildcard fallback -> undefined.
   */
  resolveEventHandler(eventType: string): AlgaPayEventHandler | undefined {
    const exact = this.exactEventHandlers.get(eventType);
    if (exact) return exact;

    let bestPrefix = '';
    let bestHandler: AlgaPayEventHandler | undefined;
    for (const [prefix, handler] of this.prefixEventHandlers.entries()) {
      if (eventType.startsWith(prefix) && prefix.length > bestPrefix.length) {
        bestPrefix = prefix;
        bestHandler = handler;
      }
    }
    if (bestHandler) return bestHandler;

    return this.fallbackEventHandler ?? undefined;
  }

  registerSnapshotReconciler(
    name: string,
    reconciler: AlgaPaySnapshotReconciler,
    options: RegisterHandlerOptions = {},
  ): this {
    const key = name.trim();
    if (!key) {
      throw new Error('AlgaPaySyncHandlerRegistry: snapshot reconciler name must be non-empty.');
    }
    if (!options.replace && this.snapshotReconcilers.has(key)) {
      throw new Error(`AlgaPaySyncHandlerRegistry: duplicate snapshot reconciler "${key}".`);
    }
    this.snapshotReconcilers.set(key, reconciler);
    return this;
  }

  listSnapshotReconcilers(): Array<{ name: string; reconciler: AlgaPaySnapshotReconciler }> {
    return [...this.snapshotReconcilers.entries()].map(([name, reconciler]) => ({
      name,
      reconciler,
    }));
  }
}

export function createAlgaPaySyncHandlerRegistry(): AlgaPaySyncHandlerRegistry {
  return new AlgaPaySyncHandlerRegistry();
}
