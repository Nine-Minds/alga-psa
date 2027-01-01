/**
 * Tenant login policy: SSO-only enforcement and 2FA requirements for password sign-in.
 *
 * This module is PURE (no I/O) and is the single place the decisions are made.
 * `authPolicyStore.ts` loads the policy and writes audit records; callers that
 * accept a password (`authenticateUser`, the NextAuth credentials `authorize`
 * callbacks, password reset) route through the functions here.
 *
 * Scope decisions (approved design, Design Session e896c2d5):
 *  - The SSO requirement is tenant-wide and covers ALL internal (MSP) users. It is
 *    not scoped by email domain or role. "Any SSO" counts: Google, Microsoft/Entra,
 *    or the per-tenant Keycloak (which is how SAML reaches us). There is no
 *    per-provider pinning.
 *  - Client-portal users are never affected by the SSO requirement. They have their
 *    own 2FA toggle.
 *  - API keys are OUT OF SCOPE. They are a separate machine credential and this
 *    policy neither gates nor revokes them.
 *  - Turning on a 2FA policy does NOT revoke existing sessions. Only turning on
 *    `requireSsoForInternalUsers` revokes password-obtained internal sessions
 *    (see `isPasswordSessionRevokedByPolicy`).
 *  - Mobile auth is OTT/OIDC only and inherits the web sign-in it hands off from.
 *
 * Every default is "off", so a tenant with no `settings.sso` policy fields behaves
 * exactly as before this module existed.
 */

import { SSO_PROVIDER_IDS, isSupportedProvider, type SsoProviderId } from './sso/types';

export interface TenantAuthPolicy {
  requireSsoForInternalUsers: boolean;
  require2faForInternalUsers: boolean;
  require2faForClientUsers: boolean;
  /** Honor the per-user known-device 2FA skip while a 2FA policy applies. */
  allowKnownDevice2faSkip: boolean;
  /** Internal admins who may still sign in with a password (always with TOTP) while SSO is required. */
  passwordBreakGlassUserIds: string[];
  /** ISO timestamp: internal password sessions issued before this are revoked. */
  passwordAuthDisabledAt: string | null;
  /**
   * SSO providers the client portal sign-in offers. `null` = every provider that
   * can sign in for the tenant (the behaviour before this setting existed);
   * an array is exactly those providers, `[]` meaning none.
   */
  clientPortalSsoProviders: SsoProviderId[] | null;
}

export const DEFAULT_TENANT_AUTH_POLICY: Readonly<TenantAuthPolicy> = Object.freeze({
  requireSsoForInternalUsers: false,
  require2faForInternalUsers: false,
  require2faForClientUsers: false,
  allowKnownDevice2faSkip: false,
  passwordBreakGlassUserIds: [],
  passwordAuthDisabledAt: null,
  clientPortalSsoProviders: null,
});

/** Supported ids only, deduplicated, in canonical provider order. */
function canonicalProviderList(values: readonly unknown[]): SsoProviderId[] {
  return SSO_PROVIDER_IDS.filter((id) => values.includes(id));
}

/** Reads the policy out of the tenant `settings` JSON (the `sso` blob). Tolerates anything. */
export function normalizeTenantAuthPolicy(tenantSettings: unknown): TenantAuthPolicy {
  const sso =
    tenantSettings && typeof tenantSettings === 'object'
      ? (tenantSettings as Record<string, unknown>).sso
      : undefined;
  if (!sso || typeof sso !== 'object') {
    return { ...DEFAULT_TENANT_AUTH_POLICY, passwordBreakGlassUserIds: [] };
  }
  const raw = sso as Record<string, unknown>;
  const ids = Array.isArray(raw.passwordBreakGlassUserIds)
    ? Array.from(
        new Set(
          raw.passwordBreakGlassUserIds.filter(
            (id): id is string => typeof id === 'string' && id.length > 0,
          ),
        ),
      )
    : [];
  const disabledAt =
    typeof raw.passwordAuthDisabledAt === 'string' &&
    !Number.isNaN(Date.parse(raw.passwordAuthDisabledAt))
      ? raw.passwordAuthDisabledAt
      : null;
  return {
    requireSsoForInternalUsers: raw.requireSsoForInternalUsers === true,
    require2faForInternalUsers: raw.require2faForInternalUsers === true,
    require2faForClientUsers: raw.require2faForClientUsers === true,
    allowKnownDevice2faSkip: raw.allowKnownDevice2faSkip === true,
    passwordBreakGlassUserIds: ids,
    passwordAuthDisabledAt: disabledAt,
    clientPortalSsoProviders: Array.isArray(raw.clientPortalSsoProviders)
      ? canonicalProviderList(raw.clientPortalSsoProviders)
      : null,
  };
}

