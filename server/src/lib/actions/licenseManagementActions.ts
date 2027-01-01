'use server';

import { getCurrentUser, localizeActionError } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  isActionPermissionError,
  permissionError,
  type ActionPermissionErrorShape,
} from '@alga-psa/ui/lib/errorHandling';
import {
  getLicenseStateRow,
  upsertLicenseState,
  applyCheckInResult,
  interpretCheckInResponse,
  resolveSelfHostTier,
  isLicenseVerifyFailure,
  interpretRegisterResponse,
  licenseKeyStateUpdate,
  licenseTenantMismatch,
  readRegisterBody,
  registerFailureCode,
  registerFailureMessage,
  registrationStateUpdate,
  resolveApplianceId,
  type ResolvedLicenseState,
  type LicenseStateKind,
} from '@alga-psa/licensing';
import { verifyLicense } from '@alga-psa/licensing';
import { getRenderLicenseStateRow } from '../getRenderLicenseState';

export interface LicenseStatus {
  /** Whether a license_state row exists (self-host mode). */
  selfHostMode: boolean;
  state: LicenseStateKind | null;
  tier: string | null;
  expiresAt: string | null;
  daysRemaining: number | null;
  /** Customer name from the current license, if any. Null when that license belongs to another tenant. */
  customer: string | null;
  /**
   * True when the stored license is bound to another tenant. Set alongside
   * `trial` as well as `license_wrong_tenant`: a running trial keeps Pro, but
   * the stored license will not take over when it ends.
   */
  storedLicenseWrongTenant?: boolean;
  /** True if the install has already used its one-time trial. */
  trialUsed: boolean;
  /** Connected-appliance status */
  connected: boolean;
  lastCheckinAt: string | null;
  /**
   * This install's tenant UUID. Shown on the License page so a customer can
   * supply it when purchasing an air-gapped/manual license — the issuer binds
   * the key to this tenant (its `aud`) so it can't be reused on another install.
   */
  tenantId: string | null;
  /**
   * Cancelled-subscription context from the last check-in, or null. 'ending' =
   * still licensed, Pro ends at `endsAt`; 'lapsed' = Pro already ended and the
   * install is on the free edition. Dates are ISO strings.
   */
  subscription: LicenseSubscriptionStatus | null;
}

export interface LicenseSubscriptionStatus {
  /** 'payment_failed' = still Pro, renewal payment failing while Stripe retries. */
  phase: 'ending' | 'lapsed' | 'payment_failed';
  /**
   * 'term' = a fixed-term grant reaching its planned end — not a cancellation.
   * 'payment_failed' = failing payments (while retrying, or the end that followed).
   */
  cause: 'cancelled' | 'term' | 'payment_failed';
  endsAt: string | null;
  resubscribeUrl: string | null;
  /** `payment_failed` phase only; ISO string, null when no retry is scheduled. */
  nextRetryAt?: string | null;
  /** `payment_failed` phase only: where to update the payment method. */
  updatePaymentUrl?: string | null;
}

type LicenseAdminUser = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;
type LicensePermissionLevel = 'read' | 'update';
/**
 * `code` lets the UI localize the failures that need distinct wording: the two
 * check-in ones (a soft subscription lapse vs a hard-revoked appliance
 * credential), the reasons a claim code is refused, and a license service that
 * cannot be reached to redeem one.
 * `error` then always carries an English fallback.
 */
export type LicenseMutationCode = 'subscription_lapsed' | 'credential_revoked' | 'license_service_unreachable' | ClaimCodeRefusal;
type ClaimCodeRefusal = (typeof CLAIM_CODE_REFUSALS)[number];
const CLAIM_CODE_REFUSALS = [
  'tenant_mismatch',
  'install_code_not_activation',
  'invalid_claim_code',
  'expired_claim_code',
  'consumed_claim_code',
  'superseded_claim_code',
  'invalid_license_response',
  'server_error',
  // Any refusal the service names that this build does not know.
  'registration_rejected',
] as const;
type LicenseMutationResult = { success: boolean; error?: string; code?: LicenseMutationCode; status?: LicenseStatus };
export type LicenseStatusResult = LicenseStatus | ActionPermissionErrorShape;

