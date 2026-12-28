import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TENANT_AUTH_POLICY, type BreakGlassCandidate } from './authPolicy';
import { listBreakGlassCandidates, loadTenantAuthPolicy } from './authPolicyStore';
import { isSessionRevokedByLoginPolicy } from './passwordLoginGate';

vi.mock('@alga-psa/core/logger', () => ({
  default: { warn: vi.fn() },
}));
vi.mock('./authPolicyStore', () => ({
  listBreakGlassCandidates: vi.fn(),
  loadTenantAuthPolicy: vi.fn(),
  recordLoginRefusal: vi.fn(),
}));

const tenant = '11111111-1111-1111-1111-111111111111';
const userId = 'break-glass-admin';
const cutoff = '2026-01-01T00:00:00.000Z';
const beforeCutoff = Date.parse(cutoff) - 1;
const afterCutoff = Date.parse(cutoff) + 1;
const policy = {
  ...DEFAULT_TENANT_AUTH_POLICY,
  requireSsoForInternalUsers: true,
  passwordBreakGlassUserIds: [userId],
  passwordAuthDisabledAt: cutoff,
};
const session = {
  tenant,
  userId,
  userType: 'internal',
  loginMethod: 'credentials',
  authIssuedAtMs: afterCutoff,
};
const eligibleCandidate: BreakGlassCandidate = {
  userId,
  userType: 'internal',
  isInactive: false,
  isAdmin: true,
  twoFactorEnabled: true,
};
const loadPolicy = vi.mocked(loadTenantAuthPolicy);
const loadCandidates = vi.mocked(listBreakGlassCandidates);

describe('existing session login policy', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    loadPolicy.mockResolvedValue(policy);
    loadCandidates.mockResolvedValue([eligibleCandidate]);
  });

  it.each([
    ['2FA is reset', { twoFactorEnabled: false }],
    ['the admin role is removed', { isAdmin: false }],
    ['the user is deactivated', { isInactive: true }],
  ])('revokes a listed password session issued after the cutoff when %s', async (_, change) => {
    await expect(isSessionRevokedByLoginPolicy(session)).resolves.toBe(false);

    loadCandidates.mockResolvedValue([{ ...eligibleCandidate, ...change }]);
    await expect(isSessionRevokedByLoginPolicy(session)).resolves.toBe(true);
  });

  it('revokes an ineligible listed password session issued before the cutoff', async () => {
    loadCandidates.mockResolvedValue([{ ...eligibleCandidate, twoFactorEnabled: false }]);
    await expect(isSessionRevokedByLoginPolicy({ ...session, authIssuedAtMs: beforeCutoff })).resolves.toBe(true);
  });

  it('revokes an ineligible legacy password session even with no cutoff', async () => {
    loadPolicy.mockResolvedValue({ ...policy, passwordAuthDisabledAt: null });
    loadCandidates.mockResolvedValue([{ ...eligibleCandidate, isAdmin: false }]);
    await expect(isSessionRevokedByLoginPolicy({
      ...session,
      loginMethod: undefined,
      authIssuedAtMs: undefined,
    })).resolves.toBe(true);
  });

  it('preserves the exemption for an eligible listed user and looks up the session identity', async () => {
    await expect(isSessionRevokedByLoginPolicy({ ...session, authIssuedAtMs: beforeCutoff })).resolves.toBe(false);
    expect(loadPolicy).toHaveBeenCalledExactlyOnceWith(tenant);
    expect(loadCandidates).toHaveBeenCalledExactlyOnceWith(tenant, [userId]);
  });

  it('revokes the session when the listed candidate is missing', async () => {
    loadCandidates.mockResolvedValue([]);
    await expect(isSessionRevokedByLoginPolicy(session)).resolves.toBe(true);
  });

  it('revokes the session when the candidate lookup fails', async () => {
    loadCandidates.mockRejectedValue(new Error('candidate lookup unavailable'));
    await expect(isSessionRevokedByLoginPolicy(session)).resolves.toBe(true);
  });

  it.each([
    ['SSO', { loginMethod: 'google' }],
    ['client portal', { userType: 'client' }],
  ])('keeps a %s session without looking up a candidate', async (_, claims) => {
    await expect(isSessionRevokedByLoginPolicy({
      ...session,
      ...claims,
      authIssuedAtMs: beforeCutoff,
    })).resolves.toBe(false);
    expect(loadCandidates).not.toHaveBeenCalled();
  });

  it('skips candidate lookup when SSO enforcement is off', async () => {
    loadPolicy.mockResolvedValue({ ...policy, requireSsoForInternalUsers: false });
    await expect(isSessionRevokedByLoginPolicy({ ...session, authIssuedAtMs: beforeCutoff })).resolves.toBe(false);
    expect(loadCandidates).not.toHaveBeenCalled();
  });

  it.each([
    [beforeCutoff, true],
    [afterCutoff, false],
    [undefined, true],
  ])('uses the existing cutoff for an unlisted password session issued at %s', async (authIssuedAtMs, revoked) => {
    await expect(isSessionRevokedByLoginPolicy({
      ...session,
      userId: 'ordinary-user',
      authIssuedAtMs,
    })).resolves.toBe(revoked);
    expect(loadCandidates).not.toHaveBeenCalled();
  });

  it('preserves existing behavior when the policy itself cannot be read', async () => {
    loadPolicy.mockRejectedValue(new Error('policy lookup unavailable'));
    await expect(isSessionRevokedByLoginPolicy(session)).resolves.toBe(false);
    expect(loadCandidates).not.toHaveBeenCalled();
  });
});
