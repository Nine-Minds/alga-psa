/**
 * The pull's crash boundaries, against a real database and real object storage.
 *
 * Every other suite for `migration_pull` stubs `@alga-psa/db` wholesale, which
 * is exactly why three rounds of green tests missed a pull that lost the parts
 * it had stored: a stub answers whatever the handler asks and remembers nothing
 * between writes, so "the row said it held parts one to four and named none of
 * them" is not a state a stub can be in. Here the rows are rows — a migrated
 * PostgreSQL database — and the parts are files, written and read through the
 * real `StorageService` and the real local provider.
 *
 * What is simulated, and only this: the source (a deterministic fake puller,
 * injected by replacing `requirePuller`), the job runner (a recorder), and the
 * process dying. A kill is modelled by snapshotting the job row at the instant
 * of the boundary and restoring it after the attempt unwinds, which is exactly
 * what a `SIGKILL` leaves behind: the last durable write, no failure recorded,
 * the row still `pulling`.
 *
 * The invariant under test: at every moment the row says "feed X is complete /
 * resume feed Y at part N" if and only if it also names every part object
 * needed for that. Four boundaries, one per durable step, plus the races and
 * sweeps around them.
 *
 * Run (see the integration-testing skill for the cloned-DB recipe):
 *   cd server && REQUIRE_DB=1 TEST_DB_NAME=<clone> DB_HOST=127.0.0.1 \
 *     DB_PORT=5432 DB_USER_ADMIN=postgres DB_PASSWORD_ADMIN=<pw> \
 *     DB_USER_SERVER=postgres DB_PASSWORD_SERVER=<pw> \
 *     npx vitest run --config vitest.workspace-db.config.ts \
 *     src/test/unit/migrations/migrationPullCrashResume.db.test.ts
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import type {
  PullCheckResult,
  PullFeedDescriptor,
  PullFeedStored,
  PullResult,
  MigrationPuller,
} from '@alga-psa/migration-sources';

const hoisted = vi.hoisted(() => {
  const { mkdtempSync: makeDir } = require('node:fs') as typeof import('node:fs');
  const { tmpdir: temp } = require('node:os') as typeof import('node:os');
  const { join: joinPath } = require('node:path') as typeof import('node:path');
  // Before any import: the storage config and the secret provider are both
  // singletons built on first use, so their roots have to be set now.
  const storageRoot = makeDir(joinPath(temp(), 'amp-pull-objects-'));
  const secretsRoot = makeDir(joinPath(temp(), 'amp-pull-secrets-'));
  process.env.STORAGE_DEFAULT_PROVIDER = 'local';
  process.env.STORAGE_LOCAL_BASE_PATH = storageRoot;
  process.env.SECRET_READ_CHAIN = 'filesystem';
  process.env.SECRET_WRITE_PROVIDER = 'filesystem';
  process.env.SECRET_FS_BASE_PATH = secretsRoot;
  return {
    storageRoot,
    secretsRoot,
    db: undefined as Knex | undefined,
    puller: null as MigrationPuller | null,
    scheduled: [] as Array<{ name: string; data: Record<string, unknown> }>,
    /** Every workflow event storage published; a part must cause none. */
    events: [] as string[],
  };
});

// Real `tenantDb`, real `runWithTenant`, real registry scope checks — only the
// connection factories are pointed at the suite's database, so the handler and
// the storage service share one pool with the test's own assertions.
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getConnection: async () => hoisted.db!,
  createTenantKnex: async (tenant?: string) => ({ knex: hoisted.db!, tenant: tenant ?? null }),
  getAdminConnection: async () => hoisted.db!,
}));

// The source. Everything below it — sink, storage, rows, checkpoints — is real.
vi.mock('@alga-psa/migration-sources', async (original) => {
  const actual = await original<typeof import('@alga-psa/migration-sources')>();
  return { ...actual, requirePuller: () => hoisted.puller! };
});

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async (event: { eventType?: string }) => {
    hoisted.events.push(String(event?.eventType));
  }),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn(async () => undefined) }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({
  getJobRunner: vi.fn(async () => runnerRecorder()),
}));

