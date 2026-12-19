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
  };
});

import {
  applyProductCatalogPricingAction,
  createPricingPolicyAction,
  getProductMarketplaceOverviewAction,
  linkSupplierOfferToProductAction,
  recordManualSupplierCostAction,
  setOfferCostAuthorityPolicyAction,
} from '@ee/lib/actions/marketplace/marketplaceCatalogActions';
import {
  applyContractItemImpactAction,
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

  it('denies callers when marketplace-core feature flag is disabled', async () => {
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
});
