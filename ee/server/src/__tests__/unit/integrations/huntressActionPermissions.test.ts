import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: { user_id: 'u1', user_type: 'internal' },
  hasPermission: vi.fn(),
  createTenantKnex: vi.fn(),
  update: vi.fn(),
  getSecretProviderInstance: vi.fn(),
  assertTierAccess: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (handler: (...args: any[]) => unknown) => (...args: unknown[]) =>
    handler(state.user, { tenant: 'tenant-test' }, ...args),
  hasPermission: state.hasPermission,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('@alga-psa/db')),
  tenantDb: () => ({
    tenantJoin: vi.fn(),
    table: (name: string) => {
      const query = {
        where: () => query,
        whereNull: () => query,
        whereIn: () => query,
        select: () => query,
        count: () => query,
        first: async () => name === 'rmm_integrations'
          ? { integration_id: 'fixture-huntress', is_active: true, sync_error: 'fixture sync failure', settings: {} }
          : { n: 2 },
        orderBy: async () => [],
        update: state.update,
      };
      return query;
    },
  }),
}));
vi.mock('@/lib/db', () => ({ createTenantKnex: state.createTenantKnex }));
vi.mock('@alga-psa/core/secrets', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('@alga-psa/core/secrets')),
  getSecretProviderInstance: state.getSecretProviderInstance,
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: state.assertTierAccess }));

import * as actions from '../../../lib/actions/integrations/huntressActions';

const handlers = [
  ['connectHuntress', 'update'],
  ['getHuntressConnectionStatus', 'read'],
  ['updateHuntressSettings', 'update'],
  ['disconnectHuntressIntegration', 'update'],
  ['syncHuntressOrganizationMappings', 'update'],
  ['getHuntressOrganizationMappings', 'read'],
  ['updateHuntressOrganizationMapping', 'update'],
  ['getHuntressRoutingOptions', 'read'],
  ['runHuntressPollNow', 'update'],
] as const;

describe('T008 Huntress action admission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.user.user_type = 'internal';
  });

  it('accounts for each exported action', () => {
    expect(Object.keys(actions).sort()).toEqual(handlers.map(([name]) => name).sort());
  });

  it.each(handlers)('rejects a client principal at %s', async (name) => {
    state.user.user_type = 'client';
    state.hasPermission.mockResolvedValue(true);
    const handler = actions[name] as (...args: unknown[]) => Promise<unknown>;
    await expect(handler()).rejects.toThrow('Forbidden');
    expect(state.createTenantKnex).not.toHaveBeenCalled();
    expect(state.getSecretProviderInstance).not.toHaveBeenCalled();
  });

  it('exposes status and lists to a settings reader after permission and tier checks', async () => {
    state.createTenantKnex.mockResolvedValue({ knex: {} });
    state.hasPermission.mockImplementation(async (_user, resource, permission) =>
      resource === 'system_settings' && permission === 'read');
    await expect(actions.getHuntressConnectionStatus()).resolves.toMatchObject({
      sync_error: 'fixture sync failure', organization_count: 2, unmapped_count: 2, open_alert_count: 2,
    });
    await expect(actions.getHuntressOrganizationMappings()).resolves.toEqual([]);
    await expect(actions.getHuntressRoutingOptions()).resolves.toEqual({
      boards: [], priorities: [], categories: [], closedStatuses: [],
    });
    expect(state.assertTierAccess).toHaveBeenCalledTimes(3);
    expect(state.getSecretProviderInstance).not.toHaveBeenCalled();
  });

  it('allows an MSP settings writer to update integration settings', async () => {
    state.createTenantKnex.mockResolvedValue({ knex: { fn: { now: () => new Date() } } });
    state.hasPermission.mockImplementation(async (_user, resource, permission) =>
      resource === 'system_settings' && permission === 'update');
    await expect(actions.updateHuntressSettings({ pollIntervalMinutes: 12 })).resolves.toMatchObject({ success: true });
    expect(state.update).toHaveBeenCalledWith(expect.objectContaining({
      settings: expect.stringContaining('"pollIntervalMinutes":12'),
    }));
  });

  it.each(handlers.filter(([, permission]) => permission === 'update'))(
    'does not grant %s to a settings reader', async (name) => {
      state.hasPermission.mockImplementation(async (_user, resource, permission) =>
        resource === 'system_settings' && permission === 'read');
      await expect((actions[name] as (...args: unknown[]) => Promise<unknown>)()).rejects.toThrow('Forbidden');
      expect(state.createTenantKnex).not.toHaveBeenCalled();
      expect(state.getSecretProviderInstance).not.toHaveBeenCalled();
    },
  );

  it.each(handlers)('requires the system settings permission at %s', async (name, permission) => {
    state.hasPermission.mockImplementation(async (_user, resource) => resource === 'settings');
    const handler = actions[name] as (...args: unknown[]) => Promise<unknown>;
    await expect(handler()).rejects.toThrow('Forbidden');
    expect(state.hasPermission).toHaveBeenCalledWith(state.user, 'system_settings', permission);
    expect(state.createTenantKnex).not.toHaveBeenCalled();
    expect(state.getSecretProviderInstance).not.toHaveBeenCalled();
  });
});
