import {
  AlgaPayAuthError,
  AlgaPayConflictError,
  type AlgaPayClient,
  type AlgaPayGrant,
  type AlgaPayRetryConfig,
  type ConnectionCredentials,
  type EnabledCapabilities,
} from '@alga-psa/shared/lib/algapay';
import type {
  AlgapayConnectionRow,
  AlgapayInvoiceDelegationRow,
  AlgapayMerchantMappingRow,
} from '@alga-psa/db';
import {
  createAlgaPayClient,
  deriveInstallationRef,
  type AlgaPayServerConfig,
} from './connectionConfig';
import type {
  AlgaPayConnectionReads,
  AlgaPayConnectionStore,
  AlgaPayConnectionTx,
} from './connectionStore';
import {
  assertDelegationMatchesMapping,
  assertDelegationRoutingImmutable,
  type PinnedAlgaPayRoute,
  type ResolvedAlgaPayRoute,
} from './routing';
import {
  AlgaPayConnectionError,
  AlgaPayPublishGateError,
  algaPayCredentialsSecretName,
  algaPayPollHandleSecretName,
  type AlgaPaySecretStore,
} from './types';

/**
 * Single canonical outbound publish gate and stale-writer fence (plan pl-9b55ce36, slice S4).
 *
 * Every outbound command (S5 outbox worker, S7 invoice finalization delegation creation, etc.)
 * passes through this gate:
 * - Pure-local check (`assertAlgaPayPublishAllowed`, `resolveNewInvoiceRoute`,
 *   `resolveExistingDelegationRoute`, `pinInvoiceDelegation`): zero network calls; safe inside
 *   S7's invoice-finalization DB transaction.
 * - Remote execution wrapper (`AlgaPayPublishGate` / `withAlgaPayPublishGate`): runs the same
 *   local gate, attaches credentials + `X-Writer-Generation`, and fences the local connection/mapping
 *   immediately on remote `403 stale_writer_generation` or `403 connection_revoked`.
 */

const TOKEN_SKEW_MS = 30_000;

export interface AlgaPayPublishGateCheckInput {
  tenant: string;
  /** Target connection id (optional when resolving tenant default or existing delegation). */
  connectionId?: string;
  /** Target merchant mapping id (optional when resolving tenant default or existing delegation). */
  mappingId?: string;
  /** Existing delegation id whose pinned route must be enforced. */
  delegationId?: string;
  /** Alternative to `delegationId`: look up an existing delegation by invoice id. */
  invoiceId?: string;
  /** Optional pinned merchant_ref expectation to assert immutability against. */
  merchantRef?: string;
  /** Optional pinned provider expectation to assert immutability against. */
  provider?: string;
  /**
   * Caller's local/expected writer generation. If strictly less than the active mapping's
   * `writer_generation`, the gate refuses locally with `stale_writer_generation`.
   */
  writerGeneration?: number;
  /** Optional AlgaPay grant(s) required for the operation (CONTRACT §3). */
  requiredGrant?: AlgaPayGrant | readonly AlgaPayGrant[];
  /** Optional AlgaPay capability/capabilities required for the operation (CONTRACT §3). */
  requiredCapability?: keyof EnabledCapabilities | ReadonlyArray<keyof EnabledCapabilities>;
}

export interface AlgaPayRouteCheckOptions {
  writerGeneration?: number;
  requiredGrant?: AlgaPayGrant | readonly AlgaPayGrant[];
  requiredCapability?: keyof EnabledCapabilities | ReadonlyArray<keyof EnabledCapabilities>;
}

export interface PinInvoiceDelegationInput {
  tenant: string;
  invoiceId: string;
  /** Optional explicit route to pin (defaults to resolving the tenant's active default merchant). */
  route?: Partial<PinnedAlgaPayRoute>;
  /** Initial state (defaults to 'pending'). */
  state?: string;
  /** Initial revision (defaults to 1). */
  revision?: number;
  /** Initial effective amount confirmed remotely (defaults to null until published). */
  effectiveAmountMinor?: number | null;
  /** Initial local balance awaiting publish (minor units). */
  pendingAmountMinor?: number | null;
  writerGeneration?: number;
  requiredGrant?: AlgaPayGrant | readonly AlgaPayGrant[];
  requiredCapability?: keyof EnabledCapabilities | ReadonlyArray<keyof EnabledCapabilities>;
}

