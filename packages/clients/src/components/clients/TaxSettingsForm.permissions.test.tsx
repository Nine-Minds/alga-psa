/* @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import TaxSettingsForm from './TaxSettingsForm';
import ClientTaxRates from './ClientTaxRates';
import { ClientBillingSchedule } from './ClientBillingSchedule';
import { CLIENT_CADENCE_SCHEDULE_CONTEXT } from '@alga-psa/shared/billingClients/clientCadenceScheduleContext';

const state = vi.hoisted(() => ({
  canUpdateBilling: false,
  canUpdateClient: false,
  canCreateTaxRate: false,
  canCreateCycle: false,
  createRate: vi.fn(),
  createCycle: vi.fn(),
  updateSchedule: vi.fn(),
  toastError: vi.fn(),
  displayError: vi.fn(),
  save: vi.fn(),
  saveExemption: vi.fn(),
  hasTaxSettings: true,
}));
vi.mock('./useClientBillingWritePermissions', () => ({ useClientBillingWritePermissions: () => state }));
vi.mock('../../lib/billingHelpers', () => ({
  createDefaultTaxSettingsAsync: vi.fn(),
  getActiveTaxRegionsAsync: async () => [{ region_code: 'TEST', region_name: 'Test' }],
  getClientBillingCycleAnchorAsync: vi.fn(),
  addTaxRateAsync: state.createRate,
  createNextBillingCycleAsync: state.createCycle,
  previewBillingPeriodsForScheduleAsync: async () => ({ periods: [], cadenceContext: CLIENT_CADENCE_SCHEDULE_CONTEXT }),
  updateClientBillingScheduleAsync: state.updateSchedule,
  getClientTaxExemptStatusAsync: async () => ({ is_tax_exempt: false }),
  getClientTaxSettingsAsync: async () => state.hasTaxSettings
    ? { client_id: 'client', is_reverse_charge_applicable: false }
    : null,
  canClientOverrideTaxSourceAsync: async () => false,
  getEffectiveTaxSourceForClientAsync: async () => ({ taxSource: 'internal' }),
  updateClientTaxExemptStatusAsync: state.saveExemption,
  updateClientTaxSettingsAsync: state.save,
}));
vi.mock('../../actions/clientBillingProfileActions', () => ({ getClientBillingProfileCycles: async () => [] }));
vi.mock('../../context/ClientCrossFeatureContext', () => ({
  useOptionalClientCrossFeature: () => cadenceCallbacks,
}));
const cadenceCallbacks = {
  previewClientCadenceChange: async () => ({
    billingCycle: 'monthly', unbilledPeriodsToRegenerate: 0, linesAffected: 0,
    regenerationStart: null, billedPeriodsInRange: false, affectedScheduleKeys: [],
    lineValues: [], requiresAcknowledgement: false,
  }),
};
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const translate = (key: string, options?: { defaultValue?: string; message?: string }) =>
    (options?.defaultValue ?? key).replace('{{message}}', options?.message ?? '');

  return { useTranslation: () => ({ t: translate }), useFormatters: () => ({ formatNumber: String }), useOptionalI18n: () => null };
});
vi.mock('@alga-psa/ui/components/Tooltip', () => ({
  Tooltip: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

vi.mock('@alga-psa/ui/lib/errorHandling', async (original) => ({
  ...await original<object>(), handleError: state.displayError,
}));
vi.mock('react-hot-toast', () => ({ toast: { error: state.toastError, success: vi.fn() } }));
vi.mock('@alga-psa/ui/components/Drawer', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) => isOpen ? <div>{children}</div> : null,
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options }: any) => (
    <select id={id} value={value} onChange={(e) => onValueChange(e.target.value)}>
      <option value="">Select</option>
      {options.map(({ value, label }: any) => <option key={value} value={value}>{label}</option>)}
    </select>
  ),
}));

beforeEach(() => {
  state.canUpdateBilling = false;
  state.canUpdateClient = false;
  state.canCreateCycle = false;
  state.canCreateTaxRate = false;
  state.save.mockReset();
  state.saveExemption.mockReset();
  state.hasTaxSettings = true;
  state.createCycle.mockReset();
  state.updateSchedule.mockReset();
  state.createRate.mockReset();
  state.toastError.mockReset();
  state.displayError.mockReset();
});

describe('T010 client tax controls', () => {
  it('shows read-only controls without the corresponding permissions', async () => {
    render(<TaxSettingsForm clientId="client" />);
    const controls = await screen.findAllByRole('switch');
    expect(controls).toHaveLength(2);
    for (const control of controls) expect(control).toBeDisabled();
  });

  it('shows billing-write denial returned by the server', async () => {
    state.canUpdateBilling = true;
    state.save.mockResolvedValue({ permissionError: 'Billing change permission was revoked.' });
    render(<TaxSettingsForm clientId="client" />);
    const [exemption, reverseCharge] = await screen.findAllByRole('switch');
    expect(exemption).toBeDisabled();
    fireEvent.click(reverseCharge);
    await waitFor(() => expect(document.getElementById('client-tax-save-settings')).toBeEnabled());
    fireEvent.click(document.getElementById('client-tax-save-settings')!);
    expect(await screen.findByText('Billing change permission was revoked.')).toBeVisible();
    expect(state.saveExemption).not.toHaveBeenCalled();
  });

  it('lets an exemption-only editor retry a denied save without client tax settings', async () => {
    state.canUpdateClient = true;
    state.hasTaxSettings = false;
    state.saveExemption
      .mockResolvedValueOnce({ permissionError: 'Exemption permission was revoked.' })
      .mockResolvedValueOnce({ is_tax_exempt: true, tax_exemption_certificate: '' });
    render(<TaxSettingsForm clientId="client" />);
    const exemption = await screen.findByRole('switch');
    expect(screen.getByRole('button', { name: 'Create default tax settings' })).toBeDisabled();
    fireEvent.click(exemption);
    const save = document.getElementById('client-tax-save-settings')!;
    fireEvent.click(save);
    expect(await screen.findByText('Exemption permission was revoked.')).toBeVisible();
    expect(exemption).toBeChecked();
    expect(save).toBeEnabled();
    fireEvent.click(save);
    expect(await screen.findByText('Tax settings updated successfully')).toBeVisible();
    expect(state.saveExemption).toHaveBeenCalledWith('client', true, '');
    expect(state.save).not.toHaveBeenCalled();
  });
  it('gates rate creation and surfaces a returned refusal', async () => {
    const props = {
      clientId: 'client', clientTaxRate: null, taxRates: [],
      onAssignDefault: vi.fn(), onChangeDefault: vi.fn(), onTaxRateCreated: vi.fn(),
    };
    const view = render(<ClientTaxRates {...props} />);
    const create = await screen.findByRole('button', { name: 'New tax rate' });
    expect(create).toBeDisabled();
    state.canCreateTaxRate = true;
    state.createRate.mockResolvedValue({ permissionError: 'Tax creation permission was revoked.' });
    view.rerender(<ClientTaxRates {...props} />);
    fireEvent.click(create);
    await waitFor(() => expect(screen.getByLabelText('Tax region *')).toHaveTextContent('Test'));
    fireEvent.change(screen.getByLabelText('Tax region *'), { target: { value: 'TEST' } });
    fireEvent.change(screen.getByLabelText('Percentage (%) *'), { target: { value: '7' } });
    fireEvent.submit(document.getElementById('tax-rate-percentage')!.closest('form')!);
    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith(expect.stringContaining('Tax creation permission was revoked.')));
    expect(state.createRate).toHaveBeenCalledWith(expect.objectContaining({ region_code: 'TEST', tax_percentage: 7 }));
    expect(props.onTaxRateCreated).not.toHaveBeenCalled();
  });

  const existingRate = {
    tenant: 'tenant', tax_rate_id: 'existing', region_code: 'TEST', tax_percentage: 5,
    description: 'Existing default', start_date: '2026-01-01',
  };
  const defaultRateProps = () => ({
    clientId: 'client',
    clientTaxRate: { tenant: 'tenant', client_id: 'client', tax_rate_id: existingRate.tax_rate_id, is_default: true },
    taxRates: [existingRate],
    onAssignDefault: vi.fn(), onChangeDefault: vi.fn(), onTaxRateCreated: vi.fn(),
  });

  it('creates a tenant rate without changing an existing client default', async () => {
    state.canCreateTaxRate = true;
    state.createRate.mockResolvedValue({ tax_rate_id: 'new-rate' });
    const props = defaultRateProps();
    render(<ClientTaxRates {...props} />);

    expect(screen.getByRole('button', { name: 'Change' })).toBeDisabled();
    fireEvent.click(await screen.findByRole('button', { name: 'New tax rate' }));
    await waitFor(() => expect(screen.getByLabelText('Tax region *')).toHaveTextContent('Test'));
    fireEvent.change(screen.getByLabelText('Tax region *'), { target: { value: 'TEST' } });
    fireEvent.change(screen.getByLabelText('Percentage (%) *'), { target: { value: '7' } });
    fireEvent.submit(document.getElementById('tax-rate-percentage')!.closest('form')!);

    await waitFor(() => expect(props.onTaxRateCreated).toHaveBeenCalledOnce());
    expect(state.createRate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      region_code: 'TEST', tax_percentage: 7,
    }));
    expect(screen.getByRole('button', { name: 'Change' })).toBeDisabled();
    expect(screen.getByText('Existing default')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Assign default rate' })).not.toBeInTheDocument();
    expect(props.onAssignDefault).not.toHaveBeenCalled();
    expect(props.onChangeDefault).not.toHaveBeenCalled();
  });

  it('allows a client editor to assign a default without rate creation permission', async () => {
    state.canUpdateClient = true;
    const props = { ...defaultRateProps(), clientTaxRate: null };
    render(<ClientTaxRates {...props} />);
    expect(await screen.findByRole('button', { name: 'New tax rate' })).toBeDisabled();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: existingRate.tax_rate_id } });
    fireEvent.click(screen.getByRole('button', { name: 'Assign default rate' }));
    await waitFor(() => expect(props.onAssignDefault).toHaveBeenCalledExactlyOnceWith(existingRate.tax_rate_id));
    expect(state.createRate).not.toHaveBeenCalled();
  });

  it('gates schedule editing and manual cycles independently and surfaces a cycle denial', async () => {
    const schedule = <ClientBillingSchedule clientId="client" initialConfig={{
      billingCycle: 'monthly', cadenceContext: CLIENT_CADENCE_SCHEDULE_CONTEXT, anchor: { dayOfMonth: 1 },
    } as never} />;
    const view = render(schedule);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit schedule' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Create next cycle' })).toBeDisabled();
    state.canCreateCycle = true;
    state.createCycle.mockResolvedValue({ permissionError: 'Cycle creation permission was revoked.' });
    view.rerender(<ClientBillingSchedule {...schedule.props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Create next cycle' }));
    await waitFor(() => expect(state.displayError).toHaveBeenCalledWith({ permissionError: 'Cycle creation permission was revoked.' }, expect.any(String)));
    expect(state.createCycle).toHaveBeenCalledWith('client');
    expect(screen.getByRole('button', { name: 'Edit schedule' })).toBeDisabled();
  });

  it('shows a server denial when an editor confirms a schedule change', async () => {
    state.canUpdateBilling = true;
    state.updateSchedule.mockResolvedValue({ permissionError: 'Schedule permission was revoked.' });
    render(<ClientBillingSchedule clientId="client" initialConfig={{
      billingCycle: 'monthly', cadenceContext: CLIENT_CADENCE_SCHEDULE_CONTEXT, anchor: { dayOfMonth: 1 },
    } as never} />);
    expect(await screen.findByRole('button', { name: 'Create next cycle' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Edit schedule' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review changes' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm & save' }));
    await waitFor(() => expect(state.displayError).toHaveBeenCalledWith(
      { permissionError: 'Schedule permission was revoked.' }, expect.any(String),
    ));
    expect(state.updateSchedule).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'client' }));
  });
});
