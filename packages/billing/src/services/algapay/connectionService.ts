import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  AlgaPayAuthError,
  AlgaPayConfigurationError,
  AlgaPayConflictError,
  AlgaPayCursorExpiredError,
  AlgaPayError,
  AlgaPayNotFoundError,
  AlgaPayRateLimitError,
  AlgaPayServerError,
  AlgaPayTransportError,
  type AlgaPayClient,
  type ConnectionCredentials,
  type ConnectionCurrent,
  type FeeSchedule,
  type PaymentRequest,
  type RevokeConnectionRequest,
  type RevokeConnectionResponse,
} from '@alga-psa/shared/lib/algapay';
import type {
  AlgapayConnectionGrantsJson,
  AlgapayConnectionRow,
  AlgapayConnectionStateJson,
  AlgapayConnectionStatus,
  AlgapayInvoiceDelegationRow,
  AlgapayMerchantMappingRow,
} from '@alga-psa/db';
import {
  createAlgaPayClient,
  deriveInstallationRef,
  deriveTenantRef,
  type AlgaPayServerConfig,
} from './connectionConfig';
import type { AlgaPayConnectionStore, AlgaPayConnectionTx, AlgapayConnectionPatch } from './connectionStore';
import {
  ALGAPAY_PROVIDER,
  AlgaPayConnectionError,
  algaPayCredentialsSecretName,
  algaPayPollHandleSecretName,
  isAlgaPayConnectionUsable,
  type AlgaPayConnectionErrorCode,
  type AlgaPaySecretStore,
} from './types';

export {
  ALGAPAY_PROVIDER,
  AlgaPayConnectionError,
  algaPayCredentialsSecretName,
  algaPayPollHandleSecretName,
  isAlgaPayConnectionUsable,
  type AlgaPayConnectionErrorCode,
  type AlgaPaySecretStore,
} from './types';

/**
 * AlgaPay connection lifecycle, merchant routing and installation transfer
 * (plan pl-9b55ce36, slices S3 + S4, CONTRACT §1–3).
 *
 * Secrets: the poll handle and the credentials live only in the installation secret store, under
 * tenant secrets keyed by connection id. They never reach a DB column, a log line, or a return value.
 *
 * Credential lifetime: credentials are kept until AlgaPay has confirmed the revoke. Between the local cut
 * (row `disconnected`) and that confirmation (`capabilities.remote_revoke_pending` set) the only code path
 * that may read them is `withCredentialsForRemoteRevoke`; every other path refuses a disconnected row.
 * Only a 200 for this connection with status `revoked` confirms (see `checkRevokeConfirmation`); a 404,
 * `connection_revoked`, a refresh error or any contradictory answer never does. Order on success:
 * confirmation persisted -> credentials secret deleted -> pending cleared.
 * Dark: only the server actions in ../../actions/algapayConnectionActions.ts call this.
 */

export interface AlgaPayConnectionDeps {
  store: AlgaPayConnectionStore;
  secrets: AlgaPaySecretStore;
  config: AlgaPayServerConfig;
  clock?: () => Date;
  /** Override for tests (e.g. point at the simulator). */
  clientFactory?: (accessToken?: string, options?: { writerGeneration?: number }) => AlgaPayClient;
}

export type AlgaPayFlowState = 'awaiting_approval' | 'expired' | 'abandoned' | 'none';
export type AlgaPayTransferState = 'awaiting_approval' | 'reconciliation_pending' | null;

/** Everything a caller may learn about a connection. No secrets, handles, installation or merchant ids. */
export interface AlgaPayConnectionView {
  connectionId: string;
  status: AlgapayConnectionStatus;
  health: string;
  lastSyncAt: string | null;
  merchant: { displayName: string; country: string; supportedCurrencies: string[] } | null;
  verificationState: string | null;
  pendingRequirements: string[];
  grants: string[];
  enabledCapabilities: Record<string, boolean>;
  terms: { termsId: string; version: string; acceptedAt: string } | null;
  degradedReason: string | null;
  flow: { state: AlgaPayFlowState; expiresAt: string | null };
  remoteRevokePending: boolean;
  /**
   * Stage of an unfinished remote revoke: 'awaiting_remote_revoke', 'remote_revoke_failed' (transient),
   * 'needs_reconciliation' (unresolved or contradictory remote answer) or 'cleanup_pending' (confirmed;
   * only credential cleanup is outstanding). Null when nothing is pending.
   */
  remoteRevokeReason: string | null;
  /** Short machine code behind `remoteRevokeReason`, e.g. 'remote_not_found'. Never provider text. */
  remoteRevokeDetail: string | null;
  revokedAt: string | null;
  /** Fees AlgaPay last advertised; null until approval completes. */
  feeSchedule: AlgaPayFeeScheduleView | null;
  /** Independent AlgaPay merchant console URL advertised on GET /connections/current. */
  consoleUrl: string | null;
  /** Last known writer generation synced from AlgaPay (null before approval completes). */
  writerGeneration: number | null;
  /** Active transfer stage if an installation transfer / writer rotation is in progress. */
  transferState: AlgaPayTransferState;
  /** True if this installation was fenced as a stale writer. */
  writerFenced: boolean;
  /** Whether outbound attempts may run now (the guard's verdict). */
  usable: boolean;
  /** Restricted/offline/pending-requirements connections can run reauthorize. */
  canReauthorize: boolean;
}

export interface AlgaPayMerchantMappingView {
  mappingId: string;
  connectionId: string;
  provider: string;
  isDefault: boolean;
  status: AlgapayMerchantMappingRow['status'];
  writerGeneration: number;
  merchantDisplayName: string | null;
  merchantCountry: string | null;
  supportedCurrencies: string[];
  connectionStatus: AlgapayConnectionStatus;
  usable: boolean;
}

export interface AlgaPayTransferReconciliationResult {
  view: AlgaPayConnectionView;
  writerGeneration: number;
  snapshotId: string;
  highWaterCursor: string;
  highWaterSequence: number;
  reconciledDelegationCount: number;
}

export interface AlgaPayFeeScheduleView {
  version: string;
  reference: string;
  currency: string;
  effectiveAt: string;
  /** Card fee = round(amount * percentageBasisPoints / 10000) + fixedAmount (minor units). */
  card: { percentageBasisPoints: number; fixedAmount: number };
  achDebit: { flatAmount: number };
  returnFee: number;
  disputeFee: number;
}

export interface AlgaPayApproval {
  approvalUrl: string;
  expiresAt: string;
}

export interface InitiateAlgaPayTransferOptions {
  reason?: 'transfer' | 'writer_rotation';
  /** Optional target installation ID; defaults to the service's configured installationId. */
  targetInstallationId?: string;
}

export interface ReconcileAlgaPayTransferOptions {
  /**
   * Optional resolver mapping a local delegation row to its remote `external_reference`.
   * Defaults to matching either `delegation.invoice_id` or `delegation.delegation_id`.
   */
  externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string;
}

const TOKEN_SKEW_MS = 30_000;
const DEFAULT_REVOKE_REASON = 'Disconnected by merchant administrator';
/** Transient failures after which the pending revoke is surfaced for authorized reconciliation. */
export const MAX_TRANSIENT_REVOKE_ATTEMPTS = 8;
const newRevokeIdempotencyKey = () => `idem_revoke_${randomUUID()}`;

/** Errors raised while refreshing credentials; lets the revoke path tell a refresh failure from a revoke failure. */
const refreshErrors = new WeakSet<object>();

type RevokeFailure = { reason: 'remote_revoke_failed' | 'needs_reconciliation'; detail: string };

/**
 * Sorts a failed remote revoke. Transient failures (network, timeout, 5xx, 429) are plain retries.
 * Everything else, including 404 and `connection_revoked` (which are NOT proof the revoke happened) and
 * any refresh error, is an unresolved remote answer that needs reconciliation. Never counts as success.
 */
