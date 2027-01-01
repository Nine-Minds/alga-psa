/**
 * T010–T014 — the `migration_pull` job, with the source behind a fake puller
 * and the job row in a stubbed database.
 *
 * What is under test is the job, not the puller: that `check` stops in
 * `pull_review` with the counts and the choices, that a selection above the
 * conversion limits cannot be started, that a started pull stores parts and
 * hands the job to `migration_prepare` in `uploaded`, that an interrupted one
 * resumes from its checkpoint and reads the credential again, that an idle one
 * fails as stalled, that a cancelled one leaves nothing stored, that a removed
 * connection fails with its own code, that a source error is scrubbed before it
 * is stored, and that a second pull for the same tenant waits.
 *
 * Stubbed-knex rather than a database: none is provisioned for this card, and
 * `migrationPrepareHandler.test.ts` — the same kind of handler — is written the
 * same way. Everything above the row is the real thing, including the puller
 * contract, the storage sink, the limit comparison and the state transitions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PullError,
  registerPuller,
  type MigrationPuller,
  type PullCheckResult,
  type PullContext,
  type PullFeedDescriptor,
  type PullFeedStored,
  type PullOptions,
  type PullSink,
} from '@alga-psa/migration-sources';

const FEEDS: PullFeedDescriptor[] = [
  { feed: 'Customers', fileName: 'Customers.json', format: 'odata-json' },
  { feed: 'TicketsView', fileName: 'TicketsView.json', format: 'odata-json', filteredBySince: true },
];

const hoisted = vi.hoisted(() => ({
  job: {} as Record<string, unknown>,
  /** Other jobs of the same tenant, for the one-pull-at-a-time rule. */
  otherJobs: [] as Record<string, unknown>[],
  connection: null as Record<string, unknown> | null,
  secrets: new Map<string, string>(),
  updates: [] as Array<{ where: Record<string, unknown>; whereIn?: [string, string[]]; update: Record<string, unknown> }>,
  scheduled: [] as Array<[string, Record<string, unknown>]>,
  deferred: [] as Array<[string, Record<string, unknown>, Date]>,
  uploaded: [] as Array<{ name: string; body: string }>,
  /** Objects removed the way a migration's own bytes must be removed. */
  deletedFiles: [] as string[],
  /** Removals that would publish a document event; a part must make none. */
  documentDeletes: [] as string[],
  /** Part objects storage holds for this job, as the orphan sweep reads them. */
  partObjects: [] as Array<{ file_id: string; original_name: string; is_deleted: boolean }>,
  /** Set by a case that needs to intervene while the credential is read. */
  onSecretRead: null as null | (() => void),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getAppSecret: vi.fn(async () => null),
    getTenantSecret: vi.fn(async (tenant: string, name: string) => {
      // The one place a test can act between the claim and the sink, which is
      // where a cancel and a removed credential can meet.
      hoisted.onSecretRead?.();
      return hoisted.secrets.get(`${tenant}:${name}`);
    }),
    setTenantSecret: vi.fn(async () => undefined),
    deleteTenantSecret: vi.fn(async () => undefined),
  })),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: { fn: { now: () => 'now()' } } })),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => unknown) => fn()),
  tenantDb: () => ({
    table: (name: string) => {
      const state: {
        where: Record<string, unknown>;
        whereIn?: [string, string[]];
        whereNot?: Record<string, unknown>;
        /** `where(column, '>', value)`, as the live-claim guard uses it. */
        compare?: Array<[string, string, unknown]>;
        /** Only one raw predicate is used: the claim marker's presence. */
        claimed?: boolean;
        /** The attempt a write requires the row to still belong to. */
        attemptId?: string;
      } = { where: {} };
      const rows = (): Record<string, unknown>[] => {
        if (name === 'migration_source_connections') return hoisted.connection ? [hoisted.connection] : [];
        if (name === 'external_files') return hoisted.partObjects as unknown as Record<string, unknown>[];
        return [hoisted.job, ...hoisted.otherJobs];
      };
      const progressOf = (row: Record<string, unknown>): Record<string, unknown> | null => {
        const raw = row.pull_progress;
        return (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown> | null;
      };
      const claimedAtOf = (row: Record<string, unknown>): string => {
        const claimedAt = progressOf(row)?.claimedAt;
        return typeof claimedAt === 'string' ? claimedAt : '';
      };
      const selected = (): Record<string, unknown>[] => rows().filter((row) => {
        for (const [column, value] of Object.entries(state.where)) if (row[column] !== value) return false;
        if (state.whereIn && !state.whereIn[1].includes(String(row[state.whereIn[0]]))) return false;
        for (const [column, value] of Object.entries(state.whereNot ?? {})) if (row[column] === value) return false;
        if (state.claimed && claimedAtOf(row).length === 0) return false;
        if (state.attemptId !== undefined && progressOf(row)?.attemptId !== state.attemptId) return false;
        for (const [column, operator, value] of state.compare ?? []) {
          const left = row[column] instanceof Date ? (row[column] as Date).getTime() : Number(row[column] ?? 0);
          const right = value instanceof Date ? value.getTime() : Number(value);
          if (operator === '>' ? !(left > right) : !(left <= right)) return false;
        }
        return true;
      });
      const builder: Record<string, unknown> = {
        where: (criteria: Record<string, unknown> | string, operator?: string, value?: unknown) => {
          if (typeof criteria === 'string') {
            state.compare = [...(state.compare ?? []), [criteria, operator!, value]];
            return builder;
          }
          state.where = { ...state.where, ...criteria };
          return builder;
        },
        whereRaw: (sql: string, bindings?: unknown[]) => {
          if (sql.includes('claimedAt')) state.claimed = true;
          if (sql.includes('attemptId')) state.attemptId = String(bindings?.[0] ?? '');
          return builder;
        },
        whereIn: (column: string, values: string[]) => { state.whereIn = [column, values]; return builder; },
        whereNot: (criteria: Record<string, unknown>) => { state.whereNot = criteria; return builder; },
        whereNotNull: () => builder,
        first: async (..._columns: unknown[]) => selected()[0],
        select: async () => selected(),
        update: async (update: Record<string, unknown>) => {
          const matched = selected();
          if (matched.length === 0) return 0;
          hoisted.updates.push({ where: { ...state.where }, whereIn: state.whereIn, update });
          for (const row of matched) Object.assign(row, update);
          return matched.length;
        },
      };
      return builder;
    },
  }),
}));

vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: {
    uploadStream: vi.fn(async (_tenant: string, stream: AsyncIterable<Buffer>, name: string) => {
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      hoisted.uploaded.push({ name, body: Buffer.concat(chunks).toString('utf8') });
      return { file_id: `file-${hoisted.uploaded.length}` };
    }),
    // A part object must never leave through here: this one publishes
    // DOCUMENT_DELETED, and a part was never a document.
    deleteFile: vi.fn(async (fileId: string) => { hoisted.documentDeletes.push(fileId); }),
  },
}));

vi.mock('@alga-psa/storage/models/storage', () => ({
  FileStoreModel: {
    findById: vi.fn(async (_knex: unknown, fileId: string) => ({ file_id: fileId, storage_path: `objects/${fileId}` })),
    softDelete: vi.fn(async (_knex: unknown, fileId: string) => { hoisted.deletedFiles.push(fileId); }),
  },
}));

vi.mock('@alga-psa/storage/StorageProviderFactory', () => ({
  StorageProviderFactory: {
    createProvider: vi.fn(async () => ({ delete: vi.fn(async () => undefined) })),
  },
}));

vi.mock('@alga-psa/jobs/runner', () => ({
  getJobRunner: vi.fn(async () => ({
    scheduleJob: vi.fn(async (name: string, data: Record<string, unknown>) => {
      hoisted.scheduled.push([name, data]);
      return { jobId: 'runner-job-2' };
    }),
    scheduleJobAt: vi.fn(async (name: string, data: Record<string, unknown>, runAt: Date) => {
      hoisted.deferred.push([name, data, runAt]);
      return { jobId: 'runner-job-3' };
    }),
  })),
}));

const TENANT = 'tenant-1';
const JOB = 'job-1';
const CONNECTION = 'conn-1';
const API_KEY = 'mspm-key-0123456789abcdef';

/** A puller for a source type that has a connector, so it may be registered. */
interface FakePuller {
  puller: MigrationPuller;
  checks: number;
  pulls: number;
  options: PullOptions[];
  /** Connections the puller was handed, to prove the credential was re-read. */
  credentials: string[];
}

