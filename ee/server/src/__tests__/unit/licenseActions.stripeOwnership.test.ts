import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A Stripe customer that getOrImportCustomer refuses reaches the browser as one code and one
 * translation key from every action that can hit it: never the generic "try again" text, the
 * refusal's message, its detail or the candidate customer ids it names.
 */
const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  refusal: null as unknown as Error,
  isAiGatewayConfigured: vi.fn(),
}));

vi.mock('@alga-psa/licensing/server', () => ({ getLicenseUsage: vi.fn() }));
vi.mock('@alga-psa/licensing', () => ({
  countLicensedInternalUsers: vi.fn(async () => 1),
  isSelfHostLicensing: vi.fn(async () => false),
  getLicenseStateRow: vi.fn(),
}));
vi.mock('@alga-psa/auth', () => ({ getSession: mocks.getSession }));
vi.mock('@alga-psa/auth/actions', () => ({
  checkAccountManagementPermission: vi.fn(async () => true),
  checkAccountManagementUpdatePermission: vi.fn(async () => true),
  checkAccountManagementDeletePermission: vi.fn(async () => true),
}));
// Every Stripe call that reaches the customer refuses, as getOrImportCustomer does.
vi.mock('../../lib/stripe/StripeService', () => ({
  AppleIapBillingError: class AppleIapBillingError extends Error {},
  getStripeService: () =>
    new Proxy(
      {},
      {
        get: (_t, prop) => async () => {
          if (prop === 'isConfigured') return true;
          throw mocks.refusal;
        },
      }
    ),
}));
vi.mock('../../lib/aiGateway/checkout', () => ({
  createAiAddonCheckoutSession: vi.fn(async () => { throw mocks.refusal; }),
  createAiTopupCheckoutSession: vi.fn(async () => { throw mocks.refusal; }),
}));
vi.mock('../../lib/aiGateway/client', () => ({
  isAiGatewayConfigured: mocks.isAiGatewayConfigured,
  aiGatewayFetchAccount: vi.fn(),
  aiGatewayFetchUsage: vi.fn(),
  aiGatewaySetAutoTopup: vi.fn(),
}));
vi.mock('@/lib/db/db', () => ({ getConnection: vi.fn(async () => ({})) }));
vi.mock('@alga-psa/db', () => {
  const query: Record<string, unknown> = {};
  for (const method of ['where', 'whereIn', 'whereRaw', 'orderByRaw']) query[method] = () => query;
  query.first = async () => ({ licensed_user_count: 5, quantity: 5 });
  return { tenantDb: () => ({ table: () => query }) };
});
vi.mock('@alga-psa/core/logger', () => ({ default: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('@alga-psa/email', () => ({ sendCancellationFeedbackEmail: vi.fn() }));
vi.mock('@alga-psa/email/sendCancellationRequestEmail', () => ({ sendCancellationRequestEmail: vi.fn() }));

const { StripeOwnershipError } = await import('../../lib/stripe/stripeCustomerOwnership');
const actions = await import('../../lib/actions/license-actions');
const aiActions = await import('../../lib/actions/aiUsageActions');

const REFUSED = {
  success: false,
  error: 'billing_customer_unverified',
  errorCode: 'billing_customer_unverified',
  errorKey: 'billingErrors.customerUnverified',
};

const ACTIONS_REACHING_THE_CUSTOMER: Record<string, () => Promise<unknown>> = {
  getInvoicePreviewAction: () => actions.getInvoicePreviewAction(2),
  getAddLicensesPreviewAction: () => actions.getAddLicensesPreviewAction(1),
  createLicenseCheckoutSessionAction: () => actions.createLicenseCheckoutSessionAction(3),
  addLicensesAction: () => actions.addLicensesAction(1),
  reduceLicenseCountAction: () => actions.reduceLicenseCountAction(2),
  getScheduledLicenseChangesAction: () => actions.getScheduledLicenseChangesAction(),
  upgradeTierAction: () => actions.upgradeTierAction('pro'),
  downgradeTierAction: () => actions.downgradeTierAction(),
  purchaseAddOnAction: () => actions.purchaseAddOnAction('ai_assistant' as any),
  getUpgradePreviewAction: () => actions.getUpgradePreviewAction('pro'),
  switchBillingIntervalAction: () => actions.switchBillingIntervalAction('year'),
  getIntervalSwitchPreviewAction: () => actions.getIntervalSwitchPreviewAction('year'),
  startSoloProTrialAction: () => actions.startSoloProTrialAction(),
  startIapUpgradeAction: () => actions.startIapUpgradeAction('pro'),
};

beforeEach(() => {
  mocks.getSession.mockResolvedValue({ user: { tenant: 'tenant-a', email: 'admin@example.com' } });
  mocks.isAiGatewayConfigured.mockResolvedValue(true);
  mocks.refusal = new StripeOwnershipError('not_owned', 'tenant-a', ['cus_candidate_1'], 'metadata names another tenant');
});

describe('a refused Stripe customer', () => {
  it.each(Object.entries(ACTIONS_REACHING_THE_CUSTOMER))('%s returns the code and translation key', async (_name, call) => {
    const result = await call();
    expect(result).toEqual(REFUSED);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('cus_candidate_1');
    expect(serialized).not.toContain('tenant-a');
    expect(serialized).not.toMatch(/try again/i);
  });

  it('is told apart from a purchase with no subscription yet', async () => {
    mocks.refusal = new Error('some other failure');
    await expect(actions.getAddLicensesPreviewAction(1)).resolves.toEqual({ success: false, error: 'Failed to get invoice preview' });
  });

  it.each([
    ['startAiAddonCheckout', () => aiActions.startAiAddonCheckout()],
    ['startAiTopupCheckout', () => aiActions.startAiTopupCheckout('price_pack')],
  ])('%s returns a refused result instead of throwing', async (_name, call) => {
    await expect(call()).resolves.toEqual({ status: 'refused', errorCode: 'billing_customer_unverified' });
  });

  it('leaves other AI checkout failures thrown', async () => {
    mocks.refusal = new Error('gateway down');
    await expect(aiActions.startAiAddonCheckout()).rejects.toThrow('gateway down');
  });
});
