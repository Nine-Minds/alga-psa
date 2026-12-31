import { beforeEach, describe, expect, it, vi } from 'vitest';

const fns = vi.hoisted(() => {
  const ok = (name: string) => vi.fn(async (..._args: any[]) => ({ name }));
  return {
    getTenantDefaultPaymentTerms: vi.fn(async () => 'net_30'),
    getClientBillingProfiles: vi.fn(async (..._a: any[]) => [
      { billing_profile_id: 'p1', is_active: true },
      { billing_profile_id: 'p2', is_active: false },
    ]),
    getClientBillingProfileCycles: vi.fn(async (..._a: any[]) => [{ billingProfileId: 'p1' }]),
    getClientAutopaySettings: vi.fn(async (_c: string, _p: string) => ({ enabled: false, status: 'unavailable' })),
    getClientTaxRates: vi.fn(async (..._a: any[]) => [{ tax_rate_id: 't1' }]),
    getTaxRatesAsync: vi.fn(async () => [{ tax_rate_id: 't1' }]),
    getActiveTaxRegionsAsync: vi.fn(async () => []),
    getInvoiceTemplatesAsync: vi.fn(async () => []),
    getDefaultTemplateAsync: vi.fn(async () => null),
    getClientContractLineSettingsAsync: vi.fn(async (..._a: any[]) => null),
    getServicesAsync: vi.fn(async (..._a: any[]) => ({ services: [] })),
    getServiceTypesForSelectionAsync: vi.fn(async () => []),
    getResolvedCreditDrawdownPolicyAsync: ok('policy'),
    getPrepaidBalanceAlertSettingsAsync: vi.fn(async (..._a: any[]) => ({ permissionError: 'Permission denied' })),
    getPrepaidReplenishmentContractOverridesAsync: vi.fn(async (..._a: any[]) => []),
    getClientBillingCycleAnchorAsync: vi.fn(async (..._a: any[]) => {
      throw new Error('boom');
    }),
    permits: vi.fn(async () => true),
  };
});

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: 'u1', user_type: 'internal' }, { tenant: 't1' }, ...args),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: fns.permits }),
}));
vi.mock('../lib/billingHelpers', () => fns);
vi.mock('./clientBillingProfileActions', () => ({
  getTenantDefaultPaymentTerms: fns.getTenantDefaultPaymentTerms,
  getClientBillingProfiles: fns.getClientBillingProfiles,
  getClientBillingProfileCycles: fns.getClientBillingProfileCycles,
  getClientAutopaySettings: fns.getClientAutopaySettings,
}));
vi.mock('./clientTaxRateActions', () => ({ getClientTaxRates: fns.getClientTaxRates }));
vi.mock('./invoiceCopyRecipientActions', () => ({
  getInvoiceCopyRecipients: async () => ({ recipients: [], candidates: [] }),
}));

describe('getClientBillingSetupBundle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fns.permits.mockResolvedValue(true);
  });

  it('rejects out-of-scope clients without querying billing loaders', async () => {
    fns.permits.mockResolvedValue(false);
    const { getClientBillingSetupBundle } = await import('./clientBillingSetupBundleActions');

    await expect(getClientBillingSetupBundle('client-forbidden')).rejects.toThrow('Client not found');
    expect(fns.permits).toHaveBeenCalledWith('client', 'client-forbidden');
    expect(fns.getTenantDefaultPaymentTerms).not.toHaveBeenCalled();
    expect(fns.getClientBillingProfiles).not.toHaveBeenCalled();
    expect(fns.getClientTaxRates).not.toHaveBeenCalled();
  });

  it('returns every part and isolates failed or denied parts', async () => {
    const { getClientBillingSetupBundle } = await import('./clientBillingSetupBundleActions');
    const bundle = await getClientBillingSetupBundle('client-1');

    expect(bundle.tenantDefaultPaymentTerms).toEqual({ ok: true, data: 'net_30' });
    expect(bundle.clientTaxRates).toEqual({ ok: true, data: [{ tax_rate_id: 't1' }] });
    expect(bundle.billingProfileCycles).toEqual({ ok: true, data: [{ billingProfileId: 'p1' }] });
    // null is a valid successful value (no settings row)
    expect(bundle.contractLineSettings).toEqual({ ok: true, data: null });
    // a returned permission error and a thrown error become error markers
    expect(bundle.prepaidAlertSettings.ok).toBe(false);
    expect(bundle.billingCycleAnchor).toEqual({ ok: false, error: expect.any(String) });
    // other parts are unaffected by the failures
    expect(bundle.hourlyServices.ok).toBe(true);
    expect(bundle.serviceTypes.ok).toBe(true);
  });

  it('passes the client id and preloads unavailability for active profiles', async () => {
    const { getClientBillingSetupBundle } = await import('./clientBillingSetupBundleActions');
    const bundle = await getClientBillingSetupBundle('client-1');

    expect(fns.getClientBillingProfiles).toHaveBeenCalledWith('client-1', { includeInactive: true });
    expect(fns.getClientAutopaySettings).toHaveBeenCalledTimes(1);
    expect(bundle.autopayByProfileId).toEqual({ p1: { enabled: false, status: 'unavailable' } });
  });
});
