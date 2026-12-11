/**
 * Sweeping the part objects a pull stored (FR14).
 *
 * A pull writes `source_file_ids` only when it succeeds, so a pull that failed
 * part way through holds its parts in `pull_progress.storedParts` alone. The
 * source sweep selected on `source_file_ids` and the abandoned-upload sweep
 * walks upload sessions a pull never opens, so those parts — tens of megabytes
 * a feed — stayed in tenant storage for ever if the operator never came back.
 *
 * These cases pin that the sweep reads both lists, that it clears only the list
 * and not the record the operator reads, and that it still leaves alone a pull
 * a Try again could resume.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const hoisted = vi.hoisted(() => ({
  jobs: [] as Array<Record<string, unknown>>,
  updates: [] as Array<{ jobId: unknown; update: Record<string, unknown> }>,
  deletedPaths: [] as string[],
  softDeleted: [] as Array<[string, string]>,
  files: new Map<string, { file_id: string; storage_path: string }>(),
}));

/**
 * The rows the real query would return, decided here rather than in the stub:
 * the sweep's state lists and its retention window are what the cases below
 * vary, so each test states the rows it expects the query to select.
 */
const selectable = (): Array<Record<string, unknown>> => hoisted.jobs.filter((job) => job.selectable !== false);

vi.mock('@alga-psa/db', () => ({
  runWithTenant: async (_tenant: string, run: () => unknown) => run(),
  tenantDb: () => ({
    table: () => {
      const criteria: Record<string, unknown> = {};
      const builder: Record<string, unknown> = {
        where: (value: unknown) => {
          if (typeof value === 'function') (value as (b: unknown) => void)(builder);
          else if (typeof value === 'object' && value) Object.assign(criteria, value);
          return builder;
        },
        orWhere: (value: unknown) => {
          if (typeof value === 'function') (value as (b: unknown) => void)(builder);
          return builder;
        },
        whereIn: () => builder,
        whereRaw: () => builder,
        orWhereRaw: () => builder,
        select: async () => selectable(),
        update: async (update: Record<string, unknown>) => {
          hoisted.updates.push({ jobId: criteria.migration_job_id, update });
          return 1;
        },
      };
      return builder;
    },
  }),
}));

vi.mock('@alga-psa/storage/models/storage', () => ({
  FileStoreModel: {
    findById: async (_knex: unknown, fileId: string) => hoisted.files.get(fileId) ?? null,
    softDelete: async (_knex: unknown, fileId: string, actor: string) => {
      hoisted.softDeleted.push([fileId, actor]);
      hoisted.files.delete(fileId);
      return { file_id: fileId };
    },
  },
}));

vi.mock('@alga-psa/storage/StorageProviderFactory', () => ({
  StorageProviderFactory: {
    createProvider: async () => ({
      delete: async (path: string) => { hoisted.deletedPaths.push(path); },
    }),
  },
}));

const knex = {
  schema: { hasColumn: async () => true },
  raw: (sql: string) => ({ sql }),
} as never;

function part(fileId: string, feed: string, index: number) {
  hoisted.files.set(fileId, { file_id: fileId, storage_path: `tenant/${fileId}.json` });
  return { feed, fileName: `${feed}.json`, part: index, fileId, records: 100, bytes: 8_388_608 };
}

async function sweep(): Promise<number> {
  const { cleanupMigrationSources } = await import('@/lib/migrations/cleanupAmpStaging');
  return cleanupMigrationSources(knex, 'tenant-1');
}

describe('a pull\'s stored parts', () => {
  beforeEach(() => {
    hoisted.jobs.length = 0;
    hoisted.updates.length = 0;
    hoisted.deletedPaths.length = 0;
    hoisted.softDeleted.length = 0;
    hoisted.files.clear();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('removes the parts of a failed pull that was never retried', async () => {
    hoisted.jobs.push({
      migration_job_id: 'job-1',
      owner_user_id: 'user-1',
      source_file_id: null,
      // Never written: the pull did not get to the hand-off.
      source_file_ids: JSON.stringify([]),
      pull_progress: JSON.stringify({
        phase: 'failed',
        feeds: [],
        storedParts: [part('file-1', 'Customers', 1), part('file-2', 'TicketsView', 1)],
      }),
    });

    expect(await sweep()).toBe(2);
    expect(hoisted.deletedPaths).toEqual(['tenant/file-1.json', 'tenant/file-2.json']);
    expect(hoisted.softDeleted).toEqual([['file-1', 'user-1'], ['file-2', 'user-1']]);
    // The list goes; the feed table, the counts and the options the operator
    // reads stay, so the job page still explains what was copied.
    expect(hoisted.updates[0].jobId).toBe('job-1');
    expect(hoisted.updates[0].update.pull_progress).toMatchObject({ sql: expect.stringContaining('storedParts') });
    const cleared = String((hoisted.updates[0].update.pull_progress as { sql: string }).sql);
    expect(cleared).toContain('jsonb_set');
    // The checkpoint goes in the same update as the parts: a position past part
    // four claims to hold parts one to four, and this sweep has just deleted
    // them, so a Try again on the checkpoint alone would import a fraction of
    // the source and call it done.
    expect(cleared).toContain('checkpoint');
  });

  it('counts a completed pull\'s parts once, whether listed as sources or as parts', async () => {
    hoisted.jobs.push({
      migration_job_id: 'job-2',
      owner_user_id: 'user-1',
      source_file_id: null,
      source_file_ids: JSON.stringify(['file-1']),
      pull_progress: JSON.stringify({ phase: 'stored', feeds: [], storedParts: [part('file-1', 'Customers', 1)] }),
    });

    expect(await sweep()).toBe(1);
    expect(hoisted.deletedPaths).toEqual(['tenant/file-1.json']);
  });

  it('leaves an uploaded job alone and takes nothing from a row with no pull', async () => {
    hoisted.jobs.push({
      migration_job_id: 'job-3',
      owner_user_id: 'user-1',
      source_file_id: 'file-9',
      source_file_ids: JSON.stringify(['file-9']),
      pull_progress: null,
    });
    hoisted.files.set('file-9', { file_id: 'file-9', storage_path: 'tenant/file-9.zip' });

    // The staged package itself is never deleted here.
    expect(await sweep()).toBe(0);
    expect(hoisted.deletedPaths).toEqual([]);
    expect(hoisted.updates[0].update.pull_progress).toBeUndefined();
  });

  it('keeps the list when a part resists deletion, so the next sweep retries it', async () => {
    hoisted.jobs.push({
      migration_job_id: 'job-4',
      owner_user_id: 'user-1',
      source_file_id: null,
      source_file_ids: JSON.stringify([]),
      pull_progress: JSON.stringify({
        phase: 'failed',
        feeds: [],
        storedParts: [part('file-1', 'Customers', 1), { feed: 'Gone', fileName: 'Gone.json', part: 1, fileId: 'file-x' }],
      }),
    });
    hoisted.files.set('file-x', { file_id: 'file-x', storage_path: 'tenant/file-x.json' });
    const { StorageProviderFactory } = await import('@alga-psa/storage/StorageProviderFactory');
    vi.spyOn(StorageProviderFactory, 'createProvider').mockResolvedValue({
      delete: async (path: string) => {
        if (path.includes('file-x')) throw new Error('the object store refused');
        hoisted.deletedPaths.push(path);
      },
    } as never);

    expect(await sweep()).toBe(1);
    expect(hoisted.updates).toEqual([]);
  });
});