export interface AlgaPayPublishGateDeps {
  store: AlgaPayConnectionStore;
  secrets: AlgaPaySecretStore;
  config: AlgaPayServerConfig;
  clock?: () => Date;
  /**
   * When true, forces single-attempt HTTP requests (`retry: { maxAttempts: 1 }`) on the
   * default `AlgaPayClient` so callers implementing GET-before-retry recovery (e.g. S8
   * delegated delivery dispatch) catch the very first ambiguous transport/gateway failure.
   */
  singleAttempt?: boolean;
  /** Optional explicit client retry policy forwarded to `createAlgaPayClient` / `clientFactory`. */
  clientRetry?: AlgaPayRetryConfig;
  /** Optional fetch implementation forwarded to `createAlgaPayClient` when `clientFactory` is unset. */
  fetch?: typeof globalThis.fetch;
  /** Override for tests (e.g. point at the S1 simulator). */
  clientFactory?: (
    accessToken?: string,
    options?: { writerGeneration?: number; retry?: AlgaPayRetryConfig },
  ) => AlgaPayClient;
}

export interface AlgaPayPublishExecutionContext {
  client: AlgaPayClient;
  route: ResolvedAlgaPayRoute;
}

function toArray<T>(value: T | readonly T[] | undefined): readonly T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? (value as readonly T[]) : [value as T];
}

type ReadableStore = Pick<
  AlgaPayConnectionReads,
  | 'findById'
  | 'listConnections'
  | 'listMappings'
  | 'findMappingById'
  | 'findDefaultMapping'
  | 'findDelegationById'
  | 'findDelegationByInvoiceId'
>;

/**
 * Pure-local canonical publish gate (no network calls).
 *
 * Enforces in one place:
 *  1. Tenant isolation (all lookups are strictly tenant-scoped; cross-tenant IDs fail `not_found`).
 *  2. Immutable delegation routing (never silently falls back to tenant default or allows re-routing).
 *  3. Connection existence, usability, revocation, and `remote_revoke_pending`.
 *  4. Local writer-fence marker (`capabilities.writer_fenced`).
 *  5. Installation identity match (`connection.installation_ref === deriveInstallationRef(config)`).
 *  6. Mapping active status and transfer reconciliation completion (`status === 'active'`, no pending transfer).
 *  7. Local writer-generation monotonicity (refuses if caller presents `< mapping.writer_generation`).
 *  8. Optional grant and capability checks (`connection.grants.granted`, `connection.capabilities.enabled`).
 */
