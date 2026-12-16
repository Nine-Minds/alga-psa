/**
 * @vitest-environment jsdom
 *
 * End-to-end wizard coverage for the client identity path: the picker commits a
 * canonical client id, the id survives step navigation into Review & Create,
 * the review resolves and shows the client, and the id reaches the draft
 * submission payload unchanged.
 *
 * The lower-level picker/date seams are mocked; the real ContractBasicsStep,
 * ReviewContractStep, and ContractWizard are exercised.
 */
import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, opts?: string | { defaultValue?: string; [key: string]: unknown }) => {
    if (typeof opts === 'string') return opts;
    return typeof opts?.defaultValue === 'string'
      ? opts.defaultValue.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(opts[name] ?? ''))
      : key;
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
  Dialog: ({ isOpen, children, footer }: { isOpen: boolean; children: React.ReactNode; footer?: React.ReactNode }) =>
    isOpen ? (
      <div data-testid="dialog">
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

vi.mock('@alga-psa/billing/actions/billingSettingsActions', () => ({
  getDefaultBillingSettings: vi.fn(async () => ({
    defaultRenewalMode: 'manual',
    defaultNoticePeriodDays: 30,
    defaultCurrencyCode: 'USD',
  })),
}));

const billingClients = vi.hoisted(() => ({
  getClientByIdForBilling: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/billingClientsActions', () => ({
  getClientByIdForBilling: billingClients.getClientByIdForBilling,
}));

describe('ContractWizard client identity', () => {
  let ContractWizard: typeof import('../src/components/billing-dashboard/contracts/ContractWizard')['ContractWizard'];

  beforeAll(async () => {
    ({ ContractWizard } = await import('../src/components/billing-dashboard/contracts/ContractWizard'));
  }, 60_000);

  beforeEach(() => {
    document.body.removeAttribute('data-scroll-locked');
    document.body.removeAttribute('style');
    cleanup();
    vi.clearAllMocks();
    billingClients.getClientByIdForBilling.mockResolvedValue({ client_id: 'client-cool', client_name: 'Cool Cars', billing_cycle: 'monthly' });
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });

  it('carries the selected client through navigation into review and submission', async () => {
    const { createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions');
    (createClientContractFromWizard as any).mockResolvedValue({ contract_id: 'contract-1' });

    render(<ContractWizard open={true} onOpenChange={vi.fn()} />);

    const user = userEvent.setup();
    const picker = await screen.findByTestId('client-picker-trigger');
    expect(picker).toHaveAttribute('data-selected', '');

    await act(async () => {
      await user.click(picker);
    });

    // The picker commit reaches wizard state as the canonical id.
    await waitFor(() => {
      expect(screen.getByTestId('client-picker-trigger')).toHaveAttribute('data-selected', 'client-cool');
    });

    const contractName = document.getElementById('contract_name') as HTMLInputElement;
    const startDate = document.getElementById('start-date') as HTMLInputElement;
    fireEvent.change(contractName, { target: { value: 'Cool Cars Support' } });
    fireEvent.change(startDate, { target: { value: '2026-09-01' } });

    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        await user.click(screen.getByText('Next'));
      });
    }

    // Review & Create projects the chosen client name from the canonical id.
    expect(await screen.findByText('Cool Cars')).toBeInTheDocument();
    expect(screen.queryByText('Not selected')).not.toBeInTheDocument();

    await act(async () => {
      await user.click(screen.getByText('Save Draft'));
    });

    await waitFor(() => {
      expect(createClientContractFromWizard).toHaveBeenCalledTimes(1);
    });

    const [submission, options] = (createClientContractFromWizard as any).mock.calls[0];
    expect(submission.client_id).toBe('client-cool');
    expect(options).toEqual({ isDraft: true });
  });

  it('waits for a quarterly client lookup before leaving Basics and submits its cycle', async () => {
    let resolveClient!: (client: unknown) => void;
    billingClients.getClientByIdForBilling.mockReturnValue(new Promise(resolve => { resolveClient = resolve; }));
    const { createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions');
    (createClientContractFromWizard as any).mockResolvedValue({ contract_id: 'contract-2' });
    render(<ContractWizard open onOpenChange={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('client-picker-trigger'));
    fireEvent.change(document.getElementById('contract_name')!, { target: { value: 'Quarterly Support' } });
    fireEvent.change(document.getElementById('start-date')!, { target: { value: '2026-09-01' } });
    expect(screen.getByText('Next')).toBeDisabled();
    fireEvent.click(screen.getByText('Next'));
    fireEvent.click(screen.getByText('Save Draft'));
    expect(screen.getByTestId('wizard-progress')).toHaveAttribute('data-current-step', '0');
    expect(createClientContractFromWizard).not.toHaveBeenCalled();

    await act(async () => resolveClient({ client_id: 'client-cool', client_name: 'Cool Cars', billing_cycle: 'quarterly' }));
    expect(screen.getByText('Next')).toBeEnabled();
    expect(screen.getByText("Lines follow the client's billing schedule (quarterly).")).toBeInTheDocument();
    for (let i = 0; i < 5; i += 1) fireEvent.click(screen.getByText('Next'));
    fireEvent.click(screen.getByText('Save Draft'));
    await waitFor(() => expect(createClientContractFromWizard).toHaveBeenCalledTimes(1));
    expect((createClientContractFromWizard as any).mock.calls[0][0]).toMatchObject({ client_id: 'client-cool', billing_frequency: 'quarterly' });
  });

  it('blocks revisiting a completed step until the newly selected client resolves', async () => {
    render(<ContractWizard open onOpenChange={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('client-picker-trigger'));
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    fireEvent.change(document.getElementById('contract_name')!, { target: { value: 'Support' } });
    fireEvent.change(document.getElementById('start-date')!, { target: { value: '2026-09-01' } });
    fireEvent.click(screen.getByText('Next'));
    expect(screen.getByTestId('wizard-progress')).toHaveAttribute('data-current-step', '1');
    fireEvent.click(screen.getByText('Go to basics'));
    let resolveClient!: (client: unknown) => void;
    billingClients.getClientByIdForBilling.mockReturnValue(new Promise(resolve => { resolveClient = resolve; }));
    fireEvent.click(screen.getByTestId('client-picker-trigger'));
    fireEvent.click(screen.getByText('Go to services'));
    expect(screen.getByTestId('wizard-progress')).toHaveAttribute('data-current-step', '0');
    await act(async () => resolveClient({ client_id: 'client-quarterly', billing_cycle: 'quarterly' }));
    fireEvent.click(screen.getByText('Go to services'));
    expect(screen.getByTestId('wizard-progress')).toHaveAttribute('data-current-step', '1');
  });

  it.each(['pending', 'forbidden', 'failed'])('clears the previous cycle on a client switch with a %s lookup', async (outcome) => {
    const { createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions');
    render(<ContractWizard open onOpenChange={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('client-picker-trigger'));
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    if (outcome === 'pending') billingClients.getClientByIdForBilling.mockReturnValue(new Promise(() => {}));
    if (outcome === 'forbidden') billingClients.getClientByIdForBilling.mockResolvedValue({ client_id: 'client-quarterly', client_name: 'Quarterly Client' });
    if (outcome === 'failed') billingClients.getClientByIdForBilling.mockRejectedValue(new Error('Lookup failed'));
    fireEvent.click(screen.getByTestId('client-picker-trigger'));
    expect(screen.queryByText("Lines follow the client's billing schedule (monthly).")).not.toBeInTheDocument();
    expect(screen.getByText('Next')).toBeDisabled();
    fireEvent.click(screen.getByText('Save Draft'));
    expect(createClientContractFromWizard).not.toHaveBeenCalled();
    if (outcome !== 'pending') {
      expect(await screen.findByText(/billing schedule could not be read/)).toBeInTheDocument();
      expect(screen.getByText('Next')).toBeDisabled();
    }
  });
});
