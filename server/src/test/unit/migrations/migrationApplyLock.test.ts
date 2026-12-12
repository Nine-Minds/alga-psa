import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import createKnex, { type Knex } from 'knex';

const state = vi.hoisted(() => ({ clients: [] as any[], owners: new Map<string, object>(), fail: '', statements: [] as string[] }));
vi.mock('pg', () => ({
  Client: class {
    config: any;
    errorHandler?: (error: Error) => void;
    endHandler?: () => void;
    disconnected = false;
    disconnect(event = 'error') {
      this.disconnected = true;
      for (const [key, owner] of state.owners) if (owner === this) state.owners.delete(key);
      if (event === 'error') this.errorHandler?.(new Error('session disconnected'));
      else this.endHandler?.();
    }
    connect = vi.fn(async () => { if (state.fail === 'connect') throw new Error('connection lost'); });
    query = vi.fn((sql: string | { text: string }, args: any) => {
      if (typeof sql !== 'string') {
        if (this.disconnected) return args(new Error('session disconnected'));
        state.statements.push(sql.text);
        return args(null, { rows: [], rowCount: 1, command: sql.text.split(' ')[0].toUpperCase() });
      }
      const [key] = args;
      const locked = !state.owners.has(key);
      if (locked) state.owners.set(key, this);
      if (state.fail === 'query') return Promise.reject(new Error('connection lost'));
      return Promise.resolve({ rows: [{ locked }] });
    });
    end = vi.fn(async () => {
      for (const [key, owner] of state.owners) if (owner === this) state.owners.delete(key);
    });
    on(event: string, handler: any) { if (event === 'error') this.errorHandler = handler; else this.endHandler = handler; }
    constructor(config: any) { this.config = config; state.clients.push(this); }
  },
}));
import { withMigrationApplyLock } from '@alga-psa/jobs/lib/migrations/apply/migrationApplyLock';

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
  state.fail = '';
  state.statements.length = 0;
  vi.stubEnv('DB_HOST_ADMIN', 'direct-postgres');
  vi.stubEnv('DB_PORT_ADMIN', '5432');
});
afterEach(() => vi.unstubAllEnvs());

describe('dedicated direct migration lock session', () => {
  it('retains the password hidden by a real Knex connection configuration', async () => {
    const applicationPool = createKnex({ client: 'pg', connection: { ...settings } });
    try {
      expect(Object.keys(applicationPool.client.connectionSettings)).not.toContain('password');
      await withMigrationApplyLock(applicationPool, 'tenant-a', 'job-a', async () => {});
      expect(state.clients[0].config).toMatchObject({
        host: 'direct-postgres', port: 5432, user: settings.user,
        password: settings.password, database: settings.database,
        connectionString: undefined,
      });
    } finally {
      await applicationPool.destroy();
    }
  });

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

  it.each(['error', 'end'])('fences later batches and failure/progress writes after session %s', async event => {
    let savedSession: Knex | undefined;
    await expect(withMigrationApplyLock(knex, 'tenant-a', 'job-a', async session => {
      savedSession = session;
      await session.transaction(async trx => { await trx('records').insert({ id: 'committed' }); });
      state.clients[0].disconnect(event);
      // A new owner can proceed; the old callback must never use its session.
      await withMigrationApplyLock(knex, 'tenant-a', 'job-a', async replacement => {
        await replacement('progress').update({ state: 'new-owner' });
      });
      await expect(session('progress').update({ state: 'old-owner' })).rejects.toThrow('disconnected');
      await session.transaction(async trx => { await trx('records').insert({ id: 'late' }); });
    })).rejects.toThrow('disconnected');
    expect(state.statements.filter(sql => sql.startsWith('insert'))).toHaveLength(1);
    expect(state.statements.filter(sql => sql.startsWith('update'))).toHaveLength(1);
    expect(state.clients).toHaveLength(2);
    await expect(savedSession!('progress').update({ state: 'after-return' })).rejects.toThrow();
  });

  it('serializes parallel checkouts around a record transaction on the lock-owning session', async () => {
    await withMigrationApplyLock(knex, 'tenant-a', 'job-a', async session => {
      let queued: Promise<unknown>;
      await session.transaction(async trx => {
        await trx('records').insert({ id: 'record' });
        queued = session('progress').update({ state: 'after-record' }).then(value => value);
        await trx('ledger').insert({ id: 'outcome' });
        expect(state.statements.some(sql => sql.startsWith('update'))).toBe(false);
      });
      await queued!;
      expect(state.statements.map(sql => sql.split(' ')[0].toUpperCase())).toEqual([
        'BEGIN;', 'INSERT', 'INSERT', 'COMMIT;', 'UPDATE',
      ]);
      expect(state.clients).toHaveLength(1);
    });
  });

  it('cannot commit an in-flight transaction or savepoint after lock loss', async () => {
    await expect(withMigrationApplyLock(knex, 'tenant-a', 'job-a', async session => {
      await session.transaction(async trx => {
        await trx.transaction(async savepoint => {
          await savepoint('records').insert({ id: 'uncommitted' });
          state.clients[0].disconnect();
        });
      });
    })).rejects.toThrow('disconnected');
    expect(state.statements.some(sql => /^(COMMIT|RELEASE)/i.test(sql))).toBe(false);
    expect(state.clients).toHaveLength(1);
    expect(state.owners.size).toBe(0);
  });

  it.each([['', '5432'], ['direct-postgres', ''], ['direct-postgres', 'invalid']])('never falls back to the application pool for missing direct configuration', async (host, port) => {
    vi.stubEnv('DB_HOST_ADMIN', host);
    vi.stubEnv('DB_PORT_ADMIN', port);
    const run = vi.fn();
    await expect(withMigrationApplyLock(knex, 'tenant-a', 'job-a', run)).rejects.toThrow('MIGRATION_DIRECT_DATABASE_REQUIRED');
    expect(state.clients).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
  });
});

it('fences the native lock session on activity interruption', async () => {
  const controller = new AbortController();
  await expect(withMigrationApplyLock(knex, 'tenant-a', 'job-a', async session => {
    await session.raw('SELECT 1');
    controller.abort();
    expect(state.clients[0].end).toHaveBeenCalledOnce();
    expect(state.owners.size).toBe(0);
  }, { signal: controller.signal, requireAcquired: true })).rejects.toThrow('Migration activity interrupted');
  expect(state.clients[0].end).toHaveBeenCalledOnce();
});

it('does not report a locked native redelivery as successfully completed', async () => {
  await withMigrationApplyLock(knex, 'tenant-a', 'job-a', async () => {
    await expect(withMigrationApplyLock(knex, 'tenant-a', 'job-a', async () => {}, { requireAcquired: true }))
      .rejects.toThrow('Migration lock is still held by another attempt');
  });
});