export async function assertAlgaPayPublishAllowed(
  reads: ReadableStore,
  config: Pick<AlgaPayServerConfig, 'installationId' | 'environment'>,
  input: AlgaPayPublishGateCheckInput,
): Promise<ResolvedAlgaPayRoute> {
  const { tenant } = input;

  // 1. Load delegation (if requested) strictly within tenant scope.
  let delegation: AlgapayInvoiceDelegationRow | undefined;
  if (input.delegationId !== undefined) {
    const found = await reads.findDelegationById(tenant, input.delegationId);
    if (!found) {
      throw new AlgaPayPublishGateError('not_found', 'AlgaPay invoice delegation not found.', {
        delegationId: input.delegationId,
      });
    }
    if (input.invoiceId !== undefined && found.invoice_id !== input.invoiceId) {
      throw new AlgaPayPublishGateError(
        'immutable_routing',
        'Delegation does not belong to the specified invoice.',
        {
          connectionId: found.connection_id,
          mappingId: found.mapping_id,
          delegationId: found.delegation_id,
        },
      );
    }
    delegation = found;
  } else if (input.invoiceId !== undefined) {
    const found = await reads.findDelegationByInvoiceId(tenant, input.invoiceId);
    if (!found) {
      throw new AlgaPayPublishGateError('not_found', 'AlgaPay invoice delegation not found for invoice.');
    }
    delegation = found;
  }

  // 2. If delegation exists, verify any caller-supplied routing targets match its immutable pinned route.
  if (delegation) {
    assertDelegationRoutingImmutable(delegation, {
      connectionId: input.connectionId,
      mappingId: input.mappingId,
      merchantRef: input.merchantRef,
      provider: input.provider,
    });
  }

  // 3. Resolve mapping and connection strictly within tenant scope.
  let mapping: AlgapayMerchantMappingRow | null = null;
  let connection: AlgapayConnectionRow | null = null;

  if (delegation) {
    mapping = await reads.findMappingById(tenant, delegation.mapping_id);
    connection = await reads.findById(tenant, delegation.connection_id);
    if (!connection) {
      throw new AlgaPayPublishGateError('not_found', 'AlgaPay connection not found for delegation.', {
        connectionId: delegation.connection_id,
        mappingId: delegation.mapping_id,
        delegationId: delegation.delegation_id,
      });
    }
    if (!mapping) {
      throw new AlgaPayPublishGateError('not_found', 'AlgaPay merchant mapping not found for delegation.', {
        connectionId: delegation.connection_id,
        mappingId: delegation.mapping_id,
        delegationId: delegation.delegation_id,
      });
    }
    assertDelegationMatchesMapping(delegation, mapping);
  } else if (input.mappingId !== undefined) {
    mapping = await reads.findMappingById(tenant, input.mappingId);
    if (!mapping) {
      throw new AlgaPayPublishGateError('not_found', 'AlgaPay merchant mapping not found.', {
        mappingId: input.mappingId,
      });
    }
    if (input.connectionId !== undefined && mapping.connection_id !== input.connectionId) {
      throw new AlgaPayPublishGateError(
        'immutable_routing',
        'Specified mapping does not belong to the specified connection.',
        { connectionId: input.connectionId, mappingId: input.mappingId },
      );
    }
    connection = await reads.findById(tenant, mapping.connection_id);
    if (!connection) {
      throw new AlgaPayPublishGateError('not_found', 'AlgaPay connection not found.', {
        connectionId: mapping.connection_id,
        mappingId: mapping.mapping_id,
      });
    }
  } else if (input.connectionId !== undefined) {
    connection = await reads.findById(tenant, input.connectionId);
    if (!connection) {
      throw new AlgaPayPublishGateError('not_found', 'AlgaPay connection not found.', {
        connectionId: input.connectionId,
      });
    }
    const connMappings = await reads.listMappings(tenant, { connectionId: connection.connection_id });
    if (connMappings.length === 0) {
      // Check connection-level blockers first (revoked/fenced/identity) so the error is maximally informative.
      assertConnectionEligibleForPublish(connection, config);
      throw new AlgaPayPublishGateError(
        'no_default_merchant',
        'No merchant mapping exists for the specified AlgaPay connection.',
        { connectionId: connection.connection_id, connectionStatus: connection.status },
      );
    }
    mapping =
      connMappings.find((m) => m.is_default && m.status === 'active') ??
      connMappings.find((m) => m.status === 'active') ??
      connMappings.find((m) => m.status === 'transferring') ??
      connMappings[0];
  } else {
    // Resolve tenant's active default merchant mapping.
    mapping = await reads.findDefaultMapping(tenant);
    if (!mapping) {
      const connections = await reads.listConnections(tenant);
      if (connections.length === 0) {
        throw new AlgaPayPublishGateError('not_connected', 'AlgaPay is not connected for this tenant.');
      }
      const allMappings = await reads.listMappings(tenant);
      if (allMappings.some((m) => m.status === 'transferring') || connections.some((c) => !!c.capabilities?.transfer)) {
        throw new AlgaPayPublishGateError(
          'transfer_reconciliation_pending',
          'AlgaPay installation transfer is in progress; outbound publishes are blocked until reconciliation completes.',
        );
      }
      const latest = connections[0];
      if (latest.capabilities?.writer_fenced) {
        throw new AlgaPayPublishGateError(
          'stale_writer_generation',
          'AlgaPay installation is fenced as a stale writer; complete authorized transfer before publishing.',
          { connectionId: latest.connection_id, connectionStatus: latest.status },
        );
      }
      if (latest.capabilities?.remote_revoke_pending) {
        throw new AlgaPayPublishGateError(
          'remote_revoke_pending',
          'AlgaPay connection has a pending remote revocation; outbound publishes are refused.',
          { connectionId: latest.connection_id, connectionStatus: latest.status },
        );
      }
      if (latest.revoked_at || latest.status === 'disconnected') {
        throw new AlgaPayPublishGateError(
          'connection_revoked',
          'AlgaPay connection has been revoked; outbound publishes are refused.',
          { connectionId: latest.connection_id, connectionStatus: latest.status },
        );
      }
      throw new AlgaPayPublishGateError(
        'no_default_merchant',
        'No active default AlgaPay merchant mapping is configured for this tenant.',
        { connectionId: latest.connection_id, connectionStatus: latest.status },
      );
    }
    connection = await reads.findById(tenant, mapping.connection_id);
    if (!connection) {
      throw new AlgaPayPublishGateError('not_found', 'AlgaPay connection not found for default merchant.', {
        connectionId: mapping.connection_id,
        mappingId: mapping.mapping_id,
      });
    }
  }

  // Enforce caller-supplied merchant_ref / provider expectations uniformly across all non-delegation branches.
  if (!delegation) {
    if (input.merchantRef !== undefined && mapping.merchant_ref !== input.merchantRef) {
      throw new AlgaPayPublishGateError(
        'immutable_routing',
        'Specified merchant_ref does not match the resolved merchant mapping.',
        { connectionId: connection.connection_id, mappingId: mapping.mapping_id },
      );
    }
    if (input.provider !== undefined && mapping.provider !== input.provider) {
      throw new AlgaPayPublishGateError(
        'immutable_routing',
        'Specified provider does not match the resolved merchant mapping.',
        { connectionId: connection.connection_id, mappingId: mapping.mapping_id },
      );
    }
  }

  const meta = {
    connectionId: connection.connection_id,
    mappingId: mapping.mapping_id,
    delegationId: delegation?.delegation_id,
    connectionStatus: connection.status,
  };

  // 4. Connection revocation, local writer fence, and installation identity.
  assertConnectionEligibleForPublish(connection, config, meta);

  // 5. Mapping status & transfer reconciliation.
  if (connection.capabilities?.transfer || mapping.status === 'transferring') {
    throw new AlgaPayPublishGateError(
      'transfer_reconciliation_pending',
      'AlgaPay merchant mapping is transferring; outbound publishes are blocked until snapshot reconciliation succeeds.',
      meta,
    );
  }
  if (mapping.status !== 'active') {
    throw new AlgaPayPublishGateError(
      'mapping_not_active',
      `AlgaPay merchant mapping is ${mapping.status}; outbound publishes require an active mapping.`,
      meta,
    );
  }

  // 6. Connection readiness.
  if (connection.status !== 'ready') {
    throw new AlgaPayPublishGateError(
      'connection_unusable',
      `AlgaPay connection is ${connection.status}; outbound publishes require a ready connection.`,
      meta,
    );
  }

  // 7. Local writer-generation fencing.
  const activeWriterGeneration = mapping.writer_generation;
  const connectionWriterGeneration = connection.capabilities?.writer_generation;
  if (
    typeof connectionWriterGeneration === 'number' &&
    connectionWriterGeneration > activeWriterGeneration
  ) {
    throw new AlgaPayPublishGateError(
      'stale_writer_generation',
      `Mapping writer generation ${activeWriterGeneration} trails connection writer generation ${connectionWriterGeneration}.`,
      {
        ...meta,
        expectedWriterGeneration: activeWriterGeneration,
        activeWriterGeneration: connectionWriterGeneration,
      },
    );
  }
  if (input.writerGeneration !== undefined) {
    if (!Number.isInteger(input.writerGeneration) || input.writerGeneration < 1) {
      throw new AlgaPayPublishGateError(
        'stale_writer_generation',
        `Invalid writer generation ${String(input.writerGeneration)}.`,
        { ...meta, expectedWriterGeneration: input.writerGeneration, activeWriterGeneration },
      );
    }
    if (input.writerGeneration < activeWriterGeneration) {
      throw new AlgaPayPublishGateError(
        'stale_writer_generation',
        `Stale writer generation ${input.writerGeneration} is fenced by active writer generation ${activeWriterGeneration}.`,
        { ...meta, expectedWriterGeneration: input.writerGeneration, activeWriterGeneration },
      );
    }
  }

  // 8. Optional grants and capabilities (CONTRACT §3).
  const granted = new Set(connection.grants?.granted ?? []);
  for (const grant of toArray(input.requiredGrant)) {
    if (!granted.has(grant)) {
      throw new AlgaPayPublishGateError(
        'missing_grant',
        `AlgaPay connection is missing required grant "${grant}".`,
        meta,
      );
    }
  }
  const enabled = connection.capabilities?.enabled ?? {};
  for (const capability of toArray(input.requiredCapability)) {
    if (enabled[capability] !== true) {
      throw new AlgaPayPublishGateError(
        'capability_disabled',
        `AlgaPay capability "${capability}" is disabled on this connection.`,
        meta,
      );
    }
  }

  return {
    tenant,
    connectionId: connection.connection_id,
    mappingId: mapping.mapping_id,
    merchantRef: mapping.merchant_ref,
    provider: mapping.provider,
    writerGeneration: activeWriterGeneration,
    connection,
    mapping,
    ...(delegation ? { delegation } : {}),
  };
}

