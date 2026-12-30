import type { AlgapayConnectionRow, AlgapayConnectionStatus } from '@alga-psa/db';

/** Provider identifier stored in `algapay_merchant_mappings.provider` and `algapay_invoice_delegations.provider`. */
export const ALGAPAY_PROVIDER = 'algapay';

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
  | 'remote_revoke_pending'
  | 'no_default_merchant'
  | 'mapping_not_active'
  | 'transfer_reconciliation_pending'
  | 'immutable_routing'
  | 'missing_grant'
  | 'capability_disabled'
  | 'stale_writer_generation'
  | 'connection_revoked';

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

export interface AlgaPayPublishGateErrorMeta {
  connectionId?: string;
  mappingId?: string;
  delegationId?: string;
  connectionStatus?: AlgapayConnectionStatus;
  expectedWriterGeneration?: number;
  activeWriterGeneration?: number;
}

export class AlgaPayPublishGateError extends AlgaPayConnectionError {
  readonly connectionId?: string;
  readonly mappingId?: string;
  readonly delegationId?: string;
  readonly expectedWriterGeneration?: number;
  readonly activeWriterGeneration?: number;

  constructor(
    code: AlgaPayConnectionErrorCode,
    message: string,
    meta: AlgaPayPublishGateErrorMeta = {},
  ) {
    super(code, message, meta.connectionStatus);
    this.name = 'AlgaPayPublishGateError';
    this.connectionId = meta.connectionId;
    this.mappingId = meta.mappingId;
    this.delegationId = meta.delegationId;
    this.expectedWriterGeneration = meta.expectedWriterGeneration;
    this.activeWriterGeneration = meta.activeWriterGeneration;
  }
}

/**
 * The base connection-level usability rule: ready, not revoked, not pending remote revoke,
 * not fenced as a stale writer, and not mid-transfer.
 */
export function isAlgaPayConnectionUsable(
  row: Pick<AlgapayConnectionRow, 'status' | 'revoked_at'> & {
    capabilities?: AlgapayConnectionRow['capabilities'];
  } | null,
): boolean {
  if (!row) return false;
  if (row.status !== 'ready' || row.revoked_at) return false;
  if (row.capabilities?.remote_revoke_pending) return false;
  if (row.capabilities?.writer_fenced) return false;
  if (row.capabilities?.transfer) return false;
  return true;
}
