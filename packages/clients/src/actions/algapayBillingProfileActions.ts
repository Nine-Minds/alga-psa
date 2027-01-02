'use server';

import { authorizeRecordMutation } from '@alga-psa/authorization/recordMutationAuthorization';
import { withTransaction } from '@alga-psa/db';
import { z } from 'zod';
import { createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { featureFlags } from '@alga-psa/core/server';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  AlgaPayError,
  PayerSessionPurposeSchema,
  UpdateAlgaPayAutopayPolicyInputSchema,
} from '@alga-psa/shared/lib/algapay';
import { assertMspPermission } from '../lib/authHelpers';
import {
  MspAlgaPayProfileError,
  getMspAlgaPayBillingProfileOverview,
  isAlgaPayConfigError,
  revokeMspAlgaPayBillingProfileConsent,
  startMspAlgaPayBillingProfileSession,
  updateMspAlgaPayBillingProfilePolicy,
  type MspAlgaPayBillingProfileOverview,
  type MspAlgaPaySessionResult,
} from '../lib/algapayProfileHelper';

/**
 * MSP billing-profile AlgaPay saved-method and autopay controls
 * (plan pl-9b55ce36, slice S13, feature F009).
 *
 * Security invariants:
 *  - Every exported action checks the `alga-pay` feature flag FIRST and refuses when off.
 *  - Every exported action enforces `assertMspPermission(user, 'billing', 'read' | 'update', ...)`.
 *  - Strict Zod validation rejects unknown keys (zero credentials accepted or logged).
 */

export type MspAlgaPayBillingProfileActionError = ActionMessageError | ActionPermissionError;

const ALGAPAY_FEATURE_FLAG = 'alga-pay';
const KEY = 'msp/clients:errors.algapay';

// The profile helper reuses one code for several refusals, so its keys follow the message.
const PROFILE_REFUSAL_KEYS: Record<string, string> = {
  'Permission denied: Cannot read AlgaPay auto-pay settings': 'readPermissionDenied',
  'Permission denied: Cannot manage AlgaPay auto-pay settings': 'managePermissionDenied',
  'AlgaPay is not configured for this installation.': 'notConfigured',
  'Billing profile not found.': 'profileNotFound',
  'This billing profile has an active direct auto-pay mandate.': 'directMandateActive',
  'AlgaPay connection is not ready.': 'connectionNotReady',
  'AlgaPay connection belongs to a different installation; complete authorized installation transfer before continuing.': 'connectionOtherInstallation',
  'AlgaPay connection requires snapshot repair before starting payer sessions.': 'connectionNeedsRepair',
  'No online payment methods are enabled on this AlgaPay connection.': 'noPaymentMethods',
  'AlgaPay auto-pay is not enabled on this connection.': 'autopayNotEnabled',
  'AlgaPay connection lacks required customer write permission.': 'customerWriteMissing',
  'AlgaPay connection credentials are unavailable.': 'credentialsUnavailable',
  'AlgaPay connection credentials could not be read.': 'credentialsUnreadable',
  'AlgaPay connection is fenced as a stale writer; complete authorized transfer before continuing.': 'connectionStaleWriter',
  'AlgaPay connection has been revoked.': 'connectionRevoked',
  'AlgaPay returned an invalid hosted payer session URL.': 'invalidSessionUrl',
  'No AlgaPay authorization exists for this billing profile.': 'authorizationMissing',
};

const profileTargetSchema = z
  .object({
    clientId: z.string().uuid(),
    billingProfileId: z.string().uuid(),
  })
  .strict();

const startSessionSchema = profileTargetSchema
  .extend({
    purpose: PayerSessionPurposeSchema.optional(),
  })
  .strict();

const updatePolicySchema = profileTargetSchema
  .merge(UpdateAlgaPayAutopayPolicyInputSchema)
  .strict();