function assertConnectionEligibleForPublish(
  connection: AlgapayConnectionRow,
  config: Pick<AlgaPayServerConfig, 'installationId' | 'environment'>,
  meta: { connectionId?: string; mappingId?: string; delegationId?: string } = {},
): void {
  const errMeta = {
    connectionId: connection.connection_id,
    connectionStatus: connection.status,
    ...meta,
  };
  if (connection.capabilities?.remote_revoke_pending) {
    throw new AlgaPayPublishGateError(
      'remote_revoke_pending',
      'AlgaPay connection has a pending remote revocation; outbound publishes are refused.',
      errMeta,
    );
  }
  if (connection.revoked_at || connection.status === 'disconnected') {
    throw new AlgaPayPublishGateError(
      'connection_revoked',
      'AlgaPay connection has been revoked; outbound publishes are refused.',
      errMeta,
    );
  }
  if (connection.capabilities?.writer_fenced) {
    throw new AlgaPayPublishGateError(
      'stale_writer_generation',
      'AlgaPay connection is fenced as a stale writer; complete authorized transfer before publishing.',
      {
        ...errMeta,
        expectedWriterGeneration: connection.capabilities.writer_fenced.local_writer_generation,
      },
    );
  }
  const expectedInstallationRef = deriveInstallationRef(config);
  if (connection.installation_ref !== expectedInstallationRef) {
    throw new AlgaPayPublishGateError(
      'identity_mismatch',
      'AlgaPay connection belongs to a different installation; complete authorized installation transfer before publishing.',
      errMeta,
    );
  }
}

