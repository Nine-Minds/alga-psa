import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  line: {} as Record<string, unknown>, writes: [] as Record<string, unknown>[],
  /** Billed/claimed service periods of the line: history that locks its cadence. */
  claims: [] as Record<string, unknown>[],
  authorize: vi.fn(), periods: vi.fn(), blocks: vi.fn(),
}));
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: any) => (...args: any[]) => action({ user_id: 'user', tenant: 'tenant', user_type: 'internal' }, { tenant: 'tenant' }, ...args),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) => action({ user_id: 'user', tenant: 'tenant', user_type: 'internal' }, { tenant: 'tenant' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('../src/lib/billing/billingMutationLock', () => ({ lockTenantBilling: vi.fn() }));
vi.mock('../src/lib/billing/contractAuthorization', async (original) => ({
  ...await original<typeof import('../src/lib/billing/contractAuthorization')>(),
  assertContractLineMutationAuthorized: state.authorize,
  ContractScopeError: class extends Error {},
}));
vi.mock('../src/actions/recurringServicePeriodSync', () => ({ syncRecurringServicePeriodsForContractLine: state.periods }));
vi.mock('../src/services/prepaidBlockIssuanceSync', () => ({ syncPrepaidBlockIssuancesForContractLine: state.blocks }));
vi.mock('@alga-psa/db', () => ({
  withTransaction: async (_db: any, run: any) => run(trx),
  createTenantKnex: async () => ({ knex: { transaction: (run: any) => run(trx) } }),
  tenantDb: (_conn: any, tenant: string) => {
    expect(tenant).toBe('tenant');
    return {
      tenantJoin: (query: any) => query,
      table: (name: string) => {
        const query: any = {
          where: () => query,
          orderBy: () => query,
          whereNotNull: () => query,
          whereNotIn: () => query,
          // Billed/claimed history and invoice detail rows (the cadence lock).
          select: async () => (name === 'recurring_service_periods' ? state.claims : []),
          first: async () => name === 'contract_templates' ? undefined
            : name === 'contracts' ? { owner_client_id: 'client' }
            : name === 'clients' ? { billing_cycle: 'monthly' } : { ...state.line },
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
import { addContractLine } from '../src/actions/contractLineMappingActions';

beforeEach(() => {
  vi.clearAllMocks();
  state.writes.length = 0;
  state.claims.length = 0;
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

  // This writer takes the whole mapping object, so it is another shape the
  // cadence of a billed line could change through. It cannot.
  it('refuses a cadence change on a billed line', async () => {
    state.claims.push({ lifecycle_state: 'billed', start: '2026-01-01', end: '2026-02-01' });

    if (path === 'exported action') {
      // The action surfaces it as the translated refusal the editor shows.
      expect(await save({ cadence_owner: 'client', billing_frequency: 'monthly' })).toMatchObject({
        messageKey: 'msp/contracts:contractLines.errors.protectedCadenceOwner',
      });
    } else {
      await expect(save({ cadence_owner: 'client', billing_frequency: 'monthly' })).rejects.toMatchObject({
        code: 'PROTECTED_CONTRACT_LINE_CADENCE_LOCKED',
      });
    }
    expect(state.writes).toEqual([]);
    expect(state.periods).not.toHaveBeenCalled();
  });

  it('still saves a billed line when the cadence is only repeated', async () => {
    state.claims.push({ lifecycle_state: 'billed', start: '2026-01-01', end: '2026-02-01' });

    await save({ cadence_owner: 'contract', custom_rate: 95000 });

    expect(state.writes).toHaveLength(1);
    expect(state.line).toMatchObject({ cadence_owner: 'contract', billing_frequency: 'quarterly', custom_rate: 95000 });
  });
});


describe.each(['attachment action', 'attachment model'] as const)('%s copy frequency policy', (path) => {
  const attach = (resolution?: 'contract-cadence' | 'client-period') => path === 'attachment action'
    ? addContractLine('contract', 'line', 90000, resolution)
    : ContractLineMapping.addContractLine(trx, 'tenant', 'contract', 'line', 90000, resolution);
  beforeEach(() => {
    state.line.contract_id = null;
    state.line.cadence_owner = 'client';
  });

  it('requires a choice for an unowned quarterly line before any attachment write', async () => {
    if (path === 'attachment action') {
      expect(await attach()).toMatchObject({ status: 'choice-required', authoredFrequency: 'quarterly', clientBillingCycle: 'monthly', authoredRate: 90000 });
    } else {
      await expect(attach()).rejects.toMatchObject({ choiceRequired: true, authoredFrequency: 'quarterly', clientBillingCycle: 'monthly' });
    }
    expect(state.writes).toEqual([]);
    expect(state.line.contract_id).toBeNull();
  });

  it.each([
    ['contract-cadence', 'contract', 'quarterly'],
    ['client-period', 'client', 'monthly'],
  ] as const)('attaches with the explicit %s resolution', async (resolution, owner, frequency) => {
    await attach(resolution);
    expect(state.writes).toHaveLength(1);
    expect(state.line).toMatchObject({ contract_id: 'contract', cadence_owner: owner, billing_frequency: frequency, custom_rate: 90000 });
  });

  it('copies an authored contract-cadence line without requiring a choice', async () => {
    state.line.cadence_owner = 'contract';
    await attach();
    expect(state.line).toMatchObject({ contract_id: 'contract', cadence_owner: 'contract', billing_frequency: 'quarterly' });
  });

  // Attaching states no timing, so the stored one is a fallback, not a request:
  // a legacy Hourly/Usage row holding 'advance' (which the engine resolves to
  // arrears anyway) must still attach. Refusing it would strand the line —
  // nothing on this path can choose a timing to resolve the refusal with.
  it('attaches a legacy metered line that stored advance timing', async () => {
    state.line.contract_line_type = 'Hourly';
    state.line.billing_frequency = 'monthly';
    state.line.billing_timing = 'advance';
    await attach();
    expect(state.writes).toHaveLength(1);
    expect(state.line).toMatchObject({
      contract_id: 'contract', cadence_owner: 'client', billing_frequency: 'monthly', billing_timing: 'arrears',
    });
  });

  it.each(['weekly', 'bi-weekly'])('refuses unsupported %s intent before attaching', async (frequency) => {
    state.line.billing_frequency = frequency;
    if (path === 'attachment action') {
      expect(await attach()).toMatchObject({ status: 'unsupported', clientBillingCycle: 'monthly', authoredFrequency: frequency });
    } else {
      await expect(attach()).rejects.toThrow(/this line's billing cycle is monthly.*supports monthly, quarterly, semi-annually, and annual/);
    }
    expect(state.writes).toEqual([]);
  });
});
