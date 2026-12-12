// @vitest-environment jsdom
/**
 * The wizard's own round trip for a Prepaid Block line's schedule: a resumed
 * entry's `cadence_owner`/`billing_frequency` must survive editable wizard state
 * and come back out in the submission. When they did not, the save fell back to
 * the contract-wide answer and a contract-anniversary block beside a
 * client-cadence line was re-anchored onto the client's schedule at the same
 * frequency and the same price — invisible to the monthly-total guard.
 */
import { describe, expect, it } from 'vitest';
import { resolveRecurringAuthoringPolicy } from '@alga-psa/shared/billingClients/recurringAuthoringPolicy';
import {
  buildInitialContractWizardData,
  type ContractWizardData,
} from '../src/components/billing-dashboard/contracts/ContractWizard';
import {
  cadencePrepaidBlocksMonthlyCents,
  prepaidLineDraftsToSubmission,
} from '../src/components/billing-dashboard/contracts/prepaidBlockConfigDraft';
import {
  clearDraftLineFrequencies,
  draftClientCadenceFrequencyDivergence,
  keepDraftLineFrequenciesOnContractCadence,
} from '../src/components/billing-dashboard/contracts/wizard-steps/draftLineFrequency';
import {
  alternateLineFrequency,
  applyAlternateLineFrequency,
} from '../src/components/billing-dashboard/contracts/wizard-steps/alternateLineFrequency';

const blockConfig = {
  issue_mode: 'cadence' as const,
  rollover_periods: 0,
  block_minutes: 600,
  block_price: 90000,
  sold_as_service_id: null,
  expiry_months: null,
  trigger_on_exhaustion: false,
  trigger_threshold_percent: null,
  trigger_on_expiry: false,
  trigger_on_renewal: false,
  replenishment_tier: 'draft' as const,
};

const resumedMixedDraft = (): ContractWizardData =>
  ({
    client_id: 'client-1',
    contract_name: 'Example Support',
    start_date: '2026-01-01',
    // What resume settles on for the contract as a whole, because the fixed line
    // follows the client. The block below does not.
    cadence_owner: 'client',
    billing_frequency: 'monthly',
    client_billing_cycle: 'monthly',
    currency_code: 'USD',
    enable_proration: false,
    fixed_lines: [],
    product_services: [],
    hourly_services: [],
    usage_services: [],
    prepaid_block_lines: [
      {
        name: 'Prepaid Block',
        cadence_owner: 'contract',
        billing_frequency: 'monthly',
        services: [{ service_id: 'svc-a', service_name: 'Remote', hourly_rate: 12500 }],
        block: blockConfig,
      },
    ],
  }) as unknown as ContractWizardData;

// The per-entry resolution the save performs (contractWizardActions: the block
// entry's own values first, the contract-wide Hourly policy only as fallback).
const savedBlockSchedule = (entry: { cadence_owner?: string; billing_frequency?: string }) =>
  resolveRecurringAuthoringPolicy({
    lineType: 'Hourly',
    cadenceOwner: (entry.cadence_owner as 'client' | 'contract' | undefined) ?? 'client',
    billingFrequency: entry.billing_frequency ?? 'monthly',
    clientBillingCycle: 'monthly',
  });

