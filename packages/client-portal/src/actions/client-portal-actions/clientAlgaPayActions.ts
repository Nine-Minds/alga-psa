'use server';

/* eslint-disable custom-rules/no-feature-to-feature-imports -- Client portal AlgaPay payer actions intentionally compose billing's shared AlgaPay payer autopay service. */

import { z } from 'zod';
import { createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { listClientBillingProfiles } from '@alga-psa/shared/billingClients/billingProfiles';
import {
  AlgaPayError,
  PayerSessionPurposeSchema,
  UpdateAlgaPayAutopayPolicyInputSchema,
} from '@alga-psa/shared/lib/algapay';
import {
  AlgaPayConnectionError,
  AlgaPayPayerServiceError,
  approveAlgaPayAboveCapInvoice,
  getAlgaPayPayerOverview,
  getAlgaPayPortalInvoiceContexts,
  isAlgaPayFlagEnabled,
  revokeAlgaPayPayerConsent,
  startAlgaPayPayerSession,
  updateAlgaPayPayerAutopayPolicy,
  type AlgaPayPayerOverviewResult,
  type AlgaPayPayerProfileView,
  type AlgaPayPayerSessionResult,
  type AlgaPayPortalInvoiceContext,
} from '@alga-psa/billing/services/algapay';
import {
  getClientIdFromPortalUser,
  hasClientBillingReadPermission,
} from './clientBillingPermissions';
import {
  getPermittedBillingProfileIds,
  restrictToPermittedProfiles,
} from './clientBillingProfileAccess';

/**
 * Client portal AlgaPay payer actions (plan pl-9b55ce36, slice S13, feature F009).
 *
 * Security invariants:
 *  - Every exported action checks `isAlgaPayFlagEnabled` FIRST and refuses when off.
 *  - Every exported action derives the caller's client from `getClientIdFromPortalUser`,
 *    checks `hasClientBillingReadPermission`, and enforces `getPermittedBillingProfileIds`
 *    server-side.
 *  - Strict Zod input validation rejects unknown keys (no credentials, card/bank fields,
 *    or client/tenant spoofing can ever be accepted).
 */

export type ClientPortalAlgaPayActionError = ActionMessageError | ActionPermissionError;

const KEY = 'client-portal:errors.algapay';

// The payer service reuses one code for several refusals, so its keys follow the message.
const PAYER_REFUSAL_KEYS: Record<string, string> = {
  'AlgaPay is not configured for this installation.': 'notConfigured',
  'Billing profile not found.': 'profileNotFound',
  'This billing profile uses a direct auto-pay mandate. Keep using existing direct payment controls.': 'directMandateActive',
  'This billing profile uses a direct auto-pay mandate.': 'directMandateInUse',
  'AlgaPay connection is not ready for payer self-service.': 'connectionNotReadyForPayer',
  'No online payment methods are enabled on this AlgaPay connection.': 'noPaymentMethods',
  'AlgaPay auto-pay is not enabled for this merchant connection.': 'autopayNotEnabled',
  'AlgaPay returned an invalid hosted payer session URL.': 'invalidSessionUrl',
  'AlgaPay connection is not ready.': 'connectionNotReady',
  'No AlgaPay authorization exists for this billing profile.': 'authorizationMissing',
  'Invoice not found.': 'invoiceNotFound',
  'Billing profile not found for invoice.': 'invoiceProfileNotFound',
  'You do not have access to the billing profile for this invoice.': 'invoiceProfileAccessDenied',
  'Invoice is not eligible for automatic payment approval.': 'invoiceNotApprovable',
  'Invoice has no positive collectible balance.': 'invoiceNoBalance',
  'Invoice is not actively delegated to AlgaPay.': 'invoiceNotDelegated',
  'An active AlgaPay auto-pay authorization is required to approve this invoice.': 'invoiceAuthorizationRequired',
  'Invoice currency does not match the auto-pay authorization currency.': 'invoiceCurrencyMismatch',
  'This invoice does not exceed the billing profile auto-pay approval cap.': 'capNotApplicable',
};

const startSessionInputSchema = z
  .object({
    billingProfileId: z.string().uuid(),
    purpose: PayerSessionPurposeSchema.optional(),
  })
  .strict();

const updatePolicyInputSchema = UpdateAlgaPayAutopayPolicyInputSchema.extend({
  billingProfileId: z.string().uuid(),
}).strict();

const revokeConsentInputSchema = z
  .object({
    billingProfileId: z.string().uuid(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

const invoiceContextsInputSchema = z
  .object({
    invoiceIds: z.array(z.string().uuid()).max(200),
  })
  .strict();

const approveInvoiceInputSchema = z
  .object({
    invoiceId: z.string().uuid(),
    expectedAmountMinor: z.number().int().positive().safe(),
    expectedRevision: z.number().int().positive().safe(),
    expectedCurrencyCode: z.string().regex(/^[A-Z]{3}$/),
  })
  .strict();

function mapServiceError(error: unknown): ClientPortalAlgaPayActionError {
  if (error instanceof AlgaPayPayerServiceError) {
    const refusalKey = PAYER_REFUSAL_KEYS[error.message];
    return actionError(error.message, refusalKey && `${KEY}.${refusalKey}`);
  }
  if (error instanceof AlgaPayConnectionError) {
    return actionError('AlgaPay is currently unavailable for this account.', `${KEY}.unavailable`);
  }
  if (error instanceof AlgaPayError) {
    console.error('[clientAlgaPayActions] remote error', { code: error.code, status: error.status });
    return actionError('We could not complete your AlgaPay request. Please try again.', `${KEY}.remote`);
  }
  console.error('[clientAlgaPayActions] unexpected failure', error instanceof Error ? error.name : 'unknown');
  return actionError('We could not complete your payment request. Please try again.', `${KEY}.failed`);
}

async function resolveAuthorizedPortalContext(
  knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  user: Parameters<typeof getClientIdFromPortalUser>[1] & { user_id: string },
  tenant: string,
): Promise<
  | { ok: true; clientId: string; permittedProfiles: Set<string> | null }
  | { ok: false; error: ClientPortalAlgaPayActionError }
> {
  if (!(await isAlgaPayFlagEnabled({ tenantId: tenant, userId: user.user_id }))) {
    return {
      ok: false,
      error: actionError('AlgaPay is not enabled for this account.', `${KEY}.notEnabled`),
    };
  }
  const clientId = await getClientIdFromPortalUser(knex, user, tenant);
  if (!clientId) {
    return {
      ok: false,
      error: permissionError('Unauthorized', `${KEY}.unauthorized`),
    };
  }
  if (!(await hasClientBillingReadPermission(knex, user, tenant))) {
    return {
      ok: false,
      error: permissionError('Unauthorized to access billing data', `${KEY}.billingPermissionDenied`),
    };
  }
  const permittedProfiles = await getPermittedBillingProfileIds(knex, tenant, user as never, clientId);
  return { ok: true, clientId, permittedProfiles };
}

export const getClientPortalAlgaPayOverviewAction = withAuth(
  async (
    user,
    { tenant },
  ): Promise<AlgaPayPayerOverviewResult | ClientPortalAlgaPayActionError> => {
    const { knex } = await createTenantKnex(tenant);
    const authz = await resolveAuthorizedPortalContext(knex, user, tenant);
    if (!authz.ok) return authz.error;

    try {
      const profiles = await listClientBillingProfiles(knex, tenant, authz.clientId);
      const allowed = restrictToPermittedProfiles(profiles, authz.permittedProfiles);
      return await getAlgaPayPayerOverview({
        knex,
        tenant,
        profiles: allowed.map((p) => ({
          billingProfileId: p.billing_profile_id,
          name: p.name,
          isDefault: p.is_default,
        })),
      });
    } catch (error) {
      return mapServiceError(error);
    }
  },
);

export const startClientPortalAlgaPaySessionAction = withAuth(
  async (
    user,
    { tenant },
    input: { billingProfileId: string; purpose?: 'manage_methods' | 'autopay_authorization' },
  ): Promise<AlgaPayPayerSessionResult | ClientPortalAlgaPayActionError> => {
    const { knex } = await createTenantKnex(tenant);
    const authz = await resolveAuthorizedPortalContext(knex, user, tenant);
    if (!authz.ok) return authz.error;

    const parsed = startSessionInputSchema.safeParse(input);
    if (!parsed.success) {
      return actionError('Invalid request.', `${KEY}.invalidInput`);
    }
    if (authz.permittedProfiles && !authz.permittedProfiles.has(parsed.data.billingProfileId)) {
      return permissionError(
        'You do not have access to that billing profile.',
        `${KEY}.profileAccessDenied`,
      );
    }

    try {
      return await startAlgaPayPayerSession({
        knex,
        tenant,
        clientId: authz.clientId,
        billingProfileId: parsed.data.billingProfileId,
        purpose: parsed.data.purpose,
      });
    } catch (error) {
      return mapServiceError(error);
    }
  },
);

export const updateClientPortalAlgaPayPolicyAction = withAuth(
  async (
    user,
    { tenant },
    input: {
      billingProfileId: string;
      maxAmountMinor: number | null;
      scheduleTiming: 'due_date' | 'finalization';
      advanceNoticeDays: number;
    },
  ): Promise<AlgaPayPayerProfileView | ClientPortalAlgaPayActionError> => {
    const { knex } = await createTenantKnex(tenant);
    const authz = await resolveAuthorizedPortalContext(knex, user, tenant);
    if (!authz.ok) return authz.error;

    const parsed = updatePolicyInputSchema.safeParse(input);
    if (!parsed.success) {
      return actionError('Invalid auto-pay policy settings.', `${KEY}.invalidPolicy`);
    }
    if (authz.permittedProfiles && !authz.permittedProfiles.has(parsed.data.billingProfileId)) {
      return permissionError(
        'You do not have access to that billing profile.',
        `${KEY}.profileAccessDenied`,
      );
    }

    try {
      return await updateAlgaPayPayerAutopayPolicy({
        knex,
        tenant,
        clientId: authz.clientId,
        billingProfileId: parsed.data.billingProfileId,
        policy: {
          maxAmountMinor: parsed.data.maxAmountMinor,
          scheduleTiming: parsed.data.scheduleTiming,
          advanceNoticeDays: parsed.data.advanceNoticeDays,
        },
      });
    } catch (error) {
      return mapServiceError(error);
    }
  },
);

export const revokeClientPortalAlgaPayConsentAction = withAuth(
  async (
    user,
    { tenant },
    input: { billingProfileId: string; reason?: string },
  ): Promise<AlgaPayPayerProfileView | ClientPortalAlgaPayActionError> => {
    const { knex } = await createTenantKnex(tenant);
    const authz = await resolveAuthorizedPortalContext(knex, user, tenant);
    if (!authz.ok) return authz.error;

    const parsed = revokeConsentInputSchema.safeParse(input);
    if (!parsed.success) {
      return actionError('Invalid request.', `${KEY}.invalidInput`);
    }
    if (authz.permittedProfiles && !authz.permittedProfiles.has(parsed.data.billingProfileId)) {
      return permissionError(
        'You do not have access to that billing profile.',
        `${KEY}.profileAccessDenied`,
      );
    }

    try {
      return await revokeAlgaPayPayerConsent({
        knex,
        tenant,
        clientId: authz.clientId,
        billingProfileId: parsed.data.billingProfileId,
        actorUserId: user.user_id,
        reason: parsed.data.reason,
      });
    } catch (error) {
      return mapServiceError(error);
    }
  },
);

export const getClientPortalAlgaPayInvoiceContextsAction = withAuth(
  async (
    user,
    { tenant },
    input: { invoiceIds: string[] },
  ): Promise<Record<string, AlgaPayPortalInvoiceContext> | ClientPortalAlgaPayActionError> => {
    const { knex } = await createTenantKnex(tenant);
    const authz = await resolveAuthorizedPortalContext(knex, user, tenant);
    if (!authz.ok) return authz.error;

    const parsed = invoiceContextsInputSchema.safeParse(input);
    if (!parsed.success) {
      return actionError('Invalid request.', `${KEY}.invalidInput`);
    }

    try {
      return await knex.transaction(
        (trx) => getAlgaPayPortalInvoiceContexts({
          knex: trx,
          tenant,
          clientId: authz.clientId,
          invoiceIds: parsed.data.invoiceIds,
          permittedProfileIds: authz.permittedProfiles,
        }),
        { isolationLevel: 'repeatable read', readOnly: true },
      );
    } catch (error) {
      return mapServiceError(error);
    }
  },
);

export const approveClientPortalAlgaPayInvoiceAction = withAuth(
  async (
    user,
    { tenant },
    input: z.input<typeof approveInvoiceInputSchema>,
  ): Promise<
    | {
        approvalId: string;
        invoiceId: string;
        delegationId: string;
        approvedRevision: number;
        approvedAmountMinor: number;
        currencyCode: string;
        approvedAt: string;
      }
    | ClientPortalAlgaPayActionError
  > => {
    const { knex } = await createTenantKnex(tenant);
    const authz = await resolveAuthorizedPortalContext(knex, user, tenant);
    if (!authz.ok) return authz.error;

    const parsed = approveInvoiceInputSchema.safeParse(input);
    if (!parsed.success) {
      return actionError('Invalid request.', `${KEY}.invalidInput`);
    }

    try {
      return await approveAlgaPayAboveCapInvoice({
        knex,
        tenant,
        clientId: authz.clientId,
        ...parsed.data,
        actorUserId: user.user_id,
        permittedProfileIds: authz.permittedProfiles,
      });
    } catch (error) {
      return mapServiceError(error);
    }
  },
);
