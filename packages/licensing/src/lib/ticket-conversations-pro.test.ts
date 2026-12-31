import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  enterprise: true, plan: 'pro' as string, lookupError: null as Error | null, lookup: vi.fn(),
}));
vi.mock('@alga-psa/core/features', async (orig) => ({
  ...(await orig<typeof import('@alga-psa/core/features')>()),
  get isEnterprise() { return state.enterprise; },
}));
vi.mock('./license-state', () => ({ getLicenseStateRow: async () => null, resolveSelfHostTier: () => null }));
vi.mock('./tenant-license-state', () => ({ getTenantOwnLicenseInput: async () => null }));
vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => {
    state.lookup();
    if (state.lookupError) throw state.lookupError;
    return {};
  },
}));
vi.mock('@alga-psa/db', () => ({ tenantDb: () => ({ table: () => ({
  select: () => ({ first: async () => ({ plan: state.plan }) }),
  whereIn: () => ({ orderByRaw: () => ({ select: () => ({ first: async () => undefined }) }) }),
}) }) }));

import { registerFeatureFlagChecker } from '@alga-psa/core/features';
import { isTicketConversationsProAvailable } from '../index';

const flag = vi.fn();

beforeEach(() => {
  state.enterprise = true; state.plan = 'pro'; state.lookupError = null; state.lookup.mockReset();
  flag.mockReset().mockResolvedValue(true);
  registerFeatureFlagChecker(flag);
});

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('alga.core.featureFlagChecker')];
});

describe('isTicketConversationsProAvailable', () => {
  it('is closed on Community even when the stored plan is pro and the flag is on', async () => {
    state.enterprise = false;
    expect(await isTicketConversationsProAvailable('t')).toBe(false);
    expect(state.lookup).not.toHaveBeenCalled();
  });

  it.each(['essentials', 'solo'])('is closed on Enterprise for %s with the flag on', async (plan) => {
    state.plan = plan;
    expect(await isTicketConversationsProAvailable('t')).toBe(false);
  });

  it('is open on Enterprise for pro with the flag off, without reading it', async () => {
    flag.mockResolvedValue(false);
    expect(await isTicketConversationsProAvailable('t')).toBe(true);
    expect(flag).not.toHaveBeenCalled();
  });

  it('never reports open when the tier lookup fails', async () => {
    state.lookupError = new Error('db down');
    await expect(isTicketConversationsProAvailable('t')).rejects.toThrow('db down');
  });
});
