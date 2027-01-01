import { describe, expect, it } from 'vitest';
import type { ContractWizardFixedLine } from '@alga-psa/types';
import {
  diffRecurringShapes,
  recurringShapeFromStoredLines,
  recurringShapeFromWizard,
  type StoredRecurringLine,
} from './contractRecurringShape';

const member = (service_id: string, extra: Record<string, unknown> = {}) => ({
  service_id,
  service_name: service_id,
  item_kind: 'service',
  quantity: 1,
  custom_rate: null,
  pricing_basis: 'bundle',
  ...extra,
});

const storedFixed = (id: string, over: Partial<StoredRecurringLine> = {}): StoredRecurringLine => ({
  contract_line_id: id,
  contract_line_name: id,
  contract_line_type: 'Fixed',
  billing_frequency: 'monthly',
  billing_timing: 'arrears',
  cadence_owner: 'client',
  enable_proration: false,
  custom_rate: null,
  members: [],
  ...over,
});

const wizardLine = (key: string, over: Partial<ContractWizardFixedLine> = {}): ContractWizardFixedLine => ({
  line_key: key,
  contract_line_name: key,
  billing_frequency: 'monthly',
  billing_timing: 'arrears',
  enable_proration: false,
  base_rate: null,
  services: [],
  ...over,
});

const ctx = { contractBillingFrequency: 'monthly' };
const base = { billing_frequency: 'monthly', billing_timing: 'arrears', cadence_owner: 'client' };

const svc = (service_id: string, over: Record<string, unknown> = {}) => ({
  service_id,
  quantity: 1,
  pricing_basis: 'bundle' as const,
  ...over,
});

