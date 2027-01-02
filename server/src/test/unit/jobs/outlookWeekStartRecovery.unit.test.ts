import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  client: {
    get: vi.fn(async () => null),
    set: vi.fn(async () => 'OK'),
    del: vi.fn(async () => 1),
    quit: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
  },
  getShared: vi.fn(),
  page: (async () => []) as () => Promise<unknown[]>,
  release: vi.fn(async () => undefined),
  lockHeldElsewhere: false,
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/config/redisConfig', () => ({
  getRedisConfig: () => ({ prefix: 'test:' }),
}));
vi.mock('@alga-psa/core/redis', () => ({ getSharedRedisClient: mocks.getShared }));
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

describe('outlook week-start recovery batch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getShared.mockResolvedValue(mocks.client);
    mocks.lockHeldElsewhere = false;
    mocks.page = async () => [];
  });

  const expectClientLeftOpen = () => {
    expect(mocks.client.quit).not.toHaveBeenCalled();
    expect(mocks.client.disconnect).not.toHaveBeenCalled();
  };

  it('uses the shared client for every empty batch and never closes it', async () => {
    for (let run = 0; run < 10; run++) await recoverNextBatch();

    expect(mocks.client.del).toHaveBeenCalledTimes(10);
    expect(mocks.release).toHaveBeenCalledTimes(10);
    expectClientLeftOpen();
  });

  it('writes the cursor after a page that advances it', async () => {
    mocks.page = async () => [{ tenant: 't1', entry_id: 'e1', scheduled_start: new Date(), recurrence_pattern: {} }];

    await recoverNextBatch();

    expect(mocks.client.set).toHaveBeenCalledWith('test:outlook-week-start-recovery:cursor', JSON.stringify({ tenant: 't1', entry_id: 'e1' }));
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expectClientLeftOpen();
  });

  it('releases the lock when the batch throws', async () => {
    mocks.page = async () => {
      throw new Error('db down');
    };

    await expect(recoverNextBatch()).rejects.toThrow('db down');

    expect(mocks.release).toHaveBeenCalledTimes(1);
    expectClientLeftOpen();
  });

  it('releases the lock when Redis is unavailable', async () => {
    mocks.getShared.mockRejectedValueOnce(new Error('redis down'));

    await expect(recoverNextBatch()).rejects.toThrow('redis down');

    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('asks for no Redis client when another run holds the lock', async () => {
    mocks.lockHeldElsewhere = true;

    await recoverNextBatch();

    expect(mocks.getShared).not.toHaveBeenCalled();
  });
});
