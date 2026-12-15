import { expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ complete: vi.fn(), permits: vi.fn(async () => false) }));
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => (...args: any[]) => fn({ tenant: 'tenant', user_type: 'internal', user_id: 'user' }, { tenant: 'tenant' }, ...args) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({ createClientScopeContext: async () => ({ permits: mocks.permits }) }));
vi.mock('@alga-psa/billing/services/renewalActivationService', () => ({ completeRenewalActivation: mocks.complete, describeRenewalActivationRefusal: () => null }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }), withTransaction: async (_knex: any, fn: any) => fn({}),
  tenantDb: () => ({ table: (name: string) => {
    if (name !== 'client_contracts') throw new Error(`Unexpected access before scope check: ${name}`);
    const q: any = { where: () => q, select: () => q, first: async () => ({
      client_contract_id: 'source', client_id: 'excluded-client', status: 'pending', created_draft_contract_id: 'draft',
    }) }; return q;
  } }),
}));
import { completeRenewalQueueItemForActivation } from '@alga-psa/billing/actions/renewalsQueueActions';
it('refuses the compatibility completion endpoint before accessing an excluded client’s successor', async () => {
  const result = await completeRenewalQueueItemForActivation('source', 'draft');
  expect(result).toHaveProperty('permissionError');
  expect(mocks.permits).toHaveBeenCalledWith('client', 'excluded-client');
  expect(mocks.complete).not.toHaveBeenCalled();
});
