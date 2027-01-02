/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { configure, render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import type { IProjectMaterial, IServicePrice } from '@alga-psa/types';
import ProjectMaterialsDrawer from '../src/components/ProjectMaterialsDrawer';

// Several assertions here await an async data load — most notably the
// getServicePrices() fetch that fires from a useEffect after a product is
// selected, then re-renders the price options. Testing Library's default
// findBy/waitFor timeout is 1000ms, which is comfortable in isolation (this
// file runs in ~1s) but occasionally too tight under the full server unit
// suite's CPU contention (12k+ tests, single worker), producing a rare
// "Unable to find element: USD - $10.00" flake. Widen the async timeout for
// this file so the assertions are load-independent; no product behavior is
// affected.
configure({ asyncUtilTimeout: 5000 });
import type { CatalogPickerItem } from '../src/actions/materialCatalogActions';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core';

let mockMaterials: IProjectMaterial[] = [];
let mockProducts: CatalogPickerItem[] = [];
let mockPrices: IServicePrice[] = [];

// No I18nextProvider in this test; give useTranslation a defaultValue-honoring
// stable t (a fresh t per call would re-fire effects keyed on it).
vi.mock('react-i18next', () => {
  const t = (
    key: string,
    options?: string | { defaultValue?: string; [k: string]: unknown },
    params?: { [k: string]: unknown }
  ) => {
    const template = typeof options === 'string' ? options : (options?.defaultValue ?? key);
    const vars = typeof options === 'string' ? params : options;
    return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
      const value = vars?.[name];
      return value === undefined ? match : String(value);
    });
  };
  const translation = { t, i18n: { language: 'en' } };
  return {
    useTranslation: () => translation,
    initReactI18next: { type: '3rdParty', init: () => undefined },
    Trans: ({ children }: { children?: unknown }) => children ?? null,
  };
});

vi.mock('react-hot-toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@alga-psa/ui/components/AsyncSearchableSelect', () => {
  // Minimal mock: renders a select that calls loadOptions on mount and on search,
  // then exposes the options for selection.
  const React = require('react');
  function MockAsyncSearchableSelect({ value, onChange, loadOptions, placeholder, selectedLabel, limit }: any) {
    const [options, setOptions] = React.useState<any[]>([]);
    React.useEffect(() => {
      loadOptions({ search: '', page: 1, limit: limit ?? 10 }).then((result: any) => {
        setOptions(result.options);
      });
    }, [loadOptions, limit]);
    return (
      <select
        data-testid="async-searchable-select"
        value={value}
        onChange={(event: any) => {
          const opt = options.find((o: any) => o.value === event.target.value);
          onChange(event.target.value, opt);
        }}
      >
        <option value="">{placeholder}</option>
        {options.map((option: any) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    );
  }
  return {
    default: MockAsyncSearchableSelect,
    __esModule: true,
  };
});

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ options, value, onValueChange, placeholder, id }: any) => (
    <select
      data-testid={id || 'custom-select'}
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
    >
      <option value="">{placeholder}</option>
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: (config: any, _actions: any, dataAutomationId?: string) => ({
    automationIdProps: {
      // Keep the DOM id: label htmlFor association (findByLabelText) needs it.
      ...(config?.id ? { id: config.id } : {}),
      ...(dataAutomationId || config?.id
        ? { 'data-automation-id': dataAutomationId ?? config.id }
        : {}),
    },
    updateMetadata: vi.fn(),
  }),
}));

