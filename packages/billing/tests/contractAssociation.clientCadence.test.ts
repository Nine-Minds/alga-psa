import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  line: {} as Record<string, unknown>, writes: [] as Record<string, unknown>[],
  authorize: vi.fn(), periods: vi.fn(), blocks: vi.fn(),
}));
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: any) => (...args: any[]) => action({ user_id: 'user', tenant: 'tenant' }, { tenant: 'tenant' }, ...args),
}));
vi.mock('../src/lib/billing/contractAuthorization', () => ({
  assertContractLineMutationAuthorized: state.authorize,
  ContractScopeError: class extends Error {},
}));
vi.mock('../src/actions/recurringServicePeriodSync', () => ({ syncRecurringServicePeriodsForContractLine: state.periods }));
vi.mock('../src/services/prepaidBlockIssuanceSync', () => ({ syncPrepaidBlockIssuancesForContractLine: state.blocks }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: { transaction: (run: any) => run(trx) } }),
  tenantDb: (_conn: any, tenant: string) => {
    expect(tenant).toBe('tenant');
    return {
      tenantJoin: (query: any) => query,
      table: (name: string) => {
        const query: any = {
          where: () => query,
          first: async () => name === 'contract_templates' ? undefined
            : name === 'contracts as ct' ? { contract_id: 'contract', billing_cycle: 'monthly' } : { ...state.line },
          update: (payload: any) => {
            state.writes.push(payload);
            Object.assign(state.line, payload);
            return query;
          },
          returning: async () => [{ ...state.line }],
          then: (resolve: any) => Promise.resolve(1).then(resolve),
        };
        return query;
      },
    };
  },
}));
const trx = { fn: { now: () => 'now' } } as any;
import { updateContractLineAssociation } from '../src/actions/contractActions';
import ContractLineMapping from '../src/models/contractLineMapping';

beforeEach(() => {
  vi.clearAllMocks();
  state.writes.length = 0;
  state.line = {
    tenant: 'tenant', contract_id: 'contract', contract_line_id: 'line',
    contract_line_type: 'Fixed', cadence_owner: 'contract', billing_frequency: 'quarterly', billing_timing: 'arrears',
  };
});

describe.each(['exported action', 'mapping model'] as const)('%s association frequency policy', (path) => {
  const save = (updates: any) => path === 'exported action'
    ? updateContractLineAssociation('contract', 'line', updates)
    : ContractLineMapping.updateContractLineAssociation(trx, 'tenant', 'contract', 'line', updates);

  it('refuses an unresolved switch before writing or regenerating periods', async () => {
    if (path === 'exported action') {
      expect(await save({ cadence_owner: 'client' })).toMatchObject({
        code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED', clientBillingCycle: 'monthly', authoredFrequency: 'quarterly',
      });
      expect(state.authorize).toHaveBeenCalled();
    } else {
      await expect(save({ cadence_owner: 'client' })).rejects.toMatchObject({ code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED' });
    }
    expect(state.writes).toEqual([]);
    expect(state.periods).not.toHaveBeenCalled();
    expect(state.blocks).not.toHaveBeenCalled();
  });

  it('keeps a legacy mismatch byte-identical when the full object repeats stored values', async () => {
    state.line.cadence_owner = 'client';
    await save({ cadence_owner: 'client', billing_frequency: 'quarterly', custom_rate: 95000 });
    expect(state.line).toMatchObject({ cadence_owner: 'client', billing_frequency: 'quarterly', custom_rate: 95000 });
    expect(state.writes).toHaveLength(1);
  });

  it('accepts an explicit client-period resolution', async () => {
    await save({ cadence_owner: 'client', billing_frequency: 'monthly' });
    expect(state.line).toMatchObject({ cadence_owner: 'client', billing_frequency: 'monthly' });
    expect(state.writes).toHaveLength(1);
    if (path === 'exported action') expect(state.periods).toHaveBeenCalled();
  });
});
