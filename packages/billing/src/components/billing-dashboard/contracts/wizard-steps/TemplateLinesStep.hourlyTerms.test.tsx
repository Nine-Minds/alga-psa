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
import { fetchTemplateLineViews } from '../../../../repositories/contractLineRepository';
import { DEFAULT_HOURLY_MINUTES } from '../../../../constants/billing';

const field = () => ({
  slot_key: 'k',
  template_amount: null,
  amount: null,
  catalog_amount: null,
  required: false,
});

/**
 * An hourly template line whose terms live only on its service configuration.
 * `extraMembers` appends further projected members, e.g. a standalone time pool
 * (nulls: it clones no hourly configuration and states no terms).
 */
function makeView(
  serviceTerms: { minimum: number | null; roundUp: number | null },
  extraMembers: Array<{ minimum: number | null; roundUp: number | null }> = [],
): any {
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
          ...extraMembers.map((terms, index) => ({
            service_id: `pool-${index}`,
            service_name: `Pool ${index}`,
            item_kind: 'service',
            quantity: 1,
            rate: field(),
            overtime_rate: field(),
            bucket_overage_rate: field(),
            has_currency_price: true,
            unit_of_measure: 'hour',
            minimum_billable_time: terms.minimum,
            round_up_to_nearest: terms.roundUp,
          })),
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

// Legacy backfills could copy the base configuration without its typed hourly
// row. Read the real projection so the screen tests exercise that missing row,
// rather than assuming which fallback the repository supplies.
async function legacyView(lineMinutes: number | null = null, hasConfiguration = true) {
  const view = makeView({ minimum: null, roundUp: null });
  const rows: Record<string, Record<string, unknown>[]> = {
    contract_template_lines: [{
      ...view.lines[0],
      template_line_name: 'Support',
      minimum_billable_time: lineMinutes,
      round_up_to_nearest: lineMinutes,
    }],
    contract_template_line_services: [{ service_id: 's1', quantity: 1 }],
    contract_template_line_service_configuration: hasConfiguration
      ? [{ service_id: 's1', config_id: 'c1', configuration_type: 'Hourly' }]
      : [],
    contract_template_line_service_hourly_config: [],
  };
  // Each table has at most one matching row; fluent reads preserve that row.
  const knex = ((table: string) => {
    const result = rows[table] ?? [];
    const query = {
      where: () => query,
      whereIn: () => query,
      orderBy: () => query,
      select: () => query,
      first: async () => result[0],
      then: (resolve: (value: typeof result) => unknown) => Promise.resolve(result).then(resolve),
    };
    return query;
  }) as unknown as Parameters<typeof fetchTemplateLineViews>[0];
  view.lines = await fetchTemplateLineViews(knex, 'tenant-1', 't1', 'USD', {
    template_id: 't1',
    template_currency: 'USD',
    target_currency: 'USD',
    source: 'base',
    price_set_currencies: [],
    slots: [],
    amountBySlot: new Map(),
  });
  return view;
}

describe('template line hourly terms in the contract wizard', () => {
  afterEach(() => cleanup());

  it.each([
    [null, DEFAULT_HOURLY_MINUTES],
    [0, 0],
    [30, 30],
  ])('shows the clone terms for a missing typed row and line value %s', async (lineMinutes, expected) => {
    const view = await legacyView(lineMinutes);
    const onChange = vi.fn();
    const { container } = render(
      <CurrencyFormatProvider currencyCode="USD">
        <TemplateLinesStep view={view} isLoading={false} loadError={null} edits={[]} onChange={onChange} />
        <TemplateLinesReview view={view} edits={[]} />
      </CurrencyFormatProvider>,
    );

    expect(inputValue(container, 'tpl-line-min-l1')).toBe(expected ? String(expected) : '');
    expect(inputValue(container, 'tpl-line-round-l1')).toBe(expected ? String(expected) : '');
    expect(container.querySelector('#tpl-line-review-hourly-l1')).toHaveTextContent(
      expected === 0 ? 'No minimum · No rounding' : `Min ${expected} min · Rounds to ${expected} min`,
    );
    expect(onChange).not.toHaveBeenCalled();
  });

  it('does not invent clone defaults when there is no configuration to clone', async () => {
    const view = await legacyView(null, false);
    expect(view.lines[0].services[0].minimum_billable_time).toBeNull();
    expect(view.lines[0].services[0].round_up_to_nearest).toBeNull();
  });

  it('prefills the step with the template\'s per-service terms', () => {
    const { container } = render(<StepHarness view={makeView({ minimum: 30, roundUp: 10 })} />);

    expect(inputValue(container, 'tpl-line-min-l1')).toBe('30');
    expect(inputValue(container, 'tpl-line-round-l1')).toBe('10');
  });

  it('shows a template authored with 0/0 as a grey 0', () => {
    const { container } = render(<StepHarness view={makeView({ minimum: 0, roundUp: 0 })} />);

    for (const id of ['tpl-line-min-l1', 'tpl-line-round-l1']) {
      expect(inputValue(container, id)).toBe('');
      expect((container.querySelector(`#${id}`) as HTMLInputElement).placeholder).toBe('0');
    }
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

  it('ignores a time-pool member that states no hourly terms', () => {
    const view = makeView({ minimum: 30, roundUp: 10 }, [{ minimum: null, roundUp: null }]);
    const { container } = render(
      <CurrencyFormatProvider currencyCode="USD">
        <StepHarness view={view} />
        <TemplateLinesReview view={view} edits={[]} />
      </CurrencyFormatProvider>,
    );

    expect(inputValue(container, 'tpl-line-min-l1')).toBe('30');
    expect(inputValue(container, 'tpl-line-round-l1')).toBe('10');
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
