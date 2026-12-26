import { beforeEach, describe, expect, it, vi } from 'vitest';

import { slaPermissionError } from '../slaActionErrors';
import {
  deleteEscalationManager,
  getBoardEscalationConfigs,
  getEscalationManagerForLevel,
  getEscalationManagers,
  getEscalationManagersForBoard,
  setBoardEscalationManagers,
  setEscalationManager,
} from '../escalationManagerActions';

const mocks = vi.hoisted(() => ({
  user: null as any,
  hasPermission: vi.fn(),
  table: vi.fn(),
  trx: { fn: { now: () => 'now()' } },
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: unknown[]) =>
    action(mocks.user, { tenant: mocks.user.tenant }, ...args),
  hasPermission: mocks.hasPermission,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, callback: (trx: unknown) => unknown) => callback(mocks.trx),
  tenantDb: () => ({ table: mocks.table, tenantJoin: () => undefined }),
}));

// Every query resolves to one row, so an allowed call runs to completion.
function queryBuilder() {
  const row = { board_id: 'board-1', config_id: 'config-1', user_id: 'manager-1' };
  const builder: any = {};
  for (const method of ['where', 'select', 'orderBy', 'insert', 'update']) {
    builder[method] = () => builder;
  }
  builder.first = async () => row;
  builder.delete = async () => 1;
  builder.returning = async () => [row];
  builder.then = (resolve: (rows: unknown[]) => unknown) => resolve([row]);
  return builder;
}

const actions = [
  { name: 'getEscalationManagers', action: 'read', call: () => getEscalationManagers() },
  { name: 'getEscalationManagersForBoard', action: 'read', call: () => getEscalationManagersForBoard('board-1') },
  { name: 'getEscalationManagerForLevel', action: 'read', call: () => getEscalationManagerForLevel('board-1', 1) },
  { name: 'getBoardEscalationConfigs', action: 'read', call: () => getBoardEscalationConfigs() },
  {
    name: 'setEscalationManager',
    action: 'update',
    call: () => setEscalationManager({ board_id: 'board-1', escalation_level: 1, manager_user_id: 'manager-1' }),
  },
  {
    name: 'setBoardEscalationManagers',
    action: 'update',
    call: () => setBoardEscalationManagers('board-1', { level_1: { user_id: 'manager-1' } }),
  },
  { name: 'deleteEscalationManager', action: 'update', call: () => deleteEscalationManager('config-1') },
] as const;

const denial = (action: 'read' | 'update') => slaPermissionError(action === 'read' ? 'view' : 'update');

describe('escalation manager action authorization', () => {
  beforeEach(() => {
    mocks.user = { user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' };
    mocks.hasPermission.mockReset().mockResolvedValue(true);
    mocks.table.mockReset().mockImplementation(queryBuilder);
  });

  describe.each(actions)('$name', ({ action, call }) => {
    it('returns a permission error to a denied caller without querying any table', async () => {
      mocks.hasPermission.mockResolvedValue(false);

      await expect(call()).resolves.toEqual(denial(action));
      expect(mocks.table).not.toHaveBeenCalled();
    });

    it(`requires sla_policy:${action} on the action's own transaction`, async () => {
      await call();

      expect(mocks.hasPermission).toHaveBeenCalledTimes(1);
      expect(mocks.hasPermission).toHaveBeenCalledWith(mocks.user, 'sla_policy', action, mocks.trx);
    });

    it.each(['client', 'service'])('denies a %s user even when hasPermission grants', async (userType) => {
      mocks.user.user_type = userType;

      await expect(call()).resolves.toEqual(denial(action));
      expect(mocks.table).not.toHaveBeenCalled();
    });

    it('lets an allowed internal caller reach the query', async () => {
      const result = await call();

      expect(result).not.toEqual(denial(action));
      expect(mocks.table).toHaveBeenCalled();
    });
  });
});
