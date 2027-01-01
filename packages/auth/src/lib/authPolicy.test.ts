import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TENANT_AUTH_POLICY,
  applyPolicyChange,
  evaluatePasswordLogin,
  isPasswordResetAllowed,
  isPasswordSessionRevokedByPolicy,
  normalizeTenantAuthPolicy,
  offeredClientPortalSsoProviders,
  refusalReasonForDecision,
  validatePolicyChange,
  type BreakGlassCandidate,
  type PolicySubject,
  type TenantAuthPolicy,
} from './authPolicy';

const policy = (over: Partial<TenantAuthPolicy> = {}): TenantAuthPolicy => ({
  ...DEFAULT_TENANT_AUTH_POLICY,
  passwordBreakGlassUserIds: [],
  ...over,
});

const subject = (over: Partial<PolicySubject> = {}): PolicySubject => ({
  userId: 'u1',
  userType: 'internal',
  twoFactorEnabled: false,
  knownDeviceSkipEnabled: false,
  isInactive: false,
  isAdmin: false,
  ...over,
});

const admin = (over: Partial<BreakGlassCandidate> = {}): BreakGlassCandidate => ({
  userId: 'a1',
  userType: 'internal',
  isInactive: false,
  isAdmin: true,
  twoFactorEnabled: true,
  ...over,
});

describe('defaults leave login behavior unchanged', () => {
  it('normalizes missing or malformed settings to all-off', () => {
    for (const raw of [undefined, null, 'x', {}, { sso: null }, { sso: { requireSsoForInternalUsers: 'yes' } }]) {
      expect(normalizeTenantAuthPolicy(raw)).toEqual(DEFAULT_TENANT_AUTH_POLICY);
    }
  });

  it('allows a user without 2FA', () => {
    expect(evaluatePasswordLogin(subject(), policy())).toEqual({ outcome: 'allow' });
    expect(evaluatePasswordLogin(subject({ userType: 'client' }), policy())).toEqual({ outcome: 'allow' });
  });

  it('keeps opt-in 2FA exactly as before, honoring the per-user known-device flag', () => {
    expect(
      evaluatePasswordLogin(subject({ twoFactorEnabled: true, knownDeviceSkipEnabled: true }), policy()),
    ).toEqual({ outcome: 'require-2fa', allowKnownDeviceSkip: true, policyEnforced: false });
    expect(evaluatePasswordLogin(subject({ twoFactorEnabled: true }), policy())).toEqual({
      outcome: 'require-2fa',
      allowKnownDeviceSkip: false,
      policyEnforced: false,
    });
  });

  it('never revokes sessions or blocks resets by default', () => {
    expect(
      isPasswordSessionRevokedByPolicy(
        { userId: 'u1', userType: 'internal', loginMethod: 'credentials', authIssuedAtMs: undefined },
        policy(),
      ),
    ).toBe(false);
    expect(isPasswordResetAllowed(subject(), policy())).toBe(true);
  });
});

describe('SSO required', () => {
  const sso = policy({ requireSsoForInternalUsers: true, passwordBreakGlassUserIds: ['bg'] });

  it('denies password login for internal users and reports sso_required', () => {
    const decision = evaluatePasswordLogin(subject({ twoFactorEnabled: true }), sso);
    expect(decision).toEqual({ outcome: 'deny-sso-required' });
    expect(refusalReasonForDecision(decision)).toBe('sso_required');
  });

  it('never affects client portal users', () => {
    expect(evaluatePasswordLogin(subject({ userType: 'client' }), sso)).toEqual({ outcome: 'allow' });
  });

  const listed = (over: Partial<PolicySubject> = {}) =>
    subject({ userId: 'bg', isAdmin: true, twoFactorEnabled: true, ...over });
  const ssoSkipOn = policy({ ...sso, allowKnownDevice2faSkip: true });

  it('lets an eligible break-glass user in only with TOTP and never with the known-device skip', () => {
    expect(evaluatePasswordLogin(listed({ knownDeviceSkipEnabled: true }), ssoSkipOn)).toEqual({
      outcome: 'require-2fa',
      allowKnownDeviceSkip: false,
      policyEnforced: true,
    });
  });

  it.each([
    ['2FA was reset', { twoFactorEnabled: false }],
    ['demoted (not admin)', { isAdmin: false }],
    ['inactive', { isInactive: true }],
  ])('denies a listed break-glass user who is no longer eligible: %s', (_name, over) => {
    const decision = evaluatePasswordLogin(listed(over), sso);
    expect(decision).toEqual({ outcome: 'deny-sso-required' });
    expect(refusalReasonForDecision(decision)).toBe('sso_required');
  });

  it('never returns require-2fa-enrollment for any break-glass state under SSO-required', () => {
    for (const twoFactorEnabled of [true, false]) {
      for (const isAdmin of [true, false]) {
        for (const isInactive of [true, false]) {
          const d = evaluatePasswordLogin(listed({ twoFactorEnabled, isAdmin, isInactive }), sso);
          expect(d.outcome).not.toBe('require-2fa-enrollment');
        }
      }
    }
  });

  describe('password reset gate', () => {
    const ok = { isAdmin: true, isInactive: false, twoFactorEnabled: true };
    it.each([
      ['2FA was reset', { twoFactorEnabled: false }],
      ['demoted', { isAdmin: false }],
      ['inactive', { isInactive: true }],
    ])('refuses a listed but ineligible user: %s', (_name, over) => {
      expect(isPasswordResetAllowed({ userId: 'bg', userType: 'internal', ...ok, ...over }, sso)).toBe(false);
    });
    it('allows listed eligible; refuses unlisted internal; never affects clients', () => {
      expect(isPasswordResetAllowed({ userId: 'bg', userType: 'internal', ...ok }, sso)).toBe(true);
      expect(isPasswordResetAllowed({ userId: 'u1', userType: 'internal', ...ok }, sso)).toBe(false);
      expect(
        isPasswordResetAllowed(
          { userId: 'c1', userType: 'client', isAdmin: false, isInactive: false, twoFactorEnabled: false },
          sso,
        ),
      ).toBe(true);
    });
  });
});