/**
 * Resolves the active default merchant route for a NEW invoice obligation (S7 finalization).
 * Pure local check: zero network calls; passes through the canonical publish gate.
 */
export async function resolveNewInvoiceRoute(
  reads: ReadableStore,
  config: Pick<AlgaPayServerConfig, 'installationId' | 'environment'>,
  tenant: string,
  options: AlgaPayRouteCheckOptions = {},
): Promise<ResolvedAlgaPayRoute> {
  return assertAlgaPayPublishAllowed(reads, config, {
    tenant,
    writerGeneration: options.writerGeneration,
    requiredGrant: options.requiredGrant,
    requiredCapability: options.requiredCapability,
  });
}

/**
 * Resolves the route strictly from an EXISTING delegation's pinned `(connection_id, mapping_id,
 * merchant_ref, provider)`. Never falls back to the tenant's current default merchant.
 */
export async function resolveExistingDelegationRoute(
  reads: ReadableStore,
  config: Pick<AlgaPayServerConfig, 'installationId' | 'environment'>,
  tenant: string,
  selector: { delegationId: string } | { invoiceId: string },
  options: AlgaPayRouteCheckOptions = {},
): Promise<ResolvedAlgaPayRoute> {
  return assertAlgaPayPublishAllowed(reads, config, {
    tenant,
    ...selector,
    writerGeneration: options.writerGeneration,
    requiredGrant: options.requiredGrant,
    requiredCapability: options.requiredCapability,
  });
}

