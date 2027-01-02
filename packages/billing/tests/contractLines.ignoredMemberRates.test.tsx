// @vitest-environment jsdom

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import RateReviewDialog from '../src/components/settings/billing/RateReviewDialog';
import ContractLines from '../src/components/billing-dashboard/contracts/ContractLines';

const actionMocks = vi.hoisted(() => ({
  getClientBillingCycleAnchor: vi.fn(),
  saveContractLineEdit: vi.fn(),
  getContractLineEditVersion: vi.fn(),
  applyContractLineServiceMembershipChanges: vi.fn(),
  checkContractHasInvoices: vi.fn(),
  getActiveClientLocationsForBilling: vi.fn(),
  getContractLineServicesWithConfigurations: vi.fn(),
  getDetailedContractLines: vi.fn(),
  getServices: vi.fn(),
  getServiceCatalogRatesForCurrency: vi.fn(),
  getServiceCatalogCostInfo: vi.fn(),
  getTemplateLineServicesWithConfigurations: vi.fn(),
  removeContractLine: vi.fn(),
  updateConfiguration: vi.fn(),
  getConfigurationWithDetails: vi.fn(),
  updateContractLine: vi.fn(),
  hasContractLineProtectedHistory: vi.fn(),
  updateContractLineAssociation: vi.fn(),
  upsertBucketConfiguration: vi.fn(),
  previewContractLineRateReset: vi.fn(),
  resetContractLineRateToStandard: vi.fn(),
  clearContractLineIgnoredRates: vi.fn(),
  previewRateReclassification: vi.fn(),
  applyRateReclassification: vi.fn(),
}));

// Also the module the components reach as '@alga-psa/billing/actions/rateReviewActions'.
vi.mock('../src/actions/rateReviewActions', () => ({
  previewContractLineRateReset: actionMocks.previewContractLineRateReset,
  resetContractLineRateToStandard: actionMocks.resetContractLineRateToStandard,
  clearContractLineIgnoredRates: actionMocks.clearContractLineIgnoredRates,
  previewRateReclassification: actionMocks.previewRateReclassification,
  applyRateReclassification: actionMocks.applyRateReclassification,
}));

vi.mock('@alga-psa/billing/actions/billingCycleAnchorActions', () => ({
  getClientBillingCycleAnchor: actionMocks.getClientBillingCycleAnchor,
}));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: true, loading: false, error: null }),
}));

vi.mock('@alga-psa/billing/actions/contractLineSemanticsActions', () => ({
  getNextContractServiceBoundary: vi.fn(async () => '2026-10-01'),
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

vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  getServices: actionMocks.getServices,
  getServiceCatalogRatesForCurrency: actionMocks.getServiceCatalogRatesForCurrency,
  getServiceCatalogCostInfo: actionMocks.getServiceCatalogCostInfo,
}));

vi.mock('@alga-psa/billing/actions/contractLineServiceActions', () => ({
  applyContractLineServiceMembershipChanges: actionMocks.applyContractLineServiceMembershipChanges,
  getContractLineServicesWithConfigurations: actionMocks.getContractLineServicesWithConfigurations,
  getTemplateLineServicesWithConfigurations: actionMocks.getTemplateLineServicesWithConfigurations,
}));

vi.mock('@alga-psa/billing/actions/contractLineSaveAction', () => ({
  saveContractLineEdit: actionMocks.saveContractLineEdit,
  getContractLineEditVersion: actionMocks.getContractLineEditVersion,
}));

