/**
 * T010 (the operator's half) — the four pull actions, driven through
 * `/api/migrations/<jobId>/pull`.
 *
 * The decisions under test are the ones an operator meets: changing the options
 * recounts rather than starting against numbers that no longer apply; a
 * selection above the conversion limits cannot be started and says so with a
 * code; cancel works in all three pull states; and **Try again** resumes a pull
 * whose checkpoint and parts are both there, while one missing either of them
 * starts again from the check.
 */
import { MSPMANAGER_PULL_FEEDS, requirePuller } from '@alga-psa/migration-sources';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  tenant: {} as Record<string, unknown>,
  job: {} as Record<string, unknown>,
  connection: {} as Record<string, unknown>,
  updates: [] as Array<{ where: Record<string, unknown>; update: Record<string, unknown> }>,
  scheduled: [] as Array<[string, Record<string, unknown>]>,
  hasPermission: vi.fn(async () => true),
  beforeUpdate: vi.fn(),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: vi.fn(async () => null) })),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => {
    const knex = { fn: { now: () => 'now()' }, transaction: async (work: (trx: unknown) => unknown) => work(knex) };
    return { knex };
  }),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => unknown) => fn()),
  tenantDb: () => ({
    table: (name: string) => {
      const state: { where: Record<string, unknown>; whereIn?: [string, string[]] } = { where: {} };
      const row = () => ({ tenants: hoisted.tenant, migration_source_connections: hoisted.connection })[name] ?? hoisted.job;
      const matches = (): boolean => {
        for (const [column, value] of Object.entries(state.where)) if (row()[column] !== value) return false;
        if (state.whereIn && !state.whereIn[1].includes(String(row()[state.whereIn[0]]))) return false;
        return true;
      };
      const builder: Record<string, unknown> = {
        where: (criteria: Record<string, unknown>) => { state.where = { ...state.where, ...criteria }; return builder; },
        whereIn: (column: string, values: string[]) => { state.whereIn = [column, values]; return builder; },
        forShare: () => builder,
        first: async () => (matches() ? { ...row() } : undefined),
        update: async (update: Record<string, unknown>) => {
          hoisted.beforeUpdate();
          if (!matches()) return 0;
          hoisted.updates.push({ where: { ...state.where }, update });
          Object.assign(row(), update);
          return 1;
        },
      };
      return builder;
    },
  }),
}));

vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn(async () => undefined) }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({
  getJobRunner: vi.fn(async () => ({
    scheduleJob: vi.fn(async (name: string, data: Record<string, unknown>) => {
      hoisted.scheduled.push([name, data]);
      return { jobId: 'runner-job-1' };
    }),
  })),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: vi.fn(async () => ({ tenant: 'tenant-1', user_id: 'user-1' })),
}));
vi.mock('@alga-psa/auth', () => ({ hasPermission: hoisted.hasPermission }));

const JOB = 'job-1';

const post = async (body: unknown) => {
  const { POST } = await import('@/app/api/migrations/[jobId]/pull/route');
  return POST(
    new Request(`http://localhost/api/migrations/${JOB}/pull`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ jobId: JOB }) },
  );
};

const reviewProgress = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  phase: 'review',
  feeds: MSPMANAGER_PULL_FEEDS.map(({ feed, fileName }) => ({
    feed, fileName, atSource: 2, selected: 2, received: 0, parts: 0, state: 'pending',
  })),
  limits: { rowsPerEntity: 5_000_000, rowsPerPackage: 20_000_000, breaches: [] },
  ...overrides,
});

