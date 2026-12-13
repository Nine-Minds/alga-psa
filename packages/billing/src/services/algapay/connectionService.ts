import { randomUUID } from 'node:crypto';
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
  type RevokeConnectionRequest,
  type RevokeConnectionResponse,
} from '@alga-psa/shared/lib/algapay';
import type {
  AlgapayConnectionGrantsJson,
  AlgapayConnectionRow,
  AlgapayConnectionStateJson,
  AlgapayConnectionStatus,
} from '@alga-psa/db';
import {
  createAlgaPayClient,
  deriveInstallationRef,
  deriveTenantRef,
  type AlgaPayServerConfig,
} from './connectionConfig';
import type { AlgaPayConnectionStore, AlgaPayConnectionTx, AlgapayConnectionPatch } from './connectionStore';

/**
 * AlgaPay connection lifecycle (plan pl-9b55ce36, slice S3, CONTRACT §1–3).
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

export interface AlgaPaySecretStore {
  get(tenant: string, name: string): Promise<string | undefined>;
  set(tenant: string, name: string, value: string): Promise<void>;
  delete(tenant: string, name: string): Promise<void>;
}

export const algaPayPollHandleSecretName = (connectionId: string) => `algapay_poll_handle_${connectionId}`;
export const algaPayCredentialsSecretName = (connectionId: string) => `algapay_credentials_${connectionId}`;

export type AlgaPayConnectionErrorCode =
  | 'not_found'
  | 'no_credentials'
  | 'credentials_rejected'
  | 'invalid_state'
  | 'identity_mismatch'
  | 'not_connected'
  | 'connection_unusable'
  | 'remote_revoke_pending';

export class AlgaPayConnectionError extends Error {
  constructor(
    readonly code: AlgaPayConnectionErrorCode,
    message: string,
    readonly connectionStatus?: AlgapayConnectionStatus,
  ) {
    super(message);
    this.name = 'AlgaPayConnectionError';
  }
}

export interface AlgaPayConnectionDeps {
  store: AlgaPayConnectionStore;
  secrets: AlgaPaySecretStore;
  config: AlgaPayServerConfig;
  clock?: () => Date;
  /** Override for tests (e.g. point at the simulator). */
  clientFactory?: (accessToken?: string) => AlgaPayClient;
}

export type AlgaPayFlowState = 'awaiting_approval' | 'expired' | 'abandoned' | 'none';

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
  /** Whether outbound attempts may run now (the guard's verdict). */
  usable: boolean;
  /** Restricted/offline/pending-requirements connections can run reauthorize. */
  canReauthorize: boolean;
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

/** The single rule for whether new outbound attempts may start. */
export function isAlgaPayConnectionUsable(row: Pick<AlgapayConnectionRow, 'status' | 'revoked_at'> | null): boolean {
  return !!row && row.status === 'ready' && !row.revoked_at;
}