function runnerRecorder() {
  return {
    scheduleJob: vi.fn(async (name: string, data: Record<string, unknown>) => {
      hoisted.scheduled.push({ name, data });
      return { jobId: randomUUID() };
    }),
    scheduleJobAt: vi.fn(async (name: string, data: Record<string, unknown>) => {
      hoisted.scheduled.push({ name, data });
      return { jobId: randomUUID() };
    }),
  };
}

import { runWithTenant } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { registerJobRunnerAccessor } from '@alga-psa/jobs/runner';
import { handleMigrationPullJob } from '@alga-psa/jobs/handlers/migrationPullHandler';
import { writePullConnectionSecrets } from '@alga-psa/jobs/lib/migrations/pullConnections';
import { groupPullParts, assemblePullFeed } from '@alga-psa/jobs/lib/migrations/pullPartAssembly';
import { pullResumeIsIntact } from '@alga-psa/jobs/lib/migrations/pullPartLedger';
import { StorageService } from '@alga-psa/storage/StorageService';
import { cleanupMigrationSources } from '@/lib/migrations/cleanupAmpStaging';
import { retryPull } from '@/lib/migrations/pullJobControl';

/** Two feeds, one of each format, so the CSV header rule is exercised too. */
const FEEDS: PullFeedDescriptor[] = [
  { feed: 'Customers', fileName: 'Customers.json', format: 'odata-json' },
  {
    feed: 'TicketsView',
    fileName: 'TicketsView.csv',
    format: 'csv',
    columns: ['TicketId', 'Summary'],
  },
];

/** Three parts per feed; the batch of each part is fixed, so two attempts agree. */
const BATCHES: Record<string, Record<string, unknown>[][]> = {
  Customers: [
    [{ CustomerId: 'c1', Name: 'Alice & Co' }, { CustomerId: 'c2', Name: 'Bravo, Ltd' }],
    [{ CustomerId: 'c3', Name: 'Caterpillar' }],
    [{ CustomerId: 'c4', Name: 'Dormouse' }, { CustomerId: 'c5', Name: 'Emerald "City"' }],
  ],
  TicketsView: [
    [{ TicketId: 't1', Summary: 'A line, quoted' }, { TicketId: 't2', Summary: 'Plain' }],
    [{ TicketId: 't3', Summary: 'TicketId' }],
    [{ TicketId: 't4', Summary: 'Last' }],
  ],
};

const RECORDS_PER_FEED = Object.fromEntries(
  Object.entries(BATCHES).map(([feed, batches]) => [feed, batches.reduce((total, batch) => total + batch.length, 0)]),
);

type Boundary = 'after-store' | 'after-record' | 'between-feeds' | 'before-handoff';

interface KillAt {
  boundary: Boundary;
  feed?: string;
  part?: number;
}

class Killed extends Error {}

/**
 * The fake source.
 *
 * It opens one writer per part rather than relying on the sink's size bound, so
 * a part boundary falls where the test wants it with records small enough to
 * keep the suite quick; everything the invariant depends on — a part object is
 * stored, recorded, then checkpointed — happens in the same order as in the
 * shipped pullers.
 */