async function assertLicensePermission(level: LicensePermissionLevel): Promise<LicenseAdminUser | ActionPermissionErrorShape> {
  // Must use getCurrentUser (returns a full IUserWithRoles with user_id) — the
  // raw NextAuth session.user exposes `id`, not `user_id`, and hasPermission
  // binds user_roles.user_id, so passing session.user yields an undefined-binding
  // SQL error rather than a permission check.
  // Localized here rather than at withAuth: these actions run their own guard, so
  // the payload never passes through the wrapper that would otherwise translate it.
  const user = await getCurrentUser();
  if (!user) return localizeActionError(permissionError('Unauthorized. Sign in to manage licensing.', 'msp/licensing:errors.notSignedIn'));
  const allowed = await hasPermission(user, 'account_management', level);
  if (!allowed) {
    const permissionLabel = level === 'read' ? 'read' : 'update';
    const localizationKey = level === 'read'
      ? 'msp/licensing:errors.accountManagementRead'
      : 'msp/licensing:errors.accountManagementUpdate';
    return localizeActionError(permissionError(`Permission denied: account_management ${permissionLabel} required`, localizationKey));
  }
  // Returned so callers can bind license checks to this install's tenant.
  return user;
}

function assertLicenseReadPermission(): Promise<LicenseAdminUser | ActionPermissionErrorShape> {
  return assertLicensePermission('read');
}

function assertLicenseMutationPermission(): Promise<LicenseAdminUser | ActionPermissionErrorShape> {
  return assertLicensePermission('update');
}

function permissionFailureResult(error: ActionPermissionErrorShape): LicenseMutationResult {
  return { success: false, error: error.permissionError };
}

async function getLicenseStatusForUser(
  user: LicenseAdminUser,
  readRow: () => Promise<Awaited<ReturnType<typeof getLicenseStateRow>>> = getLicenseStateRow,
): Promise<LicenseStatus> {
  const row = await readRow();
  if (!row) {
    return { selfHostMode: false, state: null, tier: null, expiresAt: null, daysRemaining: null, customer: null, trialUsed: false, connected: false, lastCheckinAt: null, tenantId: user.tenant ?? null, subscription: null };
  }

  // Pass the tenant so a tenant-bound license issued for a different install
  // surfaces as license_wrong_tenant rather than reporting its tier.
  const resolved: ResolvedLicenseState = resolveSelfHostTier(row, user.tenant)!;
  let customer: string | null = null;
  if (row.license_token && !resolved.licenseForOtherTenant) {
    const v = verifyLicense(row.license_token);
    if (v.valid) customer = v.claims.cust;
  }

  return {
    selfHostMode: true,
    state: resolved.state,
    tier: resolved.tier,
    expiresAt: resolved.expiresAt?.toISOString() ?? null,
    daysRemaining: resolved.daysRemaining,
    customer,
    ...(resolved.licenseForOtherTenant ? { storedLicenseWrongTenant: true } : {}),
    trialUsed: row.trial_started_at !== null,
    connected: !!(row.appliance_credential && row.check_in_url),
    lastCheckinAt: row.last_checkin_at?.toISOString() ?? null,
    tenantId: user.tenant ?? null,
    subscription: resolved.subscription
      ? {
          phase: resolved.subscription.phase,
          cause: resolved.subscription.cause,
          endsAt: resolved.subscription.endsAt?.toISOString() ?? null,
          resubscribeUrl: resolved.subscription.resubscribeUrl,
          ...(resolved.subscription.phase === 'payment_failed'
            ? {
                nextRetryAt: resolved.subscription.nextRetryAt?.toISOString() ?? null,
                updatePaymentUrl: resolved.subscription.updatePaymentUrl ?? null,
              }
            : {}),
        }
      : null,
  };
}

/**
 * Returns the current license status for self-hosted installs.
 * In SaaS mode (no license_state row) returns { selfHostMode: false }.
 */
export async function getLicenseStatus(): Promise<LicenseStatusResult> {
  const user = await assertLicenseReadPermission();
  if (isActionPermissionError(user)) {
    return user;
  }
  // A plain status read: it may share the request's license_state read (every mutation below re-reads fresh).
  return getLicenseStatusForUser(user, getRenderLicenseStateRow);
}