export function classifyRemoteRevokeFailure(error: unknown): RevokeFailure {
  const refresh = typeof error === 'object' && error !== null && refreshErrors.has(error);
  if (error instanceof AlgaPayTransportError) {
    const cause = (error as { cause?: unknown }).cause;
    const malformed =
      cause instanceof SyntaxError || (typeof cause === 'object' && cause !== null && 'issues' in cause);
    if (malformed) return { reason: 'needs_reconciliation', detail: 'malformed_response' };
    return { reason: 'remote_revoke_failed', detail: refresh ? 'refresh_unavailable' : 'transport_failure' };
  }
  if (error instanceof AlgaPayServerError || error instanceof AlgaPayRateLimitError) {
    return { reason: 'remote_revoke_failed', detail: refresh ? 'refresh_unavailable' : 'remote_unavailable' };
  }
  if (error instanceof AlgaPayConfigurationError) {
    return { reason: 'needs_reconciliation', detail: 'environment_mismatch' };
  }
  if (error instanceof AlgaPayConnectionError) {
    if (error.code === 'no_credentials') return { reason: 'needs_reconciliation', detail: 'credentials_missing' };
    if (error.code === 'credentials_rejected') return { reason: 'needs_reconciliation', detail: 'refresh_failed' };
    return { reason: 'needs_reconciliation', detail: error.code };
  }
  if (refresh) return { reason: 'needs_reconciliation', detail: 'refresh_failed' };
  if (error instanceof AlgaPayNotFoundError) return { reason: 'needs_reconciliation', detail: 'remote_not_found' };
  if (
    (error instanceof AlgaPayAuthError || error instanceof AlgaPayConflictError) &&
    (error.code as string) === 'connection_revoked'
  ) {
    return { reason: 'needs_reconciliation', detail: 'remote_refused_connection_revoked' };
  }
  if (error instanceof AlgaPayConflictError) return { reason: 'needs_reconciliation', detail: 'remote_conflict' };
  if (error instanceof AlgaPayError) return { reason: 'needs_reconciliation', detail: 'remote_rejected' };
  return { reason: 'remote_revoke_failed', detail: 'unexpected_error' };
}

/**
 * THE confirmation predicate. A revoke is confirmed only by a 200 that parsed as the revoke response,
 * names our stored remote connection id, is in the configured environment, matches the tenant and
 * installation references, has status `revoked` and a valid `revoked_at` (for an already-revoked
 * connection the original one). Returns the failing detail code, or null when confirmed.
 */
export function checkRevokeConfirmation(
  row: Pick<AlgapayConnectionRow, 'tenant_ref' | 'installation_ref' | 'capabilities'>,
  environment: string,
  response: RevokeConnectionResponse,
  targetConnectionId?: string,
): string | null {
  const c = response?.connection;
  if (!c || typeof c !== 'object') return 'malformed_response';
  const expectedId = targetConnectionId ?? row.capabilities?.remote_connection_id;
  if (!expectedId || c.connection_id !== expectedId) return 'connection_id_mismatch';
  if (targetConnectionId && row.capabilities?.remote_connection_id && row.capabilities.remote_connection_id !== targetConnectionId) {
    return 'connection_id_mismatch';
  }
  if (c.environment !== environment) return 'environment_mismatch';
  if (c.tenant_reference !== row.tenant_ref || c.installation_reference !== row.installation_ref) {
    return 'identity_mismatch';
  }
  if (c.status !== 'revoked') return 'not_revoked';
  if (!c.revoked_at || Number.isNaN(Date.parse(c.revoked_at))) return 'invalid_revoked_at';
  return null;
}

const REAUTHORIZABLE: ReadonlySet<AlgapayConnectionStatus> = new Set([
  'pending_requirements',
  'restricted',
  'offline',
]);

/**
 * S3 connection-level usability check. Refuses unless the tenant's latest connection is `ready`
 * and not revoked/fenced/transferring. Downstream outbound publishers should prefer the full
 * S4 publish gate (`assertAlgaPayPublishAllowed` / `withAlgaPayPublishGate`).
 */
export async function assertAlgaPayConnectionUsable(
  store: Pick<AlgaPayConnectionStore, 'latest'>,
  tenant: string,
): Promise<AlgapayConnectionRow> {
  const row = await store.latest(tenant);
  if (!row) throw new AlgaPayConnectionError('not_connected', 'AlgaPay is not connected for this tenant.');
  if (!isAlgaPayConnectionUsable(row)) {
    throw new AlgaPayConnectionError(
      'connection_unusable',
      `AlgaPay connection is ${row.status}; new outbound attempts are refused.`,
      row.status,
    );
  }
  return row;
}

/** Maps a GET /connections/current payload to the S2 status set and the row columns it fills. */
export function mapConnectionCurrentToPatch(
  current: ConnectionCurrent,
  existing: AlgapayConnectionStateJson,
): AlgapayConnectionPatch {
  let status: AlgapayConnectionStatus;
  if (current.status === 'revoked' || current.health.status === 'revoked' || current.revoked_at) {
    status = 'disconnected';
  } else if (current.status === 'restricted' || ['restricted', 'rejected'].includes(current.verification_state)) {
    status = 'restricted';
  } else if (
    current.status === 'pending_verification' ||
    current.verification_state === 'unverified' ||
    current.verification_state === 'pending' ||
    current.pending_requirements.length > 0
  ) {
    status = 'pending_requirements';
  } else if (current.health.status === 'disconnected') {
    status = 'offline';
  } else {
    status = 'ready';
  }

  const grants: AlgapayConnectionGrantsJson = { granted: [...current.grants] };
  const capabilities: AlgapayConnectionStateJson = {
    ...existing,
    enabled: { ...current.enabled_capabilities },
    merchant: {
      merchant_id: current.merchant.merchant_id,
      display_name: current.merchant.display_name,
      country: current.merchant.country,
      supported_currencies: [...current.merchant.supported_currencies],
    },
    verification_state: current.verification_state,
    pending_requirements: [...current.pending_requirements],
    remote_status: current.status,
    remote_connection_id: current.connection_id,
    writer_generation: current.writer_generation,
    terms: { ...current.active_terms_reference },
    degraded_reason: current.health.degraded_reason ?? null,
    fee_schedule: current.fee_schedule ? structuredClone(current.fee_schedule) : null,
    console_url: current.console_url ?? null,
  };
  const patch: AlgapayConnectionPatch = {
    status,
    health: current.health.status,
    terms_ref: current.active_terms_reference.terms_id,
    grants,
    capabilities,
    last_sync_at: current.health.last_sync_at ? new Date(current.health.last_sync_at) : null,
  };
  if (status === 'disconnected') patch.revoked_at = new Date(current.revoked_at ?? Date.now());
  return patch;
}

function toFeeScheduleView(fees: FeeSchedule | null | undefined): AlgaPayFeeScheduleView | null {
  if (!fees) return null;
  return {
    version: fees.version,
    reference: fees.reference,
    currency: fees.currency,
    effectiveAt: fees.effective_at,
    card: { percentageBasisPoints: fees.card.percentage_basis_points, fixedAmount: fees.card.fixed_amount },
    achDebit: { flatAmount: fees.ach_debit.flat_amount },
    returnFee: fees.return_fee,
    disputeFee: fees.dispute_fee,
  };
}

export function toConnectionView(row: AlgapayConnectionRow): AlgaPayConnectionView {
  const caps = row.capabilities ?? {};
  const terms = caps.terms ?? null;
  return {
    connectionId: row.connection_id,
    status: row.status,
    health: row.health,
    lastSyncAt: row.last_sync_at ? new Date(row.last_sync_at).toISOString() : null,
    merchant: caps.merchant
      ? {
          displayName: caps.merchant.display_name,
          country: caps.merchant.country,
          supportedCurrencies: caps.merchant.supported_currencies,
        }
      : null,
    verificationState: caps.verification_state ?? null,
    pendingRequirements: caps.pending_requirements ?? [],
    grants: row.grants?.granted ?? [],
    enabledCapabilities: caps.enabled ?? {},
    terms: terms ? { termsId: terms.terms_id, version: terms.version, acceptedAt: terms.accepted_at } : null,
    degradedReason: caps.degraded_reason ?? null,
    flow: { state: caps.flow?.state ?? 'none', expiresAt: caps.flow?.expires_at ?? null },
    remoteRevokePending: !!caps.remote_revoke_pending,
    remoteRevokeReason: caps.remote_revoke_pending?.reason ?? null,
    remoteRevokeDetail: caps.remote_revoke_pending?.detail ?? null,
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    feeSchedule: toFeeScheduleView(caps.fee_schedule),
    consoleUrl: typeof caps.console_url === 'string' && caps.console_url.length > 0 ? caps.console_url : null,
    writerGeneration: typeof caps.writer_generation === 'number' ? caps.writer_generation : null,
    transferState: caps.transfer?.state ?? null,
    writerFenced: !!caps.writer_fenced,
    usable: isAlgaPayConnectionUsable(row),
    canReauthorize: REAUTHORIZABLE.has(row.status),
  };
}

export function toMerchantMappingView(
  mapping: AlgapayMerchantMappingRow,
  connection: AlgapayConnectionRow,
): AlgaPayMerchantMappingView {
  const merchant = connection.capabilities?.merchant ?? null;
  return {
    mappingId: mapping.mapping_id,
    connectionId: mapping.connection_id,
    provider: mapping.provider,
    isDefault: mapping.is_default,
    status: mapping.status,
    writerGeneration: mapping.writer_generation,
    merchantDisplayName: merchant?.display_name ?? null,
    merchantCountry: merchant?.country ?? null,
    supportedCurrencies: merchant ? [...merchant.supported_currencies] : [],
    connectionStatus: connection.status,
    usable: mapping.status === 'active' && isAlgaPayConnectionUsable(connection),
  };
}

