import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StripeOwnershipError } from '../../lib/stripe/stripeCustomerOwnership';

const mocks = vi.hoisted(() => ({
  refreshBase: vi.fn(), preview: vi.fn(), purchase: vi.fn(), entitlement: vi.fn(), prepare: vi.fn(), logError: vi.fn(),
  user: { user_id: 'admin', user_type: 'internal', tenant: 'sponsor' },
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn(mocks.user, { tenant: mocks.user.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  tenantDb: () => ({ table: () => ({ where: vi.fn().mockReturnThis(), first: vi.fn(async () => ({ client_id: 'client', allocation_id: 'allocation' })) }) }),
  registerManagedRoleIdentity: vi.fn(),
  registerManagedRoleRefusal: vi.fn(),
  runAsRoleOwner: (_owner: string, fn: () => unknown) => fn(),
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({ createClientScopeContext: async () => ({ permits: async () => true }) }));
vi.mock('@alga-psa/core/capability/server', () => ({ requireCapabilityForAction: vi.fn() }));
vi.mock('@alga-psa/licensing', async (importOriginal: () => Promise<typeof import('@alga-psa/licensing')>) => ({
  ...await importOriginal(), isCoManagedPurchaseSurfaceOpen: vi.fn(async () => true), getCoManagedEntitlementState: mocks.entitlement,
}));
vi.mock('@alga-psa/core/logger', () => ({ default: { error: mocks.logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../../../server/src/lib/co-managed/admitSponsor', () => ({ admitCoManagedSponsor: vi.fn() }));
vi.mock('../../lib/stripe/StripeService', () => ({ getStripeService: () => ({
  refreshSeatTrialBase: mocks.refreshBase, previewCoManagedSeats: mocks.preview, purchaseCoManagedSeats: mocks.purchase,
}) }));
vi.mock('@alga-psa/email', () => ({ sendTeamInvitationEmail: vi.fn() }));
vi.mock('../../../../../server/src/lib/co-managed/browserActor', () => ({ coManagedBrowserActor: vi.fn(async () => undefined) }));
vi.mock('../../lib/co-managed/seatTrial', () => ({
  readCoManagedSeatTrialAdmission: vi.fn(), prepareCoManagedSeatTrial: mocks.prepare,
  replaceCoManagedSeatTrialTechnician: vi.fn(), resumeCoManagedSeatTrialInvitation: vi.fn(), cancelCoManagedSeatTrial: vi.fn(),
}));

const refusal = () => new StripeOwnershipError('no_candidates', 'sponsor', ['cus_private'], 'internal detail');
const unverified = { rejected: true, errorCode: 'billing_customer_unverified' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.entitlement.mockResolvedValue({ canGrow: false, capacity: 2 });
});

describe('Seat trial actions refused by the Stripe ownership check', () => {
  it('names the unverified billing customer when starting a trial', async () => {
    mocks.refreshBase.mockRejectedValue(refusal());
    const { prepareCoManagedSeatTrialAction } = await import('../../lib/actions/coManagedSeatTrialActions');
    const result = await prepareCoManagedSeatTrialAction({ clientId: 'client', contactId: 'contact', operationId: 'op', boards: [] });
    expect(result).toEqual(unverified);
    expect(JSON.stringify(result)).not.toContain('cus_private');
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalled();
  });

  it('names it when reviewing a trial conversion', async () => {
    mocks.preview.mockRejectedValue(refusal());
    const { reviewSeatTrialConversionAction } = await import('../../lib/actions/coManagedSeatTrialActions');
    await expect(reviewSeatTrialConversionAction('trial')).resolves.toEqual(unverified);
  });

  it('names it when buying the trial seat', async () => {
    mocks.purchase.mockRejectedValue(refusal());
    const { purchaseSeatForTrialAction } = await import('../../lib/actions/coManagedSeatTrialActions');
    const quote = { quantity: 3, monthlyTotal: 300, amountDue: 100, currency: 'usd' } as any;
    const result = await purchaseSeatForTrialAction({ trialId: 'trial', operationId: 'op', quantity: 3, quote });
    expect(result).toEqual({ kind: 'blocked', reason: 'customer_unverified', publishableKey: null });
    expect(JSON.stringify(result)).not.toContain('internal detail');
  });

  it('still throws errors it does not recognise', async () => {
    mocks.preview.mockRejectedValue(new Error('boom'));
    const { reviewSeatTrialConversionAction } = await import('../../lib/actions/coManagedSeatTrialActions');
    await expect(reviewSeatTrialConversionAction('trial')).rejects.toThrow('boom');
  });
});
