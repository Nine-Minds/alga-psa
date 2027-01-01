// @vitest-environment jsdom
//
// The Hourly and Usage steps offer one "Alternate Billing Frequency" control
// for the whole family, but the frequency is stored per line. Resume puts each
// line's stored frequency back on its services and the submission writes THAT
// value, so a control that only wrote the group field was offering a frequency
// the save discarded: a resumed quarterly line read "Monthly" in the control
// and in the summary while it kept billing quarterly.

import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  translate: vi.fn(),
  updateData: vi.fn(),
}));

vi.mock('@alga-psa/sla/actions', () => ({ getBusinessHoursSchedules: vi.fn(async () => []) }));
vi.mock('@alga-psa/billing/actions/bucketPoolActions', () => ({
  listBucketBusinessHoursSchedules: vi.fn(async () => []),
}));
vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core')>()),
  getCurrencySymbol: () => '$',
  displayCurrencySymbol: () => '$',
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (...args: unknown[]) => mocks.translate(...args) }),
  useOptionalI18n: () => null,
}));
vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useFormatBillingFrequency: () => (value: string) => value,
}));
vi.mock('../src/components/billing-dashboard/contracts/ServiceCatalogPicker', () => ({
  ServiceCatalogPicker: () => <div data-testid="service-picker" />,
}));
// The block editor has no frequency field of its own; what matters here is the
// one control above it.
vi.mock('../src/components/billing-dashboard/contracts/PrepaidBlockLinesEditor', () => ({
  PrepaidBlockLinesEditor: () => <div data-testid="prepaid-block-editor" />,
}));
// The real select refuses the contract's own frequency and clears to undefined;
// only its contract and its callback matter here.
vi.mock('../src/components/billing-dashboard/contracts/BillingFrequencyOverrideSelect', () => ({
  BillingFrequencyOverrideSelect: ({ value, onChange }: any) => (
    <div data-testid="alternate-frequency" data-value={value ?? ''}>
      <button type="button" onClick={() => onChange('monthly')}>pick monthly</button>
      <button type="button" onClick={() => onChange('annually')}>pick annual</button>
      <button type="button" onClick={() => onChange(undefined)}>clear</button>
    </div>
  ),
}));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));
vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, ...props }: any) => <label {...props}>{children}</label>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div>{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));

import { HourlyServicesStep } from '../src/components/billing-dashboard/contracts/wizard-steps/HourlyServicesStep';
import {
  alternateLineFrequency,
  applyAlternateLineFrequency,
} from '../src/components/billing-dashboard/contracts/wizard-steps/alternateLineFrequency';
import { recurringShapeFromWizard } from '../src/lib/contractRecurringShape';

const resumedQuarterlyDraft = {
  contract_name: 'Acme support',
  currency_code: 'USD',
  billing_frequency: 'quarterly',
  billing_timing: 'arrears' as const,
  cadence_owner: 'contract' as const,
  enable_proration: false,
  fixed_lines: [],
  product_services: [],
  minimum_billable_time: 15,
  round_up_to_nearest: 15,
  hourly_services: [{
    service_id: 'svc-1',
    service_name: 'Support hours',
    hourly_rate: 15000,
    cadence_owner: 'contract' as const,
    billing_frequency: 'quarterly',
    source_contract_line_id: 'line-1',
  }],
  hourly_billing_frequency: undefined,
  usage_services: [{
    service_id: 'svc-2',
    service_name: 'Data transfer',
    unit_rate: 100,
    unit_of_measure: 'GB',
    cadence_owner: 'contract' as const,
    billing_frequency: 'quarterly',
    source_contract_line_id: 'line-2',
  }],
  usage_billing_frequency: undefined,
};