const revokeConsentSchema = profileTargetSchema
  .extend({
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

function mapActionError(error: unknown): MspAlgaPayBillingProfileActionError {
  const refusalKey = error instanceof Error ? PROFILE_REFUSAL_KEYS[error.message] : undefined;
  if (error instanceof Error && error.message.includes('Permission denied')) {
    return permissionError(error.message, refusalKey && `${KEY}.${refusalKey}`);
  }
  if (error instanceof MspAlgaPayProfileError) {
    return actionError(error.message, refusalKey && `${KEY}.${refusalKey}`);
  }
  if (isAlgaPayConfigError(error)) {
    return actionError('AlgaPay is not configured for this installation.', `${KEY}.notConfigured`);
  }
  if (error instanceof AlgaPayError) {
    console.error('[algapayBillingProfileActions] remote error', { code: error.code, status: error.status });
    return actionError('AlgaPay could not complete the request. Please try again.', `${KEY}.remote`);
  }
  console.error('[algapayBillingProfileActions] failed', error instanceof Error ? error.name : 'unknown');
  return actionError('The AlgaPay billing profile action failed.', `${KEY}.failed`);
}

async function checkFlag(
  user: { user_id: string },
  tenant: string,
): Promise<MspAlgaPayBillingProfileActionError | null> {
  if (!(await featureFlags.isEnabled(ALGAPAY_FEATURE_FLAG, { userId: user.user_id, tenantId: tenant }))) {
    return actionError('AlgaPay is not enabled for this account.', `${KEY}.notEnabled`);
  }
  return null;
}

export const getMspBillingProfileAlgaPaySettingsAction = withAuth(
  async (
    user,
    { tenant },
    input: { clientId: string; billingProfileId: string },
  ): Promise<MspAlgaPayBillingProfileOverview | MspAlgaPayBillingProfileActionError> => {
    const flagDenied = await checkFlag(user, tenant);
    if (flagDenied) return flagDenied;

    const parsed = profileTargetSchema.safeParse(input);
    if (!parsed.success) {
      return actionError('Invalid request.', `${KEY}.invalidInput`);
    }

    try {
      await assertMspPermission(
        user,
        'billing',
        'read',
        'Permission denied: Cannot read AlgaPay auto-pay settings',
      );
      const { knex } = await createTenantKnex(tenant);
      return await getMspAlgaPayBillingProfileOverview(
        knex,
        tenant,
        parsed.data.clientId,
        parsed.data.billingProfileId,
      );
    } catch (error) {
      return mapActionError(error);
    }
  },
);

export const startMspBillingProfileAlgaPaySessionAction = withAuth(
  async (
    user,
    { tenant },
    input: {
      clientId: string;
      billingProfileId: string;
      purpose?: 'manage_methods' | 'autopay_authorization';
    },
  ): Promise<MspAlgaPaySessionResult | MspAlgaPayBillingProfileActionError> => {
    const flagDenied = await checkFlag(user, tenant);
    if (flagDenied) return flagDenied;

    const parsed = startSessionSchema.safeParse(input);
    if (!parsed.success) {
      return actionError('Invalid request.', `${KEY}.invalidInput`);
    }

    try {
      await assertMspPermission(
        user,
        'billing',
        'update',
        'Permission denied: Cannot manage AlgaPay auto-pay settings',
      );
      const { knex } = await createTenantKnex(tenant);
      return await withTransaction(knex, async (trx) => {
        await authorizeRecordMutation(trx, {
          tenant, user, resourceType: 'client', action: 'update', recordId: parsed.data.clientId,
        });
        return await startMspAlgaPayBillingProfileSession({
          knex: trx,
          tenant,
          clientId: parsed.data.clientId,
          billingProfileId: parsed.data.billingProfileId,
          purpose: parsed.data.purpose,
        });
      });
    } catch (error) {
      return mapActionError(error);
    }
  },
);

export const updateMspBillingProfileAlgaPayPolicyAction = withAuth(
  async (
    user,
    { tenant },
    input: {
      clientId: string;
      billingProfileId: string;
      maxAmountMinor: number | null;
      scheduleTiming: 'due_date' | 'finalization';
      advanceNoticeDays: number;
    },
  ): Promise<MspAlgaPayBillingProfileOverview | MspAlgaPayBillingProfileActionError> => {
    const flagDenied = await checkFlag(user, tenant);
    if (flagDenied) return flagDenied;

    const parsed = updatePolicySchema.safeParse(input);
    if (!parsed.success) {
      return actionError('Invalid AlgaPay auto-pay policy settings.', `${KEY}.invalidPolicy`);
    }

    try {
      await assertMspPermission(
        user,
        'billing',
        'update',
        'Permission denied: Cannot manage AlgaPay auto-pay settings',
      );
      const { knex } = await createTenantKnex(tenant);
      return await withTransaction(knex, async (trx) => {
        await authorizeRecordMutation(trx, {
          tenant, user, resourceType: 'client', action: 'update', recordId: parsed.data.clientId,
        });
        return await updateMspAlgaPayBillingProfilePolicy({
          knex: trx,
          tenant,
          clientId: parsed.data.clientId,
          billingProfileId: parsed.data.billingProfileId,
          policy: {
            maxAmountMinor: parsed.data.maxAmountMinor,
            scheduleTiming: parsed.data.scheduleTiming,
            advanceNoticeDays: parsed.data.advanceNoticeDays,
          },
        });
      });
    } catch (error) {
      return mapActionError(error);
    }
  },
);

export const revokeMspBillingProfileAlgaPayConsentAction = withAuth(
  async (
    user,
    { tenant },
    input: { clientId: string; billingProfileId: string; reason?: string },
  ): Promise<MspAlgaPayBillingProfileOverview | MspAlgaPayBillingProfileActionError> => {
    const flagDenied = await checkFlag(user, tenant);
    if (flagDenied) return flagDenied;

    const parsed = revokeConsentSchema.safeParse(input);
    if (!parsed.success) {
      return actionError('Invalid request.', `${KEY}.invalidInput`);
    }

    try {
      await assertMspPermission(
        user,
        'billing',
        'update',
        'Permission denied: Cannot manage AlgaPay auto-pay settings',
      );
      const { knex } = await createTenantKnex(tenant);
      return await withTransaction(knex, async (trx) => {
        await authorizeRecordMutation(trx, {
          tenant, user, resourceType: 'client', action: 'update', recordId: parsed.data.clientId,
        });
        return await revokeMspAlgaPayBillingProfileConsent({
          knex: trx,
          tenant,
          clientId: parsed.data.clientId,
          billingProfileId: parsed.data.billingProfileId,
          actorUserId: user.user_id,
          reason: parsed.data.reason,
        });
      });
    } catch (error) {
      return mapActionError(error);
    }
  },
);
