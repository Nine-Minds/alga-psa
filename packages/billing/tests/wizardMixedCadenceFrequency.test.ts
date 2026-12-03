import { describe, expect, it } from 'vitest';
import { alternateLineFrequency, applyAlternateLineFrequency } from '../src/components/billing-dashboard/contracts/wizard-steps/alternateLineFrequency';
import { wizardLineBillingFrequency } from '../src/lib/wizardLineBillingFrequency';
import { recurringShapeFromWizard } from '../src/lib/contractRecurringShape';
import { resolveRecurringAuthoringPolicy } from '@alga-psa/shared/billingClients/recurringAuthoringPolicy';
import { clearDraftLineFrequencies, draftClientCadenceFrequencyDivergence, keepDraftLineFrequenciesOnContractCadence } from '../src/components/billing-dashboard/contracts/wizard-steps/draftLineFrequency';

describe('group frequency changes on mixed resumed drafts', () => {
  it('does not display a client line frequency as the contract group choice', () => {
    expect(alternateLineFrequency({ contractFrequency: 'monthly', lines: [
      { cadence_owner: 'client', billing_frequency: 'annually' },
      { cadence_owner: 'contract', billing_frequency: 'quarterly' },
    ] })).toBe('quarterly');
  });

  it.each(['annually', undefined])('preserves explicit client frequencies when choosing %s', (choice) => {
    const lines = [
      { cadence_owner: 'client' as const, billing_frequency: 'monthly' },
      { cadence_owner: 'client' as const },
      { cadence_owner: 'contract' as const, billing_frequency: 'quarterly' },
      { billing_frequency: 'quarterly' },
    ];
    const changed = applyAlternateLineFrequency(lines, choice);
    expect(changed[0]).toEqual(lines[0]);
    expect(changed[1]).toEqual(lines[1]);
    expect(changed[2].billing_frequency).toBe(choice);
    expect(changed[3].billing_frequency).toBe(choice);
    expect(lines[2].billing_frequency).toBe('quarterly');
  });

  it.each(['hourly', 'usage', 'prepaid'] as const)('%s lines keep a client cycle through group editing, clearing and save policy', (kind) => {
    for (const choice of ['annually', undefined]) {
      for (const storedFrequency of ['monthly', undefined]) {
        const client = { service_id: 'client', service_name: 'Client', cadence_owner: 'client' as const, billing_frequency: storedFrequency };
        const contract = { service_id: 'contract', service_name: 'Contract', cadence_owner: 'contract' as const, billing_frequency: 'quarterly' };
        const lines = applyAlternateLineFrequency([client, contract], choice);
        const defaults = { cadenceOwner: 'contract', clientBillingCycle: 'monthly', groupFrequency: choice, contractFrequency: 'quarterly' };
        const resolved = lines.map(line => resolveRecurringAuthoringPolicy({
          lineType: kind === 'usage' ? 'Usage' : 'Hourly', cadenceOwner: line.cadence_owner,
          billingFrequency: wizardLineBillingFrequency(line, defaults), clientBillingCycle: 'monthly',
        }));
        expect(resolved.map(p => p.billingFrequency)).toEqual(['monthly', choice ?? 'quarterly']);
        const draft: any = {
          cadence_owner: 'contract', client_billing_cycle: 'monthly', billing_frequency: 'quarterly',
          hourly_billing_frequency: choice, usage_billing_frequency: choice,
          hourly_services: kind === 'hourly' ? lines : [], usage_services: kind === 'usage' ? lines : [],
          prepaid_block_lines: kind === 'prepaid' ? lines.map(line => ({ ...line,
            name: line.service_name, services: [{ service_id: line.service_id, hourly_rate: 15000 }],
            block: { issueMode: 'cadence', hours: '10', priceMinor: 90000 },
          })) : [],
        };
        expect(recurringShapeFromWizard(draft).filter(entry => entry.kind === kind).map(entry => entry.attrs.frequency).sort())
          .toEqual(['monthly', choice ?? 'quarterly'].sort());
      }
    }
  });

  it('inherits client cadence without using an alternate group frequency', () => {
    expect(wizardLineBillingFrequency({}, { cadenceOwner: 'client', clientBillingCycle: 'monthly', groupFrequency: 'annually', contractFrequency: 'quarterly' })).toBe('monthly');
  });

  it.each(['fixed', 'hourly', 'usage', 'prepaid'] as const)('%s client-period resolution survives contract-wide quarterly defaults', (kind) => {
    const lines = [
      { line_key: 'client', service_id: 'client', cadence_owner: 'client' as const, billing_frequency: 'annually', base_rate: 90000, services: [{ service_id: 'client' }] },
      { line_key: 'contract', service_id: 'contract', cadence_owner: 'contract' as const, billing_frequency: 'annually', base_rate: 120000, services: [{ service_id: 'contract' }] },
    ];
    const key = { fixed: 'fixed_lines', hourly: 'hourly_services', usage: 'usage_services', prepaid: 'prepaid_block_drafts' }[kind];
    const draft = {
      cadence_owner: 'contract' as const, billing_frequency: 'quarterly', client_billing_cycle: 'monthly',
      fixed_lines: [], hourly_services: [], usage_services: [], prepaid_block_drafts: [], [key]: lines,
    };
    expect(draftClientCadenceFrequencyDivergence(draft)?.authoredFrequencies).toEqual(['annually']);
    const cleared = { ...draft, ...clearDraftLineFrequencies(draft) };
    expect(draftClientCadenceFrequencyDivergence(cleared)).toBeNull();
    const resolvedLines = cleared[key as keyof typeof cleared] as typeof lines;
    expect(resolvedLines.map(line => line.billing_frequency)).toEqual([undefined, 'annually']);
    const defaults = { cadenceOwner: cleared.cadence_owner, clientBillingCycle: cleared.client_billing_cycle, contractFrequency: cleared.billing_frequency };
    const policies = resolvedLines.map(line => resolveRecurringAuthoringPolicy({
      lineType: kind === 'fixed' ? 'Fixed' : kind === 'usage' ? 'Usage' : 'Hourly',
      cadenceOwner: line.cadence_owner,
      billingFrequency: wizardLineBillingFrequency(line, defaults),
      clientBillingCycle: cleared.client_billing_cycle,
    }));
    expect(policies.map(policy => [policy.cadenceOwner, policy.billingFrequency])).toEqual([
      ['client', 'monthly'], ['contract', 'annually'],
    ]);
    const shape = recurringShapeFromWizard({ ...cleared, prepaid_block_lines: cleared.prepaid_block_drafts });
    expect(shape.filter(entry => entry.kind === kind).map(entry => [entry.attrs.cadence_owner, entry.attrs.frequency]))
      .toEqual(policies.map(policy => [policy.cadenceOwner, policy.billingFrequency]));

    const kept = { ...draft, ...keepDraftLineFrequenciesOnContractCadence(draft) };
    expect(recurringShapeFromWizard({ ...kept, prepaid_block_lines: kept.prepaid_block_drafts })
      .filter(entry => entry.kind === kind).map(entry => [entry.attrs.cadence_owner, entry.attrs.frequency]))
      .toEqual([['contract', 'annually'], ['contract', 'annually']]);
  });

  it.each(['fixed', 'product'] as const)('%s save policy and projection preserve explicit frequencies and resolve missing frequencies by owner', (kind) => {
    const lines = [
      { cadence_owner: 'client' as const, billing_frequency: undefined },
      { cadence_owner: 'client' as const, billing_frequency: 'monthly' },
      { cadence_owner: 'contract' as const, billing_frequency: 'annually' },
      { cadence_owner: 'contract' as const, billing_frequency: undefined },
    ].map((line, index) => ({ ...line, line_key: String(index), service_id: String(index), quantity: 1, base_rate: 90000, services: [{ service_id: String(index) }] }));
    const policies = lines.map(line => resolveRecurringAuthoringPolicy({
      lineType: kind === 'fixed' ? 'Fixed' : 'Product', cadenceOwner: line.cadence_owner,
      billingFrequency: wizardLineBillingFrequency(line, { cadenceOwner: 'contract', clientBillingCycle: 'monthly', contractFrequency: 'quarterly' }),
      clientBillingCycle: 'monthly',
    }));
    expect(policies.map(policy => policy.billingFrequency)).toEqual(['monthly', 'monthly', 'annually', 'quarterly']);
    const shape = recurringShapeFromWizard({
      cadence_owner: 'contract', billing_frequency: 'quarterly', client_billing_cycle: 'monthly',
      fixed_lines: kind === 'fixed' ? lines : [], product_services: kind === 'product' ? lines : [],
    });
    expect(shape.map(entry => entry.attrs.frequency)).toEqual(policies.map(policy => policy.billingFrequency));
    expect(() => resolveRecurringAuthoringPolicy({
      lineType: kind === 'fixed' ? 'Fixed' : 'Product', cadenceOwner: 'client', clientBillingCycle: 'monthly',
      billingFrequency: wizardLineBillingFrequency({ cadence_owner: 'client', billing_frequency: 'annually' }, { clientBillingCycle: 'monthly', contractFrequency: 'quarterly' }),
    })).toThrow(/monthly/);
  });
});
