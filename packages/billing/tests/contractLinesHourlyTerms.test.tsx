// @vitest-environment jsdom

/**
 * A contract line created from a wizard-built template carries no hourly terms
 * of its own (the template line stores null) while its services carry the
 * authored ones, so the page used to print the 15/15 default for a line that
 * bills 30/10 — or raw minutes. The page now states what the engine will bill.
 */
import React from 'react';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const actionMocks = vi.hoisted(() => ({
  saveContractLineEdit: vi.fn(),
  getContractLineEditVersion: vi.fn(),
  applyContractLineServiceMembershipChanges: vi.fn(),
  checkContractHasInvoices: vi.fn(),
  deleteBucketOverlay: vi.fn(),
  listBucketPoolsForLine: vi.fn(),
  getActiveClientLocationsForBilling: vi.fn(),
  getContractLineServicesWithConfigurations: vi.fn(),
  getDetailedContractLines: vi.fn(),
  getServices: vi.fn(),
  getTemplateLineServicesWithConfigurations: vi.fn(),
  removeContractLine: vi.fn(),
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

vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  getServices: actionMocks.getServices,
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
    formatCurrency: (value: number, currency: string) => `${currency} ${value}`,
    formatDate: (value: string) => value,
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

import ContractLines from '../src/components/billing-dashboard/contracts/ContractLines';
import { computeTimeBasedCharges } from '../src/lib/billing/compute/computeTimeBasedCharges';

/** One hourly service of the cloned line, carrying the template's per-service terms. */
const hourlyService = (terms: { minimum: number | null; roundUp: number | null }) => ({
  service: {
    service_id: 'svc-support',
    service_name: 'Remote support',
    service_type_name: 'Support',
    unit_of_measure: 'hour',
    default_rate: 12000,
    billing_method: 'per_unit',
    item_kind: 'service',
    is_active: true,
  },
  configuration: {
    config_id: 'config-support',
    contract_line_id: 'line-1',
    service_id: 'svc-support',
    configuration_type: 'Hourly',
    custom_rate: 12000,
    quantity: 1,
  },
  typeConfig: {
    hourly_rate: 12000,
    minimum_billable_time: terms.minimum,
    round_up_to_nearest: terms.roundUp,
  },
  bucketConfig: null,
});

const NO_TAX = {
  getTaxInfoFromService: () => ({ taxRegion: null, isTaxable: false }),
  getLocationTaxRegionCode: () => null,
  getClientDefaultTaxRegionCode: () => null,
  isTaxExemptForProfile: () => false,
  calculateTax: () => ({ taxAmount: 0, taxRate: 0 }),
};

/** Minutes the engine bills a 6-minute entry under the line + per-service terms. */
function billedMinutes(
  line: { minimum: number | null; roundUp: number | null },
  service: { minimum: number | null; roundUp: number | null },
): number {
  const start = '2026-08-01T00:00:00Z';
  const result = computeTimeBasedCharges(
    {
      billingPeriod: { startDate: start, endDate: '2026-09-01T00:00:00Z' },
      clientContractLine: { client_contract_line_id: 'ccl-1', contract_line_type: 'Hourly' } as any,
      timing: {
        duePosition: 'arrears',
        servicePeriodStart: start,
        servicePeriodEnd: '2026-08-31',
        servicePeriodStartExclusive: start,
        servicePeriodEndExclusive: '2026-09-01T00:00:00Z',
        coverageRatio: 1,
      },
      client: { client_id: 'client-1' },
      plan: { minimum_billable_time: line.minimum, round_up_to_nearest: line.roundUp },
      serviceConfigMap: new Map([[
        'svc-support',
        {
          config: {
            config_id: 'config-support',
            hourly_rate: 12000,
            minimum_billable_time: service.minimum,
            round_up_to_nearest: service.roundUp,
          },
          userTypeRates: new Map<string, number>(),
        } as any,
      ]]),
      timeEntries: [{
        entry_id: 'entry-1',
        user_id: 'user-1',
        start_time: new Date(start),
        end_time: new Date('2026-08-01T00:06:00Z'),
        service_id: 'svc-support',
        service_name: 'Remote support',
        custom_rate: 12000,
        currency_rate: 12000,
        billable_duration: 6,
      }],
      contractCurrency: 'USD',
    } as any,
    NO_TAX as any,
  );
  return result.charges[0].workItemSnapshot?.billedMinutes ?? 0;
}

const renderContractLines = (currencyCode = 'USD') => render(
  <ContractLines
    contract={{
      contract_id: 'contract-1',
      contract_name: 'Managed Services',
      currency_code: currencyCode,
      is_template: false,
    } as any}
  />
);

describe('hourly terms shown on a template-cloned contract line', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.getContractLineEditVersion.mockResolvedValue('v1');
    actionMocks.checkContractHasInvoices.mockResolvedValue(false);
    actionMocks.getActiveClientLocationsForBilling.mockResolvedValue([]);
    actionMocks.getTemplateLineServicesWithConfigurations.mockResolvedValue([]);
    actionMocks.listBucketPoolsForLine.mockResolvedValue([]);
    actionMocks.getServices.mockResolvedValue({ services: [], totalCount: 0 });
    // The clone leaves the line's own terms null; the template's values live on
    // the per-service configuration rows.
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      tenant: 'tenant-1',
      contract_id: 'contract-1',
      contract_line_id: 'line-1',
      display_order: 1,
      created_at: new Date(),
      contract_line_name: 'Hourly services',
      billing_frequency: 'monthly',
      billing_timing: 'arrears',
      cadence_owner: 'client',
      contract_line_type: 'Hourly',
      default_rate: 12000,
      location_id: null,
      minimum_billable_time: null,
      round_up_to_nearest: null,
    }]);
  });

  it('shows the orphan and the zero-priced member in the contract currency', async () => {
    const configured = hourlyService({ minimum: 0, roundUp: 0 });
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
      { ...configured, effective_hourly_rate: 0 },
      {
        ...configured,
        service: { service_id: 'catalog-support', service_name: 'Catalog support' },
        configuration: { ...configured.configuration, config_id: '', service_id: 'catalog-support' },
        configuration_missing: true,
        typeConfig: null,
        effective_hourly_rate: 13700,
      },
    ]);

    renderContractLines('CAD');
    fireEvent.click(await screen.findByLabelText('Expand contract line'));

    expect(await screen.findByText('Catalog support')).toBeTruthy();
    expect(screen.getByText('Remote support')).toBeTruthy();
    expect(screen.getByText(formatCurrencyFromMinorUnits(13700, 'en-US', 'CAD'))).toBeTruthy();
    expect(screen.getByText(formatCurrencyFromMinorUnits(0, 'en-US', 'CAD'))).toBeTruthy();
  });

  it.each([
    { currency: 'JPY', initial: 125, initialText: '125', editedText: '150', stored: 150, step: '1' },
    { currency: 'USD', initial: 12500, initialText: '125.00', editedText: '150.25', stored: 15025, step: '0.01' },
  ])('round-trips an edited $currency hourly rate through Lines', async ({ currency, initial, initialText, editedText, stored, step }) => {
    const configured = hourlyService({ minimum: 0, roundUp: 0 });
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([{
      ...configured,
      effective_hourly_rate: initial,
      typeConfig: { ...configured.typeConfig, hourly_rate: initial },
    }]);
    actionMocks.saveContractLineEdit.mockImplementation(async (_lineId, draft) => {
      const hourlyRate = draft.members[0].hourly_rate;
      actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([{
        ...configured,
        effective_hourly_rate: hourlyRate,
        typeConfig: { ...configured.typeConfig, hourly_rate: hourlyRate },
      }]);
      return { status: 'saved', line: { contract_line_id: 'line-1' }, version: 'v2', rematerialized: false };
    });

    renderContractLines(currency);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(document.getElementById('rate-config-support')).not.toBeNull());
    const field = document.getElementById('rate-config-support') as HTMLInputElement;
    expect(field.value).toBe(initialText);
    fireEvent.change(field, { target: { value: editedText } });
    fireEvent.blur(field);
    expect(field.value).toBe(editedText);
    fireEvent.click(document.getElementById('save-line-line-1')!);
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledWith('line-1', expect.objectContaining({
      members: [expect.objectContaining({ service_id: 'svc-support', hourly_rate: stored })],
    })));
    expect(await screen.findByText(formatCurrencyFromMinorUnits(stored, 'en-US', currency))).toBeTruthy();
  });

  it.each([
    // A $75 base and a $100 hourly override on a legacy Fixed line: Lines shows the rate billing uses.
    { label: 'the hourly override', typeRate: 10000, effective: 10000 },
    // Both overrides cleared: Lines shows the inherited published price, not a blank or the base.
    { label: 'the inherited published price', typeRate: null, effective: 12500 },
  ])('shows $label on a legacy Fixed line with an Hourly service', async ({ typeRate, effective }) => {
    const configured = hourlyService({ minimum: 0, roundUp: 0 });
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      ...(await actionMocks.getDetailedContractLines()) [0], contract_line_type: 'Fixed',
    }]);
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([{
      ...configured,
      configuration: { ...configured.configuration, custom_rate: typeRate == null ? null : 7500 },
      typeConfig: { ...configured.typeConfig, hourly_rate: typeRate },
      effective_hourly_rate: effective,
    }]);

    renderContractLines('USD');
    fireEvent.click(await screen.findByLabelText('Expand contract line'));

    expect(await screen.findByText(formatCurrencyFromMinorUnits(effective, 'en-US', 'USD'))).toBeTruthy();
    expect(screen.queryByText(formatCurrencyFromMinorUnits(7500, 'en-US', 'USD'))).toBeNull();
  });

  it('sends a cleared override as null and reopens at the inherited rate', async () => {
    const configured = hourlyService({ minimum: 15, roundUp: 15 });
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([{ ...configured, effective_hourly_rate: 12000 }]);
    actionMocks.saveContractLineEdit.mockImplementation(async (_lineId, draft) => {
      expect(draft.members[0].hourly_rate).toBeNull();
      actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([{
        ...configured,
        configuration: { ...configured.configuration, custom_rate: null },
        typeConfig: { ...configured.typeConfig, hourly_rate: null },
        effective_hourly_rate: 13700,
      }]);
      return { status: 'saved', version: 'v2' };
    });

    renderContractLines();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(document.getElementById('rate-config-support')).not.toBeNull());
    const field = document.getElementById('rate-config-support') as HTMLInputElement;
    expect(field.value).toBe('120.00');
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.blur(field);
    expect(field.value).toBe('');
    fireEvent.click(document.getElementById('save-line-line-1')!);

    expect(await screen.findByText(formatCurrencyFromMinorUnits(13700, 'en-US', 'USD'))).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    // Reopened, the editor opens at the inherited rate the display shows, in the contract currency.
    await waitFor(() => expect((document.getElementById('rate-config-support') as HTMLInputElement).value).toBe('137.00'));
  });

  it.each([
    { label: 'a stored $100 override', typeRate: 10000, baseRate: 7500, effective: 10000, text: '100.00' },
    { label: 'both overrides cleared (inherited published price)', typeRate: null, baseRate: null, effective: 12500, text: '125.00' },
  ])('opens a legacy Fixed line Hourly service at the displayed rate with $label and saves an untouched value unchanged', async ({ typeRate, baseRate, effective, text }) => {
    const configured = hourlyService({ minimum: 0, roundUp: 0 });
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      ...(await actionMocks.getDetailedContractLines())[0], contract_line_type: 'Fixed',
    }]);
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([{
      ...configured,
      configuration: { ...configured.configuration, custom_rate: baseRate },
      typeConfig: { ...configured.typeConfig, hourly_rate: typeRate },
      effective_hourly_rate: effective,
    }]);
    actionMocks.saveContractLineEdit.mockResolvedValue({ status: 'saved', version: 'v2' });

    renderContractLines('USD');
    fireEvent.click(await screen.findByLabelText('Expand contract line'));
    expect(await screen.findByText(formatCurrencyFromMinorUnits(effective, 'en-US', 'USD'))).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(document.getElementById('rate-config-support')).not.toBeNull());
    const field = document.getElementById('rate-config-support') as HTMLInputElement;
    // The editor agrees with the display.
    expect(field.value).toBe(text);

    // Focusing and leaving the field without typing must not turn an inherited rate into an override.
    fireEvent.focus(field);
    fireEvent.blur(field);
    fireEvent.click(document.getElementById('save-line-line-1')!);
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalled());
    const draft = actionMocks.saveContractLineEdit.mock.calls.at(-1)![1];
    expect(draft.members[0]).not.toHaveProperty('hourly_rate');
  });

  it('states no minimum and no rounding for a template authored with 0/0', async () => {
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
      hourlyService({ minimum: 0, roundUp: 0 }),
    ]);

    renderContractLines();
    fireEvent.click(await screen.findByLabelText('Expand contract line'));

    expect(await screen.findByText('No minimum')).not.toBeNull();
    expect(screen.getByText('No rounding')).not.toBeNull();
    // Which is what the engine bills: raw minutes.
    expect(billedMinutes({ minimum: null, roundUp: null }, { minimum: 0, roundUp: 0 })).toBe(6);
  });

  it('states the template values for a template authored with 30/10', async () => {
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
      hourlyService({ minimum: 30, roundUp: 10 }),
    ]);

    renderContractLines();
    fireEvent.click(await screen.findByLabelText('Expand contract line'));

    expect(await screen.findByText('30 minutes')).not.toBeNull();
    expect(screen.getByText('10 minutes')).not.toBeNull();
    expect(billedMinutes({ minimum: null, roundUp: null }, { minimum: 30, roundUp: 10 })).toBe(30);
  });

  // A line with no terms of its own bills the per-service copy, so an empty
  // services list that only means "not loaded" must not be stated as a term.
  it('states nothing instead of "No minimum" when the services failed to load', async () => {
    actionMocks.getContractLineServicesWithConfigurations.mockRejectedValue(new Error('offline'));

    renderContractLines();
    fireEvent.click(await screen.findByLabelText('Expand contract line'));

    expect(await screen.findByText('Minimum billable time (minutes)')).not.toBeNull();
    expect(screen.queryByText('No minimum')).toBeNull();
    expect(screen.queryByText('No rounding')).toBeNull();
    expect(screen.queryByText('15 minutes')).toBeNull();
  });

  it('shows the line\'s own 0 over a per-service 15', async () => {
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      tenant: 'tenant-1',
      contract_id: 'contract-1',
      contract_line_id: 'line-1',
      display_order: 1,
      created_at: new Date(),
      contract_line_name: 'Hourly services',
      billing_frequency: 'monthly',
      billing_timing: 'arrears',
      cadence_owner: 'client',
      contract_line_type: 'Hourly',
      default_rate: 12000,
      location_id: null,
      minimum_billable_time: 0,
      round_up_to_nearest: 0,
    }]);
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
      hourlyService({ minimum: 15, roundUp: 15 }),
    ]);

    renderContractLines();
    fireEvent.click(await screen.findByLabelText('Expand contract line'));

    expect(await screen.findByText('No minimum')).not.toBeNull();
    expect(screen.getByText('No rounding')).not.toBeNull();
    expect(billedMinutes({ minimum: 0, roundUp: 0 }, { minimum: 15, roundUp: 15 })).toBe(6);
  });
});
