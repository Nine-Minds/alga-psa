import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

const mockHasPermission = vi.fn();
const mockScopePermits = vi.fn();
const mockFlagIsEnabled = vi.fn();
const mockCreateTenantKnex = vi.fn();
const mockTenantDb = vi.fn();
const mockResolveClientContractCurrency = vi.fn();
const mockGetContractItemBinding = vi.fn();
const mockUpdateContractItemBindingStatus = vi.fn();
const mockReconcileContractItemBindingForPeriod = vi.fn();
const mockPreviewContractItemPricingPublication = vi.fn();
const mockListContractItemBindings = vi.fn();
const mockDeactivatePricingPolicyAssignment = vi.fn();
const mockPreviewCatalogPricingPublication = vi.fn();
const mockApplyCatalogPricingPublication = vi.fn();

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: (user: { user_id: string; email: string; role: string }, ctx: { tenant: string }, ...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      fn(
        { user_id: '00000000-0000-4000-8000-000000000001', email: 'unpriv@msp.test', role: 'technician' },
        { tenant: 'tenant-test' },
        ...args
      ),
  hasPermission: (...args: unknown[]) => mockHasPermission(...args),
}));

vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: vi.fn(async () => ({
    permits: (...args: unknown[]) => mockScopePermits(...args),
  })),
}));

vi.mock('@alga-psa/core/server', () => ({
  featureFlags: {
    isEnabled: (...args: unknown[]) => mockFlagIsEnabled(...args),
  },
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: (...args: unknown[]) => mockCreateTenantKnex(...args),
    tenantDb: (...args: unknown[]) => mockTenantDb(...args),
  };
});

vi.mock('@alga-psa/shared/billingClients', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/shared/billingClients')>();
  return {
    ...actual,
    resolveClientContractCurrency: (...args: unknown[]) =>
      mockResolveClientContractCurrency(...args),
  };
});

vi.mock('@ee/lib/integrations/marketplace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ee/lib/integrations/marketplace')>();
  return {
    ...actual,
    getContractItemBinding: (...args: unknown[]) => mockGetContractItemBinding(...args),
    updateContractItemBindingStatus: (...args: unknown[]) =>
      mockUpdateContractItemBindingStatus(...args),
    reconcileContractItemBindingForPeriod: (...args: unknown[]) =>
      mockReconcileContractItemBindingForPeriod(...args),
    previewContractItemPricingPublication: (...args: unknown[]) =>
      mockPreviewContractItemPricingPublication(...args),
    listContractItemBindings: (...args: unknown[]) => mockListContractItemBindings(...args),
    deactivatePricingPolicyAssignment: (...args: unknown[]) =>
      mockDeactivatePricingPolicyAssignment(...args),
    previewCatalogPricingPublication: (...args: unknown[]) =>
      mockPreviewCatalogPricingPublication(...args),
    applyCatalogPricingPublication: (...args: unknown[]) =>
      mockApplyCatalogPricingPublication(...args),
  };
});

import {
  applyProductCatalogPricingAction,
  createPricingPolicyAction,
  deactivatePricingPolicyAssignmentAction,
  getProductMarketplaceOverviewAction,
  linkSupplierOfferToProductAction,
  previewProductCatalogPricingAction,
  recordManualSupplierCostAction,
  setOfferCostAuthorityPolicyAction,
} from '@ee/lib/actions/marketplace/marketplaceCatalogActions';
import {
  applyContractItemImpactAction,
  deactivateContractItemBindingAction,
  getClientMarketplaceAllocationsAction,
  getContractItemMarketplaceContextAction,
  previewContractItemImpactAction,
  saveContractItemBindingAction,
  saveContractItemPricingControlAction,
} from '@ee/lib/actions/marketplace/marketplaceClientAndContractActions';

