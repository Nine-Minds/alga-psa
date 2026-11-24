/**
 * @vitest-environment jsdom
 *
 * A wizard-built template stores the hourly minimum and rounding on its
 * per-service configurations and leaves the template line's own columns null.
 * The template step read the line alone, so both fields opened blank with no
 * placeholder, and the review step said nothing about the terms at all — while
 * the cloned line bills the per-service values. Both now state what will bill.
 */
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({
    t: (key: string, fallback?: string | ({ defaultValue?: string } & Record<string, unknown>)) => {
      if (!fallback) return key;
      if (typeof fallback === 'string') return fallback;
      const base = typeof fallback.defaultValue === 'string' ? fallback.defaultValue : key;
      return base.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(fallback[name] ?? ''));
    },
  }),
  useFormatters: () => ({ locale: 'en-US' }),
}));

vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useBillingFrequencyOptions: () => [{ value: 'monthly', label: 'Monthly' }],
  useFormatBillingFrequency: () => (value: string) => value,
  useFormatContractLineType: () => (value: string) => value,
}));

import { CurrencyFormatProvider } from '@alga-psa/ui/lib';
import { TemplateLinesStep, TemplateLinesReview } from './TemplateLinesStep';

const field = () => ({
  slot_key: 'k',
  template_amount: null,
  amount: null,
  catalog_amount: null,
  required: false,
});

/** An hourly template line whose terms live only on its service configuration. */
function makeView(serviceTerms: { minimum: number | null; roundUp: number | null }): any {
  return {
    template_id: 't1',
    currency_code: 'USD',
    template_currency: 'USD',
    amount_source: 'base',
    can_save_template_amounts: false,
    lines: [
      {
        template_line_id: 'l1',
        line_name: 'Support',
        line_type: 'Hourly',
        billing_frequency: 'monthly',
        cadence_owner: 'client',
        billing_timing: 'arrears',
        display_order: 0,
        bucket_pool_count: 0,
        base_rate: field(),
        overtime_rate: field(),
        enable_proration: false,
        // The clone copies this null onto the live line.
        minimum_billable_time: null,
        round_up_to_nearest: null,
        bucket_pools: [],
        services: [
          {
            service_id: 's1',
            service_name: 'Helpdesk',
            item_kind: 'service',
            quantity: 1,
            rate: field(),
            overtime_rate: field(),
            bucket_overage_rate: field(),
            has_currency_price: true,
            unit_of_measure: 'hour',
            minimum_billable_time: serviceTerms.minimum,
            round_up_to_nearest: serviceTerms.roundUp,
          },
        ],
      },
    ],
  };
}

function StepHarness({ view }: { view: any }) {
  const [edits, setEdits] = useState<any[]>([]);
  return (
    <CurrencyFormatProvider currencyCode="USD">
      <TemplateLinesStep view={view} isLoading={false} loadError={null} edits={edits} onChange={setEdits} />
    </CurrencyFormatProvider>
  );
}

const inputValue = (container: HTMLElement, id: string) =>
  (container.querySelector(`#${id}`) as HTMLInputElement | null)?.value;

describe('template line hourly terms in the contract wizard', () => {
  afterEach(() => cleanup());

  it('prefills the step with the template\'s per-service terms', () => {
    const { container } = render(<StepHarness view={makeView({ minimum: 30, roundUp: 10 })} />);

    expect(inputValue(container, 'tpl-line-min-l1')).toBe('30');
    expect(inputValue(container, 'tpl-line-round-l1')).toBe('10');
  });

  it('shows a template authored with 0/0 as an explicit 0, not blank', () => {
    const { container } = render(<StepHarness view={makeView({ minimum: 0, roundUp: 0 })} />);

    expect(inputValue(container, 'tpl-line-min-l1')).toBe('0');
    expect(inputValue(container, 'tpl-line-round-l1')).toBe('0');
    expect(screen.getByText('Enter 0 for no minimum or no rounding.')).toBeInTheDocument();
  });

  it('states the effective terms on the review step', () => {
    const { container } = render(
      <CurrencyFormatProvider currencyCode="USD">
        <TemplateLinesReview view={makeView({ minimum: 30, roundUp: 10 })} edits={[]} />
      </CurrencyFormatProvider>,
    );

    expect(container.querySelector('#tpl-line-review-hourly-l1')).toHaveTextContent(
      'Min 30 min · Rounds to 10 min',
    );
  });

  it('states no minimum and no rounding on the review step for 0/0', () => {
    const { container } = render(
      <CurrencyFormatProvider currencyCode="USD">
        <TemplateLinesReview view={makeView({ minimum: 0, roundUp: 0 })} edits={[]} />
      </CurrencyFormatProvider>,
    );

    expect(container.querySelector('#tpl-line-review-hourly-l1')).toHaveTextContent(
      'No minimum · No rounding',
    );
  });

  it('states a typed edit over the template value', () => {
    const { container } = render(
      <CurrencyFormatProvider currencyCode="USD">
        <TemplateLinesReview
          view={makeView({ minimum: 30, roundUp: 10 })}
          edits={[{ template_line_id: 'l1', minimum_billable_time: 45, round_up_to_nearest: 0 }]}
        />
      </CurrencyFormatProvider>,
    );

    expect(container.querySelector('#tpl-line-review-hourly-l1')).toHaveTextContent(
      'Min 45 min · No rounding',
    );
  });
});
