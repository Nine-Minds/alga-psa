'use server';

import { z } from 'zod';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { featureFlags } from '@alga-psa/core/server';
import { actionError, permissionError, type ActionMessageError, type ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { AlgaPayError } from '@alga-psa/shared/lib/algapay';
import { ALGAPAY_FEATURE_FLAG } from '../services/algapay/connectionConfig';
import {
  AlgaPayConnectionError,
  type AlgaPayApproval,
  type AlgaPayConnectionView,
  type AlgaPayMerchantMappingView,
  type AlgaPayTransferReconciliationResult,
} from '../services/algapay/connectionService';
import { createServerAlgaPayConnectionService } from '../services/algapay/serverFactory';

/**
 * AlgaPay connection lifecycle, merchant default & transfer actions (plan pl-9b55ce36, S3 + S4).
 * Dark: no UI, route or menu imports these.
 *
 * Every action checks, in order: the `alga-pay` flag, `algapay:manage_connection`, then a tenant-scoped
 * lookup (inside the service). Inputs are strict: tier, merchant, scope, tenant or installation fields
 * are rejected, never read. Secrets and poll handles never appear in a result.
 */

export type AlgaPayConnectionActionError = ActionMessageError | ActionPermissionError;

const KEY = 'msp/billing-settings:algapay.errors';

const connectionIdInput = z.object({ connectionId: z.string().uuid().optional() }).strict();
const revokeInput = z.object({ connectionId: z.string().uuid().optional(), confirm: z.literal(true) }).strict();
const startInput = z.object({}).strict();
const setDefaultMerchantInput = z.object({ mappingId: z.string().uuid() }).strict();
const initiateTransferInput = z
  .object({
    connectionId: z.string().uuid().optional(),
    reason: z.enum(['transfer', 'writer_rotation']).optional(),
  })
  .strict();

async function gate(
  user: { user_id: string },
  tenant: string,
): Promise<AlgaPayConnectionActionError | null> {
  if (!(await featureFlags.isEnabled(ALGAPAY_FEATURE_FLAG, { userId: user.user_id, tenantId: tenant }))) {
    return actionError('AlgaPay is not enabled for this account.', `${KEY}.notEnabled`);
  }
  if (!(await hasPermission(user as never, 'algapay', 'manage_connection'))) {
    return permissionError('Permission denied: algapay:manage_connection is required.', `${KEY}.permissionDenied`);
  }
  return null;
}

function failure(error: unknown): AlgaPayConnectionActionError {
  if (error instanceof AlgaPayConnectionError) {
    const messages: Record<string, string> = {
      not_found: 'AlgaPay connection not found.',
      no_credentials: 'The AlgaPay connection has no credentials. Start or reauthorize the connection.',
      credentials_rejected: 'AlgaPay rejected the stored credentials. Reauthorize the connection.',
      invalid_state: error.message,
      identity_mismatch: 'The AlgaPay connection does not match this installation.',
      not_connected: 'AlgaPay is not connected.',
      connection_unusable: error.message,
      remote_revoke_pending: error.message,
      no_default_merchant: 'No active default AlgaPay merchant is configured for this account.',
      mapping_not_active: error.message,
      transfer_reconciliation_pending: error.message,
      immutable_routing: 'Existing delegated invoices cannot be re-routed to another merchant or connection.',
      missing_grant: 'The AlgaPay connection does not hold the required permission grant.',
      capability_disabled: 'The requested AlgaPay capability is not enabled for this merchant.',
      stale_writer_generation: 'This installation has been superseded by a newer authorized writer. Complete installation transfer and reconciliation.',
      connection_revoked: 'This AlgaPay connection has been revoked.',
    };
    return actionError(messages[error.code] ?? 'The AlgaPay action failed.', `${KEY}.${error.code}`);
  }
  if (error instanceof AlgaPayError) {
    // Code and status only: messages are sanitized upstream but never echo remote detail to the client.
    console.error('[algapayConnectionActions] remote error', { code: error.code, status: error.status });
    if (error.code === 'configuration_error') {
      return actionError('AlgaPay is not configured for this installation.', `${KEY}.notConfigured`);
    }
    return actionError('AlgaPay could not be reached or refused the request. No changes were made.', `${KEY}.remote`);
  }
  console.error('[algapayConnectionActions] failed', error instanceof Error ? error.name : 'unknown');
  return actionError('The AlgaPay action failed.', `${KEY}.failed`);
}

function invalidInput(): AlgaPayConnectionActionError {
  return actionError('Invalid request.', `${KEY}.invalidInput`);
}

export const startAlgaPayConnectionAction = withAuth(
  async (
    user,
    { tenant },
    input?: Record<string, never>,
  ): Promise<{ status: AlgaPayConnectionView['status']; approval: AlgaPayApproval | null } | AlgaPayConnectionActionError> => {
    const denied = await gate(user, tenant);
    if (denied) return denied;
    if (!startInput.safeParse(input ?? {}).success) return invalidInput();
    try {
      const service = await createServerAlgaPayConnectionService();
      const { view, approval } = await service.start(tenant);
      return { status: view.status, approval };
    } catch (error) {
      return failure(error);
    }
  },
);

export const pollAlgaPayConnectionAction = withAuth(
  async (user, { tenant }, input?: { connectionId?: string }): Promise<AlgaPayConnectionView | AlgaPayConnectionActionError> => {
    const denied = await gate(user, tenant);
    if (denied) return denied;
    const parsed = connectionIdInput.safeParse(input ?? {});
    if (!parsed.success) return invalidInput();
    try {
      return await (await createServerAlgaPayConnectionService()).poll(tenant, parsed.data.connectionId);
    } catch (error) {
      return failure(error);
    }
  },
);

export const getAlgaPayConnectionStatusAction = withAuth(
  async (user, { tenant }, input?: { connectionId?: string }): Promise<AlgaPayConnectionView | null | AlgaPayConnectionActionError> => {
    const denied = await gate(user, tenant);
    if (denied) return denied;
    const parsed = connectionIdInput.safeParse(input ?? {});
    if (!parsed.success) return invalidInput();
    try {
      const view = await (await createServerAlgaPayConnectionService()).getStatus(tenant, parsed.data.connectionId);
      if (!view && parsed.data.connectionId) return actionError('AlgaPay connection not found.', `${KEY}.not_found`);
      return view;
    } catch (error) {
      return failure(error);
    }
  },
);

export const refreshAlgaPayConnectionAction = withAuth(
  async (user, { tenant }, input?: { connectionId?: string }): Promise<AlgaPayConnectionView | AlgaPayConnectionActionError> => {
    const denied = await gate(user, tenant);
    if (denied) return denied;
    const parsed = connectionIdInput.safeParse(input ?? {});
    if (!parsed.success) return invalidInput();
    try {
      return await (await createServerAlgaPayConnectionService()).refreshState(tenant, parsed.data.connectionId);
    } catch (error) {
      return failure(error);
    }
  },
);

export const reauthorizeAlgaPayConnectionAction = withAuth(
  async (
    user,
    { tenant },
    input?: { connectionId?: string },
  ): Promise<{ status: AlgaPayConnectionView['status']; approval: AlgaPayApproval } | AlgaPayConnectionActionError> => {
    const denied = await gate(user, tenant);
    if (denied) return denied;
    const parsed = connectionIdInput.safeParse(input ?? {});
    if (!parsed.success) return invalidInput();
    try {
      const { view, approval } = await (await createServerAlgaPayConnectionService()).reauthorize(tenant, parsed.data.connectionId);
      return { status: view.status, approval };
    } catch (error) {
      return failure(error);
    }
  },
);

export const revokeAlgaPayConnectionAction = withAuth(
  async (
    user,
    { tenant },
    input?: { connectionId?: string; confirm: true },
  ): Promise<AlgaPayConnectionView | AlgaPayConnectionActionError> => {
    const denied = await gate(user, tenant);
    if (denied) return denied;
    const parsed = revokeInput.safeParse(input ?? {});
    if (!parsed.success) return invalidInput();
    try {
      return await (await createServerAlgaPayConnectionService()).revoke(tenant, parsed.data.connectionId);
    } catch (error) {
      return failure(error);
    }
  },
);

/**
 * Retries the remote revoke of a disconnected connection whose revoke has not been confirmed yet. Needs
 * no confirmation (the merchant already confirmed the disconnect) and does nothing when nothing is pending.
 */
export const retryAlgaPayRemoteRevokeAction = withAuth(
  async (
    user,
    { tenant },
    input?: { connectionId?: string },
  ): Promise<AlgaPayConnectionView | AlgaPayConnectionActionError> => {
    const denied = await gate(user, tenant);
    if (denied) return denied;
    const parsed = connectionIdInput.safeParse(input ?? {});
    if (!parsed.success) return invalidInput();
    try {
      return await (await createServerAlgaPayConnectionService()).retryRemoteRevoke(tenant, parsed.data.connectionId);
    } catch (error) {
      return failure(error);
    }
  },
);

/** Lists all AlgaPay merchant mappings for the caller's tenant. Dark action (S4). */
export const listAlgaPayMerchantMappingsAction = withAuth(
  async (
    user,
    { tenant },
    input?: Record<string, never>,
  ): Promise<AlgaPayMerchantMappingView[] | AlgaPayConnectionActionError> => {
    const denied = await gate(user, tenant);
    if (denied) return denied;
    if (!startInput.safeParse(input ?? {}).success) return invalidInput();
    try {
      return await (await createServerAlgaPayConnectionService()).listMerchantMappings(tenant);
    } catch (error) {
      return failure(error);
    }
  },
);

/** Switches the tenant's active default AlgaPay merchant for future obligations only. Dark action (S4). */
export const setDefaultAlgaPayMerchantAction = withAuth(
  async (
    user,
    { tenant },
    input?: { mappingId: string },
  ): Promise<AlgaPayMerchantMappingView | AlgaPayConnectionActionError> => {
    const denied = await gate(user, tenant);
    if (denied) return denied;
    const parsed = setDefaultMerchantInput.safeParse(input ?? {});
    if (!parsed.success) return invalidInput();
    try {
      return await (await createServerAlgaPayConnectionService()).setDefaultMerchant(tenant, parsed.data.mappingId);
    } catch (error) {
      return failure(error);
    }
  },
);

/**
 * Initiates an authorized installation transfer or writer rotation for the caller's tenant.
 * Target installation identity is always derived server-side from server config. Dark action (S4).
 */
export const initiateAlgaPayTransferAction = withAuth(
  async (
    user,
    { tenant },
    input?: { connectionId?: string; reason?: 'transfer' | 'writer_rotation' },
  ): Promise<{ status: AlgaPayConnectionView['status']; approval: AlgaPayApproval } | AlgaPayConnectionActionError> => {
    const denied = await gate(user, tenant);
    if (denied) return denied;
    const parsed = initiateTransferInput.safeParse(input ?? {});
    if (!parsed.success) return invalidInput();
    try {
      const { view, approval } = await (await createServerAlgaPayConnectionService()).initiateTransfer(
        tenant,
        parsed.data.connectionId,
        { reason: parsed.data.reason },
      );
      return { status: view.status, approval };
    } catch (error) {
      return failure(error);
    }
  },
);

/** Reconciles an exchanged transfer via GET /v1/snapshot and unblocks the rotated writer. Dark action (S4). */
export const reconcileAlgaPayTransferAction = withAuth(
  async (
    user,
    { tenant },
    input?: { connectionId?: string },
  ): Promise<AlgaPayTransferReconciliationResult | AlgaPayConnectionActionError> => {
    const denied = await gate(user, tenant);
    if (denied) return denied;
    const parsed = connectionIdInput.safeParse(input ?? {});
    if (!parsed.success) return invalidInput();
    try {
      return await (await createServerAlgaPayConnectionService()).reconcileTransfer(tenant, parsed.data.connectionId);
    } catch (error) {
      return failure(error);
    }
  },
);
