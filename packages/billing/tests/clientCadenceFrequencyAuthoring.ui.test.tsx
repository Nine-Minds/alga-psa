// @vitest-environment jsdom
//
// No screen offers a frequency the engine will ignore. Under the client's
// billing schedule the engine bills one CLIENT period at a time and never
// reads `contract_lines.billing_frequency`, so the authoring surfaces state
// the cycle, label the rate per client period, and point at the control that
// DOES let you bill on another frequency.

import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const template = typeof options?.defaultValue === 'string' ? options.defaultValue : key;
      return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(options?.[name] ?? `{{${name}}}`));
    },
  }),
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, ...rest }: any) => <label {...rest}>{children}</label>,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, options, value, onValueChange }: any) => (
    <div data-testid={id} data-value={value}>
      {options.map((option: any) => (
        <button key={option.value} type="button" onClick={() => onValueChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/RadioGroup', () => ({
  RadioGroup: ({ id, options, value, onChange }: any) => (
    <div data-testid={id}>
      {options.map((option: any) => (
        <button key={option.value} type="button" onClick={() => onChange(option.value)}>
          {option.value === value ? `* ${option.label}` : option.label}
        </button>
      ))}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({ money: (cents: number) => (cents / 100).toFixed(2) }),
}));
import { DivergentPresetFrequencyChoice } from '../src/components/billing-dashboard/contracts/DivergentPresetFrequencyChoice';

import {
  ClientCadenceFrequencyNotice,
  ContractCadenceFrequencyNotice,
} from '../src/components/billing-dashboard/contracts/ClientCadenceFrequencyNotice';
import {
  ContractLineFrequencyResolution,
  contractLineFrequencyNeedsSupportedChoice,
} from '../src/components/billing-dashboard/contracts/ContractLineFrequencyResolution';
import { resolveRecurringAuthoringPolicy } from '../../../shared/billingClients/recurringAuthoringPolicy';
import { projectFixedLinesForSubmission } from '../src/lib/contractWizardFixedLines';
import { DraftFrequencyChoice } from '../src/components/billing-dashboard/contracts/wizard-steps/DraftFrequencyChoice';
import { clearDraftLineFrequencies, draftClientCadenceFrequencyDivergence, keepDraftLineFrequenciesOnContractCadence } from '../src/components/billing-dashboard/contracts/wizard-steps/draftLineFrequency';

describe('ClientCadenceFrequencyNotice', () => {
  it('names the client cycle instead of offering a frequency', () => {
    render(<ClientCadenceFrequencyNotice clientBillingCycle="quarterly" />);
    expect(screen.getByText("Lines follow the client's billing schedule (quarterly).")).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('points at the control that bills on a different frequency', () => {
    render(<ClientCadenceFrequencyNotice clientBillingCycle="monthly" />);
    expect(
      screen.getByText('To bill on a different frequency, choose "Invoice on contract anniversary" below.'),
    ).toBeTruthy();
  });

  it('still reads sensibly before the client is known', () => {
    render(<ClientCadenceFrequencyNotice clientBillingCycle={null} />);
    // No client, no cycle to name: the sentence does not repeat itself.
    expect(screen.getByText("Lines follow the client's billing schedule.")).toBeTruthy();
  });

  // The pointer has to name a control the reader can reach. Quick add has no
  // cadence control of its own, so pointing "below" sent people looking for one
  // that is not there.
  it('sends quick add to the wizard, which is where the cadence choice lives', () => {
    render(<ClientCadenceFrequencyNotice clientBillingCycle="monthly" pointerTarget="contract-wizard" />);
    expect(
      screen.getByText(
        'To bill on a different frequency, create the contract in the contract wizard and choose "Invoice on contract anniversary".',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/below\./)).toBeNull();
  });

  it('names the Cadence Owner select when it sits above the notice', () => {
    render(<ClientCadenceFrequencyNotice clientBillingCycle="monthly" pointerTarget="cadence-above" />);
    expect(
      screen.getByText('To bill on a different frequency, set Cadence Owner above to "Contract anniversary".'),
    ).toBeTruthy();
  });

  it('sends the contract header to the Contract Lines tab, which owns line cadence', () => {
    render(<ClientCadenceFrequencyNotice clientBillingCycle="monthly" pointerTarget="contract-lines-tab" />);
    expect(
      screen.getByText(
        'To bill on a different frequency, open the Contract Lines tab, set the line to "Contract anniversary" and choose the frequency there.',
      ),
    ).toBeTruthy();
  });
});

// The header column is not what a contract-cadence line bills: the engine reads
// each line's frequency, so editing it would store a value nothing acts on.
describe('ContractCadenceFrequencyNotice', () => {
  it('states what the lines bill and where that frequency is set', () => {
    render(<ContractCadenceFrequencyNotice billedFrequency="quarterly" />);
    expect(screen.getByText("Lines bill quarterly on the contract's own schedule.")).toBeTruthy();
    expect(
      screen.getByText('To change it, open the Contract Lines tab and set the frequency on the line.'),
    ).toBeTruthy();
  });

  it('names no single frequency when the lines disagree', () => {
    render(<ContractCadenceFrequencyNotice billedFrequency="quarterly" mixed />);
    expect(screen.getByText('Lines bill on their own schedules, set on each line.')).toBeTruthy();
  });
});

describe('ContractLineFrequencyResolution', () => {
  const baseProps = {
    lineId: 'line-1',
    cadenceOwner: 'client' as const,
    clientBillingCycle: 'monthly',
    onChange: vi.fn(),
  };

  it('offers an editable frequency for a contract-cadence line (its frequency is honoured)', () => {
    const onChange = vi.fn();
    render(
      <ContractLineFrequencyResolution
        {...baseProps}
        onChange={onChange}
        cadenceOwner="contract"
        storedBillingFrequency="quarterly"
      />,
    );
    // The pointer in the client-cadence notice sends the reader here, so the
    // frequency has to be settable once the line is on the contract's schedule.
    const select = screen.getByTestId('contract-line-frequency-line-1');
    expect(select.getAttribute('data-value')).toBe('quarterly');
    fireEvent.click(screen.getByText('Annually'));
    expect(onChange).toHaveBeenCalledWith({ billing_frequency: 'annually' });
  });

  it('states the per-period billing and offers no choice when the line already agrees', () => {
    render(<ContractLineFrequencyResolution {...baseProps} storedBillingFrequency="monthly" />);
    expect(screen.getByText('Billed once per monthly client billing period.')).toBeTruthy();
    expect(screen.queryByTestId('contract-line-frequency-resolution-radio-line-1')).toBeNull();
  });

  it('offers both choices for a flagged line', () => {
    render(<ContractLineFrequencyResolution {...baseProps} storedBillingFrequency="quarterly" />);
    expect(screen.getByText('Bill quarterly on the contract’s own schedule')).toBeTruthy();
    expect(screen.getByText('Confirm the rate is per monthly client billing period')).toBeTruthy();
  });

  it('bills on the contract cadence at the authored frequency when asked', () => {
    const onChange = vi.fn();
    render(
      <ContractLineFrequencyResolution {...baseProps} onChange={onChange} storedBillingFrequency="quarterly" />,
    );
    fireEvent.click(screen.getByText('Bill quarterly on the contract’s own schedule'));
    expect(onChange).toHaveBeenCalledWith({ cadence_owner: 'contract', billing_frequency: 'quarterly' });
  });

  it('stores the client cycle when the rate is confirmed per client period', () => {
    const onChange = vi.fn();
    render(
      <ContractLineFrequencyResolution {...baseProps} onChange={onChange} storedBillingFrequency="quarterly" />,
    );
    fireEvent.click(screen.getByText('Confirm the rate is per monthly client billing period'));
    expect(onChange).toHaveBeenCalledWith({ cadence_owner: 'client', billing_frequency: 'monthly' });
  });

  it('offers only the confirm option when contract cadence cannot schedule the frequency', () => {
    render(<ContractLineFrequencyResolution {...baseProps} storedBillingFrequency="weekly" />);
    expect(screen.queryByText(/on the contract’s own schedule/)).toBeNull();
    expect(screen.getByText('Confirm the rate is per monthly client billing period')).toBeTruthy();
  });

  /**
   * A line with invoiced history keeps its locked terms, but the mismatch flag
   * has to be actionable: confirming the client period it already bills on
   * re-labels it without moving an invoice, while moving it to the contract's
   * own schedule would change how its future periods bill and is not offered.
   */
  describe('on a line with invoiced history', () => {
    it('offers the confirm choice and not the cadence switch', () => {
      const { container } = render(
        <ContractLineFrequencyResolution
          {...baseProps}
          storedBillingFrequency="quarterly"
          allowContractCadence={false}
        />,
      );
      expect(screen.getByText('Confirm the rate is per monthly client billing period')).toBeTruthy();
      expect(screen.queryByText(/on the contract’s own schedule/)).toBeNull();
      expect(
        container.querySelector('[data-automation-id="contract-line-frequency-billed-lock-line-1"]')?.textContent,
      ).toContain('has already been invoiced');
    });

    it('confirming states the client cycle', () => {
      const onChange = vi.fn();
      render(
        <ContractLineFrequencyResolution
          {...baseProps}
          onChange={onChange}
          storedBillingFrequency="quarterly"
          allowContractCadence={false}
        />,
      );
      fireEvent.click(screen.getByText('Confirm the rate is per monthly client billing period'));
      expect(onChange).toHaveBeenCalledWith({ cadence_owner: 'client', billing_frequency: 'monthly' });
    });

    it('never turns a billed contract-cadence line frequency into an editable select', () => {
      render(
        <ContractLineFrequencyResolution
          {...baseProps}
          cadenceOwner="contract"
          storedBillingFrequency="quarterly"
          allowContractCadence={false}
        />,
      );
      expect(screen.queryByTestId('contract-line-frequency-line-1')).toBeNull();
    });
  });

  it('is resolved once the draft states the client cycle', () => {
    render(
      <ContractLineFrequencyResolution
        {...baseProps}
        storedBillingFrequency="quarterly"
        draftBillingFrequency="monthly"
      />,
    );
    expect(screen.queryByTestId('contract-line-frequency-resolution-radio-line-1')).toBeNull();
  });

  /**
   * A weekly client's lines store 'weekly'. Moving one to Contract anniversary
   * kept that value: the materializer makes no periods for it, the sync retires
   * the client-cadence ones, and the engine refuses the charge. So the select
   * holds nothing and the editor asks for a supported frequency.
   */
  describe('moved onto a contract schedule that cannot bill the stored frequency', () => {
    it.each(['weekly', 'bi-weekly'])('holds no %s value and says why', (frequency) => {
      const { container } = render(
        <ContractLineFrequencyResolution
          {...baseProps}
          cadenceOwner="contract"
          clientBillingCycle={frequency}
          storedBillingFrequency={frequency}
        />,
      );
      expect(screen.getByTestId('contract-line-frequency-line-1').getAttribute('data-value')).toBe('');
      expect(
        container.querySelector('[data-automation-id="contract-line-frequency-required-line-1"]')?.textContent,
      ).toContain("The contract's own schedule cannot bill");
    });

    it('blocks the save until a supported frequency is chosen', () => {
      expect(contractLineFrequencyNeedsSupportedChoice({
        cadenceOwner: 'contract',
        billingFrequency: 'weekly',
      })).toBe(true);
      expect(contractLineFrequencyNeedsSupportedChoice({
        cadenceOwner: 'contract',
        billingFrequency: 'quarterly',
      })).toBe(false);
      // The same line left on the client's schedule saves as it always did.
      expect(contractLineFrequencyNeedsSupportedChoice({
        cadenceOwner: 'client',
        billingFrequency: 'weekly',
      })).toBe(false);
    });

    it('asks for a frequency when the line carries none at all', () => {
      const { container } = render(
        <ContractLineFrequencyResolution
          {...baseProps}
          cadenceOwner="contract"
          storedBillingFrequency={null}
        />,
      );
      expect(
        container.querySelector('[data-automation-id="contract-line-frequency-required-line-1"]')?.textContent,
      ).toContain('Choose the frequency this line bills');
      expect(contractLineFrequencyNeedsSupportedChoice({ cadenceOwner: 'contract' })).toBe(true);
    });

    it('clears the block once a supported frequency is picked', () => {
      const onChange = vi.fn();
      render(
        <ContractLineFrequencyResolution
          {...baseProps}
          onChange={onChange}
          cadenceOwner="contract"
          clientBillingCycle="weekly"
          storedBillingFrequency="weekly"
        />,
      );
      fireEvent.click(screen.getByText('Quarterly'));
      expect(onChange).toHaveBeenCalledWith({ billing_frequency: 'quarterly' });
    });
  });
});

describe('resumed draft whose line frequencies are not the client cycle', () => {
  const monthlyClientDraft = {
    cadence_owner: 'client' as const,
    client_billing_cycle: 'monthly',
    fixed_lines: [{ billing_frequency: 'quarterly' }, {}],
  };

  it('finds nothing to ask when every line already states the cycle', () => {
    expect(
      draftClientCadenceFrequencyDivergence({
        cadence_owner: 'client',
        client_billing_cycle: 'monthly',
        fixed_lines: [{ billing_frequency: 'monthly' }, {}],
        hourly_billing_frequency: 'monthly',
      }),
    ).toBeNull();
  });

  it('finds nothing to ask on the contract’s own schedule, where the frequency is honoured', () => {
    expect(
      draftClientCadenceFrequencyDivergence({ ...monthlyClientDraft, cadence_owner: 'contract' }),
    ).toBeNull();
  });

  it('leaves template mode to its per-line step', () => {
    expect(
      draftClientCadenceFrequencyDivergence({ ...monthlyClientDraft, template_id: 'tpl-1' }),
    ).toBeNull();
  });

  it('collects the divergent frequencies of every line type once', () => {
    expect(
      draftClientCadenceFrequencyDivergence({
        ...monthlyClientDraft,
        hourly_billing_frequency: 'quarterly',
        usage_billing_frequency: 'annually',
      }),
    ).toEqual({
      clientCycle: 'monthly',
      authoredFrequencies: ['quarterly', 'annually'],
      contractCadenceSupported: true,
    });
  });

  // Hourly and Usage services carry their line's own stored frequency — the one
  // the submission writes — so a resumed divergent one has to reach the choice
  // too, and both answers have to reach it back.
  it('asks about a resumed Hourly or Usage line frequency, and both answers settle it', () => {
    const draft = {
      cadence_owner: 'client' as const,
      client_billing_cycle: 'monthly',
      hourly_services: [{ cadence_owner: 'client' as const, billing_frequency: 'quarterly' }],
      usage_services: [{ cadence_owner: 'client' as const, billing_frequency: 'annually' }],
    };
    expect(draftClientCadenceFrequencyDivergence(draft)).toEqual({
      clientCycle: 'monthly',
      authoredFrequencies: ['quarterly', 'annually'],
      contractCadenceSupported: true,
    });

    const kept = { ...draft, ...keepDraftLineFrequenciesOnContractCadence(draft) };
    expect(kept.hourly_services).toEqual([{ cadence_owner: 'contract', billing_frequency: 'quarterly' }]);
    expect(kept.usage_services).toEqual([{ cadence_owner: 'contract', billing_frequency: 'annually' }]);
    expect(draftClientCadenceFrequencyDivergence(kept)).toBeNull();

    const cleared = { ...draft, ...clearDraftLineFrequencies(draft) };
    expect(cleared.hourly_services).toEqual([{ cadence_owner: 'client', billing_frequency: undefined }]);
    expect(cleared.usage_services).toEqual([{ cadence_owner: 'client', billing_frequency: undefined }]);
    expect(draftClientCadenceFrequencyDivergence(cleared)).toBeNull();
  });

  it('reports a weekly draft as unschedulable on the contract cadence', () => {
    expect(
      draftClientCadenceFrequencyDivergence({
        ...monthlyClientDraft,
        fixed_lines: [{ billing_frequency: 'weekly' }],
      })?.contractCadenceSupported,
    ).toBe(false);
  });

  it('names the client, the cycle and the authored frequency, and offers both answers', () => {
    const onResolve = vi.fn();
    render(
      <DraftFrequencyChoice
        divergence={draftClientCadenceFrequencyDivergence(monthlyClientDraft)!}
        clientName="Emerald City IT"
        onResolve={onResolve}
      />,
    );
    expect(
      screen.getByText(
        'This draft was saved with quarterly lines, but Emerald City IT bills monthly. Choose what these lines bill before finishing.',
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByText("Keep quarterly billing on the contract's own schedule"));
    expect(onResolve).toHaveBeenCalledWith('contract-cadence');
    fireEvent.click(screen.getByText("Bill every monthly on the client's billing schedule"));
    expect(onResolve).toHaveBeenLastCalledWith('client-period');
  });

  it('offers only the client-period answer for a frequency the contract cadence cannot bill', () => {
    render(
      <DraftFrequencyChoice
        divergence={
          draftClientCadenceFrequencyDivergence({
            ...monthlyClientDraft,
            fixed_lines: [{ billing_frequency: 'bi-weekly' }],
          })!
        }
        onResolve={vi.fn()}
      />,
    );
    expect(screen.queryByText(/on the contract's own schedule/)).toBeNull();
    expect(screen.getByText("Bill every monthly on the client's billing schedule")).toBeTruthy();
  });

  it('reads sensibly before the client name has loaded', () => {
    render(
      <DraftFrequencyChoice
        divergence={draftClientCadenceFrequencyDivergence(monthlyClientDraft)!}
        onResolve={vi.fn()}
      />,
    );
    expect(screen.getByText(/but this client bills monthly/)).toBeTruthy();
  });
});

it('confirms the effective overridden preset rate, including explicit zero and cleared rates', () => {
  const selection = {
    presetFixedConfigs: { preset: { base_rate: 90000 } },
    presetServices: {},
    presetDetailsLoaded: { preset: true },
    divergentPresetIntents: () => [{
      preset: { preset_id: 'preset', preset_name: 'Quarterly support', contract_line_type: 'Fixed' },
      intent: { status: 'choice-required', authoredFrequency: 'quarterly', clientCycle: 'monthly', contractCadenceSupported: true },
    }],
    divergentResolutions: {}, setDivergentResolution: vi.fn(),
    buildPresetOverrides: () => ({ base_rate: 120000 }),
  } as any;
  const { rerender } = render(<DivergentPresetFrequencyChoice presetSelection={selection} clientBillingCycle="monthly" />);
  expect(screen.getByText('Bill bundle 1200.00 quarterly on the contract’s own schedule')).toBeTruthy();
  expect(screen.getByText('Bill bundle 1200.00 every monthly (client schedule)')).toBeTruthy();
  expect(screen.queryByText(/900.00/)).toBeNull();
  selection.buildPresetOverrides = () => ({ base_rate: 0 });
  rerender(<DivergentPresetFrequencyChoice presetSelection={selection} clientBillingCycle="monthly" />);
  expect(screen.getByText('Bill bundle 0.00 every monthly (client schedule)')).toBeTruthy();
  selection.buildPresetOverrides = () => ({ base_rate: null });
  rerender(<DivergentPresetFrequencyChoice presetSelection={selection} clientBillingCycle="monthly" />);
  expect(screen.getByText('Bill every monthly (client schedule)')).toBeTruthy();
  expect(screen.queryByText(/900.00/)).toBeNull();
});

it('the draft keep-frequency choice updates the submitted line owner and passes authoring validation', () => {
  const draft = {
    cadence_owner: 'client' as const,
    client_billing_cycle: 'monthly',
    fixed_lines: [
      { line_key: 'legacy', cadence_owner: 'client' as const, billing_frequency: 'quarterly', base_rate: 90000, services: [{ service_id: 'svc', quantity: 1 }], enable_proration: false },
      { line_key: 'matching', billing_frequency: 'monthly', base_rate: 30000, services: [{ service_id: 'svc', quantity: 1 }], enable_proration: false },
      { line_key: 'contract', cadence_owner: 'contract' as const, billing_frequency: 'annually', base_rate: 120000, services: [{ service_id: 'svc', quantity: 1 }], enable_proration: false },
    ],
  };
  const onResolve = vi.fn();
  render(<DraftFrequencyChoice divergence={draftClientCadenceFrequencyDivergence(draft)!} onResolve={onResolve} />);
  fireEvent.click(screen.getByText("Keep quarterly billing on the contract's own schedule"));
  expect(onResolve).toHaveBeenCalledWith('contract-cadence');
  const resolved = { ...draft, ...keepDraftLineFrequenciesOnContractCadence(draft) };
  const submitted = projectFixedLinesForSubmission(resolved.fixed_lines);
  expect(submitted.map((line) => [line.cadence_owner, line.billing_frequency])).toEqual([
    ['contract', 'quarterly'], ['client', 'monthly'], ['contract', 'annually'],
  ]);
  for (const line of submitted) {
    expect(() => resolveRecurringAuthoringPolicy({
      lineType: 'Fixed', cadenceOwner: line.cadence_owner ?? resolved.cadence_owner,
      billingFrequency: line.billing_frequency, clientBillingCycle: 'monthly',
    })).not.toThrow();
  }
  expect(draftClientCadenceFrequencyDivergence(resolved)).toBeNull();
  // A default-only change must not hide an unresolved explicit client line.
  expect(draftClientCadenceFrequencyDivergence({ ...draft, cadence_owner: 'contract' })).not.toBeNull();
});