describe('wizard resume of a Prepaid Block line', () => {
  it('carries the block line`s own schedule through editable state into the submission', () => {
    const initial = buildInitialContractWizardData(resumedMixedDraft());

    expect(initial.prepaid_block_drafts).toHaveLength(1);
    expect(initial.prepaid_block_drafts?.[0]).toMatchObject({
      cadence_owner: 'contract',
      billing_frequency: 'monthly',
    });

    const parsed = prepaidLineDraftsToSubmission(initial.prepaid_block_drafts);
    expect('lines' in parsed).toBe(true);
    if (!('lines' in parsed)) return;
    expect(parsed.lines[0]).toMatchObject({
      cadence_owner: 'contract',
      billing_frequency: 'monthly',
      block: { block_price: 90000 },
    });

    // ...and the save's per-entry policy therefore leaves it on the contract's
    // own schedule instead of re-anchoring it onto the client's.
    expect(savedBlockSchedule(parsed.lines[0])).toMatchObject({
      cadenceOwner: 'contract',
      billingFrequency: 'monthly',
    });
  });

  it('leaves a newly authored block without a schedule, so it inherits the contract-wide answer', () => {
    const draft = resumedMixedDraft() as any;
    delete draft.prepaid_block_lines[0].cadence_owner;
    delete draft.prepaid_block_lines[0].billing_frequency;

    const parsed = prepaidLineDraftsToSubmission(
      buildInitialContractWizardData(draft).prepaid_block_drafts,
    );
    expect('lines' in parsed).toBe(true);
    if (!('lines' in parsed)) return;
    expect(parsed.lines[0].cadence_owner).toBeUndefined();
    expect(parsed.lines[0].billing_frequency).toBeUndefined();
    expect(savedBlockSchedule(parsed.lines[0])).toMatchObject({
      cadenceOwner: 'client',
      billingFrequency: 'monthly',
    });
  });

  it('values the resumed block on its own cadence, not the contract-wide one', () => {
    const draft = resumedMixedDraft() as any;
    draft.prepaid_block_lines[0].billing_frequency = 'quarterly';
    const drafts = buildInitialContractWizardData(draft).prepaid_block_drafts ?? [];

    // Contract cadence honours the line's own quarterly fee: 900.00 a quarter.
    expect(
      cadencePrepaidBlocksMonthlyCents(drafts, 'monthly', {
        contractCadenceOwner: 'client',
        clientBillingCycle: 'monthly',
      }),
    ).toBe(30000);
    // The same block on the client's schedule bills 900.00 every client period.
    drafts[0].cadence_owner = 'client';
    expect(
      cadencePrepaidBlocksMonthlyCents(drafts, 'monthly', {
        contractCadenceOwner: 'client',
        clientBillingCycle: 'monthly',
      }),
    ).toBe(90000);
  });
});

/**
 * A Prepaid Block line stored on the client's schedule at a frequency the client
 * does not bill on is the same legacy mismatch the fixed lines have, and the
 * block editor has no cadence or frequency control at all. Without the block in
 * the wizard's divergence prompt the draft was refused on save with nothing the
 * user could act on.
 */
describe('resumed draft with a legacy divergent Prepaid Block line', () => {
  const legacyDivergentDraft = () => {
    const draft = resumedMixedDraft() as any;
    draft.prepaid_block_lines[0].cadence_owner = 'client';
    draft.prepaid_block_lines[0].billing_frequency = 'quarterly';
    return buildInitialContractWizardData(draft);
  };

  const savedBlockSchedules = (data: { prepaid_block_drafts?: any[] }) => {
    const parsed = prepaidLineDraftsToSubmission(data.prepaid_block_drafts);
    if (!('lines' in parsed)) throw new Error('block draft did not parse');
    return parsed.lines.map((entry) => savedBlockSchedule(entry));
  };

  it('is refused on save, which is why the wizard has to ask', () => {
    const parsed = prepaidLineDraftsToSubmission(legacyDivergentDraft().prepaid_block_drafts);
    expect('lines' in parsed).toBe(true);
    if (!('lines' in parsed)) return;
    expect(() => savedBlockSchedule(parsed.lines[0])).toThrowError(
      /quarterly/,
    );
  });

  it('asks about the block, offering both answers', () => {
    expect(draftClientCadenceFrequencyDivergence(legacyDivergentDraft())).toEqual({
      clientCycle: 'monthly',
      authoredFrequencies: ['quarterly'],
      contractCadenceSupported: true,
    });
  });

  it("keeps the block's quarterly fee on the contract's own schedule when asked", () => {
    const data = legacyDivergentDraft();
    const resolved = { ...data, ...keepDraftLineFrequenciesOnContractCadence(data) };

    expect(resolved.prepaid_block_drafts?.[0]).toMatchObject({
      cadence_owner: 'contract',
      billing_frequency: 'quarterly',
    });
    expect(savedBlockSchedules(resolved)).toEqual([
      expect.objectContaining({ cadenceOwner: 'contract', billingFrequency: 'quarterly' }),
    ]);
    expect(draftClientCadenceFrequencyDivergence(resolved)).toBeNull();
  });

  it('bills the block fee every client period when that is the answer', () => {
    const data = legacyDivergentDraft();
    const resolved = { ...data, ...clearDraftLineFrequencies(data) };

    expect(resolved.prepaid_block_drafts?.[0]).toMatchObject({ cadence_owner: 'client' });
    expect(resolved.prepaid_block_drafts?.[0].billing_frequency).toBeUndefined();
    expect(savedBlockSchedules(resolved)).toEqual([
      expect.objectContaining({ cadenceOwner: 'client', billingFrequency: 'monthly' }),
    ]);
    expect(draftClientCadenceFrequencyDivergence(resolved)).toBeNull();
  });

  it('leaves a block already on the contract cadence out of the question', () => {
    // The stored owner is decisive: the contract's own schedule honours the
    // frequency, so there is nothing to ask and nothing to rewrite.
    const data = buildInitialContractWizardData((() => {
      const draft = resumedMixedDraft() as any;
      draft.prepaid_block_lines[0].billing_frequency = 'quarterly';
      return draft;
    })());

    expect(draftClientCadenceFrequencyDivergence(data)).toBeNull();
    expect(savedBlockSchedules(data)).toEqual([
      expect.objectContaining({ cadenceOwner: 'contract', billingFrequency: 'quarterly' }),
    ]);
  });
});

