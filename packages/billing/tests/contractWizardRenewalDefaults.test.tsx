/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { ContractWizardData } from '../src/components/billing-dashboard/contracts/ContractWizard';

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, opts?: string | Record<string, unknown>) => {
    if (typeof opts === 'string') return opts;
    const text = typeof opts?.defaultValue === 'string' ? opts.defaultValue : key;
    return text.replace(/\{\{(\w+)\}\}/g, (match, name) => String(opts?.[name] ?? match));
  };
  const translation = { t };
  const formatters = {
    formatDate: (value: unknown) => String(value),
    formatCurrency: (value: number) => `$${value}`,
    formatNumber: (value: unknown) => String(value),
    formatRelativeTime: (value: unknown) => String(value),
  };
  return {
    useTranslation: () => translation,
    useOptionalI18n: () => ({ locale: 'en' }),
    useFormatters: () => formatters,
  };
});

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, onClose, children, footer }: { isOpen: boolean; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode }) =>
    isOpen ? (
      <div data-testid="dialog">
        <button type="button" onClick={onClose}>Close wizard</button>
        {children}
        {footer}
      </div>
    ) : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/onboarding/WizardProgress', () => ({
  WizardProgress: ({ currentStep, onStepClick }: { currentStep: number; onStepClick: (step: number) => void }) => (
    <div data-testid="wizard-progress" data-current-step={String(currentStep)}>
      <button onClick={() => onStepClick(0)}>Go to basics</button>
      <button onClick={() => onStepClick(1)}>Go to services</button>
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/onboarding/WizardNavigation', () => ({
  WizardNavigation: ({
    onNext,
    isNextDisabled,
    onSaveDraft,
    onFinish,
  }: {
    onNext: () => void;
    isNextDisabled: boolean;
    onSaveDraft: () => void;
    onFinish: () => void;
  }) => (
    <div>
      <button type="button" onClick={onNext} disabled={isNextDisabled}>
        Next
      </button>
      <button type="button" onClick={onSaveDraft}>
        Save Draft
      </button>
      <button type="button" onClick={onFinish}>
        Finish
      </button>
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({
    id,
    value,
    onChange,
  }: {
    id?: string;
    value?: Date;
    onChange: (date: Date | undefined) => void;
  }) => (
    <input
      id={id}
      value={value ? value.toISOString().slice(0, 10) : ''}
      onChange={(event) => onChange(new Date(event.target.value))}
    />
  ),
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({
    onSelect,
    selectedClientId,
  }: {
    onSelect: (id: string | null) => void;
    selectedClientId: string | null;
  }) => (
    <button
      type="button"
      data-testid="client-picker-trigger"
      data-selected={selectedClientId ?? ''}
      onClick={() => onSelect(selectedClientId === 'client-cool' ? 'client-quarterly' : 'client-cool')}
    >
      pick client
    </button>
  ),
}));

vi.mock('@alga-psa/ui/context', () => ({
  useQuickAddClient: () => ({ renderQuickAddClient: () => null }),
}));

vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/billing/hooks/useBillingEnumOptions')>()),
  useBillingFrequencyOptions: () => [{ value: 'monthly', label: 'Monthly' }],
  useFormatBillingFrequency: () => (value: string) => value,
}));

vi.mock('@alga-psa/billing/actions/contractWizardActions', () => ({
  createClientContractFromWizard: vi.fn(),
  listContractTemplatesForWizard: vi.fn(async () => []),
  getContractTemplateSnapshotForClientWizard: vi.fn(),
}));

const billingSettings = vi.hoisted(() => ({
  getDefaultBillingSettings: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/billingSettingsActions', () => ({
  getDefaultBillingSettings: billingSettings.getDefaultBillingSettings,
}));

const billingClients = vi.hoisted(() => ({
  getClientByIdForBilling: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/billingClientsActions', () => ({
  getClientByIdForBilling: billingClients.getClientByIdForBilling,
}));

type Card = 'fixed' | 'evergreen';
const CARDS: Card[] = ['fixed', 'evergreen'];
const AUTO_45 = { defaultRenewalMode: 'auto', defaultNoticePeriodDays: 45 };
const MODE_LABELS = { none: 'No renewal', manual: 'Manual renewal', auto: 'Auto renew' };

