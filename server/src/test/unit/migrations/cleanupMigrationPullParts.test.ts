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
 *
 * And that it reaches the rows that name nothing at all. A cancel that landed
 * before the attempt had a sink, and a Try again that dropped a resume it could
 * not trust, both leave objects behind a row that no longer mentions them; the
 * backstop finds those through the file store's own metadata, once the row has
 * been stale for the whole retention window — which is also what keeps that
 * read off every pull on a sweep that runs every five minutes.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const hoisted = vi.hoisted(() => ({
  jobs: [] as Array<Record<string, unknown>>,
  updates: [] as Array<{ jobId: unknown; update: Record<string, unknown> }>,
  deletedPaths: [] as string[],
  softDeleted: [] as Array<[string, string]>,
  files: new Map<string, { file_id: string; storage_path: string }>(),
  /**
   * One record per bracketed group of the selection, so what the query asked
   * for can be pinned — and, because a group is a group, so can which raw
   * predicate was paired with which bound.
   */
  groups: [] as Array<{ predicates: string[]; states: string[][]; bounds: Array<[string, string]> }>,
  /** Objects the file store ties to the job, whatever the row names. */
  recorded: [] as Array<{ fileId: string }>,
}));

/**
 * The rows the real query would return, decided here rather than in the stub:
 * the sweep's state lists and its retention window are what the cases below
 * vary, so each test states the rows it expects the query to select.
 */
const selectable = (): Array<Record<string, unknown>> => hoisted.jobs.filter((job) => job.selectable !== false);

vi.mock('@alga-psa/db', () => {
  type Group = { predicates: string[]; states: string[][]; bounds: Array<[string, string]> };
  const openGroup = (): Group => {
    const group: Group = { predicates: [], states: [], bounds: [] };
    hoisted.groups.push(group);
    return group;
  };
  const build = (group: Group, criteria: Record<string, unknown>): Record<string, unknown> => {
    const nested = (value: unknown) => (value as (b: unknown) => void)(build(openGroup(), criteria));
    const builder: Record<string, unknown> = {
      where: (value: unknown, operator?: string) => {
        if (typeof value === 'function') nested(value);
        else if (typeof value === 'string') group.bounds.push([value, String(operator)]);
        else if (typeof value === 'object' && value) Object.assign(criteria, value);
        return builder;
      },
      orWhere: (value: unknown) => {
        if (typeof value === 'function') nested(value);
        return builder;
      },
      whereIn: (_column: unknown, states: string[]) => {
        group.states.push(states);
        return builder;
      },
      whereNull: () => builder,
      whereNotNull: (column: string) => {
        group.bounds.push([column, 'is not null']);
        return builder;
      },
      whereRaw: (sql: string) => {
        group.predicates.push(sql);
        return builder;
      },
      orWhereRaw: (sql: string) => {
        group.predicates.push(sql);
        return builder;
      },
      select: async () => selectable(),
      update: async (update: Record<string, unknown>) => {
        hoisted.updates.push({ jobId: criteria.migration_job_id, update });
        return 1;
      },
    };
    return builder;
  };
  return {
    runWithTenant: async (_tenant: string, run: () => unknown) => run(),
    tenantDb: () => ({ table: () => build(openGroup(), {}) }),
  };
});

/**
 * The file-store metadata that ties a part object to its job. Real deletion is
 * left alone — these cases check what the sweep deletes, not how — but the
 * listing is stubbed, because an object a row no longer names is reachable
 * through nothing else.
 */
vi.mock('@alga-psa/jobs/lib/migrations/migrationSourceObjects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/jobs/lib/migrations/migrationSourceObjects')>()),
  listMigrationPullPartObjects: async () => hoisted.recorded,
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
    hoisted.groups.length = 0;
    hoisted.recorded.length = 0;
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

    // The staged package itself is never deleted here — and with nothing
    // deleted the row is not rewritten either: its list is still true.
    expect(await sweep()).toBe(0);
    expect(hoisted.deletedPaths).toEqual([]);
    expect(hoisted.updates).toEqual([]);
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

  it('finds the objects a cancelled pull stopped naming', async () => {
    // The window this closes: an attempt died before it had a sink, the
    // operator cancelled in that moment, and the row was rewritten with an
    // empty part list — over the parts an earlier attempt had stored. The row
    // names nothing; the file store still ties the objects to the job.
    hoisted.recorded.push({ fileId: 'file-7' });
    hoisted.files.set('file-7', { file_id: 'file-7', storage_path: 'tenant/file-7.json' });
    hoisted.jobs.push({
      migration_job_id: 'job-5',
      owner_user_id: 'user-1',
      source_file_id: null,
      source_file_ids: JSON.stringify([]),
      pull_progress: JSON.stringify({ phase: 'failed', feeds: [], storedParts: [] }),
    });

    expect(await sweep()).toBe(1);
    expect(hoisted.deletedPaths).toEqual(['tenant/file-7.json']);
    // Which is only possible because the selection no longer needs a list: a
    // row that pulled and names nothing is looked at too, and the metadata
    // says what is there. Paired with the retention window in its own group,
    // which is what keeps the storage read off every pull on every sweep —
    // this one runs every five minutes.
    const stale = hoisted.groups.find((group) =>
      group.predicates.some((sql) => /pull_progress is not null/.test(sql)));
    expect(stale).toBeDefined();
    expect(stale?.bounds).toEqual([['updated_at', '<=']]);
  });

  it('sweeps a pull abandoned at its review step, and never a running one', async () => {
    hoisted.jobs.push({
      migration_job_id: 'job-6',
      owner_user_id: 'user-1',
      source_file_id: null,
      source_file_ids: JSON.stringify([]),
      pull_progress: JSON.stringify({ phase: 'review', feeds: [], storedParts: [part('file-8', 'Customers', 1)] }),
    });

    expect(await sweep()).toBe(1);
    // A review is where a Try again that could not resume leaves its parts, so
    // the state is swept — but on the retention window, like a failure, and
    // never while an attempt is connecting or copying.
    const expired = hoisted.groups.find((group) =>
      group.states.some((states) => states.includes('failed')));
    expect(expired).toBeDefined();
    expect(expired?.states.flat()).toContain('pull_review');
    expect(expired?.bounds).toEqual([['updated_at', '<=']]);
    for (const group of hoisted.groups) {
      for (const states of group.states) {
        expect(states).not.toContain('pulling');
        expect(states).not.toContain('connecting');
      }
    }
  });
});