describe('2FA policy', () => {
  it('sends an unenrolled internal user to enrollment and reports 2fa_enrollment_required', () => {
    const decision = evaluatePasswordLogin(subject(), policy({ require2faForInternalUsers: true }));
    expect(decision).toEqual({ outcome: 'require-2fa-enrollment' });
    expect(refusalReasonForDecision(decision)).toBe('2fa_enrollment_required');
  });

  it('keeps internal and client toggles separate', () => {
    const internalOnly = policy({ require2faForInternalUsers: true });
    expect(evaluatePasswordLogin(subject({ userType: 'client' }), internalOnly)).toEqual({ outcome: 'allow' });
    const clientOnly = policy({ require2faForClientUsers: true });
    expect(evaluatePasswordLogin(subject(), clientOnly)).toEqual({ outcome: 'allow' });
    expect(evaluatePasswordLogin(subject({ userType: 'client' }), clientOnly)).toEqual({
      outcome: 'require-2fa-enrollment',
    });
  });

  it('honors the known-device skip only when the tenant allows it and the user opted in', () => {
    const enrolled = subject({ twoFactorEnabled: true, knownDeviceSkipEnabled: true });
    expect(
      evaluatePasswordLogin(enrolled, policy({ require2faForInternalUsers: true })),
    ).toMatchObject({ outcome: 'require-2fa', allowKnownDeviceSkip: false, policyEnforced: true });
    expect(
      evaluatePasswordLogin(enrolled, policy({ require2faForInternalUsers: true, allowKnownDevice2faSkip: true })),
    ).toMatchObject({ allowKnownDeviceSkip: true });
    expect(
      evaluatePasswordLogin(
        subject({ twoFactorEnabled: true }),
        policy({ require2faForInternalUsers: true, allowKnownDevice2faSkip: true }),
      ),
    ).toMatchObject({ allowKnownDeviceSkip: false });
  });
});