/**
 * Verifies and stores a signed license token.
 * Rejects invalid/expired/wrong-kid tokens.
 */
export async function submitLicense(token: string): Promise<LicenseMutationResult> {
  const user = await assertLicenseMutationPermission();
  if (isActionPermissionError(user)) {
    return permissionFailureResult(user);
  }

  const result = verifyLicense(token.trim());
  if (isLicenseVerifyFailure(result)) {
    return { success: false, error: `License is invalid: ${result.reason}` };
  }
  if (result.claims.exp * 1000 <= Date.now()) {
    return { success: false, error: 'License has already expired' };
  }
  // Per-tenant binding: refuse a license bound (via `aud`) to a different tenant
  // before it is ever stored. Unbound licenses (no `aud`) activate anywhere.
  if (licenseTenantMismatch(result.claims, user.tenant)) {
    return { success: false, error: 'This license was issued for a different tenant and cannot be activated on this appliance.' };
  }

  const row = await getLicenseStateRow();
  await upsertLicenseState(licenseKeyStateUpdate(token.trim(), row?.license_token, user.tenant));

  const status = await getLicenseStatusForUser(user);
  return { success: true, status };
}

/**
 * Starts the one-time 15-day Enterprise trial.
 * Blocked if: trial already used, or a valid license is already active.
 */
export async function startTrial(): Promise<LicenseMutationResult> {
  const user = await assertLicenseMutationPermission();
  if (isActionPermissionError(user)) {
    return permissionFailureResult(user);
  }

  const row = await getLicenseStateRow();
  if (!row) return { success: false, error: 'Not a self-hosted install' };

  if (row.trial_started_at !== null) {
    return { success: false, error: 'Trial has already been used for this install' };
  }

  const resolved = resolveSelfHostTier(row, user.tenant);
  if (resolved?.state === 'licensed') {
    return { success: false, error: 'A valid license is already active' };
  }

  await upsertLicenseState({ trial_started_at: new Date(), edition_choice: 'ee' });

  const status = await getLicenseStatusForUser(user);
  return { success: true, status };
}

/**
 * Immediately check in with the alga-license service and store any re-signed
 * license. The daily check-in does this on its own schedule; this action backs
 * the License page's "Refresh license now" button so a seat or tier change made
 * in the customer portal takes effect right away (the service re-signs whenever
 * the held token no longer matches the entitlement).
 */
export async function refreshLicenseNow(): Promise<LicenseMutationResult> {
  const user = await assertLicenseMutationPermission();
  if (isActionPermissionError(user)) {
    return permissionFailureResult(user);
  }

  const row = await getLicenseStateRow();
  if (!row) return { success: false, error: 'Not a self-hosted install' };
  if (!row.appliance_credential || !row.check_in_url) {
    return { success: false, error: 'This appliance is not connected for automatic refresh. Activate a claim code first.' };
  }

  let currentLicenseSub: string | undefined;
  if (row.license_token) {
    const v = verifyLicense(row.license_token);
    if (v.valid) currentLicenseSub = v.claims.sub;
  }

  try {
    const res = await fetch(row.check_in_url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appliance_credential: row.appliance_credential, current_license_sub: currentLicenseSub }),
    });

    // Parsing + persistence is shared with the daily Temporal check-in so the two
    // callers cannot drift (subscription context, soft-revocation grace).
    const body: unknown = await res.json().catch(() => undefined);
    const result = interpretCheckInResponse(res.status, body);

    switch (result.kind) {
      case 'credential_revoked':
        // Hard revocation (401 revoked_appliance): rebind/compromise, NOT a lapsed
        // subscription. The stored token is left alone (it grace-expires).
        return {
          success: false,
          code: 'credential_revoked',
          error: "This appliance's license credential was revoked. Connect it again with a new claim code from the licensing portal.",
        };
      case 'server_error':
      case 'rejected':
        return { success: false, error: `License service returned HTTP ${result.httpStatus}. Try again shortly.` };
      case 'lapsed': {
        // Soft lapse: persist the context but keep the stored token — it keeps
        // Pro until its own exp (never hard-cut on 'revoked').
        await applyCheckInResult(result, row);
        const status = await getLicenseStatusForUser(user);
        return { success: false, code: 'subscription_lapsed', error: lapseMessage(status), status };
      }
      default:
        await applyCheckInResult(result, row);
        return { success: true, status: await getLicenseStatusForUser(user) };
    }
  } catch (err) {
    return { success: false, error: 'License refresh failed. Try again shortly.' };
  }
}

