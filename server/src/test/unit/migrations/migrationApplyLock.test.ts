import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';

const state = vi.hoisted(() => ({ clients: [] as any[], owners: new Map<string, object>(), fail: '' }));
vi.mock('pg', () => ({
  Client: class {
    config: any;
    errorHandler?: (error: Error) => void;
    connect = vi.fn(async () => { if (state.fail === 'connect') throw new Error('connection lost'); });
    query = vi.fn(async (_sql: string, [key]: string[]) => {
      const locked = !state.owners.has(key);
      if (locked) state.owners.set(key, this);
      if (state.fail === 'query') throw new Error('connection lost');
      return { rows: [{ locked }] };
    });
    end = vi.fn(async () => {
      for (const [key, owner] of state.owners) if (owner === this) state.owners.delete(key);
    });
    on(_event: string, handler: (error: Error) => void) { this.errorHandler = handler; }
    constructor(config: any) { this.config = config; state.clients.push(this); }
  },
}));
import { withMigrationApplyLock } from '../../../lib/migrations/migrationApplyLock';

const settings = {
  host: 'transaction-pool', port: 6432, user: 'app_user', password: 'synthetic-secret',
  database: 'fixture_mc5', ssl: { rejectUnauthorized: true },
  connectionString: 'postgres://transaction-pool/fixture_mc5',
};
const raw = vi.fn(() => { throw new Error('must never lock through the application pool'); });
const knex = { client: { connectionSettings: settings }, raw } as unknown as Knex;
beforeEach(() => {
  state.clients.length = 0;
  state.owners.clear();
  state.fail = ';';
  vi.stubEnv('DB_HOST_ADMIN', 'direct-postgres');
  vi.stubEnv('DB_PORT_ADMIN', '5432');
});
afterEach(() => vi.unstubAllEnvs());

describe('dedicated direct migration lock session', () => {
  it('bypasses transaction pooling with application credentials and scopes the key by tenant/job', async () => {
    await withMigrationApplyLock(knex, 'Tenant-A', 'Job-A', async () => {
      expect(state.clients[0].end).not.toHaveBeenCalled();
      expect(state.owners.has('amp-handler:tenant-a:job-a')).toBe(true);
    });
    expect(state.clients[0].config).toMatchObject({
      host: 'direct-postgres', port: 5432, user: settings.user, password: settings.password,
      database: settings.database, ssl: settings.ssl, connectionString: undefined,
    });
    expect(state.clients[0].query).toHaveBeenCalledWith(
      'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', ['amp-handler:tenant-a:job-a'],
    );
    expect(state.clients[0].end).toHaveBeenCalledOnce();
    expect(raw).not.toHaveBeenCalled();
    expect(state.owners.size).toBe(0);
  });

  it('excludes redelivery and recovery throughout separate batches, without blocking other tenants/jobs', async () => {
    const duplicate = vi.fn();
    const unrelated = vi.fn();
    await withMigrationApplyLock(knex, 'tenant-a', 'job-a', async () => {
      for (let batch = 0; batch < 2; batch++) {
        await withMigrationApplyLock(knex, 'tenant-a', 'job-a', duplicate);
        expect(state.owners.has('amp-handler:tenant-a:job-a')).toBe(true);
      }
      await withMigrationApplyLock(knex, 'tenant-b', 'job-a', unrelated);
      await withMigrationApplyLock(knex, 'tenant-a', 'job-b', unrelated);
    });
    expect(duplicate).not.toHaveBeenCalled();
    expect(unrelated).toHaveBeenCalledTimes(2);
    await withMigrationApplyLock(knex, 'tenant-a', 'job-a', duplicate);
    expect(duplicate).toHaveBeenCalledOnce();
    expect(state.clients.every(client => client.end.mock.calls.length === 1)).toBe(true);
  });

  it('closes the dedicated session after callback failure and permits retry', async () => {
    await expect(withMigrationApplyLock(knex, 'tenant-a', 'job-a', async () => { throw new Error('crash'); })).rejects.toThrow('crash');
    const retry = vi.fn();
    await withMigrationApplyLock(knex, 'tenant-a', 'job-a', retry);
    expect(retry).toHaveBeenCalledOnce();
    expect(state.clients[0].end).toHaveBeenCalledOnce();
  });

  it.each(['connect', 'query'] as const)('fails closed and closes on %s failure, including a lost lock response', async method => {
    state.fail = method;
    const run = vi.fn();
    await expect(withMigrationApplyLock(knex, 'tenant-a', 'job-a', run)).rejects.toThrow('connection lost');
    expect(run).not.toHaveBeenCalled();
    expect(state.clients[0].end).toHaveBeenCalledOnce();
    expect(state.owners.size).toBe(0);
  });

  it('observes session errors and closes rather than returning success', async () => {
    await expect(withMigrationApplyLock(knex, 'tenant-a', 'job-a', async () => {
      state.clients[0].errorHandler(new Error('session disconnected'));
    })).rejects.toThrow('session disconnected');
    expect(state.clients[0].end).toHaveBeenCalledOnce();
  });

  it.each([['', '5432'], ['direct-postgres', ''], ['direct-postgres', 'invalid']])('never falls back to the application pool for missing direct configuration', async (host, port) => {
    vi.stubEnv('DB_HOST_ADMIN', host);
    vi.stubEnv('DB_PORT_ADMIN', port);
    const run = vi.fn();
    await expect(withMigrationApplyLock(knex, 'tenant-a', 'job-a', run)).rejects.toThrow('pointing directly to PostgreSQL');
    expect(state.clients).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
  });
});