interface CredentialsHolder {
  get(): Promise<ConnectionCredentials | null>;
  save(credentials: ConnectionCredentials): Promise<void>;
}

export class AlgaPayConnectionService {
  private readonly clock: () => Date;

  constructor(private readonly deps: AlgaPayConnectionDeps) {
    this.clock = deps.clock ?? (() => new Date());
  }

  private client(accessToken?: string, options?: { writerGeneration?: number }): AlgaPayClient {
    return this.deps.clientFactory
      ? this.deps.clientFactory(accessToken, options)
      : createAlgaPayClient(this.deps.config, {
          accessToken,
          writerGeneration: options?.writerGeneration,
          clock: this.clock,
        });
  }

  // ── Reads ────────────────────────────────────────────────────────────────

  /** Local status; allowed in every state, including restricted, offline and disconnected. */
  async getStatus(tenant: string, connectionId?: string): Promise<AlgaPayConnectionView | null> {
    const row = connectionId
      ? await this.deps.store.transaction(tenant, (tx) => tx.findById(tenant, connectionId))
      : await this.deps.store.latest(tenant);
    return row ? toConnectionView(row) : null;
  }

  assertUsable(tenant: string): Promise<AlgapayConnectionRow> {
    return assertAlgaPayConnectionUsable(this.deps.store, tenant);
  }

  /** Lists all merchant mappings for the tenant (no secrets or raw merchant_ref). */
  async listMerchantMappings(tenant: string): Promise<AlgaPayMerchantMappingView[]> {
    const [mappings, connections] = await Promise.all([
      this.deps.store.listMappings(tenant),
      this.deps.store.listConnections(tenant),
    ]);
    const connById = new Map(connections.map((c) => [c.connection_id, c]));
    return mappings.flatMap((mapping) => {
      const conn = connById.get(mapping.connection_id);
      return conn ? [toMerchantMappingView(mapping, conn)] : [];
    });
  }

  /**
   * Switches the tenant's active default merchant mapping. Affects future obligations only;
   * existing `algapay_invoice_delegations` rows are never modified.
   */
  async setDefaultMerchant(tenant: string, mappingId: string): Promise<AlgaPayMerchantMappingView> {
    return this.deps.store.transaction(tenant, async (tx) => {
      const mapping = await tx.findMappingById(tenant, mappingId);
      if (!mapping) {
        throw new AlgaPayConnectionError('not_found', 'AlgaPay merchant mapping not found.');
      }
      if (mapping.status !== 'active') {
        throw new AlgaPayConnectionError(
          'mapping_not_active',
          `Cannot set default merchant while mapping status is ${mapping.status}.`,
        );
      }
      const connection = await tx.findById(tenant, mapping.connection_id);
      if (!connection) {
        throw new AlgaPayConnectionError('not_found', 'AlgaPay connection not found for merchant mapping.');
      }
      if (connection.capabilities?.remote_revoke_pending) {
        throw new AlgaPayConnectionError(
          'remote_revoke_pending',
          'Cannot select a merchant whose connection has a pending remote revoke.',
          connection.status,
        );
      }
      if (connection.revoked_at || connection.status === 'disconnected') {
        throw new AlgaPayConnectionError(
          'connection_unusable',
          'Cannot select a merchant on a disconnected or revoked connection.',
          connection.status,
        );
      }
      if (connection.capabilities?.writer_fenced) {
        throw new AlgaPayConnectionError(
          'stale_writer_generation',
          'Cannot select a merchant on a fenced stale-writer connection.',
          connection.status,
        );
      }
      if (connection.installation_ref !== deriveInstallationRef(this.deps.config)) {
        throw new AlgaPayConnectionError(
          'identity_mismatch',
          'Cannot select a merchant belonging to a different installation before authorized transfer.',
          connection.status,
        );
      }
      if (connection.capabilities?.transfer) {
        throw new AlgaPayConnectionError(
          'transfer_reconciliation_pending',
          'Cannot select a merchant while an installation transfer is pending reconciliation.',
          connection.status,
        );
      }
      if (!isAlgaPayConnectionUsable(connection)) {
        throw new AlgaPayConnectionError(
          'connection_unusable',
          `Cannot select a merchant on a ${connection.status} connection.`,
          connection.status,
        );
      }

      // Clear any previous default before activating the target so algapay_merchant_mappings_default_ux holds.
      await tx.clearDefaultMappings(tenant, mapping.mapping_id);
      const updated = mapping.is_default
        ? mapping
        : await tx.updateMapping(tenant, mapping.connection_id, mapping.mapping_id, { is_default: true });
      return toMerchantMappingView(updated, connection);
    });
  }

  // ── Start / restart / connect additional merchant ────────────────────────

  /**
   * Begins (or restarts) hosted onboarding. Reuses the tenant's row when it is still awaiting
   * authorization (abandoned or expired flows simply get a new poll handle). By default, a connection
   * that already has a remote identity is resumed from local state and refreshed via GET current; pass
   * `{ allowAdditional: true }` (or call `connectAdditionalMerchant`) to onboard a second merchant
   * connection for the same tenant.
   */
  async start(
    tenant: string,
    options?: { allowAdditional?: boolean },
  ): Promise<{ view: AlgaPayConnectionView; approval: AlgaPayApproval | null }> {
    const allowAdditional = options?.allowAdditional === true;
    // An unconfirmed revoke must stay the tenant's latest row so it remains visible and retryable. Replay
    // it once; a new connection may start only after AlgaPay confirmed it (and cleanup finished).
    const before = await this.deps.store.latest(tenant);
    if (before?.status === 'disconnected' && before.capabilities?.remote_revoke_pending) {
      await this.retryRemoteRevoke(tenant, before.connection_id);
    }
    const resumed = await this.deps.store.transaction(tenant, async (tx) => {
      const existing = await tx.findLatest(tenant);
      if (existing?.status === 'disconnected' && existing.capabilities?.remote_revoke_pending) {
        throw new AlgaPayConnectionError(
          'remote_revoke_pending',
          'The previous AlgaPay connection has not been confirmed as revoked yet; retry or reconcile it before reconnecting.',
          existing.status,
        );
      }
      if (!allowAdditional && existing && existing.status !== 'disconnected' && existing.status !== 'pending_authorization') {
        return existing;
      }
      const installationRef = deriveInstallationRef(this.deps.config);
      const tenantRef = deriveTenantRef(this.deps.config, tenant);
      let row: AlgapayConnectionRow;
      if (existing && existing.status === 'pending_authorization') {
        row = await tx.update(tenant, existing.connection_id, { installation_ref: installationRef, tenant_ref: tenantRef });
      } else {
        row = await tx.insert(tenant, {
          installation_ref: installationRef,
          tenant_ref: tenantRef,
          status: 'pending_authorization',
          health: 'unknown',
          grants: {},
          capabilities: { flow: { state: 'none', expires_at: null } },
        });
      }
      // A failure here rolls the insert back, so a failed start never leaves a duplicate row.
      const verifier = this.deps.config.environment === 'sandbox' ? randomBytes(32).toString('base64url') : undefined;
      const approval = await this.beginFlow(tx, tenant, row, () =>
        this.client().createConnection({
          installation_reference: installationRef,
          tenant_reference: tenantRef,
          ...(verifier ? { exchange_challenge: createHash('sha256').update(verifier).digest('hex') } : {}),
        }),
        undefined,
        verifier,
      );
      const updated = await tx.findById(tenant, row.connection_id);
      return { row: updated ?? row, approval };
    });

    if ('row' in resumed) {
      return { view: toConnectionView(resumed.row), approval: resumed.approval };
    }
    // Existing remote identity: resume from local state and refresh.
    const view = await this.refreshState(tenant, resumed.connection_id);
    return { view, approval: null };
  }

  /** Onboards an additional merchant connection for a tenant that already has an active connection. */
  async connectAdditionalMerchant(
    tenant: string,
  ): Promise<{ view: AlgaPayConnectionView; approval: AlgaPayApproval }> {
    const result = await this.start(tenant, { allowAdditional: true });
    if (!result.approval) {
      throw new AlgaPayConnectionError(
        'invalid_state',
        'Expected a fresh onboarding approval URL when connecting an additional merchant.',
        result.view.status,
      );
    }
    return { view: result.view, approval: result.approval };
  }

  private async beginFlow(
    tx: AlgaPayConnectionTx,
    tenant: string,
    row: AlgapayConnectionRow,
    call: () => Promise<{ poll_handle: string; approval_url: string; expires_at: string }>,
    extraCapabilities?: Partial<AlgapayConnectionStateJson>,
    verifier?: string,
  ): Promise<AlgaPayApproval> {
    const response = await call();
    await this.deps.secrets.set(
      tenant,
      algaPayPollHandleSecretName(row.connection_id),
      verifier ? JSON.stringify({ handle: response.poll_handle, verifier }) : response.poll_handle,
    );
    await tx.update(tenant, row.connection_id, {
      capabilities: {
        ...(row.capabilities ?? {}),
        ...(extraCapabilities ?? {}),
        flow: { state: 'awaiting_approval', expires_at: response.expires_at },
      },
    });
    return { approvalUrl: response.approval_url, expiresAt: response.expires_at };
  }

