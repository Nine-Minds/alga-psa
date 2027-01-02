/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';

// Stable t()/formatters so hooks that list `t` in effect dependencies do not
// re-run on every render (react-i18next's no-instance fallback returns an
// unstable t, which sends ContractWizard's mount effect into a render loop).
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, opts?: string | Record<string, unknown>) => {
    if (typeof opts === 'string') return opts;
    const template = typeof opts?.defaultValue === 'string' ? opts.defaultValue : key;
    return template.replace(/{{(\w+)}}/g, (token, field) => String(opts?.[field] ?? token));
  };
  const translation = { t };
  const formatters = {
    formatDate: (value: unknown) => String(value),
    formatCurrency: (value: number) => `$${value}`,
  };
  return {
    useOptionalI18n: () => undefined,
    useTranslation: () => translation,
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
  WizardProgress: ({ currentStep }: { currentStep: number }) => (
    <div data-testid="wizard-progress" data-current-step={String(currentStep)} />
  ),
}));

vi.mock('@alga-psa/ui/components/onboarding/WizardNavigation', () => ({
  WizardNavigation: ({
    onNext,
    isNextDisabled,
    onBack,
    onSaveDraft,
    onFinish,
  }: {
    onNext: () => void;
    isNextDisabled: boolean;
    onBack: () => void;
    onSaveDraft: () => void;
    onFinish: () => void;
  }) => (
    <div>
      <button type="button" onClick={onBack}>
        Back
      </button>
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

vi.mock('../src/components/billing-dashboard/contracts/wizard-steps/ContractBasicsStep', () => ({
  ContractBasicsStep: ({
    data,
    updateData,
    onTemplateSelect,
  }: {
    data: any;
    updateData: (next: Record<string, unknown>) => void;
    onTemplateSelect?: (templateId: string | null) => void;
  }) => (
    <div
      data-testid="step-contract-basics"
      data-client-id={data.client_id ?? ''}
      data-contract-name={data.contract_name ?? ''}
      data-start-date={data.start_date ?? ''}
      data-end-date={data.end_date ?? ''}
    >
      <button
        type="button"
        onClick={() =>
          updateData({
            client_id: 'client-1',
            contract_name: 'Seeded Contract',
            start_date: '2026-01-01',
            billing_frequency: 'monthly',
            currency_code: 'USD',
            fixed_lines: [{ line_key: 'line-1', enable_proration: false, base_rate: 10000, services: [{ service_id: 'svc-1', quantity: 1, pricing_basis: 'bundle' }] }],
          })
        }
      >
        Seed valid basics
      </button>
      <button type="button" onClick={() => onTemplateSelect?.('template-1')}>
        Apply Template
      </button>
      <button type="button" onClick={() => updateData({ billing_timing: 'arrears' })}>
        Set Basics Timing Arrears
      </button>
      <button type="button" onClick={() => updateData({ billing_timing: 'advance' })}>
        Set Basics Timing Advance
      </button>
    </div>
  ),
}));

vi.mock('../src/components/billing-dashboard/contracts/wizard-steps/FixedFeeServicesStep', () => ({
  FixedFeeServicesStep: ({
    data,
    updateData,
  }: {
    data: any;
    updateData: (next: Record<string, unknown>) => void;
  }) => (
    <div
      data-testid="step-fixed-fee"
      data-fixed-services-count={String((data.fixed_lines ?? []).flatMap((line: any) => line.services).length)}
      data-cadence-owner={data.cadence_owner ?? 'client'}
      data-billing-timing={data.billing_timing ?? 'arrears'}
      data-enable-proration={String(Boolean(data.enable_proration))}
    >
      <button
        type="button"
        onClick={() => updateData({ enable_proration: !data.enable_proration })}
      >
        Toggle Partial-Period Adjustment
      </button>
    </div>
  ),
}));

vi.mock('../src/components/billing-dashboard/contracts/wizard-steps/ProductsStep', () => ({
  ProductsStep: ({ data }: { data: any }) => (
    <div data-testid="step-products" data-product-services-count={String((data.product_services ?? []).length)} />
  ),
}));

vi.mock('../src/components/billing-dashboard/contracts/wizard-steps/HourlyServicesStep', () => ({
  HourlyServicesStep: ({ data }: { data: any }) => (
    <div data-testid="step-hourly" data-hourly-services-count={String((data.hourly_services ?? []).length)} />
  ),
}));

vi.mock('../src/components/billing-dashboard/contracts/wizard-steps/UsageBasedServicesStep', () => ({
  UsageBasedServicesStep: ({ data }: { data: any }) => (
    <div data-testid="step-usage" data-usage-services-count={String((data.usage_services ?? []).length)} />
  ),
}));

vi.mock('../src/components/billing-dashboard/contracts/wizard-steps/ReviewContractStep', () => ({
  ReviewContractStep: ({ data }: { data: any }) => (
    <div
      data-testid="step-review"
      data-contract-name={data.contract_name ?? ''}
      data-fixed-services-count={String((data.fixed_lines ?? []).flatMap((line: any) => line.services).length)}
      data-product-services-count={String((data.product_services ?? []).length)}
      data-hourly-services-count={String((data.hourly_services ?? []).length)}
      data-usage-services-count={String((data.usage_services ?? []).length)}
      data-cadence-owner={data.cadence_owner ?? 'client'}
      data-billing-timing={data.billing_timing ?? 'arrears'}
    />
  ),
}));

vi.mock('@alga-psa/billing/actions/contractWizardActions', () => ({
  createClientContractFromWizard: vi.fn(),
  listContractTemplatesForWizard: vi.fn(async () => []),
  getContractTemplateLinesForClientWizard: vi.fn(),
}));

vi.mock('../src/components/billing-dashboard/contracts/wizard-steps/TemplateLinesStep', () => ({
  TemplateLinesStep: ({
    view,
    edits,
    onChange,
  }: {
    view: any;
    edits: any[];
    onChange: (next: any[]) => void;
  }) => (
    <div
      data-testid="step-template-lines"
      data-line-count={String(view?.lines?.length ?? 0)}
      data-currency={view?.currency_code ?? ''}
    >
      <button
        type="button"
        onClick={() =>
          onChange([...edits, { template_line_id: 'tl-2', line_name: 'Renamed hourly line' }])
        }
      >
        Edit second line
      </button>
    </div>
  ),
  TemplateLinesReview: () => <div data-testid="step-template-review" />,
}));

vi.mock('@alga-psa/billing/actions/billingSettingsActions', () => ({
  getDefaultBillingSettings: vi.fn(async () => ({
    defaultRenewalMode: 'manual',
    defaultNoticePeriodDays: 30,
  })),
}));

vi.mock('@alga-psa/billing/actions/billingClientsActions', () => ({
  getClientByIdForBilling: vi.fn(async (clientId: string) => ({ client_id: clientId, billing_cycle: 'monthly' })),
}));

vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  getPublishedHourlyCatalogRates: vi.fn(async (ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, id === 'unpriced-hourly' ? null : 13700])),
  ),
  getServiceCatalogRatesForCurrency: vi.fn(async (ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, 10000])),
  ),
  getServiceCatalogCostInfo: vi.fn(async (ids: string[]) => ({
    canViewCost: false,
    items: Object.fromEntries(ids.map((id) => [id, { default_rate: 0, cost: null, cost_currency: null }])),
  })),
}));