/**
 * Pins a new invoice delegation inside a tenant-scoped transaction, or verifies idempotency for an
 * already-pinned invoice. Explicitly rejects any attempt to re-route an existing invoice delegation
 * to a different connection, mapping, merchant_ref, or provider with `immutable_routing`.
 */
export async function pinInvoiceDelegationInTx(
  tx: AlgaPayConnectionTx,
  config: Pick<AlgaPayServerConfig, 'installationId' | 'environment'>,
  input: PinInvoiceDelegationInput,
): Promise<{ delegation: AlgapayInvoiceDelegationRow; route: ResolvedAlgaPayRoute; created: boolean }> {
  const existing = await tx.findDelegationByInvoiceId(input.tenant, input.invoiceId);
  if (existing) {
    if (input.route) {
      assertDelegationRoutingImmutable(existing, input.route);
    }
    const route = await assertAlgaPayPublishAllowed(tx, config, {
      tenant: input.tenant,
      delegationId: existing.delegation_id,
      writerGeneration: input.writerGeneration,
      requiredGrant: input.requiredGrant,
      requiredCapability: input.requiredCapability,
    });
    return { delegation: existing, route, created: false };
  }

  const route = await assertAlgaPayPublishAllowed(tx, config, {
    tenant: input.tenant,
    connectionId: input.route?.connectionId,
    mappingId: input.route?.mappingId,
    merchantRef: input.route?.merchantRef,
    provider: input.route?.provider,
    writerGeneration: input.writerGeneration,
    requiredGrant: input.requiredGrant,
    requiredCapability: input.requiredCapability,
  });

  const delegation = await tx.insertDelegation(input.tenant, {
    connection_id: route.connectionId,
    invoice_id: input.invoiceId,
    mapping_id: route.mappingId,
    merchant_ref: route.merchantRef,
    provider: route.provider,
    revision: input.revision ?? 1,
    state: input.state ?? 'pending',
    writer_generation: route.writerGeneration,
    ...(input.effectiveAmountMinor !== undefined
      ? { effective_amount_minor: input.effectiveAmountMinor }
      : {}),
    ...(input.pendingAmountMinor !== undefined
      ? { pending_amount_minor: input.pendingAmountMinor }
      : {}),
  });

  return { delegation, route: { ...route, delegation }, created: true };
}

/** Convenience wrapper that runs `pinInvoiceDelegationInTx` inside a tenant-locked store transaction. */
export async function pinInvoiceDelegation(
  store: AlgaPayConnectionStore,
  config: Pick<AlgaPayServerConfig, 'installationId' | 'environment'>,
  input: PinInvoiceDelegationInput,
): Promise<{ delegation: AlgapayInvoiceDelegationRow; route: ResolvedAlgaPayRoute; created: boolean }> {
  return store.transaction(input.tenant, (tx) => pinInvoiceDelegationInTx(tx, config, input));
}

/**
 * Single outbound execution gate for S5 outbox workers and any remote AlgaPay publish mutation.
 */
export class AlgaPayPublishGate {
  private readonly clock: () => Date;

  constructor(private readonly deps: AlgaPayPublishGateDeps) {
    this.clock = deps.clock ?? (() => new Date());
  }

  /** Pure-local gate check (zero network calls). */
  assertAllowed(input: AlgaPayPublishGateCheckInput): Promise<ResolvedAlgaPayRoute> {
    return assertAlgaPayPublishAllowed(this.deps.store, this.deps.config, input);
  }

  /** Resolves the active default merchant route for a new obligation (zero network calls). */
  resolveNewInvoiceRoute(tenant: string, options?: AlgaPayRouteCheckOptions): Promise<ResolvedAlgaPayRoute> {
    return resolveNewInvoiceRoute(this.deps.store, this.deps.config, tenant, options);
  }