  // ── Poll / exchange ──────────────────────────────────────────────────────

  /**
   * Pending leaves the row untouched. A bound first exchange can retrieve the committed credentials
   * again before local application finishes. Recovery and transfer keep their existing exchange behavior.
   * Also completes authorized transfer exchanges (rotating writer_generation while keeping mapping
   * status = 'transferring' until `reconcileTransfer` succeeds).
   */
  async poll(tenant: string, connectionId?: string): Promise<AlgaPayConnectionView> {
    let clearBoundHandle: (() => Promise<void>) | undefined;
    const view = await this.deps.store.transaction(tenant, async (tx) => {
      const row = await this.load(tx, tenant, connectionId);
      const handleName = algaPayPollHandleSecretName(row.connection_id);
      const saved = await this.deps.secrets.get(tenant, handleName);
      if (!saved) return toConnectionView(row);
      // Recovery, transfer and flows created before challenge support store just the handle.
      const { handle, verifier } = saved.startsWith('{')
        ? JSON.parse(saved) as { handle: string; verifier: string }
        : { handle: saved, verifier: undefined };

      const caps = row.capabilities ?? {};
      const deferBoundHandleCleanup = () => {
        clearBoundHandle = () => this.deps.store.transaction(tenant, async () => {
          // A newer approval may have replaced this secret after the exchange transaction committed.
          if (await this.deps.secrets.get(tenant, handleName) === saved) {
            await this.deps.secrets.delete(tenant, handleName);
          }
        });
      };
      if (verifier && caps.flow?.state === 'none') {
        deferBoundHandleCleanup();
        return toConnectionView(row);
      }
      const flowExpiry = caps.flow?.expires_at;
      if (flowExpiry && new Date(flowExpiry).getTime() <= this.clock().getTime()) {
        return this.endFlow(tx, tenant, row, 'expired');
      }

      const pendingTransfer = caps.transfer?.state === 'awaiting_approval' ? caps.transfer : null;

      let result;
      try {
        result = await this.client().exchangeConnection({
          poll_handle: handle,
          ...(verifier ? { exchange_verifier: verifier } : {}),
        });
      } catch (error) {
        if (error instanceof AlgaPayCursorExpiredError) return this.endFlow(tx, tenant, row, 'expired');
        if (error instanceof AlgaPayConflictError) {
          if (error.code === 'onboarding_abandoned') return this.endFlow(tx, tenant, row, 'abandoned');
          if (error.code === 'approval_already_exchanged') {
            // A prior exchange succeeded but was not fully applied; credentials are already stored.
            const stored = await this.deps.secrets.get(tenant, algaPayCredentialsSecretName(row.connection_id));
            if (!stored) return this.endFlow(tx, tenant, row, 'abandoned');
            if (pendingTransfer) {
              const current = await this.withCredentials(
                row,
                this.persistedHolder(tenant, row.connection_id),
                (client) => client.getCurrentConnection(),
              );
              const updated = await this.applyTransferExchangeState(tx, tenant, row, pendingTransfer, current);
              await this.deps.secrets.delete(tenant, handleName);
              return toConnectionView(updated);
            }
            const updated = await this.applyRemoteState(tx, tenant, row);
            const completed = await tx.update(tenant, updated.connection_id, {
              capabilities: { ...updated.capabilities, flow: { state: 'none', expires_at: null } },
            });
            await this.deps.secrets.delete(tenant, handleName);
            return toConnectionView(completed);
          }
        }
        throw error;
      }

      if (result.status === 'pending_approval') return toConnectionView(row);

      if (pendingTransfer) {
        this.assertTransferIdentity(row, pendingTransfer.target_installation_ref, result.connection);
        if (result.connection.writer_generation <= pendingTransfer.previous_writer_generation) {
          throw new AlgaPayConnectionError(
            'stale_writer_generation',
            `Transfer exchange did not advance writer generation (previous ${pendingTransfer.previous_writer_generation}, received ${result.connection.writer_generation}).`,
            row.status,
          );
        }
        await this.deps.secrets.set(
          tenant,
          algaPayCredentialsSecretName(row.connection_id),
          JSON.stringify(result.credentials),
        );
        const updated = await this.applyTransferExchangeState(tx, tenant, row, pendingTransfer, result.connection);
        await this.deps.secrets.delete(tenant, handleName);
        return toConnectionView(updated);
      }

      this.assertIdentity(row, result.connection);
      if ((caps.remote_connection_id && caps.remote_connection_id !== result.connection.connection_id) ||
        (caps.merchant && caps.merchant.merchant_id !== result.connection.merchant.merchant_id)) {
        throw new AlgaPayConnectionError('identity_mismatch', 'AlgaPay approval returned a different connection or merchant.');
      }
      await this.deps.secrets.set(
        tenant,
        algaPayCredentialsSecretName(row.connection_id),
        JSON.stringify(result.credentials),
      );
      const patch = mapConnectionCurrentToPatch(result.connection, caps);
      patch.capabilities = { ...patch.capabilities, flow: { state: 'none', expires_at: null }, writer_fenced: null };
      const updated = await tx.update(tenant, row.connection_id, patch);
      await this.syncMappingAfterExchange(tx, tenant, updated, result.connection, { keepTransferring: false });
      // Retain the bound retry through database commit so a rolled-back mapping can be reapplied.
      if (verifier) deferBoundHandleCleanup();
      else await this.deps.secrets.delete(tenant, handleName);
      if (updated.status === 'disconnected') {
        await tx.updateMappingsByConnection(tenant, updated.connection_id, { status: 'retired', is_default: false });
        await this.cleanupAfterRemoteDisconnect(tenant, updated);
      }
      return toConnectionView(updated);
    });
    await clearBoundHandle?.();
    return view;
  }

  private async applyTransferExchangeState(
    tx: AlgaPayConnectionTx,
    tenant: string,
    row: AlgapayConnectionRow,
    pendingTransfer: NonNullable<AlgapayConnectionStateJson['transfer']>,
    current: ConnectionCurrent,
  ): Promise<AlgapayConnectionRow> {
    this.assertTransferIdentity(row, pendingTransfer.target_installation_ref, current);
    if (current.writer_generation <= pendingTransfer.previous_writer_generation) {
      throw new AlgaPayConnectionError(
        'stale_writer_generation',
        `Transfer exchange did not advance writer generation (previous ${pendingTransfer.previous_writer_generation}, received ${current.writer_generation}).`,
        row.status,
      );
    }
    const patch = mapConnectionCurrentToPatch(current, row.capabilities ?? {});
    patch.installation_ref = current.installation_reference;
    patch.capabilities = {
      ...patch.capabilities,
      flow: { state: 'none', expires_at: null },
      writer_fenced: null,
      transfer: {
        ...pendingTransfer,
        state: 'reconciliation_pending',
        rotated_writer_generation: current.writer_generation,
        exchanged_at: this.clock().toISOString(),
      },
    };
    const updated = await tx.update(tenant, row.connection_id, patch);
    await this.syncMappingAfterExchange(tx, tenant, updated, current, { keepTransferring: true });
    if (updated.status === 'disconnected') {
      await tx.updateMappingsByConnection(tenant, updated.connection_id, { status: 'retired', is_default: false });
      await this.cleanupAfterRemoteDisconnect(tenant, updated);
    }
    return updated;
  }

  private async endFlow(
    tx: AlgaPayConnectionTx,
    tenant: string,
    row: AlgapayConnectionRow,
    state: 'expired' | 'abandoned',
  ): Promise<AlgaPayConnectionView> {
    await this.deps.secrets.delete(tenant, algaPayPollHandleSecretName(row.connection_id));
    const updated = await tx.update(tenant, row.connection_id, {
      capabilities: { ...(row.capabilities ?? {}), flow: { state, expires_at: row.capabilities?.flow?.expires_at ?? null } },
    });
    return toConnectionView(updated);
  }

  // ── Refresh from GET /connections/current ────────────────────────────────

  async refreshState(tenant: string, connectionId?: string): Promise<AlgaPayConnectionView> {
    try {
      return await this.deps.store.transaction(tenant, async (tx) => {
        const row = await this.load(tx, tenant, connectionId);
        return toConnectionView(await this.applyRemoteState(tx, tenant, row));
      });
    } catch (error) {
      if (error instanceof AlgaPayConnectionError && error.code === 'credentials_rejected') {
        await this.markOffline(tenant, connectionId);
      }
      throw error;
    }
  }

