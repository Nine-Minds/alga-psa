/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ReserveStagingDialog from '../src/components/staging/ReserveStagingDialog';
import ProjectStagingPage from '../src/components/staging/ProjectStagingPage';

configure({ asyncUtilTimeout: 5000 });

vi.mock('react-i18next', () => {
  const t = (
    key: string,
    options?: string | { defaultValue?: string; [k: string]: unknown },
    params?: { [k: string]: unknown },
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
  };
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/msp/projects/proj-1/staging',
}));

vi.mock('react-hot-toast', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock('@alga-psa/ui/components/AsyncSearchableSelect', () => {
  const ReactLib = require('react');
  function MockSelect({ value, onChange, loadOptions, placeholder, limit }: any) {
    const [options, setOptions] = ReactLib.useState([]);
    ReactLib.useEffect(() => {
      loadOptions({ search: '', page: 1, limit: limit ?? 10 }).then((r: any) => setOptions(r.options));
    }, [loadOptions, limit]);
    return (
      <select data-testid="async-searchable-select" value={value} onChange={(e: any) => onChange(e.target.value, options.find((o: any) => o.value === e.target.value))}>
        <option value="">{placeholder}</option>
        {options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    );
  }
  return { default: MockSelect, __esModule: true };
});

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ options, value, onValueChange, placeholder, id }: any) => (
    <select data-testid={id || 'custom-select'} value={value} onChange={(e) => onValueChange(e.target.value)}>
      <option value="">{placeholder}</option>
      {options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: (config: any, _a: any, dataAutomationId?: string) => ({
    automationIdProps: {
      ...(config?.id ? { id: config.id } : {}),
      ...(dataAutomationId || config?.id ? { 'data-automation-id': dataAutomationId ?? config.id } : {}),
    },
    updateMetadata: vi.fn(),
  }),
}));

vi.mock('../src/actions/projectActions', () => ({
  getProject: vi.fn(async () => ({
    project_id: 'proj-1',
    project_name: 'Office Rollout',
    project_number: 'PRJ-001',
  })),
}));

vi.mock('../src/actions/materialCatalogActions', () => ({
  searchServiceCatalogForPicker: vi.fn(async () => ({
    items: [{ service_id: 'svc-1', service_name: 'Router', sku: 'RTR-1' }],
    totalCount: 1,
  })),
  getServicePrices: vi.fn(async () => [{ service_id: 'svc-1', currency_code: 'USD', rate: 5000 }]),
}));

vi.mock('../src/actions/stagingActions', () => ({
  getProjectStaging: vi.fn(async () => ({
    lines: [],
    containers: [],
    canReadInventory: false,
    canUpdate: true,
    canReadAssets: false,
  })),
  listProjectStagingTasks: vi.fn(async () => []),
  listProjectStagingLocations: vi.fn(async () => []),
  getProjectStagingAvailability: vi.fn(async () => ({
    permissionError: 'Permission denied: inventory read required',
  })),
  listProjectStagingUnits: vi.fn(async () => []),
  reserveProjectStaging: vi.fn(),
  installProjectStagingLines: vi.fn(),
  adjustProjectStagingLine: vi.fn(),
  stageProjectStagingLines: vi.fn(),
  releaseProjectStagingLines: vi.fn(),
  undoProjectStagingInstall: vi.fn(),
  deleteProjectStagingBox: vi.fn(),
  setProjectStagingBoxSealed: vi.fn(),
  unpackProjectStagingBox: vi.fn(),
  swapProjectStagingUnit: vi.fn(),
}));

async function openAndReserve() {
  render(
    <ReserveStagingDialog
      isOpen={true}
      onClose={vi.fn()}
      onReserved={vi.fn()}
      projectId="proj-1"
      tasks={[]}
      canReadInventory={false}
    />,
  );
  await screen.findByRole('option', { name: /Router/ });
  fireEvent.change(screen.getByTestId('async-searchable-select'), { target: { value: 'svc-1' } });
  const submit = document.getElementById('staging-reserve-submit') as HTMLButtonElement;
  await waitFor(() => expect(submit).not.toBeDisabled());
  fireEvent.click(submit);
}