/** The providers the client portal offers: `available` narrowed by the tenant's list, in canonical order. */
export function offeredClientPortalSsoProviders(
  available: readonly SsoProviderId[],
  policy: Pick<TenantAuthPolicy, 'clientPortalSsoProviders'>,
): SsoProviderId[] {
  const list = policy.clientPortalSsoProviders;
  return canonicalProviderList(available).filter((id) => list === null || list.includes(id));
}

export type PolicyUserType = 'internal' | 'client';

export interface PolicySubject {
  userId: string;
  userType: PolicyUserType;
  twoFactorEnabled: boolean;
  /** The existing per-user flag (`two_factor_required_new_device`): skip TOTP on a recognised device. */
  knownDeviceSkipEnabled: boolean;
  /** Deactivated account. Only consulted for break-glass eligibility under SSO-required. */
  isInactive: boolean;
  /** Holds the internal admin role. Only consulted for break-glass eligibility under SSO-required. */
  isAdmin: boolean;
}

export type PasswordLoginDecision =
  /** Password may not be used at all (SSO is required for this user). */
  | { outcome: 'deny-sso-required' }
  /** Policy needs TOTP but the user has none: send them into forced enrollment. */
  | { outcome: 'require-2fa-enrollment' }
  /**
   * The user must present a TOTP code. `allowKnownDeviceSkip` says whether a
   * recognised device may stand in for it. `policyEnforced` distinguishes a
   * tenant-policy requirement from the user's own opt-in 2FA.
   */
  | { outcome: 'require-2fa'; allowKnownDeviceSkip: boolean; policyEnforced: boolean }
  | { outcome: 'allow' };

export function isBreakGlassUser(policy: TenantAuthPolicy, userId: string): boolean {
  return policy.passwordBreakGlassUserIds.includes(userId);
}

/** Current break-glass eligibility of a subject: the same rule the save-time guard and settings card use. */
function isEligibleBreakGlassSubject(
  subject: Pick<PolicySubject, 'userId' | 'userType' | 'isInactive' | 'isAdmin' | 'twoFactorEnabled'>,
): boolean {
  return isValidBreakGlassCandidate({
    userId: subject.userId,
    userType: subject.userType,
    isInactive: subject.isInactive,
    isAdmin: subject.isAdmin,
    twoFactorEnabled: subject.twoFactorEnabled,
  });
}

/**
 * Decide what a successful password check is allowed to become.
 *
 * Order matters: SSO denial first, then break-glass (always TOTP, never a
 * known-device skip), then the tenant 2FA toggles, then today's behaviour.
 */
export function evaluatePasswordLogin(
  subject: PolicySubject,
  policy: TenantAuthPolicy,
): PasswordLoginDecision {
  const ssoRequired = subject.userType === 'internal' && policy.requireSsoForInternalUsers;

  if (ssoRequired) {
    if (!isBreakGlassUser(policy, subject.userId)) {
      return { outcome: 'deny-sso-required' };
    }
    // A listed user who is no longer eligible (2FA reset, demoted, deactivated) gets no
    // password path at all: enrolling a fresh authenticator on a password alone is an SSO bypass.
    if (!isEligibleBreakGlassSubject(subject)) {
      return { outcome: 'deny-sso-required' };
    }
    // Break-glass: password only ever together with TOTP; the known-device skip is never allowed.
    return { outcome: 'require-2fa', allowKnownDeviceSkip: false, policyEnforced: true };
  }

  const twoFactorRequiredByPolicy =
    (subject.userType === 'internal' && policy.require2faForInternalUsers) ||
    (subject.userType === 'client' && policy.require2faForClientUsers);

  if (twoFactorRequiredByPolicy) {
    if (!subject.twoFactorEnabled) {
      return { outcome: 'require-2fa-enrollment' };
    }
    return {
      outcome: 'require-2fa',
      // Under a policy the skip needs the tenant's blessing as well as the user's own flag.
      allowKnownDeviceSkip: policy.allowKnownDevice2faSkip && subject.knownDeviceSkipEnabled,
      policyEnforced: true,
    };
  }

  // No tenant policy applies: exactly the pre-existing behaviour.
  if (subject.twoFactorEnabled) {
    return {
      outcome: 'require-2fa',
      allowKnownDeviceSkip: subject.knownDeviceSkipEnabled,
      policyEnforced: false,
    };
  }
  return { outcome: 'allow' };
}

/** Reason codes written to the audit log and returned to the login forms. */
export type LoginRefusalReason = 'sso_required' | '2fa_enrollment_required';