describe('ContractWizard renewal settings', () => {
  let ContractWizard: typeof import('../src/components/billing-dashboard/contracts/ContractWizard')['ContractWizard'];
  let createContract: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    // Radix Select needs these to open in jsdom.
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => false);
    Element.prototype.releasePointerCapture = vi.fn();
    ({ ContractWizard } = await import('../src/components/billing-dashboard/contracts/ContractWizard'));
    createContract = (await import('@alga-psa/billing/actions/contractWizardActions'))
      .createClientContractFromWizard as unknown as ReturnType<typeof vi.fn>;
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    billingClients.getClientByIdForBilling.mockResolvedValue({ client_id: 'client-cool', client_name: 'Cool Cars', billing_cycle: 'monthly' });
    billingSettings.getDefaultBillingSettings.mockResolvedValue({ defaultRenewalMode: 'manual', defaultNoticePeriodDays: 30 });
    createContract.mockResolvedValue({ contract_id: 'contract-1' });
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });

  const byId = (id: string) => document.getElementById(id) as HTMLInputElement;
  const noticeInput = (card: Card) => byId(`notice-period-${card}`);
  const modeSelect = (card: Card) => byId(`renewal-mode-${card}`);
  const defaultsSwitch = (card: Card) => byId(`use-tenant-renewal-defaults-${card}`);
  const setNotice = (card: Card, value: string) =>
    fireEvent.change(noticeInput(card), { target: { value } });
  const pickMode = async (card: Card, mode: keyof typeof MODE_LABELS) => {
    fireEvent.keyDown(modeSelect(card), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: MODE_LABELS[mode] }));
  };
  const summaryRow = (label: string) =>
    screen.queryByText(label, { selector: 'strong' })?.parentElement?.textContent ?? null;

  const openWizard = async (card: Card, props: Record<string, unknown> = {}) => {
    const onOpenChange = vi.fn();
    render(<ContractWizard open onOpenChange={onOpenChange} {...props} />);
    fireEvent.click(await screen.findByTestId('client-picker-trigger'));
    fireEvent.change(byId('contract_name'), { target: { value: 'Support' } });
    fireEvent.change(byId('start-date'), { target: { value: '2026-09-01' } });
    if (card === 'fixed') {
      fireEvent.change(byId('end-date'), { target: { value: '2027-08-31' } });
    }
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    return { onOpenChange };
  };

  const saveDraft = async () => {
    await act(async () => {
      fireEvent.click(screen.getByText('Save Draft'));
    });
    expect(createContract).toHaveBeenCalledTimes(1);
    return createContract.mock.calls[0][0];
  };

  const expectShown = (card: Card, mode: keyof typeof MODE_LABELS, notice: number, usingDefaults: boolean) => {
    expect(defaultsSwitch(card)).toHaveAttribute('aria-checked', String(usingDefaults));
    expect(modeSelect(card)).toHaveTextContent(MODE_LABELS[mode]);
    expect(noticeInput(card)).toHaveValue(String(notice));
    expect(summaryRow('Renewal mode:')).toContain(MODE_LABELS[mode]);
    expect(summaryRow('Notice period:')).toContain(`${notice} day`);
  };

  it('submits the 60-day notice period the user typed', async () => {
    await openWizard('evergreen');

    setNotice('evergreen', '60');

    expect(await saveDraft()).toMatchObject({
      notice_period_days: 60,
      use_tenant_renewal_defaults: false,
    });
  });

  describe.each(CARDS)('%s card', (card) => {
    it('turns tenant defaults off when the notice period is edited, and submits it', async () => {
      await openWizard(card);
      expectShown(card, 'manual', 30, true);

      setNotice(card, '60');

      expectShown(card, 'manual', 60, false);
      expect(await saveDraft()).toMatchObject({
        renewal_mode: 'manual',
        notice_period_days: 60,
        use_tenant_renewal_defaults: false,
      });
    });

    it('turns tenant defaults off when the mode is edited, keeping the tenant notice period', async () => {
      billingSettings.getDefaultBillingSettings.mockResolvedValue(AUTO_45);
      await openWizard(card);

      await pickMode(card, 'manual');

      expectShown(card, 'manual', 45, false);
      expect(await saveDraft()).toMatchObject({
        renewal_mode: 'manual',
        notice_period_days: 45,
        use_tenant_renewal_defaults: false,
      });
    });

    it('displays and submits the tenant defaults when untouched', async () => {
      billingSettings.getDefaultBillingSettings.mockResolvedValue(AUTO_45);
      await openWizard(card);

      await waitFor(() => expectShown(card, 'auto', 45, true));
      expect(await saveDraft()).toMatchObject({
        renewal_mode: 'auto',
        notice_period_days: 45,
        use_tenant_renewal_defaults: true,
      });
    });

    it('keeps the tenant mode when only the notice period is edited', async () => {
      billingSettings.getDefaultBillingSettings.mockResolvedValue(AUTO_45);
      await openWizard(card);

      setNotice(card, '60');

      expectShown(card, 'auto', 60, false);
      expect(await saveDraft()).toMatchObject({
        renewal_mode: 'auto',
        notice_period_days: 60,
        use_tenant_renewal_defaults: false,
      });
    });

    it('returns to the tenant defaults when the switch is turned back on', async () => {
      billingSettings.getDefaultBillingSettings.mockResolvedValue(AUTO_45);
      await openWizard(card);
      await pickMode(card, 'manual');
      setNotice(card, '60');

      fireEvent.click(defaultsSwitch(card));

      expectShown(card, 'auto', 45, true);
      expect(await saveDraft()).toMatchObject({
        renewal_mode: 'auto',
        notice_period_days: 45,
        use_tenant_renewal_defaults: true,
      });
    });
  });

  it('keeps the shown values when the switch is turned off by hand', async () => {
    billingSettings.getDefaultBillingSettings.mockResolvedValue(AUTO_45);
    await openWizard('evergreen');

    fireEvent.click(defaultsSwitch('evergreen'));

    expectShown('evergreen', 'auto', 45, false);
    expect(await saveDraft()).toMatchObject({
      renewal_mode: 'auto',
      notice_period_days: 45,
      use_tenant_renewal_defaults: false,
    });
  });

  it('blocks an emptied override, and stops blocking once defaults apply again', async () => {
    await openWizard('evergreen');
    setNotice('evergreen', '');

    fireEvent.click(screen.getByText('Save Draft'));
    expect(screen.getByText('Notice period must be a whole number of days')).toBeInTheDocument();
    expect(createContract).not.toHaveBeenCalled();

    fireEvent.click(defaultsSwitch('evergreen'));
    expect(await saveDraft()).toMatchObject({
      notice_period_days: 30,
      use_tenant_renewal_defaults: true,
    });
  });

  it.each([
    ['untouched', undefined, 'auto', 45, true],
    ['edited', '60', 'auto', 60, false],
  ] as const)('shows the values it will save on the review step (%s)', async (_name, typed, mode, notice, usingDefaults) => {
    billingSettings.getDefaultBillingSettings.mockResolvedValue(AUTO_45);
    await openWizard('evergreen');
    if (typed) setNotice('evergreen', typed);

    for (let i = 0; i < 5; i += 1) fireEvent.click(screen.getByText('Next'));

    expect(screen.getByText(MODE_LABELS[mode])).toBeInTheDocument();
    expect(screen.getByText(`${notice} days`)).toBeInTheDocument();
    expect(await saveDraft()).toMatchObject({
      renewal_mode: mode,
      notice_period_days: notice,
      use_tenant_renewal_defaults: usingDefaults,
    });
  });

  it('keeps the saved override of a resumed draft', async () => {
    billingSettings.getDefaultBillingSettings.mockResolvedValue(AUTO_45);
    const editingContract: Partial<ContractWizardData> = {
      contract_id: 'draft-1',
      is_draft: true,
      client_id: 'client-cool',
      contract_name: 'Resumed',
      start_date: '2026-09-01',
      billing_frequency: 'monthly',
      currency_code: 'USD',
      renewal_mode: 'manual',
      notice_period_days: 90,
      use_tenant_renewal_defaults: false,
      fixed_lines: [],
      product_services: [],
      hourly_services: [],
      enable_proration: true,
    };
    render(<ContractWizard open onOpenChange={vi.fn()} editingContract={editingContract as ContractWizardData} />);
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());

    expectShown('evergreen', 'manual', 90, false);
    expect(await saveDraft()).toMatchObject({
      renewal_mode: 'manual',
      notice_period_days: 90,
      use_tenant_renewal_defaults: false,
    });
  });

  it('does not let late defaults overwrite an edit', async () => {
    let resolveSettings!: (settings: unknown) => void;
    billingSettings.getDefaultBillingSettings.mockReturnValue(new Promise((resolve) => { resolveSettings = resolve; }));
    await openWizard('evergreen');
    setNotice('evergreen', '60');

    await act(async () => resolveSettings(AUTO_45));

    // The untouched mode takes the tenant default; the typed notice stays.
    expectShown('evergreen', 'auto', 60, false);
    expect(await saveDraft()).toMatchObject({
      renewal_mode: 'auto',
      notice_period_days: 60,
      use_tenant_renewal_defaults: false,
    });
  });

  it('waits for the defaults when saving before they arrive', async () => {
    let resolveSettings!: (settings: unknown) => void;
    billingSettings.getDefaultBillingSettings.mockReturnValue(new Promise((resolve) => { resolveSettings = resolve; }));
    await openWizard('evergreen');

    fireEvent.click(screen.getByText('Save Draft'));
    expect(createContract).not.toHaveBeenCalled();
    await act(async () => resolveSettings(AUTO_45));

    expect(createContract.mock.calls[0][0]).toMatchObject({ renewal_mode: 'auto', notice_period_days: 45 });
  });

  it('does not count loading the defaults as an unsaved change', async () => {
    billingSettings.getDefaultBillingSettings.mockResolvedValue(AUTO_45);
    const onOpenChange = vi.fn();
    render(<ContractWizard open onOpenChange={onOpenChange} />);
    await waitFor(() => expect(modeSelect('evergreen')).toHaveTextContent('Auto renew'));
    expect(defaultsSwitch('evergreen')).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(screen.getByText('Close wizard'));

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it.each([
    ['throws', () => Promise.reject(new Error('offline'))],
    ['returns a permission error', () => Promise.resolve({ permissionError: 'Permission denied' })],
    ['returns an action error', () => Promise.resolve({ actionError: 'Could not read settings' })],
  ])('uses manual and 30 days when loading the defaults %s', async (_name, load) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    billingSettings.getDefaultBillingSettings.mockImplementation(load);
    await openWizard('evergreen');

    expectShown('evergreen', 'manual', 30, true);
    expect(await saveDraft()).toMatchObject({
      renewal_mode: 'manual',
      notice_period_days: 30,
      use_tenant_renewal_defaults: true,
    });
  });
});