/** English fallback for the soft-lapse refresh result; the UI localizes via `code`. */
function lapseMessage(status: LicenseStatus): string {
  if (status.storedLicenseWrongTenant) {
    // What ended is the other registration's subscription, not this appliance's.
    const head = 'The Pro subscription that ended belongs to a different registration, not to this appliance.';
    return status.state === 'trial'
      ? `${head} The Pro trial is not affected and keeps running${status.expiresAt ? ` until ${status.expiresAt.slice(0, 10)}` : ''}.`
      : `${head} Activate the correct license to unlock paid features.`;
  }
  const sub = status.subscription;
  const endsAt = sub?.endsAt ?? status.expiresAt;
  const date = endsAt ? new Date(endsAt).toISOString().slice(0, 10) : null;
  const stillEssentials = sub?.phase === 'lapsed' || status.tier === 'essentials';
  const head = sub?.cause === 'payment_failed'
    ? (stillEssentials
      ? "Pro ended — payment failed. This appliance runs Essentials."
      : `The Pro subscription ended — payment failed. Pro ends${date ? ` on ${date}` : ''}.`)
    : stillEssentials
    ? "The Pro subscription has ended and this appliance is on the free edition."
    : `The Pro subscription has been cancelled. Pro ends${date ? ` on ${date}` : ''}.`;
  return sub?.resubscribeUrl ? `${head} Resubscribe at ${sub.resubscribeUrl}.` : `${head} Resubscribe to restore Pro.`;
}

/**
 * Redeems a one-time claim code against the alga-license service.
 * Stores the per-appliance credential and the first JWT in license_state.
 * Called by the in-app License page "Connect this appliance" flow (C5).
 */
export async function connectAppliance(
  claimCode: string
): Promise<LicenseMutationResult> {
  const user = await assertLicenseMutationPermission();
  if (isActionPermissionError(user)) {
    return permissionFailureResult(user);
  }

  const row = await getLicenseStateRow();
  if (!row) return { success: false, error: 'Not a self-hosted install' };

  const serviceUrl = process.env.ALGA_LICENSE_SERVICE_URL;
  if (!serviceUrl) return { success: false, error: 'License service URL not configured' };

  const applianceId = resolveApplianceId(row);

  let httpStatus: number;
  let body: unknown;
  try {
    // Send tenant_id so the alga-license service can bind the issued JWT (its
    // `aud` claim) to this install's tenant.
    const res = await fetch(`${serviceUrl.replace(/\/$/, '')}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ claim_code: claimCode.trim().toUpperCase(), appliance_id: applianceId, tenant_id: user.tenant }),
    });
    httpStatus = res.status;
    body = await readRegisterBody(res);
  } catch {
    return {
      success: false,
      code: 'license_service_unreachable',
      error: "This appliance could not reach the license service. Check the appliance's internet connection and try again.",
    };
  }

  try {
    // Shared with the appliance Temporal redeem activity: anything but
    // `activated` (another tenant's license, an install code, ...) stores nothing.
    const result = interpretRegisterResponse(httpStatus, body, user.tenant);
    if (result.kind !== 'activated') {
      const code = CLAIM_CODE_REFUSALS.find((known) => known === registerFailureCode(result)) ?? 'registration_rejected';
      return { success: false, error: registerFailureMessage(result), code };
    }

    await upsertLicenseState(registrationStateUpdate(result, applianceId));

    const status = await getLicenseStatusForUser(user);
    return { success: true, status };
  } catch {
    // Not a connection problem (storing the license failed): without an `error`
    // the page shows its own localized "Failed to activate claim code."
    return { success: false };
  }
}
