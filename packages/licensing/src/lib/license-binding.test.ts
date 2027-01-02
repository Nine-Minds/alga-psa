import { describe, it, expect, vi, beforeEach } from 'vitest';

// Per-tenant binding can't use the signed fixture tokens (they predate the `aud`
// claim and we have no signer here), so this file mocks verifyLicense to return
// constructed claims. It lives apart from license-state.test.ts, which exercises
// the real verifyLicense against signed fixtures — mocking there would defeat it.
const { verifyLicenseMock } = vi.hoisted(() => ({ verifyLicenseMock: vi.fn() }));
vi.mock('./verify-license', () => ({
  verifyLicense: verifyLicenseMock,
  clearLicenseVerifyCache: vi.fn(),
}));

import { resolveSelfHostTier, type LicenseStateRow } from './license-state';

// Far-future expiry so the licensed branch is always reached.
const FUTURE_EXP = Math.floor(Date.UTC(2099, 0, 1) / 1000);

function makeRow(overrides: Partial<LicenseStateRow> = {}): LicenseStateRow {
  return {
    id: 1,
    edition_choice: 'ee',
    trial_started_at: null,
    license_token: 'header.payload.sig', // presence drives the verifyLicense path
    updated_at: new Date(),
    appliance_id: null,
    check_in_url: null,
    appliance_credential: null,
    last_checkin_at: null,
    ...overrides,
  };
}

function validResult(aud?: string) {
  return {
    valid: true,
    claims: {
      iss: 'nineminds-license',
      sub: 'lic_test',
      cust: 'Acme Corp',
      tier: 'pro',
      iat: 0,
      exp: FUTURE_EXP,
      ...(aud ? { aud } : {}),
    },
  };
}