describe('the group alternate frequency reads and writes the lines', () => {
  it('shows a resumed line frequency instead of the contract placeholder', () => {
    expect(alternateLineFrequency({
      groupFrequency: undefined,
      contractFrequency: 'monthly',
      lines: [{ billing_frequency: 'quarterly' }],
    })).toBe('quarterly');
  });

  it('shows the placeholder when the lines bill on the contract frequency', () => {
    expect(alternateLineFrequency({
      groupFrequency: undefined,
      contractFrequency: 'quarterly',
      lines: [{ billing_frequency: 'quarterly' }, {}],
    })).toBeUndefined();
  });

  it('prefers an explicit group choice over the stored line frequency', () => {
    expect(alternateLineFrequency({
      groupFrequency: 'monthly',
      contractFrequency: 'quarterly',
      lines: [{ billing_frequency: 'quarterly' }],
    })).toBe('monthly');
  });

  it('writes the choice onto every line, and clearing removes their own frequency', () => {
    const lines = [{ service_id: 'a', billing_frequency: 'quarterly' }, { service_id: 'b' }];
    expect(applyAlternateLineFrequency(lines, 'monthly'))
      .toEqual([
        { service_id: 'a', billing_frequency: 'monthly' },
        { service_id: 'b', billing_frequency: 'monthly' },
      ]);
    expect(applyAlternateLineFrequency(lines, undefined))
      .toEqual([
        { service_id: 'a', billing_frequency: undefined },
        { service_id: 'b', billing_frequency: undefined },
      ]);
  });

  // The whole point: what the step says is what the save writes. The submission
  // reads `hourly_services[0].billing_frequency` first, and so does the shape
  // the resume guard compares, so both have to see the monthly choice.
  it.each([
    ['hourly', 'hourly_services', 'hourly_billing_frequency'],
    ['usage', 'usage_services', 'usage_billing_frequency'],
  ])('a monthly choice on a resumed quarterly %s line is what is projected', (kind, lineKey, groupKey) => {
    const draft: any = { ...resumedQuarterlyDraft };
    expect(recurringShapeFromWizard(draft).find((entry) => entry.kind === kind)?.attrs.frequency)
      .toBe('quarterly');

    const chosen = {
      ...draft,
      [groupKey]: 'monthly',
      [lineKey]: applyAlternateLineFrequency(draft[lineKey], 'monthly'),
    };
    expect(recurringShapeFromWizard(chosen).find((entry) => entry.kind === kind)?.attrs.frequency)
      .toBe('monthly');
  });
});

