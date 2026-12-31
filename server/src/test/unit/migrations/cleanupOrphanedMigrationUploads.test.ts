/**
 * Sweeping migration source bytes no job ever claimed (FR14).
 *
 * The dialog commits every selected file to storage before it asks for a job,
 * so a refusal from job creation leaves committed bytes with no job row, no
 * document row and no sweep that can see them. These cases pin what the new
 * sweep deletes, what it leaves alone, and that it is safe to run twice.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const hoisted = vi.hoisted(() => ({
  sessions: [] as Array<Record<string, unknown>>,
  jobs: [] as Array<Record<string, unknown>>,
  sessionUpdates: [] as Array<{ sessionId: unknown; update: Record<string, unknown> }>,
  deletedPaths: [] as string[],
  softDeleted: [] as Array<[string, string]>,
  files: new Map<string, { file_id: string; storage_path: string }>(),
}));

vi.mock('@alga-psa/db', () => ({
  runWithTenant: async (_tenant: string, run: () => unknown) => run(),
  tenantDb: () => ({
    table: (name: string) => {
      const criteria: Record<string, unknown> = {};
      const notNull: string[] = [];
      const comparisons: Array<[string, string, unknown]> = [];
      const oneOf: Array<[string, unknown[]]> = [];
      const builder: Record<string, unknown> = {
        where: (value: unknown, operator?: string, operand?: unknown) => {
          if (typeof value === 'string' && operator) comparisons.push([value, operator, operand]);
          else if (typeof value === 'object' && value) Object.assign(criteria, value);
          return builder;
        },
        whereNotNull: (column: string) => { notNull.push(column); return builder; },
        whereIn: (column: string, values: unknown[]) => { oneOf.push([column, values]); return builder; },
        orWhereRaw: () => builder,
        whereRaw: () => builder,
        orderBy: () => builder,
        limit: () => builder,
        // The query's own clauses decide what comes back, so the grace window
        // and the "still has a file" filter are under test rather than assumed.
        select: async () => (name === 'migration_jobs' ? hoisted.jobs : hoisted.sessions.filter((session) =>
          Object.entries(criteria).every(([column, value]) => session[column] === value)
          && oneOf.every(([column, values]) => values.includes(session[column]))
          && notNull.every((column) => session[column] != null)
          && comparisons.every(([column, operator, operand]) =>
            operator === '<=' && (session[column] as Date).getTime() <= (operand as Date).getTime()),
        )),
        update: async (update: Record<string, unknown>) => {
          hoisted.sessionUpdates.push({ sessionId: criteria.session_id, update });
          const session = hoisted.sessions.find((row) => row.session_id === criteria.session_id);
          if (session) Object.assign(session, update);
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

const knex = { schema: { hasColumn: async () => true } } as never;
const longAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);

function session(id: string, fileId: string, overrides: Record<string, unknown> = {}) {
  hoisted.files.set(fileId, { file_id: fileId, storage_path: `tenant/${fileId}.csv` });
  return {
    session_id: id, file_id: fileId, uploaded_by: 'user-1', purpose: 'migration-source',
    status: 'completed', updated_at: longAgo, ...overrides,
  };
}

async function sweep(): Promise<number> {
  const { cleanupOrphanedMigrationUploads } = await import('@/lib/migrations/cleanupAmpStaging');
  return cleanupOrphanedMigrationUploads(knex, 'tenant-1');
}

describe('abandoned migration uploads', () => {
  beforeEach(() => {
    hoisted.sessions.length = 0;
    hoisted.jobs.length = 0;
    hoisted.sessionUpdates.length = 0;
    hoisted.deletedPaths.length = 0;
    hoisted.softDeleted.length = 0;
    hoisted.files.clear();
  });

  it('deletes the bytes of a completed upload no job names, and forgets the file id', async () => {
    hoisted.sessions.push(session('session-1', 'file-1'));

    expect(await sweep()).toBe(1);

    expect(hoisted.deletedPaths).toEqual(['tenant/file-1.csv']);
    expect(hoisted.softDeleted).toEqual([['file-1', 'user-1']]);
    // The session is the only record of the upload: nulling its file id is both
    // the marker that stops a second sweep and the truth afterwards.
    expect(hoisted.sessionUpdates[0]).toMatchObject({ sessionId: 'session-1', update: { file_id: null } });

    // Idempotent: a repeat sweep finds nothing left to do.
    hoisted.deletedPaths.length = 0;
    expect(await sweep()).toBe(0);
    expect(hoisted.deletedPaths).toEqual([]);
  });

  it('sweeps the CSV of a records import that was refused or never started, and no document upload', async () => {
    hoisted.sessions.push(
      session('session-1', 'file-1', { purpose: 'records-import' }), session('session-2', 'file-2', { purpose: 'document' }),
    );
    expect(await sweep()).toBe(1);
    expect(hoisted.deletedPaths).toEqual(['tenant/file-1.csv']);
  });

  it('leaves a file a job claims, whether by list or by stored package', async () => {
    hoisted.sessions.push(session('session-1', 'file-1'), session('session-2', 'file-2'));
    hoisted.jobs.push(
      { source_file_id: null, source_file_ids: JSON.stringify(['file-1']) },
      { source_file_id: 'file-2', source_file_ids: JSON.stringify([]) },
    );

    expect(await sweep()).toBe(0);
    expect(hoisted.deletedPaths).toEqual([]);
    expect(hoisted.sessionUpdates).toEqual([]);
  });

  it('keeps an upload inside the grace window, so a job still being created is safe', async () => {
    // Six ConnectWise files complete minutes apart and the job row appears
    // after the last one; the sweep must not race that.
    hoisted.sessions.push(session('session-1', 'file-1', { updated_at: new Date() }));

    expect(await sweep()).toBe(0);
    expect(hoisted.deletedPaths).toEqual([]);
  });
});
