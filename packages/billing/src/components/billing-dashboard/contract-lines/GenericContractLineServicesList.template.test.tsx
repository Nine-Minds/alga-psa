/**
 * @vitest-environment jsdom
 *
 * Template mode of the shared services list: the add list offers a pricing
 * basis, and the editor never reads or writes live contract-line data (a
 * template can share line and configuration ids with a live contract).
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const actions = vi.hoisted(() => ({
  getContractLineServicesWithConfigurations: vi.fn(),
  addServiceToContractLine: vi.fn(),
  updateContractLineService: vi.fn(),
  getTemplateServicePriceCurrencies: vi.fn(),
  getServices: vi.fn(),
  getContractLineById: vi.fn(),
}));
const liveOnly = vi.hoisted(() => ({
  updateContractLineFixedConfig: vi.fn(),
  getConfigurationForService: vi.fn(),
  getConfigurationWithDetails: vi.fn(),
  getNextContractServiceBoundary: vi.fn(),
  getBucketOverlay: vi.fn(),
  upsertBucketOverlay: vi.fn(),
  deleteBucketOverlay: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/contractLineServiceActions', () => ({
  getContractLineServicesWithConfigurations: actions.getContractLineServicesWithConfigurations,
  addServiceToContractLine: actions.addServiceToContractLine,
  updateContractLineService: actions.updateContractLineService,
  getTemplateServicePriceCurrencies: actions.getTemplateServicePriceCurrencies,
  removeServiceFromContractLine: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/serviceActions', () => ({ getServices: actions.getServices }));
vi.mock('@alga-psa/billing/actions/contractLineAction', () => ({
  getContractLineById: actions.getContractLineById,
  updateContractLineFixedConfig: liveOnly.updateContractLineFixedConfig,
}));
vi.mock('@alga-psa/billing/actions/contractActions', () => ({ getContractById: vi.fn() }));
vi.mock('@alga-psa/billing/actions/categoryActions', () => ({ getServiceCategories: vi.fn() }));
vi.mock('@alga-psa/billing/actions/contractLineServiceConfigurationActions', () => ({
  getConfigurationForService: liveOnly.getConfigurationForService,
  getConfigurationWithDetails: liveOnly.getConfigurationWithDetails,
}));
vi.mock('../../../actions/contractLineSemanticsActions', () => ({
  getNextContractServiceBoundary: liveOnly.getNextContractServiceBoundary,
}));
vi.mock('../../../actions/bucketOverlayActions', () => ({
  getBucketOverlay: liveOnly.getBucketOverlay,
  upsertBucketOverlay: liveOnly.upsertBucketOverlay,
  deleteBucketOverlay: liveOnly.deleteBucketOverlay,
}));
vi.mock('@alga-psa/ui/components/providers/TenantProvider', () => ({ useTenant: () => 'tenant-1' }));

const stableTranslation = {
  t: (key: string, options?: Record<string, unknown>) => {
    let text = String(options?.defaultValue ?? key);
    for (const [name, value] of Object.entries(options ?? {})) {
      if (name !== 'defaultValue') text = text.replace(`{{${name}}}`, String(value));
    }
    return text;
  },
};
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => stableTranslation,
  useOptionalI18n: () => null,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, options, onValueChange }: any) => (
    <select id={id} data-testid={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <>{children}</>,
  DropdownMenuTrigger: ({ children }: any) => <>{children}</>,
  DropdownMenuContent: ({ children }: any) => <>{children}</>,
  DropdownMenuItem: ({ children, id, onClick }: any) => <button id={id} data-testid={id} onClick={onClick}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => (
    <table>
      <tbody>
        {data.map((row: any) => (
          <tr key={row.service_id} data-testid={`row-${row.service_id}`}>
            {columns.map((column: any, index: number) => (
              <td key={index}>{column.render ? column.render(row[column.dataIndex], row) : row[column.dataIndex]}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

import { CurrencyFormatProvider } from '@alga-psa/ui/lib';
import GenericContractLineServicesList from './GenericContractLineServicesList';

const catalog = (id: string, extra: Record<string, unknown> = {}) => ({
  service_id: id,
  service_name: id,
  billing_method: 'fixed',
  item_kind: 'service',
  prices: [{ currency_code: 'USD', rate: 1500 }],
  ...extra,
});

const stored = (id: string, typeConfig: Record<string, unknown> | null, configurationType = 'Fixed') => ({
  configuration: { config_id: `config-${id}`, service_id: id, configuration_type: configurationType, quantity: 3, custom_rate: null },
  service: catalog(id),
  typeConfig,
});

const onServicesChanged = vi.fn();

const byId = (id: string) =>
  waitFor(() => {
    const element = document.getElementById(id);
    expect(element).not.toBeNull();
    return element!;
  });

const renderList = (props: Partial<React.ComponentProps<typeof GenericContractLineServicesList>> = {}) =>
  render(
    <CurrencyFormatProvider currencyCode="USD" locale="en-US">
      <GenericContractLineServicesList
        contractLineId="line-1"
        currencyCode="USD"
        isTemplate
        onServicesChanged={onServicesChanged}
        {...props}
      />
    </CurrencyFormatProvider>,
  );

describe('GenericContractLineServicesList template mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actions.getContractLineById.mockResolvedValue({
      contract_line_id: 'line-1', contract_line_type: 'Fixed', billing_frequency: 'monthly', contract_id: 'template-1',
    });
    actions.getServices.mockResolvedValue({ services: [
      catalog('existing'), catalog('new-unit'), catalog('new-default'), catalog('laptop', { item_kind: 'product' }),
    ] });
    actions.getContractLineServicesWithConfigurations.mockResolvedValue([stored('existing', null)]);
    actions.addServiceToContractLine.mockResolvedValue('config-new');
    actions.updateContractLineService.mockResolvedValue(true);
    actions.getTemplateServicePriceCurrencies.mockResolvedValue([]);
  });

  afterEach(() => cleanup());

  it('adds each selected service with its chosen basis, bundle by default, and no picker for products', async () => {
    renderList();
    for (const id of ['new-unit', 'new-default', 'laptop']) {
      fireEvent.click(await byId(`add-generic-service-${id}`));
    }
    expect(screen.queryByTestId('add-generic-service-basis-laptop')).toBeNull();
    expect(screen.getByTestId('add-generic-service-basis-new-default')).toHaveValue('bundle');
    fireEvent.change(screen.getByTestId('add-generic-service-basis-new-unit'), { target: { value: 'unit' } });
    fireEvent.click(document.getElementById('add-generic-plan-services-button')!);

    await waitFor(() => expect(actions.addServiceToContractLine).toHaveBeenCalledTimes(3));
    expect(actions.addServiceToContractLine.mock.calls.map((call) => [call[1], call[5]])).toEqual([
      ['new-unit', { pricing_basis: 'unit' }],
      ['new-default', { pricing_basis: 'bundle' }],
      ['laptop', { pricing_basis: 'bundle' }],
    ]);
  });

  it('shows no picker outside template mode or on a non-fixed template line', async () => {
    renderList({ isTemplate: false });
    fireEvent.click(await byId('add-generic-service-new-unit'));
    expect(screen.queryByTestId('add-generic-service-basis-new-unit')).toBeNull();
    cleanup();

    actions.getContractLineById.mockResolvedValue({ contract_line_id: 'line-1', contract_line_type: 'Hourly' });
    actions.getServices.mockResolvedValue({ services: [catalog('hourly', { billing_method: 'hourly' })] });
    renderList({ disableEditing: true });
    fireEvent.click(await byId('add-generic-service-hourly'));
    expect(screen.queryByTestId('add-generic-service-basis-hourly')).toBeNull();
  });

  it('marks per-unit services with their unit rate, or catalog pricing when blank', async () => {
    actions.getContractLineServicesWithConfigurations.mockResolvedValue([
      stored('existing', { pricing_basis: 'unit', base_rate: '2500' }),
      stored('new-unit', { pricing_basis: 'unit', base_rate: null }),
    ]);
    renderList();
    expect(await screen.findByTestId('row-existing')).toHaveTextContent('Recurring seats/units$25.00');
    expect(screen.getByTestId('row-new-unit')).toHaveTextContent("Catalog price in the client's currency");
  });

  it('edits to per-unit using only the template data and action, then refreshes', async () => {
    renderList();
    fireEvent.click(await screen.findByTestId('edit-generic-plan-service-existing'));

    expect(document.getElementById('service-custom-rate')).toBeNull();
    expect(screen.queryByText('Configuration type')).toBeNull();
    expect(screen.queryByText('Adjust for partial periods')).toBeNull();
    expect(screen.queryByText('Quantity or measurement change effective from')).toBeNull();

    fireEvent.click(screen.getByLabelText('Recurring seats/units', { exact: false }));
    fireEvent.change(document.getElementById('template-fixed-service-unit-rate')!, { target: { value: '42.50' } });
    fireEvent.change(document.getElementById('template-service-quantity')!, { target: { value: '7' } });
    actions.getContractLineServicesWithConfigurations.mockClear();
    fireEvent.click(document.getElementById('save-template-service-button')!);

    await waitFor(() => expect(onServicesChanged).toHaveBeenCalled());
    expect(actions.updateContractLineService).toHaveBeenCalledWith('line-1', 'existing', {
      quantity: 7,
      typeConfig: { pricing_basis: 'unit', base_rate: 4250 },
    }, undefined, 'template');
    expect(actions.getContractLineServicesWithConfigurations).toHaveBeenCalled();
    for (const call of Object.values(liveOnly)) expect(call).not.toHaveBeenCalled();
  });

  it('saves only the quantity for a product, with no pricing controls', async () => {
    actions.getContractLineServicesWithConfigurations.mockResolvedValue([stored('laptop', { pricing_basis: 'bundle' })]);
    renderList();
    fireEvent.click(await screen.findByTestId('edit-generic-plan-service-laptop'));
    expect(screen.queryByTestId('fixed-pricing-basis')).toBeNull();
    fireEvent.click(document.getElementById('save-template-service-button')!);

    await waitFor(() => expect(actions.updateContractLineService).toHaveBeenCalledWith('line-1', 'laptop', { quantity: 3 }, undefined, 'template'));
  });

  it('offers no editor for a bucket configuration on a template line', async () => {
    actions.getContractLineServicesWithConfigurations.mockResolvedValue([stored('existing', null, 'Bucket')]);
    renderList();
    await screen.findByTestId('row-existing');
    expect(screen.queryByTestId('edit-generic-plan-service-existing')).toBeNull();
  });

  const click = (id: string) => fireEvent.click(document.getElementById(id)!);
  const type = (id: string, value: string) => fireEvent.change(document.getElementById(id)!, { target: { value } });
  const input = (id: string) => document.getElementById(id) as HTMLInputElement;
  const ZERO_REFUSAL = (service: string) =>
    `Enter a price above zero for "${service}", or leave it blank to use the catalog price.`;

  /** Open the editor on "existing", stored with the given typed row. */
  const openEditor = async (typeConfig: Record<string, unknown> | null) => {
    actions.getContractLineServicesWithConfigurations.mockResolvedValue([stored('existing', typeConfig)]);
    renderList();
    fireEvent.click(await screen.findByTestId('edit-generic-plan-service-existing'));
  };
  const chooseBasis = (label: 'Recurring seats/units' | 'Bundle price') =>
    fireEvent.click(screen.getByLabelText(label, { exact: false }));

  it.each(['0', '0.001'])('refuses a unit rate of %s on edit, with no write and no price lookup', async (rate) => {
    await openEditor(null);
    chooseBasis('Recurring seats/units');
    type('template-fixed-service-unit-rate', rate);
    click('save-template-service-button');

    expect(await screen.findByText(ZERO_REFUSAL('existing'))).toBeInTheDocument();
    expect(actions.getTemplateServicePriceCurrencies).not.toHaveBeenCalled();
    expect(actions.updateContractLineService).not.toHaveBeenCalled();
  });

  it.each([['', null], ['0.01', 1]])('saves a unit rate typed as "%s" on edit', async (rate, cents) => {
    await openEditor({ pricing_basis: 'unit', base_rate: 2500 });
    type('template-fixed-service-unit-rate', rate as string);
    click('save-template-service-button');

    await waitFor(() => expect(actions.updateContractLineService).toHaveBeenCalledWith('line-1', 'existing', {
      quantity: 3, typeConfig: { pricing_basis: 'unit', base_rate: cents },
    }, undefined, 'template'));
  });

  it.each([
    ['to per-unit', null, 'Recurring seats/units'],
    ['to bundle', { pricing_basis: 'unit', base_rate: 2500 }, 'Bundle price'],
  ] as const)('names the currencies before switching %s; cancel keeps the input, confirm saves', async (_, typeConfig, label) => {
    actions.getTemplateServicePriceCurrencies.mockResolvedValue(['EUR', 'GBP']);
    await openEditor(typeConfig);
    chooseBasis(label);
    type('template-service-quantity', '9');
    click('save-template-service-button');

    expect(await screen.findByText(/deletes its saved prices in: EUR, GBP\./)).toBeInTheDocument();
    expect(actions.getTemplateServicePriceCurrencies).toHaveBeenCalledWith('line-1', 'existing');
    click('template-service-price-removal-close');

    await waitFor(() => expect(screen.queryByText(/deletes its saved prices/)).toBeNull());
    expect(actions.updateContractLineService).not.toHaveBeenCalled();
    expect(input('template-service-quantity').value).toBe('9');
    expect(screen.getByLabelText(label, { exact: false })).toBeChecked();

    click('save-template-service-button');
    await screen.findByText(/deletes its saved prices/);
    click('template-service-price-removal-confirm');
    await waitFor(() => expect(actions.updateContractLineService).toHaveBeenCalledTimes(1));
    expect(actions.updateContractLineService.mock.calls[0][2]).toMatchObject({
      quantity: 9, typeConfig: { pricing_basis: label === 'Bundle price' ? 'bundle' : 'unit' },
    });
    await waitFor(() => expect(onServicesChanged).toHaveBeenCalled());
  });

  it('does not look up or warn when the basis is unchanged, including switching back', async () => {
    actions.getTemplateServicePriceCurrencies.mockResolvedValue(['EUR']);
    await openEditor({ pricing_basis: 'unit', base_rate: 2500 });
    chooseBasis('Bundle price');
    chooseBasis('Recurring seats/units');
    type('template-service-quantity', '9');
    click('save-template-service-button');

    await waitFor(() => expect(actions.updateContractLineService).toHaveBeenCalled());
    expect(actions.getTemplateServicePriceCurrencies).not.toHaveBeenCalled();
    expect(screen.queryByText(/deletes its saved prices/)).toBeNull();
  });

  it('saves a basis change without a warning when there are no other-currency prices', async () => {
    await openEditor(null);
    chooseBasis('Recurring seats/units');
    click('save-template-service-button');

    await waitFor(() => expect(actions.updateContractLineService).toHaveBeenCalled());
    expect(actions.getTemplateServicePriceCurrencies).toHaveBeenCalled();
    expect(screen.queryByText(/deletes its saved prices/)).toBeNull();
  });

  it('reports a fractional per-unit quantity instead of warning', async () => {
    actions.getTemplateServicePriceCurrencies.mockResolvedValue(['EUR']);
    await openEditor(null);
    chooseBasis('Recurring seats/units');
    type('template-service-quantity', '1.5');
    click('save-template-service-button');

    expect(await screen.findByText('Recurring quantity for "existing" must be a whole number.')).toBeInTheDocument();
    expect(actions.getTemplateServicePriceCurrencies).not.toHaveBeenCalled();
    expect(actions.updateContractLineService).not.toHaveBeenCalled();
  });

  it.each([
    ['returns an error', () => actions.getTemplateServicePriceCurrencies.mockResolvedValue({ actionError: 'Lookup refused' }), 'Lookup refused'],
    ['throws', () => actions.getTemplateServicePriceCurrencies.mockRejectedValue(new Error('down')), 'Failed to update service'],
  ])('does not save when the currency lookup %s', async (_, arrange, message) => {
    arrange();
    await openEditor(null);
    chooseBasis('Recurring seats/units');
    click('save-template-service-button');

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(actions.updateContractLineService).not.toHaveBeenCalled();
  });

  /** Select an ordinary service first, then one per-unit service priced at $0 in the catalog. */
  const selectZeroCatalogAdd = async () => {
    actions.getServices.mockResolvedValue({ services: [
      catalog('new-default'), catalog('free', { prices: [{ currency_code: 'USD', rate: 0 }] }),
    ] });
    actions.getContractLineServicesWithConfigurations.mockResolvedValue([]);
    renderList();
    fireEvent.click(await byId('add-generic-service-new-default'));
    click('add-generic-service-free');
    expect(input('add-generic-service-rate-free')).toBeNull(); // bundle at $0 needs no price
    fireEvent.change(screen.getByTestId('add-generic-service-basis-free'), { target: { value: 'unit' } });
    expect(input('add-generic-service-rate-free').value).toBe('0.00');
  };

  it.each(['0.00', '0', '0.001'])('refuses a whole selection holding a per-unit add at "%s"', async (rate) => {
    await selectZeroCatalogAdd();
    type('add-generic-service-rate-free', rate);
    click('add-generic-plan-services-button');

    expect(await screen.findByText(ZERO_REFUSAL('free'))).toBeInTheDocument();
    expect(actions.addServiceToContractLine).not.toHaveBeenCalled();
  });

  // The shared money field reads an unfinished entry such as "." as blank.
  it.each([['', undefined], ['.', undefined], ['12.50', 1250]])('adds a $0-catalog service per-unit with a price of "%s"', async (rate, cents) => {
    await selectZeroCatalogAdd();
    type('add-generic-service-rate-free', rate as string);
    click('add-generic-plan-services-button');

    await waitFor(() => expect(actions.addServiceToContractLine).toHaveBeenCalledTimes(2));
    expect(actions.addServiceToContractLine.mock.calls[1]).toEqual(
      ['line-1', 'free', 1, cents, undefined, { pricing_basis: 'unit' }, undefined, 'template'],
    );
  });

  it('refuses a per-unit price that rounds to zero when the catalog has no price', async () => {
    actions.getServices.mockResolvedValue({ services: [catalog('unpriced', { prices: [] })] });
    actions.getContractLineServicesWithConfigurations.mockResolvedValue([]);
    renderList();
    fireEvent.click(await byId('add-generic-service-unpriced'));
    fireEvent.change(screen.getByTestId('add-generic-service-basis-unpriced'), { target: { value: 'unit' } });
    type('add-generic-service-rate-unpriced', '0.001');
    click('add-generic-plan-services-button');

    expect(await screen.findByText(/Please enter a rate for "unpriced"/)).toBeInTheDocument();
    expect(actions.addServiceToContractLine).not.toHaveBeenCalled();
  });

  it('still adds a $0 product and a $0 bundle service', async () => {
    const free = { prices: [{ currency_code: 'USD', rate: 0 }] };
    actions.getServices.mockResolvedValue({ services: [
      catalog('free', free), catalog('laptop', { ...free, item_kind: 'product' }),
    ] });
    actions.getContractLineServicesWithConfigurations.mockResolvedValue([]);
    renderList();
    fireEvent.click(await byId('add-generic-service-free'));
    click('add-generic-service-laptop');
    click('add-generic-plan-services-button');

    await waitFor(() => expect(actions.addServiceToContractLine).toHaveBeenCalledTimes(2));
    expect(actions.addServiceToContractLine.mock.calls.map((call) => call[3])).toEqual([0, 0]);
  });
});
