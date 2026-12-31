/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { useFormFieldControl as nameField } from '@alga-psa/ui/components/FormFieldContext';

const mocks = vi.hoisted(() => ({
  createClientContractFromWizard: vi.fn(),
  getView: vi.fn(),
}));

/** A mocked control names itself to its field, as the real one does. */
const fieldId = (id: string) => {
  nameField(id);
  return id;
};

vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@product/billing/entry', () => ({ ContractDraftSimulator: () => null }));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, fallback?: string | ({ defaultValue?: string } & Record<string, unknown>)) => {
    if (!fallback) return key;
    if (typeof fallback === 'string') return fallback;
    const base = fallback.defaultValue ?? key;
    return base.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(fallback[name] ?? ''));
  };
  return {
    useOptionalI18n: () => null,
    useTranslation: () => ({ t }),
    useFormatters: () => ({
      locale: 'en-US',
      formatCurrency: (value: number, code: string) => `${code} ${value.toFixed(2)}`,
    }),
  };
});

vi.mock('@alga-psa/billing/actions/contractWizardActions', () => ({
  createClientContractFromWizard: mocks.createClientContractFromWizard,
  saveClientContractDraft: vi.fn(),
  listContractTemplatesForWizard: vi.fn().mockResolvedValue([
    { contract_id: 't1', contract_name: 'Template contract', currency_code: 'EUR' },
  ]),
  getContractTemplateLinesForClientWizard: mocks.getView,
}));
vi.mock('@alga-psa/billing/actions/contractWizardActionErrors', () => ({
  isRecurringChangeConfirmation: () => false,
}));
vi.mock('@alga-psa/billing/actions/billingSettingsActions', () => ({
  getDefaultBillingSettings: vi.fn().mockResolvedValue({}),
}));
vi.mock('@alga-psa/billing/actions/billingClientsActions', () => ({
  getClientByIdForBilling: vi.fn().mockResolvedValue({ billing_cycle: 'monthly' }),
}));
vi.mock('@alga-psa/billing/actions/billingProfileActions', () => ({
  getClientBillingProfilesForBilling: vi.fn().mockResolvedValue([]),
}));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options, placeholder, disabled }: {
    id: string;
    value?: string;
    onValueChange: (value: string) => void;
    options: { value: string; label: string }[];
    placeholder?: string;
    disabled?: boolean;
  }) => (
    <select id={fieldId(id)} value={value ?? ''} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>
      {placeholder && <option value="">{placeholder}</option>}
      {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

vi.mock('./wizard-steps/FixedFeeServicesStep', () => ({ FixedFeeServicesStep: () => null }));
vi.mock('./wizard-steps/ProductsStep', () => ({ ProductsStep: () => null }));
vi.mock('./wizard-steps/HourlyServicesStep', () => ({ HourlyServicesStep: () => null }));
vi.mock('./wizard-steps/UsageBasedServicesStep', () => ({ UsageBasedServicesStep: () => null }));
vi.mock('./wizard-steps/ReviewContractStep', () => ({ ReviewContractStep: () => null }));
vi.mock('./wizard-steps/ContractCreatedConfirmation', () => ({ ContractCreatedConfirmation: () => null }));
vi.mock('./wizard-steps/TemplateLinesStep', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./wizard-steps/TemplateLinesStep')>()),
  TemplateLinesStep: ({ view, edits, onChange }: any) => {
    const lineId = view?.lines[0]?.template_line_id;
    return (
      <div>
        <button onClick={() => onChange([{ template_line_id: lineId, services: [{ service_id: 's1', rate: 15000 }] }])}>
          fill-rate
        </button>
        <button onClick={() => onChange([])}>clear-rate</button>
        <span data-testid="edit-count">{edits.length}</span>
      </div>
    );
  },
}));

import { ContractWizard } from './ContractWizard';

const view: any = {
  template_id: 't1',
  currency_code: 'EUR',
  template_currency: 'USD',
  amount_source: 'none',
  can_save_template_amounts: true,
  contract_name: 'Template contract',
  lines: [
    {
      template_line_id: 'l1',
      line_name: 'Support',
      line_type: 'Hourly',
      billing_frequency: 'monthly',
      bucket_pool_count: 0,
      base_rate: { slot_key: 'b', template_amount: null, amount: null, catalog_amount: null, required: false },
      overtime_rate: { slot_key: 'o', template_amount: null, amount: null, catalog_amount: null, required: false },
      bucket_pools: [],
      services: [
        {
          service_id: 's1',
          service_name: 'Helpdesk',
          quantity: 1,
          rate: { slot_key: 'a', template_amount: 10000, amount: null, catalog_amount: null, required: true },
          overtime_rate: { slot_key: 'mo', template_amount: null, amount: null, catalog_amount: null, required: false },
          bucket_overage_rate: { slot_key: 'bo', template_amount: null, amount: null, catalog_amount: null, required: false },
        },
      ],
    },
  ],
};