/**
 * The archive a refused whole-tenant handoff holds.
 *
 * An AMP upload of an entire Alga tenant is not imported into the receiving
 * tenant: it is refused with `transfer_handoff` and handed to an authorized
 * installation, which reads an operator-supplied package rather than this row.
 * So nothing can ever use those bytes again, and they are somebody's whole book
 * of business — the sweep that keeps every other source honest has to take the
 * package too, and the row has to stop naming it, because the audited download
 * route decides what it serves from exactly that column.
 */
describe('a refused whole-tenant handoff', () => {
  beforeEach(() => {
    hoisted.jobs.length = 0;
    hoisted.updates.length = 0;
    hoisted.deletedPaths.length = 0;
    hoisted.softDeleted.length = 0;
    hoisted.files.clear();
    hoisted.groups.length = 0;
    hoisted.recorded.length = 0;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('removes the handoff archive and stops naming it', async () => {
    hoisted.jobs.push({
      migration_job_id: 'job-h1',
      owner_user_id: 'user-1',
      failure_code: 'transfer_handoff',
      source_file_id: 'file-amp',
      // The upload parts were swept long ago; the archive alone is left.
      source_file_ids: JSON.stringify([]),
      pull_progress: null,
    });
    hoisted.files.set('file-amp', { file_id: 'file-amp', storage_path: 'tenant/file-amp.amp' });

    expect(await sweep()).toBe(1);
    expect(hoisted.deletedPaths).toEqual(['tenant/file-amp.amp']);
    expect(hoisted.updates[0]).toMatchObject({ jobId: 'job-h1', update: { source_file_id: null } });
    // Reached by the package alone, which is the only thing the row still has.
    const handoff = hoisted.groups.find((group) =>
      group.bounds.some(([column, value]) => column === 'failure_code' && value === 'transfer_handoff'));
    expect(handoff).toBeDefined();
  });

  it('removes the archive of a full tenant import only after its window, and never under one that runs', async () => {
    const month = 31 * 24 * 60 * 60 * 1000;
    const archive = (id: string, state: string, age: number) => {
      hoisted.jobs.push({ migration_job_id: id, owner_user_id: 'user-1', failure_code: null, source_type: 'amp', entity_type: 'workspaces',
        state, updated_at: new Date(Date.now() - age), source_file_id: `file-${id}`, source_file_ids: JSON.stringify([`file-${id}`]), pull_progress: null });
      hoisted.files.set(`file-${id}`, { file_id: `file-${id}`, storage_path: `tenant/${id}.amp` });
    };
    archive('reviewed', 'transfer_review', 1000);
    archive('abandoned', 'transfer_review', month);
    archive('finished', 'completed', month);
    archive('running', 'applying', month);
    expect(await sweep()).toBe(2);
    expect(hoisted.deletedPaths.sort()).toEqual(['tenant/abandoned.amp', 'tenant/finished.amp']);
    expect(hoisted.updates.every(({ update }) => update.source_file_id === null)).toBe(true);
  });

  it('still keeps the package of an ordinary failed import', async () => {
    hoisted.jobs.push({
      migration_job_id: 'job-h2',
      owner_user_id: 'user-1',
      failure_code: 'apply_failed',
      source_file_id: 'file-pkg',
      source_file_ids: JSON.stringify(['file-pkg']),
      pull_progress: null,
    });
    hoisted.files.set('file-pkg', { file_id: 'file-pkg', storage_path: 'tenant/file-pkg.amp' });

    // A retry inside the window restages that package, so it stays.
    expect(await sweep()).toBe(0);
    expect(hoisted.deletedPaths).toEqual([]);
    expect(hoisted.updates).toEqual([]);
  });
});
