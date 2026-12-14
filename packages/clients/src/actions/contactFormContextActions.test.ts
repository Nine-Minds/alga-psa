import { beforeEach, describe, expect, it, vi } from 'vitest';

const hasMspPermissionMock = vi.fn();
const narrowingMock = vi.fn();
const rowsMock = vi.fn();
const limitMock = vi.fn();
const selectMock = vi.fn();
const applyMock = vi.fn();

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({ table: (name: string) => ({ __table: name }) }),
}));
vi.mock('../lib/authHelpers', () => ({
  hasMspPermission: (...args: any[]) => hasMspPermissionMock(...args),
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ narrowing: (...args: any[]) => narrowingMock(...args) }),
}));

import { getContactFormContext } from './contactFormContextActions';

function narrowed(rows: Array<{ client_id: string; client_name: string }>) {
  const query: any = {};
  query.select = (...cols: string[]) => { selectMock(...cols); return query; };
  query.limit = (n: number) => { limitMock(n); return Promise.resolve(rows); };
  narrowingMock.mockResolvedValue({
    narrowed: true,
    apply: (q: unknown) => { applyMock(q); return query; },
  });
}

describe('getContactFormContext', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hasMspPermissionMock.mockResolvedValue(true);
  });

  it('returns no fixed client when the scope is not narrowed, without querying clients', async () => {
    narrowingMock.mockResolvedValue({ narrowed: false, apply: applyMock });
    await expect(getContactFormContext()).resolves.toEqual({ canCreateClient: true, fixedClient: null });
    expect(narrowingMock).toHaveBeenCalledWith('client', 'c');
    expect(applyMock).not.toHaveBeenCalled();
  });

  it('returns the single client the narrowed scope resolves to, reading at most two rows', async () => {
    hasMspPermissionMock.mockResolvedValue(false);
    narrowed([{ client_id: 'acme', client_name: 'Acme Corp' }]);
    await expect(getContactFormContext()).resolves.toEqual({
      canCreateClient: false,
      fixedClient: { client_id: 'acme', client_name: 'Acme Corp' },
    });
    expect(limitMock).toHaveBeenCalledWith(2);
  });

  it('returns null when the scope covers several clients', async () => {
    narrowed([
      { client_id: 'acme', client_name: 'Acme Corp' },
      { client_id: 'globex', client_name: 'Globex' },
    ]);
    expect((await getContactFormContext()).fixedClient).toBeNull();
  });

  it('returns null when the scope covers no client', async () => {
    narrowed([]);
    expect((await getContactFormContext()).fixedClient).toBeNull();
  });
});
