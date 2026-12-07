import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ permits: vi.fn(), update: vi.fn(), lock: vi.fn() }));
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => (...args: any[]) => fn({
  tenant: 'tenant', user_type: 'internal', user_id: 'operator',
}, { tenant: 'tenant' }, ...args) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/shared/billingClients/billingMutationLock', () => ({ lockTenantBilling: mocks.lock }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: mocks.permits }),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: { transaction: async (fn: any) => fn({}) } }),
  withTransaction: async (_knex: any, fn: any) => fn({}),
  tenantDb: () => ({
    tenantJoin: (q: any) => q,
    table: () => {
      const q: any = { where: () => q, select: () => q, first: async () => ({
        client_contract_id: 'source', client_id: 'excluded-client', status: 'pending',
      }), update: mocks.update }; return q;
    },
  }),
}));
import {
  markRenewalQueueItemRenewing, markRenewalQueueItemNonRenewing, snoozeRenewalQueueItem,
  assignRenewalQueueItemOwner, completeRenewalQueueItemForNonRenewal, retryRenewalQueueTicketCreation,
} from '@alga-psa/billing/actions/renewalsQueueActions';

beforeEach(() => { vi.clearAllMocks(); mocks.permits.mockResolvedValue(false); });
it.each([
  ['mark renewing', () => markRenewalQueueItemRenewing('source')],
  ['mark non-renewing', () => markRenewalQueueItemNonRenewing('source')],
  ['snooze', () => snoozeRenewalQueueItem('source', '2099-01-01')],
  ['assign owner', () => assignRenewalQueueItemOwner('source', null)],
  ['complete non-renewal', () => completeRenewalQueueItemForNonRenewal('source')],
  ['retry ticket', () => retryRenewalQueueTicketCreation('source')],
])('denies %s on an excluded client without mutating anything', async (_label, action) => {
  const result = await (action as () => Promise<unknown>)();
  expect(result).toHaveProperty('permissionError');
  expect(mocks.permits).toHaveBeenCalledWith('client', 'excluded-client');
  expect(mocks.update).not.toHaveBeenCalled();
});
it.each([
  ['renewing', markRenewalQueueItemRenewing], ['non_renewing', markRenewalQueueItemNonRenewing],
])('allows an in-scope %s decision under the billing lock', async (status, action) => {
  mocks.permits.mockResolvedValue(true);
  expect(await action('source')).toMatchObject({ status });
  expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ status, last_action_by: 'operator' }));
  expect(mocks.lock).toHaveBeenCalledWith(expect.anything(), 'tenant');
  expect(mocks.lock.mock.invocationCallOrder[0]).toBeLessThan(mocks.permits.mock.invocationCallOrder[0]);
});
