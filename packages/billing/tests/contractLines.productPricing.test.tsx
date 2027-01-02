// @vitest-environment jsdom

/**
 * Contract Lines shows the effective unit price of a recurring product member
 * (resolved through the shared recurring-member rate chain), labelled "catalog"
 * or "override", with its cost beside it for users who may see cost.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const actionMocks = vi.hoisted(() => ({
  applyContractLineServiceMembershipChanges: vi.fn(),
  checkContractHasInvoices: vi.fn(),
  deleteBucketOverlay: vi.fn(),
  listBucketPoolsForLine: vi.fn(),
  getActiveClientLocationsForBilling: vi.fn(),
  getContractLineEditVersion: vi.fn(),
  getContractLineServicesWithConfigurations: vi.fn(),
  getDetailedContractLines: vi.fn(),
  getServices: vi.fn(),
  effectiveDate: '2026-12-27',
  getServiceCatalogRatesForCurrency: vi.fn(),
  getServiceCatalogCostInfo: vi.fn(),
  getTemplateLineServicesWithConfigurations: vi.fn(),
  removeContractLine: vi.fn(),
  saveContractLineEdit: vi.fn(),
  updateConfiguration: vi.fn(),
  getConfigurationWithDetails: vi.fn(),
  updateContractLine: vi.fn(),
  updateContractLineAssociation: vi.fn(),
  upsertBucketConfiguration: vi.fn(),
}));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: true, loading: false, error: null }),
}));

vi.mock('@alga-psa/billing/actions/contractLineSemanticsActions', () => ({
  getNextContractServiceBoundary: vi.fn(async () => null),
}));

vi.mock('@alga-psa/billing/actions/contractLineUnitPricingActions', () => ({
  getEffectiveRecurringUnitPricing: vi.fn(async () => null),
  scheduleRecurringUnitPricingRevision: vi.fn(async () => null),
  listRecurringUnitPricingRevisions: vi.fn(async () => []),
  listRecurringUnitPricingRevisionHistory: vi.fn(async () => []),
  resolveRecurringUnitMidPeriod: vi.fn(async () => null),
}));
vi.mock('@alga-psa/billing/actions/invoiceGeneration', () => ({
  previewRecurringRevisionInvoiceImpact: vi.fn(async () => ({ success: false, error: 'not used' })),
}));

vi.mock('next-auth/react', async () => {
  const { createContext } = await import('react');
  return {
    SessionContext: createContext({
      status: 'authenticated',
      data: { user: { tenant: 'test-tenant', id: 'test-user' }, session_id: 'test-session' },
    }),
  };
});

vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  getServices: actionMocks.getServices,
  getProductCatalogRateRevision: async () => ({ tenant: 'test-tenant', userId: 'test-user', revision: '0', effectiveDate: actionMocks.effectiveDate, canViewCost: true }),
  getServiceCatalogRatesForCurrency: actionMocks.getServiceCatalogRatesForCurrency,
  getServiceCatalogCostInfo: actionMocks.getServiceCatalogCostInfo,
}));

vi.mock('@alga-psa/billing/actions/contractLineServiceActions', () => ({
  applyContractLineServiceMembershipChanges: actionMocks.applyContractLineServiceMembershipChanges,
  getContractLineServicesWithConfigurations: actionMocks.getContractLineServicesWithConfigurations,
  getTemplateLineServicesWithConfigurations: actionMocks.getTemplateLineServicesWithConfigurations,
}));

vi.mock('@alga-psa/billing/actions/contractLineSaveAction', () => ({
  getContractLineEditVersion: actionMocks.getContractLineEditVersion,
  saveContractLineEdit: actionMocks.saveContractLineEdit,
}));

vi.mock('@alga-psa/billing/actions/contractLineAction', () => ({
  updateContractLine: actionMocks.updateContractLine,
  // No billed history: the lines stay editable.
  hasContractLineProtectedHistory: vi.fn(async () => false),
}));

vi.mock('@alga-psa/billing/actions/contractLineMappingActions', () => ({
  getDetailedContractLines: actionMocks.getDetailedContractLines,
  removeContractLine: actionMocks.removeContractLine,
  updateContractLineAssociation: actionMocks.updateContractLineAssociation,
}));

vi.mock('@alga-psa/billing/actions/contractActions', () => ({
  checkContractHasInvoices: actionMocks.checkContractHasInvoices,
}));

vi.mock('@alga-psa/billing/actions/contractLineServiceConfigurationActions', () => ({
  updateConfiguration: actionMocks.updateConfiguration,
  getConfigurationWithDetails: actionMocks.getConfigurationWithDetails,
  upsertPlanServiceBucketConfigurationAction: actionMocks.upsertBucketConfiguration,
}));

vi.mock('@alga-psa/billing/actions/bucketOverlayActions', () => ({
  deleteBucketOverlay: actionMocks.deleteBucketOverlay,
}));

vi.mock('@alga-psa/billing/actions/bucketPoolActions', () => ({
  listBucketBusinessHoursSchedules: vi.fn(async () => []),
  listBucketPoolsForLine: actionMocks.listBucketPoolsForLine,
}));

vi.mock('@alga-psa/billing/actions/billingClientLocationActions', () => ({
  getActiveClientLocationsForBilling: actionMocks.getActiveClientLocationsForBilling,
}));

const translate = (_key: string, second?: string | Record<string, unknown>) => {
  const options = typeof second === 'object' && second ? second : {};
  let value = String((typeof second === 'string' ? second : options.defaultValue) ?? _key);
  for (const [name, replacement] of Object.entries(options)) {
    value = value.replace(`{{${name}}}`, String(replacement));
  }
  return value;
};

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: translate }),
  useOptionalI18n: () => ({ locale: 'en' }),
  useFormatters: () => ({
    formatCurrency: (value: number, currency: string) => `${currency} ${value.toFixed(2)}`,
    formatDate: (value: string) => value,
  }),
}));

vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({
    money: (minorUnits: number, currency: string) => `${currency} ${(minorUnits / 100).toFixed(2)}`,
  }),
}));

vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useFormatBillingFrequency: () => (value: string) => value,
  useFormatContractLineType: () => (value: string) => value,
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  getErrorMessage: () => 'action error',
  isActionMessageError: () => false,
  isActionPermissionError: () => false,
}));

vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core')>()),
  getCurrencySymbol: () => '$',
}));


vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: {
    isOpen: boolean; children: React.ReactNode; footer: React.ReactNode;
  }) => isOpen ? <div role="dialog">{children}{footer}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _variant, size: _size, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, ...props }: any) => <label {...props}>{children}</label>,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/LoadingIndicator', () => ({
  default: ({ text }: { text?: React.ReactNode }) => <div>{text}</div>,
}));

// Rendered as a real checkbox so the suite can toggle the bucket switch.
vi.mock('@alga-psa/ui/components/SwitchWithLabel', () => ({
  SwitchWithLabel: ({ label, checked, onCheckedChange }: any) => (
    <label>
      <input
        type="checkbox"
        aria-label={label}
        checked={checked}
        onChange={(event) => onCheckedChange(event.target.checked)}
      />
      {label}
    </label>
  ),
}));

vi.mock('@alga-psa/ui/components/Table', () => ({
  Table: ({ children }: { children: React.ReactNode }) => <table>{children}</table>,
  TableHeader: ({ children }: { children: React.ReactNode }) => <thead>{children}</thead>,
  TableBody: ({ children }: { children: React.ReactNode }) => <tbody>{children}</tbody>,
  TableRow: ({ children, ...props }: React.HTMLAttributes<HTMLTableRowElement>) => <tr {...props}>{children}</tr>,
  TableHead: ({ children }: { children?: React.ReactNode }) => <th>{children}</th>,
  TableCell: ({ children }: { children: React.ReactNode }) => <td>{children}</td>,
}));

vi.mock('../src/components/billing-dashboard/contracts/AddContractLinesDialog', () => ({
  AddContractLinesDialog: () => null,
}));

vi.mock('../src/components/billing-dashboard/contracts/CreateCustomContractLineDialog', () => ({
  CreateCustomContractLineDialog: () => null,
}));

vi.mock('../src/components/billing-dashboard/contracts/BucketOverlayFields', () => ({
  BucketOverlayFields: () => null,
}));

vi.mock('../src/components/billing-dashboard/contracts/BucketPoolEditor', () => ({
  BucketPoolEditor: () => null,
}));

// Stands in for the scheduling panel with just its `onScheduled` contract. The
// message is local state, so it only survives while the panel stays mounted.
vi.mock('../src/components/billing-dashboard/contracts/RecurringUnitSchedulePanel', async () => {
  const { useState } = await import('react');
  return {
    RecurringUnitSchedulePanel: ({ configId, onScheduled }: { configId: string; onScheduled?: () => void }) => {
      const [scheduled, setScheduled] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => { setScheduled(true); onScheduled?.(); }}>
            {`Schedule ${configId}`}
          </button>
          {scheduled && <p>{`Scheduled ${configId}`}</p>}
        </div>
      );
    },
  };
});

import ContractLines from '../src/components/billing-dashboard/contracts/ContractLines';
import { getNextContractServiceBoundary } from '@alga-psa/billing/actions/contractLineSemanticsActions';

import { selectEffectiveCatalogRate } from '../src/lib/catalog/effectiveCatalogRate';
import { resetProductCatalogRatesCache } from '../src/hooks/useProductCatalogRates';

const productMember = (
  serviceId: string,
  name: string,
  configId: string,
  customRate: number | null,
  extra: { baseRate?: number | null; serviceLineCustomRate?: number | null } = {},
) => ({
  service: {
    service_id: serviceId,
    service_name: name,
    service_type_name: 'Hardware',
    billing_method: 'per_unit',
    item_kind: 'product',
    is_active: true,
  },
  configuration: {
    config_id: configId,
    contract_line_id: 'line-1',
    service_id: serviceId,
    configuration_type: 'Fixed',
    custom_rate: customRate,
    quantity: 3,
  },
  typeConfig: { pricing_basis: 'unit', base_rate: extra.baseRate ?? null },
  bucketConfig: null,
  service_line_custom_rate: extra.serviceLineCustomRate ?? null,
});

const renderContractLines = () => render(
  <ContractLines
    contract={{
      contract_id: 'contract-1',
      contract_name: 'Managed Services',
      currency_code: 'AUD',
      is_template: false,
    } as any}
  />
);

describe('Contract Lines recurring product pricing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.effectiveDate = '2026-12-27';
    resetProductCatalogRatesCache();
    actionMocks.checkContractHasInvoices.mockResolvedValue(false);
    actionMocks.getActiveClientLocationsForBilling.mockResolvedValue([]);
    actionMocks.getContractLineEditVersion.mockResolvedValue('v1');
    actionMocks.saveContractLineEdit.mockResolvedValue({
      status: 'saved',
      line: { contract_line_id: 'line-1' },
      version: 'v2',
      rematerialized: false,
    });
    actionMocks.getTemplateLineServicesWithConfigurations.mockResolvedValue([]);
    actionMocks.listBucketPoolsForLine.mockResolvedValue([]);
    actionMocks.getServices.mockResolvedValue({ services: [], totalCount: 0 });
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      tenant: 'tenant-1',
      contract_id: 'contract-1',
      contract_line_id: 'line-1',
      display_order: 1,
      created_at: new Date(),
      contract_line_name: 'Hardware line',
      billing_frequency: 'monthly',
      billing_timing: 'advance',
      cadence_owner: 'client',
      contract_line_type: 'Fixed',
      default_rate: null,
      location_id: null,
    }]);
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
      productMember('svc-catalog', 'Catalog laptop', 'config-catalog', null),
      productMember('svc-override', 'Overridden laptop', 'config-override', 4500),
    ]);
    actionMocks.getServiceCatalogRatesForCurrency.mockResolvedValue({ 'svc-catalog': 12000, 'svc-override': 12000 });
    actionMocks.getServiceCatalogCostInfo.mockResolvedValue({
      canViewCost: true,
      items: {
        'svc-catalog': { default_rate: 9900, cost: 8000, cost_currency: 'AUD' },
        'svc-override': { default_rate: 9900, cost: 3000, cost_currency: 'NZD' },
      },
    });
  });

  const expand = async () => {
    renderContractLines();
    fireEvent.click(await screen.findByLabelText('Expand contract line'));
  };

  it('shows the catalog unit price, the catalog label and the cost for a catalog-priced member', async () => {
    await expand();

    expect((await screen.findByTestId('recurring-product-price-config-catalog')).textContent).toBe('AUD 120.00');
    const price = screen.getByTestId('recurring-product-price-config-catalog').parentElement!;
    expect(price.textContent).toContain('(catalog)');
    expect(price.textContent).not.toContain('N/A');
    expect(screen.getByTestId('recurring-product-cost-config-catalog').textContent)
      .toBe('Cost: AUD 80.00 · Margin: AUD 40.00 per unit');
  });

  it('shows the override price and label for an overridden member, with the cost currency labelled and no margin', async () => {
    await expand();

    expect((await screen.findByTestId('recurring-product-price-config-override')).textContent).toBe('AUD 45.00');
    expect(screen.getByTestId('recurring-product-price-config-override').parentElement!.textContent)
      .toContain('(override)');
    // Cost is tracked in another currency: labelled, never converted, no margin. The override
    // prices the member before the catalog lookup lands, so wait for the cost to arrive.
    expect((await screen.findByTestId('recurring-product-cost-config-override')).textContent)
      .toBe('Cost in NZD: NZD 30.00');
  });

  it('hides cost for a user without the cost-visibility permission', async () => {
    actionMocks.getServiceCatalogCostInfo.mockResolvedValue({
      canViewCost: false,
      items: {
        'svc-catalog': { default_rate: 9900, cost: null, cost_currency: null },
        'svc-override': { default_rate: 9900, cost: null, cost_currency: null },
      },
    });
    await expand();

    expect(await screen.findByTestId('recurring-product-price-config-catalog')).not.toBeNull();
    expect(screen.queryByTestId('recurring-product-cost-config-catalog')).toBeNull();
    expect(screen.queryByTestId('recurring-product-cost-config-override')).toBeNull();
    expect(screen.queryByText(/Cost/)).toBeNull();
  });

  it('prices like the invoice engine: a fixed-config base_rate is not an override, a service-line rate is', async () => {
    // A quote-converted member carries a real base_rate; the engine ignores it for products.
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
      productMember('svc-catalog', 'Quoted laptop', 'config-quoted', null, { baseRate: 7777 }),
      productMember('svc-override', 'Legacy laptop', 'config-legacy', null, { serviceLineCustomRate: 5000 }),
    ]);
    await expand();

    const quoted = await screen.findByTestId('recurring-product-price-config-quoted');
    expect(quoted.textContent).toBe('AUD 120.00');
    expect(quoted.parentElement!.textContent).toContain('(catalog)');
    const legacy = screen.getByTestId('recurring-product-price-config-legacy');
    expect(legacy.textContent).toBe('AUD 50.00');
    expect(legacy.parentElement!.textContent).toContain('(override)');
  });

  it('shows missing-price guidance for a member whose only catalog source is legacy zero', async () => {
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
      productMember('svc-unpriced', 'Unpriced laptop', 'config-unpriced', null, { baseRate: 7777 }),
    ]);
    actionMocks.getServiceCatalogRatesForCurrency.mockResolvedValue({
      'svc-unpriced': selectEffectiveCatalogRate({
        serviceId: 'svc-unpriced',
        priceRows: [],
        currencyCode: 'AUD',
        tenantCurrency: 'AUD',
        defaultRate: '0',
        createdByPriceBook: false,
        today: '2026-12-27',
      }),
    });
    actionMocks.getServiceCatalogCostInfo.mockResolvedValue({
      canViewCost: true,
      items: { 'svc-unpriced': { default_rate: 0, cost: null, cost_currency: null } },
    });
    await expand();

    expect((await screen.findByTestId('recurring-product-missing-price-config-unpriced')).textContent)
      .toBe('No AUD price in the catalog. Enter a unit price.');
    expect(screen.queryByText(/77\.77/)).toBeNull();
  });

  it('checks for UTC rollover when reopening an expanded line and retains its override', async () => {
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
      productMember('svc-catalog', 'Catalog laptop', 'config-catalog', null),
      productMember('svc-override', 'Overridden laptop', 'config-override', 4500),
    ]);
    await expand();
    expect((await screen.findByTestId('recurring-product-price-config-catalog')).textContent).toBe('AUD 120.00');
    fireEvent.click(screen.getByLabelText('Collapse contract line'));

    actionMocks.effectiveDate = '2026-12-28';
    actionMocks.getServiceCatalogRatesForCurrency.mockResolvedValue({ 'svc-catalog': 15000, 'svc-override': 25000 });
    fireEvent.click(screen.getByLabelText('Expand contract line'));
    await waitFor(() => expect(screen.getByTestId('recurring-product-price-config-catalog').textContent).toBe('AUD 150.00'));
    expect(screen.getByTestId('recurring-product-price-config-override').textContent).toBe('AUD 45.00');
  });

  it.each([
    { name: 'no price', defaultRate: null, prices: [], expected: null },
    { name: 'legacy numeric zero', defaultRate: 0, prices: [], expected: null },
    { name: 'legacy string zero', defaultRate: '0', prices: [], expected: null },
    { name: 'foreign price', defaultRate: null, prices: [{ currency_code: 'USD', rate: 9500 }], expected: null },
    { name: 'ineligible untagged default', defaultRate: 9500, prices: [], expected: null },
    { name: 'published price', defaultRate: 9500, prices: [{ currency_code: 'AUD', rate: 12000 }], expected: 12000 },
    { name: 'published zero', defaultRate: 9500, prices: [{ currency_code: 'AUD', rate: 0 }], expected: 0 },
  ])('stages $name from Add item without writing a catalog override', async ({ defaultRate, prices, expected }) => {
    const serviceId = 'svc-add';
    const configId = 'draft-service-config:svc-add';
    const product = { ...productMember(serviceId, 'New hardware', configId, null).service,
      unit_of_measure: 'item', default_rate: defaultRate, prices };
    const catalogRate = selectEffectiveCatalogRate({
      serviceId,
      priceRows: prices.map((row) => ({ ...row, service_id: serviceId, effective_date: '2026-12-26', display_order: 0 })),
      currencyCode: 'AUD',
      tenantCurrency: 'USD',
      defaultRate,
      createdByPriceBook: false,
      today: '2026-12-27',
    });
    expect(catalogRate).toBe(expected);
    actionMocks.getServices.mockResolvedValue({ services: [product] });
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([]);
    actionMocks.getServiceCatalogRatesForCurrency.mockResolvedValue({ [serviceId]: catalogRate });

    renderContractLines();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add item' }));
    const dialog = within(await screen.findByRole('dialog'));
    const item = await dialog.findByText('New hardware');
    const missing = 'No AUD price in the catalog. Enter a unit price.';
    const price = expected === null ? missing : `AUD ${(expected / 100).toFixed(2)}`;
    await within(item.closest('tr')!).findByText(price);
    fireEvent.click(item);
    fireEvent.click(dialog.getByRole('button', { name: 'Add selected services' }));

    const rateInput = await screen.findByLabelText(expected === null ? 'Unit rate' : 'Override unit price (optional)') as HTMLInputElement;
    expect(rateInput.value).toBe('');
    expect(rateInput.required).toBe(expected === null);
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'common:actions.save' });
    let submittedRate: number | null = null;
    let quantity = 1;
    if (expected === null) {
      expect(screen.getByTestId(`recurring-product-edit-missing-price-${configId}`).textContent).toBe(missing);
      expect(save.disabled).toBe(true);
      fireEvent.click(save);
      expect(actionMocks.saveContractLineEdit).not.toHaveBeenCalled();
      const manualRate = defaultRate === '0' ? '45' : '0';
      submittedRate = Number(manualRate) * 100;
      fireEvent.change(rateInput, { target: { value: manualRate } });
      quantity = 3;
      fireEvent.change(document.getElementById(`quantity-${configId}`)!, { target: { value: '3' } });
      actionMocks.effectiveDate = '2026-12-28';
      actionMocks.getServiceCatalogRatesForCurrency.mockResolvedValue({ [serviceId]: 13000 });
      await act(async () => window.dispatchEvent(new Event('focus')));
      expect(screen.getByTestId(`recurring-product-edit-catalog-price-${configId}`).textContent).toContain('AUD 130.00');
      expect(Number(rateInput.value)).toBe(Number(manualRate));
    } else {
      expect(screen.getByTestId(`recurring-product-edit-catalog-price-${configId}`).textContent)
        .toBe(`Catalog price in AUD: ${price}`);
    }
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledWith('line-1', expect.objectContaining({
      added_service_ids: [serviceId],
      members: [expect.objectContaining({
        service_id: serviceId, configuration_type: 'Fixed', quantity, custom_rate: submittedRate, base_rate: submittedRate,
      })],
    })));
  });

  describe('seat-priced service rate', () => {
    const seatService = (
      baseRate: number | null,
      catalogUnitRate?: { rate_cents: number | null; currency_code: string; as_of: string },
    ) => ({
      ...productMember('svc-seat', 'Managed seat', 'config-seat', null, { baseRate }),
      service: { service_id: 'svc-seat', service_name: 'Managed seat', billing_method: 'per_unit', item_kind: 'service' },
      ...(catalogUnitRate ? { catalog_unit_rate: catalogUnitRate } : {}),
    });
    // The currency differs from the contract's to prove the returned one is used.
    const catalogRate = (rate_cents: number | null) => ({ rate_cents, currency_code: 'EUR', as_of: '2027-01-15' });
    const show = async (member: ReturnType<typeof seatService>) => {
      actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([member]);
      await expand();
      await screen.findByText('Managed seat');
    };

    it('shows the catalog price with the catalog label', async () => {
      await show(seatService(null, catalogRate(2500)));

      const price = screen.getByTestId('catalog-unit-rate-config-seat');
      expect(price.textContent).toBe('EUR 25.00');
      expect(price.parentElement!.textContent).toBe('EUR 25.00 (catalog)');
    });

    it('shows a zero catalog price as zero', async () => {
      await show(seatService(null, catalogRate(0)));

      expect(screen.getByTestId('catalog-unit-rate-config-seat').textContent).toBe('EUR 0.00');
      expect(screen.queryByTestId('catalog-unit-rate-missing-config-seat')).toBeNull();
    });

    it('says there is no catalog price instead of showing an amount', async () => {
      await show(seatService(null, catalogRate(null)));

      expect(screen.getByTestId('catalog-unit-rate-missing-config-seat').textContent)
        .toBe('No EUR catalog price on 2027-01-15');
      expect(screen.queryByTestId('catalog-unit-rate-config-seat')).toBeNull();
      expect(screen.queryByText('N/A')).toBeNull();
    });

    it('shows a typed rate as before, without the catalog label', async () => {
      await show(seatService(4200));

      expect(screen.getByText('AUD 42.00')).not.toBeNull();
      expect(screen.queryByText(/\(catalog\)/)).toBeNull();
    });

    it('edits with an empty rate and saves it untouched without the catalog price', async () => {
      await show(seatService(null, catalogRate(2500)));

      fireEvent.click(screen.getByRole('button', { name: /^edit$/i }));
      const input = await waitFor(() => {
        const element = document.getElementById('rate-config-seat') as HTMLInputElement | null;
        expect(element).not.toBeNull();
        return element!;
      });
      expect(input.value).toBe('');

      fireEvent.click(screen.getByRole('button', { name: /save/i }));
      await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalled());
      const [, draft] = actionMocks.saveContractLineEdit.mock.calls[0];
      expect(draft.members).toHaveLength(1);
      expect(draft.members[0].base_rate).toBeNull();
      expect(JSON.stringify(draft)).not.toContain('2500');
    });
  });

  describe('edit mode recurring product rate handling', () => {
    const setupStatefulMembers = (initialMembers: Array<ReturnType<typeof productMember>>) => {
      let currentMembers = initialMembers.map((m) => ({
        ...m,
        configuration: { ...m.configuration },
        typeConfig: { ...m.typeConfig },
      }));

      actionMocks.getContractLineServicesWithConfigurations.mockImplementation(async () =>
        currentMembers.map((m) => ({
          ...m,
          configuration: { ...m.configuration },
          typeConfig: { ...m.typeConfig },
        })),
      );

      actionMocks.saveContractLineEdit.mockImplementation(async (_lineId, draft) => {
        currentMembers = currentMembers.map((member) => {
          const edited = draft.members.find((m: any) => m.config_id === member.configuration.config_id);
          if (!edited) return member;
          return {
            ...member,
            configuration: {
              ...member.configuration,
              quantity: edited.quantity ?? member.configuration.quantity,
              custom_rate: edited.custom_rate !== undefined ? edited.custom_rate : member.configuration.custom_rate,
            },
            typeConfig: {
              ...member.typeConfig,
              base_rate: edited.base_rate !== undefined ? edited.base_rate : member.typeConfig.base_rate,
            },
          };
        });
        return {
          status: 'saved',
          line: { contract_line_id: 'line-1' },
          version: 'v2',
          rematerialized: false,
        };
      });
    };

    const openEdit = async () => {
      renderContractLines();
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    };

    it('opens Edit on a catalog-priced product with an empty rate input and visible contract-currency catalog price', async () => {
      setupStatefulMembers([
        productMember('svc-catalog', 'Catalog laptop', 'config-catalog', null),
        productMember('svc-override', 'Overridden laptop', 'config-override', 4500),
      ]);

      await openEdit();

      const catalogRateInput = await waitFor(() => {
        const el = document.getElementById('rate-config-catalog') as HTMLInputElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      expect(catalogRateInput.value).toBe('');
      expect(catalogRateInput.value).not.toBe('0.00');
      expect((await screen.findByTestId('recurring-product-edit-catalog-price-config-catalog')).textContent)
        .toBe('Catalog price in AUD: AUD 120.00');
      expect(catalogRateInput.placeholder).toBe('120.00');

      const overrideRateInput = document.getElementById('rate-config-override') as HTMLInputElement;
      expect(overrideRateInput.value).toBe('45.00');
    });

    it('ignores a legacy fixed-config base_rate in Edit mode when a catalog-priced product has no override', async () => {
      setupStatefulMembers([
        productMember('svc-catalog', 'Quoted laptop', 'config-quoted', null, { baseRate: 7777 }),
      ]);

      await openEdit();

      const rateInput = await waitFor(() => {
        const el = document.getElementById('rate-config-quoted') as HTMLInputElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      expect(rateInput.value).toBe('');
      expect((await screen.findByTestId('recurring-product-edit-catalog-price-config-quoted')).textContent)
        .toBe('Catalog price in AUD: AUD 120.00');
    });

    it('saves without changes with null rate (not 0) so the product stays catalog-priced', async () => {
      setupStatefulMembers([
        productMember('svc-catalog', 'Catalog laptop', 'config-catalog', null),
      ]);

      await openEdit();
      await waitFor(() => expect(document.getElementById('rate-config-catalog')).not.toBeNull());

      fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

      await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledTimes(1));
      const submittedMember = actionMocks.saveContractLineEdit.mock.calls[0][1].members.find(
        (m: any) => m.config_id === 'config-catalog',
      );
      expect(submittedMember.base_rate).toBeNull();
      expect(submittedMember.custom_rate).toBeNull();

      const price = await screen.findByTestId('recurring-product-price-config-catalog');
      expect(price.textContent).toBe('AUD 120.00');
      expect(price.parentElement!.textContent).toContain('(catalog)');
    });

    it('saves a newly entered override (45.00 -> 4500) and displays it as an override in view mode', async () => {
      setupStatefulMembers([
        productMember('svc-catalog', 'Catalog laptop', 'config-catalog', null),
      ]);

      await openEdit();
      const rateInput = await waitFor(() => {
        const el = document.getElementById('rate-config-catalog') as HTMLInputElement | null;
        expect(el).not.toBeNull();
        return el!;
      });

      fireEvent.change(rateInput, { target: { value: '45.00' } });
      expect(rateInput.value).toBe('45.00');
      fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

      await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledTimes(1));
      const submittedMember = actionMocks.saveContractLineEdit.mock.calls[0][1].members.find(
        (m: any) => m.config_id === 'config-catalog',
      );
      expect(submittedMember.base_rate).toBe(4500);
      expect(submittedMember.custom_rate).toBe(4500);

      const price = await screen.findByTestId('recurring-product-price-config-catalog');
      expect(price.textContent).toBe('AUD 45.00');
      expect(price.parentElement!.textContent).toContain('(override)');
    });

    it('saves an explicit 0.00 entry as 0 (not null) and displays the 0.00 override in view mode', async () => {
      setupStatefulMembers([
        productMember('svc-catalog', 'Catalog laptop', 'config-catalog', null),
      ]);

      await openEdit();
      const rateInput = await waitFor(() => {
        const el = document.getElementById('rate-config-catalog') as HTMLInputElement | null;
        expect(el).not.toBeNull();
        return el!;
      });

      fireEvent.change(rateInput, { target: { value: '0.00' } });
      expect(rateInput.value).toBe('0.00');
      fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

      await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledTimes(1));
      const submittedMember = actionMocks.saveContractLineEdit.mock.calls[0][1].members.find(
        (m: any) => m.config_id === 'config-catalog',
      );
      expect(submittedMember.base_rate).toBe(0);
      expect(submittedMember.custom_rate).toBe(0);

      const price = await screen.findByTestId('recurring-product-price-config-catalog');
      expect(price.textContent).toBe('AUD 0.00');
      expect(price.parentElement!.textContent).toContain('(override)');
    });

    it('clears an existing override to empty and saves null so the product reverts to catalog pricing', async () => {
      setupStatefulMembers([
        productMember('svc-override', 'Overridden laptop', 'config-override', 4500, { baseRate: 4500 }),
      ]);

      await openEdit();
      const rateInput = await waitFor(() => {
        const el = document.getElementById('rate-config-override') as HTMLInputElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      expect(rateInput.value).toBe('45.00');

      fireEvent.change(rateInput, { target: { value: '' } });
      expect(rateInput.value).toBe('');
      fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

      await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledTimes(1));
      const submittedMember = actionMocks.saveContractLineEdit.mock.calls[0][1].members.find(
        (m: any) => m.config_id === 'config-override',
      );
      expect(submittedMember.base_rate).toBeNull();
      expect(submittedMember.custom_rate).toBeNull();

      const price = await screen.findByTestId('recurring-product-price-config-override');
      expect(price.textContent).toBe('AUD 120.00');
      expect(price.parentElement!.textContent).toContain('(catalog)');
    });

    it('an emptied quantity stays empty while typing and leaves the saved quantity alone', async () => {
      setupStatefulMembers([
        productMember('svc-override', 'Overridden laptop', 'config-override', 4500, { baseRate: 4500 }),
      ]);
      await openEdit();
      const quantity = await waitFor(() => {
        const el = document.getElementById('quantity-config-override') as HTMLInputElement | null;
        expect(el).not.toBeNull();
        return el!;
      });

      fireEvent.change(quantity, { target: { value: '' } });
      expect(quantity.value).toBe('');
      fireEvent.change(quantity, { target: { value: '7' } });
      fireEvent.change(quantity, { target: { value: '' } });
      fireEvent.blur(quantity);
      expect(quantity.value).toBe('');
      fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

      await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledTimes(1));
      expect(actionMocks.saveContractLineEdit.mock.calls[0][1].members[0].quantity).toBeUndefined();
    });

    it('requires a unit price in Edit mode for an unresolved parts-priced kit', async () => {
      setupStatefulMembers([
        productMember('svc-unpriced', 'Parts-priced kit', 'config-unpriced', null),
      ]);
      actionMocks.getServiceCatalogRatesForCurrency.mockResolvedValue({ 'svc-unpriced': null });
      actionMocks.getServiceCatalogCostInfo.mockResolvedValue({
        canViewCost: true,
        items: { 'svc-unpriced': { default_rate: null, cost: null, cost_currency: null } },
      });

      await openEdit();

      const rateInput = await waitFor(() => {
        const el = document.getElementById('rate-config-unpriced') as HTMLInputElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      expect(rateInput.value).toBe('');
      expect(rateInput.required).toBe(true);
      expect((await screen.findByTestId('recurring-product-edit-missing-price-config-unpriced')).textContent)
        .toBe('No AUD price in the catalog. Enter a unit price.');
    });

    it('preserves partial typing in controlled state and formats on blur', async () => {
      setupStatefulMembers([
        productMember('svc-catalog', 'Catalog laptop', 'config-catalog', null),
      ]);

      await openEdit();
      const rateInput = await waitFor(() => {
        const el = document.getElementById('rate-config-catalog') as HTMLInputElement | null;
        expect(el).not.toBeNull();
        return el!;
      });

      fireEvent.change(rateInput, { target: { value: '45' } });
      expect(rateInput.value).toBe('45');
      fireEvent.blur(rateInput);
      expect(rateInput.value).toBe('45.00');

      fireEvent.change(rateInput, { target: { value: '0' } });
      expect(rateInput.value).toBe('0');
      fireEvent.blur(rateInput);
      expect(rateInput.value).toBe('0.00');

      fireEvent.change(rateInput, { target: { value: '' } });
      expect(rateInput.value).toBe('');
      fireEvent.blur(rateInput);
      expect(rateInput.value).toBe('');
    });

    it('initializes from effective boundary price_policy for catalog and override revisions', async () => {
      const catalogRevised = productMember('svc-catalog', 'Catalog laptop', 'config-catalog', 4500);
      const overrideRevised = productMember('svc-override', 'Overridden laptop', 'config-override', null);
      setupStatefulMembers([catalogRevised, overrideRevised]);
      vi.mocked(getNextContractServiceBoundary).mockResolvedValueOnce('2026-10-01');
      actionMocks.getConfigurationWithDetails.mockImplementation(async (configId: string) => {
        if (configId === 'config-catalog') {
          return {
            baseConfig: { ...catalogRevised.configuration },
            typeConfig: { pricing_basis: 'unit', base_rate: null, price_policy: 'catalog' },
          };
        }
        return {
          baseConfig: { ...overrideRevised.configuration },
          typeConfig: { pricing_basis: 'unit', base_rate: 6250, price_policy: 'override' },
        };
      });

      await openEdit();

      const catalogRateInput = await waitFor(() => {
        const el = document.getElementById('rate-config-catalog') as HTMLInputElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      const overrideRateInput = document.getElementById('rate-config-override') as HTMLInputElement;

      expect(catalogRateInput.value).toBe('');
      expect(overrideRateInput.value).toBe('62.50');
    });
  });
});

describe('Contract Lines unit rate typing and saved unit pricing', () => {
  const unitService = (baseRate: number | null, pricePolicy?: 'override' | 'catalog') => ({
    service: {
      service_id: 'svc-unit',
      service_name: 'Managed seat',
      billing_method: 'fixed',
      item_kind: 'service',
      is_active: true,
    },
    configuration: {
      config_id: 'config-unit',
      contract_line_id: 'line-1',
      service_id: 'svc-unit',
      configuration_type: 'Fixed',
      custom_rate: null,
      quantity: 3,
    },
    typeConfig: { pricing_basis: 'unit', base_rate: baseRate, price_policy: pricePolicy },
    bucketConfig: null,
  });

  const rateInput = () => waitFor(() => {
    const el = document.getElementById('rate-config-unit') as HTMLInputElement | null;
    expect(el).not.toBeNull();
    return el!;
  });

  const openEdit = async () => {
    renderContractLines();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    return rateInput();
  };

  const savedMember = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledTimes(1));
    return actionMocks.saveContractLineEdit.mock.calls[0][1].members[0];
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetProductCatalogRatesCache();
    actionMocks.getActiveClientLocationsForBilling.mockResolvedValue([]);
    actionMocks.getContractLineEditVersion.mockResolvedValue('v1');
    actionMocks.saveContractLineEdit.mockResolvedValue({ status: 'saved', line: { contract_line_id: 'line-1' }, version: 'v2', rematerialized: false });
    actionMocks.listBucketPoolsForLine.mockResolvedValue([]);
    actionMocks.getServices.mockResolvedValue({ services: [], totalCount: 0 });
    actionMocks.getServiceCatalogRatesForCurrency.mockResolvedValue({});
    actionMocks.getServiceCatalogCostInfo.mockResolvedValue({ canViewCost: false, items: {} });
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      tenant: 'tenant-1', contract_id: 'contract-1', contract_line_id: 'line-1', display_order: 1,
      created_at: new Date(), contract_line_name: 'Seats', billing_frequency: 'monthly', billing_timing: 'advance',
      cadence_owner: 'client', contract_line_type: 'Fixed', default_rate: null, location_id: null,
    }]);
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([unitService(100)]);
  });

  it('keeps the typed text for whole and decimal rates and formats on blur', async () => {
    const input = await openEdit();
    expect(input.value).toBe('1.00');

    fireEvent.change(input, { target: { value: '7' } });
    expect(input.value).toBe('7');
    fireEvent.change(input, { target: { value: '75' } });
    expect(input.value).toBe('75');
    fireEvent.change(input, { target: { value: '75.5' } });
    expect(input.value).toBe('75.5');

    fireEvent.blur(input);
    expect(input.value).toBe('75.50');
  });

  it('can be backspaced to empty, which submits no rate', async () => {
    const input = await openEdit();
    for (const value of ['1.0', '1', '']) {
      fireEvent.change(input, { target: { value } });
      expect(input.value).toBe(value);
    }
    fireEvent.blur(input);
    expect(input.value).toBe('');
    expect((await savedMember()).base_rate).toBeUndefined();
  });

  it('saves the typed rate without a blur first', async () => {
    const input = await openEdit();
    fireEvent.change(input, { target: { value: '75' } });
    expect((await savedMember()).base_rate).toBe(7500);
  });

  it('does not let cancelled text hide the reloaded value', async () => {
    const input = await openEdit();
    fireEvent.change(input, { target: { value: '75' } });
    fireEvent.click(document.getElementById('cancel-line-line-1')!);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect((await rateInput()).value).toBe('1.00');
  });

  it('reads view-mode pricing as of the later of today and the contract start', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const future = `${new Date().getUTCFullYear() + 2}-01-01`;
    for (const [startDate, expected] of [[future, future], ['2020-01-01', today]] as const) {
      actionMocks.getContractLineServicesWithConfigurations.mockClear();
      const view = render(
        <ContractLines
          contract={{ contract_id: 'contract-1', contract_name: 'C', currency_code: 'AUD', is_template: false } as any}
          startDate={startDate}
        />
      );
      fireEvent.click(await screen.findByLabelText('Expand contract line'));
      await waitFor(() => expect(actionMocks.getContractLineServicesWithConfigurations)
        .toHaveBeenCalledWith('line-1', 'live', expected));
      view.unmount();
    }
  });

  it('shows a saved product override from the effective revision, not the stale configuration column', async () => {
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
      productMember('svc-p', 'Laptop', 'config-p', 100, { baseRate: 7500 }),
    ].map((member) => ({ ...member, typeConfig: { ...member.typeConfig, price_policy: 'override' } })));
    renderContractLines();
    fireEvent.click(await screen.findByLabelText('Expand contract line'));
    expect((await screen.findByTestId('recurring-product-price-config-p')).textContent).toBe('AUD 75.00');
  });
});

describe('Contract Lines upcoming unit rate', () => {
  const unitService = {
    ...productMember('svc-seat', 'Managed seat', 'config-seat', null, { baseRate: 5000 }),
    service: {
      service_id: 'svc-seat',
      service_name: 'Managed seat',
      service_type_name: 'Managed',
      billing_method: 'per_unit',
      item_kind: 'service',
      is_active: true,
    },
  };
  const product = productMember('svc-override', 'Overridden laptop', 'config-override', 4500);
  const upcoming = { rateCents: 7500, effectiveDate: '2027-01-01' };

  beforeEach(() => {
    vi.clearAllMocks();
    resetProductCatalogRatesCache();
    actionMocks.getActiveClientLocationsForBilling.mockResolvedValue([]);
    actionMocks.listBucketPoolsForLine.mockResolvedValue([]);
    actionMocks.getServices.mockResolvedValue({ services: [], totalCount: 0 });
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      tenant: 'tenant-1',
      contract_id: 'contract-1',
      contract_line_id: 'line-1',
      display_order: 1,
      created_at: new Date(),
      contract_line_name: 'Seat line',
      billing_frequency: 'monthly',
      billing_timing: 'advance',
      cadence_owner: 'client',
      contract_line_type: 'Fixed',
      default_rate: null,
      location_id: null,
    }]);
    actionMocks.getServiceCatalogRatesForCurrency.mockResolvedValue({ 'svc-override': 12000 });
    actionMocks.getServiceCatalogCostInfo.mockResolvedValue({ canViewCost: false, items: {} });
  });

  const expand = async () => {
    renderContractLines();
    fireEvent.click(await screen.findByLabelText('Expand contract line'));
  };

  it('keeps the current product rate and notes the upcoming one', async () => {
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
      { ...product, upcoming_unit_rate: upcoming },
    ]);
    await expand();

    expect((await screen.findByTestId('recurring-product-price-config-override')).textContent).toBe('AUD 45.00');
    expect(screen.getByTestId('upcoming-unit-rate-config-override').textContent)
      .toBe('AUD 75.00 starts 2027-01-01');
  });

  it('keeps the current unit-service rate and notes the upcoming one, including a rate of 0', async () => {
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
      { ...unitService, upcoming_unit_rate: { rateCents: 0, effectiveDate: '2027-01-01' } },
    ]);
    await expand();

    const note = await screen.findByTestId('upcoming-unit-rate-config-seat');
    expect(note.textContent).toBe('AUD 0.00 starts 2027-01-01');
    expect(note.previousElementSibling!.textContent).toBe('AUD 50.00');
  });

  it.each([
    { name: 'the catalog price and its label', rate_cents: 2500, current: 'AUD 25.00 (catalog)' },
    { name: 'the missing-price message', rate_cents: null, current: 'No AUD catalog price on 2026-12-15' },
  ])('keeps $name on a catalog-following seat service and notes the upcoming rate', async ({ rate_cents, current }) => {
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([{
      ...unitService,
      typeConfig: { ...unitService.typeConfig, base_rate: null, price_policy: 'catalog' },
      catalog_unit_rate: { rate_cents, currency_code: 'AUD', as_of: '2026-12-15' },
      upcoming_unit_rate: upcoming,
    }]);
    await expand();

    const note = await screen.findByTestId('upcoming-unit-rate-config-seat');
    expect(note.textContent).toBe('AUD 75.00 starts 2027-01-01');
    expect(note.previousElementSibling!.textContent).toBe(current);
  });

  it('notes the upcoming rate on a product that has no current price', async () => {
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
      { ...productMember('svc-unpriced', 'Unpriced laptop', 'config-unpriced', null), upcoming_unit_rate: upcoming },
    ]);
    actionMocks.getServiceCatalogRatesForCurrency.mockResolvedValue({ 'svc-unpriced': null });
    actionMocks.getServiceCatalogCostInfo.mockResolvedValue({
      canViewCost: true,
      items: { 'svc-unpriced': { default_rate: null, cost: null, cost_currency: null } },
    });
    await expand();

    expect((await screen.findByTestId('recurring-product-missing-price-config-unpriced')).textContent)
      .toBe('No AUD price in the catalog. Enter a unit price.');
    expect(screen.getByTestId('upcoming-unit-rate-config-unpriced').textContent)
      .toBe('AUD 75.00 starts 2027-01-01');
  });

  it('shows no note when nothing is scheduled', async () => {
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([unitService, product]);
    await expand();

    expect(await screen.findByText('AUD 50.00')).not.toBeNull();
    expect(screen.queryByTestId(/^upcoming-unit-rate-/)).toBeNull();
  });

  it('adds the note after a schedule save without unmounting the panel', async () => {
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValueOnce([unitService]);
    let finishRefresh!: (services: unknown[]) => void;
    actionMocks.getContractLineServicesWithConfigurations.mockImplementationOnce(
      () => new Promise((resolve) => { finishRefresh = resolve; }),
    );
    await expand();

    fireEvent.click(await screen.findByText('Schedule config-seat'));
    // Mid-refresh: no loading state takes the panel or the rate away.
    expect(screen.queryByText('Loading...')).toBeNull();
    expect(screen.getByText('AUD 50.00')).not.toBeNull();

    finishRefresh([{ ...unitService, upcoming_unit_rate: upcoming }]);
    expect((await screen.findByTestId('upcoming-unit-rate-config-seat')).textContent)
      .toBe('AUD 75.00 starts 2027-01-01');
    expect(screen.getByText('AUD 50.00')).not.toBeNull();
    expect(screen.getByText('Scheduled config-seat')).not.toBeNull();
  });

  it('keeps the services on screen when the refresh fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValueOnce([unitService]);
    actionMocks.getContractLineServicesWithConfigurations.mockRejectedValueOnce(new Error('offline'));
    await expand();

    fireEvent.click(await screen.findByText('Schedule config-seat'));
    await waitFor(() => expect(actionMocks.getContractLineServicesWithConfigurations).toHaveBeenCalledTimes(2));

    expect(screen.getByText('AUD 50.00')).not.toBeNull();
    expect(screen.getByText('Scheduled config-seat')).not.toBeNull();
  });
});