describe('S17 EE server actions RBAC permission & feature-flag enforcement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFlagIsEnabled.mockResolvedValue(true);
    mockHasPermission.mockResolvedValue(false);
    mockScopePermits.mockResolvedValue(false);
    mockCreateTenantKnex.mockRejectedValue(new Error('DB must not be opened when unauthorized'));
  });

  it('denies callers when marketplace-subscriptions feature flag is disabled', async () => {
    mockFlagIsEnabled.mockResolvedValue(false);
    mockHasPermission.mockResolvedValue(true);

    const catRes = await getProductMarketplaceOverviewAction('00000000-0000-4000-8000-000000000010');
    expect(isActionMessageError(catRes)).toBe(true);
    expect(getErrorMessage(catRes)).toMatch(/not enabled/i);

    const clientRes = await getClientMarketplaceAllocationsAction('00000000-0000-4000-8000-000000000030');
    expect(isActionMessageError(clientRes)).toBe(true);
    expect(getErrorMessage(clientRes)).toMatch(/not enabled/i);
    expect(mockCreateTenantKnex).not.toHaveBeenCalled();
  });

  it('denies unauthorized callers across all S17 catalog & pricing policy actions without touching the DB', async () => {
    const readRes = await getProductMarketplaceOverviewAction('00000000-0000-4000-8000-000000000010');
    expect(isActionPermissionError(readRes)).toBe(true);
    expect(getErrorMessage(readRes)).toMatch(/permission denied/i);

    const linkRes = await linkSupplierOfferToProductAction({
      serviceId: '00000000-0000-4000-8000-000000000010',
      offerName: 'Unauthorized Offer',
    });
    expect(isActionPermissionError(linkRes)).toBe(true);
    expect(getErrorMessage(linkRes)).toMatch(/permission denied/i);

    const authRes = await setOfferCostAuthorityPolicyAction(
      '00000000-0000-4000-8000-000000000020',
      'csv_import'
    );
    expect(isActionPermissionError(authRes)).toBe(true);
    expect(getErrorMessage(authRes)).toMatch(/permission denied/i);

    const manualRes = await recordManualSupplierCostAction({
      supplierOfferId: '00000000-0000-4000-8000-000000000020',
      unitCost: '10.00',
      currencyCode: 'CAD',
      unit: 'seat',
      effectiveStart: '2026-07-01',
      attributionNote: 'Test',
    });
    expect(isActionPermissionError(manualRes)).toBe(true);
    expect(getErrorMessage(manualRes)).toMatch(/permission denied/i);

    const policyRes = await createPricingPolicyAction({
      displayName: 'Unauthorized Policy',
      pricingMode: 'markup',
      rateDecimal: '0.25',
    });
    expect(isActionPermissionError(policyRes)).toBe(true);
    expect(getErrorMessage(policyRes)).toMatch(/permission denied/i);

    const applyRes = await applyProductCatalogPricingAction({
      serviceId: '00000000-0000-4000-8000-000000000010',
      targetCurrencyCode: 'CAD',
      effectiveDate: '2026-08-01',
      expectedPreviewToken: 'tok',
    });
    expect(isActionPermissionError(applyRes)).toBe(true);
    expect(getErrorMessage(applyRes)).toMatch(/permission denied/i);
    expect(mockCreateTenantKnex).not.toHaveBeenCalled();
  });

  it('denies unauthorized callers across all S17 client-allocation & contract-binding actions without touching the DB', async () => {
    const clientRes = await getClientMarketplaceAllocationsAction('00000000-0000-4000-8000-000000000030');
    expect(isActionPermissionError(clientRes)).toBe(true);
    expect(getErrorMessage(clientRes)).toMatch(/permission denied/i);

    const ctxRes = await getContractItemMarketplaceContextAction({
      clientContractId: '00000000-0000-4000-8000-000000000040',
      contractLineId: '00000000-0000-4000-8000-000000000041',
      serviceId: '00000000-0000-4000-8000-000000000010',
    });
    expect(isActionPermissionError(ctxRes)).toBe(true);
    expect(getErrorMessage(ctxRes)).toMatch(/permission denied/i);

    const bindRes = await saveContractItemBindingAction({
      clientContractId: '00000000-0000-4000-8000-000000000040',
      contractLineId: '00000000-0000-4000-8000-000000000041',
      serviceId: '00000000-0000-4000-8000-000000000010',
      quantityAuthority: 'contracted',
      measure: 'purchased_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-07-01',
    });
    expect(isActionPermissionError(bindRes)).toBe(true);
    expect(getErrorMessage(bindRes)).toMatch(/permission denied/i);

    const priceCtrlRes = await saveContractItemPricingControlAction({
      clientContractId: '00000000-0000-4000-8000-000000000040',
      contractLineId: '00000000-0000-4000-8000-000000000041',
      serviceId: '00000000-0000-4000-8000-000000000010',
      mode: 'inherit_product',
    });
    expect(isActionPermissionError(priceCtrlRes)).toBe(true);
    expect(getErrorMessage(priceCtrlRes)).toMatch(/permission denied/i);

    const previewRes = await previewContractItemImpactAction({
      clientContractId: '00000000-0000-4000-8000-000000000040',
      contractLineId: '00000000-0000-4000-8000-000000000041',
      serviceId: '00000000-0000-4000-8000-000000000010',
    });
    expect(isActionPermissionError(previewRes)).toBe(true);
    expect(getErrorMessage(previewRes)).toMatch(/permission denied/i);

    const applyRes = await applyContractItemImpactAction({
      clientContractId: '00000000-0000-4000-8000-000000000040',
      contractLineId: '00000000-0000-4000-8000-000000000041',
      serviceId: '00000000-0000-4000-8000-000000000010',
    });
    expect(isActionPermissionError(applyRes)).toBe(true);
    expect(getErrorMessage(applyRes)).toMatch(/permission denied/i);
    expect(mockCreateTenantKnex).not.toHaveBeenCalled();
  });

  it('denies client-scoped user attempting to read another client allocations', async () => {
    mockHasPermission.mockResolvedValue(true);
    mockScopePermits.mockResolvedValue(false);
    mockCreateTenantKnex.mockResolvedValue({ knex: {} });

    const res = await getClientMarketplaceAllocationsAction('00000000-0000-4000-8000-000000000030');
    expect(isActionPermissionError(res)).toBe(true);
    expect(getErrorMessage(res)).toMatch(/outside your authorized scope/i);
  });

  it('rejects cross-contract bindingId in deactivateContractItemBindingAction without mutating', async () => {
    mockHasPermission.mockResolvedValue(true);
    mockScopePermits.mockResolvedValue(true);
    mockCreateTenantKnex.mockResolvedValue({ knex: {} });
    mockResolveClientContractCurrency.mockResolvedValue('CAD');
    mockTenantDb.mockReturnValue({
      table: () => ({
        where: () => ({
          first: vi.fn().mockResolvedValue({
            client_contract_id: 'cc-client-a',
            client_id: 'client-a',
            contract_id: 'contract-a',
            start_date: '2026-01-01',
            end_date: '2026-12-31',
          }),
        }),
      }),
    });
    mockGetContractItemBinding.mockResolvedValue({
      binding_id: 'binding-client-b',
      client_contract_id: 'cc-client-b',
      contract_line_id: 'line-b',
      service_id: 'svc-1',
    });

    const res = await deactivateContractItemBindingAction('cc-client-a', 'binding-client-b');
    expect(isActionPermissionError(res)).toBe(true);
    expect(getErrorMessage(res)).toMatch(/not found for this client contract/i);
    expect(mockUpdateContractItemBindingStatus).not.toHaveBeenCalled();
  });

  it('rejects cross-contract explicit bindingId in previewContractItemImpactAction without reconciling', async () => {
    mockHasPermission.mockResolvedValue(true);
    mockScopePermits.mockResolvedValue(true);
    mockCreateTenantKnex.mockResolvedValue({ knex: {} });
    mockResolveClientContractCurrency.mockResolvedValue('CAD');
    mockTenantDb.mockReturnValue({
      table: () => ({
        where: () => ({
          first: vi.fn().mockResolvedValue({
            client_contract_id: 'cc-client-a',
            client_id: 'client-a',
            contract_id: 'contract-a',
            start_date: '2026-01-01',
            end_date: null,
          }),
        }),
      }),
    });
    mockGetContractItemBinding.mockResolvedValue({
      binding_id: 'binding-client-b',
      client_contract_id: 'cc-client-b',
      contract_line_id: 'line-a',
      service_id: 'svc-1',
    });

    const res = await previewContractItemImpactAction({
      clientContractId: 'cc-client-a',
      contractLineId: 'line-a',
      serviceId: 'svc-1',
      bindingId: 'binding-client-b',
    });
    expect(isActionPermissionError(res)).toBe(true);
    expect(getErrorMessage(res)).toMatch(/does not belong/i);
    expect(mockReconcileContractItemBindingForPeriod).not.toHaveBeenCalled();
    expect(mockPreviewContractItemPricingPublication).not.toHaveBeenCalled();
  });

  it('passes renewalDate: null (never fabricated servicePeriodStart) when contract has no end_date', async () => {
    mockHasPermission.mockResolvedValue(true);
    mockScopePermits.mockResolvedValue(true);
    mockCreateTenantKnex.mockResolvedValue({ knex: {} });
    mockResolveClientContractCurrency.mockResolvedValue('CAD');
    mockTenantDb.mockReturnValue({
      table: () => ({
        where: () => ({
          first: vi.fn().mockResolvedValue({
            client_contract_id: 'cc-no-end',
            client_id: 'client-a',
            contract_id: 'contract-a',
            start_date: '2026-01-01',
            end_date: null,
          }),
        }),
      }),
    });
    mockListContractItemBindings.mockResolvedValue([]);
    mockPreviewContractItemPricingPublication.mockResolvedValue({
      status: 'review_required',
      previewToken: null,
      reviewIssues: [{ issueCode: 'billed_period_protected' }],
    });

    const res = await previewContractItemImpactAction({
      clientContractId: 'cc-no-end',
      contractLineId: 'line-a',
      serviceId: 'svc-1',
      servicePeriodStart: '2026-08-01',
      servicePeriodEnd: '2026-09-01',
    });

    expect(isActionPermissionError(res)).toBe(false);
    expect(isActionMessageError(res)).toBe(false);
    expect(mockPreviewContractItemPricingPublication).toHaveBeenCalledWith(
      expect.anything(),
      'tenant-test',
      expect.objectContaining({
        schedule: {
          servicePeriodBoundaries: ['2026-08-01'],
          earliestEligibleBoundary: '2026-08-01',
          renewalDate: null,
        },
      })
    );
  });

  it('rejects deactivatePricingPolicyAssignmentAction when lacking service:update or targeting a contract_item assignment', async () => {
    mockHasPermission.mockImplementation(
      async (_user: unknown, resource: string, action: string) =>
        resource === 'billing' && action === 'update'
    );
    const missingPermRes = await deactivatePricingPolicyAssignmentAction('assign-1');
    expect(isActionPermissionError(missingPermRes)).toBe(true);
    expect(mockCreateTenantKnex).not.toHaveBeenCalled();

    mockHasPermission.mockResolvedValue(true);
    mockCreateTenantKnex.mockResolvedValue({ knex: {} });
    mockTenantDb.mockReturnValue({
      table: () => ({
        where: () => ({
          first: vi.fn().mockResolvedValue({
            assignment_id: 'assign-contract-1',
            scope_kind: 'contract_item',
          }),
        }),
      }),
    });

    const wrongScopeRes = await deactivatePricingPolicyAssignmentAction('assign-contract-1');
    expect(isActionPermissionError(wrongScopeRes)).toBe(true);
    expect(getErrorMessage(wrongScopeRes)).toMatch(/client-scoped contract controls/i);
    expect(mockDeactivatePricingPolicyAssignment).not.toHaveBeenCalled();
  });

  it('narrows previewProductCatalogPricingAction and applyProductCatalogPricingAction impact rows through client scope', async () => {
    mockHasPermission.mockResolvedValue(true);
    mockCreateTenantKnex.mockResolvedValue({ knex: {} });
    mockScopePermits.mockImplementation(
      async (_resource: string, clientId: string) => clientId === 'client-allowed'
    );

    const sharedImpact = {
      effectiveDate: '2026-08-01',
      period: { start: '2026-08-01', end: '2026-09-01' },
      willChange: [
        { contractLineId: 'line-a', clientId: 'client-allowed', clientName: 'Allowed Co' },
        { contractLineId: 'line-b', clientId: 'client-denied', clientName: 'Secret Co' },
      ],
      custom: [{ contractLineId: 'line-c', clientId: 'client-denied', clientName: 'Secret Co' }],
      unreviewed: [{ contractLineId: 'line-d', clientId: 'client-allowed', clientName: 'Allowed Co' }],
      excluded: [],
      totalMonthlyDeltaByCurrency: { CAD: 2500 },
    };

    mockPreviewCatalogPricingPublication.mockResolvedValue({
      asOfIso: '2026-08-01T00:00:00.000Z',
      today: '2026-07-01',
      status: 'ready',
      evaluation: null,
      impact: sharedImpact,
      resolvedEffectiveDate: '2026-08-01',
      currencyCode: 'CAD',
      sellUnitRateMinorUnits: 1200,
      wouldUpdateDefaultRate: false,
      autoApplyEligible: false,
      previewToken: 'tok-1',
      publicationFingerprint: 'fp-1',
      existingPublication: null,
      latestPolicyVersionNumber: 1,
      inspection: null,
      issues: [],
    });

    mockApplyCatalogPricingPublication.mockResolvedValue({
      status: 'applied',
      alreadyApplied: false,
      reusedExisting: false,
      serviceId: 'svc-1',
      resolvedEffectiveDate: '2026-08-01',
      currencyCode: 'CAD',
      sellUnitRateMinorUnits: 1200,
      defaultRateUpdated: false,
      previewToken: 'tok-1',
      decision: null,
      publication: null,
      writtenPrices: [],
      servicePatch: {},
      impact: sharedImpact,
      issues: [],
    });

    const previewRes = await previewProductCatalogPricingAction({
      serviceId: 'svc-1',
      effectiveDate: '2026-08-01',
    });
    expect(isActionMessageError(previewRes)).toBe(false);
    if (!isActionMessageError(previewRes)) {
      expect(previewRes.impact?.willChange.map((r) => r.clientId)).toEqual(['client-allowed']);
      expect(previewRes.impact?.custom).toEqual([]);
      expect(previewRes.impact?.unreviewed.map((r) => r.clientId)).toEqual(['client-allowed']);
      expect(previewRes.impact?.totalMonthlyDeltaByCurrency).toEqual({});
    }

    const applyRes = await applyProductCatalogPricingAction({
      serviceId: 'svc-1',
      effectiveDate: '2026-08-01',
      expectedPreviewToken: 'tok-1',
    });
    expect(isActionMessageError(applyRes)).toBe(false);
    if (!isActionMessageError(applyRes)) {
      expect(applyRes.impact?.willChange.map((r) => r.clientId)).toEqual(['client-allowed']);
      expect(applyRes.impact?.custom).toEqual([]);
      expect(applyRes.impact?.totalMonthlyDeltaByCurrency).toEqual({});
    }
  });
});