function fakePuller(kill: KillAt | null, onKill?: () => Promise<void>): MigrationPuller {
  const check = async (): Promise<PullCheckResult> => ({
    feeds: FEEDS.map((feed) => ({
      feed: feed.feed,
      fileName: feed.fileName,
      reachable: true,
      atSource: RECORDS_PER_FEED[feed.feed],
      selected: RECORDS_PER_FEED[feed.feed],
    })),
  });

  return {
    sourceType: 'mspmanager-odata',
    fields: [{ name: 'apiKey', kind: 'secret', labelKey: 'x', secret: true, required: true }],
    options: { since: true, excludeBoards: false },
    feeds: FEEDS,
    check,
    async pull(_connection, _options, sink, context): Promise<PullResult> {
      const checkpoint = (await context.checkpoints.load()) ?? { completedFeeds: [] };
      const completed = new Set(checkpoint.completedFeeds);
      const stored: PullFeedStored[] = [];
      const reached = async (boundary: Boundary, feed?: string, part?: number): Promise<void> => {
        if (!kill || kill.boundary !== boundary) return;
        if (kill.feed !== undefined && kill.feed !== feed) return;
        if (kill.part !== undefined && kill.part !== part) return;
        if (onKill) await onKill();
        throw new Killed(`killed ${boundary}`);
      };

      for (const feed of FEEDS) {
        if (completed.has(feed.feed)) continue;
        const batches = BATCHES[feed.feed];
        const resuming = checkpoint.feed === feed.feed;
        let part = resuming ? (checkpoint.nextPart ?? 1) : 1;
        let records = resuming ? (checkpoint.records ?? 0) : 0;
        let parts = part - 1;

        for (let index = parts; index < batches.length; index += 1) {
          const writer = await sink.openFeed(feed, part);
          await writer.write(batches[index]);
          const flushed = await writer.close();
          records += flushed.records;
          parts += 1;
          // The object is in storage and the sink has recorded it; nothing has
          // reached the row yet.
          await reached('after-store', feed.feed, part);
          await context.checkpoints.save({
            completedFeeds: [...completed],
            feed: feed.feed,
            nextPart: part + 1,
            position: String(parts),
            records,
          });
          await context.onProgress({
            feed: feed.feed,
            fileName: feed.fileName,
            atSource: RECORDS_PER_FEED[feed.feed],
            selected: RECORDS_PER_FEED[feed.feed],
            received: records,
            parts,
            state: 'pulling',
          });
          // The row now names the part and the position past it.
          await reached('after-record', feed.feed, part);
          part += 1;
        }

        stored.push({ feed: feed.feed, fileName: feed.fileName, parts, records, bytes: 0 });
        completed.add(feed.feed);
        await context.checkpoints.save({ completedFeeds: [...completed] });
        await context.onProgress({
          feed: feed.feed,
          fileName: feed.fileName,
          atSource: RECORDS_PER_FEED[feed.feed],
          selected: RECORDS_PER_FEED[feed.feed],
          received: records,
          parts,
          state: 'stored',
        });
        await reached('between-feeds', feed.feed, parts);
      }

      // Everything is copied and recorded; the hand-off has not happened.
      await reached('before-handoff');
      return { feeds: stored };
    },
  } as unknown as MigrationPuller;
}

const TENANT = randomUUID();
const USER = randomUUID();
let connectionId: string;
let db: Knex;

const jobRow = async (jobId: string): Promise<Record<string, unknown>> => {
  const row = await db('migration_jobs').where({ tenant: TENANT, migration_job_id: jobId }).first();
  if (!row) throw new Error(`job ${jobId} vanished`);
  return row as Record<string, unknown>;
};

