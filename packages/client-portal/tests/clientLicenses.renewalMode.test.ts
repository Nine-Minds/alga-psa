import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  select: vi.fn(),
  join: vi.fn(),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => () => fn({ contact_id: 'contact-1' }),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {}, tenant: 'tenant-1' }),
  tenantDb: () => ({
    table: (name: string) => {
      const query: any = {
        where: vi.fn(() => query),
        whereRaw: vi.fn(() => query),
        first: async () => ({ client_id: 'client-1' }),
        select: (...args: any[]) => { state.select(...args); return query; },
        orderBy: () => query,
        then: (resolve: any) => resolve(name === 'client_contracts as cc' ? state.rows : []),
      };
      return query;
    },
    tenantJoin: (...args: any[]) => { state.join(...args); return args[0]; },
  }),
}));

import { getClientLicenses } from '../src/actions/client-portal-actions/client-licenses';

describe('license portal effective renewal labels', () => {
  beforeEach(() => vi.clearAllMocks());
  it.each([
    ['manual', true, 'auto', 'auto'],
    ['auto', true, 'manual', 'manual'],
    ['auto', true, 'none', 'none'],
    ['auto', false, 'manual', 'auto'],
    ['manual', false, 'auto', 'manual'],
    [null, false, 'auto', 'auto'],
    ['auto', null, null, 'manual'],
  ])('normalizes raw=%s defaults=%s tenant=%s to %s', async (raw, defaults, tenantMode, expected) => {
    state.rows = [{
      clientContractId: 'assignment-1', contractId: 'contract-1', contractName: 'License',
      contractDescription: 'stripe_sub:sub_123 tier:pro transport:cloud',
      startDate: '2026-01-01', endDate: '2026-12-31', isActive: true,
      renewal_mode: raw, use_tenant_renewal_defaults: defaults, tenant_default_renewal_mode: tenantMode,
    }];
    const [license] = await getClientLicenses();
    expect(license.renewalMode).toBe(expected);
    expect(state.select.mock.calls.flat()).toEqual(expect.arrayContaining([
      'cc.renewal_mode', 'cc.use_tenant_renewal_defaults',
      'dbs.default_renewal_mode as tenant_default_renewal_mode',
    ]));
    expect(state.join).toHaveBeenCalledWith(expect.anything(), 'default_billing_settings as dbs',
      'cc.tenant', 'dbs.tenant', { type: 'left' });
  });
});
