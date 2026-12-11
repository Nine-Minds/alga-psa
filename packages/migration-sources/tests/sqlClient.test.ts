/**
 * T019/T022 — the SQL transport's two promises: it connects only where the
 * product allows, and it never connects without TLS.
 *
 * The address guard is exercised through the real `openPullSqlSession`, which
 * resolves and classifies before it loads a driver or opens a socket — so these
 * cases need no SQL Server, and that ordering is itself the thing being
 * checked. The encryption choices are asserted on the driver configuration the
 * settings produce, which is where `strict` becomes TDS 8.0.
 */
import { describe, expect, it } from 'vitest';
import { PullError } from '../src/framework';
import {
  closePullSqlConnection,
  openPullSqlSession,
  pullSqlDriverConfig,
  readKeysetBatches,
  translateSqlFailure,
  type PullSqlConnectionSettings,
  type PullSqlRow,
  type PullSqlSession,
  type PullSqlStatement,
} from '../src/sql';

const settings = (overrides: Partial<PullSqlConnectionSettings> = {}): PullSqlConnectionSettings => ({
  host: 'cw.example.com',
  port: 1433,
  database: 'cwebs',
  username: 'reader',
  password: 'super-secret-password',
  encryption: 'strict',
  trustServerCertificate: false,
  ...overrides,
});

const runtime = { connectTimeout: 30_000, requestTimeout: 300_000, readUncommitted: 1 };

const lookupTo = (address: string) => async () => [{ address, family: address.includes(':') ? 6 : 4 }];

describe('where a SQL pull may connect', () => {
  it('refuses loopback, private, link-local and metadata destinations', async () => {
    for (const host of ['127.0.0.1', '10.1.2.3', '192.168.4.5', '172.16.0.9', '169.254.169.254', '::1']) {
      const error = await openPullSqlSession({ settings: settings({ host }) }).catch((thrown) => thrown);
      expect(error, host).toBeInstanceOf(PullError);
      expect((error as PullError).code, host).toBe('source_address_refused');
    }
  });

  it('refuses a public name that resolves to a private address', async () => {
    // The shape of an SSRF attempt and of an honest misconfiguration alike:
    // the name says nothing, the answer is what matters.
    const error = await openPullSqlSession({
      settings: settings({ host: 'db.internal.example.com' }),
      lookup: lookupTo('10.0.0.42'),
    }).catch((thrown) => thrown);
    expect(error).toBeInstanceOf(PullError);
    expect((error as PullError).code).toBe('source_address_refused');
    expect((error as PullError).message).toContain('db.internal.example.com');
  });

  it('allows a private address only when the deployment says so', async () => {
    // With the setting on it gets past the guard and fails at the connection
    // instead, which is as far as a test without a server can go — and the
    // point: the refusal is gone.
    const error = await openPullSqlSession({
      settings: settings({ host: '10.0.0.42', port: 1 }),
      policy: { allowPrivateAddresses: true },
      connectTimeoutMs: 250,
    }).catch((thrown) => thrown);
    expect(error).toBeInstanceOf(PullError);
    expect((error as PullError).code).not.toBe('source_address_refused');
  });

  it('never lets the password into a failure message', async () => {
    const error = await openPullSqlSession({ settings: settings({ host: '127.0.0.1' }) })
      .catch((thrown) => thrown) as PullError;
    expect(error.message).not.toContain('super-secret-password');
  });
});

