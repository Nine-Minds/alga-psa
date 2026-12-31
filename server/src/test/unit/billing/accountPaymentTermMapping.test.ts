import { expect, it, vi } from 'vitest';
import { accountDestinationProvider as provider } from '../../../lib/service-requests/mapping/destinations/accountDestinationProvider';
import { ClientModel } from '@alga-psa/shared/models/clientModel';

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: () => ({ where: () => ({ first: async () => ({ payment_terms: 'net_30' }) }) }) }),
}));
vi.mock('@alga-psa/db/tenantDb', () => ({
  tenantDb: () => ({ table: () => ({ where: () => ({ first: async () => undefined }) }) }),
}));
vi.mock('@alga-psa/shared/models/clientModel', () => ({ ClientModel: { updateClient: vi.fn() } }));

it.each([true, false])('validates mapped account terms before writing (dryRun=%s)', async dryRun => {
  vi.clearAllMocks();
  const apply = (value: string) => provider.applyField({
    knex: {} as any, tenant: 'tenant', targetRef: 'client', dryRun,
    field: provider.getTargetField('payment_terms')!, value,
  } as Parameters<typeof provider.applyField>[0]);
  await expect(apply('net_123')).rejects.toThrow('payment terms');
  await expect(apply('805baf81-e6a8-4846-83aa-1e5521e56789')).rejects.toThrow('payment terms');
  expect(ClientModel.updateClient).not.toHaveBeenCalled();
  await expect(apply('net_14')).resolves.toMatchObject({ status: 'applied', afterValue: 'net_14' });
  expect(ClientModel.updateClient).toHaveBeenCalledTimes(dryRun ? 0 : 1);
});
