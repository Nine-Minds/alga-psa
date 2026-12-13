import {
  AlgaPayAuthError,
  AlgaPayConflictError,
  AlgaPayCursorExpiredError,
  type AlgaPayClient,
  type ConnectionCredentials,
  type ConnectionCurrent,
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
  | 'connection_unusable';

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
  revokedAt: string | null;
  /** Whether outbound attempts may run now (the guard's verdict). */
  usable: boolean;
  /** Restricted/offline/pending-requirements connections can run reauthorize. */
  canReauthorize: boolean;
}

export interface AlgaPayApproval {
  approvalUrl: string;
  expiresAt: string;
}

const TOKEN_SKEW_MS = 30_000;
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
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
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
    const resumed = await this.deps.store.transaction(tenant, async (tx) => {
      const existing = await tx.findLatest(tenant);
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
      if (updated.status === 'disconnected') await this.deleteSecrets(tenant, row.connection_id);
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
    const current = await this.withCredentials(this.persistedHolder(tenant, row.connection_id), (client) =>
      client.getCurrentConnection(),
    );
    this.assertIdentity(row, current);
    const patch = mapConnectionCurrentToPatch(current, row.capabilities ?? {});
    const updated = await tx.update(tenant, row.connection_id, patch);
    if (updated.status === 'disconnected') await this.deleteSecrets(tenant, row.connection_id);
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
          this.withCredentials(this.persistedHolder(tenant, row.connection_id), (client) =>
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
   * Cuts local access first (status, revoked_at, secrets), then asks AlgaPay to revoke. If the remote
   * call fails the local cut stands and `remote_revoke_pending` records that it still has to happen.
   * No financial row is touched.
   */
  async revoke(tenant: string, connectionId?: string, reason = 'Disconnected by merchant administrator'): Promise<AlgaPayConnectionView> {
    const { view, credentials } = await this.deps.store.transaction(tenant, async (tx) => {
      const row = await this.load(tx, tenant, connectionId);
      if (row.status === 'disconnected') return { view: toConnectionView(row), credentials: null };
      const stored = await this.deps.secrets.get(tenant, algaPayCredentialsSecretName(row.connection_id));
      const credentials = stored ? (JSON.parse(stored) as ConnectionCredentials) : null;
      const updated = await tx.update(tenant, row.connection_id, {
        status: 'disconnected',
        health: 'revoked',
        revoked_at: this.clock(),
        capabilities: {
          ...(row.capabilities ?? {}),
          flow: { state: 'none', expires_at: null },
          remote_revoke_pending: credentials ? { reason: 'in_progress', recorded_at: this.clock().toISOString() } : null,
        },
      });
      await this.deleteSecrets(tenant, row.connection_id);
      return { view: toConnectionView(updated), credentials };
    });
    if (!credentials) return view;

    // Local access is already gone; the remote call uses the credentials held only in memory.
    let current = credentials;
    const holder: CredentialsHolder = {
      get: async () => current,
      save: async (next) => {
        current = next;
      },
    };
    let remoteError: unknown = null;
    try {
      await this.withCredentials(holder, (client) => client.revokeConnection({ reason }));
    } catch (error) {
      remoteError = error;
    }
    return this.deps.store.transaction(tenant, async (tx) => {
      const row = await this.load(tx, tenant, view.connectionId);
      const updated = await tx.update(tenant, row.connection_id, {
        capabilities: {
          ...(row.capabilities ?? {}),
          remote_revoke_pending: remoteError
            ? { reason: 'remote_revoke_failed', recorded_at: this.clock().toISOString() }
            : null,
        },
      });
      return toConnectionView(updated);
    });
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

  private async deleteSecrets(tenant: string, connectionId: string): Promise<void> {
    await this.deps.secrets.delete(tenant, algaPayCredentialsSecretName(connectionId));
    await this.deps.secrets.delete(tenant, algaPayPollHandleSecretName(connectionId));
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

  /**
   * Runs `fn` with an authenticated client. Refreshes proactively when the access token is expired and
   * reactively on a 401, saving the rotated tokens back before use. A rejected refresh token surfaces
   * as `credentials_rejected`.
   */
  private async withCredentials<T>(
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
          throw new AlgaPayConnectionError('credentials_rejected', 'AlgaPay rejected the stored credentials; reauthorization is required.');
        }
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