const editing: any = {
  client_id: 'c1',
  contract_name: 'Draft',
  template_id: 't1',
  billing_frequency: 'monthly',
  start_date: '2026-01-01',
  currency_code: 'EUR',
  fixed_lines: [],
  products: [],
  hourly_services: [],
  usage_services: [],
};

const MISSING = /Cannot create contract in EUR\. The following amounts have no EUR value: .*Helpdesk/;

describe('ContractWizard template mode', () => {
  beforeEach(() => {
    view.lines[0].template_line_id = 'l1';
    mocks.getView.mockResolvedValue(view);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  async function openAtTemplateLines() {
    render(<ContractWizard open onOpenChange={() => {}} editingContract={editing} />);
    await waitFor(() => expect(mocks.getView).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('fill-rate');
  }

  it.each([
    { initial: 'arrears', selected: 'advance' },
    { initial: 'advance', selected: 'arrears' },
  ] as const)('explains template timing and preserves the $selected Basics selection across template mode', async ({
    initial, selected,
  }) => {
    const fixedLine = {
      ...view.lines[0],
      line_type: 'Fixed',
      cadence_owner: 'contract',
      services: [],
      base_rate: { ...view.lines[0].base_rate, amount: 10000 },
    };
    mocks.getView.mockResolvedValue({
      ...view,
      lines: [
        { ...fixedLine, template_line_id: 'advance', line_name: 'Advance line', billing_timing: 'advance' },
        // The stored value for a line created with the schema default.
        { ...fixedLine, template_line_id: 'arrears', line_name: 'Default line', billing_timing: 'arrears' },
      ],
    });
    render(
      <ContractWizard
        open
        onOpenChange={() => {}}
        editingContract={{ ...editing, template_id: undefined, billing_timing: initial }}
      />,
    );

    const timingSelect = () => screen.getByRole('combobox', { name: 'Billing timing' });
    const templateSelect = () => screen.getByRole('combobox', { name: 'Start from template' });
    expect(timingSelect()).toHaveValue(initial);
    expect(screen.getByText(/Default for fixed lines, which can bill in advance/)).toBeInTheDocument();
    fireEvent.change(timingSelect(), { target: { value: selected } });
    expect(timingSelect()).toHaveValue(selected);

    await waitFor(() => expect(templateSelect()).toBeEnabled());
    fireEvent.change(templateSelect(), { target: { value: 't1' } });
    const explanation = 'Each line keeps the billing timing set in the template. You can review it in Template lines and Review & create.';
    expect(screen.getByText(explanation)).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Billing timing' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Default for fixed lines, which can bill in advance/)).not.toBeInTheDocument();

    await waitFor(() => expect(templateSelect()).toBeEnabled());
    fireEvent.change(templateSelect(), { target: { value: '' } });
    expect(timingSelect()).toHaveValue(selected);
    expect(screen.queryByText(explanation)).not.toBeInTheDocument();

    fireEvent.change(templateSelect(), { target: { value: 't1' } });
    const next = () => screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(next()).toBeEnabled());
    fireEvent.click(next());
    await screen.findByText('fill-rate');
    await waitFor(() => expect(next()).toBeEnabled());
    fireEvent.click(next());

    await screen.findByRole('heading', { name: 'Lines created from the template' });
    const advanceLine = screen.getByText('Advance line').closest('li')!;
    const defaultLine = screen.getByText('Default line').closest('li')!;
    expect(within(advanceLine).getByText(/In advance/)).toBeInTheDocument();
    expect(within(defaultLine).getByText(/In arrears/)).toBeInTheDocument();
  });

  it('disables Skip on Template Lines while an amount is missing and re-enables it once filled', async () => {
    await openAtTemplateLines();
    // WizardNavigation hides Skip while it is disabled.
    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull();
    fireEvent.click(screen.getByText('fill-rate'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Skip' })).toBeEnabled());
  });

  it('shows the keyed error on the visible step and does not create when Finish is hit with a missing amount', async () => {
    await openAtTemplateLines();
    fireEvent.click(screen.getByText('fill-rate'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByRole('button', { name: 'Finish setup' });

    // A later view refresh no longer matches the entered edit, so the amount is missing again.
    view.lines[0].template_line_id = 'l2';

    fireEvent.click(await screen.findByRole('button', { name: 'Finish setup' }));
    expect(await screen.findByText(MISSING)).toBeInTheDocument();
    expect(mocks.createClientContractFromWizard).not.toHaveBeenCalled();
  });
});