  private async applyRemoteState(
    tx: AlgaPayConnectionTx,
    tenant: string,
    row: AlgapayConnectionRow,
  ): Promise<AlgapayConnectionRow> {
    if (row.status === 'disconnected') return row;
    const current = await this.withCredentials(row, this.persistedHolder(tenant, row.connection_id), (client) =>
      client.getCurrentConnection(),
    );
    this.assertIdentity(row, current);

    const existingMapping = await tx.findMappingByMerchant(
      tenant,
      row.connection_id,
      current.merchant.merchant_id,
      ALGAPAY_PROVIDER,
    );
    const localGen = existingMapping?.writer_generation ?? row.capabilities?.writer_generation ?? null;
    const transferActive = !!row.capabilities?.transfer;

    // Detect out-of-band remote writer rotation: never silently adopt a newer writer generation
    // on a plain refresh without an authorized transfer exchange + reconciliation.
    if (
      !transferActive &&
      current.status !== 'revoked' &&
      localGen !== null &&
      current.writer_generation > localGen
    ) {
      const fenced = await tx.update(tenant, row.connection_id, {
        status: 'offline',
        health: 'degraded',
        capabilities: {
          ...(row.capabilities ?? {}),
          degraded_reason: 'stale_writer_generation',
          writer_fenced: {
            reason: 'stale_writer_generation',
            detected_at: this.clock().toISOString(),
            local_writer_generation: localGen,
          },
        },
      });
      await tx.updateMappingsByConnection(tenant, row.connection_id, { status: 'retired', is_default: false });
      return fenced;
    }

    const patch = mapConnectionCurrentToPatch(current, row.capabilities ?? {});
    if (row.capabilities?.writer_fenced && patch.status !== 'disconnected') {
      patch.status = 'offline';
      patch.health = 'degraded';
      patch.capabilities = {
        ...patch.capabilities,
        degraded_reason: 'stale_writer_generation',
        writer_fenced: row.capabilities.writer_fenced,
      };
    }
    const updated = await tx.update(tenant, row.connection_id, patch);
    if (updated.status === 'disconnected') {
      await tx.updateMappingsByConnection(tenant, updated.connection_id, { status: 'retired', is_default: false });
      await this.cleanupAfterRemoteDisconnect(tenant, updated);
    } else if (!updated.capabilities?.writer_fenced) {
      await this.syncMappingAfterRefresh(tx, tenant, updated, current);
    }
    return updated;
  }

  private async markOffline(tenant: string, connectionId?: string): Promise<void> {
    await this.deps.store.transaction(tenant, async (tx) => {
      const row = connectionId ? await tx.findById(tenant, connectionId) : await tx.findLatest(tenant);
      if (row && row.status !== 'disconnected') {
        await tx.update(tenant, row.connection_id, { status: 'offline', health: 'unauthorized' });
      }
    });
  }

  // ── Merchant mapping synchronization helpers ─────────────────────────────

  private async syncMappingAfterExchange(
    tx: AlgaPayConnectionTx,
    tenant: string,
    connection: AlgapayConnectionRow,
    current: ConnectionCurrent,
    options: { keepTransferring: boolean },
  ): Promise<AlgapayMerchantMappingRow> {
    const merchantRef = current.merchant.merchant_id;
    const existing = await tx.findMappingByMerchant(tenant, connection.connection_id, merchantRef, ALGAPAY_PROVIDER);
    const targetStatus: AlgapayMerchantMappingRow['status'] =
      connection.status === 'disconnected'
        ? 'retired'
        : options.keepTransferring
          ? 'transferring'
          : 'active';

    if (options.keepTransferring) {
      // Keep every non-retired mapping on this connection fenced as `transferring` with the rotated generation.
      const connMappings = await tx.listMappings(tenant, { connectionId: connection.connection_id });
      for (const m of connMappings) {
        if (m.status !== 'retired') {
          await tx.updateMapping(tenant, connection.connection_id, m.mapping_id, {
            writer_generation: current.writer_generation,
            status: 'transferring',
          });
        }
      }
    }

    if (existing) {
      let isDefault = existing.is_default;
      if (targetStatus === 'retired') {
        isDefault = false;
      } else if (targetStatus === 'active' && !isDefault) {
        const activeDefault = await tx.findDefaultMapping(tenant);
        if (!activeDefault) isDefault = true;
      }
      return tx.updateMapping(tenant, connection.connection_id, existing.mapping_id, {
        writer_generation: current.writer_generation,
        status: targetStatus,
        is_default: isDefault,
      });
    }

    const activeDefault = targetStatus === 'active' ? await tx.findDefaultMapping(tenant) : null;
    return tx.insertMapping(tenant, {
      connection_id: connection.connection_id,
      merchant_ref: merchantRef,
      provider: ALGAPAY_PROVIDER,
      writer_generation: current.writer_generation,
      status: targetStatus,
      is_default: targetStatus === 'active' && !activeDefault,
    });
  }

  private async syncMappingAfterRefresh(
    tx: AlgaPayConnectionTx,
    tenant: string,
    connection: AlgapayConnectionRow,
    current: ConnectionCurrent,
  ): Promise<void> {
    const merchantRef = current.merchant.merchant_id;
    const existing = await tx.findMappingByMerchant(tenant, connection.connection_id, merchantRef, ALGAPAY_PROVIDER);
    const transferring = !!connection.capabilities?.transfer;
    if (existing) {
      if (existing.status === 'retired' || existing.status === 'transferring' || transferring) {
        return;
      }
      if (existing.writer_generation !== current.writer_generation) {
        await tx.updateMapping(tenant, connection.connection_id, existing.mapping_id, {
          writer_generation: current.writer_generation,
        });
      }
      return;
    }

    const status: AlgapayMerchantMappingRow['status'] = transferring ? 'transferring' : 'active';
    const activeDefault = status === 'active' ? await tx.findDefaultMapping(tenant) : null;
    await tx.insertMapping(tenant, {
      connection_id: connection.connection_id,
      merchant_ref: merchantRef,
      provider: ALGAPAY_PROVIDER,
      writer_generation: current.writer_generation,
      status,
      is_default: status === 'active' && !activeDefault,
    });
  }

  // ── Reauthorize (S3 recovery) ────────────────────────────────────────────

  /** Allowed while restricted, offline or pending requirements. Returns a fresh approval URL. */
  async reauthorize(
    tenant: string,
    connectionId?: string,
  ): Promise<{ view: AlgaPayConnectionView; approval: AlgaPayApproval }> {
    try {
      return await this.deps.store.transaction(tenant, async (tx) => {
        const row = await this.load(tx, tenant, connectionId);
        if (!REAUTHORIZABLE.has(row.status) && row.status !== 'ready') {
          throw new AlgaPayConnectionError(
            'invalid_state',
            `Cannot reauthorize a ${row.status} connection.`,
            row.status,
          );
        }
        const approval = await this.beginFlow(tx, tenant, row, () =>
          this.withCredentials(row, this.persistedHolder(tenant, row.connection_id), (client) =>
            client.reauthorizeConnection({ installation_reference: row.installation_ref, reason: 'recovery' }),
          ),
        );
        const updated = await tx.findById(tenant, row.connection_id);
        return { view: toConnectionView(updated ?? row), approval };
      });
    } catch (error) {
      if (error instanceof AlgaPayConnectionError && error.code === 'credentials_rejected') {
        await this.markOffline(tenant, connectionId);
      }
      throw error;
    }
  }

  // ── Authorized Installation Transfer (S4) ────────────────────────────────