describe('ReserveStagingDialog stock conflict rendering', () => {
  afterEach(cleanup);
  beforeEach(async () => {
    cleanup();
    const actions = await import('../src/actions/stagingActions');
    vi.mocked(actions.reserveProjectStaging).mockReset();
    vi.mocked(actions.installProjectStagingLines).mockReset();
  });

  it('renders full numeric copy when stockConflict includes counts', async () => {
    const actions = await import('../src/actions/stagingActions');
    vi.mocked(actions.reserveProjectStaging).mockResolvedValueOnce({
      stockConflict: {
        reason: 'reserved',
        overrideable: false,
        free: 1,
        onHand: 5,
        reserved: 3,
        held: 1,
        requested: 4,
        message: 'detailed server message',
      },
    } as any);

    await openAndReserve();

    expect(await screen.findByText(/Only 1 free: 3 reserved and 1 on hard hold for sales orders or projects\. You asked for 4\. Nothing was reserved\./)).toBeInTheDocument();
  });

  it('renders clean count-free copy for redacted on_hand conflict (no NaN, undefined, or numbers)', async () => {
    const actions = await import('../src/actions/stagingActions');
    vi.mocked(actions.reserveProjectStaging).mockResolvedValueOnce({
      stockConflict: {
        reason: 'on_hand',
        overrideable: false,
        message: 'Not enough stock is available.',
      },
    } as any);

    await openAndReserve();

    const alert = await screen.findByText('Not enough stock is available. Nothing was reserved.');
    expect(alert.textContent).not.toMatch(/NaN|undefined|\d/);
  });

  it('renders clean count-free copy for redacted reserved/held conflict (no NaN, undefined, or numbers)', async () => {
    const actions = await import('../src/actions/stagingActions');
    vi.mocked(actions.reserveProjectStaging).mockResolvedValueOnce({
      stockConflict: {
        reason: 'reserved',
        overrideable: false,
        message: 'Not enough free stock is available. Stock is reserved.',
      },
    } as any);

    await openAndReserve();

    const alert = await screen.findByText('Not enough free stock is available because stock is reserved or on hard hold. Nothing was reserved.');
    expect(alert.textContent).not.toMatch(/NaN|undefined|\d/);
  });
});

describe('ProjectStagingPage redacted override install flow', () => {
  afterEach(cleanup);
  beforeEach(async () => {
    cleanup();
    const actions = await import('../src/actions/stagingActions');
    vi.mocked(actions.getProjectStaging).mockResolvedValue({
      lines: [{
        staging_line_id: 'line-1',
        project_id: 'proj-1',
        kind: 'stock',
        status: 'reserved',
        service_id: 'svc-1',
        service_name: 'Router',
        sku: 'RTR-1',
        quantity: 2,
        rate: 5000,
        currency_code: 'USD',
        track_stock: true,
        is_serialized: false,
        packed_quantity: 0,
        container_ids: [],
        stock_shortfall: 0,
        custody_visible: false,
      } as any],
      containers: [],
      canReadInventory: false,
      canUpdate: true,
      canReadAssets: false,
    });
    vi.mocked(actions.installProjectStagingLines).mockReset();
  });

  it('renders server-redacted override prompt cleanly and retries with allowReservedOverride', async () => {
    const actions = await import('../src/actions/stagingActions');
    vi.mocked(actions.installProjectStagingLines)
      .mockResolvedValueOnce([{
        staging_line_id: 'line-1',
        ok: false,
        message: 'Not enough free stock is available. Stock is reserved.',
        stockConflict: {
          reason: 'reserved',
          overrideable: true,
          message: 'Not enough free stock is available. Stock is reserved.',
        },
      }] as any)
      .mockResolvedValueOnce([{
        staging_line_id: 'line-1',
        ok: true,
        project_material_id: 'pm-1',
      }] as any);

    render(<ProjectStagingPage projectId="proj-1" />);
    await screen.findByText('Router');

    const checkbox = document.getElementById('staging-select-line-1') as HTMLInputElement;
    expect(checkbox).toBeTruthy();
    fireEvent.click(checkbox);

    const installBtn = await waitFor(() => {
      const btn = document.getElementById('staging-install-selected') as HTMLButtonElement | null;
      expect(btn).toBeTruthy();
      expect(btn).not.toBeDisabled();
      return btn!;
    });
    fireEvent.click(installBtn);

    expect(await screen.findByText('Use stock reserved for others?')).toBeInTheDocument();
    const confirmBody = screen.getByText(/Not enough free stock is available\. Stock is reserved\. Installing anyway uses stock that is soft-reserved/);
    expect(confirmBody.textContent).not.toMatch(/NaN|undefined|\d/);

    fireEvent.click(screen.getByRole('button', { name: 'Install anyway' }));
    await waitFor(() => expect(actions.installProjectStagingLines).toHaveBeenCalledTimes(2));
    expect(vi.mocked(actions.installProjectStagingLines).mock.calls[1]).toEqual([
      'proj-1',
      ['line-1'],
      { allowReservedOverride: true },
    ]);
  });
});