/**
 * The one gate later slices call before any outbound attempt. Refuses unless the tenant's latest
 * connection is `ready` and not revoked.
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
    terms: { ...current.active_terms_reference },
    degraded_reason: current.health.degraded_reason ?? null,
    fee_schedule: current.fee_schedule ? structuredClone(current.fee_schedule) : null,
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
    usable: isAlgaPayConnectionUsable(row),
    canReauthorize: REAUTHORIZABLE.has(row.status),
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

  private client(accessToken?: string): AlgaPayClient {
    return this.deps.clientFactory
      ? this.deps.clientFactory(accessToken)
      : createAlgaPayClient(this.deps.config, { accessToken, clock: this.clock });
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

  // ── Start / restart ──────────────────────────────────────────────────────

  /**
   * Begins (or restarts) hosted onboarding. Reuses the tenant's row when it is still awaiting
   * authorization (abandoned or expired flows simply get a new poll handle). A connection that already
   * has a remote identity is resumed from local state and refreshed via GET current instead.
   */
  async start(
    tenant: string,
  ): Promise<{ view: AlgaPayConnectionView; approval: AlgaPayApproval | null }> {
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
      if (existing && existing.status !== 'disconnected' && existing.status !== 'pending_authorization') {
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
      const approval = await this.beginFlow(tx, tenant, row, () =>
        this.client().createConnection({ installation_reference: installationRef, tenant_reference: tenantRef }),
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

  private async beginFlow(
    tx: AlgaPayConnectionTx,
    tenant: string,
    row: AlgapayConnectionRow,
    call: () => Promise<{ poll_handle: string; approval_url: string; expires_at: string }>,
  ): Promise<AlgaPayApproval> {
    const response = await call();
    await this.deps.secrets.set(tenant, algaPayPollHandleSecretName(row.connection_id), response.poll_handle);
    await tx.update(tenant, row.connection_id, {
      capabilities: {
        ...(row.capabilities ?? {}),
        flow: { state: 'awaiting_approval', expires_at: response.expires_at },
      },
    });
    return { approvalUrl: response.approval_url, expiresAt: response.expires_at };
  }

  // ── Poll / exchange ──────────────────────────────────────────────────────

  /**
   * Polls the outbound exchange once. Pending leaves the row untouched. Approval is exchanged exactly
   * once: the poll handle is the only gate, and it is removed as soon as the exchange is applied.
   */
  async poll(tenant: string, connectionId?: string): Promise<AlgaPayConnectionView> {
    return this.deps.store.transaction(tenant, async (tx) => {
      const row = await this.load(tx, tenant, connectionId);
      const handleName = algaPayPollHandleSecretName(row.connection_id);
      const handle = await this.deps.secrets.get(tenant, handleName);
      if (!handle) return toConnectionView(row);

      const caps = row.capabilities ?? {};
      const flowExpiry = caps.flow?.expires_at;
      if (flowExpiry && new Date(flowExpiry).getTime() <= this.clock().getTime()) {
        return this.endFlow(tx, tenant, row, 'expired');
      }

      let result;
      try {
        result = await this.client().exchangeConnection({ poll_handle: handle });
      } catch (error) {
        if (error instanceof AlgaPayCursorExpiredError) return this.endFlow(tx, tenant, row, 'expired');
        if (error instanceof AlgaPayConflictError) {
          if (error.code === 'onboarding_abandoned') return this.endFlow(tx, tenant, row, 'abandoned');
          if (error.code === 'approval_already_exchanged') {
            // A prior exchange succeeded but was not fully applied; credentials are already stored.
            await this.deps.secrets.delete(tenant, handleName);
            const stored = await this.deps.secrets.get(tenant, algaPayCredentialsSecretName(row.connection_id));
            if (!stored) return this.endFlow(tx, tenant, row, 'abandoned');
            return toConnectionView(await this.applyRemoteState(tx, tenant, row));
          }
        }
        throw error;
      }

      if (result.status === 'pending_approval') return toConnectionView(row);

      this.assertIdentity(row, result.connection);
      await this.deps.secrets.set(
        tenant,
        algaPayCredentialsSecretName(row.connection_id),
        JSON.stringify(result.credentials),
      );
      const patch = mapConnectionCurrentToPatch(result.connection, caps);
      patch.capabilities = { ...patch.capabilities, flow: { state: 'none', expires_at: null } };
      const updated = await tx.update(tenant, row.connection_id, patch);
      await this.deps.secrets.delete(tenant, handleName);
      if (updated.status === 'disconnected') await this.cleanupAfterRemoteDisconnect(tenant, updated);
      return toConnectionView(updated);
    });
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
    const patch = mapConnectionCurrentToPatch(current, row.capabilities ?? {});
    const updated = await tx.update(tenant, row.connection_id, patch);
    if (updated.status === 'disconnected') await this.cleanupAfterRemoteDisconnect(tenant, updated);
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

  // ── Reauthorize ──────────────────────────────────────────────────────────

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

  // ── Revoke ───────────────────────────────────────────────────────────────

  /**
   * Two steps, each its own tenant-locked transaction.
   *
   * 1. Local cut (immediate, atomic): status `disconnected`, health `revoked`, `revoked_at`, and
   *    `remote_revoke_pending` set with the revoke intent (one Idempotency-Key and the exact request body).
   *    The poll handle is deleted; the credentials are kept. The usability guards refuse a disconnected
   *    row from this moment on.
   * 2. Remote revoke (`retryRemoteRevoke`): AlgaPay confirms with a 200, the confirmation is persisted, the
   *    credentials are deleted, then the pending state is cleared.
   *
   * If step 2 fails or the process dies between the steps the row stays disconnected and pending; calling
   * `revoke` again, `retryRemoteRevoke` or the retry action finishes it, replaying the same intent.
   * No financial row is touched.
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
          remote_revoke_pending: pending,
        },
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
  ): Promise<T> {
    if (row.status === 'disconnected' || row.revoked_at) {
      throw new AlgaPayConnectionError(
        'connection_unusable',
        'AlgaPay connection is disconnected; its credentials may not be used.',
        row.status,
      );
    }
    return this.runWithCredentials(holder, fn);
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
      return await fn(this.client(credentials.access_token));
    } catch (error) {
      if (error instanceof AlgaPayAuthError && error.status === 401) {
        credentials = await rotate();
        return fn(this.client(credentials.access_token));
      }
      throw error;
    }
  }
}
