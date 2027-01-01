// @vitest-environment jsdom

import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ContractLines from '../src/components/billing-dashboard/contracts/ContractLines';
import { ServiceSelectionDialog } from '../src/components/billing-dashboard/service-config/ServiceSelectionDialog';
import { getNextContractServiceBoundary } from '@alga-psa/billing/actions/contractLineSemanticsActions';
import { resolveNextUnbilledSeatBoundary } from '../src/lib/billing/seatRevisions';
import { dormantLineBoundaryFixture } from './helpers/dormantLineBoundaryFixture';

vi.mock('@alga-psa/db', () => ({ tenantDb: (trx: unknown) => trx, getTenantContext: () => 'tenant-1' }));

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

vi.mock('@alga-psa/billing/actions/contractLineSemanticsActions', () => ({getNextContractServiceBoundary: vi.fn(async () => '2026-10-01')}));

// The contract-line expansion mounts the recurring schedule panel. Stub its
// server actions so this jsdom suite never loads the server-only billing graph
// (which imports node storage/fs) through the panel.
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

/** Types a day into the shared picker the way a person in the US does, and leaves the field. */
const typeDay = (id: string, text: string) => {
  const field = document.getElementById(id)!;
  fireEvent.change(field, { target: { value: text } });
  fireEvent.blur(field);
};

// DatePicker calls t(key, 'fallback'); the editors call t(key, { defaultValue, ...vars }).
const translate = (_key: string, second?: string | Record<string, unknown>) => {
  const options = typeof second === 'object' && second ? second : {};
  if (_key === 'msp/contracts:contractLines.errors.protectedEndDate') {
    return `End date must be on or after ${String(options?.boundary)} to include protected service history.`;
  }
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
  isActionMessageError: (value: any) => Boolean(value?.actionError),
  isActionPermissionError: () => false,
}));

// Partial mock: the recurring-unit schedule panel needs the real calendar-date
// helpers to render its DatePicker values.
vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core')>()),
  getCurrencySymbol: () => '$',
}));


vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({
    isOpen,
    title,
    children,
    footer,
  }: {
    isOpen: boolean;
    title: React.ReactNode;
    children: React.ReactNode;
    footer: React.ReactNode;
  }) => isOpen ? (
    <div role="dialog">
      <h1>{title}</h1>
      {children}
      {footer}
    </div>
  ) : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _variant, size: _size, ...props }: any) => (
    <button {...props}>{children}</button>
  ),
}));

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ leadingAdornment, containerClassName: _containerClassName, ...props }: React.InputHTMLAttributes<HTMLInputElement> & {
    leadingAdornment?: string;
    containerClassName?: string;
  }) => <input {...props} data-currency-symbol={leadingAdornment} />,
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) => (
    <label {...props}>{children}</label>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options, disabled }: any) => (
    <select id={id} value={value} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>
      {(options ?? []).map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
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
  TableRow: ({ children, ...props }: React.HTMLAttributes<HTMLTableRowElement>) => (
    <tr {...props}>{children}</tr>
  ),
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

const existingServiceConfiguration = {
  service: {
    service_id: 'existing-service',
    service_name: 'Existing service',
    service_type_name: 'Support',
    unit_of_measure: 'item',
    default_rate: 12000,
    billing_method: 'fixed',
    item_kind: 'service',
    is_active: true,
  },
  configuration: {
    config_id: 'existing-config',
    contract_line_id: 'line-1',
    service_id: 'existing-service',
    configuration_type: 'Fixed',
    custom_rate: 12000,
    quantity: 1,
  },
  typeConfig: { base_rate: 12000 },
  bucketConfig: null,
};

const availableServices = [
  existingServiceConfiguration.service,
  {
    service_id: 'new-service',
    service_name: 'New service',
    service_type_name: 'Support',
    unit_of_measure: 'item',
    default_rate: 18000,
    billing_method: 'fixed',
    item_kind: 'service',
    is_active: true,
    prices: [{ currency_code: 'USD', rate: 25000 }],
  },
  {
    service_id: 'fallback-service',
    service_name: 'Fallback service',
    service_type_name: 'Support',
    unit_of_measure: 'item',
    default_rate: 18000,
    billing_method: 'fixed',
    item_kind: 'service',
    is_active: true,
  },
  {
    service_id: 'product-item',
    service_name: 'Catalog product',
    service_type_name: 'Hardware',
    unit_of_measure: 'item',
    default_rate: 0,
    billing_method: 'fixed',
    item_kind: 'product',
    sku: 'SKU-1',
    is_active: true,
  },
];

const renderContractLines = (clientId: string | null = null, focusContractLineId?: string, currency = 'USD') => render(
  <ContractLines
    clientId={clientId}
    focusContractLineId={focusContractLineId}
    contract={{
      contract_id: 'contract-1',
      contract_name: 'Managed Services',
      currency_code: currency,
      is_template: false,
    } as any}
  />
);

describe('contract line service membership editing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.getClientBillingCycleAnchor.mockResolvedValue({ billingCycle: 'monthly', anchor: null });
    vi.mocked(getNextContractServiceBoundary).mockResolvedValue('2026-10-01');
    actionMocks.getContractLineEditVersion.mockResolvedValue('v1');
    actionMocks.saveContractLineEdit.mockResolvedValue({ status: 'saved', line: { contract_line_id: 'line-1' }, version: 'v2', rematerialized: false });
    actionMocks.updateContractLine.mockReset();
    actionMocks.updateContractLine.mockResolvedValue({ contract_line_id: 'line-1' });
    actionMocks.hasContractLineProtectedHistory.mockResolvedValue(false);
    actionMocks.applyContractLineServiceMembershipChanges.mockResolvedValue(true);
    actionMocks.checkContractHasInvoices.mockResolvedValue(false);
    actionMocks.getActiveClientLocationsForBilling.mockResolvedValue([]);
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
      existingServiceConfiguration,
    ]);
    actionMocks.getTemplateLineServicesWithConfigurations.mockResolvedValue([]);
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      tenant: 'tenant-1',
      contract_id: 'contract-1',
      contract_line_id: 'line-1',
      display_order: 1,
      created_at: new Date(),
      contract_line_name: 'Managed Services line',
      billing_frequency: 'monthly',
      billing_timing: 'arrears',
      cadence_owner: 'client',
      contract_line_type: 'Fixed',
      default_rate: 10000,
      location_id: null,
    }]);
    actionMocks.getServices.mockResolvedValue({
      services: availableServices,
      totalCount: availableServices.length,
    });
    actionMocks.updateConfiguration.mockResolvedValue(true);
    actionMocks.updateContractLine.mockResolvedValue({ contract_line_id: 'line-1' });
    actionMocks.upsertBucketConfiguration.mockResolvedValue(true);
  });

  it('loads the service roster and effective hourly rate when a link focuses the line', async () => {
    const [line] = await actionMocks.getDetailedContractLines();
    actionMocks.getDetailedContractLines.mockResolvedValue([{ ...line, contract_line_type: 'Hourly' }]);
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([{
      ...existingServiceConfiguration,
      service: { ...existingServiceConfiguration.service, billing_method: 'hourly' },
      configuration: { ...existingServiceConfiguration.configuration, configuration_type: 'Hourly', custom_rate: null },
      typeConfig: { hourly_rate: null },
      effective_hourly_rate: 12500,
    }]);

    const scrollFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
    try {
      renderContractLines(null, 'line-1');

      expect(await screen.findByText('Services (1)')).toBeTruthy();
      expect(screen.getByText('Existing service')).toBeTruthy();
      expect(screen.getByText('$125.00')).toBeTruthy();
      expect(actionMocks.getContractLineServicesWithConfigurations).toHaveBeenCalledExactlyOnceWith('line-1', 'live', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/));
    } finally {
      scrollFrame.mockRestore();
    }
  });

  it.each(['failed', 'forbidden', 'loading'].flatMap((state) =>
    ['client', 'contract'].map((cadenceOwner) => ({ state, cadenceOwner })),
  ))('keeps a $cadenceOwner line editable with an unavailable ($state) client schedule', async ({ state, cadenceOwner }) => {
    if (state === 'failed') actionMocks.getClientBillingCycleAnchor.mockRejectedValue(new Error('Schedule unavailable'));
    if (state === 'forbidden') actionMocks.getClientBillingCycleAnchor.mockResolvedValue({ permissionError: 'Denied' });
    if (state === 'loading') actionMocks.getClientBillingCycleAnchor.mockReturnValue(new Promise(() => {}));
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      contract_id: 'contract-1', contract_line_id: 'line-1', contract_line_name: 'Legacy quarterly line',
      contract_line_type: 'Fixed', billing_frequency: 'quarterly', cadence_owner: cadenceOwner,
      display_order: 1, custom_rate: 90000, invoice_line_description: 'Original invoice text',
    }]);
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([]);
    renderContractLines('client-1');
    expect((await screen.findByTestId('contract-line-frequency-line-1')).textContent).toBe(cadenceOwner === 'client' ? 'Frequency: Client schedule unavailable' : 'Frequency: quarterly');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const invoiceText = await screen.findByDisplayValue('Original invoice text');
    expect(screen.getByRole('status').textContent).toContain('you can still edit other fields');
    const cadence = document.getElementById('cadence-owner-line-1') as HTMLSelectElement;
    expect(cadence.disabled).toBe(true);
    // The handler also refuses a programmatic change while the cycle is unknown.
    fireEvent.change(cadence, { target: { value: cadenceOwner === 'client' ? 'contract' : 'client' } });
    fireEvent.change(invoiceText, { target: { value: 'Updated invoice text' } });
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalled());
    expect(actionMocks.saveContractLineEdit.mock.calls[0][1].line).toMatchObject({
      cadence_owner: cadenceOwner, invoice_line_description: 'Updated invoice text',
    });
    expect(actionMocks.saveContractLineEdit.mock.calls[0][1].line.billing_frequency).toBeUndefined();
  });

  // A contract with no owner and no assignment makes `clientId` null, so the
  // cycle can never arrive. Treating that as "unavailable" disabled the cadence
  // select in BOTH directions behind a sentence naming a client that does not
  // exist, and relabelled the stored frequency as missing. The server refuses
  // nothing here — with no cycle, `resolveAuthoringBillingFrequency` returns the
  // authored frequency untouched — and the contract's own schedule needs no
  // cycle at all.
  it.each(['client', 'contract'])('keeps a %s line cadence editable on a contract with no client', async (cadenceOwner) => {
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      contract_id: 'contract-1', contract_line_id: 'line-1', contract_line_name: 'Legacy quarterly line',
      contract_line_type: 'Fixed', billing_frequency: 'quarterly', cadence_owner: cadenceOwner,
      display_order: 1, custom_rate: 90000, invoice_line_description: 'Original invoice text',
    }]);
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([]);
    renderContractLines(null);

    // The stored frequency, as before this card — not "schedule unavailable".
    expect((await screen.findByTestId('contract-line-frequency-line-1')).textContent).toBe('Frequency: quarterly');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const invoiceText = await screen.findByDisplayValue('Original invoice text');
    expect(document.body.textContent).not.toContain('you can still edit other fields');
    expect(document.body.textContent).not.toMatch(/ask an administrator/i);
    // Only a line that follows the client's schedule has one to miss, and the
    // sentence names the real reason plus the choice that bills today.
    expect(/no client is assigned to this contract yet/i.test(document.body.textContent ?? ''))
      .toBe(cadenceOwner === 'client');

    const cadence = document.getElementById('cadence-owner-line-1') as HTMLSelectElement;
    expect(cadence.disabled).toBe(false);
    const target = cadenceOwner === 'client' ? 'contract' : 'client';
    fireEvent.change(cadence, { target: { value: target } });
    fireEvent.change(invoiceText, { target: { value: 'Updated invoice text' } });
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalled());
    expect(actionMocks.saveContractLineEdit.mock.calls[0][1].line).toMatchObject({
      cadence_owner: target, invoice_line_description: 'Updated invoice text',
    });
    // No client cycle to store, so the authored frequency is kept as it stands.
    expect(actionMocks.saveContractLineEdit.mock.calls[0][1].line.billing_frequency).toBe('quarterly');
  });

  it.each(['weekly', 'bi-weekly', 'semi-annually'])('opens and saves an unrelated edit on a dormant %s line without periods', async (cycle) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-06T12:00:00Z'));
    try {
      const fixture = dormantLineBoundaryFixture(cycle);
      actionMocks.getDetailedContractLines.mockResolvedValue([{
        ...fixture.line, contract_line_name: 'Dormant line', contract_line_type: 'Fixed',
        billing_timing: 'arrears', display_order: 1, custom_rate: 90000,
        invoice_line_description: 'Original dormant invoice text',
      }]);
      actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([]);
      vi.mocked(getNextContractServiceBoundary).mockImplementationOnce((contractLineId) =>
        resolveNextUnbilledSeatBoundary({ trx: fixture.trx, tenant: 'tenant-1', contractLineId }));
      renderContractLines();
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      fireEvent.change(await screen.findByDisplayValue('Original dormant invoice text'), {
        target: { value: 'Updated dormant invoice text' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));
      await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledWith('line-1', expect.objectContaining({
        line: expect.objectContaining({
          cadence_owner: 'client', invoice_line_description: 'Updated dormant invoice text',
        }),
      })));
      const submittedLine = actionMocks.saveContractLineEdit.mock.calls[0][1].line;
      expect(submittedLine.billing_frequency).toBeUndefined();
      expect(fixture.line.billing_frequency).toBe(cycle);
    } finally {
      vi.useRealTimers();
    }
  });

  it('edits billed fixed-line invoice text and dates through saveContractLineEdit and displays a protected-period rejection', async () => {
    actionMocks.hasContractLineProtectedHistory.mockResolvedValue(true);
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      contract_id: 'contract-1', contract_line_id: 'line-1', contract_line_name: 'Billed fixed line',
      contract_line_type: 'Fixed', billing_frequency: 'monthly', display_order: 1,
      invoice_line_description: 'Original invoice text', start_date: null, end_date: null,
    }]);
    renderContractLines();
    fireEvent.click(await screen.findByRole('button', {name: 'Edit'}));
    const invoiceText = await screen.findByDisplayValue('Original invoice text');
    expect(screen.getByRole('combobox', { name: 'Start date' })).toBe(document.getElementById('line-start-date-line-1'));
    expect(screen.getByRole('combobox', { name: 'End date' })).toBe(document.getElementById('line-end-date-line-1'));
    fireEvent.change(invoiceText, {target: {value: 'Support and monitoring'}});
    typeDay('line-end-date-line-1', '01/01/2027');
    fireEvent.click(screen.getByRole('button', {name: 'common:actions.save'}));
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledWith('line-1', expect.objectContaining({
      line: { invoice_line_description: 'Support and monitoring', invoice_line_subtitle: null, start_date: null, end_date: '2027-01-01' },
      expected_version: 'v1',
    })));
    expect(actionMocks.updateContractLine).not.toHaveBeenCalled();

  });

  it('sends a line date that was emptied as null and leaves an untouched one as it was stored', async () => {
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      contract_id: 'contract-1', contract_line_id: 'line-1', contract_line_name: 'Dated fixed line',
      contract_line_type: 'Fixed', billing_frequency: 'monthly', display_order: 1,
      invoice_line_description: 'Dated line', start_date: '2026-09-15', end_date: '2027-01-01',
    }]);
    renderContractLines();
    fireEvent.click(await screen.findByRole('button', {name: 'Edit'}));
    await screen.findByDisplayValue('Dated line');
    expect((document.getElementById('line-start-date-line-1') as HTMLInputElement).value).toBe('09/15/2026');
    fireEvent.blur(document.getElementById('line-start-date-line-1')!);
    typeDay('line-end-date-line-1', '');
    fireEvent.click(screen.getByRole('button', {name: 'common:actions.save'}));
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledWith('line-1', expect.objectContaining({
      line: expect.objectContaining({ start_date: '2026-09-15', end_date: null }),
    })));
  });

  it('shows an actionable server rejection when a billed line date cuts into protected history', async () => {
    actionMocks.hasContractLineProtectedHistory.mockResolvedValue(true);
    actionMocks.saveContractLineEdit.mockResolvedValue({
      actionError: 'server fallback',
      messageKey: 'msp/contracts:contractLines.errors.protectedEndDate',
      messageParams: { boundary: '2026-07-01' },
    });
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      contract_id: 'contract-1', contract_line_id: 'line-1', contract_line_name: 'Billed fixed line',
      contract_line_type: 'Fixed', billing_frequency: 'monthly', display_order: 1,
      invoice_line_description: 'SMOKE-ADJ-1 line', start_date: null, end_date: null,
    }]);
    renderContractLines();
    fireEvent.click(await screen.findByRole('button', {name: 'Edit'}));
    await waitFor(() => expect(document.getElementById('line-end-date-line-1')).toBeTruthy());
    typeDay('line-end-date-line-1', '06/01/2026');
    fireEvent.click(screen.getByRole('button', {name: 'common:actions.save'}));
    expect(await screen.findByText('End date must be on or after 2026-07-01 to include protected service history.')).toBeTruthy();
    expect(actionMocks.saveContractLineEdit).toHaveBeenCalledWith('line-1', expect.objectContaining({ line: expect.objectContaining({end_date: '2026-06-01'}) }));
    // The rejected save keeps the editor (and so the draft) open.
    expect(screen.getByRole('button', {name: 'common:actions.save'})).toBeTruthy();
  });

  it('returns selected services to the editor with contract-currency defaults without persisting them', async () => {
    const onClose = vi.fn();
    const onServicesSelected = vi.fn();

    render(
      <ServiceSelectionDialog
        isOpen
        onClose={onClose}
        contractLineType="Fixed"
        currencyCode="USD"
        existingServiceIds={['existing-service']}
        onServicesSelected={onServicesSelected}
      />
    );

    expect(await screen.findByText('New service')).not.toBeNull();
    expect(screen.queryByText('Existing service')).toBeNull();
    expect(screen.getByText('USD 250')).not.toBeNull();

    fireEvent.click(screen.getByText('New service'));
    fireEvent.click(screen.getByRole('button', { name: 'Add selected services' }));

    await waitFor(() => expect(onServicesSelected).toHaveBeenCalledWith([
      expect.objectContaining({
        service: expect.objectContaining({ service_id: 'new-service' }),
        quantity: 1,
        customRate: 25000,
        configurationType: 'Fixed',
        typeConfig: { base_rate: 25000, base_rate_basis: 'per_unit' },
      }),
    ]));
    expect(actionMocks.applyContractLineServiceMembershipChanges).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('stages additions and removals, then restores persisted membership on Cancel', async () => {
    renderContractLines();

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(await screen.findByText('Existing service')).not.toBeNull();

    fireEvent.click(document.getElementById('remove-service-existing-config')!);
    expect(screen.queryByText('Existing service')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Add item' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByText('New service'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add selected services' }));
    expect(await screen.findByText('New service')).not.toBeNull();
    expect(actionMocks.applyContractLineServiceMembershipChanges).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(await screen.findByText('Existing service')).not.toBeNull();
    expect(screen.queryByText('New service')).toBeNull();
    expect(actionMocks.applyContractLineServiceMembershipChanges).not.toHaveBeenCalled();
  });

  it.each([
    ['Usage', 'JPY', '125', 125],
    ['Fixed', 'JPY', '125', 125],
    ['Usage', 'USD', '12.50', 1250],
    ['Fixed', 'USD', '12.50', 1250],
  ])('round-trips an edited %s rate in %s through the Lines save', async (type, currency, entered, stored) => {
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      contract_line_id: 'line-1', contract_line_type: type, contract_line_name: 'Managed Services line',
      billing_frequency: 'monthly', display_order: 0,
    }]);
    const configuration = { ...existingServiceConfiguration.configuration, configuration_type: type, custom_rate: null };
    const reload = (base_rate: number | null) => {
      const typeConfig = { base_rate };
      actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([
        { ...existingServiceConfiguration, configuration, typeConfig },
      ]);
      actionMocks.getConfigurationWithDetails.mockResolvedValue({ baseConfig: configuration, typeConfig });
    };
    reload(null);
    actionMocks.saveContractLineEdit.mockImplementation(async (_id, draft) => {
      if (draft.members[0].base_rate !== undefined) reload(draft.members[0].base_rate);
      return { status: 'saved', line: { contract_line_id: 'line-1' }, version: 'v2', rematerialized: false };
    });
    const edit = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      await waitFor(() => expect(document.getElementById('rate-existing-config')).toBeTruthy());
      return document.getElementById('rate-existing-config') as HTMLInputElement;
    };
    const save = () => fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));
    renderContractLines(null, undefined, currency);
    const input = await edit();
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: entered } });
    save();
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledTimes(1));
    const [member] = actionMocks.saveContractLineEdit.mock.calls[0][1].members;
    expect(member.base_rate).toBe(stored);
    expect((await edit()).value).toBe(entered);
    save();
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledTimes(2));
    expect(actionMocks.saveContractLineEdit.mock.calls[1][1].members[0].base_rate).toBe(stored);

    fireEvent.change(await edit(), { target: { value: '0' } });
    save();
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledTimes(3));
    expect(actionMocks.saveContractLineEdit.mock.calls[2][1].members[0].base_rate).toBe(0);

    fireEvent.change(await edit(), { target: { value: '' } });
    save();
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledTimes(4));
    expect(actionMocks.saveContractLineEdit.mock.calls[3][1].members[0].base_rate).toBeUndefined();
  });

  it('ordinary seat edits remain available after billing and submit a prospective boundary without changing line settings', async () => {
    actionMocks.hasContractLineProtectedHistory.mockResolvedValue(true);
    const seats = {...existingServiceConfiguration, typeConfig: {base_rate: 10000, pricing_basis: 'unit'}};
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([seats]);
    actionMocks.getConfigurationWithDetails.mockResolvedValue({baseConfig: {...seats.configuration, quantity: 10}, typeConfig: seats.typeConfig});
    renderContractLines();
    fireEvent.click(await screen.findByRole('button', {name: 'Edit'}));
    await waitFor(() => expect((document.getElementById('quantity-existing-config') as HTMLInputElement)?.value).toBe('10'));
    expect((document.getElementById('quantity-effective-line-1') as HTMLInputElement).value).toBe('10/01/2026');
    expect(screen.getAllByText('Recurring seats/units').length).toBeGreaterThan(0);
    fireEvent.change(document.getElementById('quantity-existing-config')!, {target: {value: '0'}});
    fireEvent.click(screen.getByRole('button', {name: 'common:actions.save'}));
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledWith('line-1', expect.objectContaining({
      // Pricing-only after billing: only the narrow invoice fields travel with the line.
      line: { invoice_line_description: null, invoice_line_subtitle: null, start_date: null, end_date: null },
      members: [expect.objectContaining({config_id: 'existing-config', quantity: 0, base_rate: 10000})],
      effective_boundary: '2026-10-01',
      added_service_ids: [],
      removed_service_ids: [],
    })));
    expect(actionMocks.updateConfiguration).not.toHaveBeenCalled();
    expect(actionMocks.updateContractLine).not.toHaveBeenCalled();
    expect(actionMocks.applyContractLineServiceMembershipChanges).not.toHaveBeenCalled();
  });
  it('persists the complete staged membership change only when the outer editor is saved', async () => {
    renderContractLines();

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(await screen.findByText('Existing service')).not.toBeNull();
    fireEvent.click(document.getElementById('remove-service-existing-config')!);

    fireEvent.click(screen.getByRole('button', { name: 'Add item' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByText('New service'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add selected services' }));
    expect(await screen.findByText('New service')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledTimes(1));
    expect(actionMocks.saveContractLineEdit).toHaveBeenCalledWith('line-1', expect.objectContaining({
      added_service_ids: ['new-service'],
      removed_service_ids: ['existing-service'],
      members: expect.arrayContaining([
        expect.objectContaining({ service_id: 'new-service', configuration_type: 'Fixed', quantity: 1, custom_rate: 25000, base_rate: 25000 }),
      ]),
    }));
    // One intent, one call: no separate membership/config/line mutations.
    expect(actionMocks.applyContractLineServiceMembershipChanges).not.toHaveBeenCalled();
    expect(actionMocks.updateConfiguration).not.toHaveBeenCalled();
    expect(actionMocks.updateContractLine).not.toHaveBeenCalled();
  });

  it('sends an untouched Hourly addition to the transactional save after a pricing date reload', async () => {
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      contract_id: 'contract-1', contract_line_id: 'line-1', contract_line_name: 'Hourly agreement',
      contract_line_type: 'Hourly', billing_frequency: 'monthly', display_order: 1,
    }]);
    // A historical mixed line has an existing member with dated unit pricing.
    const existing = { ...existingServiceConfiguration, typeConfig: { base_rate: 12000, pricing_basis: 'unit' } };
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([existing]);
    actionMocks.getConfigurationWithDetails.mockResolvedValue({
      baseConfig: existing.configuration,
      typeConfig: existing.typeConfig,
    });
    actionMocks.getServices.mockResolvedValue({
      services: [{ ...availableServices[2], billing_method: 'hourly', unit_of_measure: 'hour' }],
      totalCount: 1,
    });

    renderContractLines();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add item' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByText('Fallback service'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add selected services' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    typeDay('quantity-effective-line-1', '11/01/2026');
    await waitFor(() => expect(actionMocks.getConfigurationWithDetails).toHaveBeenCalledWith('existing-config', '2026-11-01'));
    const save = screen.getByRole('button', { name: 'common:actions.save' }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);

    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledWith('line-1', expect.objectContaining({
      added_service_ids: ['fallback-service'],
      members: expect.arrayContaining([{
        service_id: 'fallback-service',
        configuration_type: 'Hourly',
        quantity: 1,
        custom_rate: undefined,
        hourly_rate: undefined,
      }]),
    })));
  });

  it('preserves the selected base rate when creating a usage-service configuration', async () => {
    const onServicesSelected = vi.fn();
    render(
      <ServiceSelectionDialog
        isOpen
        onClose={vi.fn()}
        contractLineType="Usage"
        currencyCode="USD"
        existingServiceIds={['existing-service']}
        onServicesSelected={onServicesSelected}
      />
    );

    fireEvent.click(await screen.findByText('New service'));
    fireEvent.click(screen.getByRole('button', { name: 'Add selected services' }));

    await waitFor(() => expect(onServicesSelected).toHaveBeenCalledWith([
      expect.objectContaining({
        configurationType: 'Usage',
        typeConfig: {
          base_rate: 25000,
          unit_of_measure: 'item',
        },
      }),
    ]));
  });

  it('T004: resolves the catalog default_rate when no contract-currency price exists', async () => {
    const onServicesSelected = vi.fn();
    render(
      <ServiceSelectionDialog
        isOpen
        onClose={vi.fn()}
        contractLineType="Usage"
        currencyCode="USD"
        existingServiceIds={['existing-service']}
        onServicesSelected={onServicesSelected}
      />
    );

    fireEvent.click(await screen.findByText('Fallback service'));
    fireEvent.click(screen.getByRole('button', { name: 'Add selected services' }));

    await waitFor(() => expect(onServicesSelected).toHaveBeenCalledWith([
      expect.objectContaining({
        service: expect.objectContaining({ service_id: 'fallback-service' }),
        customRate: 18000,
        typeConfig: { base_rate: 18000, unit_of_measure: 'item' },
      }),
    ]));
  });

  it('T004: keeps products out of hourly/usage selectors but exposes them for fixed lines', async () => {
    for (const contractLineType of ['Hourly', 'Usage'] as const) {
      const { unmount } = render(
        <ServiceSelectionDialog
          isOpen
          onClose={vi.fn()}
          contractLineType={contractLineType}
          currencyCode="USD"
          existingServiceIds={['existing-service']}
          onServicesSelected={vi.fn()}
        />
      );
      expect(await screen.findByText('New service')).not.toBeNull();
      expect(screen.queryByText('Catalog product')).toBeNull();
      unmount();
    }

    render(
      <ServiceSelectionDialog
        isOpen
        onClose={vi.fn()}
        contractLineType="Fixed"
        currencyCode="USD"
        existingServiceIds={['existing-service']}
        onServicesSelected={vi.fn()}
      />
    );
    expect(await screen.findByText('Catalog product')).not.toBeNull();
  });
});