  /**
   * Step 1 of authorized installation transfer / writer rotation:
   * - Rejects disconnected, pending_authorization, revoked, or remote_revoke_pending connections.
   * - Immediately fences the connection's merchant mapping(s) into `status = 'transferring'`.
   * - Requests reauthorization from AlgaPay with the target installation reference and stores the
   *   single-use poll handle in the secret store.
   */
  async initiateTransfer(
    tenant: string,
    connectionId?: string,
    options?: InitiateAlgaPayTransferOptions,
  ): Promise<{ view: AlgaPayConnectionView; approval: AlgaPayApproval }> {
    const reason = options?.reason ?? 'transfer';
    const targetInstallationRef = options?.targetInstallationId
      ? deriveInstallationRef({
          installationId: options.targetInstallationId,
          environment: this.deps.config.environment,
        })
      : deriveInstallationRef(this.deps.config);

    try {
      return await this.deps.store.transaction(tenant, async (tx) => {
        const row = await this.load(tx, tenant, connectionId);
        if (
          row.status === 'disconnected' ||
          row.status === 'pending_authorization' ||
          row.revoked_at ||
          row.capabilities?.remote_revoke_pending
        ) {
          throw new AlgaPayConnectionError(
            'invalid_state',
            `Cannot initiate transfer for a ${row.status} connection.`,
            row.status,
          );
        }
        if (row.capabilities?.transfer?.state === 'reconciliation_pending') {
          throw new AlgaPayConnectionError(
            'transfer_reconciliation_pending',
            'A transfer exchange is already awaiting snapshot reconciliation; call reconcileTransfer first.',
            row.status,
          );
        }

        const connMappings = await tx.listMappings(tenant, { connectionId: row.connection_id });
        const maxMappingGen = connMappings.reduce((max, m) => Math.max(max, m.writer_generation), 0);
        const previousWriterGeneration = Math.max(
          1,
          maxMappingGen,
          typeof row.capabilities?.writer_generation === 'number' ? row.capabilities.writer_generation : 1,
        );

        // Immediately fence active mappings into `transferring` so no outbound publish can proceed.
        for (const m of connMappings) {
          if (m.status !== 'retired' || row.capabilities?.writer_fenced) {
            await tx.updateMapping(tenant, row.connection_id, m.mapping_id, { status: 'transferring' });
          }
        }

        const transferMeta: NonNullable<AlgapayConnectionStateJson['transfer']> = {
          state: 'awaiting_approval',
          reason,
          target_installation_ref: targetInstallationRef,
          previous_writer_generation: previousWriterGeneration,
          rotated_writer_generation: null,
          started_at: this.clock().toISOString(),
          exchanged_at: null,
        };

        const approval = await this.beginFlow(
          tx,
          tenant,
          row,
          () =>
            this.withCredentials(row, this.persistedHolder(tenant, row.connection_id), (client) =>
              client.reauthorizeConnection({ installation_reference: targetInstallationRef, reason }),
            ),
          { transfer: transferMeta },
        );
        const updated = await tx.findById(tenant, row.connection_id);
        return { view: toConnectionView(updated ?? row), approval };
      });
    } catch (error) {
      if (error instanceof AlgaPayConnectionError && error.code === 'credentials_rejected') {
        await this.markOffline(tenant, connectionId);
      }
      throw error;
    }
  }

  /** Step 2 of authorized transfer: exchanges the approved transfer poll handle and rotates credentials/generation. */
  async completeTransferExchange(tenant: string, connectionId?: string): Promise<AlgaPayConnectionView> {
    return this.poll(tenant, connectionId);
  }

  /**
   * Step 3 of authorized installation transfer:
   * Fetches the full consistent remote snapshot using the rotated credentials and new writer generation,
   * reconciles local `algapay_invoice_delegations` (preserving immutable routing and rejecting mismatches),
   * advances `algapay_event_cursors`, and atomically unblocks the mapping (`status = 'active'`) only after
   * reconciliation succeeds. Any failure rolls back the transaction and leaves the new writer blocked.
   */
  async reconcileTransfer(
    tenant: string,
    connectionId?: string,
    options?: ReconcileAlgaPayTransferOptions,
  ): Promise<AlgaPayTransferReconciliationResult> {
    return this.deps.store.transaction(tenant, async (tx) => {
      const row = await this.load(tx, tenant, connectionId);
      if (row.status === 'disconnected' || row.revoked_at || row.capabilities?.remote_revoke_pending) {
        throw new AlgaPayConnectionError(
          'invalid_state',
          `Cannot reconcile transfer for a ${row.status} connection.`,
          row.status,
        );
      }
      const transfer = row.capabilities?.transfer;
      if (!transfer || transfer.state !== 'reconciliation_pending') {
        throw new AlgaPayConnectionError(
          'invalid_state',
          'Connection does not have a completed transfer exchange awaiting reconciliation.',
          row.status,
        );
      }
      const expectedInstallationRef = deriveInstallationRef(this.deps.config);
      if (row.installation_ref !== expectedInstallationRef) {
        throw new AlgaPayConnectionError(
          'identity_mismatch',
          'Transfer reconciliation must run on the target installation matching the rotated installation reference.',
          row.status,
        );
      }
      const targetGeneration = transfer.rotated_writer_generation ?? row.capabilities?.writer_generation ?? 0;
      if (!Number.isInteger(targetGeneration) || targetGeneration <= transfer.previous_writer_generation) {
        throw new AlgaPayConnectionError(
          'stale_writer_generation',
          `Cannot reconcile transfer without a strictly advanced writer generation (previous ${transfer.previous_writer_generation}, current ${targetGeneration}).`,
          row.status,
        );
      }

      const snapshot = await this.withCredentials(
        row,
        this.persistedHolder(tenant, row.connection_id),
        (client) => client.fetchCompleteSnapshot(),
        { writerGeneration: targetGeneration },
      );

      const mappings = await tx.listMappings(tenant, { connectionId: row.connection_id });
      const mappingById = new Map(mappings.map((m) => [m.mapping_id, m]));
      const delegations = await tx.listDelegationsByConnection(tenant, row.connection_id);

      const reconciledCount = await this.reconcileDelegationsFromSnapshot(
        tx,
        tenant,
        row.connection_id,
        targetGeneration,
        mappingById,
        delegations,
        snapshot.open_payment_requests,
        options?.externalReferenceResolver,
      );

      await tx.upsertEventCursor(tenant, row.connection_id, {
        cursor: snapshot.high_water_cursor,
        last_sequence: snapshot.high_water_sequence,
        last_polled_at: this.clock(),
      });

      // Atomically unblock transferring mappings -> active while preserving single-default uniqueness.
      const transferringMappings = mappings.filter((m) => m.status === 'transferring');
      const existingActiveDefault = await tx.findDefaultMapping(tenant);
      let defaultAssigned = !!existingActiveDefault;

      for (const mapping of transferringMappings) {
        let shouldBeDefault = false;
        if (!defaultAssigned && mapping.is_default) {
          shouldBeDefault = true;
          defaultAssigned = true;
        }
        await tx.updateMapping(tenant, row.connection_id, mapping.mapping_id, {
          status: 'active',
          writer_generation: targetGeneration,
          is_default: shouldBeDefault,
        });
      }

      if (!defaultAssigned && transferringMappings.length > 0) {
        const first = transferringMappings[0];
        await tx.updateMapping(tenant, row.connection_id, first.mapping_id, { is_default: true });
      }

      const updated = await tx.update(tenant, row.connection_id, {
        last_sync_at: this.clock(),
        capabilities: {
          ...(row.capabilities ?? {}),
          writer_generation: targetGeneration,
          transfer: null,
          writer_fenced: null,
        },
      });

      return {
        view: toConnectionView(updated),
        writerGeneration: targetGeneration,
        snapshotId: snapshot.snapshot_id,
        highWaterCursor: snapshot.high_water_cursor,
        highWaterSequence: snapshot.high_water_sequence,
        reconciledDelegationCount: reconciledCount,
      };
    });
  }