function fakePuller(overrides: {
  check?: (options: PullOptions) => Promise<PullCheckResult> | PullCheckResult;
  pull?: (options: PullOptions, sink: PullSink, context: PullContext, state: FakePuller) => Promise<void>;
} = {}): FakePuller {
  const state: FakePuller = { puller: null as never, checks: 0, pulls: 0, options: [], credentials: [] };
  state.puller = {
    sourceType: 'mspmanager-odata',
    fields: [
      { name: 'baseUrl', kind: 'text', labelKey: 'x.baseUrl', required: false, defaultValue: 'https://api.example.com/odata' },
      { name: 'apiKey', kind: 'secret', labelKey: 'x.apiKey', required: true },
    ],
    feeds: FEEDS,
    options: { since: true, excludeBoards: true, excludeRecordTypes: true, recordTypes: [{ type: 'assets', requires: [] }] },
    async check(connection, options) {
      state.checks += 1;
      state.options.push(options);
      state.credentials.push(String(connection.values.apiKey));
      if (overrides.check) return overrides.check(options);
      return {
        feeds: [
          { feed: 'Customers', fileName: 'Customers.json', reachable: true, atSource: 2, selected: 2 },
          { feed: 'TicketsView', fileName: 'TicketsView.json', reachable: true, atSource: 10, selected: options.since ? 4 : 10 },
        ],
        boards: [
          { id: 'board-1', name: 'Service', tickets: 7 },
          { id: 'board-2', name: 'Monitoring', tickets: 3 },
        ],
        address: '203.0.113.9',
      };
    },
    async pull(connection, options, sink, context) {
      state.pulls += 1;
      state.options.push(options);
      state.credentials.push(String(connection.values.apiKey));
      if (overrides.pull) {
        await overrides.pull(options, sink, context, state);
        return { feeds: [] };
      }
      const stored: PullFeedStored[] = [];
      for (const feed of FEEDS) {
        const writer = await sink.openFeed(feed, 1);
        await writer.write([{ Id: `${feed.feed}-1` }, { Id: `${feed.feed}-2` }]);
        const result = await writer.close();
        stored.push(result);
        await context.onProgress({
          feed: feed.feed, fileName: feed.fileName, atSource: null, selected: null,
          received: result.records, parts: result.parts, state: 'stored',
        });
      }
      return { feeds: stored, address: '203.0.113.9' };
    },
  };
  registerPuller(state.puller);
  return state;
}

const run = async (phase: 'check' | 'pull'): Promise<void> => {
  const { handleMigrationPullJob } = await import('@alga-psa/jobs/handlers/migrationPullHandler');
  await handleMigrationPullJob('runner-job-1', {
    tenantId: TENANT, userId: 'user-1', migrationJobId: JOB, phase,
  });
};

const progress = () => (hoisted.job.pull_progress ? JSON.parse(String(hoisted.job.pull_progress)) : null);

