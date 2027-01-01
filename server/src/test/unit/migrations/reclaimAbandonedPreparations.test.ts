/**
 * Giving up on a conversion nothing is coming back for (FR13).
 *
 * A prepare attempt records a reason for every failure it survives. A host
 * killed between the claim and the answer records nothing, and nothing
 * re-delivers the job in time to notice — so without this sweep the row stays
 * `converting`, which both migration screens poll forever. These cases pin the
 * window it waits and that it never overtakes an attempt still stamping.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  jobs: [] as Array<Record<string, unknown>>,
  updates: [] as Array<{ criteria: Record<string, unknown>; update: Record<string, unknown> }>,
}));

vi.mock('@alga-psa/db', () => ({
  runWithTenant: async (_tenant: string, run: () => unknown) => run(),
  tenantDb: () => ({
    table: () => {
      const criteria: Record<string, unknown> = {};
      const comparisons: Array<[string, string, unknown]> = [];
      const empty: string[] = [];
      const builder: Record<string, unknown> = {
        where: (value: unknown, operator?: string, operand?: unknown) => {
          if (typeof value === 'string' && operator) comparisons.push([value, operator, operand]);
          else if (typeof value === 'object' && value) Object.assign(criteria, value);
          return builder;
        },
        whereNull: (column: string) => {
          empty.push(column);
          return builder;
        },
        // The query's own clauses decide what it claims, so the state filter and
        // the staleness window are under test rather than assumed.
        update: async (update: Record<string, unknown>) => {
          const matched = hoisted.jobs.filter((job) =>
            Object.entries(criteria).every(([column, value]) => job[column] === value)
            && empty.every((column) => job[column] == null)
            && comparisons.every(([column, operator, operand]) =>
              operator === '<=' && (job[column] as Date).getTime() <= (operand as Date).getTime()));
          for (const job of matched) Object.assign(job, update);
          if (matched.length > 0) hoisted.updates.push({ criteria: { ...criteria }, update });
          return matched.length;
        },
      };
      return builder;
    },
  }),
}));

const knex = { schema: { hasColumn: async () => true }, fn: { now: () => 'now()' } } as never;
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000);

async function sweep(): Promise<number> {
  const { reclaimAbandonedPreparations } = await import('@/lib/migrations/migrationRunnerRecovery');
  return reclaimAbandonedPreparations(knex, 'tenant-1');
}

describe('abandoned migration preparations', () => {
  beforeEach(() => {
    hoisted.jobs.length = 0;
    hoisted.updates.length = 0;
  });

  it('fails a converting job whose claim has gone unstamped, with a reason of its own', async () => {
    hoisted.jobs.push({ migration_job_id: 'job-1', state: 'converting', updated_at: minutesAgo(40) });

    expect(await sweep()).toBe(1);

    expect(hoisted.updates[0].update).toMatchObject({
      state: 'failed', failure_code: 'preparation_abandoned',
    });
    // The operator reads a reason, not a stalled spinner.
    expect(String(hoisted.updates[0].update.error)).toContain('stopped reporting');
    // Idempotent: the job is no longer converting, so a second sweep ignores it.
    expect(await sweep()).toBe(0);
  });

  it('leaves an attempt that is still stamping its claim alone', async () => {
    // A live attempt stamps every minute; three minutes is a slow one, not a
    // dead one, and the takeover window has not even passed.
    hoisted.jobs.push({ migration_job_id: 'job-1', state: 'converting', updated_at: minutesAgo(3) });

    expect(await sweep()).toBe(0);
    expect(hoisted.jobs[0].state).toBe('converting');
  });

  it('waits longer than the takeover window, so a retried delivery converts first', async () => {
    // Between five and fifteen minutes a second delivery may take the claim
    // over and finish the job; only after that is nothing coming back for it.
    hoisted.jobs.push({ migration_job_id: 'job-1', state: 'converting', updated_at: minutesAgo(10) });

    expect(await sweep()).toBe(0);

    hoisted.jobs[0].updated_at = minutesAgo(16);
    expect(await sweep()).toBe(1);
  });

  it('fails an abandoned native staging attempt so a prepare retry can reclaim it', async () => {
    // A later prepare retry can reclaim failed or stale inspecting states.
    hoisted.jobs.push({ migration_job_id: 'job-1', state: 'inspecting', updated_at: minutesAgo(40) });

    expect(await sweep()).toBe(1);
    expect(hoisted.updates[0].update).toMatchObject({
      state: 'failed', failure_code: 'preparation_abandoned',
    });
    // The half that stopped is named, since the code is shared with conversion.
    expect(String(hoisted.updates[0].update.error)).toContain('Staging stopped reporting');
    expect(await sweep()).toBe(0);
  });

  it('leaves a staging run that is still stamping alone', async () => {
    // The prepare handler stamps inspecting every minute while it writes, so a large package's batched inserts are not given up on.
    hoisted.jobs.push({ migration_job_id: 'job-1', state: 'inspecting', updated_at: minutesAgo(3) });

    expect(await sweep()).toBe(0);
    expect(hoisted.jobs[0].state).toBe('inspecting');
  });

  it('fails a pull nothing is coming back for, keeping what it can resume from', async () => {
    // A pull stamps every thirty seconds and has no stale takeover of its own,
    // so a killed runner would leave the job page on "Copying records…"
    // forever. The checkpoint and the stored parts are untouched: Try again
    // resumes rather than copying the whole source again.
    const checkpoint = JSON.stringify({ phase: 'pulling', feeds: [], checkpoint: { completedFeeds: ['Customers'] } });
    hoisted.jobs.push(
      { migration_job_id: 'job-1', state: 'pulling', updated_at: minutesAgo(20), pull_progress: checkpoint },
      { migration_job_id: 'job-2', state: 'connecting', updated_at: minutesAgo(20) },
    );

    expect(await sweep()).toBe(2);

    expect(hoisted.updates.map((entry) => entry.update.failure_code)).toEqual([
      'source_pull_failed', 'source_pull_failed',
    ]);
    expect(String(hoisted.updates.find((entry) => entry.criteria.state === 'pulling')!.update.error))
      .toContain('The pull stopped reporting');
    expect(hoisted.jobs[0].pull_progress).toBe(checkpoint);
    expect(await sweep()).toBe(0);
  });

  it('leaves a pull that is still stamping, or waiting for the tenant\'s first, alone', async () => {
    // Thirty heartbeats is the window; a deferred pull stamps as each delivery
    // passes through, so one waiting hours for another tenant job survives.
    hoisted.jobs.push(
      { migration_job_id: 'job-1', state: 'pulling', updated_at: minutesAgo(10) },
      { migration_job_id: 'job-2', state: 'connecting', updated_at: minutesAgo(2) },
    );

    expect(await sweep()).toBe(0);
    expect(hoisted.jobs.map((job) => job.state)).toEqual(['pulling', 'connecting']);
  });

  it('leaves a records import to its own maintenance, which queues it again', async () => {
    const records_import = { recordType: 'clients', existing: 'skip' };
    hoisted.jobs.push(
      { migration_job_id: 'job-1', state: 'converting', updated_at: minutesAgo(600), records_import },
      { migration_job_id: 'job-2', state: 'inspecting', updated_at: minutesAgo(600), records_import },
      { migration_job_id: 'job-3', state: 'inspecting', updated_at: minutesAgo(600), records_import: null },
    );

    expect(await sweep()).toBe(1);
    expect(hoisted.jobs.map((job) => job.state)).toEqual(['converting', 'inspecting', 'failed']);
  });

  it('touches no other state', async () => {
    hoisted.jobs.push(
      { migration_job_id: 'job-1', state: 'uploaded', updated_at: minutesAgo(600) },
      { migration_job_id: 'job-2', state: 'needs_configuration', updated_at: minutesAgo(600) },
      { migration_job_id: 'job-3', state: 'applying', updated_at: minutesAgo(600) },
      // The review step waits for a person, however long they take.
      { migration_job_id: 'job-4', state: 'pull_review', updated_at: minutesAgo(600) },
    );

    expect(await sweep()).toBe(0);
    expect(hoisted.jobs.map((job) => job.state))
      .toEqual(['uploaded', 'needs_configuration', 'applying', 'pull_review']);
  });

  it('does nothing before the column it writes exists', async () => {
    hoisted.jobs.push({ migration_job_id: 'job-1', state: 'converting', updated_at: minutesAgo(40) });
    const { reclaimAbandonedPreparations } = await import('@/lib/migrations/migrationRunnerRecovery');

    expect(await reclaimAbandonedPreparations(
      { schema: { hasColumn: async () => false } } as never, 'tenant-1',
    )).toBe(0);
    expect(hoisted.updates).toEqual([]);
  });

  it('works before the migration that adds records imports, without naming their column', async () => {
    hoisted.jobs.push({ migration_job_id: 'job-1', state: 'converting', updated_at: minutesAgo(40), records_import: 'would not match' });
    const { reclaimAbandonedPreparations } = await import('@/lib/migrations/migrationRunnerRecovery');
    const before = {
      schema: { hasColumn: async (_table: string, column: string) => column !== 'records_import' }, fn: { now: () => 'now()' },
    } as never;
    expect(await reclaimAbandonedPreparations(before, 'tenant-1')).toBe(1);
  });
});