describe('contractRecurringShape', () => {
  it('two bundle lines at different rates agree', () => {
    const stored = [
      storedFixed('A', { custom_rate: 300000, members: [member('s1'), member('s2')] }),
      storedFixed('B', { custom_rate: 105000, members: [member('s3')] }),
    ];
    const wizard = recurringShapeFromWizard({
      ...base,
      fixed_lines: [
        wizardLine('A', { base_rate: 300000, services: [svc('s1'), svc('s2')] }),
        wizardLine('B', { base_rate: 105000, services: [svc('s3')] }),
      ],
    });
    expect(diffRecurringShapes(recurringShapeFromStoredLines(stored, ctx), wizard)).toEqual([]);
  });

  it('a service-less custom line agrees, and is dropped if the wizard loses it', () => {
    const stored = [storedFixed('Custom', { custom_rate: 70000 })];
    const kept = recurringShapeFromWizard({ ...base, fixed_lines: [wizardLine('Custom', { base_rate: 70000 })] });
    expect(diffRecurringShapes(recurringShapeFromStoredLines(stored, ctx), kept)).toEqual([]);
    const dropped = diffRecurringShapes(recurringShapeFromStoredLines(stored, ctx), recurringShapeFromWizard(base));
    expect(dropped).toHaveLength(1);
    expect(dropped[0].message).toContain('Custom: would be dropped');
  });

  it('mixed unit + bundle line and per-seat lines agree', () => {
    const stored = [
      storedFixed('Mixed', {
        custom_rate: 50000,
        members: [member('seat', { pricing_basis: 'unit', quantity: 5, unit_rate: 15000 }), member('b')],
      }),
      storedFixed('Seats2', { members: [member('seat2', { pricing_basis: 'unit', quantity: 3, unit_rate: 2000 })] }),
    ];
    const wizard = recurringShapeFromWizard({
      ...base,
      fixed_lines: [
        wizardLine('Mixed', {
          base_rate: 50000,
          services: [svc('seat', { pricing_basis: 'unit', quantity: 5, unit_rate: 15000 }), svc('b')],
        }),
        wizardLine('Seats2', { services: [svc('seat2', { pricing_basis: 'unit', quantity: 3, unit_rate: 2000 })] }),
      ],
    });
    expect(diffRecurringShapes(recurringShapeFromStoredLines(stored, ctx), wizard)).toEqual([]);
  });

  it('reports a rate change and a frequency change', () => {
    const stored = recurringShapeFromStoredLines(
      [storedFixed('A', { custom_rate: 300000, members: [member('s1')] })],
      ctx,
    );
    const wizard = recurringShapeFromWizard({
      ...base,
      fixed_lines: [wizardLine('A', { base_rate: 100000, billing_frequency: 'quarterly', services: [svc('s1')] })],
    });
    const messages = diffRecurringShapes(stored, wizard).map((d) => d.message);
    expect(messages).toContain('A: recurring amount would change from 300000 to 100000');
    expect(messages).toContain('A: billing frequency would change from monthly to quarterly');
  });

  it('refuses a fixed line mixing product and service members, naming the line', () => {
    const stored = recurringShapeFromStoredLines(
      [storedFixed('Mix', { custom_rate: 1000, members: [member('s1'), member('p1', { item_kind: 'product' })] })],
      ctx,
    );
    const wizard = recurringShapeFromWizard({
      ...base,
      fixed_lines: [wizardLine('Mix', { base_rate: 1000, services: [svc('s1')] })],
      product_services: [{ service_id: 'p1', service_name: 'p1', quantity: 1 }],
    });
    const diff = diffRecurringShapes(stored, wizard);
    expect(diff).toHaveLength(1);
    expect(diff[0].message).toContain('Mix: services would change');
  });

  it('hourly lines are compared per service: equal lines merge, different frequencies differ', () => {
    const hourlyLine = (id: string, serviceId: string, freq: string): StoredRecurringLine => ({
      contract_line_id: id,
      contract_line_type: 'Hourly',
      billing_frequency: freq,
      billing_timing: 'arrears',
      cadence_owner: 'client',
      members: [{ ...member(serviceId), resolved_rate: 12000 }],
    });
    const wizardHourly = {
      ...base,
      hourly_billing_frequency: 'monthly',
      hourly_services: [
        { service_id: 'h1', hourly_rate: 12000 },
        { service_id: 'h2', hourly_rate: 12000 },
      ],
    };
    const merged = recurringShapeFromStoredLines([hourlyLine('L1', 'h1', 'monthly'), hourlyLine('L2', 'h2', 'monthly')], ctx);
    expect(diffRecurringShapes(merged, recurringShapeFromWizard(wizardHourly))).toEqual([]);
    const split = recurringShapeFromStoredLines([hourlyLine('L1', 'h1', 'monthly'), hourlyLine('L2', 'h2', 'quarterly')], ctx);
    expect(diffRecurringShapes(split, recurringShapeFromWizard(wizardHourly)).length).toBeGreaterThan(0);
  });

  it('a stored location the wizard cannot hold is refused', () => {
    const stored = recurringShapeFromStoredLines(
      [storedFixed('A', { location_id: 'loc-1', custom_rate: 1000, members: [member('s1')] })],
      ctx,
    );
    const wizard = recurringShapeFromWizard({ ...base, fixed_lines: [wizardLine('A', { base_rate: 1000, services: [svc('s1')] })] });
    expect(diffRecurringShapes(stored, wizard).map((d) => d.message)).toContain(
      'A: location would change from loc-1 to none',
    );
  });

  describe('hourly/usage timing is arrears-only on the wizard side', () => {
    const advanceWizard = {
      ...base,
      billing_timing: 'advance',
      // billing_timing undefined = the line inherits the contract default
      fixed_lines: [wizardLine('A', { billing_timing: undefined, base_rate: 1000, services: [svc('s1')] })],
      hourly_services: [{ service_id: 'h1', hourly_rate: 12000 }],
      usage_services: [{ service_id: 'u1', unit_rate: 500, unit_of_measure: 'GB' }],
    };
    const storedHourly = (timing: string): StoredRecurringLine => ({
      contract_line_id: 'LH',
      contract_line_type: 'Hourly',
      billing_frequency: 'monthly',
      billing_timing: timing,
      cadence_owner: 'client',
      members: [{ ...member('h1'), resolved_rate: 12000 }],
    });
    const storedUsage: StoredRecurringLine = {
      contract_line_id: 'LU',
      contract_line_type: 'Usage',
      billing_frequency: 'monthly',
      billing_timing: 'arrears',
      cadence_owner: 'client',
      members: [{ ...member('u1'), resolved_rate: 500, unit_of_measure: 'GB' }],
    };
    const storedAdvanceFixed = storedFixed('A', { billing_timing: 'advance', custom_rate: 1000, members: [member('s1')] });

    it('an advance default with hourly and usage stored as arrears has no difference', () => {
      const stored = recurringShapeFromStoredLines([storedAdvanceFixed, storedHourly('arrears'), storedUsage], ctx);
      expect(diffRecurringShapes(stored, recurringShapeFromWizard(advanceWizard))).toEqual([]);
    });

    it('a legacy hourly row stored as advance still differs', () => {
      const stored = recurringShapeFromStoredLines([storedAdvanceFixed, storedHourly('advance'), storedUsage], ctx);
      expect(diffRecurringShapes(stored, recurringShapeFromWizard(advanceWizard)).length).toBeGreaterThan(0);
    });

    it('matches stored lines when inheriting fixed lines resume as undefined and overridden fixed lines stay explicit', () => {
      const stored = recurringShapeFromStoredLines(
        [
          storedFixed('Overridden', { billing_timing: 'arrears', custom_rate: 1000, members: [member('s1')] }),
          storedFixed('Inheriting', { billing_timing: 'advance', custom_rate: 2000, members: [member('s2')] }),
          storedFixed('Products', {
            billing_timing: 'advance',
            members: [member('p1', { item_kind: 'product', quantity: 2, custom_rate: 500 })],
          }),
          storedHourly('arrears'),
          storedUsage,
        ],
        ctx,
      );
      const resumed = recurringShapeFromWizard({
        ...base,
        billing_timing: 'advance',
        fixed_lines: [
          wizardLine('Overridden', { billing_timing: 'arrears', base_rate: 1000, services: [svc('s1')] }),
          wizardLine('Inheriting', { billing_timing: undefined, base_rate: 2000, services: [svc('s2')] }),
        ],
        product_services: [{ service_id: 'p1', service_name: 'p1', quantity: 2, custom_rate: 500 }],
        hourly_services: [{ service_id: 'h1', hourly_rate: 12000 }],
        usage_services: [{ service_id: 'u1', unit_rate: 500, unit_of_measure: 'GB' }],
      });
      expect(diffRecurringShapes(stored, resumed)).toEqual([]);
    });
  });
});