vi.mock('@alga-psa/billing/actions/contractLineAction', () => ({
  updateContractLine: actionMocks.updateContractLine,
  hasContractLineProtectedHistory: actionMocks.hasContractLineProtectedHistory,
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

vi.mock('@alga-psa/billing/actions/billingClientLocationActions', () => ({
  getActiveClientLocationsForBilling: actionMocks.getActiveClientLocationsForBilling,
}));

vi.mock('@alga-psa/billing/actions/bucketOverlayActions', () => ({
  deleteBucketOverlay: vi.fn(async () => undefined),
  getBucketOverlay: vi.fn(async () => null),
}));

vi.mock('@alga-psa/billing/actions/bucketPoolActions', () => ({
  listBucketBusinessHoursSchedules: vi.fn(async () => []),
  listBucketPoolsForLine: vi.fn(async () => []),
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

vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core')>()),
  getCurrencySymbol: () => '$',
}));

vi.mock('@radix-ui/themes', () => ({
  Card: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
  Box: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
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
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) => <label {...props}>{children}</label>,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options, disabled }: any) => (
    <select id={id} value={value} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>
      {(options ?? []).map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: { children: React.ReactNode }) => <div role="alert">{children}</div>,
  AlertDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/LoadingIndicator', () => ({
  default: ({ text }: { text?: React.ReactNode }) => <div>{text}</div>,
}));

vi.mock('@alga-psa/ui/components/SwitchWithLabel', () => ({
  SwitchWithLabel: () => null,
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
  // Reports a refusal, then refreshes the list, as the real dialog does.
  AddContractLinesDialog: ({ isOpen, onAdd }: { isOpen: boolean; onAdd: () => Promise<void> }) => {
    const [error, setError] = React.useState('');
    return isOpen ? (
      <div>
        <button onClick={() => { setError('Preset refused'); void onAdd(); }}>Submit refused preset</button>
        {error}
      </div>
    ) : null;
  },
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

const ignored = [{
  serviceId: 'svc-1', serviceName: 'Monitoring', configId: 'cfg-1',
  configRateCents: 10000, membershipRateCents: 9000,
}];

const line = (overrides: Record<string, unknown> = {}) => ({
  tenant: 'tenant-1',
  contract_id: 'contract-1',
  contract_line_id: 'line-1',
  display_order: 1,
  created_at: new Date(),
  contract_line_name: 'Bundle',
  billing_frequency: 'monthly',
  billing_timing: 'arrears',
  cadence_owner: 'client',
  contract_line_type: 'Fixed',
  location_id: null,
  custom_rate: null,
  ignored_member_rates: [],
  ...overrides,
});

const renderLines = (isReadOnly = false) => render(
  <ContractLines
    clientId="client-1"
    isReadOnly={isReadOnly}
    contract={{ contract_id: 'contract-1', contract_name: 'Managed', currency_code: 'EUR', is_template: false } as any}
  />,
);

beforeEach(() => {
  vi.clearAllMocks();
  actionMocks.getClientBillingCycleAnchor.mockResolvedValue({ billingCycle: 'monthly', anchor: null });
  actionMocks.getActiveClientLocationsForBilling.mockResolvedValue([]);
  actionMocks.getServiceCatalogRatesForCurrency.mockResolvedValue({});
  actionMocks.getServiceCatalogCostInfo.mockResolvedValue({ canViewCost: false, costs: {} });
  actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([]);
  actionMocks.getServices.mockResolvedValue({ services: [], totalCount: 0 });
});

describe('ignored member prices on the contract line', () => {
  it('lists both stored prices in the contract currency and clears what was shown', async () => {
    actionMocks.getDetailedContractLines
      .mockResolvedValueOnce([line({ ignored_member_rates: ignored })])
      .mockResolvedValue([line()]);
    actionMocks.clearContractLineIgnoredRates.mockResolvedValue({ cleared: 1 });
    renderLines();

    expect(await screen.findByText(/Monitoring: EUR 100\.00 \/ EUR 90\.00/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear ignored prices' }));

    await waitFor(() => expect(screen.queryByText(/Monitoring:/)).toBeNull());
    expect(actionMocks.clearContractLineIgnoredRates).toHaveBeenCalledWith('line-1', ignored);
  });

  it('shows the notice without the action on a read-only contract', async () => {
    actionMocks.getDetailedContractLines.mockResolvedValue([line({ ignored_member_rates: ignored })]);
    renderLines(true);

    expect(await screen.findByText(/Monitoring:/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Clear ignored prices' })).toBeNull();
  });

  it.each([false, true])('resets with "Also clear" %s', async (alsoClear) => {
    actionMocks.getDetailedContractLines.mockResolvedValue([line({ custom_rate: 40000 })]);
    actionMocks.previewContractLineRateReset.mockResolvedValue({
      contractLineId: 'line-1', currentRateCents: 40000, targetRateCents: 30000, ignoredRates: ignored,
    });
    actionMocks.resetContractLineRateToStandard.mockResolvedValue({ applied: [], refused: [] });
    renderLines();

    fireEvent.click(await screen.findByRole('button', { name: /Reset to standard/ }));
    const checkbox = await screen.findByRole('checkbox', { name: 'Also clear these prices' }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    if (alsoClear) fireEvent.click(checkbox);
    const confirm = screen.getAllByRole('button', { name: /Reset to standard/ }).at(-1)!;
    fireEvent.click(confirm);

    await waitFor(() => expect(actionMocks.resetContractLineRateToStandard).toHaveBeenCalled());
    expect(actionMocks.resetContractLineRateToStandard.mock.calls[0])
      .toEqual(alsoClear ? ['line-1', { clearIgnoredRates: ignored }] : ['line-1']);
  });
});

describe('ignored member prices in rate review', () => {
  it.each([false, true])('applies with "Also clear" %s', async (alsoClear) => {
    actionMocks.previewRateReclassification.mockResolvedValue({
      period: { start: '2027-01-01', end: '2027-02-01' },
      rows: [{
        contractLineId: 'line-1', contractName: 'Managed', currency: 'EUR', serviceNames: ['Monitoring'],
        storedRateCents: 15000, resolvedRateCents: 15000, proposed: 'inherited', ignoredRates: ignored,
      }],
      summary: { total: 1, inherited: 1, custom: 0, skipped: 0 },
    });
    actionMocks.applyRateReclassification.mockResolvedValue({ applied: [], refused: [] });
    render(<RateReviewDialog isOpen onClose={vi.fn()} />);

    const checkbox = await screen.findByRole('checkbox', { name: 'Also clear these prices' }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    if (alsoClear) fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: 'Apply selected' }));

    await waitFor(() => expect(actionMocks.applyRateReclassification).toHaveBeenCalled());
    expect(actionMocks.applyRateReclassification.mock.calls[0][0]).toEqual([{
      contractLineId: 'line-1', target: 'inherited', ...(alsoClear ? { clearIgnoredRates: ignored } : {}),
    }]);
  });
});
