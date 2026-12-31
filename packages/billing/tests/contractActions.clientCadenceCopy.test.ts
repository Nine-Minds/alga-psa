import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientCadenceFrequencyNotAllowedError } from '@shared/billingClients/clientCadenceFrequencyRule';

const mocks = vi.hoisted(() => ({
  addLine: vi.fn(),
  transaction: vi.fn(),
  syncPeriods: vi.fn(),
  syncBlocks: vi.fn(),
  permission: vi.fn(),
  permits: vi.fn(),
  lock: vi.fn(),
}));
vi.mock('../src/lib/billing/billingMutationLock', () => ({ lockTenantBilling: mocks.lock }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: mocks.permits }),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: { transaction: mocks.transaction } }),
  tenantDb: (conn: any) => ({ table: (table: string) => conn(table) }),
}));
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: unknown[]) =>
    action({ user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: mocks.permission }));
vi.mock('../src/repositories/contractLineRepository', () => ({ addContractLine: mocks.addLine }));
vi.mock('../src/actions/recurringServicePeriodSync', () => ({
  syncRecurringServicePeriodsForContractLine: mocks.syncPeriods,
}));
vi.mock('../src/services/prepaidBlockIssuanceSync', () => ({
  syncPrepaidBlockIssuancesForContractLine: mocks.syncBlocks,
}));

import { addContractLine } from '../src/actions/contractActions';

describe('exported template-copy action cadence choices', () => {
  const trx = (table: string) => {
    const builder: any = {};
    builder.where = () => builder;
    if (table === 'contracts') builder.first = async () => ({ owner_client_id: 'owner-client' });
    else if (table === 'client_contracts') builder.select = async () => [{ client_id: 'assigned-client' }];
    else throw new Error(`Unexpected table: ${table}`);
    return builder;
  };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.permission.mockResolvedValue(true);
    mocks.permits.mockResolvedValue(true);
    mocks.transaction.mockImplementation(async (run) => run(trx));
  });

  it.each(['contract-cadence', 'client-period'] as const)('passes %s to the transactional clone', async (resolution) => {
    const mapping = { contract_id: 'contract-1', contract_line_id: 'new-line' };
    mocks.addLine.mockResolvedValue(mapping);
    expect(await addContractLine('contract-1', 'template-line', 90000, resolution)).toEqual(mapping);
    expect(mocks.addLine).toHaveBeenCalledWith(trx, 'tenant-1', 'contract-1', 'template-line', 90000, resolution);
    expect(mocks.lock).toHaveBeenCalledWith(trx, 'tenant-1');
    expect(mocks.lock.mock.invocationCallOrder[0]).toBeLessThan(mocks.permits.mock.invocationCallOrder[0]);
    expect(mocks.permits).toHaveBeenCalledWith('client', 'owner-client');
    expect(mocks.permits).toHaveBeenCalledWith('client', 'assigned-client');
    expect(mocks.syncPeriods).toHaveBeenCalledWith(trx, expect.objectContaining({ contractLineId: 'new-line' }));
    expect(mocks.syncBlocks).toHaveBeenCalledWith(trx, 'tenant-1', 'new-line');
  });

  it.each([
    { frequency: 'quarterly', status: 'choice-required', supported: true },
    { frequency: 'weekly', status: 'unsupported', supported: false },
  ])('returns the localized typed $status refusal after the transaction rejects', async ({ frequency, status, supported }) => {
    mocks.addLine.mockRejectedValue(new ClientCadenceFrequencyNotAllowedError({
      authoredFrequency: frequency,
      clientBillingCycle: 'monthly',
      authoredRate: 90000,
      choiceRequired: true,
    }));
    const result = await addContractLine('contract-1', 'template-line');
    expect(result).toMatchObject({
      code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED',
      status,
      authoredFrequency: frequency,
      authoredRate: 90000,
      clientBillingCycle: 'monthly',
      contractCadenceSupported: supported,
      messageKey: expect.stringContaining('clientCadenceFrequency'),
    });
    expect(mocks.syncPeriods).not.toHaveBeenCalled();
    expect(mocks.syncBlocks).not.toHaveBeenCalled();
  });

  it('retains permission checks before the clone transaction', async () => {
    mocks.permission.mockResolvedValue(false);
    expect(await addContractLine('contract-1', 'template-line', 90000, 'client-period')).toHaveProperty('permissionError');
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.addLine).not.toHaveBeenCalled();
  });

  it.each(['owner-client', 'assigned-client'])('refuses hidden %s before the repository reads the cycle or copies', async (deniedClient) => {
    mocks.permits.mockImplementation(async (_kind, id) => id !== deniedClient);
    const result = await addContractLine('contract-1', 'template-line');
    expect(result).toMatchObject({
      permissionError: expect.stringContaining('client scope'),
      messageKey: 'msp/contracts:errors.contract.lineClientScopeDenied',
    });
    expect(result).not.toHaveProperty('clientBillingCycle');
    expect(mocks.addLine).not.toHaveBeenCalled();
    expect(mocks.syncPeriods).not.toHaveBeenCalled();
    expect(mocks.syncBlocks).not.toHaveBeenCalled();
  });
});
