/**
 * @vitest-environment jsdom
 *
 * Wizard-from-template is the same defect through another door: a template line
 * authored "quarterly, 900.00" cloned onto a monthly client under client cadence
 * would bill 900.00 every month. The step therefore stops offering a frequency
 * the engine ignores, names the client's cycle, and asks the per-line question
 * BEFORE the clone runs — the server refusal would roll the whole contract back.
 */
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
  useBillingFrequencyOptions: () => [
    { value: 'monthly', label: 'Monthly' },
    { value: 'quarterly', label: 'Quarterly' },
    // Offered by the enum, unschedulable on the contract's own cadence: the
    // step must not pass it to the select.
    { value: 'weekly', label: 'Weekly' },
  ],
  useFormatBillingFrequency: () => (value: string) => value,
  useFormatContractLineType: () => (value: string) => value,
}));

import { CurrencyFormatProvider } from '@alga-psa/ui/lib';
import { TemplateLinesStep } from './TemplateLinesStep';
import {
  divergentTemplateLineBlocker,
  templateFrequencyApprovalsStillApply,
  templateLineEditsWithoutFrequencyApprovals,
} from './templateLineFrequency';

const field = (over: Record<string, unknown> = {}) => ({
  slot_key: 'k',
  template_amount: null,
  amount: null,
  catalog_amount: null,
  required: false,
  ...over,
});

function makeView(over: { frequency?: string; cadenceOwner?: string; clientCycle?: string | null }): any {
  return {
    template_id: 't1',
    currency_code: 'USD',
    template_currency: 'USD',
    amount_source: 'base',
    can_save_template_amounts: false,
    client_billing_cycle: over.clientCycle === undefined ? 'monthly' : over.clientCycle,
    lines: [
      {
        template_line_id: 'l1',
        line_name: 'Managed Support',
        line_type: 'Fixed',
        billing_frequency: over.frequency ?? 'quarterly',
        cadence_owner: over.cadenceOwner ?? 'client',
        billing_timing: 'advance',
        display_order: 0,
        enable_proration: false,
        minimum_billable_time: null,
        round_up_to_nearest: null,
        bucket_pool_count: 0,
        base_rate: field({ slot_key: 'base', template_amount: 90000, amount: 90000 }),
        overtime_rate: field(),
        bucket_pools: [],
        services: [
          {
            service_id: 's1',
            service_name: 'Helpdesk',
            item_kind: 'service',
            quantity: 1,
            rate: field({ slot_key: 'a', template_amount: 90000, amount: 90000 }),
            overtime_rate: field(),
            bucket_overage_rate: field(),
            has_currency_price: true,
            unit_of_measure: null,
          },
        ],
      },
    ],
  };
}

function Harness({ view, onEdits, fromBillingProfile }: {
  view: any;
  onEdits?: (edits: any[]) => void;
  fromBillingProfile?: boolean;
}) {
  const [edits, setEdits] = useState<any[]>([]);
  onEdits?.(edits);
  return (
    <CurrencyFormatProvider currencyCode="USD">
      <TemplateLinesStep view={view} isLoading={false} loadError={null} edits={edits} onChange={setEdits} fromBillingProfile={fromBillingProfile} />
    </CurrencyFormatProvider>
  );
}