describe('active usage line measurement editing', () => {
  const usage = {
    ...existingServiceConfiguration,
    configuration: {...existingServiceConfiguration.configuration, configuration_type: 'Usage', quantity: 9},
    typeConfig: {measurement_mode: 'additive', base_rate: 10000, minimum_usage: 5, unit_of_measure: 'seat', enable_tiered_pricing: false},
    rateTiers: [],
  };
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.getClientBillingCycleAnchor.mockResolvedValue({ billingCycle: 'monthly', anchor: null });
    actionMocks.getContractLineEditVersion.mockResolvedValue('v1');
    actionMocks.saveContractLineEdit.mockResolvedValue({ status: 'saved', line: { contract_line_id: 'line-1' }, version: 'v2', rematerialized: false });
    actionMocks.hasContractLineProtectedHistory.mockResolvedValue(true);
    actionMocks.getDetailedContractLines.mockResolvedValue([{
      contract_line_id: 'line-1', contract_line_name: 'Usage agreement', contract_line_type: 'Usage', billing_frequency: 'monthly', display_order: 0,
    }]);
    actionMocks.getContractLineServicesWithConfigurations.mockResolvedValue([usage]);
    actionMocks.getConfigurationWithDetails.mockResolvedValue({baseConfig: {...usage.configuration, custom_rate: 11000}, typeConfig: {...usage.typeConfig, minimum_usage: 7}, rateTiers: []});
    actionMocks.updateConfiguration.mockResolvedValue(true);
  });
  const edit = async () => {
    renderContractLines();
    fireEvent.click(await screen.findByRole('button', {name: 'Edit'}));
    await waitFor(() => expect((document.getElementById('existing-config-minimum-usage') as HTMLInputElement)?.value).toBe('7'));
  };
  it('loads effective pricing and schedules measurement, minimum and tiers together after billing', async () => {
    await edit();
    expect(actionMocks.getConfigurationWithDetails).toHaveBeenCalledWith('existing-config', '2026-10-01');
    expect(document.getElementById('quantity-existing-config')).toBeNull();
    fireEvent.click(document.querySelector('input[name="existing-config-usage-measurement-mode"][value="period_total"]')!);
    expect(screen.getByText('Minimum per period report')).toBeTruthy();
    fireEvent.change(document.getElementById('existing-config-minimum-usage')!, {target: {value: '9'}});
    fireEvent.change(document.getElementById('rate-existing-config')!, {target: {value: '120.50'}});
    fireEvent.click(screen.getByRole('button', {name: 'common:actions.save'}));
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledWith('line-1', expect.objectContaining({
      line: expect.objectContaining({ invoice_line_description: null, start_date: null, end_date: null }),
      members: [expect.objectContaining({config_id: 'existing-config', measurement_mode: 'period_total', minimum_usage: 9, base_rate: 12050})],
      effective_boundary: '2026-10-01',
    })));
    expect(actionMocks.applyContractLineServiceMembershipChanges).not.toHaveBeenCalled();
  });
  it('reloads the effective settings when the boundary changes and preserves that exact date on Save', async () => {
    actionMocks.getConfigurationWithDetails.mockResolvedValue({
      baseConfig: {...usage.configuration, custom_rate: 11000},
      typeConfig: {...usage.typeConfig, minimum_usage: 7, enable_tiered_pricing: true},
      rateTiers: [{tier_id: 'old-tier', min_quantity: 0, max_quantity: 100, rate: 5000}],
    });
    await edit();
    expect(document.getElementById('existing-config-tier-old-tier-rate')).toBeTruthy();
    actionMocks.getConfigurationWithDetails.mockResolvedValue({baseConfig: {...usage.configuration, custom_rate: 13000}, typeConfig: {...usage.typeConfig, measurement_mode: 'period_total', minimum_usage: 12}, rateTiers: []});
    typeDay('quantity-effective-line-1', '11/01/2026');
    await waitFor(() => expect((document.getElementById('existing-config-minimum-usage') as HTMLInputElement).value).toBe('12'));
    expect(document.getElementById('existing-config-tier-old-tier-rate')).toBeNull();
    fireEvent.click(screen.getByRole('button', {name: 'common:actions.save'}));
    await waitFor(() => expect(actionMocks.saveContractLineEdit).toHaveBeenCalledWith('line-1', expect.objectContaining({
      members: [expect.objectContaining({config_id: 'existing-config', measurement_mode: 'period_total', minimum_usage: 12})],
      effective_boundary: '2026-11-01',
    })));
  });
  it('requires the displayed effective boundary instead of silently substituting one', async () => {
    await edit();
    typeDay('quantity-effective-line-1', '');
    expect((screen.getByRole('button', {name: 'common:actions.save'}) as HTMLButtonElement).disabled).toBe(true);
    expect(actionMocks.saveContractLineEdit).not.toHaveBeenCalled();
  });
  it('keeps the editor open when the effective-period transition is rejected', async () => {
    await edit();
    actionMocks.saveContractLineEdit.mockResolvedValue({ actionError: 'Existing usage blocks this boundary. Choose a later period.' });
    fireEvent.click(screen.getByRole('button', {name: 'common:actions.save'}));
    expect(await screen.findByText('action error')).toBeTruthy(); // errorHandling is mocked in this file
    expect(screen.getByRole('button', {name: 'common:actions.save'})).toBeTruthy();
  });
});