export function refusalReasonForDecision(
  decision: PasswordLoginDecision,
): LoginRefusalReason | null {
  switch (decision.outcome) {
    case 'deny-sso-required':
      return 'sso_required';
    case 'require-2fa-enrollment':
      return '2fa_enrollment_required';
    default:
      return null;
  }
}

/** Surfaces that accept a password. Recorded with each refusal. */
export type PasswordAuthSurface =
  | 'msp_login'
  | 'client_login'
  | 'password_reset_request'
  | 'password_reset_complete'
  | 'two_factor_enrollment'
  | 'credentials';

/**
 * Should a password reset be honoured for this user? Under SSO-required, an
 * internal user who is not a currently eligible break-glass admin must not be able to request or complete a reset.
 * (Even though a reset never itself creates a session, the reset email and the
 * new password would otherwise be a standing invitation to password login.)
 */
export function isPasswordResetAllowed(
  subject: Pick<PolicySubject, 'userId' | 'userType' | 'isInactive' | 'isAdmin' | 'twoFactorEnabled'>,
  policy: TenantAuthPolicy,
): boolean {
  if (subject.userType !== 'internal' || !policy.requireSsoForInternalUsers) {
    return true;
  }
  return isBreakGlassUser(policy, subject.userId) && isEligibleBreakGlassSubject(subject);
}

export interface TokenAuthClaims {
  userId: string | undefined;
  userType: string | undefined;
  /** `login_method` claim: 'credentials' for password sign-ins, else the SSO provider id. */
  loginMethod: string | undefined;
  /** `auth_issued_at` claim: epoch ms when this token was minted by a sign-in. */
  authIssuedAtMs: number | undefined;
}

/**
 * Existing-session revocation. While `requireSsoForInternalUsers` is on, EVERY
 * internal credentials (password) token is dead unless its user is currently an
 * eligible break-glass subject (listed, admin, active, 2FA enabled: the same
 * `isValidBreakGlassCandidate` rule password login uses). There is deliberately
 * no issue-time exception: a session minted after the cutoff (for example on a
 * replica that still held a stale policy cache) is rejected on its next
 * validation, as is one belonging to a user who has since become ineligible.
 *
 * `breakGlassCandidate` is the live eligibility record of `claims.userId`; when
 * it is absent for a listed user the session is treated as ineligible.
 */