  private async reconcileDelegationsFromSnapshot(
    tx: AlgaPayConnectionTx,
    tenant: string,
    connectionId: string,
    targetGeneration: number,
    mappingById: Map<string, AlgapayMerchantMappingRow>,
    delegations: AlgapayInvoiceDelegationRow[],
    openRequests: PaymentRequest[],
    externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string,
  ): Promise<number> {
    const byRequestId = new Map<string, PaymentRequest>();
    const byExternalRef = new Map<string, PaymentRequest>();
    for (const req of openRequests) {
      if (byRequestId.has(req.request_id)) {
        throw new AlgaPayConnectionError(
          'identity_mismatch',
          `Snapshot contained duplicate payment request id "${req.request_id}".`,
        );
      }
      if (byExternalRef.has(req.external_reference)) {
        throw new AlgaPayConnectionError(
          'identity_mismatch',
          `Snapshot contained duplicate external_reference "${req.external_reference}".`,
        );
      }
      byRequestId.set(req.request_id, req);
      byExternalRef.set(req.external_reference, req);
    }

    // Build reverse ownership map of all local delegations' known external references so a remote
    // request pinned to delegation A can never carry delegation B's external_reference.
    const delegationRefs = new Map<string, Set<string>>();
    const ownerByExternalRef = new Map<string, string>();
    for (const d of delegations) {
      const mapping = mappingById.get(d.mapping_id);
      if (
        !mapping ||
        mapping.connection_id !== d.connection_id ||
        mapping.merchant_ref !== d.merchant_ref ||
        mapping.provider !== d.provider
      ) {
        throw new AlgaPayConnectionError(
          'immutable_routing',
          `Local delegation ${d.delegation_id} does not match its pinned merchant mapping on connection ${connectionId}.`,
        );
      }
      const refs = new Set<string>(
        externalReferenceResolver ? [externalReferenceResolver(d)] : [d.invoice_id, d.delegation_id],
      );
      delegationRefs.set(d.delegation_id, refs);
      for (const ref of refs) {
        ownerByExternalRef.set(ref, d.delegation_id);
      }
    }

    const claimedRequestIds = new Set<string>();
    let reconciled = 0;

    for (const d of delegations) {
      const expectedRefs = delegationRefs.get(d.delegation_id)!;
      const byIdMatch = d.remote_request_id ? byRequestId.get(d.remote_request_id) : undefined;
      let byRefMatch: PaymentRequest | undefined;
      for (const ref of expectedRefs) {
        const hit = byExternalRef.get(ref);
        if (hit) {
          if (byRefMatch && byRefMatch.request_id !== hit.request_id) {
            throw new AlgaPayConnectionError(
              'identity_mismatch',
              `Snapshot contains conflicting payment requests for delegation ${d.delegation_id}.`,
            );
          }
          byRefMatch = hit;
        }
      }

      if (byIdMatch && byRefMatch && byIdMatch.request_id !== byRefMatch.request_id) {
        throw new AlgaPayConnectionError(
          'identity_mismatch',
          `Delegation ${d.delegation_id} remote_request_id "${d.remote_request_id}" conflicts with snapshot request "${byRefMatch.request_id}" for external_reference "${byRefMatch.external_reference}".`,
        );
      }
      if (!byIdMatch && byRefMatch && d.remote_request_id && d.remote_request_id !== byRefMatch.request_id) {
        throw new AlgaPayConnectionError(
          'identity_mismatch',
          `Delegation ${d.delegation_id} expects remote_request_id "${d.remote_request_id}", but snapshot mapped external_reference "${byRefMatch.external_reference}" to "${byRefMatch.request_id}".`,
        );
      }

      const matched = byIdMatch ?? byRefMatch;
      if (!matched) continue;

      if (byIdMatch) {
        const refOwner = ownerByExternalRef.get(matched.external_reference);
        if (refOwner && refOwner !== d.delegation_id) {
          throw new AlgaPayConnectionError(
            'identity_mismatch',
            `Snapshot request "${matched.request_id}" has external_reference "${matched.external_reference}" owned by a different local delegation.`,
          );
        }
        if (externalReferenceResolver && !expectedRefs.has(matched.external_reference)) {
          throw new AlgaPayConnectionError(
            'identity_mismatch',
            `Snapshot request "${matched.request_id}" external_reference "${matched.external_reference}" does not match delegation ${d.delegation_id}.`,
          );
        }
      }

      if (claimedRequestIds.has(matched.request_id)) {
        throw new AlgaPayConnectionError(
          'identity_mismatch',
          `Multiple local delegations matched snapshot request "${matched.request_id}".`,
        );
      }
      claimedRequestIds.add(matched.request_id);

      if (matched.revision < d.revision) {
        throw new AlgaPayConnectionError(
          'identity_mismatch',
          `Snapshot request "${matched.request_id}" revision ${matched.revision} is behind local delegation revision ${d.revision}.`,
        );
      }

      await tx.updateDelegationReconciliation(tenant, connectionId, d.delegation_id, {
        remote_request_id: matched.request_id,
        revision: matched.revision,
        state: matched.state,
        authority_expires_at: new Date(matched.collection.authority_until),
        writer_generation: targetGeneration,
      });
      reconciled += 1;
    }

    return reconciled;
  }

  // ── Revoke ───────────────────────────────────────────────────────────────

  /**
   * Two steps, each its own tenant-locked transaction.
   *
   * 1. Local cut (immediate, atomic): status `disconnected`, health `revoked`, `revoked_at`,
   *    mappings retired (`status = 'retired', is_default = false`, rows preserved), and
   *    `remote_revoke_pending` set with the revoke intent (one Idempotency-Key and the exact request body).
   *    The poll handle is deleted; the credentials are kept. The usability guards refuse a disconnected
   *    row from this moment on.
   * 2. Remote revoke (`retryRemoteRevoke`): AlgaPay confirms with a 200, the confirmation is persisted, the
   *    credentials are deleted, then the pending state is cleared.
   *
   * If step 2 fails or the process dies between the steps the row stays disconnected and pending; calling
   * `revoke` again, `retryRemoteRevoke` or the retry action finishes it, replaying the same intent.
   * No financial or mapping row is deleted.
   */
  async revoke(
    tenant: string,
    connectionId?: string,
    reason = DEFAULT_REVOKE_REASON,
    initiatorReference?: string,
  ): Promise<AlgaPayConnectionView> {
    const cut = await this.deps.store.transaction(tenant, async (tx) => {
      const row = await this.load(tx, tenant, connectionId);
      if (row.status === 'disconnected') return row; // already cut; may still have a pending remote revoke
      const stored = await this.deps.secrets.get(tenant, algaPayCredentialsSecretName(row.connection_id));
      const recordedAt = this.clock().toISOString();
      const request: RevokeConnectionRequest = {
        reason,
        ...(initiatorReference ? { initiator_reference: initiatorReference } : {}),
      };
      // Nothing to revoke remotely only if the row never had a remote identity. A connected row whose
      // credentials are gone cannot be confirmed, so it is flagged for reconciliation instead.
      let pending: NonNullable<AlgapayConnectionStateJson['remote_revoke_pending']> | null = null;
      if (stored) {
        pending = {
          reason: 'awaiting_remote_revoke',
          recorded_at: recordedAt,
          revoke_reason: reason,
          request,
          idempotency_key: newRevokeIdempotencyKey(),
          target_connection_id: row.capabilities?.remote_connection_id ?? undefined,
        };
      } else if (row.capabilities?.remote_connection_id) {
        pending = {
          reason: 'needs_reconciliation',
          detail: 'credentials_missing',
          recorded_at: recordedAt,
          revoke_reason: reason,
          request,
          idempotency_key: newRevokeIdempotencyKey(),
          target_connection_id: row.capabilities.remote_connection_id,
        };
      }
      const updated = await tx.update(tenant, row.connection_id, {
        status: 'disconnected',
        health: 'revoked',
        revoked_at: this.clock(),
        capabilities: {
          ...(row.capabilities ?? {}),
          flow: { state: 'none', expires_at: null },
          transfer: null,
          remote_revoke_pending: pending,
        },
      });
      // Retire mappings atomically with the local cut while preserving all mapping, delegation & financial rows.
      await tx.updateMappingsByConnection(tenant, row.connection_id, {
        status: 'retired',
        is_default: false,
      });
      // Only the poll handle goes now. The credentials stay until AlgaPay confirms the revoke.
      await this.deps.secrets.delete(tenant, algaPayPollHandleSecretName(row.connection_id));
      return updated;
    });
    return this.retryRemoteRevoke(tenant, cut.connection_id);
  }

  /**
   * Finishes (or retries) the remote revoke of a disconnected connection. Safe to call from the S5 poller:
   * tenant scoped, idempotent, and serialized per tenant by the store's transaction lock. Does nothing
   * unless the row is disconnected with `remote_revoke_pending` set. Three transactions, so each stage is
   * durable before the next begins:
   *
   * 1. intent: rows cut by the first S3 code have no stored key; one is generated and persisted before the
   *    remote call so every later replay reuses it.
   * 2. attempt: one `client.revokeConnection(request, { idempotencyKey })` with the STORED request and key.
   *    Only a confirming 200 (`checkRevokeConfirmation`) is accepted, and it is persisted
   *    (`remote_revoke_confirmation`, pending -> `cleanup_pending`). Every other outcome keeps the row
   *    pending and records `remote_revoke_failed` (transient) or `needs_reconciliation` with a detail code.
   *    Already confirmed: no remote call.
   * 3. cleanup: after a persisted confirmation, delete the credentials secret, then clear pending. If the
   *    delete throws, the row stays `cleanup_pending` and a retry repeats only this step.
   */
  async retryRemoteRevoke(tenant: string, connectionId?: string): Promise<AlgaPayConnectionView> {
    await this.ensureRevokeIntent(tenant, connectionId);
    await this.deps.store.transaction(tenant, (tx) => this.attemptRemoteRevoke(tx, tenant, connectionId));
    return this.deps.store.transaction(tenant, (tx) => this.finishRevokeCleanup(tx, tenant, connectionId));
  }

  private async ensureRevokeIntent(tenant: string, connectionId?: string): Promise<void> {
    await this.deps.store.transaction(tenant, async (tx) => {
      const row = await this.load(tx, tenant, connectionId);
      const pending = row.capabilities?.remote_revoke_pending;
      if (row.status !== 'disconnected' || !pending || row.capabilities?.remote_revoke_confirmation) return;
      if (pending.idempotency_key && pending.request && pending.target_connection_id) return;
      await tx.update(tenant, row.connection_id, {
        capabilities: {
          ...(row.capabilities ?? {}),
          remote_revoke_pending: {
            ...pending,
            request: pending.request ?? { reason: pending.revoke_reason ?? DEFAULT_REVOKE_REASON },
            idempotency_key: pending.idempotency_key ?? newRevokeIdempotencyKey(),
            target_connection_id: pending.target_connection_id ?? row.capabilities?.remote_connection_id ?? undefined,
          },
        },
      });
    });
  }

