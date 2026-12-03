import { describe, expect, it } from 'vitest';
import { alternateLineFrequency, applyAlternateLineFrequency } from '../src/components/billing-dashboard/contracts/wizard-steps/alternateLineFrequency';
import { wizardLineBillingFrequency } from '../src/lib/wizardLineBillingFrequency';
import { recurringShapeFromWizard } from '../src/lib/contractRecurringShape';
import { resolveRecurringAuthoringPolicy } from '@alga-psa/shared/billingClients/recurringAuthoringPolicy';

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
});
