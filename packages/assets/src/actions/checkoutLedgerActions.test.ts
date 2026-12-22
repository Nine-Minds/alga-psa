import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  perms: { asset: true, license: true, inventory: true } as Record<string, boolean>,
  userType: 'internal',
  page: vi.fn(async () => ({ rows: [], total: 0, page: 1, limit: 25 })),
  exp: vi.fn(async () => ({ rows: [], total: 0, truncated: false, cap: 5000 })),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'u1', user_type: h.userType }, { tenant: 't1' }, ...args),
  hasPermission: vi.fn(async (_u: unknown, resource: string, action: string) => action === 'read' && h.perms[resource] === true),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  withTransaction: vi.fn(async (_k: unknown, cb: (trx: unknown) => Promise<unknown>) => cb({})),
}));
vi.mock('../lib/checkoutLedger', () => ({
  loadCheckoutLedgerPage: (...a: unknown[]) => (h.page as any)(...a),
  loadCheckoutLedgerExport: (...a: unknown[]) => (h.exp as any)(...a),
}));

import { exportCheckoutLedger, listCheckoutLedger } from './checkoutLedgerActions';

describe('checkout ledger actions: authorization parity with GET /api/v1/checkouts', () => {
  beforeEach(() => {
    h.perms = { asset: true, license: true, inventory: true };
    h.userType = 'internal';
    h.page.mockClear();
    h.exp.mockClear();
  });

  it('passes the per-kind read permissions (asset:read, license:read, inventory:read) to the read model', async () => {
    h.perms = { asset: true, license: false, inventory: true };
    await listCheckoutLedger({ status: 'overdue' });
    expect(h.page).toHaveBeenCalledWith({}, 't1', expect.objectContaining({ user_id: 'u1' }), { asset: true, license: false, product: true }, { status: 'overdue' });
    await exportCheckoutLedger({ status: 'overdue' });
    expect(h.exp).toHaveBeenCalledWith({}, 't1', expect.anything(), { asset: true, license: false, product: true }, { status: 'overdue' });
  });

  it('is denied (list and export) when the caller can read none of the item kinds', async () => {
    h.perms = {};
    const list = await listCheckoutLedger({});
    const exported = await exportCheckoutLedger({});
    expect(list).toMatchObject({ permissionError: expect.stringContaining('Cannot read checkouts') });
    expect(exported).toMatchObject({ permissionError: expect.stringContaining('Cannot read checkouts') });
    expect(h.page).not.toHaveBeenCalled();
    expect(h.exp).not.toHaveBeenCalled();
  });

  it('rejects client-portal principals', async () => {
    h.userType = 'client';
    expect(await listCheckoutLedger({})).toMatchObject({ permissionError: expect.any(String) });
    expect(h.page).not.toHaveBeenCalled();
  });
});
