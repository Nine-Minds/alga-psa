/**
 * `migration_stage`, the hand-off preparation ends with.
 *
 * `inspecting` is the one state with no claim of its own: the validation result
 * staging trusts travelled in the delivery, so a lost one can never be
 * re-staged and the maintenance sweep has to give up on the row. That sweep
 * reads `updated_at`, which is why a live staging run stamps it — otherwise a
 * large package's batched inserts would be mistaken for a dead host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  job: {} as Record<string, unknown>,
  updates: [] as Array<{ where: Record<string, unknown>; update: Record<string, unknown> }>,
  stage: vi.fn(),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: { fn: { now: () => 'now()' } } })),
  runWithTenant: vi.fn(async (_tenant: string, run: () => unknown) => run()),
  tenantDb: () => ({
    table: () => {
      let where: Record<string, unknown> = {};
      const builder: Record<string, unknown> = {
        where: (criteria: Record<string, unknown>) => { where = { ...where, ...criteria }; return builder; },
        first: async () => hoisted.job,
        update: async (update: Record<string, unknown>) => {
          if (where.state && where.state !== hoisted.job.state) return 0;
          hoisted.updates.push({ where: { ...where }, update });
          return 1;
        },
      };
      return builder;
    },
  }),
}));

vi.mock('@alga-psa/jobs/lib/migrations/packageFile', () => ({
  withPackageFile: vi.fn(async (_fileId: string, run: (path: string) => Promise<unknown>) => run('/tmp/package.amp')),
}));

vi.mock('@/lib/migrations/MigrationStager', () => ({
  MigrationStager: class {
    stage = hoisted.stage;
  },
  PackageChecksumMismatchError: class extends Error {},
}));

const PAYLOAD = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  migrationJobId: 'job-1',
  packageSha256: 'a'.repeat(64),
  validation: { valid: true, diagnostics: [], rowCounts: { organizations: 2 } },
};

async function runStage(): Promise<void> {
  const { handleMigrationStageJob } = await import('@/lib/jobs/handlers/migrationStageHandler');
  await handleMigrationStageJob('runner-job-1', PAYLOAD as never);
}

describe('migration_stage', () => {
  beforeEach(() => {
    hoisted.job = { state: 'inspecting', source_file_id: 'package-file-1', package_sha256: PAYLOAD.packageSha256 };
    hoisted.updates.length = 0;
    hoisted.stage.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('stamps the row while it stages, so the abandoned sweep leaves it alone', async () => {
    let started: (() => void) | undefined;
    const staging = new Promise<void>((resolve) => { started = resolve; });
    let finish: (() => void) | undefined;
    hoisted.stage.mockImplementation(() => {
      started?.();
      return new Promise<Record<string, unknown>>((resolve) => {
        finish = () => resolve({ rejected: false, stagedCounts: { organizations: 2 } });
      });
    });

    vi.useFakeTimers({ shouldAdvanceTime: true });
    const running = runStage();
    // Wait for the handler to be inside stage(), so the heartbeat it set up
    // exists before the clock moves — the module load ahead of it is real work.
    await staging;
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    // Two minutes of staging, two stamps, and the state is untouched.
    expect(hoisted.updates).toHaveLength(2);
    expect(hoisted.updates[0]).toEqual({
      where: { migration_job_id: 'job-1', state: 'inspecting' },
      update: { updated_at: 'now()' },
    });

    finish?.();
    await running;
    // The timer is cleared with the attempt: no stamp outlives it.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(hoisted.updates).toHaveLength(2);
  });

  it('records a staging failure and stops stamping', async () => {
    vi.useFakeTimers();
    hoisted.stage.mockRejectedValue(new Error('insert exploded'));

    await expect(runStage()).rejects.toThrow('insert exploded');

    expect(hoisted.updates.at(-1)).toMatchObject({
      where: { migration_job_id: 'job-1', state: 'inspecting' },
      update: { state: 'failed', failure_code: 'staging_failed' },
    });
    const recorded = hoisted.updates.length;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(hoisted.updates).toHaveLength(recorded);
  });

  it('stages nothing, and stamps nothing, for a job that has moved on', async () => {
    hoisted.job = { state: 'needs_configuration', source_file_id: 'package-file-1' };

    await runStage();

    expect(hoisted.stage).not.toHaveBeenCalled();
    expect(hoisted.updates).toEqual([]);
  });
});