describe('the driver configuration a connection implies', () => {
  it('asks for TDS 8.0 when the connection chose strict encryption', () => {
    const config = pullSqlDriverConfig(settings({ encryption: 'strict' }), runtime);
    expect(config.options.encrypt).toBe('strict');
    expect(config.server).toBe('cw.example.com');
    expect(config.authentication.options).toEqual({ userName: 'reader', password: 'super-secret-password' });
  });

  it('negotiates encryption for mandatory, and never turns it off', () => {
    const config = pullSqlDriverConfig(settings({ encryption: 'mandatory' }), runtime);
    expect(config.options.encrypt).toBe(true);
    // There is no third choice: no code path produces `encrypt: false` (FR35).
    for (const encryption of ['strict', 'mandatory'] as const) {
      expect(pullSqlDriverConfig(settings({ encryption }), runtime).options.encrypt).not.toBe(false);
    }
  });

  it('trusts an unverified certificate only when the connection opted in', () => {
    expect(pullSqlDriverConfig(settings(), runtime).options.trustServerCertificate).toBe(false);
    expect(pullSqlDriverConfig(settings({ trustServerCertificate: true }), runtime).options.trustServerCertificate)
      .toBe(true);
  });

  it('reads, and says so: read-only intent and READ UNCOMMITTED', () => {
    const config = pullSqlDriverConfig(settings(), runtime);
    expect(config.options.readOnlyIntent).toBe(true);
    expect(config.options.isolationLevel).toBe(runtime.readUncommitted);
    expect(config.options.connectionIsolationLevel).toBe(runtime.readUncommitted);
    // Rows are streamed, never collected: a 540,000-row table is not a buffer.
    expect(config.options.rowCollectionOnDone).toBe(false);
    expect(config.options.rowCollectionOnRequestCompletion).toBe(false);
  });
});

describe('what a database failure means', () => {
  const target = { host: 'cw.example.com', port: 1433, database: 'cwebs' };

  it('tells a refused login from a missing permission from a missing table', () => {
    const login = Object.assign(new Error('Login failed for user \'reader\'.'), { code: 'ELOGIN' });
    expect(translateSqlFailure(login, target, '203.0.113.9').code).toBe('source_auth_failed');

    const denied = new Error('The SELECT permission was denied on the object \'SR_Detail\'');
    expect(translateSqlFailure(denied, target, null).code).toBe('source_permission_missing');

    const missing = new Error('Invalid object name \'SR_Board\'.');
    expect(translateSqlFailure(missing, target, null).code).toBe('source_feed_missing');
  });

  it('names the address a refused connection came from, so it can be allowed', () => {
    const refused = Object.assign(new Error('Failed to connect to cw.example.com:1433 - ECONNREFUSED'), { code: 'ESOCKET' });
    const failure = translateSqlFailure(refused, target, '203.0.113.9');
    expect(failure.code).toBe('source_unreachable');
    expect(failure.address).toBe('203.0.113.9');
    expect(failure.message).toContain('203.0.113.9');
    // Another attempt could get through once the address is allowed, so the
    // runner is told to retry — which resumes from the checkpoint.
    expect(failure.retryable).toBe(true);
  });

  it('reports a certificate problem as one, not as wrong credentials', () => {
    const tls = new Error('self signed certificate in certificate chain');
    expect(translateSqlFailure(tls, target, null).code).toBe('source_tls_failed');
  });
});

