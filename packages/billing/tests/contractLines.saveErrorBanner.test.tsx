// @vitest-environment jsdom

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { actionError } from '@alga-psa/ui/lib/errorHandling';
import ContractLines from '../src/components/billing-dashboard/contracts/ContractLines';

const CONFLICT_MESSAGE =
  'Another change was created at this effective date by someone else. Reload the period and review the newer values before saving.';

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

describe('ContractLines save actionError handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.getClientBillingCycleAnchor.mockResolvedValue({ billingCycle: 'monthly', anchor: null });
    actionMocks.getContractLineEditVersion.mockResolvedValue('v1');
    actionMocks.hasContractLineProtectedHistory.mockResolvedValue(false);
    actionMocks.checkContractHasInvoices.mockResolvedValue(false);
    actionMocks.getActiveClientLocationsForBilling.mockResolvedValue([]);
    actionMocks.getServiceCatalogRatesForCurrency.mockResolvedValue({});
    actionMocks.getServiceCatalogCostInfo.mockResolvedValue({ canViewCost: false, costs: {} });
    actionMocks.getTemplateLineServicesWithConfigurations.mockResolvedValue([]);
    actionMocks.getDetailedContractLines.mockResolvedValue([
      {
        tenant: 'tenant-1',
        contract_id: 'contract-1',
        contract_line_id: 'line-1',
        display_order: 1,
        created_at: new Date(),
        contract_line_name: 'Products',
        billing_frequency: 'monthly',
        billing_timing: 'arrears',
        cadence_owner: 'client',
        contract_line_type: 'Fixed',
        invoice_line_description: 'Original description',
        location_id: null,
      },
    ]);
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
      {
        service: {
          service_id: 'prod-1',
          service_name: 'Managed Router',
          service_type_name: 'Hardware',
          unit_of_measure: 'each',
          default_rate: 4200,
          billing_method: 'per_unit',
          item_kind: 'product',
          is_active: true,
        },
        configuration: {
          config_id: 'cfg-1',
          contract_line_id: 'line-1',
          service_id: 'prod-1',
          configuration_type: 'Fixed',
          custom_rate: null,
          quantity: 5,
        },
        typeConfig: { pricing_basis: 'unit', base_rate: null },
        bucketConfig: null,
      },
    ]);
    actionMocks.getServices.mockResolvedValue({ services: [], totalCount: 0 });
    actionMocks.getConfigurationWithDetails.mockResolvedValue({
      baseConfig: {
        config_id: 'cfg-1',
        contract_line_id: 'line-1',
        service_id: 'prod-1',
        configuration_type: 'Fixed',
        custom_rate: null,
        quantity: 5,
      },
      typeConfig: { pricing_basis: 'unit', base_rate: null },
      rateTiers: undefined,
    });
  });

  it('renders a returned recurring-unit conflict actionError in the banner, keeps editor and draft open, and does not auto-reload', async () => {
    actionMocks.saveContractLineEdit.mockResolvedValue(actionError(CONFLICT_MESSAGE));

    render(
      <ContractLines
        clientId="client-1"
        contract={{
          contract_id: 'contract-1',
          contract_name: 'Managed Services',
          currency_code: 'USD',
          is_template: false,
        } as any}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const descriptionInput = await screen.findByDisplayValue('Original description');
    fireEvent.change(descriptionInput, { target: { value: 'Unsaved draft description' } });

    actionMocks.getDetailedContractLines.mockClear();
    actionMocks.getContractLineServicesWithConfigurations.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

    await waitFor(() => {
      expect(actionMocks.saveContractLineEdit).toHaveBeenCalledTimes(1);
    });

    const errorMessage = await screen.findByText(CONFLICT_MESSAGE);
    expect(errorMessage.closest('[role="alert"]')).toBeTruthy();
    // Editor stays open with the user's draft intact.
    expect(screen.getByRole('button', { name: 'common:actions.save' })).toBeTruthy();
    expect(screen.getByDisplayValue('Unsaved draft description')).toBeTruthy();
    // No auto-reload occurred on failure.
    expect(actionMocks.getDetailedContractLines).not.toHaveBeenCalled();
    expect(actionMocks.getContractLineServicesWithConfigurations).not.toHaveBeenCalled();
  });

  it('keeps the preset dialog and its refusal on screen while the lines refresh', async () => {
    render(
      <ContractLines
        clientId="client-1"
        contract={{
          contract_id: 'contract-1',
          contract_name: 'Managed Services',
          currency_code: 'USD',
          is_template: false,
        } as any}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Add from presets' }));
    actionMocks.getDetailedContractLines.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Submit refused preset' }));

    await waitFor(() => expect(actionMocks.getDetailedContractLines).toHaveBeenCalledTimes(1));
    // Let the refresh settle: a remounted dialog would have lost the message.
    await screen.findByRole('button', { name: 'Edit' });
    expect(screen.getByText(/Preset refused/)).toBeTruthy();
  });
});