describe('HourlyServicesStep alternate frequency control', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.translate.mockImplementation((key: string, options?: Record<string, unknown>) => {
      let value = String(options?.defaultValue ?? key);
      for (const [name, replacement] of Object.entries(options ?? {})) {
        value = value.replace(`{{${name}}}`, String(replacement));
      }
      return value;
    });
  });

  it('shows the stored line frequency and writes a choice onto the lines', () => {
    const { rerender } = render(
      <HourlyServicesStep data={{ ...resumedQuarterlyDraft, billing_frequency: 'monthly' } as any} updateData={mocks.updateData} />,
    );
    // Resumed quarterly line, monthly contract: the control states the line's
    // frequency rather than an empty "same as contract".
    expect(screen.getByTestId('alternate-frequency').getAttribute('data-value')).toBe('quarterly');

    fireEvent.click(screen.getByRole('button', { name: 'pick monthly' }));
    expect(mocks.updateData).toHaveBeenCalledWith({
      hourly_billing_frequency: 'monthly',
      hourly_services: [expect.objectContaining({ service_id: 'svc-1', billing_frequency: 'monthly' })],
    });

    // And the summary names the frequency that will actually be written.
    rerender(
      <HourlyServicesStep
        data={{
          ...resumedQuarterlyDraft,
          hourly_billing_frequency: 'monthly',
          hourly_services: applyAlternateLineFrequency(resumedQuarterlyDraft.hourly_services, 'monthly'),
        } as any}
        updateData={mocks.updateData}
      />,
    );
    expect(screen.getByText(/Alternate billing frequency:/).parentElement?.textContent).toContain('monthly');
  });

  it('clearing the control drops the line frequency too', () => {
    render(<HourlyServicesStep data={resumedQuarterlyDraft as any} updateData={mocks.updateData} />);
    fireEvent.click(screen.getByRole('button', { name: 'clear' }));
    expect(mocks.updateData).toHaveBeenCalledWith({
      hourly_billing_frequency: undefined,
      hourly_services: [expect.objectContaining({ billing_frequency: undefined })],
    });
  });

  // A Prepaid Block entry carries its own frequency and the block editor offers
  // no field for it, so this control is where a block on the contract's own
  // schedule states its frequency. Writing only the group field left a resumed
  // quarterly block reading "same as contract" and billing quarterly.
  it('reads and writes the frequency of a Prepaid Block line', () => {
    const blockDraft = {
      ...resumedQuarterlyDraft,
      billing_frequency: 'monthly',
      hourly_services: [],
      prepaid_block_drafts: [{
        name: 'Prepaid Block',
        cadence_owner: 'contract' as const,
        billing_frequency: 'quarterly',
        services: [{ service_id: 'svc-a', service_name: 'Remote', hourly_rate: 12500 }],
        block: { issueMode: 'cadence', hours: '10', priceMinor: 90000 },
      }],
    };
    render(<HourlyServicesStep data={blockDraft as any} updateData={mocks.updateData} />);

    expect(screen.getByTestId('alternate-frequency').getAttribute('data-value')).toBe('quarterly');

    fireEvent.click(screen.getByRole('button', { name: 'pick monthly' }));
    expect(mocks.updateData).toHaveBeenCalledWith({
      hourly_billing_frequency: 'monthly',
      hourly_services: [],
      prepaid_block_drafts: [expect.objectContaining({ name: 'Prepaid Block', billing_frequency: 'monthly' })],
    });
  });

  it('changes only contract-cadence hourly and prepaid lines in a mixed resumed draft', () => {
    const clientHours = { ...resumedQuarterlyDraft.hourly_services[0], service_id: 'client-hours', cadence_owner: 'client' as const, billing_frequency: 'monthly' };
    const block = { name: 'Block', services: [{ service_id: 'block-service', hourly_rate: 12500 }], block: { issueMode: 'cadence', hours: '10', priceMinor: 90000 } };
    const clientBlock = { ...block, cadence_owner: 'client', billing_frequency: 'monthly' };
    const contractBlock = { ...block, cadence_owner: 'contract', billing_frequency: 'quarterly' };
    render(<HourlyServicesStep data={{ ...resumedQuarterlyDraft, client_billing_cycle: 'monthly',
      hourly_services: [clientHours, ...resumedQuarterlyDraft.hourly_services],
      prepaid_block_drafts: [clientBlock, contractBlock],
    } as any} updateData={mocks.updateData} />);

    // The client line must not make this group control display monthly.
    expect(screen.getByTestId('alternate-frequency').getAttribute('data-value')).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'pick annual' }));
    expect(mocks.updateData).toHaveBeenLastCalledWith({
      hourly_billing_frequency: 'annually',
      hourly_services: [clientHours, expect.objectContaining({ cadence_owner: 'contract', billing_frequency: 'annually' })],
      prepaid_block_drafts: [clientBlock, expect.objectContaining({ cadence_owner: 'contract', billing_frequency: 'annually' })],
    });
    fireEvent.click(screen.getByRole('button', { name: 'clear' }));
    expect(mocks.updateData).toHaveBeenLastCalledWith({
      hourly_billing_frequency: undefined,
      hourly_services: [clientHours, expect.objectContaining({ cadence_owner: 'contract', billing_frequency: undefined })],
      prepaid_block_drafts: [clientBlock, expect.objectContaining({ cadence_owner: 'contract', billing_frequency: undefined })],
    });
  });

  it('offers nothing under the client billing schedule', () => {
    render(
      <HourlyServicesStep
        data={{ ...resumedQuarterlyDraft, cadence_owner: 'client' } as any}
        updateData={mocks.updateData}
      />,
    );
    expect(screen.queryByTestId('alternate-frequency')).toBeNull();
  });
});