  /** Resolves the immutable pinned route of an existing delegation (zero network calls). */
  resolveExistingDelegationRoute(
    tenant: string,
    selector: { delegationId: string } | { invoiceId: string },
    options?: AlgaPayRouteCheckOptions,
  ): Promise<ResolvedAlgaPayRoute> {
    return resolveExistingDelegationRoute(this.deps.store, this.deps.config, tenant, selector, options);
  }

  /** Pins an invoice delegation or enforces immutability if already pinned. */
  pinInvoiceDelegation(
    input: PinInvoiceDelegationInput,
  ): Promise<{ delegation: AlgapayInvoiceDelegationRow; route: ResolvedAlgaPayRoute; created: boolean }> {
    return pinInvoiceDelegation(this.deps.store, this.deps.config, input);
  }

  /**
   * Executes an outbound AlgaPay operation behind the single publish gate:
   * - Validates all local invariants via `assertAlgaPayPublishAllowed`.
   * - Obtains and refreshes credentials from the installation secret store.
   * - Passes `writerGeneration` (`X-Writer-Generation`) on the authenticated `AlgaPayClient`.
   * - On remote `403 stale_writer_generation`, immediately fences the local connection/mapping
   *   and rethrows `AlgaPayPublishGateError('stale_writer_generation')`.
   * - On remote `403 connection_revoked`, marks the local connection disconnected, retires its
   *   mappings, cleans up credentials (unless `remote_revoke_pending`), and rethrows
   *   `AlgaPayPublishGateError('connection_revoked')`.
   */
  async execute<T>(
    input: AlgaPayPublishGateCheckInput,
    operation: (ctx: AlgaPayPublishExecutionContext) => Promise<T>,
  ): Promise<T> {
    const route = await assertAlgaPayPublishAllowed(this.deps.store, this.deps.config, input);
    try {
      return await this.runWithAuthenticatedClient(route, (client) => operation({ client, route }));
    } catch (error) {
      if (error instanceof AlgaPayAuthError && error.code === 'stale_writer_generation') {
        await this.fenceLocalStaleWriter(route);
        throw new AlgaPayPublishGateError(
          'stale_writer_generation',
          `AlgaPay fenced writer generation ${route.writerGeneration}; this installation is now locally fenced until authorized transfer completes.`,
          {
            connectionId: route.connectionId,
            mappingId: route.mappingId,
            delegationId: route.delegation?.delegation_id,
            connectionStatus: 'offline',
            expectedWriterGeneration: route.writerGeneration,
          },
        );
      }
      if (error instanceof AlgaPayAuthError && error.code === 'connection_revoked') {
        await this.markLocalRevoked(route);
        throw new AlgaPayPublishGateError(
          'connection_revoked',
          'AlgaPay reported this connection as revoked; local access has been disabled and mappings retired.',
          {
            connectionId: route.connectionId,
            mappingId: route.mappingId,
            delegationId: route.delegation?.delegation_id,
            connectionStatus: 'disconnected',
          },
        );
      }
      if (error instanceof AlgaPayConnectionError && error.code === 'credentials_rejected') {
        await this.markLocalOffline(route.tenant, route.connectionId);
      }
      throw error;
    }
  }

  private client(accessToken?: string, writerGeneration?: number): AlgaPayClient {
    const retry =
      this.deps.clientRetry ?? (this.deps.singleAttempt ? { maxAttempts: 1 } : undefined);
    return this.deps.clientFactory
      ? this.deps.clientFactory(accessToken, {
          writerGeneration,
          ...(retry ? { retry } : {}),
        })
      : createAlgaPayClient(this.deps.config, {
          accessToken,
          writerGeneration,
          clock: this.clock,
          ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
          ...(retry ? { retry } : {}),
        });
  }

