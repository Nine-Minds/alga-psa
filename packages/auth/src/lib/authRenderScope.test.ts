import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fullAuth: vi.fn(),
  edgeAuth: vi.fn(),
  getRejectionReason: vi.fn(),
  isSessionRevokedByLoginPolicy: vi.fn(),
  admitSeatTrialSession: vi.fn(),
  getUserWithRoles: vi.fn(),
}));

vi.mock('../nextauth/auth', () => ({ auth: mocks.fullAuth }));
vi.mock('../nextauth/edge-auth', () => ({ auth: mocks.edgeAuth }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock('@alga-psa/db/models/UserSession', () => ({
  UserSession: {
    getRejectionReason: mocks.getRejectionReason,
    logLifecycle: vi.fn(),
  },
}));
vi.mock('./passwordLoginGate', () => ({
  isSessionRevokedByLoginPolicy: mocks.isSessionRevokedByLoginPolicy,
}));
vi.mock('@enterprise/lib/co-managed/seatTrialSession', () => ({
  admitSeatTrialSession: mocks.admitSeatTrialSession,
}));
vi.mock('@alga-psa/db', () => ({
  getUserWithRoles: mocks.getUserWithRoles,
  getUserWithRolesByEmail: vi.fn(),
  createTenantKnex: vi.fn(),
  noteTenantProductCode: vi.fn(),
}));

import { registerAuthRenderScope } from './authRenderScope';
import { getSession, getSessionWithRevocationCheck } from './getSession';
import { getCurrentUser, getCurrentUserWithRevocationCheck } from './getCurrentUser';
import { runWithApiKeyUser } from './apiKeyUserContext';

const trackedSession = {
  session_id: 'sess-1',
  user: {
    id: 'user-1',
    tenant: 'tenant-1',
    user_type: 'internal',
    product_code: 'psa',
  },
};

const userRow = {
  user_id: 'user-1',
  tenant: 'tenant-1',
  user_type: 'internal',
  email: 'qa@example.com',
  is_inactive: false,
  roles: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  registerAuthRenderScope(undefined);
  mocks.fullAuth.mockResolvedValue(trackedSession);
  mocks.edgeAuth.mockResolvedValue(trackedSession);
  mocks.getRejectionReason.mockResolvedValue(null);
  mocks.isSessionRevokedByLoginPolicy.mockResolvedValue(false);
  mocks.admitSeatTrialSession.mockResolvedValue(true);
  mocks.getUserWithRoles.mockResolvedValue(userRow);
});

afterEach(() => {
  registerAuthRenderScope(undefined);
});

describe('authRenderScope per-render memoization', () => {
  it('deduplicates concurrent session and current-user lookups inside an active render slot', async () => {
    const slot = {};
    registerAuthRenderScope(() => slot);

    const [s1, s2, s3, u1, u2, u3] = await Promise.all([
      getSessionWithRevocationCheck(),
      getSessionWithRevocationCheck(),
      getSession(),
      getCurrentUserWithRevocationCheck(),
      getCurrentUserWithRevocationCheck(),
      getCurrentUser(),
    ]);

    expect(s1).toBe(trackedSession);
    expect(s2).toBe(trackedSession);
    expect(s3).toBe(trackedSession);
    expect(u1?.user_id).toBe('user-1');
    expect(u2?.user_id).toBe('user-1');
    expect(u3?.user_id).toBe('user-1');
    expect(mocks.fullAuth).toHaveBeenCalledTimes(1);
    expect(mocks.edgeAuth).not.toHaveBeenCalled();
    expect(mocks.getRejectionReason).toHaveBeenCalledTimes(1);
    expect(mocks.admitSeatTrialSession).toHaveBeenCalledTimes(1);
    expect(mocks.getUserWithRoles).toHaveBeenCalledTimes(1);
  });

  it('starts fresh when the render slot advances to the next request', async () => {
    let slot: object = {};
    registerAuthRenderScope(() => slot);

    await getCurrentUserWithRevocationCheck();
    expect(mocks.fullAuth).toHaveBeenCalledTimes(1);
    expect(mocks.getUserWithRoles).toHaveBeenCalledTimes(1);

    // Next request gets a new React.cache holder
    slot = {};
    await getCurrentUserWithRevocationCheck();
    expect(mocks.fullAuth).toHaveBeenCalledTimes(2);
    expect(mocks.getUserWithRoles).toHaveBeenCalledTimes(2);
  });

  it('does not cache outside a render (when the slot returns a fresh object per call)', async () => {
    registerAuthRenderScope(() => ({}));

    await getCurrentUserWithRevocationCheck();
    await getCurrentUserWithRevocationCheck();

    expect(mocks.fullAuth).toHaveBeenCalledTimes(2);
    expect(mocks.getUserWithRoles).toHaveBeenCalledTimes(2);
  });

  it('bypasses render cache when an API key user override is active', async () => {
    const slot = {};
    registerAuthRenderScope(() => slot);

    await getCurrentUserWithRevocationCheck();
    const apiUser = { ...userRow, user_id: 'api-user-9', email: 'api@example.com' } as any;
    const resolved = await runWithApiKeyUser(apiUser, () => getCurrentUserWithRevocationCheck());

    expect(resolved?.user_id).toBe('api-user-9');
  });
});