/**
 * A Prepaid Block line on the CONTRACT's own schedule does bill on its stored
 * frequency, and the block editor has no frequency field — the Hourly step's one
 * "Alternate Billing Frequency" control is the only place to state it. That
 * control wrote the group field and the Hourly services, so a resumed quarterly
 * block read "same as contract" and kept billing quarterly whatever was picked:
 * the save resolves each block entry against its OWN frequency first.
 */
describe('the alternate frequency control and a contract-cadence Prepaid Block', () => {
  const resumedQuarterlyBlockDraft = () => {
    const draft = resumedMixedDraft() as any;
    draft.cadence_owner = 'contract';
    draft.billing_frequency = 'monthly';
    draft.prepaid_block_lines[0].cadence_owner = 'contract';
    draft.prepaid_block_lines[0].billing_frequency = 'quarterly';
    return buildInitialContractWizardData(draft);
  };

  const controlValue = (data: { hourly_billing_frequency?: string; billing_frequency: string; hourly_services?: any[]; prepaid_block_drafts?: any[] }) =>
    alternateLineFrequency({
      groupFrequency: data.hourly_billing_frequency,
      contractFrequency: data.billing_frequency,
      lines: [...(data.hourly_services ?? []), ...(data.prepaid_block_drafts ?? [])],
    });

  const savedSchedules = (data: { prepaid_block_drafts?: any[] }) => {
    const parsed = prepaidLineDraftsToSubmission(data.prepaid_block_drafts);
    if (!('lines' in parsed)) throw new Error('block draft did not parse');
    return parsed.lines.map((entry) => savedBlockSchedule(entry));
  };

  it('states the block frequency instead of the contract placeholder', () => {
    expect(controlValue(resumedQuarterlyBlockDraft() as any)).toBe('quarterly');
  });

  it('writes a monthly choice onto the block, and the save stores monthly', () => {
    const data = resumedQuarterlyBlockDraft();
    const chosen = {
      ...data,
      hourly_billing_frequency: 'monthly',
      prepaid_block_drafts: applyAlternateLineFrequency(data.prepaid_block_drafts ?? [], 'monthly'),
    };

    expect(controlValue(chosen as any)).toBe('monthly');
    expect(savedSchedules(chosen)).toEqual([
      expect.objectContaining({ cadenceOwner: 'contract', billingFrequency: 'monthly' }),
    ]);
    // What the step used to send: the group field alone leaves the block on its
    // stored quarterly schedule, which is the frequency the save writes.
    expect(savedSchedules({ ...data, hourly_billing_frequency: 'monthly' })).toEqual([
      expect.objectContaining({ cadenceOwner: 'contract', billingFrequency: 'quarterly' }),
    ]);
  });

  it('clearing the control returns the block to the contract frequency', () => {
    const data = resumedQuarterlyBlockDraft();
    const cleared = {
      ...data,
      hourly_billing_frequency: undefined,
      prepaid_block_drafts: applyAlternateLineFrequency(data.prepaid_block_drafts ?? [], undefined),
    };

    expect(cleared.prepaid_block_drafts?.[0].billing_frequency).toBeUndefined();
    expect(controlValue(cleared as any)).toBeUndefined();
    expect(savedSchedules(cleared)).toEqual([
      expect.objectContaining({ cadenceOwner: 'contract', billingFrequency: 'monthly' }),
    ]);
  });
});