  private async runWithAuthenticatedClient<T>(
    route: ResolvedAlgaPayRoute,
    fn: (client: AlgaPayClient) => Promise<T>,
  ): Promise<T> {
    const secretName = algaPayCredentialsSecretName(route.connectionId);
    const raw = await this.deps.secrets.get(route.tenant, secretName);
    if (!raw) {
      throw new AlgaPayPublishGateError(
        'no_credentials',
        'AlgaPay credentials are not available for this connection.',
        { connectionId: route.connectionId, mappingId: route.mappingId },
      );
    }
    let credentials = JSON.parse(raw) as ConnectionCredentials;

    const rotate = async (): Promise<ConnectionCredentials> => {
      try {
        const next = await this.client().refreshCredentials({ refresh_token: credentials.refresh_token });
        await this.deps.secrets.set(route.tenant, secretName, JSON.stringify(next));
        return next;
      } catch (error) {
        if (
          error instanceof AlgaPayAuthError &&
          (error.code === 'connection_revoked' || error.code === 'stale_writer_generation')
        ) {
          throw error;
        }
        if (error instanceof AlgaPayAuthError || error instanceof AlgaPayConflictError) {
          throw new AlgaPayConnectionError(
            'credentials_rejected',
            'AlgaPay rejected the stored credentials; reauthorization is required.',
          );
        }
        throw error;
      }
    };

    if (new Date(credentials.expires_at).getTime() - TOKEN_SKEW_MS <= this.clock().getTime()) {
      credentials = await rotate();
    }
    try {
      return await fn(this.client(credentials.access_token, route.writerGeneration));
    } catch (error) {
      if (error instanceof AlgaPayAuthError && error.status === 401) {
        credentials = await rotate();
        return fn(this.client(credentials.access_token, route.writerGeneration));
      }
      throw error;
    }
  }

  private async fenceLocalStaleWriter(route: ResolvedAlgaPayRoute): Promise<void> {
    await this.deps.store.transaction(route.tenant, async (tx) => {
      const row = await tx.findById(route.tenant, route.connectionId);
      if (!row || row.status === 'disconnected') return;
      await tx.update(route.tenant, row.connection_id, {
        status: 'offline',
        health: 'degraded',
        capabilities: {
          ...(row.capabilities ?? {}),
          degraded_reason: 'stale_writer_generation',
          writer_fenced: {
            reason: 'stale_writer_generation',
            detected_at: this.clock().toISOString(),
            local_writer_generation: route.writerGeneration,
          },
        },
      });
      await tx.updateMappingsByConnection(route.tenant, row.connection_id, {
        status: 'retired',
        is_default: false,
      });
    });
  }

  private async markLocalRevoked(route: ResolvedAlgaPayRoute): Promise<void> {
    const updated = await this.deps.store.transaction(route.tenant, async (tx) => {
      const row = await tx.findById(route.tenant, route.connectionId);
      if (!row) return null;
      const next = await tx.update(route.tenant, row.connection_id, {
        status: 'disconnected',
        health: 'revoked',
        revoked_at: row.revoked_at ?? this.clock(),
        capabilities: {
          ...(row.capabilities ?? {}),
          flow: { state: 'none', expires_at: null },
          transfer: null,
        },
      });
      await tx.updateMappingsByConnection(route.tenant, row.connection_id, {
        status: 'retired',
        is_default: false,
      });
      return next;
    });
    if (updated) {
      await this.deps.secrets.delete(route.tenant, algaPayPollHandleSecretName(updated.connection_id));
      if (!updated.capabilities?.remote_revoke_pending) {
        await this.deps.secrets.delete(route.tenant, algaPayCredentialsSecretName(updated.connection_id));
      }
    }
  }

  private async markLocalOffline(tenant: string, connectionId: string): Promise<void> {
    await this.deps.store.transaction(tenant, async (tx) => {
      const row = await tx.findById(tenant, connectionId);
      if (row && row.status !== 'disconnected') {
        await tx.update(tenant, row.connection_id, { status: 'offline', health: 'unauthorized' });
      }
    });
  }
}

/** Functional wrapper around `AlgaPayPublishGate.execute` for one-off outbound commands. */
export function withAlgaPayPublishGate<T>(
  deps: AlgaPayPublishGateDeps,
  input: AlgaPayPublishGateCheckInput,
  operation: (ctx: AlgaPayPublishExecutionContext) => Promise<T>,
): Promise<T> {
  return new AlgaPayPublishGate(deps).execute(input, operation);
}