describe('keyset batching', () => {
  /** A session that answers from a table, honouring @lastKey and @batchSize. */
  function fakeSession(rows: PullSqlRow[]): PullSqlSession & { statements: PullSqlStatement[] } {
    const statements: PullSqlStatement[] = [];
    return {
      statements,
      address: '203.0.113.9',
      async stream(statement, onRow) {
        statements.push(statement);
        const lastKey = Number(statement.parameters?.find((p) => p.name === 'lastKey')?.value ?? 0);
        const size = Number(statement.parameters?.find((p) => p.name === 'batchSize')?.value ?? 2);
        const page = rows.filter((row) => Number(row.id) > lastKey).slice(0, size);
        for (const row of page) await onRow(row);
        return page.length;
      },
      async count() { return rows.length; },
      async close() { /* nothing to close */ },
    };
  }

  const table = Array.from({ length: 7 }, (_unused, index) => ({ id: index + 1, name: `row-${index + 1}` }));

  it('reads a table in batches and reports the key each one ended at', async () => {
    const session = fakeSession(table);
    const seen: number[][] = [];
    const result = await readKeysetBatches({
      session,
      keyColumn: 'id',
      batchSize: 3,
      statement: ({ lastKey, batchSize }) => ({
        sql: 'SELECT TOP (@batchSize) * FROM T WHERE id > @lastKey ORDER BY id',
        parameters: [
          { name: 'lastKey', type: 'int', value: lastKey },
          { name: 'batchSize', type: 'int', value: batchSize },
        ],
      }),
      onBatch: (rows) => { seen.push(rows.map((row) => Number(row.id))); },
    });

    expect(seen).toEqual([[1, 2, 3], [4, 5, 6], [7]]);
    expect(result).toEqual({ rows: 7, lastKey: 7 });
    // Keyset, not offset: every statement carries the previous batch's last key.
    expect(session.statements.map((statement) => statement.parameters?.[0].value)).toEqual([0, 3, 6]);
  });

  it('continues from a position an earlier attempt stored', async () => {
    const session = fakeSession(table);
    const seen: number[] = [];
    const result = await readKeysetBatches({
      session,
      keyColumn: 'id',
      batchSize: 3,
      lastKey: 4,
      statement: ({ lastKey, batchSize }) => ({
        sql: 'SELECT TOP (@batchSize) * FROM T WHERE id > @lastKey ORDER BY id',
        parameters: [
          { name: 'lastKey', type: 'int', value: lastKey },
          { name: 'batchSize', type: 'int', value: batchSize },
        ],
      }),
      onBatch: (rows) => { seen.push(...rows.map((row) => Number(row.id))); },
    });

    // Rows 1–4 were stored by the earlier attempt and are not read again (FR24).
    expect(seen).toEqual([5, 6, 7]);
    expect(result.rows).toBe(3);
  });

  it('stops rather than loop when the key does not advance', async () => {
    const stuck: PullSqlSession = {
      address: '203.0.113.9',
      async stream(_statement, onRow) { await onRow({ id: 1 }); return 1; },
      async count() { return 1; },
      async close() { /* nothing to close */ },
    };
    await expect(readKeysetBatches({
      session: stuck,
      keyColumn: 'id',
      batchSize: 1,
      statement: () => ({ sql: 'SELECT 1' }),
      onBatch: () => undefined,
    })).rejects.toThrowError(/did not advance/);
  });

  it('stops when the pull is cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(readKeysetBatches({
      session: fakeSession(table),
      keyColumn: 'id',
      batchSize: 3,
      signal: controller.signal,
      statement: () => ({ sql: 'SELECT 1' }),
      onBatch: () => undefined,
    })).rejects.toThrowError(/cancelled/);
  });
});

/**
 * Closing a session runs from a `finally`, so it runs while a failure is being
 * reported. A teardown that waits for an event the driver has already sent (or
 * will never send) does not fail the pull — it stops it, with no cause recorded
 * anywhere, until the activity's own timeout notices hours later.
 */
describe('closing a SQL session', () => {
  const fakeConnection = (overrides: Partial<{ closed: boolean; endsOnClose: boolean; throwsOnClose: boolean }> = {}) => {
    const listeners = new Map<string, Array<() => void>>();
    const connection = {
      closed: overrides.closed ?? false,
      closeCalls: 0,
      once(event: string, listener: () => void) {
        listeners.set(event, [...(listeners.get(event) ?? []), listener]);
        return connection;
      },
      emit(event: string) {
        for (const listener of listeners.get(event) ?? []) listener();
      },
      close() {
        connection.closeCalls += 1;
        if (overrides.throwsOnClose) throw new Error('Connection is already closed');
        if (overrides.endsOnClose !== false) connection.emit('end');
      },
    };
    return connection;
  };

  it('resolves when the driver ends the connection', async () => {
    const connection = fakeConnection();
    await expect(closePullSqlConnection(connection, 50)).resolves.toBeUndefined();
    expect(connection.closeCalls).toBe(1);
  });

  it('does not wait for an `end` a connection that already ended cannot send', async () => {
    const connection = fakeConnection({ closed: true });
    await expect(closePullSqlConnection(connection, 50)).resolves.toBeUndefined();
    // Nothing is asked of a connection the driver has already finished with.
    expect(connection.closeCalls).toBe(0);
  });

  it('gives up on a teardown that never answers instead of hanging the pull', async () => {
    const connection = fakeConnection({ endsOnClose: false });
    const started = Date.now();
    await expect(closePullSqlConnection(connection, 20)).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('resolves when `error` is the only thing left to arrive', async () => {
    const connection = fakeConnection({ endsOnClose: false });
    const closing = closePullSqlConnection(connection, 5_000);
    connection.emit('error');
    await expect(closing).resolves.toBeUndefined();
  });

  it('resolves when the driver throws on close', async () => {
    const connection = fakeConnection({ throwsOnClose: true });
    await expect(closePullSqlConnection(connection, 5_000)).resolves.toBeUndefined();
  });
});
