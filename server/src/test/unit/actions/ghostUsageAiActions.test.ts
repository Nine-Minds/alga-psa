import { describe, expect, it, vi } from 'vitest';
import { TicketPopulationPermissionError } from '@alga-psa/shared/lib/ticketQuery/ticketPopulationScope';
import { runGhostUsageClassification } from '@/lib/actions/ghostUsageAiActions';

const select = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: unknown[]) => action({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
}));
vi.mock('@/lib/features', () => ({ isEnterprise: true }));
vi.mock('@/lib/tier-gating/getActiveAddOns', async () => {
  const { ADD_ONS } = await import('@alga-psa/types');
  return { getActiveAddOns: vi.fn(async () => [ADD_ONS.AI_ASSISTANT]) };
});
vi.mock('@alga-psa/inventory/lib', () => ({
  getGhostUsageAiSettings: vi.fn(async () => ({ enabled: true })),
  selectClassifiableCandidates: select,
}));
vi.mock('@alga-psa/inventory/lib/ghostUsageScope', () => ({
  ghostTicketNarrowing: vi.fn(async () => { throw new TicketPopulationPermissionError(); }),
}));

describe('runGhostUsageClassification', () => {
  it('returns a permission error, and reads no candidates, for a reader with redacted ticket fields', async () => {
    const result = await runGhostUsageClassification();

    expect(result).toEqual({ permissionError: new TicketPopulationPermissionError().message });
    expect(select).not.toHaveBeenCalled();
  });
});
