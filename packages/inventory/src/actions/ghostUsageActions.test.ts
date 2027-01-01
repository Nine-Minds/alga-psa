import { describe, expect, it, vi } from 'vitest';
import { TicketPopulationPermissionError } from '@alga-psa/shared/lib/ticketQuery/ticketPopulationScope';
import { setGhostUsageDisposition } from './ghostUsageActions';

const update = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: unknown[]) => action({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  withTransaction: (_db: unknown, work: (trx: unknown) => unknown) => work({}),
}));
vi.mock('../lib/ghostUsageScope', () => ({
  ghostTicketNarrowing: vi.fn(async () => { throw new TicketPopulationPermissionError(); }),
}));
vi.mock('../lib/ghostUsage', () => ({ queryGhostUsageReport: vi.fn(), setGhostUsageReviewDisposition: update }));

describe('setGhostUsageDisposition', () => {
  it('returns a permission error, and writes nothing, for a reader with redacted ticket fields', async () => {
    const result = await setGhostUsageDisposition({ review_id: 'review-1', disposition: 'confirmed' });

    expect(result).toEqual({ permissionError: new TicketPopulationPermissionError().message });
    expect(update).not.toHaveBeenCalled();
  });
});