  private async attemptRemoteRevoke(
    tx: AlgaPayConnectionTx,
    tenant: string,
    connectionId?: string,
  ): Promise<void> {
    const row = await this.load(tx, tenant, connectionId);
    const pending = row.capabilities?.remote_revoke_pending;
    if (row.status !== 'disconnected' || !pending) return;
    if (row.capabilities?.remote_revoke_confirmation) return; // confirmed already: cleanup only

    const attemptedAt = this.clock().toISOString();
    const record = (reason: string, detail: string | null) => {
      const attempts = (pending.attempts ?? 0) + (reason === 'remote_revoke_failed' ? 1 : 0);
      const exhausted = reason === 'remote_revoke_failed' && attempts >= MAX_TRANSIENT_REVOKE_ATTEMPTS;
      return tx.update(tenant, row.connection_id, {
        capabilities: {
          ...(row.capabilities ?? {}),
          remote_revoke_pending: {
            ...pending,
            reason: exhausted ? 'needs_reconciliation' : reason,
            detail: exhausted ? 'retries_exhausted' : detail,
            last_attempt_at: attemptedAt,
            attempts,
          },
        },
      });
    };

    // Missing credentials are not proof that an earlier attempt was confirmed.
    const stored = await this.deps.secrets.get(tenant, algaPayCredentialsSecretName(row.connection_id));
    if (!stored) {
      await record('needs_reconciliation', 'credentials_missing');
      return;
    }
    const request = pending.request;
    const idempotencyKey = pending.idempotency_key;
    if (!request || !idempotencyKey) {
      await record('needs_reconciliation', 'revoke_intent_missing');
      return;
    }

    let response: RevokeConnectionResponse;
    try {
      response = await this.withCredentialsForRemoteRevoke(row, (client) =>
        client.revokeConnection(request, { idempotencyKey }),
      );
    } catch (error) {
      const failure = classifyRemoteRevokeFailure(error);
      await record(failure.reason, failure.detail);
      return;
    }

    const mismatch = checkRevokeConfirmation(row, this.deps.config.environment, response, pending.target_connection_id);
    if (mismatch) {
      await record('needs_reconciliation', mismatch);
      return;
    }
    await tx.update(tenant, row.connection_id, {
      capabilities: {
        ...(row.capabilities ?? {}),
        remote_revoke_confirmation: {
          remote_revoked_at: response.connection.revoked_at as string,
          confirmed_at: attemptedAt,
        },
        remote_revoke_pending: { ...pending, reason: 'cleanup_pending', detail: null, last_attempt_at: attemptedAt },
      },
    });
  }

  private async finishRevokeCleanup(
    tx: AlgaPayConnectionTx,
    tenant: string,
    connectionId?: string,
  ): Promise<AlgaPayConnectionView> {
    const row = await this.load(tx, tenant, connectionId);
    const pending = row.capabilities?.remote_revoke_pending;
    if (row.status !== 'disconnected' || !pending || !row.capabilities?.remote_revoke_confirmation) {
      return toConnectionView(row);
    }
    try {
      await this.deps.secrets.delete(tenant, algaPayCredentialsSecretName(row.connection_id));
    } catch {
      // Confirmed; only cleanup is outstanding. Stay pending so the retry repeats just this step.
      const stuck = await tx.update(tenant, row.connection_id, {
        capabilities: {
          ...(row.capabilities ?? {}),
          remote_revoke_pending: { ...pending, reason: 'cleanup_pending', detail: 'credential_cleanup_failed' },
        },
      });
      return toConnectionView(stuck);
    }
    const updated = await tx.update(tenant, row.connection_id, {
      capabilities: { ...(row.capabilities ?? {}), remote_revoke_pending: null },
    });
    return toConnectionView(updated);
  }

  // ── Internals ────────────────────────────────────────────────────────────

  private async load(tx: AlgaPayConnectionTx, tenant: string, connectionId?: string): Promise<AlgapayConnectionRow> {
    const row = connectionId ? await tx.findById(tenant, connectionId) : await tx.findLatest(tenant);
    if (!row) throw new AlgaPayConnectionError('not_found', 'AlgaPay connection not found.');
    return row;
  }

  private assertIdentity(row: AlgapayConnectionRow, current: ConnectionCurrent): void {
    if (current.tenant_reference !== row.tenant_ref || current.installation_reference !== row.installation_ref) {
      throw new AlgaPayConnectionError('identity_mismatch', 'AlgaPay connection does not match this installation and tenant.');
    }
  }

  private assertTransferIdentity(
    row: AlgapayConnectionRow,
    targetInstallationRef: string,
    current: ConnectionCurrent,
  ): void {
    const expectedRemoteId = row.capabilities?.remote_connection_id;
    if (expectedRemoteId && current.connection_id !== expectedRemoteId) {
      throw new AlgaPayConnectionError(
        'identity_mismatch',
        'Transfer exchange returned a different remote connection id.',
        row.status,
      );
    }
    if (current.tenant_reference !== row.tenant_ref || current.installation_reference !== targetInstallationRef) {
      throw new AlgaPayConnectionError(
        'identity_mismatch',
        'Transfer exchange does not match this tenant and target installation.',
        row.status,
      );
    }
  }

  /**
   * The remote side already reports the connection as revoked, so the credentials are no longer needed
   * unless a local revoke is still pending (unconfirmed, or confirmed with cleanup outstanding). Then they
   * are kept and `retryRemoteRevoke` owns their deletion.
   */
  private async cleanupAfterRemoteDisconnect(tenant: string, row: AlgapayConnectionRow): Promise<void> {
    await this.deps.secrets.delete(tenant, algaPayPollHandleSecretName(row.connection_id));
    if (row.capabilities?.remote_revoke_pending) return;
    await this.deps.secrets.delete(tenant, algaPayCredentialsSecretName(row.connection_id));
  }

  private persistedHolder(tenant: string, connectionId: string): CredentialsHolder {
    const name = algaPayCredentialsSecretName(connectionId);
    return {
      get: async () => {
        const raw = await this.deps.secrets.get(tenant, name);
        return raw ? (JSON.parse(raw) as ConnectionCredentials) : null;
      },
      save: (next) => this.deps.secrets.set(tenant, name, JSON.stringify(next)),
    };
  }

  /** General credential use. Refuses every disconnected or revoked row, whatever the secret store holds. */
  private async withCredentials<T>(
    row: AlgapayConnectionRow,
    holder: CredentialsHolder,
    fn: (client: AlgaPayClient) => Promise<T>,
    options?: { writerGeneration?: number },
  ): Promise<T> {
    if (row.status === 'disconnected' || row.revoked_at) {
      throw new AlgaPayConnectionError(
        'connection_unusable',
        'AlgaPay connection is disconnected; its credentials may not be used.',
        row.status,
      );
    }
    return this.runWithCredentials(holder, fn, options);
  }

  /**
   * The only way to use the credentials of a disconnected row, and only while its remote revoke is
   * pending. `fn` is the remote revoke call.
   */
  private async withCredentialsForRemoteRevoke<T>(
    row: AlgapayConnectionRow,
    fn: (client: AlgaPayClient) => Promise<T>,
  ): Promise<T> {
    if (row.status !== 'disconnected' || !row.capabilities?.remote_revoke_pending) {
      throw new AlgaPayConnectionError('invalid_state', 'No remote revoke is pending for this connection.', row.status);
    }
    return this.runWithCredentials(this.persistedHolder(row.tenant, row.connection_id), fn);
  }

  /**
   * Runs `fn` with an authenticated client. Refreshes proactively when the access token is expired and
   * reactively on a 401, saving the rotated tokens back before use. A rejected refresh token surfaces
   * as `credentials_rejected`. Refresh errors are tagged so the revoke path can report them, but none of
   * them is ever treated as success.
   */
  private async runWithCredentials<T>(
    holder: CredentialsHolder,
    fn: (client: AlgaPayClient) => Promise<T>,
    options?: { writerGeneration?: number },
  ): Promise<T> {
    let credentials = await holder.get();
    if (!credentials) throw new AlgaPayConnectionError('no_credentials', 'AlgaPay credentials are not available.');

    const rotate = async (): Promise<ConnectionCredentials> => {
      try {
        const next = await this.client().refreshCredentials({ refresh_token: credentials!.refresh_token });
        await holder.save(next);
        return next;
      } catch (error) {
        if (error instanceof AlgaPayAuthError || error instanceof AlgaPayConflictError) {
          const rejected = new AlgaPayConnectionError('credentials_rejected', 'AlgaPay rejected the stored credentials; reauthorization is required.');
          refreshErrors.add(rejected);
          throw rejected;
        }
        if (typeof error === 'object' && error !== null) refreshErrors.add(error);
        throw error;
      }
    };

    if (new Date(credentials.expires_at).getTime() - TOKEN_SKEW_MS <= this.clock().getTime()) {
      credentials = await rotate();
    }
    try {
      return await fn(this.client(credentials.access_token, options));
    } catch (error) {
      if (error instanceof AlgaPayAuthError && error.status === 401) {
        credentials = await rotate();
        return fn(this.client(credentials.access_token, options));
      }
      throw error;
    }
  }
}