beforeEach(() => {
  hoisted.job = {
    migration_job_id: JOB,
    state: 'connecting',
    owner_user_id: 'user-1',
    source_type: 'mspmanager-odata',
    source_origin: 'pull',
    source_connection_id: CONNECTION,
    pull_options: JSON.stringify({ since: null, excludeBoards: [] }),
    pull_progress: null,
  };
  hoisted.otherJobs.length = 0;
  hoisted.connection = {
    tenant: TENANT,
    connection_id: CONNECTION,
    source_type: 'mspmanager-odata',
    name: 'Northwind',
    summary: JSON.stringify({ baseUrl: 'https://api.example.com/odata' }),
    created_by: 'user-1',
  };
  hoisted.secrets.clear();
  hoisted.secrets.set(`${TENANT}:migration_source_connection_${CONNECTION}`, JSON.stringify({ apiKey: API_KEY }));
  hoisted.updates.length = 0;
  hoisted.scheduled.length = 0;
  hoisted.deferred.length = 0;
  hoisted.uploaded.length = 0;
  hoisted.deletedFiles.length = 0;
  hoisted.documentDeletes.length = 0;
  hoisted.partObjects.length = 0;
  hoisted.onSecretRead = null;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('migration_pull: the check phase', () => {
  it('stops in pull_review with per-feed counts, board choices and the limits', async () => {
    fakePuller();
    await run('check');

    expect(hoisted.job.state).toBe('pull_review');
    const stored = progress();
    expect(stored.phase).toBe('review');
    expect(stored.feeds).toEqual([
      expect.objectContaining({ feed: 'Customers', atSource: 2, selected: 2, received: 0, state: 'pending' }),
      expect.objectContaining({ feed: 'TicketsView', atSource: 10, selected: 10, state: 'pending' }),
    ]);
    expect(stored.boards).toEqual([
      { id: 'board-1', name: 'Service', tickets: 7 },
      { id: 'board-2', name: 'Monitoring', tickets: 3 },
    ]);
    // The address the check came from, so a SQL source's operator knows what to
    // allow, and the limits the selection was compared with.
    expect(stored.addresses).toEqual(['203.0.113.9']);
    expect(stored.limits.breaches).toEqual([]);
    expect(stored.limits.rowsPerEntity).toBeGreaterThan(0);
    // Counting downloads nothing, so no part was stored.
    expect(hoisted.uploaded).toEqual([]);
  });

  it.each(['success', 'failure'])('discards a superseded count on %s before the new worker starts', async outcome => {
    fakePuller({
      check: options => {
        if (!options.excludeRecordTypes?.includes('assets')) {
          expect(progress().attemptId).toEqual(expect.any(String));
          // A recount commits its options and revokes the old attempt together.
          hoisted.job.pull_options = JSON.stringify({ excludeRecordTypes: ['assets'] });
          hoisted.job.pull_progress = JSON.stringify({ phase: 'connecting', feeds: [], attemptId: null });
          if (outcome === 'failure') throw new PullError('source_pull_failed', 'old check failed');
          return { feeds: [] };
        }
        return { feeds: [{ ...FEEDS[0], reachable: true, atSource: 7, selected: 7 }] };
      },
    });
    await run('check');
    expect(hoisted.job.state).toBe('connecting');
    expect(progress().feeds).toEqual([]);
    await run('check');
    expect(hoisted.job.state).toBe('pull_review');
    expect(progress().attemptId).toBeNull();
    expect(progress().feeds[0].selected).toBe(7);
  });

  it('records a breach when a feed holds more than conversion can take', async () => {
    const { pullRowLimits } = await import('@alga-psa/jobs/lib/migrations/pullReview');
    const limits = pullRowLimits();
    fakePuller({
      check: () => ({
        feeds: [
          { feed: 'Customers', fileName: 'Customers.json', reachable: true, atSource: 2, selected: 2 },
          {
            feed: 'TicketsView', fileName: 'TicketsView.json', reachable: true,
            atSource: limits.rowsPerEntity + 1, selected: limits.rowsPerEntity + 1,
          },
        ],
      }),
    });
    await run('check');

    expect(hoisted.job.state).toBe('pull_review');
    expect(progress().limits.breaches).toEqual([
      {
        scope: 'entity',
        feed: 'TicketsView',
        selected: limits.rowsPerEntity + 1,
        limit: limits.rowsPerEntity,
        // The source counted it, so the pull is refused — and the review step
        // is told which option brings the number down.
        basis: 'selected',
        narrowedBy: ['since'],
      },
    ]);
  });

  it('warns rather than refuses when a feed\'s selection is only an upper bound', async () => {
    const { isPullOverLimit, pullRowLimits } = await import('@alga-psa/jobs/lib/migrations/pullReview');
    const limits = pullRowLimits();
    fakePuller({
      // A comment feed under a `since` date follows its tickets, so its own
      // selection cannot be counted first. Refusing on what the source holds
      // in total made such an account impossible to import at any date.
      check: () => ({
        feeds: [
          { feed: 'Customers', fileName: 'Customers.json', reachable: true, atSource: 2, selected: 2 },
          {
            feed: 'TicketsView', fileName: 'TicketsView.json', reachable: true,
            atSource: limits.rowsPerEntity + 1, selected: null,
          },
        ],
      }),
    });
    await run('check');

    expect(hoisted.job.state).toBe('pull_review');
    expect(progress().limits.breaches).toEqual([
      {
        scope: 'entity',
        feed: 'TicketsView',
        selected: limits.rowsPerEntity + 1,
        limit: limits.rowsPerEntity,
        basis: 'atSource',
        narrowedBy: ['since'],
      },
    ]);
    // Which is a warning, not a refusal: the pull may be started.
    expect(isPullOverLimit(progress())).toBe(false);
  });

  it('counts a feed it cannot read as unreadable rather than failing the job', async () => {
    fakePuller({
      check: () => ({
        feeds: [
          { feed: 'Customers', fileName: 'Customers.json', reachable: true, atSource: 2, selected: 2 },
          { feed: 'TicketsView', fileName: 'TicketsView.json', reachable: false, atSource: null, selected: null, message: 'no such feed' },
        ],
        unreadable: ['TicketsView'],
      }),
    });
    await run('check');

    expect(hoisted.job.state).toBe('pull_review');
    expect(progress().unreadable).toEqual(['TicketsView']);
    expect(progress().feeds[1].state).toBe('failed');
  });

  it('fails with its own code when the connection has been removed', async () => {
    fakePuller();
    hoisted.connection = null;
    await run('check');

    expect(hoisted.job.state).toBe('failed');
    expect(hoisted.job.failure_code).toBe('source_connection_removed');
    expect(String(hoisted.job.error)).toMatch(/removed/i);
  });

  it('fails as removed when the record is there but the credential is gone', async () => {
    fakePuller();
    hoisted.secrets.clear();
    await run('check');

    expect(hoisted.job.state).toBe('failed');
    expect(hoisted.job.failure_code).toBe('source_connection_removed');
  });
});

describe('migration_pull: the pulling phase', () => {
  const reviewed = FEEDS.map(({ feed, fileName }) => ({
    feed, fileName, atSource: 2, selected: 2, received: 0, parts: 0, state: 'pending',
  }));
  const partial = [{ ...reviewed[0], received: 2, parts: 1, state: 'stored' }, reviewed[1]];
  beforeEach(() => {
    hoisted.job.state = 'pulling';
    hoisted.job.pull_progress = JSON.stringify({ phase: 'pulling', feeds: reviewed });
  });

  it('recounts instead of copying when the roster changed while queued', async () => {
    hoisted.job.pull_progress = JSON.stringify({
      phase: 'pulling', feeds: [partial[0]], checkpoint: { completedFeeds: ['Customers'] },
    });
    const state = fakePuller();
    await run('pull');
    expect(state.checks).toBe(1);
    expect(state.pulls).toBe(0);
    expect(hoisted.job.state).toBe('pull_review');
    expect(progress().feeds).toHaveLength(2);
    expect(progress().checkpoint).toBeUndefined();
  });

  it('stores the parts as the job\'s sources, then hands it to conversion', async () => {
    const state = fakePuller();
    await run('pull');

    expect(state.pulls).toBe(1);
    // Two feeds, one part each, named for the files the connector reads.
    expect(hoisted.uploaded.map((part) => part.name)).toEqual([
      'Customers.json.part0001', 'TicketsView.json.part0001',
    ]);
    expect(JSON.parse(hoisted.uploaded[0].body).value).toHaveLength(2);

    expect(hoisted.job.state).toBe('uploaded');
    expect(JSON.parse(String(hoisted.job.source_file_ids))).toEqual(['file-1', 'file-2']);
    const stored = progress();
    expect(stored.phase).toBe('stored');
    expect(stored.storedParts).toHaveLength(2);
    expect(stored.checkpoint).toBeNull();
    expect(stored.finishedAt).toEqual(expect.any(String));
    // The same hand-off an upload makes (FR29).
    expect(hoisted.scheduled).toEqual([[
      'migration_prepare',
      expect.objectContaining({ tenantId: TENANT, userId: 'user-1', migrationJobId: JOB }),
    ]]);
  });

  it('resumes from the checkpoint without re-storing a part, and reads the credential again', async () => {
    hoisted.job.pull_progress = JSON.stringify({
      phase: 'pulling',
      feeds: partial,
      checkpoint: { completedFeeds: ['Customers'], feed: 'TicketsView', nextPart: 2, position: '2', records: 2 },
      storedParts: [
        { feed: 'Customers', fileName: 'Customers.json', part: 1, fileId: 'file-earlier', records: 2, bytes: 120 },
      ],
    });
    const state = fakePuller({
      pull: async (_options, sink, context) => {
        const checkpoint = await context.checkpoints.load();
        // The puller is handed the checkpoint the earlier attempt saved.
        expect(checkpoint).toMatchObject({ completedFeeds: ['Customers'], feed: 'TicketsView', nextPart: 2 });
        const writer = await sink.openFeed(FEEDS[1], checkpoint!.nextPart!);
        await writer.write([{ Id: 'TicketsView-3' }]);
        await writer.close();
      },
    });
    await run('pull');

    // Only the resumed part was stored; the earlier one was neither re-stored
    // nor removed, and both are the job's sources.
    expect(hoisted.uploaded.map((part) => part.name)).toEqual(['TicketsView.json.part0002']);
    expect(hoisted.deletedFiles).toEqual([]);
    expect(JSON.parse(String(hoisted.job.source_file_ids))).toEqual(['file-earlier', 'file-1']);
    // The credential came from the provider again on this attempt (FR15).
    expect(state.credentials).toEqual([API_KEY]);
  });

  /**
   * The idle watch aborts the signal a cancel also aborts, so a puller cannot
   * tell the two apart and both shipped ones answer with the cancellation —
   * `source_pull_failed`, "The pull was cancelled" — or with
   * `source_unreachable` if a request was in flight. The operator did not
   * cancel and the source is reachable, so the watch names its own outcome.
   */
  it('fails as stalled when nothing is stored for the idle period', async () => {
    vi.useFakeTimers();
    const { PULL_IDLE_MS } = await import('@alga-psa/jobs/handlers/migrationPullHandler');
    fakePuller({
      pull: async (_options, _sink, context) => {
        // A source that accepted the connection and then went quiet.
        await vi.advanceTimersByTimeAsync(PULL_IDLE_MS + 60_000);
        // What a real puller raises on an aborted signal, cancel or not.
        if (context.signal.aborted) throw new PullError('source_pull_failed', 'The pull was cancelled');
        throw new Error('the idle watch did not fire');
      },
    });
    const pending = run('pull');
    await expect(pending).rejects.toMatchObject({ code: 'source_pull_stalled' });
    vi.useRealTimers();

    expect(hoisted.job.state).toBe('failed');
    expect(hoisted.job.failure_code).toBe('source_pull_stalled');
    expect(String(hoisted.job.error)).not.toMatch(/cancelled/i);
    // Worth resuming from the checkpoint, so the runner is asked to retry.
    expect(progress().retryable).toBe(true);
  });

  it('fails as stalled when a request was still in flight', async () => {
    vi.useFakeTimers();
    const { PULL_IDLE_MS } = await import('@alga-psa/jobs/handlers/migrationPullHandler');
    fakePuller({
      pull: async (_options, _sink, context) => {
        await vi.advanceTimersByTimeAsync(PULL_IDLE_MS + 60_000);
        // The other shape: `undici` aborts the request, and the HTTP client
        // reads that as a source that did not answer in time.
        if (context.signal.aborted) {
          throw new PullError('source_unreachable', 'The source did not answer in time: aborted', { retryable: true });
        }
        throw new Error('the idle watch did not fire');
      },
    });
    await expect(run('pull')).rejects.toMatchObject({ code: 'source_pull_stalled' });
    vi.useRealTimers();

    expect(hoisted.job.failure_code).toBe('source_pull_stalled');
  });

  it('sees a feed through while its first part is still filling', async () => {
    vi.useFakeTimers();
    const { PULL_IDLE_MS } = await import('@alga-psa/jobs/handlers/migrationPullHandler');
    fakePuller({
      pull: async (_options, sink, context) => {
        // The real sink at its real part size, so these pages stay buffered —
        // which is where the largest feed of the largest account spends its
        // first hour. Nothing is stored, and the pull is still working.
        const writer = await sink.openFeed(FEEDS[1], 1);
        const first = await writer.write([{ Id: 'TicketsView-1' }]);
        expect(first.flushedPart).toBeNull();
        for (let page = 0; page < 6; page += 1) {
          // Later pages hold only records the options leave out — an excluded
          // board's comments — so the stored count does not move either. The
          // source is answering all the same, and that is what is watched.
          const result = await writer.write([]);
          await context.onProgress({
            feed: FEEDS[1].feed,
            fileName: FEEDS[1].fileName,
            atSource: null,
            selected: null,
            received: result.storedRecords + result.bufferedRecords,
            parts: 0,
            state: 'pulling',
          });
          await vi.advanceTimersByTimeAsync(PULL_IDLE_MS / 2);
        }
        if (context.signal.aborted) throw new Error('the idle watch stopped a feed that was still arriving');
        await writer.close();
      },
    });
    await run('pull');
    vi.useRealTimers();

    // Three idle periods of pages later the part is stored and the job is on
    // its way to conversion, rather than failed as stalled.
    expect(hoisted.uploaded.map((part) => part.name)).toEqual(['TicketsView.json.part0001']);
    expect(JSON.parse(hoisted.uploaded[0].body).value).toHaveLength(1);
    expect(hoisted.job.state).toBe('uploaded');
    expect(hoisted.job.failure_code).toBeFalsy();
  });

  it('removes the stored parts when the operator cancels, and leaves the job cancelled', async () => {
    fakePuller({
      pull: async (_options, sink) => {
        const writer = await sink.openFeed(FEEDS[0], 1);
        await writer.write([{ Id: 'Customers-1' }]);
        await writer.close();
        // The job page's cancel is a row change; the attempt sees it.
        hoisted.job.state = 'cancelled';
        throw new PullError('source_pull_failed', 'The pull was cancelled');
      },
    });
    await run('pull');

    expect(hoisted.job.state).toBe('cancelled');
    expect(hoisted.job.failure_code).toBeFalsy();
    expect(hoisted.deletedFiles).toEqual(['file-1']);
    // Through the provider and the file store, so nothing announces the
    // deletion of a document that never existed.
    expect(hoisted.documentDeletes).toEqual([]);
    expect(progress().storedParts).toEqual([]);
    expect(hoisted.scheduled).toEqual([]);
  });

  it('removes an earlier attempt\'s parts when a cancel beats this one\'s sink', async () => {
    // The window that leaked: this attempt fails before it has a sink to
    // discard — a credential gone from under it — and the operator cancels in
    // that same moment. The row below stops naming the parts an earlier
    // attempt stored, so if nothing removed them here, nothing could: the row
    // is the only place the sweeps used to look.
    hoisted.job.state = 'pulling';
    hoisted.job.pull_progress = JSON.stringify({
      phase: 'pulling',
      feeds: partial,
      checkpoint: { completedFeeds: ['Customers'], feed: 'TicketsView', nextPart: 2, position: '2', records: 2 },
      storedParts: [
        { feed: 'Customers', fileName: 'Customers.json', part: 1, fileId: 'file-earlier', records: 2, bytes: 120 },
      ],
    });
    // What the file store holds for this job: the metadata is the only thing
    // tying these bytes to it once the row stops naming them.
    hoisted.partObjects.push({
      file_id: 'file-earlier', original_name: 'Customers.json.part0001', is_deleted: false,
    });
    hoisted.onSecretRead = () => {
      hoisted.job.state = 'cancelled';
      hoisted.secrets.clear();
    };
    const state = fakePuller();
    await run('pull');

    // Nothing was pulled, the cancel stands, and the bytes are gone.
    expect(state.pulls).toBe(0);
    expect(hoisted.job.state).toBe('cancelled');
    expect(hoisted.job.failure_code).toBeFalsy();
    expect(hoisted.deletedFiles).toEqual(['file-earlier']);
    expect(hoisted.documentDeletes).toEqual([]);
    expect(progress().storedParts).toEqual([]);
    expect(progress().checkpoint).toBeNull();
  });

  it('takes a retryable failure back and resumes it, as the runner\'s retry does', async () => {
    // What a Temporal retry finds: the attempt before it recorded the failure
    // and then asked the runner for another go.
    hoisted.job.state = 'failed';
    hoisted.job.failure_code = 'source_unreachable';
    hoisted.job.error = 'The source did not answer in time';
    hoisted.job.completed_at = 'then()';
    hoisted.job.pull_progress = JSON.stringify({
      phase: 'failed',
      retryable: true,
      failedFromAddress: '203.0.113.9',
      finishedAt: '2026-12-11T10:00:00.000Z',
      feeds: partial,
      checkpoint: { completedFeeds: ['Customers'], feed: 'TicketsView', nextPart: 2, position: '2', records: 2 },
      storedParts: [
        { feed: 'Customers', fileName: 'Customers.json', part: 1, fileId: 'file-earlier', records: 2, bytes: 120 },
      ],
    });
    const state = fakePuller({
      pull: async (_options, sink, context) => {
        const checkpoint = await context.checkpoints.load();
        expect(checkpoint).toMatchObject({ completedFeeds: ['Customers'], feed: 'TicketsView', nextPart: 2 });
        const writer = await sink.openFeed(FEEDS[1], checkpoint!.nextPart!);
        await writer.write([{ Id: 'TicketsView-3' }]);
        await writer.close();
      },
    });
    await run('pull');

    expect(state.pulls).toBe(1);
    expect(hoisted.job.state).toBe('uploaded');
    expect(hoisted.job.failure_code).toBeNull();
    expect(hoisted.job.completed_at).toBeNull();
    // The marks the failure left are gone, and what it left to resume from was
    // used rather than downloaded again.
    expect(progress().failedFromAddress).toBeNull();
    expect(progress().retryable).toBe(false);
    expect(JSON.parse(String(hoisted.job.source_file_ids))).toEqual(['file-earlier', 'file-1']);
  });

  it('leaves a failure another attempt cannot survive alone', async () => {
    hoisted.job.state = 'failed';
    hoisted.job.failure_code = 'source_auth_failed';
    hoisted.job.pull_progress = JSON.stringify({ phase: 'failed', retryable: false, feeds: [] });
    const state = fakePuller();
    await run('pull');

    // Only the operator's Try again moves a refused credential; a stray
    // delivery must not open a connection with it again.
    expect(state.pulls).toBe(0);
    expect(hoisted.job.state).toBe('failed');
    expect(hoisted.job.failure_code).toBe('source_auth_failed');
  });

  it('clears the checkpoint when a resumed pull is cancelled', async () => {
    hoisted.job.pull_progress = JSON.stringify({
      phase: 'pulling',
      feeds: partial,
      checkpoint: { completedFeeds: ['Customers'], feed: 'TicketsView', nextPart: 2, position: '2', records: 2 },
      storedParts: [
        { feed: 'Customers', fileName: 'Customers.json', part: 1, fileId: 'file-earlier', records: 2, bytes: 120 },
      ],
    });
    fakePuller({
      pull: async (_options, sink, context) => {
        const writer = await sink.openFeed(FEEDS[1], 2);
        await writer.write([{ Id: 'TicketsView-3' }]);
        await writer.close();
        await context.onProgress({
          feed: 'TicketsView', fileName: 'TicketsView.json', atSource: 10, selected: 10,
          received: 3, parts: 2, state: 'pulling',
        });
        hoisted.job.state = 'cancelled';
        throw new PullError('source_pull_failed', 'The pull was cancelled');
      },
    });
    await run('pull');

    expect(hoisted.job.state).toBe('cancelled');
    // Everything stored for this job goes, this attempt's part and the earlier
    // attempt's, so the checkpoint that points past them must go as well: a Try
    // again starts from the check rather than resuming into missing objects.
    expect([...hoisted.deletedFiles].sort()).toEqual(['file-1', 'file-earlier']);
    expect(hoisted.documentDeletes).toEqual([]);
    expect(progress().storedParts).toEqual([]);
    expect(progress().checkpoint).toBeNull();
    // What the operator watched is kept, not the counts this attempt began with.
    expect(progress().feeds).toEqual(expect.arrayContaining([
      expect.objectContaining({ feed: 'TicketsView', received: 3 }),
    ]));
  });

  it('scrubs a source error that echoes the credential before storing it', async () => {
    fakePuller({
      pull: async () => {
        // Exactly the shape of a real refusal: the source quotes what it was given.
        throw new PullError('source_auth_failed', `Login failed for user "reader" with key ${API_KEY}`);
      },
    });
    await run('pull');

    expect(hoisted.job.state).toBe('failed');
    expect(hoisted.job.failure_code).toBe('source_auth_failed');
    expect(String(hoisted.job.error)).not.toContain(API_KEY);
    expect(String(hoisted.job.error)).toContain('[redacted]');
    expect(JSON.stringify(hoisted.job)).not.toContain(API_KEY);
  });

  it('records the address a refused connection came from, so it can be allowed', async () => {
    fakePuller({
      pull: async () => {
        throw new PullError('source_unreachable', 'The source did not answer in time', {
          address: '203.0.113.9', retryable: true,
        });
      },
    });
    // A retryable failure reaches the runner, which is how the pull resumes.
    await expect(run('pull')).rejects.toThrow(/did not answer/);

    expect(hoisted.job.state).toBe('failed');
    expect(hoisted.job.failure_code).toBe('source_unreachable');
    expect(progress().failedFromAddress).toBe('203.0.113.9');
  });

  it('waits when another job of the same tenant is already pulling', async () => {
    const state = fakePuller();
    hoisted.otherJobs.push({
      migration_job_id: 'job-2',
      state: 'pulling',
      source_origin: 'pull',
      // A live attempt: claimed, and stamped by its heartbeat.
      pull_progress: { phase: 'pulling', feeds: [], claimedAt: new Date().toISOString() },
      updated_at: new Date(),
    });
    await run('pull');

    expect(state.pulls).toBe(0);
    expect(hoisted.job.state).toBe('pulling');
    expect(hoisted.deferred).toHaveLength(1);
    expect(hoisted.deferred[0][0]).toBe('migration_pull');
    expect(hoisted.deferred[0][1]).toMatchObject({ migrationJobId: JOB, phase: 'pull' });
  });

  /**
   * Two pulls started close together were both `pulling` before either handler
   * looked, so each deferred on the other for ever and the deferral's own stamp
   * kept the abandoned-pull sweep away: both jobs sat on "Copying records…"
   * with only Cancel to get out. A row that is merely started holds no claim.
   */
  it('runs when another job is only waiting to pull, not claimed', async () => {
    const state = fakePuller();
    hoisted.otherJobs.push({
      migration_job_id: 'job-2',
      state: 'pulling',
      source_origin: 'pull',
      pull_progress: { phase: 'pulling', feeds: [], claimedAt: null },
      updated_at: new Date(),
    });
    await run('pull');

    expect(hoisted.deferred).toEqual([]);
    expect(state.pulls).toBe(1);
    expect(hoisted.job.state).toBe('uploaded');
  });

  it('runs when another pulling job stopped stamping its claim', async () => {
    const state = fakePuller();
    hoisted.otherJobs.push({
      migration_job_id: 'job-2',
      state: 'pulling',
      source_origin: 'pull',
      pull_progress: { phase: 'pulling', feeds: [], claimedAt: new Date(Date.now() - 86_400_000).toISOString() },
      updated_at: new Date(Date.now() - 86_400_000),
    });
    await run('pull');

    expect(hoisted.deferred).toEqual([]);
    expect(state.pulls).toBe(1);
  });

  it('writes the claim marker while it pulls and clears it when it stops', async () => {
    fakePuller();
    await run('pull');

    const claims = hoisted.updates
      .filter((entry) => typeof entry.update.pull_progress === 'string')
      .map((entry) => JSON.parse(String(entry.update.pull_progress)).claimedAt);
    expect(claims.some((claimedAt) => typeof claimedAt === 'string')).toBe(true);
    expect(progress().claimedAt).toBeNull();
  });

  it('does nothing for a delivery whose job has moved on', async () => {
    const state = fakePuller();
    hoisted.job.state = 'cancelled';
    await run('pull');

    expect(state.pulls).toBe(0);
    expect(hoisted.uploaded).toEqual([]);
    expect(hoisted.job.state).toBe('cancelled');
  });
});
