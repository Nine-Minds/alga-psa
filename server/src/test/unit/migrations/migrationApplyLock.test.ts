import { describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { withMigrationApplyLock } from '../../../lib/migrations/migrationApplyLock';

function fixture() {
  const connection = {};
  const client = {
    acquireConnection: vi.fn(async () => connection),
    releaseConnection: vi.fn(async () => {}),
    destroyRawConnection: vi.fn(async () => {}),
  };
  const query = vi.fn(async () => ({ rows: [{ locked: true }] }));
  const raw = vi.fn(() => ({ connection: query }));
  return { knex: { client, raw } as unknown as Knex, client, raw, query, connection };
}

describe('migration handler session lock', () => {
  it('pins acquisition and release to one connection, with a tenant/job scoped key', async () => {
    const f = fixture();
    const run = vi.fn(async () => { expect(f.client.releaseConnection).not.toHaveBeenCalled(); });
    await withMigrationApplyLock(f.knex, 'Tenant-A', 'Job-A', run);
    expect(run).toHaveBeenCalledOnce();
    expect(f.raw.mock.calls).toEqual([
      ['SELECT pg_try_advisory_lock(hashtextextended(?, 0)) AS locked', ['amp-handler:tenant-a:job-a']],
      ['SELECT pg_advisory_unlock(hashtextextended(?, 0))', ['amp-handler:tenant-a:job-a']],
    ]);
    expect(f.query.mock.calls).toEqual([[f.connection], [f.connection]]);
    expect(f.client.releaseConnection).toHaveBeenCalledWith(f.connection);
  });

  it('does not run or unlock another handler when acquisition is refused', async () => {
    const f = fixture();
    f.query.mockResolvedValue({ rows: [{ locked: false }] });
    const run = vi.fn();
    await withMigrationApplyLock(f.knex, 'tenant-a', 'job-a', run);
    expect(run).not.toHaveBeenCalled();
    expect(f.raw).toHaveBeenCalledOnce();
    expect(f.client.releaseConnection).toHaveBeenCalledOnce();
  });

  it('unlocks and releases after callback failure', async () => {
    const f = fixture();
    await expect(withMigrationApplyLock(f.knex, 'tenant-a', 'job-a', async () => { throw new Error('crash'); })).rejects.toThrow('crash');
    expect(f.query).toHaveBeenCalledTimes(2);
    expect(f.client.releaseConnection).toHaveBeenCalledOnce();
  });

  it('fails closed when acquisition errors', async () => {
    const f = fixture();
    f.query.mockRejectedValue(new Error('connection lost'));
    const run = vi.fn();
    await expect(withMigrationApplyLock(f.knex, 'tenant-a', 'job-a', run)).rejects.toThrow('connection lost');
    expect(run).not.toHaveBeenCalled();
    expect(f.client.releaseConnection).toHaveBeenCalledOnce();
  });

  it('disposes a session that cannot unlock instead of pooling a retained lock', async () => {
    const f = fixture();
    f.query.mockResolvedValueOnce({ rows: [{ locked: true }] }).mockRejectedValueOnce(new Error('unlock failed'));
    await expect(withMigrationApplyLock(f.knex, 'tenant-a', 'job-a', async () => {})).rejects.toThrow('unlock failed');
    expect(f.connection).toHaveProperty('__knex__disposed');
    expect(f.client.destroyRawConnection).toHaveBeenCalledWith(f.connection);
    expect(f.client.releaseConnection).toHaveBeenCalledWith(f.connection);
  });
});