vi.mock('../src/actions/materialCatalogActions', () => ({
  listProjectMaterials: vi.fn(async () => mockMaterials),
  searchServiceCatalogForPicker: vi.fn(async () => ({ items: mockProducts, totalCount: mockProducts.length })),
  getServicePrices: vi.fn(async () => mockPrices),
  addProjectMaterial: vi.fn(async () => undefined),
  deleteProjectMaterial: vi.fn(async () => undefined),
  // The drawer calls these in fire-and-forget effects/handlers; missing
  // exports surface as unhandled vi.mock errors that nondeterministically
  // mark the FILE failed even with every test passing.
  getProjectMaterialBillingOptions: vi.fn(async () => ({ project_currency: null, entries: [] })),
  listAvailableStockUnitsForMaterial: vi.fn(async () => []),
  updateProjectMaterial: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/inventory/actions/availabilityActions', () => ({
  getProductAvailability: vi.fn(async () => []),
}));

describe('ProjectMaterialsDrawer', () => {
  beforeEach(async () => {
    cleanup();
    mockMaterials = [];
    mockProducts = [];
    mockPrices = [];

    const actions = await import('../src/actions/materialCatalogActions');
    vi.mocked(actions.listProjectMaterials).mockClear();
    vi.mocked(actions.listProjectMaterials).mockImplementation(async () => mockMaterials);
    vi.mocked(actions.searchServiceCatalogForPicker).mockClear();
    vi.mocked(actions.searchServiceCatalogForPicker).mockImplementation(async () => ({ items: mockProducts, totalCount: mockProducts.length }));
    vi.mocked(actions.getServicePrices).mockClear();
    vi.mocked(actions.getServicePrices).mockImplementation(async () => mockPrices);
    vi.mocked(actions.addProjectMaterial).mockClear();
    vi.mocked(actions.deleteProjectMaterial).mockClear();
    vi.mocked(actions.listAvailableStockUnitsForMaterial).mockResolvedValue([]);
    const availability = await import('@alga-psa/inventory/actions/availabilityActions');
    vi.mocked(availability.getProductAvailability).mockResolvedValue([]);

    const toast = await import('react-hot-toast');
    vi.mocked(toast.toast.error).mockClear();
    vi.mocked(toast.toast.success).mockClear();
  });

  it('locks serialized product quantity to one and submits the selected unit', async () => {
    mockProducts = [{ service_id: 'service-1', service_name: 'Laptop', sku: 'LAPTOP' } as CatalogPickerItem];
    mockPrices = [{ service_id: 'service-1', currency_code: 'USD', rate: 1000 } as IServicePrice];
    const actions = await import('../src/actions/materialCatalogActions');
    const availability = await import('@alga-psa/inventory/actions/availabilityActions');
    vi.mocked(actions.listAvailableStockUnitsForMaterial).mockResolvedValue([{
      unit_id: 'unit-1', serial_number: 'SERIAL-1',
    } as import('@alga-psa/types').IStockUnit]);
    vi.mocked(availability.getProductAvailability).mockResolvedValue([{
      service_id: 'service-1', is_serialized: true, track_stock: true,
      on_hand_total: 1, available_total: 1, reorder_point: null, locations: [],
    }]);
    render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add material' }));
    fireEvent.change(await screen.findByLabelText('Quantity'), { target: { value: '5' } });
    await screen.findByRole('option', { name: /Laptop/ });
    fireEvent.change(await screen.findByTestId('async-searchable-select'), { target: { value: 'service-1' } });
    await waitFor(() => {
      expect(screen.getByLabelText('Quantity')).toBeDisabled();
      expect(screen.getByLabelText('Quantity')).toHaveValue('1');
    });
    fireEvent.change(await screen.findByTestId('project-materials-drawer-unit-select'), { target: { value: 'unit-1' } });
    const submit = screen.getAllByRole('button', { name: 'Add material' });
    // Submitting before the price has loaded only triggers the currency validation.
    await waitFor(() => expect(screen.getByLabelText('Sale price')).toHaveValue('10.00'));
    fireEvent.click(submit[submit.length - 1]);
    await waitFor(() => expect(actions.addProjectMaterial).toHaveBeenCalledWith(
      expect.objectContaining({ quantity: 1, unit_id: 'unit-1' }),
    ));
  });

  it('shows loading state while materials are fetched (T003)', async () => {
    const actions = await import('../src/actions/materialCatalogActions');
    let resolveMaterials: (value: IProjectMaterial[]) => void = () => undefined;
    const pending = new Promise<IProjectMaterial[]>((resolve) => {
      resolveMaterials = resolve;
    });

    vi.mocked(actions.listProjectMaterials).mockReturnValueOnce(pending);

    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    expect(screen.getByText('Loading materials...')).toBeInTheDocument();

    resolveMaterials([]);
    await waitFor(() => {
      expect(screen.getByText('No materials added to this project.')).toBeInTheDocument();
    });
  });

  it('shows empty state when no materials exist (T004)', async () => {
    mockMaterials = [];

    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    expect(await screen.findByText('No materials added to this project.')).toBeInTheDocument();
  });

  it('renders table columns and material data (T005)', async () => {
    mockMaterials = [
      {
        project_material_id: 'material-1',
        project_id: 'project-1',
        client_id: 'client-1',
        service_id: 'service-1',
        service_name: 'Widget',
        sku: 'W-100',
        quantity: 2,
        rate: 5000,
        currency_code: 'USD',
        description: null,
        is_billed: false,
      } as IProjectMaterial,
    ];

    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    expect(await screen.findByText('Product')).toBeInTheDocument();
    expect(screen.getByText('Qty')).toBeInTheDocument();
    expect(screen.getByText('Rate')).toBeInTheDocument();
    expect(screen.getByText('Total')).toBeInTheDocument();
    expect(screen.getByText('Status')).toBeInTheDocument();

    expect(screen.getByText('Widget')).toBeInTheDocument();
    expect(screen.getByText('(W-100)')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.getByText(formatCurrencyFromMinorUnits(5000, 'en-US', 'USD'))).toBeInTheDocument();
    expect(screen.getAllByText(formatCurrencyFromMinorUnits(10000, 'en-US', 'USD'))[0]).toBeInTheDocument();
  });

  it('shows Pending and Billed badges based on billing state (T006)', async () => {
    mockMaterials = [
      {
        project_material_id: 'material-1',
        project_id: 'project-1',
        client_id: 'client-1',
        service_id: 'service-1',
        service_name: 'Widget',
        sku: null,
        quantity: 1,
        rate: 2500,
        currency_code: 'USD',
        description: null,
        is_billed: false,
      } as IProjectMaterial,
      {
        project_material_id: 'material-2',
        project_id: 'project-1',
        client_id: 'client-1',
        service_id: 'service-2',
        service_name: 'Gadget',
        sku: null,
        quantity: 1,
        rate: 3500,
        currency_code: 'USD',
        description: null,
        is_billed: true,
      } as IProjectMaterial,
    ];

    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    expect(await screen.findByText('Pending')).toBeInTheDocument();
    expect(screen.getByText('Billed')).toBeInTheDocument();
  });

  it('formats currency values from minor units (T007)', async () => {
    mockMaterials = [
      {
        project_material_id: 'material-1',
        project_id: 'project-1',
        client_id: 'client-1',
        service_id: 'service-1',
        service_name: 'Widget',
        sku: null,
        quantity: 3,
        rate: 1234,
        currency_code: 'EUR',
        description: null,
        is_billed: false,
      } as IProjectMaterial,
    ];

    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    expect(await screen.findByText(formatCurrencyFromMinorUnits(1234, 'en-US', 'EUR'))).toBeInTheDocument();
    expect(screen.getAllByText(formatCurrencyFromMinorUnits(3702, 'en-US', 'EUR'))[0]).toBeInTheDocument();
  });

  it('groups unbilled totals by currency (T008)', async () => {
    mockMaterials = [
      {
        project_material_id: 'material-1',
        project_id: 'project-1',
        client_id: 'client-1',
        service_id: 'service-1',
        service_name: 'Widget',
        sku: null,
        quantity: 2,
        rate: 5000,
        currency_code: 'USD',
        description: null,
        is_billed: false,
      } as IProjectMaterial,
      {
        project_material_id: 'material-2',
        project_id: 'project-1',
        client_id: 'client-1',
        service_id: 'service-2',
        service_name: 'Gadget',
        sku: null,
        quantity: 1,
        rate: 1000,
        currency_code: 'EUR',
        description: null,
        is_billed: false,
      } as IProjectMaterial,
      {
        project_material_id: 'material-3',
        project_id: 'project-1',
        client_id: 'client-1',
        service_id: 'service-3',
        service_name: 'Billed Item',
        sku: null,
        quantity: 1,
        rate: 999,
        currency_code: 'USD',
        description: null,
        is_billed: true,
      } as IProjectMaterial,
    ];

    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    expect(await screen.findByText('Unbilled (USD):')).toBeInTheDocument();
    expect(screen.getByText('Unbilled (EUR):')).toBeInTheDocument();
    expect(screen.getAllByText(formatCurrencyFromMinorUnits(10000, 'en-US', 'USD'))[0]).toBeInTheDocument();
    expect(screen.getAllByText(formatCurrencyFromMinorUnits(1000, 'en-US', 'EUR'))[0]).toBeInTheDocument();
  });

  it('loads product options for the dropdown (T009)', async () => {
    mockProducts = [
      { service_id: 'service-1', service_name: 'Widget', sku: 'W-1' } as CatalogPickerItem,
      { service_id: 'service-2', service_name: 'Gadget', sku: null } as CatalogPickerItem,
    ];

    const actions = await import('../src/actions/materialCatalogActions');
    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    await screen.findByText('Project materials');
    fireEvent.click(await screen.findByRole('button', { name: 'Add material' }));

    expect(await screen.findByText('Widget (W-1)')).toBeInTheDocument();
    expect(screen.getByText('Gadget')).toBeInTheDocument();
    expect(actions.searchServiceCatalogForPicker).toHaveBeenCalledWith({
      search: '',
      page: 1,
      limit: 10,
      item_kinds: ['product'],
      is_active: true,
    });
  });

  it('shows price selector options after product selection (T010)', async () => {
    mockProducts = [
      { service_id: 'service-1', service_name: 'Widget', sku: 'W-1' } as CatalogPickerItem,
    ];
    mockPrices = [
      { service_id: 'service-1', currency_code: 'USD', rate: 1000 } as IServicePrice,
      { service_id: 'service-1', currency_code: 'EUR', rate: 900 } as IServicePrice,
    ];

    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Add material' }));

    await screen.findByRole('option', { name: /Widget/ });
    const productSelect = await screen.findByTestId('async-searchable-select');
    fireEvent.change(productSelect, { target: { value: 'service-1' } });

    const usdLabel = `USD - ${formatCurrencyFromMinorUnits(1000, 'en-US', 'USD')}`;
    const eurLabel = `EUR - ${formatCurrencyFromMinorUnits(900, 'en-US', 'EUR')}`;
    expect(await screen.findByText(usdLabel)).toBeInTheDocument();
    expect(screen.getByText(eurLabel)).toBeInTheDocument();
  });

  it('defaults quantity to 1 and prevents values below 1 (T011)', async () => {
    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Add material' }));

    const quantityInput = await screen.findByLabelText('Quantity');
    expect(quantityInput).toHaveValue('1');

    fireEvent.change(quantityInput, { target: { value: '' } });
    expect(quantityInput).toHaveValue('');
    fireEvent.blur(quantityInput);
    expect(quantityInput).toHaveValue('1');

    fireEvent.change(quantityInput, { target: { value: '0' } });
    fireEvent.blur(quantityInput);
    expect(quantityInput).toHaveValue('1');
  });

  it('updates total when quantity or currency changes (T012)', async () => {
    mockProducts = [
      { service_id: 'service-1', service_name: 'Widget', sku: null } as CatalogPickerItem,
    ];
    mockPrices = [
      { service_id: 'service-1', currency_code: 'USD', rate: 1000 } as IServicePrice,
      { service_id: 'service-1', currency_code: 'EUR', rate: 2000 } as IServicePrice,
    ];

    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Add material' }));

    await screen.findByRole('option', { name: /Widget/ });
    const productSelect = await screen.findByTestId('async-searchable-select');
    fireEvent.change(productSelect, { target: { value: 'service-1' } });

    const initialTotal = formatCurrencyFromMinorUnits(1000, 'en-US', 'USD');
    expect(await screen.findByText(initialTotal)).toBeInTheDocument();

    const quantityInput = await screen.findByLabelText('Quantity');
    fireEvent.change(quantityInput, { target: { value: '2' } });

    const updatedTotal = formatCurrencyFromMinorUnits(2000, 'en-US', 'USD');
    expect(await screen.findByText(updatedTotal)).toBeInTheDocument();

    const currencySelect = await screen.findByTestId('project-materials-currency-select');
    fireEvent.change(currencySelect, { target: { value: 'EUR' } });

    const eurTotal = formatCurrencyFromMinorUnits(4000, 'en-US', 'EUR');
    expect(await screen.findByText(eurTotal)).toBeInTheDocument();
  });

  it('adds material and refreshes the list (T013)', async () => {
    mockProducts = [
      { service_id: 'service-1', service_name: 'Widget', sku: null } as CatalogPickerItem,
    ];
    mockPrices = [
      { service_id: 'service-1', currency_code: 'USD', rate: 1500 } as IServicePrice,
    ];

    const actions = await import('../src/actions/materialCatalogActions');
    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Add material' }));

    await screen.findByRole('option', { name: /Widget/ });
    const productSelect = await screen.findByTestId('async-searchable-select');
    fireEvent.change(productSelect, { target: { value: 'service-1' } });

    const quantityInput = await screen.findByLabelText('Quantity');
    fireEvent.change(quantityInput, { target: { value: '2' } });

    const descriptionInput = await screen.findByPlaceholderText('Additional notes...');
    fireEvent.change(descriptionInput, { target: { value: 'Install notes' } });

    await waitFor(() => expect(screen.getByLabelText('Sale price')).toHaveValue('15.00'));
    const submitButton = await screen.findByRole('button', { name: 'Add material' });
    submitButton.click();

    await waitFor(() => {
      expect(actions.addProjectMaterial).toHaveBeenCalledWith({
        project_id: 'project-1',
        service_id: 'service-1',
        quantity: 2,
        rate: 1500,
        currency_code: 'USD',
        description: 'Install notes',
        unit_id: null,
        billing_destination: 'next_project_invoice',
        billing_schedule_entry_id: null,
      });
    });

    await waitFor(() => {
      expect(actions.listProjectMaterials).toHaveBeenCalledTimes(2);
    });
  });

  describe('stock reserved or held for sales orders (B1)', () => {
    const conflict = (overrides: Record<string, unknown>) => ({
      stockConflict: {
        reason: 'reserved', overrideable: true, free: 2, onHand: 10, reserved: 8, held: 0, requested: 5,
        message: 'server fallback', ...overrides,
      },
    });

    async function openFormAndSubmit() {
      mockProducts = [{ service_id: 'service-1', service_name: 'Widget', sku: null, track_stock: true, free_total: 2 } as CatalogPickerItem];
      mockPrices = [{ service_id: 'service-1', currency_code: 'USD', rate: 1500 } as IServicePrice];
      const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
      render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);
      fireEvent.click(await screen.findByRole('button', { name: 'Add material' }));
      await screen.findByRole('option', { name: /Widget/ });
      fireEvent.change(await screen.findByTestId('async-searchable-select'), { target: { value: 'service-1' } });
      fireEvent.change(await screen.findByLabelText('Quantity'), { target: { value: '5' } });
      await waitFor(() => expect(screen.getByLabelText('Sale price')).toHaveValue('15.00'));
      (await screen.findByRole('button', { name: 'Add material' })).click();
    }

    it('soft reservation: asks to confirm, then retries with the override', async () => {
      const actions = await import('../src/actions/materialCatalogActions');
      vi.mocked(actions.addProjectMaterial)
        .mockResolvedValueOnce(conflict({}) as any)
        .mockResolvedValueOnce({ project_material_id: 'm-new' } as any);

      await openFormAndSubmit();

      expect(await screen.findByText('Stock is reserved for a sales order or project')).toBeInTheDocument();
      expect(screen.getByText(/Only 2 of this product is free\. 8 on hand is reserved for sales orders or projects, and you asked for 5/)).toBeInTheDocument();
      expect(vi.mocked(actions.addProjectMaterial).mock.calls[0][0]).not.toHaveProperty('allow_reserved_override');

      screen.getByRole('button', { name: 'Add anyway' }).click();
      await waitFor(() => expect(actions.addProjectMaterial).toHaveBeenCalledTimes(2));
      expect(vi.mocked(actions.addProjectMaterial).mock.calls[1][0]).toMatchObject({ service_id: 'service-1', quantity: 5, allow_reserved_override: true });
    });

    it('soft reservation: cancelling the prompt does not retry', async () => {
      const actions = await import('../src/actions/materialCatalogActions');
      vi.mocked(actions.addProjectMaterial).mockResolvedValueOnce(conflict({}) as any);

      await openFormAndSubmit();
      await screen.findByText('Stock is reserved for a sales order or project');
      const cancelButtons = screen.getAllByRole('button', { name: 'Cancel' });
      cancelButtons[cancelButtons.length - 1].click();
      await waitFor(() => expect(screen.queryByText('Stock is reserved for a sales order or project')).not.toBeInTheDocument());
      expect(actions.addProjectMaterial).toHaveBeenCalledTimes(1);
    });

    it('hard hold: shows a non-overrideable error naming the free quantity and offers no override', async () => {
      const actions = await import('../src/actions/materialCatalogActions');
      vi.mocked(actions.addProjectMaterial).mockResolvedValueOnce(conflict({ reason: 'held', overrideable: false, free: 3, held: 7 }) as any);

      await openFormAndSubmit();

      expect(await screen.findByText(/Only 3 available\. 7 on hand is on hard hold for sales orders or projects/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Add anyway' })).not.toBeInTheDocument();
      expect(actions.addProjectMaterial).toHaveBeenCalledTimes(1);
    });

    it('redacted on_hand conflict renders clean count-free copy with no NaN or numbers', async () => {
      const actions = await import('../src/actions/materialCatalogActions');
      vi.mocked(actions.addProjectMaterial).mockResolvedValueOnce({
        stockConflict: { reason: 'on_hand', overrideable: false, message: 'Not enough stock is available.' },
      } as any);

      await openFormAndSubmit();

      const msg = await screen.findByText('Not enough stock is available.');
      expect(msg.textContent).not.toMatch(/NaN|undefined|\d/);
      expect(screen.queryByRole('button', { name: 'Add anyway' })).not.toBeInTheDocument();
    });

    it('redacted held conflict renders clean count-free copy with no NaN or numbers', async () => {
      const actions = await import('../src/actions/materialCatalogActions');
      vi.mocked(actions.addProjectMaterial).mockResolvedValueOnce({
        stockConflict: { reason: 'held', overrideable: false, message: 'Not enough free stock is available. Stock is on hard hold and cannot be used.' },
      } as any);

      await openFormAndSubmit();

      const msg = await screen.findByText(/Stock is on hard hold for sales orders or projects and can't be used here\./);
      expect(msg.textContent).not.toMatch(/NaN|undefined|\d/);
      expect(screen.queryByRole('button', { name: 'Add anyway' })).not.toBeInTheDocument();
    });

    it('redacted reserved conflict renders count-free confirmation and retries with allow_reserved_override', async () => {
      const actions = await import('../src/actions/materialCatalogActions');
      vi.mocked(actions.addProjectMaterial)
        .mockResolvedValueOnce({
          stockConflict: { reason: 'reserved', overrideable: true, message: 'Not enough free stock is available. Stock is reserved.' },
        } as any)
        .mockResolvedValueOnce({ project_material_id: 'm-new' } as any);

      await openFormAndSubmit();

      expect(await screen.findByText('Stock is reserved for a sales order or project')).toBeInTheDocument();
      const body = screen.getByText(/Not enough free stock is available because stock is reserved for sales orders or projects/);
      expect(body.textContent).not.toMatch(/NaN|undefined|\d/);

      screen.getByRole('button', { name: 'Add anyway' }).click();
      await waitFor(() => expect(actions.addProjectMaterial).toHaveBeenCalledTimes(2));
      expect(vi.mocked(actions.addProjectMaterial).mock.calls[1][0]).toMatchObject({
        service_id: 'service-1',
        quantity: 5,
        allow_reserved_override: true,
      });
    });
  });

  describe('catalog unit cost', () => {
    // A caller without service:update receives no cost keys at all.
    const visible = { cost: 4000, cost_currency: 'USD' };
    const amount = formatCurrencyFromMinorUnits(4000, 'en-US', 'USD');

    async function selectProduct(cost: Partial<CatalogPickerItem>) {
      mockProducts = [{ service_id: 'service-1', service_name: 'Widget', sku: null, ...cost } as CatalogPickerItem];
      mockPrices = [{ service_id: 'service-1', currency_code: 'USD', rate: 1000 } as IServicePrice];
      render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);
      fireEvent.click(await screen.findByRole('button', { name: 'Add material' }));
      await screen.findByRole('option', { name: /Widget/ });
      fireEvent.change(screen.getByTestId('async-searchable-select'), { target: { value: 'service-1' } });
      return (await screen.findByText('Catalog unit cost')).parentElement!;
    }

    async function editMaterial(cost: Partial<IProjectMaterial>) {
      mockMaterials = [{
        project_material_id: 'material-1', project_id: 'project-1', client_id: 'client-1',
        service_id: 'service-1', service_name: 'Widget', quantity: 1, rate: 5000,
        currency_code: 'USD', is_billed: false, ...cost,
      } as IProjectMaterial];
      render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);
      await screen.findByText('Widget');
      fireEvent.click(screen.getByRole('button', { name: 'Edit product' }));
      return screen.findByText(/Catalog unit cost/);
    }

    it('shows "Not configured" in the add form when the product carries no cost keys', async () => {
      expect(await selectProduct({})).toHaveTextContent('Not configured');
    });

    it('shows a visible cost in the add form', async () => {
      expect(await selectProduct(visible)).toHaveTextContent(amount);
    });

    it('shows "Not configured" in the edit dialog when the material carries no cost keys', async () => {
      expect(await editMaterial({})).toHaveTextContent('Not configured');
    });

    it('shows a visible cost in the edit dialog', async () => {
      expect(await editMaterial({ catalog_unit_cost: 4000, catalog_cost_currency: 'USD' })).toHaveTextContent(amount);
    });
  });

  it('shows validation errors for missing product or price (T014)', async () => {
    mockProducts = [
      { service_id: 'service-1', service_name: 'Widget', sku: null } as CatalogPickerItem,
    ];
    mockPrices = [];

    const toast = await import('react-hot-toast');
    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Add material' }));

    const submitButton = await screen.findByRole('button', { name: 'Add material' });
    submitButton.click();

    expect(toast.toast.error).toHaveBeenCalledWith('Please select a product');

    await screen.findByRole('option', { name: /Widget/ });
    const productSelect = await screen.findByTestId('async-searchable-select');
    fireEvent.change(productSelect, { target: { value: 'service-1' } });

    submitButton.click();

    expect(toast.toast.error).toHaveBeenCalledWith('Please select a currency');
  });

  it('only shows delete button for unbilled materials (T015)', async () => {
    mockMaterials = [
      {
        project_material_id: 'material-1',
        project_id: 'project-1',
        client_id: 'client-1',
        service_id: 'service-1',
        service_name: 'Widget',
        sku: null,
        quantity: 1,
        rate: 1000,
        currency_code: 'USD',
        description: null,
        is_billed: false,
      } as IProjectMaterial,
      {
        project_material_id: 'material-2',
        project_id: 'project-1',
        client_id: 'client-1',
        service_id: 'service-2',
        service_name: 'Gadget',
        sku: null,
        quantity: 1,
        rate: 2000,
        currency_code: 'USD',
        description: null,
        is_billed: true,
      } as IProjectMaterial,
    ];

    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    const { container } = render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    await screen.findByText('Widget');

    expect(
      container.querySelector('[data-automation-id="project-materials-drawer-delete-material-1"]')
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-automation-id="project-materials-drawer-delete-material-2"]')
    ).toBeNull();
  });

  it('deletes material and refreshes the list (T016)', async () => {
    mockMaterials = [
      {
        project_material_id: 'material-1',
        project_id: 'project-1',
        client_id: 'client-1',
        service_id: 'service-1',
        service_name: 'Widget',
        sku: null,
        quantity: 1,
        rate: 1000,
        currency_code: 'USD',
        description: null,
        is_billed: false,
      } as IProjectMaterial,
    ];

    const actions = await import('../src/actions/materialCatalogActions');
    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    const { container } = render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    await screen.findByText('Widget');

    const deleteButton = container.querySelector(
      '[data-automation-id="project-materials-drawer-delete-material-1"]'
    ) as HTMLButtonElement;
    deleteButton.click();

    await waitFor(() => {
      expect(actions.deleteProjectMaterial).toHaveBeenCalledWith('material-1');
    });

    // Deletion is optimistic: the row disappears locally, no refetch.
    await waitFor(() => {
      expect(screen.queryByText('Widget')).not.toBeInTheDocument();
    });
    expect(actions.listProjectMaterials).toHaveBeenCalledTimes(1);
  });

  it('shows no-client warning and hides add button (T017)', async () => {
    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    render(<ProjectMaterialsDrawer projectId="project-1" />);

    expect(
      await screen.findByText('A client must be assigned to this project before materials can be added.')
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add material' })).toBeNull();
  });

  it('includes data automation ids on interactive elements (T018)', async () => {
    mockMaterials = [
      {
        project_material_id: 'material-1',
        project_id: 'project-1',
        client_id: 'client-1',
        service_id: 'service-1',
        service_name: 'Widget',
        sku: null,
        quantity: 1,
        rate: 1000,
        currency_code: 'USD',
        description: null,
        is_billed: false,
      } as IProjectMaterial,
    ];

    const ProjectMaterialsDrawer = (await import('../src/components/ProjectMaterialsDrawer')).default;
    const { container } = render(<ProjectMaterialsDrawer projectId="project-1" clientId="client-1" />);

    expect(container.querySelector('[data-automation-id="project-materials-drawer"]')).toBeInTheDocument();

    const addButton = await screen.findByRole('button', { name: 'Add material' });
    expect(addButton).toHaveAttribute('data-automation-id', 'project-materials-drawer-add-btn');
    fireEvent.click(addButton);
    await screen.findByLabelText('Quantity');

    expect(
      container.querySelector('[data-automation-id="project-materials-drawer-quantity"]')
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-automation-id="project-materials-drawer-description"]')
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-automation-id="project-materials-drawer-cancel-add-btn"]')
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-automation-id="project-materials-drawer-save-add-btn"]')
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-automation-id="project-materials-drawer-delete-material-1"]')
    ).toBeInTheDocument();
  });
});
