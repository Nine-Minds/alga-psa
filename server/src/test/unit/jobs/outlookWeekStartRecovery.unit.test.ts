import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  clients: [] as Array<{ quit: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn>; del: ReturnType<typeof vi.fn> }>,
  quitFails: false,
  page: (async () => []) as () => Promise<unknown[]>,
  release: vi.fn(async () => undefined),
  lockHeldElsewhere: false,
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/config/redisConfig', () => ({
  getRedisConfig: () => ({ prefix: 'test:' }),
  getRedisClient: vi.fn(async () => {
    const client = {
      get: vi.fn(async () => null),
      set: vi.fn(async () => 'OK'),
      del: vi.fn(async () => 1),
      quit: vi.fn(async () => {
        if (mocks.quitFails) throw new Error('socket closed');
      }),
      disconnect: vi.fn(async () => undefined),
    };
    mocks.clients.push(client);
    return client;
  }),
}));
vi.mock('../../../lib/eventBus/subscribers/maintenanceJobLock', () => ({
  acquireMaintenanceJobLock: vi.fn(async () => (mocks.lockHeldElsewhere ? null : { release: mocks.release })),
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: vi.fn(async () => ({})) }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    unscoped: () => {
      const query: Record<string, unknown> = {};
      for (const method of ['select', 'where', 'whereNull', 'whereRaw', 'orderBy', 'limit']) query[method] = () => query;
      query.then = (resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) => mocks.page().then(resolve, reject);
      return query;
    },
  }),
}));
vi.mock('@alga-psa/shared/utils/scheduleWeekStart', () => ({
  unresolvedOutlookWeekStarts: vi.fn(async () => new Map()),
  resolveScheduleWeekStarts: vi.fn(async () => undefined),
}));

import { recoverNextBatch } from '../../../lib/jobs/outlookWeekStartRecovery';

const openClients = () => mocks.clients.filter((client) => !client.quit.mock.calls.length && !client.disconnect.mock.calls.length);

describe('outlook week-start recovery batch', () => {
  beforeEach(() => {
    mocks.clients.length = 0;
    mocks.quitFails = false;
    mocks.lockHeldElsewhere = false;
    mocks.page = async () => [];
    mocks.release.mockClear();
  });

  it('closes its Redis client after every empty batch', async () => {
    for (let run = 0; run < 10; run++) await recoverNextBatch();

    expect(mocks.clients).toHaveLength(10);
    expect(openClients()).toHaveLength(0);
    expect(mocks.clients.every((client) => client.del.mock.calls.length === 1)).toBe(true);
    expect(mocks.release).toHaveBeenCalledTimes(10);
  });

  it('closes its Redis client after a page that advances the cursor', async () => {
    mocks.page = async () => [{ tenant: 't1', entry_id: 'e1', scheduled_start: new Date(), recurrence_pattern: {} }];

    await recoverNextBatch();

    expect(mocks.clients[0].set).toHaveBeenCalledWith('test:outlook-week-start-recovery:cursor', JSON.stringify({ tenant: 't1', entry_id: 'e1' }));
    expect(openClients()).toHaveLength(0);
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('closes its Redis client and releases the lock when the batch throws', async () => {
    mocks.page = async () => {
      throw new Error('db down');
    };

    await expect(recoverNextBatch()).rejects.toThrow('db down');

    expect(openClients()).toHaveLength(0);
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('drops the socket and still releases the lock when quit fails', async () => {
    mocks.quitFails = true;

    await recoverNextBatch();

    expect(mocks.clients[0].disconnect).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('opens no Redis client when another run holds the lock', async () => {
    mocks.lockHeldElsewhere = true;

    await recoverNextBatch();

    expect(mocks.clients).toHaveLength(0);
  });
});