describe('ContractWizard resume behavior', () => {
  // Imported once here rather than inside each test. Compiling ContractWizard
  // and its inlined next-auth/@auth/core/next deps is expensive, and doing it
  // in the first test charged that compile to that test's timeout budget —
  // which is what tipped it over 20s under CI's parallel library runs.
  let ContractWizard: typeof import('../src/components/billing-dashboard/contracts/ContractWizard')['ContractWizard'];

  // 60s, not the 10s vitest hookTimeout default: this compiles the component's
  // whole module graph (including the next-auth/@auth/core/next deps the config
  // inlines) exactly once. The config raises testTimeout to 20s but leaves
  // hookTimeout at its default, so a bare hook has *less* budget than a test.
  beforeAll(async () => {
    ({ ContractWizard } = await import('../src/components/billing-dashboard/contracts/ContractWizard'));
  }, 60_000);

  beforeEach(() => {
    document.body.removeAttribute('data-scroll-locked');
    document.body.removeAttribute('style');
    cleanup();
    vi.clearAllMocks();
  });

  // Tear down immediately after each test rather than at the start of the next.
  // A test that fails or times out otherwise leaves its tree mounted, and the
  // following test then finds two of every testid.
  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });

  it('starts at Step 1 (Contract Basics) when opened (T033)', async () => {
    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('step-contract-basics')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('step-fixed-fee')).not.toBeInTheDocument();
  });

  it('step 1 shows pre-populated client selection from draft (T034)', async () => {
    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-99',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    const step = await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    expect(step).toHaveAttribute('data-client-id', 'client-99');
  });

  it('step 1 shows pre-populated contract name from draft (T035)', async () => {
    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Name',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    const step = await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    expect(step).toHaveAttribute('data-contract-name', 'Draft Name');
  });

  it('step 1 shows pre-populated dates from draft (T036)', async () => {
    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          end_date: '2026-12-31',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    const step = await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    expect(step).toHaveAttribute('data-start-date', '2026-01-01');
    expect(step).toHaveAttribute('data-end-date', '2026-12-31');
  });

  it('step 2 (Fixed Fee) shows pre-populated services from draft (T037)', async () => {
    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [{ line_key: 'line-1', enable_proration: false, base_rate: 10000, services: [
            { service_id: 'svc-1', quantity: 1, pricing_basis: 'bundle' },
            { service_id: 'svc-2', quantity: 2, pricing_basis: 'bundle' },
          ] }],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    await act(async () => {
      await user.click(screen.getByText('Next'));
    });

    const step = await screen.findByTestId('step-fixed-fee');
    expect(step).toHaveAttribute('data-fixed-services-count', '2');
  });

  it('preserves cadence_owner from resumed drafts across fixed-fee step transitions (T113)', async () => {
    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          cadence_owner: 'contract',
          billing_timing: 'advance',
          enable_proration: false,
          fixed_lines: [{ line_key: 'line-1', enable_proration: false, base_rate: 10000, services: [{ service_id: 'svc-1', quantity: 1, pricing_basis: 'bundle' }] }],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    await act(async () => {
      await user.click(screen.getByText('Next'));
    });

    const fixedStep = await screen.findByTestId('step-fixed-fee');
    expect(fixedStep).toHaveAttribute('data-cadence-owner', 'contract');

    await act(async () => {
      await user.click(screen.getByText('Next'));
    });
    await act(async () => {
      await user.click(screen.getByText('Back'));
    });

    expect(await screen.findByTestId('step-fixed-fee')).toHaveAttribute('data-cadence-owner', 'contract');
  });

  it('step 3 (Products) shows pre-populated products from draft (T038)', async () => {
    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [],
          product_services: [
            { service_id: 'prod-1', quantity: 1 },
            { service_id: 'prod-2', quantity: 2 },
          ],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    await act(async () => {
      await user.click(screen.getByText('Next'));
    });
    await act(async () => {
      await user.click(screen.getByText('Next'));
    });

    const step = await screen.findByTestId('step-products');
    expect(step).toHaveAttribute('data-product-services-count', '2');
  });

  it('step 4 (Hourly) shows pre-populated hourly services from draft (T039)', async () => {
    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [],
          product_services: [],
          hourly_services: [
            { service_id: 'hr-1' },
            { service_id: 'hr-2' },
          ],
          usage_services: [],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    await act(async () => {
      await user.click(screen.getByText('Next'));
    });
    await act(async () => {
      await user.click(screen.getByText('Next'));
    });
    await act(async () => {
      await user.click(screen.getByText('Next'));
    });

    const step = await screen.findByTestId('step-hourly');
    expect(step).toHaveAttribute('data-hourly-services-count', '2');
  });

  it.each(['missing', 'delayed', 'rejected'] as const)(
    'handles a %s inherited hourly catalog lookup', async (lookup) => {
      const { getPublishedHourlyCatalogRates } = await import('@alga-psa/billing/actions/serviceActions');
      let finishLookup!: (rates: Record<string, number | null>) => void;
      if (lookup === 'delayed') {
        vi.mocked(getPublishedHourlyCatalogRates).mockReturnValueOnce(
          new Promise((resolve) => { finishLookup = resolve; }),
        );
      } else if (lookup === 'rejected') {
        vi.mocked(getPublishedHourlyCatalogRates).mockRejectedValueOnce(new Error('Catalog unavailable'));
      }
      render(
        <ContractWizard open onOpenChange={vi.fn()} editingContract={{
          contract_id: 'contract-1', is_draft: true, client_id: 'client-1', contract_name: 'Unpriced',
          start_date: '2026-01-01', billing_frequency: 'monthly', currency_code: 'JPY', enable_proration: false,
          fixed_lines: [], product_services: [], usage_services: [],
          hourly_services: [{ service_id: 'unpriced-hourly', service_name: 'Support', follows_catalog_hourly_rate: true }],
        }} />,
      );

      await screen.findByTestId('step-contract-basics');
      await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
      const user = userEvent.setup();
      for (let i = 0; i < 4; i++) {
        await act(async () => { await user.click(screen.getByText('Next')); });
      }
      expect(screen.getByTestId('step-hourly')).toBeInTheDocument();
      expect(screen.queryByTestId('step-usage')).toBeNull();
      const missing = 'Enter an hourly rate for Support or publish a current JPY catalog price.';
      if (lookup === 'missing') {
        expect(screen.getByText(missing)).toBeInTheDocument();
      } else {
        expect(screen.queryByText(missing)).toBeNull();
        expect(screen.getByRole('status')).toHaveTextContent(lookup === 'delayed'
          ? 'Checking published hourly catalog prices'
          : 'Hourly catalog prices could not be verified');
        if (lookup === 'delayed') {
          await act(async () => { finishLookup({ 'unpriced-hourly': 125 }); });
          await act(async () => { await user.click(screen.getByText('Next')); });
          expect(screen.getByTestId('step-usage')).toBeInTheDocument();
        }
      }
    },
  );

  it('step 5 (Usage) shows pre-populated usage services from draft (T040)', async () => {
    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [],
          product_services: [],
          hourly_services: [],
          usage_services: [
            { service_id: 'u-1' },
            { service_id: 'u-2' },
            { service_id: 'u-3' },
          ],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        await user.click(screen.getByText('Next'));
      });
    }

    const step = await screen.findByTestId('step-usage');
    expect(step).toHaveAttribute('data-usage-services-count', '3');
  });

  it('step 6 (Review) shows complete draft data for review (T041)', async () => {
    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [{ line_key: 'line-1', enable_proration: false, base_rate: 10000, services: [{ service_id: 'svc-1', quantity: 1, pricing_basis: 'bundle' }] }],
          product_services: [{ service_id: 'prod-1', quantity: 1 }],
          hourly_services: [{ service_id: 'hr-1' }],
          usage_services: [{ service_id: 'u-1' }],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await user.click(screen.getByText('Next'));
      });
    }

    const step = await screen.findByTestId('step-review');
    expect(step).toHaveAttribute('data-contract-name', 'Draft Alpha');
    expect(step).toHaveAttribute('data-fixed-services-count', '1');
    expect(step).toHaveAttribute('data-product-services-count', '1');
    expect(step).toHaveAttribute('data-hourly-services-count', '1');
    expect(step).toHaveAttribute('data-usage-services-count', '1');
  });

  it('clicking Save Draft in resumed wizard updates existing draft (T042)', async () => {
    const { createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions');
    (createClientContractFromWizard as any).mockResolvedValue({ contract_id: 'contract-1' });

    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    await act(async () => {
      await user.click(screen.getByText('Save Draft'));
    });

    await waitFor(() => {
      expect(createClientContractFromWizard).toHaveBeenCalled();
    });

    const [submission, options] = (createClientContractFromWizard as any).mock.calls[0];
    expect(submission.contract_id).toBe('contract-1');
    expect(options).toEqual({ isDraft: true });
  });

  it('resaving a resumed draft preserves cadence_owner and partial-period defaults in the emitted draft payload', async () => {
    const { createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions');
    (createClientContractFromWizard as any).mockResolvedValue({ contract_id: 'contract-1' });

    const onComplete = vi.fn();
    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        onComplete={onComplete}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          cadence_owner: 'contract',
          billing_timing: 'advance',
          enable_proration: false,
          fixed_lines: [{ line_key: 'line-1', enable_proration: false, base_rate: 10000, services: [{ service_id: 'svc-1', quantity: 1, pricing_basis: 'bundle' }] }],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    await act(async () => {
      await user.click(screen.getByText('Next'));
    });

    const fixedStep = await screen.findByTestId('step-fixed-fee');
    expect(fixedStep).toHaveAttribute('data-cadence-owner', 'contract');
    expect(fixedStep).toHaveAttribute('data-billing-timing', 'advance');
    expect(fixedStep).toHaveAttribute('data-enable-proration', 'false');

    await act(async () => {
      await user.click(screen.getByText('Toggle Partial-Period Adjustment'));
      await user.click(screen.getByText('Save Draft'));
    });

    await waitFor(() => {
      expect(onComplete).toHaveBeenCalled();
    });

    const [draftPayload] = onComplete.mock.calls.at(-1)!;
    expect(draftPayload).toMatchObject({
      contract_id: 'contract-1',
      is_draft: true,
      cadence_owner: 'contract',
      billing_timing: 'advance',
      enable_proration: true,
    });
  });

  it('template mode: loads the per-line view, sends template_id + per-line edits and no flat per-type payload (T236)', async () => {
    const {
      createClientContractFromWizard,
      getContractTemplateLinesForClientWizard,
    } = await import('@alga-psa/billing/actions/contractWizardActions');
    (createClientContractFromWizard as any).mockResolvedValue({ contract_id: 'contract-template' });
    const noAmount = { slot_key: 'k', template_amount: null, amount: null, catalog_amount: null, required: false };
    const unpricedLineFields = { base_rate: noAmount, overtime_rate: noAmount, bucket_pools: [] };
    const unpricedServiceFields = { rate: noAmount, overtime_rate: noAmount, bucket_overage_rate: noAmount };
    (getContractTemplateLinesForClientWizard as any).mockResolvedValue({
      template_id: 'template-1',
      contract_name: 'Template Contract',
      description: null,
      billing_frequency: 'monthly',
      currency_code: 'EUR',
      lines: [
        { template_line_id: 'tl-1', line_name: 'Fixed A', line_type: 'Fixed', billing_frequency: 'monthly', ...unpricedLineFields, services: [{ service_id: 'svc-a', ...unpricedServiceFields }] },
        { template_line_id: 'tl-2', line_name: 'Hourly B', line_type: 'Hourly', billing_frequency: 'weekly', ...unpricedLineFields, services: [{ service_id: 'svc-b', ...unpricedServiceFields }] },
      ],
    });

    render(<ContractWizard open={true} onOpenChange={vi.fn()} />);

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    await act(async () => {
      await user.click(screen.getByText('Seed valid basics'));
      await user.click(screen.getByText('Apply Template'));
    });

    await waitFor(() => {
      expect(getContractTemplateLinesForClientWizard).toHaveBeenCalledWith('template-1', 'client-1', null);
    });

    // Template mode collapses the per-type steps into one per-line step.
    await act(async () => {
      await user.click(screen.getByText('Next'));
    });
    const linesStep = await screen.findByTestId('step-template-lines');
    expect(linesStep).toHaveAttribute('data-line-count', '2');
    expect(linesStep).toHaveAttribute('data-currency', 'EUR');
    expect(screen.queryByTestId('step-fixed-fee')).not.toBeInTheDocument();

    await act(async () => {
      await user.click(screen.getByText('Edit second line'));
      await user.click(screen.getByText('Save Draft'));
    });

    await waitFor(() => {
      expect(createClientContractFromWizard).toHaveBeenCalledTimes(1);
    });

    const [submission, options] = (createClientContractFromWizard as any).mock.calls[0];
    expect(options).toEqual({ isDraft: true });
    expect(submission).toMatchObject({
      template_id: 'template-1',
      template_lines: [{ template_line_id: 'tl-2', line_name: 'Renamed hourly line' }],
      fixed_lines: [],
      hourly_services: [],
      usage_services: [],
      product_services: [],
    });
  });

  it('save draft does not create a duplicate contract (T043)', async () => {
    const { createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions');
    (createClientContractFromWizard as any).mockResolvedValue({ contract_id: 'contract-99' });

    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-99',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    await act(async () => {
      await user.click(screen.getByText('Save Draft'));
    });

    await waitFor(() => {
      expect(createClientContractFromWizard).toHaveBeenCalledTimes(1);
    });

    const [submission] = (createClientContractFromWizard as any).mock.calls[0];
    expect(submission.contract_id).toBe('contract-99');
  });

  it('save draft preserves the original contract_id (T044)', async () => {
    const { createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions');
    (createClientContractFromWizard as any).mockResolvedValue({ contract_id: 'contract-1' });

    const onComplete = vi.fn();
    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        onComplete={onComplete}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    await act(async () => {
      await user.click(screen.getByText('Save Draft'));
    });

    await waitFor(() => {
      expect(onComplete).toHaveBeenCalled();
    });

    const [data] = onComplete.mock.calls[0];
    expect(data.contract_id).toBe('contract-1');
  });

  it("completing resumed wizard sets contract status to 'active' (T045)", async () => {
    const { createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions');
    (createClientContractFromWizard as any).mockResolvedValue({ contract_id: 'contract-1' });

    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [{ line_key: 'line-1', enable_proration: false, base_rate: 10000, services: [{ service_id: 'svc-1', quantity: 1, pricing_basis: 'bundle' }] }],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await user.click(screen.getByText('Next'));
      });
    }
    await screen.findByTestId('step-review');

    await act(async () => {
      await user.click(screen.getByText('Finish'));
    });

    await waitFor(() => {
      expect(createClientContractFromWizard).toHaveBeenCalled();
    });

    const [submission, options] = (createClientContractFromWizard as any).mock.calls[0];
    expect(submission.contract_id).toBe('contract-1');
    expect(options).toBeUndefined();
  });

  it('completing resumed wizard sets is_active to true (T046)', async () => {
    const { createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions');
    (createClientContractFromWizard as any).mockResolvedValue({ contract_id: 'contract-1' });

    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [{ line_key: 'line-1', enable_proration: false, base_rate: 10000, services: [{ service_id: 'svc-1', quantity: 1, pricing_basis: 'bundle' }] }],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await user.click(screen.getByText('Next'));
      });
    }
    await screen.findByTestId('step-review');

    await act(async () => {
      await user.click(screen.getByText('Finish'));
    });

    await waitFor(() => {
      expect(createClientContractFromWizard).toHaveBeenCalled();
    });

    const [_submission, options] = (createClientContractFromWizard as any).mock.calls[0];
    expect(options).toBeUndefined();
  });

  it('saves a mixed quote draft without moving matching lines or losing metered frequency', async () => {
    const { createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions');
    (createClientContractFromWizard as any).mockResolvedValue({ contract_id: 'contract-1' });
    const fixed = (line_key: string, cadence_owner: 'client' | 'contract', billing_frequency: string) => ({
      line_key, cadence_owner, billing_frequency, enable_proration: false, base_rate: 90000,
      services: [{ service_id: line_key, quantity: 1, pricing_basis: 'bundle' as const }],
    });
    render(<ContractWizard open onOpenChange={vi.fn()} editingContract={{
      contract_id: 'contract-1', is_draft: true, client_id: 'client-1', client_billing_cycle: 'monthly',
      contract_name: 'Mixed quote', start_date: '2026-01-01', billing_frequency: 'monthly',
      currency_code: 'USD', cadence_owner: 'client', enable_proration: false,
      fixed_lines: [fixed('monthly', 'client', 'monthly'), fixed('annual', 'contract', 'annually')],
      product_services: [], usage_services: [],
      hourly_services: [{ service_id: 'hours', cadence_owner: 'contract', billing_frequency: 'quarterly', hourly_rate: 15000 }],
    }} />);
    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    await userEvent.click(screen.getByText('Save Draft'));
    await waitFor(() => expect(createClientContractFromWizard).toHaveBeenCalled());
    const payload = (createClientContractFromWizard as any).mock.calls.at(-1)[0];
    expect(payload.fixed_lines).toMatchObject([
      { cadence_owner: 'client', billing_frequency: 'monthly' },
      { cadence_owner: 'contract', billing_frequency: 'annually' },
    ]);
    expect(payload.hourly_services[0]).toMatchObject({ cadence_owner: 'contract', billing_frequency: 'quarterly', hourly_rate: 15000 });
  });

  it('allows contract cadence to proceed when the client cycle cannot be read', async () => {
    const { getClientByIdForBilling } = await import('@alga-psa/billing/actions/billingClientsActions');
    vi.mocked(getClientByIdForBilling).mockResolvedValueOnce({ client_id: 'client-1', billing_cycle: null } as any);
    render(<ContractWizard open onOpenChange={vi.fn()} editingContract={{
      contract_id: 'contract-1', is_draft: true, client_id: 'client-1',
      contract_name: 'Quarterly agreement', start_date: '2026-01-01',
      billing_frequency: 'quarterly', cadence_owner: 'contract', currency_code: 'USD',
      enable_proration: false, fixed_lines: [], hourly_services: [], usage_services: [], product_services: [],
    }} />);
    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    await userEvent.setup().click(screen.getByText('Next'));
    await waitFor(() => expect(screen.queryByTestId('step-contract-basics')).not.toBeInTheDocument());
  });

  it('asks what a resumed draft bills when its line frequency is not the client cycle', async () => {
    // Resume puts the stored frequency back on wizard state and the submission
    // sends it; under client cadence the server refuses it. The selects for it
    // are hidden, so the wizard asks on the basics step and does not advance
    // until the question is answered.
    const { createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions');

    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          client_billing_cycle: 'monthly',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [
            {
              line_key: 'line-1',
              billing_frequency: 'quarterly',
              enable_proration: false,
              base_rate: 90000,
              services: [{ service_id: 'svc-1', quantity: 1, pricing_basis: 'bundle' }],
            },
          ],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    await act(async () => {
      await user.click(screen.getByText('Next'));
    });

    // This file's t() mock returns the raw default, placeholders included; the
    // interpolated sentence is asserted in clientCadenceFrequencyAuthoring.ui.
    expect(screen.getByText(/Choose what the .* lines bill on the .* billing cycle\./)).toBeInTheDocument();
    expect(screen.getByTestId('step-contract-basics')).toBeInTheDocument();
    expect(createClientContractFromWizard).not.toHaveBeenCalled();
  });

  it('saves a resumed draft once its lines state the client cycle', async () => {
    const { createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions');
    (createClientContractFromWizard as any).mockResolvedValue({ contract_id: 'contract-1' });

    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-1',
          is_draft: true,
          client_id: 'client-1',
          client_billing_cycle: 'monthly',
          contract_name: 'Draft Alpha',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          enable_proration: false,
          fixed_lines: [
            {
              line_key: 'line-1',
              billing_frequency: 'quarterly',
              enable_proration: false,
              base_rate: 90000,
              services: [{ service_id: 'svc-1', quantity: 1, pricing_basis: 'bundle' }],
            },
          ],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    // What the "bill per client period" answer does to the state: the line no
    // longer authors a frequency, so the save writes the client's cycle.
    await act(async () => {
      await user.click(screen.getByText('Seed valid basics'));
    });
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await user.click(screen.getByText('Next'));
      });
    }
    await screen.findByTestId('step-review');
    await act(async () => {
      await user.click(screen.getByText('Finish'));
    });

    await waitFor(() => {
      expect(createClientContractFromWizard).toHaveBeenCalled();
    });
    const [submission] = (createClientContractFromWizard as any).mock.calls[0];
    expect(submission.fixed_lines[0].billing_frequency).toBeUndefined();
    expect(submission.billing_frequency).toBe('monthly');
  });

  it('submits the client cadence default for newly created recurring lines (T112)', async () => {
    const { createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions');
    (createClientContractFromWizard as any).mockResolvedValue({ contract_id: 'contract-new' });

    render(<ContractWizard open={true} onOpenChange={vi.fn()} />);

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    await act(async () => {
      await user.click(screen.getByText('Seed valid basics'));
    });

    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await user.click(screen.getByText('Next'));
      });
    }

    expect(await screen.findByTestId('step-review')).toHaveAttribute('data-cadence-owner', 'client');

    await act(async () => {
      await user.click(screen.getByText('Finish'));
    });

    await waitFor(() => {
      expect(createClientContractFromWizard).toHaveBeenCalledTimes(1);
    });

    const [submission] = (createClientContractFromWizard as any).mock.calls[0];
    expect(submission.cadence_owner).toBe('client');
  });

  it('preserves inherited vs overridden fixed and products billing_timing when Basics default changes on resume', async () => {
    const { createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions');
    (createClientContractFromWizard as any).mockResolvedValue({ contract_id: 'contract-timing' });

    render(
      <ContractWizard
        open={true}
        onOpenChange={vi.fn()}
        editingContract={{
          contract_id: 'contract-timing',
          is_draft: true,
          client_id: 'client-1',
          contract_name: 'Timing Resume Draft',
          start_date: '2026-01-01',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          cadence_owner: 'contract',
          billing_timing: 'advance',
          enable_proration: false,
          fixed_lines: [
            {
              line_key: 'fixed-inherit',
              contract_line_name: 'Inheriting Fixed',
              enable_proration: false,
              billing_timing: undefined,
              base_rate: 10000,
              services: [{ service_id: 'svc-1', quantity: 1, pricing_basis: 'bundle' }],
            },
            {
              line_key: 'fixed-override',
              contract_line_name: 'Overridden Fixed',
              enable_proration: false,
              billing_timing: 'arrears',
              base_rate: 20000,
              services: [{ service_id: 'svc-2', quantity: 1, pricing_basis: 'bundle' }],
            },
          ],
          product_services: [{ service_id: 'prod-1', quantity: 1, custom_rate: 500 }],
          product_billing_timing: 'arrears',
          hourly_services: [],
          usage_services: [],
        }}
      />,
    );

    await screen.findByTestId('step-contract-basics');
    await waitFor(() => expect(screen.getByText('Next')).toBeEnabled());
    const user = userEvent.setup();
    await act(async () => {
      await user.click(screen.getByText('Set Basics Timing Arrears'));
      await user.click(screen.getByText('Save Draft'));
    });

    await waitFor(() => {
      expect(createClientContractFromWizard).toHaveBeenCalledTimes(1);
    });

    const [submission, options] = (createClientContractFromWizard as any).mock.calls[0];
    expect(options).toEqual({ isDraft: true });
    expect(submission.billing_timing).toBe('arrears');
    expect(submission.fixed_lines[0].billing_timing).toBeUndefined();
    expect(submission.fixed_lines[1].billing_timing).toBe('arrears');
    expect(submission.product_billing_timing).toBe('arrears');
  });
});
