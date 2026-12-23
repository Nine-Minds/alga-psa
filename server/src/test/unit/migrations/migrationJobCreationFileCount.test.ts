/**
 * A full `alga-migrate snipeit pull` is 18 JSON feeds (part 1 reference data, hardware and
 * activity, plus the S21 license, accessory, consumable and component feeds). Creating the job
 * must accept that whole set; the per-source validator still bounds what each source may send.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';

const scheduleJob = vi.fn(async () => ({ jobId: 'job-1' }));
let uploadRows: Array<{ file_id: string; file_name: string; declared_size: number }> = [];
const inserted: Array<Record<string, unknown>> = [];

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (name: string) => {
      const builder = {
        whereIn: () => builder,
        andWhere: () => builder,
        where: () => ({ first: async () => undefined }),
        forShare: () => ({ first: async () => ({ suspended_reason: null }) }),
        select: async () => (name === 'migration_jobs' ? [] : uploadRows),
        insert: (row: Record<string, unknown>) => {
          inserted.push(row);
          return { returning: async () => [{ migration_job_id: 'mj-1' }] };
        },
      };
      return builder;
    },
  }),
}));
vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn(async () => undefined) }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({ getJobRunner: vi.fn(async () => ({ scheduleJob })) }));
vi.mock('@alga-psa/core/logger', () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { createMigrationJob } from '@/lib/migrations/migrationJobCreation';
import { SNIPEIT_EXPORT_FILES } from '@alga-psa/jobs/lib/migrations/snipeItUpload';

const TENANT = '00000000-0000-4000-8000-000000000001';

function uploadsFor(names: readonly string[]) {
  uploadRows = names.map((name) => ({ file_id: uuidv4(), file_name: name, declared_size: 128 }));
  return uploadRows.map((row) => row.file_id);
}

describe('createMigrationJob file count', () => {
  beforeEach(() => {
    inserted.length = 0;
    scheduleJob.mockClear();
  });

  it('accepts every Snipe-IT feed of a full pull (18 files) and schedules preparation', async () => {
    expect(SNIPEIT_EXPORT_FILES.length).toBeGreaterThan(16);
    const fileIds = uploadsFor(SNIPEIT_EXPORT_FILES);

    const knex = { fn: { now: () => 'now' }, transaction: async (work: (trx: unknown) => unknown) => work(knex) };
    const created = await createMigrationJob(knex as never, TENANT, 'user-1', {
      fileIds,
      sourceType: 'snipeit',
      sourceAccountKey: 's21-demo',
    });

    expect(created).toEqual({ migrationJobId: 'mj-1', state: 'uploaded' });
    expect(JSON.parse(String(inserted[0].source_file_ids))).toHaveLength(SNIPEIT_EXPORT_FILES.length);
    expect(scheduleJob).toHaveBeenCalledTimes(1);
  });

  it('still refuses more files than the largest source set', async () => {
    const fileIds = uploadsFor([...SNIPEIT_EXPORT_FILES, 'extra.json']);
    await expect(
      createMigrationJob({} as never, TENANT, 'user-1', { fileIds, sourceType: 'snipeit' }),
    ).rejects.toMatchObject({ code: 'AMP_SPREADSHEET_INVALID' });
    expect(scheduleJob).not.toHaveBeenCalled();
  });
});
