/**
 * T006/T007 — saved connections, and the jobs that pull from them, driven
 * through the routes with the connection table and the secret provider stubbed.
 *
 * The claims that matter here are the ones a reader of the code cannot make for
 * themselves: that the row keeps only the non-secret half of a connection and
 * the credential goes to the tenant secret provider under the connection's own
 * key; that removal takes both away and is refused while a job is still using
 * it; that every entry point needs `import_export:manage`; and that a pull job
 * is created in `connecting` with ids — never a credential — in its row and its
 * job payload.
 *
 * The plan called these DB integration tests. No database is provisioned for
 * this card, and the modules they cover already have stubbed-knex unit tests
 * (`migrationJobCreationRoute.test.ts`, `migrationPrepareHandler.test.ts`), so
 * they follow that precedent: the route, the validation and the writes are the
 * real ones, and the rows are asserted as written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  /** `migration_source_connections`, keyed by connection id. */
  connections: new Map<string, Record<string, unknown>>(),
  /** `migration_jobs` rows that exist, for the in-use check. */
  jobs: [] as Record<string, unknown>[],
  /** `users`, so the list can say who saved a connection (F049). */
  users: [{ user_id: 'user-1', first_name: 'Alice', last_name: 'Liddell', email: 'alice@example.com' }] as Record<string, unknown>[],
  inserted: [] as Record<string, unknown>[],
  deleted: [] as Record<string, unknown>[],
  updates: [] as Array<{ where: Record<string, unknown>; update: Record<string, unknown> }>,
  /** The tenant secret store. */
  secrets: new Map<string, string>(),
  setTenantSecret: vi.fn(),
  deleteTenantSecret: vi.fn(),
  tenantDb: vi.fn(),
  scheduleJob: vi.fn(async () => ({ jobId: 'runner-job-1' })),
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getAppSecret: vi.fn(async () => null),
    getTenantSecret: vi.fn(async (tenant: string, name: string) => hoisted.secrets.get(`${tenant}:${name}`)),
    setTenantSecret: vi.fn(async (tenant: string, name: string, value: string | null) => {
      hoisted.setTenantSecret(tenant, name, value);
      if (value === null) hoisted.secrets.delete(`${tenant}:${name}`);
      else hoisted.secrets.set(`${tenant}:${name}`, value);
    }),
    deleteTenantSecret: vi.fn(async (tenant: string, name: string) => {
      hoisted.deleteTenantSecret(tenant, name);
      hoisted.secrets.delete(`${tenant}:${name}`);
    }),
  })),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => {
    const knex = { fn: { now: () => 'now()' }, raw: (sql: string) => sql, transaction: async (work: (trx: unknown) => unknown) => work(knex) };
    return { knex };
  }),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => unknown) => fn()),
  tenantDb: (...args: unknown[]) => {
    hoisted.tenantDb(...args);
    return {
      table: (name: string) => {
        const state: {
          where: Record<string, unknown>;
          whereIn?: [string, unknown[]];
          notNull?: string;
        } = { where: {} };
        const rowsOf = (): Record<string, unknown>[] => {
          if (name === 'migration_source_connections') return [...hoisted.connections.values()];
          if (name === 'migration_jobs') return hoisted.jobs;
          if (name === 'users') return hoisted.users;
          return [];
        };
        const selected = (): Record<string, unknown>[] => rowsOf().filter((row) => {
          for (const [column, value] of Object.entries(state.where)) {
            if (row[column] !== value) return false;
          }
          if (state.whereIn && !state.whereIn[1].includes(row[state.whereIn[0]])) return false;
          if (state.notNull && (row[state.notNull] === null || row[state.notNull] === undefined)) return false;
          return true;
        });
        const builder: Record<string, unknown> = {
          // knex's builder is thenable, and the listing awaits it directly.
          then: (resolve: (rows: Record<string, unknown>[]) => unknown, reject: (error: unknown) => unknown) =>
            Promise.resolve(selected()).then(resolve, reject),
          where: (criteria: Record<string, unknown>) => { state.where = { ...state.where, ...criteria }; return builder; },
          whereIn: (column: string, values: unknown[]) => { state.whereIn = [column, values]; return builder; },
          whereNotNull: (column: string) => { state.notNull = column; return builder; },
          whereNull: () => builder,
          forShare: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          distinct: () => builder,
          select: async () => selected(),
          first: async (..._columns: unknown[]) => selected()[0],
          count: () => ({ first: async () => ({ count: String(rowsOf().length) }) }),
          insert: (row: Record<string, unknown>) => {
            hoisted.inserted.push({ table: name, ...row });
            if (name === 'migration_source_connections') {
              // created_at carries a database default, so a stored row has one.
              const stored = { created_at: new Date('2026-12-11T09:00:00Z'), last_used_at: null, ...row };
              hoisted.connections.set(String(row.connection_id), stored);
              return Promise.resolve([stored]);
            }
            const created = { ...row, migration_job_id: 'job-new' };
            hoisted.jobs.push(created);
            return { returning: async () => [{ migration_job_id: 'job-new' }] };
          },
          update: async (update: Record<string, unknown>) => {
            const rows = selected();
            hoisted.updates.push({ where: { ...state.where }, update });
            for (const row of rows) Object.assign(row, update);
            return rows.length;
          },
          delete: async () => {
            const rows = selected();
            for (const row of rows) {
              hoisted.deleted.push({ table: name, ...row });
              if (name === 'migration_source_connections') hoisted.connections.delete(String(row.connection_id));
            }
            return rows.length;
          },
        };
        // The connection lookup chains `.where({...}).first()`, the in-use
        // lookup `.whereIn(...).whereNotNull(...).select(...)`; both are above.
        return builder;
      },
    };
  },
}));

vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: { getFileMetadata: vi.fn(async () => null) },
}));

vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn(async () => undefined) }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({
  getJobRunner: vi.fn(async () => ({ scheduleJob: hoisted.scheduleJob })),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: vi.fn(async () => ({ tenant: 'tenant-1', user_id: 'user-1' })),
}));
vi.mock('@alga-psa/auth', () => ({ hasPermission: hoisted.hasPermission }));

const API_KEY = 'mspm-key-0123456789abcdef';

const request = (url: string, method: string, body?: unknown): Request => new Request(url, {
  method,
  headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const postConnection = (body: unknown) => request('http://localhost/api/migrations/connections', 'POST', body);
const postJob = (body: unknown) => request('http://localhost/api/migrations/jobs', 'POST', body);

const mspManagerConnection = {
  sourceType: 'mspmanager-odata',
  name: 'Northwind MSP Manager',
  connection: { baseUrl: 'https://api.mspmanager.com/odata', apiKey: API_KEY },
};

describe('saved source connections', () => {
  beforeEach(() => {
    hoisted.connections.clear();
    hoisted.jobs.length = 0;
    hoisted.inserted.length = 0;
    hoisted.deleted.length = 0;
    hoisted.updates.length = 0;
    hoisted.secrets.clear();
    hoisted.setTenantSecret.mockClear();
    hoisted.deleteTenantSecret.mockClear();
    hoisted.tenantDb.mockClear();
    hoisted.scheduleJob.mockClear();
    hoisted.scheduleJob.mockResolvedValue({ jobId: 'runner-job-1' });
    hoisted.hasPermission.mockResolvedValue(true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the summary on the row and the credential only in the secret store', async () => {
    const { POST } = await import('@/app/api/migrations/connections/route');
    const response = await POST(postConnection(mspManagerConnection));

    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload.summary).toEqual({ baseUrl: 'https://api.mspmanager.com/odata' });
    // Not in the response, not in the row, not in anything the browser reads.
    expect(JSON.stringify(payload)).not.toContain(API_KEY);
    const row = hoisted.inserted.find((entry) => entry.table === 'migration_source_connections')!;
    expect(JSON.stringify(row)).not.toContain(API_KEY);
    expect(JSON.parse(row.summary as string)).toEqual({ baseUrl: 'https://api.mspmanager.com/odata' });
    expect(row).toMatchObject({ tenant: 'tenant-1', source_type: 'mspmanager-odata', created_by: 'user-1' });

    // The credential is under the key derived from the connection id, and only
    // the fields the puller marks secret are in it.
    expect(hoisted.setTenantSecret).toHaveBeenCalledWith(
      'tenant-1',
      `migration_source_connection_${payload.connectionId}`,
      JSON.stringify({ apiKey: API_KEY }),
    );
    for (const call of hoisted.tenantDb.mock.calls) expect(call[1]).toBe('tenant-1');
  });

  it('refuses a field the source does not declare and a connection with nothing to authenticate with', async () => {
    const { POST } = await import('@/app/api/migrations/connections/route');

    const unknownField = await POST(postConnection({
      ...mspManagerConnection,
      connection: { apiKey: API_KEY, database: 'cwebs' },
    }));
    expect(unknownField.status).toBe(400);
    expect((await unknownField.json()).error).toBe('AMP_PULL_CONNECTION_INVALID');

    const noCredential = await POST(postConnection({ ...mspManagerConnection, connection: { username: 'reader' } }));
    expect(noCredential.status).toBe(400);
    expect((await noCredential.json()).error).toBe('AMP_PULL_CONNECTION_INVALID');

    const noName = await POST(postConnection({ ...mspManagerConnection, name: '  ' }));
    expect(noName.status).toBe(400);
    expect((await noName.json()).error).toBe('AMP_PULL_CONNECTION_INVALID');

    // A source with a connector but no puller cannot hold a credential at all.
    const noPuller = await POST(postConnection({ ...mspManagerConnection, sourceType: 'generic' }));
    expect(noPuller.status).toBe(400);
    expect((await noPuller.json()).error).toBe('AMP_PULL_SOURCE_UNSUPPORTED');

    expect(hoisted.setTenantSecret).not.toHaveBeenCalled();
    expect(hoisted.inserted).toHaveLength(0);
  });

  it('lists connections without their secrets, and never echoes one back', async () => {
    const { POST, GET } = await import('@/app/api/migrations/connections/route');
    await POST(postConnection(mspManagerConnection));

    const response = await GET();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.connections).toHaveLength(1);
    expect(body.connections[0]).toMatchObject({
      name: 'Northwind MSP Manager',
      sourceType: 'mspmanager-odata',
      summary: { baseUrl: 'https://api.mspmanager.com/odata' },
      // Whose credential it is, by name: a user id tells the next operator
      // nothing (F049).
      createdBy: 'user-1',
      createdByName: 'Alice Liddell',
      inUse: false,
    });
    expect(JSON.stringify(body)).not.toContain(API_KEY);
  });

  it('removes the record and the credential together, and refuses while a pull is using it', async () => {
    const { POST } = await import('@/app/api/migrations/connections/route');
    const created = await (await POST(postConnection(mspManagerConnection))).json();
    const { DELETE } = await import('@/app/api/migrations/connections/[connectionId]/route');
    const params = (connectionId: string) => ({ params: Promise.resolve({ connectionId }) });

    // A job that is still pulling with it holds it open (FR16).
    hoisted.jobs.push({ migration_job_id: 'job-1', state: 'pulling', source_connection_id: created.connectionId });
    const refused = await DELETE(request('http://localhost/x', 'DELETE'), params(created.connectionId));
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe('AMP_PULL_CONNECTION_IN_USE');
    expect(hoisted.connections.size).toBe(1);
    expect(hoisted.deleteTenantSecret).not.toHaveBeenCalled();

    // Once that job has finished, both halves go.
    hoisted.jobs[0].state = 'completed';
    const removed = await DELETE(request('http://localhost/x', 'DELETE'), params(created.connectionId));
    expect(removed.status).toBe(200);
    expect(hoisted.connections.size).toBe(0);
    expect(hoisted.deleteTenantSecret).toHaveBeenCalledWith(
      'tenant-1', `migration_source_connection_${created.connectionId}`,
    );

    const missing = await DELETE(request('http://localhost/x', 'DELETE'), params(created.connectionId));
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toBe('AMP_PULL_CONNECTION_UNKNOWN');
  });

  it('needs import_export:manage to list, save or remove', async () => {
    hoisted.hasPermission.mockResolvedValue(false);
    const connections = await import('@/app/api/migrations/connections/route');
    const byId = await import('@/app/api/migrations/connections/[connectionId]/route');

    for (const response of [
      await connections.GET(),
      await connections.POST(postConnection(mspManagerConnection)),
      await byId.DELETE(request('http://localhost/x', 'DELETE'), { params: Promise.resolve({ connectionId: 'c1' }) }),
    ]) {
      expect(response.status).toBe(403);
      expect((await response.json()).error).toBe('IMPORT_EXPORT_PERMISSION_DENIED');
    }
    expect(hoisted.inserted).toHaveLength(0);
    expect(hoisted.deleteTenantSecret).not.toHaveBeenCalled();
  });
});

describe('creating a job that pulls', () => {
  beforeEach(() => {
    hoisted.connections.clear();
    hoisted.jobs.length = 0;
    hoisted.inserted.length = 0;
    hoisted.updates.length = 0;
    hoisted.secrets.clear();
    hoisted.setTenantSecret.mockClear();
    hoisted.tenantDb.mockClear();
    hoisted.scheduleJob.mockClear();
    hoisted.scheduleJob.mockResolvedValue({ jobId: 'runner-job-1' });
    hoisted.hasPermission.mockResolvedValue(true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('saves a new connection and starts the job in connecting, with ids only', async () => {
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(postJob({
      sourceType: 'mspmanager-odata',
      connectionName: 'Northwind MSP Manager',
      connection: { baseUrl: 'https://api.mspmanager.com/odata', apiKey: API_KEY },
      sourceAccountKey: 'Northwind',
      pullOptions: { since: '2026-06-01' },
      excludeRecordTypes: ['assets'],
    }));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ migrationJobId: 'job-new', state: 'connecting' });
    const job = hoisted.inserted.find((entry) => entry.table === 'migration_jobs')!;
    expect(job).toMatchObject({
      source_origin: 'pull',
      source_type: 'mspmanager-odata',
      source_account_key: 'Northwind',
      state: 'connecting',
    });
    expect(job.source_connection_id).toEqual(expect.any(String));
    expect(JSON.parse(job.pull_options as string)).toEqual({ since: '2026-06-01', excludeBoards: [], excludeRecordTypes: ['assets'] });
    // No credential in the row, and none in the job payload: Temporal retains
    // workflow input in its history (FR15/FR18).
    expect(JSON.stringify(job)).not.toContain(API_KEY);
    expect(hoisted.scheduleJob).toHaveBeenCalledTimes(1);
    const [name, payload] = hoisted.scheduleJob.mock.calls[0] as [string, Record<string, unknown>];
    expect(name).toBe('migration_pull');
    expect(payload).toMatchObject({ tenantId: 'tenant-1', userId: 'user-1', migrationJobId: 'job-new' });
    expect(JSON.stringify(payload)).not.toContain(API_KEY);
  });

  it('starts a job from a connection that was already saved', async () => {
    const connections = await import('@/app/api/migrations/connections/route');
    const created = await (await connections.POST(postConnection(mspManagerConnection))).json();
    hoisted.inserted.length = 0;

    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(postJob({ sourceType: 'mspmanager-odata', connectionId: created.connectionId }));

    expect(response.status).toBe(201);
    // No second connection was saved and no second credential written.
    expect(hoisted.inserted.filter((entry) => entry.table === 'migration_source_connections')).toHaveLength(0);
    expect(hoisted.setTenantSecret).toHaveBeenCalledTimes(1);
    const job = hoisted.inserted.find((entry) => entry.table === 'migration_jobs')!;
    expect(job.source_connection_id).toBe(created.connectionId);
  });

  it('refuses files together with a connection, an unknown connection and an option the source cannot apply', async () => {
    const { POST } = await import('@/app/api/migrations/jobs/route');

    const both = await POST(postJob({
      sourceType: 'mspmanager-odata',
      fileIds: ['11111111-1111-4111-8111-111111111111'],
      connectionId: '99999999-9999-4999-8999-999999999999',
    }));
    expect(both.status).toBe(400);
    expect((await both.json()).error).toBe('AMP_PULL_CONNECTION_WITH_FILES');

    const unknown = await POST(postJob({
      sourceType: 'mspmanager-odata',
      connectionId: '99999999-9999-4999-8999-999999999999',
    }));
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error).toBe('AMP_PULL_CONNECTION_UNKNOWN');

    // MSP Manager has no boards, so excluding one is refused rather than ignored.
    const badOption = await POST(postJob({
      sourceType: 'mspmanager-odata',
      connectionName: 'Northwind',
      connection: { apiKey: API_KEY },
      pullOptions: { excludeBoards: ['board-1'] },
    }));
    expect(badOption.status).toBe(400);
    expect((await badOption.json()).error).toBe('AMP_PULL_OPTION_UNSUPPORTED');

    expect(hoisted.inserted.filter((entry) => entry.table === 'migration_jobs')).toHaveLength(0);
    expect(hoisted.scheduleJob).not.toHaveBeenCalled();
  });

  it('fails the job when the pull cannot be scheduled, rather than leaving it connecting', async () => {
    hoisted.scheduleJob.mockRejectedValueOnce(new Error('no runner'));
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(postJob({
      sourceType: 'mspmanager-odata',
      connectionName: 'Northwind',
      connection: { apiKey: API_KEY },
    }));

    expect(response.status).toBe(400);
    expect(hoisted.updates).toEqual([{
      where: { migration_job_id: 'job-new', state: 'connecting' },
      update: expect.objectContaining({ state: 'failed', failure_code: 'scheduling_failed' }),
    }]);
  });
});