/**
 * A prepaid block carries its block fee on its own schedule. Resuming a draft
 * that mixes schedules used to settle on one contract-wide cadence owner and
 * rebuild the block from it, moving a contract-anniversary block onto the
 * client's — an anchor change at the SAME frequency, which the monthly-total
 * guard cannot see. The block is on the fidelity check now.
 */
describe('prepaid block schedules', () => {
  const storedBlock = (over: Partial<StoredRecurringLine> = {}): StoredRecurringLine => ({
    contract_line_id: 'PB',
    contract_line_name: 'Prepaid Block',
    contract_line_type: 'Hourly',
    billing_frequency: 'monthly',
    billing_timing: 'arrears',
    cadence_owner: 'contract',
    is_prepaid_block: true,
    members: [member('svc-block', { resolved_rate: 12000 })],
    ...over,
  });
  const wizardWithBlock = (over: Record<string, unknown> = {}) => recurringShapeFromWizard({
    ...base,
    fixed_lines: [wizardLine('A', { base_rate: 90000, services: [svc('svc-1')] })],
    prepaid_block_lines: [{
      name: 'Prepaid Block',
      cadence_owner: 'contract',
      billing_frequency: 'monthly',
      services: [{ service_id: 'svc-block' }],
      ...over,
    }],
  } as never);
  const storedMixed = (block: StoredRecurringLine) => recurringShapeFromStoredLines(
    [storedFixed('A', { custom_rate: 90000, members: [member('svc-1')] }), block],
    ctx,
  );

  it('round-trips a contract-cadence block beside a client-cadence fixed line', () => {
    expect(diffRecurringShapes(storedMixed(storedBlock()), wizardWithBlock())).toEqual([]);
  });

  it('refuses a resume that would move the block onto the client schedule', () => {
    expect(diffRecurringShapes(storedMixed(storedBlock()), wizardWithBlock({ cadence_owner: 'client' }))
      .map((d) => d.message)).toContain('Prepaid Block: cadence owner would change from contract to client');
  });

  it('refuses a resume that would re-anchor its frequency', () => {
    expect(diffRecurringShapes(storedMixed(storedBlock()), wizardWithBlock({ billing_frequency: 'quarterly' }))
      .map((d) => d.message)).toContain('Prepaid Block: billing frequency would change from monthly to quarterly');
  });

  it('never projects the block as the hourly members it is not', () => {
    const shape = recurringShapeFromStoredLines([storedBlock()], ctx);
    expect(shape.map((entry) => entry.kind)).toEqual(['prepaid']);
  });
});

it('round-trips mixed quote cadences for fixed, hourly and usage lines', () => {
  const stored = recurringShapeFromStoredLines([
    storedFixed('monthly', { custom_rate: 90000, members: [member('svc-1')] }),
    storedFixed('annual', { cadence_owner: 'contract', billing_frequency: 'annually', custom_rate: 120000, members: [member('svc-2')] }),
    storedFixed('hourly', { contract_line_type: 'Hourly', cadence_owner: 'contract', billing_frequency: 'quarterly', members: [member('svc-3', { resolved_rate: 15000 })] }),
    storedFixed('usage', { contract_line_type: 'Usage', cadence_owner: 'contract', billing_frequency: 'annually', members: [member('svc-4', { resolved_rate: 200 })] }),
  ], ctx);
  const resumed = recurringShapeFromWizard({
    ...base,
    fixed_lines: [
      wizardLine('monthly', { base_rate: 90000, services: [svc('svc-1')] }),
      wizardLine('annual', { cadence_owner: 'contract', billing_frequency: 'annually', base_rate: 120000, services: [svc('svc-2')] }),
    ],
    hourly_services: [{ service_id: 'svc-3', cadence_owner: 'contract', billing_frequency: 'quarterly', hourly_rate: 15000 }],
    usage_services: [{ service_id: 'svc-4', cadence_owner: 'contract', billing_frequency: 'annually', unit_rate: 200 }],
  });
  expect(diffRecurringShapes(stored, resumed)).toEqual([]);
});