describe('TemplateLinesStep (client-cadence frequency)', () => {
  afterEach(() => cleanup());

  it('replaces the per-line frequency select with the client cycle', () => {
    const { container } = render(<Harness view={makeView({ frequency: 'monthly' })} />);
    expect(container.querySelector('#tpl-line-frequency-l1')).toBeNull();
    expect(screen.getByText("Lines follow the client's billing schedule (monthly).")).toBeTruthy();
    expect(container.querySelector('[data-automation-id="tpl-line-frequency-choice-l1"]')).toBeNull();
  });

  it.each(['monthly', 'quarterly'])('names the billing profile when the cycle is its own (%s line)', (frequency) => {
    render(<Harness view={makeView({ frequency })} fromBillingProfile />);
    expect(screen.getByText("Lines follow their billing profile's billing cycle (monthly).")).toBeTruthy();
    expect(screen.queryByText(/client's billing schedule \(monthly\)/)).toBeNull();
  });

  it('asks the divergent line which cadence it means, with both rates spelled out', () => {
    const { container } = render(<Harness view={makeView({ frequency: 'quarterly' })} />);
    expect(container.querySelector('[data-automation-id="tpl-line-frequency-choice-l1"]')).not.toBeNull();
    expect(screen.getByText(/Bill bundle \$900\.00 quarterly on the contract’s own schedule/)).toBeTruthy();
    expect(screen.getByText(/Bill bundle \$900\.00 every monthly \(client schedule\)/)).toBeTruthy();
  });

  it('records the answer as the line edit the clone reads', () => {
    let latest: any[] = [];
    render(<Harness view={makeView({ frequency: 'quarterly' })} onEdits={(e) => (latest = e)} />);
    fireEvent.click(screen.getByText(/on the contract’s own schedule/));
    expect(latest).toEqual([
      { template_line_id: 'l1', divergent_frequency_resolution: 'contract-cadence' },
    ]);
  });

  it('updates the schedule notice and rate label while retaining both cadence choices', () => {
    render(<Harness view={makeView({ frequency: 'quarterly' })} />);
    const clientNotice = "Lines follow the client's billing schedule (monthly).";
    const contractNotice = "Lines bill quarterly on the contract's own schedule.";
    expect(screen.getByText(clientNotice)).toBeInTheDocument();
    expect(screen.queryByText(/open the Contract lines tab/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: /on the contract’s own schedule/ }));
    expect(screen.getByText(contractNotice)).toBeInTheDocument();
    expect(screen.queryByText(clientNotice)).not.toBeInTheDocument();
    expect(screen.queryByText(/This line's billing cycle is/)).not.toBeInTheDocument();
    expect(screen.queryByText(/per billing period/)).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /on the contract’s own schedule/ })).toBeChecked();

    fireEvent.click(screen.getByRole('radio', { name: /every monthly \(client schedule\)/ }));
    expect(screen.getByText(clientNotice)).toBeInTheDocument();
    expect(screen.queryByText(contractNotice)).not.toBeInTheDocument();
    expect(screen.getByText('Fixed base rate (per billing period (monthly))')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /every monthly \(client schedule\)/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /on the contract’s own schedule/ })).toBeInTheDocument();
  });

  it('honors a resumed contract-cadence choice even when the frequencies match', () => {
    render(
      <CurrencyFormatProvider currencyCode="USD">
        <TemplateLinesStep
          view={makeView({ frequency: 'monthly' })}
          isLoading={false}
          loadError={null}
          edits={[{ template_line_id: 'l1', divergent_frequency_resolution: 'contract-cadence' }]}
          onChange={vi.fn()}
        />
      </CurrencyFormatProvider>,
    );
    expect(screen.getByText("Lines bill monthly on the contract's own schedule.")).toBeInTheDocument();
    expect(screen.queryByText(/Lines follow the client's billing schedule/)).not.toBeInTheDocument();
    expect(screen.queryByText(/per billing period/)).not.toBeInTheDocument();
  });

  it('qualifies a mixed fixed bundle amount and its additional unit charges before approval', () => {
    const view = makeView({ frequency: 'quarterly' });
    view.lines[0].services.push({
      ...view.lines[0].services[0],
      service_id: 'seats',
      service_name: 'Seats',
      pricing_basis: 'unit',
      quantity: 2,
      rate: field({ slot_key: 'seats', template_amount: 10000, amount: 10000 }),
    });
    render(<Harness view={view} />);
    expect(screen.getByText(/Bill bundle \$900\.00 every monthly/)).toBeInTheDocument();
    expect(screen.getByText('Bundle rates exclude unit-priced services. Those services are charged separately on the selected schedule.')).toBeInTheDocument();
    expect(screen.queryByText(/Bill \$900\.00/)).toBeNull();
  });

  // A bi-weekly or semi-annually client has no matching value in the line
  // frequency enum at all, so a select could never satisfy the rule; the choice
  // can, and does.
  it('still resolves for a client cycle the frequency enum does not carry', () => {
    const view = makeView({ frequency: 'monthly', clientCycle: 'bi-weekly' });
    let latest: any[] = [];
    render(<Harness view={view} onEdits={(e) => (latest = e)} />);
    expect(screen.getByText("Lines follow the client's billing schedule (bi-weekly).")).toBeTruthy();
    // The blocker now returns the line and its intent, so the wizard can render
    // the sentence in the reader's language instead of printing shared English.
    expect(divergentTemplateLineBlocker(view, latest)).toMatchObject({
      lineName: 'Managed Support',
      intent: { status: 'choice-required', clientCycle: 'bi-weekly' },
    });
    fireEvent.click(screen.getByText(/every bi-weekly \(client schedule\)/));
    expect(divergentTemplateLineBlocker(view, latest)).toBeNull();
  });

  it('refuses a frequency the contract cadence cannot schedule either', () => {
    const view = makeView({ frequency: 'weekly' });
    const { container } = render(<Harness view={view} />);
    expect(container.querySelector('#tpl-line-frequency-unsupported-l1')).not.toBeNull();
    expect(screen.getByText(/supports monthly, quarterly, semi-annually, and annual/)).toBeTruthy();
    expect(divergentTemplateLineBlocker(view, [])).toMatchObject({
      intent: { status: 'unsupported', authoredFrequency: 'weekly' },
    });
  });

  it('keeps the frequency select for a line that bills on the contract schedule', () => {
    const { container } = render(
      <Harness view={makeView({ frequency: 'quarterly', cadenceOwner: 'contract' })} />,
    );
    expect(container.querySelector('#tpl-line-frequency-l1')).not.toBeNull();
    expect(container.querySelector('[data-automation-id="tpl-line-frequency-choice-l1"]')).toBeNull();
    expect(divergentTemplateLineBlocker(makeView({ frequency: 'quarterly', cadenceOwner: 'contract' }), []))
      .toBeNull();
  });

  // Contract cadence honours the frequency, but materializes periods only for
  // the ones it supports: a weekly contract-cadence line would be copied into a
  // live line that never invoices.
  describe('a contract-cadence line the contract schedule cannot bill', () => {
    const weeklyOwnSchedule = () => makeView({ frequency: 'weekly', cadenceOwner: 'contract' });

    it('states why and blocks the clone until a supported frequency is chosen', () => {
      const view = weeklyOwnSchedule();
      const { container } = render(<Harness view={view} />);
      expect(container.querySelector('#tpl-line-contract-frequency-unsupported-l1')).not.toBeNull();
      expect(screen.getByText(/cannot bill weekly; it supports monthly, quarterly/)).toBeTruthy();
      expect(divergentTemplateLineBlocker(view, [])).toMatchObject({
        kind: 'contract-cadence-unsupported',
        lineName: 'Managed Support',
        billingFrequency: 'weekly',
      });
    });

    it('holds no unsupported value in the select, and clears once answered', () => {
      const view = weeklyOwnSchedule();
      let latest: any[] = [];
      const { container } = render(<Harness view={view} onEdits={(e) => (latest = e)} />);
      const select = container.querySelector('#tpl-line-frequency-l1');
      expect(select?.textContent).toContain('Select billing frequency');
      fireEvent.click(select!);
      fireEvent.click(screen.getByText('Quarterly'));
      expect(latest).toEqual([{ template_line_id: 'l1', billing_frequency: 'quarterly' }]);
      expect(divergentTemplateLineBlocker(view, latest)).toBeNull();
    });
  });

  describe('frequency approvals belong to one destination', () => {
    const monthly = { clientId: 'c1', clientBillingCycle: 'monthly' };

    it('survives the client cycle simply becoming known (a resumed draft)', () => {
      expect(templateFrequencyApprovalsStillApply(
        { clientId: null, clientBillingCycle: null },
        monthly,
      )).toBe(true);
      expect(templateFrequencyApprovalsStillApply(
        { clientId: 'c1', clientBillingCycle: null },
        monthly,
      )).toBe(true);
      expect(templateFrequencyApprovalsStillApply(
        monthly,
        { clientId: 'c1', clientBillingCycle: 'semi_annually' },
      )).toBe(false);
    });

    it('drops when the destination client or its cycle changes', () => {
      // "Bill 900.00 every month" is not consent to bill it every week.
      expect(templateFrequencyApprovalsStillApply(
        monthly,
        { clientId: 'c2', clientBillingCycle: 'monthly' },
      )).toBe(false);
      expect(templateFrequencyApprovalsStillApply(
        monthly,
        { clientId: 'c1', clientBillingCycle: 'weekly' },
      )).toBe(false);
    });

    it('strips only the recorded answers, leaving amount edits alone', () => {
      const edits = [
        { template_line_id: 'l1', divergent_frequency_resolution: 'client-period' as const, line_name: 'Support' },
        { template_line_id: 'l2', fixed_base_rate: 90000 },
      ];
      expect(templateLineEditsWithoutFrequencyApprovals(edits)).toEqual([
        { template_line_id: 'l1', line_name: 'Support' },
        { template_line_id: 'l2', fixed_base_rate: 90000 },
      ]);
      const untouched = [{ template_line_id: 'l2', fixed_base_rate: 90000 }];
      expect(templateLineEditsWithoutFrequencyApprovals(untouched)).toBe(untouched);
    });

    it('leaves a stale answer blocking the clone once it is dropped', () => {
      const weeklyClient = makeView({ frequency: 'quarterly', clientCycle: 'weekly' });
      const approvedForMonthly = [
        { template_line_id: 'l1', divergent_frequency_resolution: 'client-period' as const },
      ];
      // The approval as recorded would store weekly billing without asking.
      expect(divergentTemplateLineBlocker(weeklyClient, approvedForMonthly)).toBeNull();
      expect(divergentTemplateLineBlocker(
        weeklyClient,
        templateLineEditsWithoutFrequencyApprovals(approvedForMonthly),
      )).toMatchObject({ kind: 'client-cadence', intent: { clientCycle: 'weekly' } });
    });
  });
});