describe('session invalidation by passwordAuthDisabledAt', () => {
  const cutoff = '2026-01-01T00:00:00.000Z';
  const cutoffMs = Date.parse(cutoff);
  const on = policy({ requireSsoForInternalUsers: true, passwordAuthDisabledAt: cutoff, passwordBreakGlassUserIds: ['bg'] });
  const claims = (over = {}) => ({
    userId: 'u1',
    userType: 'internal',
    loginMethod: 'credentials' as string | undefined,
    authIssuedAtMs: cutoffMs - 1000 as number | undefined,
    ...over,
  });

  it('revokes internal password sessions issued before the cutoff', () => {
    expect(isPasswordSessionRevokedByPolicy(claims(), on)).toBe(true);
  });
  it('treats tokens without an issue-time claim as older than the cutoff', () => {
    expect(isPasswordSessionRevokedByPolicy(claims({ authIssuedAtMs: undefined }), on)).toBe(true);
    expect(isPasswordSessionRevokedByPolicy(claims({ authIssuedAtMs: undefined, loginMethod: undefined }), on)).toBe(true);
  });
  it('rejects credentials sessions minted AFTER the cutoff for non-break-glass users (F008)', () => {
    expect(isPasswordSessionRevokedByPolicy(claims({ authIssuedAtMs: cutoffMs + 1 }), on)).toBe(true);
    expect(isPasswordSessionRevokedByPolicy(claims({ authIssuedAtMs: Date.now() }), on)).toBe(true);
  });
  it('keeps SSO sessions and client sessions', () => {
    expect(isPasswordSessionRevokedByPolicy(claims({ loginMethod: 'google' }), on)).toBe(false);
    expect(isPasswordSessionRevokedByPolicy(claims({ userType: 'client' }), on)).toBe(false);
  });
  describe('break-glass sessions use live eligibility', () => {
    const bg = (over = {}) => ({ userId: 'bg', userType: 'internal', isInactive: false, isAdmin: true, twoFactorEnabled: true, ...over });
    const c = (over = {}) => claims({ userId: 'bg', authIssuedAtMs: cutoffMs + 1, ...over });
    it('accepts a currently eligible break-glass user, before or after the cutoff', () => {
      expect(isPasswordSessionRevokedByPolicy(c(), on, bg())).toBe(false);
      expect(isPasswordSessionRevokedByPolicy(c({ authIssuedAtMs: cutoffMs - 1 }), on, bg())).toBe(false);
    });
    it.each([
      ['inactive', { isInactive: true }],
      ['demoted', { isAdmin: false }],
      ['2FA reset', { twoFactorEnabled: false }],
    ])('rejects a listed user who became ineligible: %s', (_n, over) => {
      expect(isPasswordSessionRevokedByPolicy(c(), on, bg(over))).toBe(true);
    });
    it('rejects when no live candidate is supplied or the user was removed from the list', () => {
      expect(isPasswordSessionRevokedByPolicy(c(), on)).toBe(true);
      expect(isPasswordSessionRevokedByPolicy(c(), on, null)).toBe(true);
      expect(isPasswordSessionRevokedByPolicy(c({ userId: 'removed' }), on, bg({ userId: 'removed' }))).toBe(true);
    });
  });
  it('does nothing once SSO is no longer required', () => {
    expect(isPasswordSessionRevokedByPolicy(claims(), { ...on, requireSsoForInternalUsers: false })).toBe(false);
  });
  it('is not triggered by a 2FA policy', () => {
    expect(isPasswordSessionRevokedByPolicy(claims(), policy({ require2faForInternalUsers: true }))).toBe(false);
  });
});

