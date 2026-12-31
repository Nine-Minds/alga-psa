/**
 * Shared handling of the alga-license `/register` response.
 *
 * Both callers — the License page's claim-code action and the Temporal redeem
 * activity behind the appliance host console — decide through this module
 * whether a response may be stored, so neither can accept a license the other
 * would refuse. The transport (fetch, retries, error surfacing) stays with each
 * caller.
 *
 * Contract (alga-license `/register`):
 *   200 {first_jwt, appliance_credential, check_in_url, edition?, tenant_id?}
 *                                 activation code redeemed
 *   200 {tenant_id?, edition?}    the code was an INSTALL code: nothing to store
 *   409 {code:'tenant_mismatch'}  the code belongs to another registration
 *                                 (refused before it is used up; older servers
 *                                 answer 200 with the foreign license instead)
 *   other 4xx {code|error}        the code was refused
 */
import crypto from 'node:crypto';
import { isLicenseVerifyFailure, type LicenseClaims } from './license-types';
import { verifyLicense } from './verify-license';
import type { LicenseStateRow } from './license-state';

export type RegisterResult =
  | {
      kind: 'activated';
      licenseToken: string;
      applianceCredential: string;
      checkInUrl: string;
      claims: LicenseClaims;
      edition: string | null;
      tenantId: string | null;
    }
  /** The code was valid but is an install code: it carries no license. */
  | { kind: 'install_code' }
  /** The license (or the code) belongs to another registration. */
  | { kind: 'tenant_mismatch' }
  /** 2xx, but incomplete, unverifiable or already expired. */
  | { kind: 'invalid_response' }
  | { kind: 'rejected'; code: string }
  /** 5xx — transient. */
  | { kind: 'server_error'; httpStatus: number };

export type RegisterFailure = Exclude<RegisterResult, { kind: 'activated' }>;

/**
 * This install's appliance id. Re-registration must retain the appliance
 * identity and credential lineage, so a stored id always wins.
 */
export function resolveApplianceId(row: Pick<LicenseStateRow, 'id' | 'appliance_id'>): string {
  return row.appliance_id
    ?? `appliance-${row.id}-${crypto.createHash('sha256').update(String(row.id)).digest('hex').slice(0, 8)}`;
}

/**
 * True when a license is bound (via `aud`) to a tenant other than the expected
 * one. Unbound licenses, and callers that know no tenant, never mismatch.
 */
export function licenseTenantMismatch(
  claims: Pick<LicenseClaims, 'aud'>,
  expectedTenantId: string | null | undefined,
): boolean {
  return Boolean(claims.aud && expectedTenantId && claims.aud !== expectedTenantId);
}

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/**
 * The parsed JSON body, or undefined when it is absent or not JSON. A connection
 * that drops mid-body throws instead: that is a transport failure for the caller
 * to report or retry, not an answer from the service.
 */
export async function readRegisterBody(response: Pick<Response, 'json'>): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * Interpret a `/register` HTTP response. `body` is the parsed JSON (or undefined
 * when absent/unreadable); it is never trusted to be well-formed. Only an
 * `activated` result may be written to `license_state`.
 */
export function interpretRegisterResponse(
  httpStatus: number,
  body: unknown,
  expectedTenantId: string | null | undefined,
): RegisterResult {
  if (httpStatus >= 500) return { kind: 'server_error', httpStatus };

  const b = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (httpStatus < 200 || httpStatus >= 300) {
    const code = text(b?.code) ?? text(b?.error) ?? 'registration_rejected';
    return code === 'tenant_mismatch' ? { kind: 'tenant_mismatch' } : { kind: 'rejected', code };
  }
  if (!b) return { kind: 'invalid_response' };

  const licenseToken = text(b.first_jwt);
  const applianceCredential = text(b.appliance_credential);
  const checkInUrl = text(b.check_in_url);
  // Ahead of the tenant check: "wrong kind of code" is what the admin can act on.
  if (!licenseToken && !applianceCredential && !checkInUrl) return { kind: 'install_code' };

  const tenantId = text(b.tenant_id);
  if (tenantId && expectedTenantId && tenantId !== expectedTenantId) return { kind: 'tenant_mismatch' };
  if (!licenseToken || !applianceCredential || !checkInUrl) return { kind: 'invalid_response' };

  const verified = verifyLicense(licenseToken);
  if (isLicenseVerifyFailure(verified)) return { kind: 'invalid_response' };
  const { claims } = verified;
  if (licenseTenantMismatch(claims, expectedTenantId)) return { kind: 'tenant_mismatch' };
  if (claims.exp * 1000 <= Date.now()) return { kind: 'invalid_response' };

  return { kind: 'activated', licenseToken, applianceCredential, checkInUrl, claims, edition: text(b.edition), tenantId };
}