describe('resolveSelfHostTier — per-tenant binding', () => {
  beforeEach(() => verifyLicenseMock.mockReset());

  it('honors a tenant-bound license on its own tenant', () => {
    verifyLicenseMock.mockReturnValue(validResult('tenant-A'));
    const result = resolveSelfHostTier(makeRow(), 'tenant-A');
    expect(result?.state).toBe('licensed');
    expect(result?.tier).toBe('pro');
  });

  it('downgrades a tenant-bound license used on a different tenant', () => {
    verifyLicenseMock.mockReturnValue(validResult('tenant-A'));
    const result = resolveSelfHostTier(makeRow(), 'tenant-B');
    expect(result?.state).toBe('license_wrong_tenant');
    expect(result?.tier).toBe('essentials');
  });

  it('accepts an unbound (no aud) license on any tenant', () => {
    verifyLicenseMock.mockReturnValue(validResult(undefined));
    const result = resolveSelfHostTier(makeRow(), 'tenant-B');
    expect(result?.state).toBe('licensed');
    expect(result?.tier).toBe('pro');
  });

  it('does not block a bound license when no tenant is supplied to check against', () => {
    verifyLicenseMock.mockReturnValue(validResult('tenant-A'));
    const result = resolveSelfHostTier(makeRow());
    expect(result?.state).toBe('licensed');
  });

  const DAY_MS = 24 * 60 * 60 * 1000;

  it('keeps a running trial when the stored license belongs to another tenant, and says so', () => {
    verifyLicenseMock.mockReturnValue(validResult('tenant-A'));
    const started = new Date(Date.now() - 5 * DAY_MS);
    expect(resolveSelfHostTier(makeRow({ trial_started_at: started }), 'tenant-B')).toEqual({
      state: 'trial',
      tier: 'pro',
      expiresAt: new Date(started.getTime() + 15 * DAY_MS),
      daysRemaining: 10,
      subscription: null,
      licenseForOtherTenant: true,
    });
  });

  it.each([
    ['the trial has ended', { trial_started_at: new Date(Date.now() - 16 * DAY_MS) }],
    ['there was no trial', { trial_started_at: null }],
    ['the install chose CE', { edition_choice: 'ce', trial_started_at: new Date() }],
  ])('reports the wrong tenant when %s', (_name, overrides) => {
    verifyLicenseMock.mockReturnValue(validResult('tenant-A'));
    expect(resolveSelfHostTier(makeRow(overrides), 'tenant-B')).toEqual({
      state: 'license_wrong_tenant', tier: 'essentials', expiresAt: null, daysRemaining: null,
      subscription: null, licenseForOtherTenant: true,
    });
  });

  // verifyLicense reports an expired token as a failure; a token that expired
  // after it was cached still comes back as valid.
  const PAST_EXP = Math.floor(Date.now() / 1000) - 3600;
  const expiredResults = (aud?: string) => [
    ['reported expired', { valid: false, reason: 'expired', expiredAt: PAST_EXP, ...(aud ? { aud } : {}) }],
    ['cached as valid', { valid: true, claims: { ...validResult(aud).claims, exp: PAST_EXP } }],
  ] as const;

  it.each(expiredResults('tenant-A'))('keeps a running trial when another tenant’s license has expired (%s)', (_name, verified) => {
    verifyLicenseMock.mockReturnValue(verified);
    const started = new Date(Date.now() - 5 * DAY_MS);
    expect(resolveSelfHostTier(makeRow({ trial_started_at: started }), 'tenant-B')).toEqual({
      state: 'trial', tier: 'pro', expiresAt: new Date(started.getTime() + 15 * DAY_MS), daysRemaining: 10,
      subscription: null, licenseForOtherTenant: true,
    });

    expect(resolveSelfHostTier(makeRow({ trial_started_at: new Date(Date.now() - 16 * DAY_MS) }), 'tenant-B'))
      .toMatchObject({ state: 'license_expired', tier: 'essentials', licenseForOtherTenant: true });
    expect(resolveSelfHostTier({ ...makeRow({ trial_started_at: started }), license_scope: 'tenant' }, 'tenant-B'))
      .toMatchObject({ state: 'license_expired', tier: 'essentials' });
  });

  it.each([...expiredResults('tenant-B'), ...expiredResults()])('still reports this tenant’s own or an unbound license as expired during a trial (%s)', (_name, verified) => {
    verifyLicenseMock.mockReturnValue(verified);
    const result = resolveSelfHostTier(makeRow({ trial_started_at: new Date() }), 'tenant-B');
    expect(result).toMatchObject({ state: 'license_expired', tier: 'essentials' });
    expect(result).not.toHaveProperty('licenseForOtherTenant');
  });

  it('never marks a license that is this tenant’s own or unbound', () => {
    for (const aud of ['tenant-B', undefined]) {
      verifyLicenseMock.mockReturnValue(validResult(aud));
      const result = resolveSelfHostTier(makeRow({ trial_started_at: new Date() }), 'tenant-B');
      expect(result).toMatchObject({ state: 'licensed' });
      expect(result).not.toHaveProperty('licenseForOtherTenant');
    }
  });
});

it('independent scope never falls back to a running installation trial', () => {
  verifyLicenseMock.mockReturnValue(validResult('tenant-A'));
  expect(resolveSelfHostTier({ ...makeRow({ trial_started_at: new Date() }), license_scope: 'tenant' }, 'tenant-B'))
    .toMatchObject({ state: 'license_wrong_tenant', tier: 'essentials' });
});

it.each([undefined, 'tenant-A', 'tenant-B'])('independent scope rejects unbound tokens even with expected tenant %s', expectedTenant => {
  verifyLicenseMock.mockReturnValue(validResult());
  expect(resolveSelfHostTier({ ...makeRow(), license_scope: 'tenant' }, expectedTenant)?.state).toBe('license_wrong_tenant');
});
it('independent scope requires a paid key instead of inheriting an installation trial', () => {
  expect(resolveSelfHostTier({ ...makeRow({ license_token: null, trial_started_at: new Date() }), license_scope: 'tenant' }, 'tenant-A'))
    .toMatchObject({ state: 'license_required', tier: 'essentials' });
});