describe('save-time guard', () => {
  const ssoOn = (ids: string[]) => policy({ requireSsoForInternalUsers: true, passwordBreakGlassUserIds: ids });

  it('accepts SSO-required with a provider and a valid break-glass admin', () => {
    expect(
      validatePolicyChange({ next: ssoOn(['a1']), hasConfiguredSsoProvider: true, breakGlassCandidates: [admin()] }),
    ).toMatchObject({ ok: true, errors: [] });
  });

  it('rejects SSO-required without a configured provider', () => {
    expect(
      validatePolicyChange({ next: ssoOn(['a1']), hasConfiguredSsoProvider: false, breakGlassCandidates: [admin()] }).errors,
    ).toContain('sso_provider_required');
  });

  it('rejects SSO-required with no break-glass admin', () => {
    expect(
      validatePolicyChange({ next: ssoOn([]), hasConfiguredSsoProvider: true, breakGlassCandidates: [] }).errors,
    ).toContain('break_glass_required');
  });

  it('rejects non-admins, users without 2FA, inactive and client users as break-glass', () => {
    for (const bad of [
      admin({ isAdmin: false }),
      admin({ twoFactorEnabled: false }),
      admin({ isInactive: true }),
      admin({ userType: 'client' }),
    ]) {
      const result = validatePolicyChange({ next: ssoOn(['a1']), hasConfiguredSsoProvider: true, breakGlassCandidates: [bad] });
      expect(result.ok).toBe(false);
      expect(result.errors).toContain('break_glass_invalid_user');
      expect(result.invalidBreakGlassUserIds).toEqual(['a1']);
    }
  });

  it('rejects an unknown break-glass id and revalidates when SSO is already on (last admin removed / lost 2FA)', () => {
    expect(
      validatePolicyChange({ next: ssoOn(['ghost']), hasConfiguredSsoProvider: true, breakGlassCandidates: [] }).ok,
    ).toBe(false);
    const removedLast = validatePolicyChange({ next: ssoOn([]), hasConfiguredSsoProvider: true, breakGlassCandidates: [] });
    expect(removedLast.errors).toContain('break_glass_required');
  });

  it('does not require a provider or admins while SSO is off, but still rejects a newly added invalid id', () => {
    expect(validatePolicyChange({ next: policy(), hasConfiguredSsoProvider: false, breakGlassCandidates: [] }).ok).toBe(true);
    const result = validatePolicyChange({
      next: policy({ passwordBreakGlassUserIds: ['a1'] }),
      previous: policy(),
      hasConfiguredSsoProvider: false,
      breakGlassCandidates: [admin({ twoFactorEnabled: false })],
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual(['break_glass_invalid_user']);
    expect(result.invalidBreakGlassUserIds).toEqual(['a1']);
  });

  describe('stale stored break-glass ids', () => {
    const stale = admin({ userId: 'stale', twoFactorEnabled: false });
    const stored = (over: Partial<TenantAuthPolicy> = {}) =>
      policy({ passwordBreakGlassUserIds: ['stale'], ...over });

    it('(a) turning SSO off succeeds and prunes the stale id', () => {
      const result = validatePolicyChange({
        next: stored({ requireSsoForInternalUsers: false }),
        previous: stored({ requireSsoForInternalUsers: true }),
        hasConfiguredSsoProvider: false,
        breakGlassCandidates: [stale],
      });
      expect(result).toMatchObject({ ok: true, errors: [], breakGlassUserIds: [], prunedBreakGlassUserIds: ['stale'] });
    });

    it('(a2) an OFF transition succeeds even when it also adds an invalid id (pruned, not rejected)', () => {
      const result = validatePolicyChange({
        next: policy({ passwordBreakGlassUserIds: ['stale', 'bad'] }),
        previous: stored({ requireSsoForInternalUsers: true }),
        hasConfiguredSsoProvider: false,
        breakGlassCandidates: [stale, admin({ userId: 'bad', isAdmin: false })],
      });
      expect(result.ok).toBe(true);
      expect(result.prunedBreakGlassUserIds).toEqual(['stale', 'bad']);
    });

    it('(b) SSO on with another valid admin succeeds and prunes the stale id', () => {
      const prev = stored({ requireSsoForInternalUsers: true });
      const result = validatePolicyChange({
        next: { ...prev, passwordBreakGlassUserIds: ['stale', 'a1'] },
        previous: prev,
        hasConfiguredSsoProvider: true,
        breakGlassCandidates: [stale, admin()],
      });
      expect(result).toMatchObject({ ok: true, breakGlassUserIds: ['a1'], prunedBreakGlassUserIds: ['stale'] });
    });

    it('(c) a stale id as the only admin with SSO on gives break_glass_required', () => {
      const prev = stored();
      const result = validatePolicyChange({
        next: { ...prev, requireSsoForInternalUsers: true },
        previous: prev,
        hasConfiguredSsoProvider: true,
        breakGlassCandidates: [stale],
      });
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual(['break_glass_required']);
    });

    it('(d) a newly added invalid id is rejected even next to a stale one', () => {
      const prev = stored({ requireSsoForInternalUsers: true });
      const result = validatePolicyChange({
        next: { ...prev, passwordBreakGlassUserIds: ['stale', 'a1', 'new-bad'] },
        previous: prev,
        hasConfiguredSsoProvider: true,
        breakGlassCandidates: [stale, admin(), admin({ userId: 'new-bad', isInactive: true })],
      });
      expect(result.ok).toBe(false);
      expect(result.errors).toContain('break_glass_invalid_user');
      expect(result.invalidBreakGlassUserIds).toEqual(['new-bad']);
    });
  });
});

describe('applyPolicyChange', () => {
  const now = new Date('2026-02-02T10:00:00.000Z');

  it('stamps passwordAuthDisabledAt only on the off to on transition', () => {
    const first = applyPolicyChange(policy(), { requireSsoForInternalUsers: true }, now);
    expect(first.passwordAuthDisabledAt).toBe(now.toISOString());
    const later = applyPolicyChange(first, { require2faForClientUsers: true }, new Date('2026-03-03T00:00:00Z'));
    expect(later.passwordAuthDisabledAt).toBe(now.toISOString());
  });

  it('clears the cutoff when SSO is turned off and leaves 2FA toggles from revoking anything', () => {
    const on = applyPolicyChange(policy(), { requireSsoForInternalUsers: true }, now);
    expect(applyPolicyChange(on, { requireSsoForInternalUsers: false }, now).passwordAuthDisabledAt).toBeNull();
    expect(applyPolicyChange(policy(), { require2faForInternalUsers: true }, now).passwordAuthDisabledAt).toBeNull();
  });

  it('de-duplicates break-glass ids and keeps unspecified fields', () => {
    const next = applyPolicyChange(policy({ allowKnownDevice2faSkip: true }), { passwordBreakGlassUserIds: ['a', 'a', 'b'] }, now);
    expect(next.passwordBreakGlassUserIds).toEqual(['a', 'b']);
    expect(next.allowKnownDevice2faSkip).toBe(true);
  });
});

describe('client portal SSO provider list', () => {
  const normalizeList = (value: unknown) =>
    normalizeTenantAuthPolicy({ sso: { clientPortalSsoProviders: value } }).clientPortalSsoProviders;

  it('defaults to null (offer every available provider)', () => {
    expect(DEFAULT_TENANT_AUTH_POLICY.clientPortalSsoProviders).toBeNull();
    expect(normalizeTenantAuthPolicy(undefined).clientPortalSsoProviders).toBeNull();
    expect(normalizeTenantAuthPolicy({ sso: {} }).clientPortalSsoProviders).toBeNull();
  });

  it('normalizes junk to null and arrays to supported, unique, canonical-order ids', () => {
    expect(normalizeList('google')).toBeNull();
    expect(normalizeList({ 0: 'google' })).toBeNull();
    expect(normalizeList(null)).toBeNull();
    expect(normalizeList([])).toEqual([]);
    expect(normalizeList(['keycloak', 'okta', 'google', 'google', 7, 'azure-ad'])).toEqual([
      'google',
      'azure-ad',
      'keycloak',
    ]);
  });

  it('applyPolicyChange keeps the previous list on undefined and replaces it when explicit', () => {
    const previous = policy({ clientPortalSsoProviders: ['azure-ad'] });
    expect(applyPolicyChange(previous, {}).clientPortalSsoProviders).toEqual(['azure-ad']);
    expect(applyPolicyChange(previous, { clientPortalSsoProviders: undefined }).clientPortalSsoProviders).toEqual(['azure-ad']);
    expect(applyPolicyChange(previous, { clientPortalSsoProviders: [] }).clientPortalSsoProviders).toEqual([]);
    expect(applyPolicyChange(previous, { clientPortalSsoProviders: null }).clientPortalSsoProviders).toBeNull();
    expect(
      applyPolicyChange(policy(), { clientPortalSsoProviders: ['keycloak', 'google'] }).clientPortalSsoProviders,
    ).toEqual(['google', 'keycloak']);
  });

  it('validatePolicyChange rejects an unsupported requested id and accepts supported ones', () => {
    const base = { next: policy(), hasConfiguredSsoProvider: true, breakGlassCandidates: [] };
    const bad = validatePolicyChange({ ...base, requestedClientPortalSsoProviders: ['google', 'okta'] });
    expect(bad.ok).toBe(false);
    expect(bad.errors).toEqual(['client_portal_sso_provider_invalid']);
    expect(validatePolicyChange({ ...base, requestedClientPortalSsoProviders: ['google', 'keycloak'] }).ok).toBe(true);
    expect(validatePolicyChange({ ...base, requestedClientPortalSsoProviders: [] }).ok).toBe(true);
    expect(validatePolicyChange(base).ok).toBe(true);
  });

  it('validatePolicyChange still rejects a bad list while SSO is being turned off', () => {
    const result = validatePolicyChange({
      next: policy(),
      previous: policy({ requireSsoForInternalUsers: true }),
      hasConfiguredSsoProvider: true,
      breakGlassCandidates: [],
      requestedClientPortalSsoProviders: ['okta'],
    });
    expect(result.errors).toEqual(['client_portal_sso_provider_invalid']);
  });

  it('offeredClientPortalSsoProviders returns available for null, the intersection for a list, none for []', () => {
    const available = ['google', 'azure-ad', 'keycloak'] as const;
    expect(offeredClientPortalSsoProviders(available, policy())).toEqual(['google', 'azure-ad', 'keycloak']);
    expect(offeredClientPortalSsoProviders(available, policy({ clientPortalSsoProviders: ['azure-ad'] }))).toEqual(['azure-ad']);
    expect(offeredClientPortalSsoProviders(['google'], policy({ clientPortalSsoProviders: ['azure-ad'] }))).toEqual([]);
    expect(offeredClientPortalSsoProviders(available, policy({ clientPortalSsoProviders: [] }))).toEqual([]);
    expect(offeredClientPortalSsoProviders(['keycloak', 'google'], policy())).toEqual(['google', 'keycloak']);
  });
});