export type SubscriptionColumns = Pick<
  LicenseStateRow,
  | 'subscription_state'
  | 'subscription_cancels_at'
  | 'subscription_resubscribe_url'
  | 'subscription_context_updated_at'
  | 'subscription_next_retry_at'
  | 'subscription_update_payment_url'
  | 'subscription_end_reason'
>;

/** No known subscription event. */
export const NO_SUBSCRIPTION_CONTEXT: SubscriptionColumns = {
  subscription_state: null,
  subscription_cancels_at: null,
  subscription_resubscribe_url: null,
  subscription_context_updated_at: null,
  subscription_next_retry_at: null,
  subscription_update_payment_url: null,
  subscription_end_reason: null,
};

/**
 * The `license_state` columns a redeemed code writes. The stored subscription
 * context describes the registration being replaced (a cancellation there would
 * read as one here), so it is cleared; the next check-in reports this one's.
 * The credential is stored
 * in plaintext: high-entropy random bytes in an access-controlled DB, needed as
 * is by the daily check-in.
 */
export function registrationStateUpdate(
  activated: Extract<RegisterResult, { kind: 'activated' }>,
  applianceId: string,
  now: Date = new Date(),
): Pick<LicenseStateRow, 'license_token' | 'appliance_id' | 'check_in_url' | 'appliance_credential' | 'last_checkin_at'> & SubscriptionColumns {
  return {
    ...NO_SUBSCRIPTION_CONTEXT,
    license_token: activated.licenseToken,
    appliance_id: applianceId,
    check_in_url: activated.checkInUrl,
    appliance_credential: activated.applianceCredential,
    last_checkin_at: now,
  };
}

/**
 * The `license_state` columns a pasted license key writes. The subscription
 * context is cleared only when the key replaces another tenant's license: this
 * registration's own cancellation still holds with a new key.
 */
export function licenseKeyStateUpdate(
  licenseToken: string,
  storedToken: string | null | undefined,
  expectedTenantId: string | null | undefined,
): Pick<LicenseStateRow, 'license_token'> & Partial<SubscriptionColumns> {
  const stored = storedToken ? verifyLicense(storedToken) : null;
  const storedAud = stored && (isLicenseVerifyFailure(stored) ? stored.aud : stored.claims.aud);
  const replacesForeign = licenseTenantMismatch({ aud: storedAud ?? undefined }, expectedTenantId);
  return { ...(replacesForeign ? NO_SUBSCRIPTION_CONTEXT : {}), license_token: licenseToken };
}

/** Stable code for a refusal: the UI and the host console map their text by it. */
export function registerFailureCode(failure: RegisterFailure): string {
  switch (failure.kind) {
    case 'rejected': return failure.code;
    case 'install_code': return 'install_code_not_activation';
    case 'invalid_response': return 'invalid_license_response';
    default: return failure.kind;
  }
}

const REJECTION_MESSAGES: Record<string, string> = {
  invalid_claim_code: 'Invalid claim code. Check the code and try again.',
  expired_claim_code: 'Claim code has expired. Request a new one from the licensing portal.',
  consumed_claim_code: 'Claim code has already been used.',
  superseded_claim_code: 'This claim code was replaced by a newer one. Use the newest code from the licensing portal.',
};

/** English text for a refusal, for callers (or versions) without their own wording. */
export function registerFailureMessage(failure: RegisterFailure): string {
  switch (failure.kind) {
    case 'tenant_mismatch':
      return 'This activation code belongs to a different registration, so nothing was changed on this appliance. '
        + 'In the licensing portal, open the registration for this appliance and issue an activation code there. '
        + 'If Pro was bought under the other registration, contact Nine Minds support to move it.';
    case 'install_code':
      return 'This is an install code, not an activation code, so nothing was activated. '
        + 'After buying Pro, get an activation code from the licensing portal and enter it here.';
    case 'invalid_response':
      return 'The license service returned a license that cannot be used on this appliance, so nothing was changed. Contact Nine Minds support.';
    case 'server_error':
      return `License service returned HTTP ${failure.httpStatus}. Try again shortly.`;
    case 'rejected':
      return REJECTION_MESSAGES[failure.code] ?? 'Registration failed. Check the claim code and try again.';
  }
}