const progressOf = async (jobId: string): Promise<Record<string, any>> => {
  const row = await jobRow(jobId);
  const raw = row.pull_progress;
  return (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, any>;
};

const sourceFileIds = async (jobId: string): Promise<string[]> => {
  const row = await jobRow(jobId);
  const raw = row.source_file_ids;
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return Array.isArray(parsed) ? parsed.map(String) : [];
};

/** Create a job ready for the pulling phase, as `startPull` leaves one. */
async function pullingJob(): Promise<string> {
  const jobId = randomUUID();
  await db('migration_jobs').insert({
    tenant: TENANT,
    migration_job_id: jobId,
    owner_user_id: USER,
    source_file_name: 'mspmanager-pull',
    source_type: 'mspmanager-odata',
    source_origin: 'pull',
    source_connection_id: connectionId,
    state: 'pulling',
    pull_options: JSON.stringify({ since: null, excludeBoards: [] }),
    pull_progress: JSON.stringify({
      phase: 'pulling',
      feeds: FEEDS.map((feed) => ({
        feed: feed.feed,
        fileName: feed.fileName,
        atSource: RECORDS_PER_FEED[feed.feed],
        selected: RECORDS_PER_FEED[feed.feed],
        received: 0,
        parts: 0,
        state: 'pending',
      })),
      claimedAt: null,
      startedAt: new Date().toISOString(),
    }),
    source_file_ids: JSON.stringify([]),
  });
  return jobId;
}

const attempt = async (jobId: string): Promise<void> => {
  await handleMigrationPullJob(randomUUID(), {
    tenantId: TENANT,
    userId: USER,
    migrationJobId: jobId,
    phase: 'pull',
  });
};

/**
 * Run an attempt that dies at `boundary`, leaving the row exactly as the last
 * durable write left it: no failure, still `pulling`, still claimed.
 */
async function killedAttempt(jobId: string, kill: KillAt): Promise<Record<string, unknown>> {
  let snapshot: Record<string, unknown> | null = null;
  hoisted.puller = fakePuller(kill, async () => { snapshot = await jobRow(jobId); });
  await attempt(jobId);
  if (!snapshot) throw new Error(`the attempt never reached ${kill.boundary}`);
  const frozen = snapshot as Record<string, unknown>;
  await db('migration_jobs').where({ tenant: TENANT, migration_job_id: jobId }).update({
    state: frozen.state,
    failure_code: frozen.failure_code ?? null,
    error: frozen.error ?? null,
    completed_at: frozen.completed_at ?? null,
    pull_progress: frozen.pull_progress === null || frozen.pull_progress === undefined
      ? null
      : JSON.stringify(typeof frozen.pull_progress === 'string' ? JSON.parse(frozen.pull_progress) : frozen.pull_progress),
    source_file_ids: typeof frozen.source_file_ids === 'string'
      ? frozen.source_file_ids
      : JSON.stringify(frozen.source_file_ids ?? []),
  });
  return frozen;
}

/** Every part object storage holds for this job, recorded or not. */
async function storedObjects(jobId: string): Promise<Array<{ fileId: string; name: string; deleted: boolean }>> {
  const rows = await db('external_files')
    .where({ tenant: TENANT })
    .whereRaw(`metadata ->> 'migrationJobId' = ?`, [jobId])
    .select('file_id', 'original_name', 'is_deleted');
  return rows.map((row: { file_id: string; original_name: string; is_deleted: boolean }) => ({
    fileId: row.file_id,
    name: row.original_name,
    deleted: Boolean(row.is_deleted),
  }));
}

/** The feed files a conversion would read, assembled from the job's parts. */
async function assembledFeeds(jobId: string): Promise<Record<string, string>> {
  const ids = await sourceFileIds(jobId);
  const named = await db('external_files')
    .where({ tenant: TENANT, is_deleted: false })
    .whereIn('file_id', ids)
    .select('file_id', 'original_name');
  const byId = new Map(named.map((row: { file_id: string; original_name: string }) => [row.file_id, row.original_name]));
  const directory = await mkdtemp(join(tmpdir(), 'amp-pull-assembled-'));
  try {
    const grouped = groupPullParts(ids.map((fileId) => ({
      name: String(byId.get(fileId) ?? fileId),
      open: async () => new StorageService().getFileReadStream(fileId),
    })));
    const assembled: Record<string, string> = {};
    // The file store resolves its tenant from the ambient context, as every
    // storage reader does; `migration_prepare` provides it the same way.
    await runWithTenant(TENANT, async () => {
      for (const [feedFile, parts] of grouped) {
        const written = await assemblePullFeed(feedFile, parts, directory);
        assembled[written.name] = await readFile(written.path, 'utf8');
      }
    });
    return assembled;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

let baseline: Record<string, string>;

beforeAll(async () => {
  db = await createTestDbConnection({ recreate: false });
  hoisted.db = db;
  registerJobRunnerAccessor(async () => runnerRecorder() as never);
  await db('tenants').insert({ tenant: TENANT, client_name: 'Pull crash fixture', email: `${TENANT}@example.test` });
  await db('users').insert({
    tenant: TENANT, user_id: USER, username: `pull-${USER}`, email: `${USER}@example.test`,
    hashed_password: 'x', user_type: 'internal',
  });
  connectionId = randomUUID();
  await db('migration_source_connections').insert({
    tenant: TENANT,
    connection_id: connectionId,
    source_type: 'mspmanager-odata',
    name: 'Fixture account',
    summary: JSON.stringify({}),
    created_by: USER,
  });
  await writePullConnectionSecrets(TENANT, connectionId, { apiKey: 'fixture-key' });

  // The copy an uninterrupted pull produces; every resumed one must equal it.
  const clean = await pullingJob();
  hoisted.puller = fakePuller(null);
  await attempt(clean);
  expect((await jobRow(clean)).state).toBe('uploaded');
  baseline = await assembledFeeds(clean);
  expect(Object.keys(baseline).sort()).toEqual(['Customers.json', 'TicketsView.csv']);
}, 180_000);

afterAll(async () => {
  if (db) {
    // The fixture tenant and everything hanging off it; nothing else is touched.
    await db('migration_jobs').where({ tenant: TENANT }).delete().catch(() => undefined);
    await db('external_files').where({ tenant: TENANT }).delete().catch(() => undefined);
    await db('migration_source_connections').where({ tenant: TENANT }).delete().catch(() => undefined);
    await db('users').where({ tenant: TENANT }).delete().catch(() => undefined);
    await db('tenants').where({ tenant: TENANT }).delete().catch(() => undefined);
    await db.destroy();
  }
  await rm(hoisted.storageRoot, { recursive: true, force: true }).catch(() => undefined);
  await rm(hoisted.secretsRoot, { recursive: true, force: true }).catch(() => undefined);
});

beforeEach(() => {
  hoisted.scheduled.length = 0;
  hoisted.events.length = 0;
});

/** What a finished pull must look like, however many attempts it took. */
async function expectCompleteCopy(jobId: string): Promise<void> {
  const row = await jobRow(jobId);
  expect(row.state).toBe('uploaded');
  const progress = await progressOf(jobId);
  const ids = await sourceFileIds(jobId);
  const parts = progress.storedParts as Array<{ fileName: string; part: number; fileId: string }>;

  // Every part of every feed, named by the row and present in storage.
  const expected = Object.values(BATCHES).reduce((total, batches) => total + batches.length, 0);
  expect(parts).toHaveLength(expected);
  expect(ids.sort()).toEqual(parts.map((part) => part.fileId).sort());
  const live = (await storedObjects(jobId)).filter((object) => !object.deleted);
  expect(live.map((object) => object.fileId).sort()).toEqual(ids.sort());
  // No orphan: everything storage holds for this job is something the row names.
  expect(live).toHaveLength(expected);

  // And the bytes a conversion reads are the bytes an uninterrupted pull wrote.
  expect(await assembledFeeds(jobId)).toEqual(baseline);
  // One header in the CSV, whatever the resume did to its part series.
  const csv = baseline['TicketsView.csv'].split('\n').filter((line) => line === 'TicketId,Summary');
  expect(csv).toHaveLength(1);
  expect(hoisted.scheduled.filter((job) => job.name === 'migration_prepare')).toHaveLength(1);
}

describe('migration_pull resumes a killed pull without losing a part', () => {
  it.each<[Boundary, KillAt]>([
    ['after-store', { boundary: 'after-store', feed: 'Customers', part: 2 }],
    ['after-record', { boundary: 'after-record', feed: 'Customers', part: 2 }],
    ['between-feeds', { boundary: 'between-feeds', feed: 'Customers' }],
    ['before-handoff', { boundary: 'before-handoff' }],
  ])('killed %s, the second attempt hands over the whole copy', async (_name, kill) => {
    const jobId = await pullingJob();
    await killedAttempt(jobId, kill);

    // The row as the kill left it: still pulling, no failure recorded, and
    // whatever it claims it can name.
    const killedRow = await jobRow(jobId);
    expect(killedRow.state).toBe('pulling');
    expect(killedRow.failure_code).toBeFalsy();
    const killedProgress = await progressOf(jobId);
    if (killedProgress.checkpoint) expect(pullResumeIsIntact(killedProgress as never)).toBe(true);

    hoisted.scheduled.length = 0;
    hoisted.puller = fakePuller(null);
    await attempt(jobId);

    await expectCompleteCopy(jobId);
  }, 120_000);

  it('keeps the recorded parts when a resumed attempt fails before the sink opens', async () => {
    const jobId = await pullingJob();
    await killedAttempt(jobId, { boundary: 'after-record', feed: 'Customers', part: 2 });
    const beforeFailure = await progressOf(jobId);
    expect(beforeFailure.storedParts).toHaveLength(2);

    // An attempt that never reaches a feed: a removed connection, a refused
    // address. It used to write its empty series over the row's full one.
    const { PullError } = await import('@alga-psa/migration-sources');
    hoisted.puller = {
      ...fakePuller(null),
      pull: async () => {
        throw new PullError('source_unreachable', 'The source did not answer', { retryable: true });
      },
    } as unknown as MigrationPuller;
    await expect(attempt(jobId)).rejects.toThrow(/did not answer/);

    const afterFailure = await progressOf(jobId);
    expect(afterFailure.storedParts).toEqual(beforeFailure.storedParts);
    expect(afterFailure.checkpoint).toEqual(beforeFailure.checkpoint);
    expect((await jobRow(jobId)).state).toBe('failed');

    // And the resume still works, which is the point of keeping them.
    hoisted.scheduled.length = 0;
    hoisted.puller = fakePuller(null);
    await attempt(jobId);
    await expectCompleteCopy(jobId);
  }, 120_000);

  it('ignores a stale attempt that wakes up after a newer one took the row', async () => {
    const jobId = await pullingJob();
    // The stale attempt stops at a part boundary, during which a second attempt
    // claims the row and finishes the pull. The first then tries to carry on.
    hoisted.puller = fakePuller(
      { boundary: 'after-store', feed: 'Customers', part: 2 },
      async () => {
        const stale = hoisted.puller;
        hoisted.puller = fakePuller(null);
        await attempt(jobId);
        hoisted.puller = stale;
      },
    );
    await attempt(jobId).catch(() => undefined);

    // The newer attempt's hand-off stands: its file list, its state.
    await expectCompleteCopy(jobId);
    const progress = await progressOf(jobId);
    expect(progress.phase).toBe('stored');
    expect(progress.attemptId ?? null).toBeNull();
  }, 120_000);
});

describe('migration_pull removes its own bytes quietly', () => {
  it('publishes no document event when a cancelled pull discards its parts', async () => {
    const jobId = await pullingJob();
    hoisted.puller = fakePuller(
      { boundary: 'after-record', feed: 'Customers', part: 2 },
      async () => {
        // The job page's cancel is a row change; the attempt sees it.
        await db('migration_jobs').where({ tenant: TENANT, migration_job_id: jobId }).update({ state: 'cancelled' });
      },
    );
    await attempt(jobId).catch(() => undefined);

    expect((await jobRow(jobId)).state).toBe('cancelled');
    const progress = await progressOf(jobId);
    expect(progress.storedParts).toEqual([]);
    expect(progress.checkpoint).toBeNull();
    const objects = await storedObjects(jobId);
    expect(objects.length).toBeGreaterThan(0);
    expect(objects.every((object) => object.deleted)).toBe(true);
    expect(hoisted.events.filter((event) => event.startsWith('DOCUMENT'))).toEqual([]);
  }, 120_000);

  it('sweeps a failed pull quietly, and its Try again starts from the check', async () => {
    const jobId = await pullingJob();
    await killedAttempt(jobId, { boundary: 'after-record', feed: 'Customers', part: 2 });
    const stored = (await progressOf(jobId)).storedParts as Array<{ fileId: string }>;
    expect(stored.length).toBeGreaterThan(0);

    // A pull that failed and was never retried, past its retention window.
    await db('migration_jobs').where({ tenant: TENANT, migration_job_id: jobId }).update({
      state: 'failed',
      updated_at: new Date('2020-01-01T00:00:00.000Z'),
    });
    const removed = await cleanupMigrationSources(db, TENANT);
    expect(removed).toBeGreaterThanOrEqual(stored.length);
    expect((await storedObjects(jobId)).every((object) => object.deleted)).toBe(true);
    expect(hoisted.events.filter((event) => event.startsWith('DOCUMENT'))).toEqual([]);

    const swept = await progressOf(jobId);
    expect(swept.storedParts).toEqual([]);
    // The claim to a position goes with the parts it depended on.
    expect(swept.checkpoint).toBeNull();
    expect(pullResumeIsIntact(swept as never)).toBe(false);

    hoisted.scheduled.length = 0;
    const result = await retryPull(db, TENANT, USER, jobId);
    expect(result.state).toBe('connecting');
    expect(hoisted.scheduled.at(-1)?.data).toMatchObject({ phase: 'check' });
  }, 120_000);
});