beforeEach(() => {
  hoisted.tenant = { suspended_reason: null };
  hoisted.job = {
    migration_job_id: JOB,
    state: 'pull_review',
    source_type: 'mspmanager-odata',
    source_origin: 'pull',
    source_connection_id: 'conn-1',
    pull_options: JSON.stringify({ since: '2026-06-01', excludeBoards: [] }),
    pull_progress: reviewProgress(),
  };
  hoisted.connection = { connection_id: 'conn-1', source_type: 'mspmanager-odata' };
  hoisted.updates.length = 0;
  hoisted.scheduled.length = 0;
  hoisted.hasPermission.mockResolvedValue(true);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());

describe('the job page\'s pull actions', () => {
  it('starts the reviewed selection and schedules the pulling phase', async () => {
    const response = await post({ action: 'start' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ state: 'pulling' });
    expect(hoisted.job.state).toBe('pulling');
    expect(JSON.parse(String(hoisted.job.pull_progress)).startedAt).toEqual(expect.any(String));
    expect(hoisted.scheduled).toEqual([[
      'migration_pull',
      expect.objectContaining({ migrationJobId: JOB, phase: 'pull', tenantId: 'tenant-1' }),
    ]]);
  });

  it.each([['start', 'pull_review'], ['recount', 'pull_review'], ['retry', 'failed']])('refuses to %s while a full import holds the tenant', async (action, state) => {
    hoisted.tenant.suspended_reason = 'amp_tenant_import';
    hoisted.job.state = state;
    const response = await post({ action, pullOptions: {} });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'TENANT_IMPORT_ACTIVE' });
    expect(hoisted.updates).toEqual([]);
    expect(hoisted.scheduled).toEqual([]);
  });

  it('recounts an eight-feed review from before the MSP Manager expansion', async () => {
    const legacy = JSON.parse(reviewProgress());
    legacy.feeds = legacy.feeds.slice(0, 8);
    hoisted.job.pull_progress = JSON.stringify(legacy);
    const response = await post({ action: 'start' });
    expect(await response.json()).toEqual({ state: 'connecting' });
    expect(hoisted.scheduled).toEqual([['migration_pull', expect.objectContaining({ phase: 'check' })]]);
  });

  it('requires a new review when a feed changed even if the count is unchanged', async () => {
    const review = JSON.parse(reviewProgress());
    review.feeds[0].feed = 'OldCustomers';
    hoisted.job.pull_progress = JSON.stringify(review);
    expect(await (await post({ action: 'start' })).json()).toEqual({ state: 'connecting' });
    expect(hoisted.scheduled).toEqual([['migration_pull', expect.objectContaining({ phase: 'check' })]]);
  });

  it('rechecks an intact checkpoint when the reviewed feeds have changed', async () => {
    const review = JSON.parse(reviewProgress());
    hoisted.job.state = 'failed';
    hoisted.job.pull_progress = JSON.stringify({
      phase: 'failed',
      feeds: [
        { ...review.feeds[0], received: 2, parts: 1, state: 'stored' },
        { feed: 'AssetsView', fileName: 'AssetsView.json', state: 'excluded', atSource: 19 },
      ],
      checkpoint: { completedFeeds: ['Customers'] },
      storedParts: [{ feed: 'Customers', fileName: 'Customers.json', part: 1, fileId: 'file-1', records: 2, bytes: 90 }],
    });
    expect(await (await post({ action: 'retry' })).json()).toEqual({ state: 'connecting' });
    expect(JSON.parse(String(hoisted.job.pull_progress))).toMatchObject({
      checkpoint: null, storedParts: [], feeds: [{ feed: 'AssetsView', atSource: 19 }],
    });
    expect(hoisted.scheduled).toEqual([['migration_pull', expect.objectContaining({ phase: 'check' })]]);
  });

  it('refuses to start if a new review replaced the checked counts during the request', async () => {
    hoisted.beforeUpdate.mockImplementationOnce(() => {
      hoisted.job.pull_progress = reviewProgress({ feeds: [] });
    });
    const response = await post({ action: 'start' });
    expect((await response.json()).error).toBe('AMP_PULL_STATE_INVALID');
    expect(hoisted.scheduled).toEqual([]);
  });

  it('refuses to start a selection larger than conversion can take', async () => {
    hoisted.job.pull_progress = reviewProgress({
      limits: {
        rowsPerEntity: 5_000_000,
        rowsPerPackage: 20_000_000,
        breaches: [{ scope: 'entity', feed: 'TicketsView', selected: 6_000_000, limit: 5_000_000 }],
      },
    });
    const response = await post({ action: 'start' });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('AMP_PULL_OVER_LIMIT');
    expect(hoisted.job.state).toBe('pull_review');
    expect(hoisted.scheduled).toEqual([]);
  });

  it('recounts instead of starting when the options have changed', async () => {
    const response = await post({ action: 'start', pullOptions: { since: '2026-09-01' } });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ state: 'connecting' });
    expect(hoisted.job.state).toBe('connecting');
    expect(JSON.parse(String(hoisted.job.pull_options))).toEqual({ since: '2026-09-01', excludeBoards: [], excludeRecordTypes: [] });
    // Counting runs in the job, never from the browser, so the check is
    // scheduled rather than performed here.
    expect(hoisted.scheduled).toEqual([[
      'migration_pull', expect.objectContaining({ phase: 'check' }),
    ]]);
  });

  it('recounts with a new since date on request', async () => {
    const response = await post({ action: 'recount', pullOptions: { since: '2026-01-01' } });

    expect(response.status).toBe(200);
    expect(hoisted.job.state).toBe('connecting');
    expect(JSON.parse(String(hoisted.job.pull_options)))
      .toEqual({ since: '2026-01-01', excludeBoards: [], excludeRecordTypes: [] });
  });

  it.each(['start', 'recount'])('keeps ticket filters on an exclusions-only %s and preserves the certificate warning', async action => {
    const filters = { since: '2026-06-01T12:30:00Z', excludeBoards: ['17'] };
    hoisted.job.source_type = 'connectwise-psa-csv';
    hoisted.job.pull_options = filters;
    hoisted.job.pull_progress = reviewProgress({
      feeds: requirePuller('connectwise-psa-csv').feeds,
      trustServerCertificate: true, attemptId: 'old-check',
    });
    const excludeRecordTypes = ['assets'];
    const request = action === 'start' ? { action, excludeRecordTypes } : { action, pullOptions: { excludeRecordTypes } };
    expect(await (await post(request)).json()).toEqual({ state: 'connecting' });
    expect(JSON.parse(String(hoisted.job.pull_options))).toEqual({ ...filters, excludeRecordTypes });
    expect(await (await post({ action: 'cancel' })).json()).toEqual({ state: 'cancelled' });
    expect(JSON.parse(String(hoisted.job.pull_progress))).toMatchObject({ trustServerCertificate: true, attemptId: null });
  });

  it('allows explicit ticket filter resets without removing saved record exclusions', async () => {
    hoisted.job.source_type = 'connectwise-psa-csv';
    hoisted.job.pull_options = { since: '2026-06-01', excludeBoards: ['17'], excludeRecordTypes: ['assets'] };
    const response = await post({ action: 'recount', pullOptions: { since: null, excludeBoards: [] } });
    expect(response.status).toBe(200);
    expect(JSON.parse(String(hoisted.job.pull_options))).toEqual({ since: null, excludeBoards: [], excludeRecordTypes: ['assets'] });
  });

  it('does not overwrite a concurrent filter edit during recount', async () => {
    hoisted.beforeUpdate.mockImplementationOnce(() => {
      hoisted.job.pull_options = { since: '2026-08-01' };
    });
    const response = await post({ action: 'recount', excludeRecordTypes: ['assets'] });
    expect((await response.json()).error).toBe('AMP_PULL_STATE_INVALID');
    expect(hoisted.scheduled).toEqual([]);
  });

  it('recounts a changed type selection and rejects broken dependencies', async () => {
    hoisted.job.pull_progress = reviewProgress({ attemptId: 'old-check' });
    const invalid = await post({ action: 'recount', pullOptions: { excludeRecordTypes: ['tickets'] } });
    expect((await invalid.json()).error).toBe('AMP_PULL_RECORD_TYPE_REQUIRED');
    const response = await post({ action: 'start', pullOptions: { since: '2026-06-01', excludeRecordTypes: ['assets'] } });
    expect(await response.json()).toEqual({ state: 'connecting' });
    expect(JSON.parse(String(hoisted.job.pull_options)).excludeRecordTypes).toEqual(['assets']);
    expect(JSON.parse(String(hoisted.job.pull_progress))).toMatchObject({
      phase: 'connecting', attemptId: null, feeds: JSON.parse(reviewProgress()).feeds,
    });
  });

  it('refuses an upload carrying record options as a pull', async () => {
    hoisted.job.source_origin = 'upload';
    hoisted.job.pull_options = { excludeRecordTypes: ['assets'] };
    expect((await (await post({ action: 'start' })).json()).error).toBe('AMP_PULL_STATE_INVALID');
  });

  it('refuses an option this source cannot apply', async () => {
    const unparseable = await post({ action: 'recount', pullOptions: { since: 'the day before yesterday' } });
    expect(unparseable.status).toBe(400);
    expect((await unparseable.json()).error).toBe('AMP_PULL_OPTION_UNSUPPORTED');

    // MSP Manager's API has no boards, so excluding one is refused rather than
    // quietly ignored — the operator asked for something it cannot do.
    const boards = await post({ action: 'recount', pullOptions: { since: null, excludeBoards: ['board-2'] } });
    expect(boards.status).toBe(400);
    expect((await boards.json()).error).toBe('AMP_PULL_OPTION_UNSUPPORTED');

    expect(hoisted.job.state).toBe('pull_review');
  });

  it('cancels from connecting, from review and from pulling', async () => {
    for (const state of ['connecting', 'pull_review', 'pulling']) {
      hoisted.job.state = state;
      const response = await post({ action: 'cancel' });
      expect(response.status, state).toBe(200);
      expect(hoisted.job.state, state).toBe('cancelled');
    }
    // ... and not from a state where there is no pull to cancel.
    hoisted.job.state = 'completed';
    const refused = await post({ action: 'cancel' });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe('AMP_PULL_STATE_INVALID');
  });

  it('resumes a failed pull whose parts are all there, and re-checks one whose are not', async () => {
    hoisted.job.state = 'failed';
    hoisted.job.failure_code = 'source_unreachable';
    hoisted.job.pull_progress = JSON.stringify({
      phase: 'failed',
      feeds: [
        ...JSON.parse(reviewProgress()).feeds.filter(({ feed }: { feed: string }) => !['Customers', 'TicketsView'].includes(feed)),
        { feed: 'Customers', fileName: 'Customers.json', atSource: 2, selected: 2, received: 2, parts: 1, state: 'stored' },
        { feed: 'TicketsView', fileName: 'TicketsView.json', atSource: 9, selected: 9, received: 4, parts: 2, state: 'pulling' },
      ],
      checkpoint: { completedFeeds: ['Customers'], feed: 'TicketsView', nextPart: 3 },
      storedParts: [
        { feed: 'Customers', fileName: 'Customers.json', part: 1, fileId: 'file-1', records: 2, bytes: 90 },
        { feed: 'TicketsView', fileName: 'TicketsView.json', part: 1, fileId: 'file-2', records: 2, bytes: 90 },
        { feed: 'TicketsView', fileName: 'TicketsView.json', part: 2, fileId: 'file-3', records: 2, bytes: 90 },
      ],
      failedFromAddress: '203.0.113.9',
    });
    const resumed = await post({ action: 'retry' });

    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toEqual({ state: 'pulling' });
    expect(hoisted.job.failure_code).toBeNull();
    // The checkpoint survives, which is what makes Try again a resume (FR24).
    expect(JSON.parse(String(hoisted.job.pull_progress)).checkpoint).toMatchObject({ nextPart: 3 });
    expect(JSON.parse(String(hoisted.job.pull_progress)).failedFromAddress).toBeNull();
    expect(hoisted.scheduled.at(-1)![1]).toMatchObject({ phase: 'pull' });

    hoisted.job.state = 'failed';
    hoisted.job.pull_progress = JSON.stringify({ phase: 'failed', feeds: [] });
    const rechecked = await post({ action: 'retry' });
    expect(await rechecked.json()).toEqual({ state: 'connecting' });
    expect(hoisted.scheduled.at(-1)![1]).toMatchObject({ phase: 'check' });
  });

  /**
   * The retention sweep reclaims a failed pull's bytes and empties its part
   * list. The checkpoint left behind describes objects that no longer exist, so
   * a Try again that resumed on it would copy the rest of the source, convert
   * what the sweep deleted as if it were there, and import a fraction of the
   * account without saying so. A resume is the checkpoint *and* its parts.
   */
  it('re-checks a pull whose parts the retention sweep has reclaimed', async () => {
    hoisted.job.state = 'failed';
    hoisted.job.failure_code = 'source_unreachable';
    hoisted.job.pull_progress = JSON.stringify({
      phase: 'failed',
      feeds: [
        { feed: 'Customers', fileName: 'Customers.json', atSource: 2, selected: 2, received: 2, parts: 1, state: 'stored' },
      ],
      checkpoint: { completedFeeds: ['Customers'], feed: 'TicketsView', nextPart: 3 },
      storedParts: [],
    });
    const response = await post({ action: 'retry' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ state: 'connecting' });
    const progress = JSON.parse(String(hoisted.job.pull_progress));
    // The claim to a position goes with the parts it depended on.
    expect(progress.checkpoint).toBeNull();
    expect(progress.storedParts).toEqual([]);
    expect(hoisted.scheduled.at(-1)![1]).toMatchObject({ phase: 'check' });
  });

  /**
   * A finished pull whose parts cannot all be named is not convertible: the
   * file list is short of a feed's series, so conversion would read a feed with
   * a hole in it. That job pulls again from the check, and its file list is
   * dropped with the claim so nothing can convert the truncated set.
   */
  it('pulls again when a finished copy can no longer name every part', async () => {
    hoisted.job.state = 'failed';
    hoisted.job.failure_code = 'conversion_failed';
    hoisted.job.source_file_ids = JSON.stringify(['file-1']);
    hoisted.job.pull_progress = JSON.stringify({
      phase: 'stored',
      feeds: [
        { feed: 'Customers', fileName: 'Customers.json', atSource: 2, selected: 2, received: 2, parts: 1, state: 'stored' },
        { feed: 'TicketsView', fileName: 'TicketsView.json', atSource: 9, selected: 9, received: 9, parts: 3, state: 'stored' },
      ],
      storedParts: [
        { feed: 'Customers', fileName: 'Customers.json', part: 1, fileId: 'file-1', records: 2, bytes: 90 },
      ],
      finishedAt: '2026-12-11T10:00:00.000Z',
    });
    const response = await post({ action: 'retry' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ state: 'connecting' });
    expect(JSON.parse(String(hoisted.job.source_file_ids))).toEqual([]);
    expect(hoisted.scheduled.at(-1)![1]).toMatchObject({ phase: 'check' });
  });

  /**
   * A pulled job that failed in *conversion* still carries its pull record, so
   * Try again used to see stored parts, call itself resumable and download
   * every feed again — for a failure that had nothing to do with the source.
   * A finished pull is retried through conversion, not from here.
   */
  it('refuses to pull again once the pull itself finished', async () => {
    hoisted.job.state = 'failed';
    hoisted.job.failure_code = 'conversion_failed';
    hoisted.job.pull_progress = JSON.stringify({
      phase: 'stored',
      feeds: [],
      storedParts: [{ feed: 'Customers', fileName: 'Customers.json', part: 1, fileId: 'file-1', records: 2, bytes: 90 }],
      finishedAt: '2026-12-11T10:00:00.000Z',
    });
    const response = await post({ action: 'retry' });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('AMP_PULL_STATE_INVALID');
    expect(hoisted.job.state).toBe('failed');
    expect(hoisted.scheduled).toEqual([]);
  });

  it('refuses an action on a job that does not pull, and an unknown action', async () => {
    hoisted.job.source_origin = 'upload';
    hoisted.job.source_connection_id = null;
    const uploaded = await post({ action: 'start' });
    expect(uploaded.status).toBe(400);
    expect((await uploaded.json()).error).toBe('AMP_PULL_STATE_INVALID');

    const nonsense = await post({ action: 'teleport' });
    expect(nonsense.status).toBe(400);
    expect((await nonsense.json()).error).toBe('AMP_PULL_STATE_INVALID');
  });

  it('needs import_export:manage', async () => {
    hoisted.hasPermission.mockResolvedValue(false);
    const response = await post({ action: 'start' });

    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe('IMPORT_EXPORT_PERMISSION_DENIED');
    expect(hoisted.scheduled).toEqual([]);
  });
});
