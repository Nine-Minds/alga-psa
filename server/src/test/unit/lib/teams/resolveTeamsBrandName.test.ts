import { beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT = '22222222-2222-4222-8222-222222222222';
const state = vi.hoisted(() => ({ rows: {} as Record<string, unknown>, tables: [] as string[] }));
const getAdminConnection = vi.hoisted(() => vi.fn(async () => ({})));

vi.mock('@alga-psa/db', () => ({
  getAdminConnection,
  getTenantIdBySlug: async (slug: string) => (slug === 'contoso-22222222' ? '22222222-2222-4222-8222-222222222222' : null),
  isValidTenantSlug: (value: string) => /^[a-z]+-[0-9]{8}$/i.test(value),
  tenantDb: (_knex: unknown, tenant: string) => ({
    table: (table: string) => {
      state.tables.push(table);
      return { first: async () => state.rows[tenant] };
    },
  }),
}));

import { getTeamsBrandNameForTenant } from '@alga-psa/ee-microsoft-teams/lib/teams/resolveTeamsBrandName';

describe('getTeamsBrandNameForTenant', () => {
  beforeEach(() => {
    getAdminConnection.mockClear();
    state.tables.length = 0;
    state.rows = {
      [TENANT]: { branding_enabled: true, branding: { appName: 'Contoso IT Desk', accentColor: '#123ABC' } },
    };
  });

  it.each([[TENANT], ['contoso-22222222'], [` ${TENANT} `]])('reads the name for %s', async (value) => {
    await expect(getTeamsBrandNameForTenant(value)).resolves.toBe('Contoso IT Desk');
    expect(state.tables).toEqual(['teams_integrations']);
  });

  it.each([[undefined], [null], [''], ['nobody-11111111'], ["x' or 1=1"]])(
    'is AlgaPSA for %s, without asking the database',
    async (value) => {
      await expect(getTeamsBrandNameForTenant(value)).resolves.toBe('AlgaPSA');
      expect(getAdminConnection).not.toHaveBeenCalled();
    }
  );

  it('is AlgaPSA while branding is off, for a tenant without Teams, and when the database fails', async () => {
    state.rows[TENANT] = { branding_enabled: false, branding: { appName: 'Contoso IT Desk', accentColor: '#123ABC' } };
    await expect(getTeamsBrandNameForTenant(TENANT)).resolves.toBe('AlgaPSA');

    state.rows = {};
    await expect(getTeamsBrandNameForTenant(TENANT)).resolves.toBe('AlgaPSA');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    getAdminConnection.mockRejectedValueOnce(new Error('down'));
    await expect(getTeamsBrandNameForTenant(TENANT)).resolves.toBe('AlgaPSA');
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