export function isPasswordSessionRevokedByPolicy(
  claims: TokenAuthClaims,
  policy: TenantAuthPolicy,
  breakGlassCandidate?: BreakGlassCandidate | null,
): boolean {
  if (!policy.requireSsoForInternalUsers) {
    return false;
  }
  if (claims.userType !== 'internal') {
    return false;
  }
  if (claims.loginMethod !== undefined && claims.loginMethod !== 'credentials') {
    return false; // SSO session
  }
  if (
    claims.userId &&
    isBreakGlassUser(policy, claims.userId) &&
    breakGlassCandidate &&
    breakGlassCandidate.userId === claims.userId &&
    isValidBreakGlassCandidate(breakGlassCandidate)
  ) {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Save-time guard
// ---------------------------------------------------------------------------

export interface BreakGlassCandidate {
  userId: string;
  userType: string;
  isInactive: boolean;
  isAdmin: boolean;
  twoFactorEnabled: boolean;
}

export function isValidBreakGlassCandidate(candidate: BreakGlassCandidate): boolean {
  return (
    candidate.userType === 'internal' &&
    !candidate.isInactive &&
    candidate.isAdmin &&
    candidate.twoFactorEnabled
  );
}

export type PolicyGuardErrorCode =
  | 'sso_provider_required'
  | 'break_glass_required'
  | 'break_glass_invalid_user'
  | 'client_portal_sso_provider_invalid';

export interface PolicyGuardInput {
  next: TenantAuthPolicy;
  /** The policy as currently stored. Ids already in its break-glass list are "stored"; all others are "newly added". */
  previous?: TenantAuthPolicy;
  /** True when the tenant has at least one active, configured SSO provider. */
  hasConfiguredSsoProvider: boolean;
  /** Candidate records for every id in `next.passwordBreakGlassUserIds` that could be found. */
  breakGlassCandidates: BreakGlassCandidate[];
  /**
   * The raw client-portal provider list as requested, before normalization drops
   * unknown ids. Supply it so unsupported ids are rejected rather than silently lost.
   */
  requestedClientPortalSsoProviders?: readonly string[] | null;
}

export interface PolicyGuardResult {
  ok: boolean;
  errors: PolicyGuardErrorCode[];
  /** Newly added ids in the request that are not valid break-glass admins (the reason for `break_glass_invalid_user`). */
  invalidBreakGlassUserIds: string[];
  /** The break-glass list to persist: `next`'s list minus every ineligible id. */
  breakGlassUserIds: string[];
  /** Stored ids that were dropped because they are no longer eligible (2FA reset, deactivated, demoted, deleted). */
  prunedBreakGlassUserIds: string[];
}

/**
 * Save-time guard, run by the server on EVERY save (not just on the transition to
 * "on"), so the last valid break-glass admin cannot be removed while the SSO
 * requirement is active.
 *
 * Prune-vs-reject: an id that was already stored and has since lost eligibility is
 * stale state the admin may not even see, so it is pruned from the persisted list
 * rather than blocking the save. An id newly added by this request that is not
 * eligible is a bad request and is rejected, except when the save turns Require
 * SSO off from on: an OFF transition must always succeed, so it prunes instead.
 *
 *  - With SSO required: at least one configured provider AND >= 1 valid admin
 *    (counted after pruning).
 */
export function validatePolicyChange(input: PolicyGuardInput): PolicyGuardResult {
  const errors: PolicyGuardErrorCode[] = [];
  const byId = new Map(input.breakGlassCandidates.map((c) => [c.userId, c]));
  const stored = new Set(input.previous?.passwordBreakGlassUserIds ?? []);
  const isValid = (id: string) => {
    const candidate = byId.get(id);
    return Boolean(candidate && isValidBreakGlassCandidate(candidate));
  };
  const requested = input.next.passwordBreakGlassUserIds;
  const breakGlassUserIds = requested.filter(isValid);
  const ineligible = requested.filter((id) => !isValid(id));
  const prunedBreakGlassUserIds = ineligible.filter((id) => stored.has(id));
  const newlyInvalid = ineligible.filter((id) => !stored.has(id));

  const clientPortalListInvalid = (input.requestedClientPortalSsoProviders ?? []).some(
    (id) => typeof id !== 'string' || !isSupportedProvider(id),
  );

  const turningOff =
    !input.next.requireSsoForInternalUsers && Boolean(input.previous?.requireSsoForInternalUsers);
  if (turningOff) {
    // Never block an OFF transition: drop everything ineligible.
    if (clientPortalListInvalid) {
      errors.push('client_portal_sso_provider_invalid');
    }
    return {
      ok: errors.length === 0,
      errors,
      invalidBreakGlassUserIds: [],
      breakGlassUserIds,
      prunedBreakGlassUserIds: ineligible,
    };
  }

  if (clientPortalListInvalid) {
    errors.push('client_portal_sso_provider_invalid');
  }
  if (newlyInvalid.length > 0) {
    errors.push('break_glass_invalid_user');
  }
  if (input.next.requireSsoForInternalUsers) {
    if (!input.hasConfiguredSsoProvider) {
      errors.push('sso_provider_required');
    }
    if (breakGlassUserIds.length < 1) {
      errors.push('break_glass_required');
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    invalidBreakGlassUserIds: newlyInvalid,
    breakGlassUserIds,
    prunedBreakGlassUserIds,
  };
}

/**
 * Compute the persisted policy from the previous one and the requested change.
 * Stamps/clears `passwordAuthDisabledAt` on SSO transitions; leaves it alone
 * otherwise so unrelated saves do not re-revoke sessions.
 */
export function applyPolicyChange(
  previous: TenantAuthPolicy,
  requested: Partial<Omit<TenantAuthPolicy, 'passwordAuthDisabledAt'>>,
  now: Date = new Date(),
): TenantAuthPolicy {
  const next: TenantAuthPolicy = {
    requireSsoForInternalUsers:
      requested.requireSsoForInternalUsers ?? previous.requireSsoForInternalUsers,
    require2faForInternalUsers:
      requested.require2faForInternalUsers ?? previous.require2faForInternalUsers,
    require2faForClientUsers:
      requested.require2faForClientUsers ?? previous.require2faForClientUsers,
    allowKnownDevice2faSkip:
      requested.allowKnownDevice2faSkip ?? previous.allowKnownDevice2faSkip,
    passwordBreakGlassUserIds: Array.from(
      new Set(requested.passwordBreakGlassUserIds ?? previous.passwordBreakGlassUserIds),
    ),
    passwordAuthDisabledAt: previous.passwordAuthDisabledAt,
    clientPortalSsoProviders:
      requested.clientPortalSsoProviders === undefined
        ? previous.clientPortalSsoProviders
        : requested.clientPortalSsoProviders === null
          ? null
          : canonicalProviderList(requested.clientPortalSsoProviders),
  };
  if (next.requireSsoForInternalUsers && !previous.requireSsoForInternalUsers) {
    next.passwordAuthDisabledAt = now.toISOString();
  } else if (!next.requireSsoForInternalUsers) {
    next.passwordAuthDisabledAt = null;
  }
  return next;
}
