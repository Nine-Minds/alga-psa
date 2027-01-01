import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A new usage configuration whose measurement mode is refused must not be
 * left behind in the wrong mode: the refusal has to reject the transaction,
 * and its reason has to reach the caller.
 */
const mocks = vi.hoisted(() => ({
  transition: vi.fn(),
  createConfiguration: vi.fn(async () => 'config-1'),
  transactionOutcome: vi.fn(),
}));

vi.mock('@alga-psa/db/models/user', () => ({
  default: {
    getUserRolesWithPermissions: async () => [{
      msp: true, client: false,
      permissions: (['billing:create']).map((grant) => {
        const [resource, action] = grant.split(':');
        return { resource, action, msp: true, client: false };
      }),
    }],
  },
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({
    knex: {
      // As knex does: commit when the callback resolves, roll back when it rejects.
      transaction: async (callback: (trx: unknown) => Promise<unknown>) => {
        try {
          const result = await callback({});
          mocks.transactionOutcome('commit');
          return result;
        } catch (error) {
          mocks.transactionOutcome('rollback');
          throw error;
        }
      },
    },
  }),
  runWithTenant: async (_tenant: string, callback: () => unknown) => callback(),
  withTransaction: vi.fn(),
  tenantDb: () => ({
    table: (table: string) => {
    const query = {
      where: () => query,
      select: () => query,
      forUpdate: () => query,
      first: async () => table === 'contract_lines' ? { contract_line_id: 'line-1' } : undefined,
    };
    return query;
    },
    tenantJoin: vi.fn(),
  }),
}));
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: unknown) => fn }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  actionError: (message: string) => ({ actionError: message }),
  permissionError: (message: string) => ({ permissionError: message }),
}));
vi.mock('../src/lib/billing/billingMutationLock', () => ({ lockTenantBilling: vi.fn() }));
vi.mock('../src/lib/billing/contractLineClientScope', () => ({
  assertContractLineClientScope: vi.fn(),
  assertContractConfigurationClientScope: vi.fn(),
}));
vi.mock('../src/actions/bucketOverlayActions', () => ({ upsertBucketOverlayInTransaction: vi.fn() }));
vi.mock('../src/lib/billing/usageMeasurementTransitions', () => ({
  setUsageMeasurementModeInTransaction: mocks.transition,
}));
vi.mock('../src/services/contractLineServiceConfigurationService', () => ({
  ContractLineServiceConfigurationService: class {
    getConfigurationForService = async () => null;
    createConfiguration = mocks.createConfiguration;
  },
}));

import { upsertPlanServiceConfiguration } from '../src/actions/contractLineServiceConfigurationActions';

const save = () => (upsertPlanServiceConfiguration as any)(
  { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' },
  { tenant: 'tenant-1' },
  { contractLineId: 'line-1', serviceId: 'service-1', measurement_mode: 'period_total' },
);

describe('upsertPlanServiceConfiguration measurement mode on a new configuration', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns the refusal reason and rolls the new configuration back', async () => {
    mocks.transition.mockResolvedValue({ ok: false, error: 'Bill the additive entries first.' });

    expect(await save()).toEqual({ actionError: 'Bill the additive entries first.' });
    expect(mocks.createConfiguration).toHaveBeenCalledOnce();
    expect(mocks.transactionOutcome.mock.calls).toEqual([['rollback']]);
  });

  it('commits the new configuration when the mode is accepted', async () => {
    mocks.transition.mockResolvedValue({ ok: true, measurement_mode: 'period_total' });

    expect(await save()).toBe('config-1');
    expect(mocks.transactionOutcome.mock.calls).toEqual([['commit']]);
  });
});
