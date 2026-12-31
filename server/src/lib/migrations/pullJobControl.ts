/**
 * What the operator can do to a pull from the job page: recount with different
 * options, start it, cancel it, try it again.
 *
 * None of these touches the source system. Each one moves the job's state and
 * schedules `migration_pull`, which runs in the pull runner — the Temporal
 * worker in Enterprise — so the connection is always opened from the same
 * network position, and a check that passed from a web pod can never mislead
 * about a pull that leaves from somewhere else.
 *
 * The refusals are codes, not sentences: a production build replaces thrown
 * server error text, so the browser is given something it can translate.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { PullOptionUnsupported, normalizePullOptions, requirePuller } from '@alga-psa/migration-sources';
import { MspManagerUploadError } from '@alga-psa/jobs/lib/migrations/mspManagerUpload';
import { MIGRATION_PULL_JOB } from '@alga-psa/jobs/lib/migrations/migrationJobNames';
import { unlessHeld } from '@alga-psa/jobs/lib/migrations/tenantHold';
import { isPullOverLimit, matchesReviewedFeeds } from '@alga-psa/jobs/lib/migrations/pullReview';
import { pullResumeIsIntact, storedFeedPartGaps } from '@alga-psa/jobs/lib/migrations/pullPartLedger';
import { getJobRunner } from '@/lib/jobs/JobRunnerFactory';
import { initializeJobRunner } from '@/lib/jobs/initializeJobRunner';
import { markConnectionUsed } from './sourceConnections';
import { parsePullOptionsRecord, type MigrationPullOptionsRecord, type MigrationPullProgress } from './types';

export type MigrationPullAction = 'recount' | 'start' | 'cancel' | 'retry';

export const MIGRATION_PULL_ACTIONS: readonly MigrationPullAction[] = ['recount', 'start', 'cancel', 'retry'];

export function isMigrationPullAction(value: unknown): value is MigrationPullAction {
  return typeof value === 'string' && (MIGRATION_PULL_ACTIONS as readonly string[]).includes(value);
}

export interface MigrationPullActionResult {
  state: 'connecting' | 'pull_review' | 'pulling' | 'cancelled';
}

interface PullJobRow {
  migration_job_id: string;
  state: string;
  source_type: string | null;
  source_origin: string | null;
  source_connection_id: string | null;
  pull_options: unknown;
  pull_progress: unknown;
}

/** The job, if it is one that pulls. Anything else is refused by code. */
async function requirePullJob(knex: Knex, tenant: string, migrationJobId: string): Promise<PullJobRow> {
  const job: PullJobRow | undefined = await tenantDb(knex, tenant)
    .table('migration_jobs')
    .where({ migration_job_id: migrationJobId })
    .first();
  if (!job) throw new MspManagerUploadError('AMP_PULL_STATE_INVALID');
  if (job.source_origin !== 'pull' || !job.source_connection_id) {
    throw new MspManagerUploadError('AMP_PULL_STATE_INVALID');
  }
  return job;
}

function parseProgress(raw: unknown): MigrationPullProgress | null {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as MigrationPullProgress;
}

/** The options as a request may carry them, checked against the puller. */
export function requestedPullOptions(
  sourceType: string,
  raw: unknown,
  stored?: MigrationPullOptionsRecord | null,
): MigrationPullOptionsRecord {
  const puller = requirePuller(sourceType);
  // Partial edits retain the reviewed selection. Explicit null dates and
  // empty lists still clear filters, as sent by the review form.
  const asked: { since?: unknown; excludeBoards?: unknown; excludeRecordTypes?: unknown } = {
    ...stored,
    ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}),
  };
  if (asked.since !== undefined && asked.since !== null && typeof asked.since !== 'string') {
    throw new MspManagerUploadError('AMP_PULL_OPTION_UNSUPPORTED');
  }
  const boards = asked.excludeBoards ?? [];
  if (!Array.isArray(boards) || boards.some((board) => typeof board !== 'string')) {
    throw new MspManagerUploadError('AMP_PULL_OPTION_UNSUPPORTED');
  }
  try {
    const normalized = normalizePullOptions(puller.options, {
      since: typeof asked.since === 'string' && asked.since.length > 0 ? asked.since : null,
      excludeBoards: boards as string[],
      excludeRecordTypes: asked.excludeRecordTypes as string[] | undefined,
    });
    return {
      since: normalized.since ?? null,
      excludeBoards: [...(normalized.excludeBoards ?? [])],
      excludeRecordTypes: [...(normalized.excludeRecordTypes ?? [])],
    };
  } catch (error) {
    if (error instanceof PullOptionUnsupported) throw new MspManagerUploadError(error.code);
    throw error;
  }
}

/** Every caller has moved the row with `unlessHeld`: a held tenant's runner skips the job. */
async function schedulePull(
  tenant: string,
  userId: string,
  migrationJobId: string,
  phase: 'check' | 'pull',
): Promise<void> {
  await initializeJobRunner();
  const runner = await getJobRunner();
  await runner.scheduleJob(MIGRATION_PULL_JOB, {
    tenantId: tenant,
    userId,
    migrationJobId,
    phase,
    metadata: { user_id: userId, migrationJobId },
  });
}

/**
 * Count again with different options. The counting runs in the job, not here,
 * so the job goes back to `connecting` and the page follows it; the options are
 * stored first, because they are what the next check counts with.
 */
export async function recountPull(
  knex: Knex,
  tenant: string,
  userId: string,
  migrationJobId: string,
  options: unknown,
): Promise<MigrationPullActionResult> {
  const job = await requirePullJob(knex, tenant, migrationJobId);
  if (job.state !== 'pull_review' && job.state !== 'connecting') {
    throw new MspManagerUploadError('AMP_PULL_STATE_INVALID');
  }
  const requested = requestedPullOptions(String(job.source_type), options, parsePullOptionsRecord(job.pull_options));
  const progress = parseProgress(job.pull_progress);
  const updated = await unlessHeld(knex, tenant, async (trx) => tenantDb(trx, tenant).table('migration_jobs')
    .where({ migration_job_id: migrationJobId, pull_options: job.pull_options })
    .whereIn('state', ['pull_review', 'connecting'])
    .update({
      state: 'connecting',
      pull_options: JSON.stringify(requested),
      // Revoke the running check before scheduling its replacement. Preserve
      // the last known source counts for feeds that cannot be counted alone.
      pull_progress: JSON.stringify({
        phase: 'connecting', feeds: progress?.feeds ?? [], attemptId: null,
        trustServerCertificate: progress?.trustServerCertificate,
      }),
      failure_code: null,
      error: null,
      updated_at: knex.fn.now(),
    }));
  if (!updated) throw new MspManagerUploadError('AMP_PULL_STATE_INVALID');
  await schedulePull(tenant, userId, migrationJobId, 'check');
  return { state: 'connecting' };
}

/**
 * Start the pull the operator reviewed (FR26): refused above the conversion
 * limits, because copying for hours and then failing to convert the result is
 * the outcome the review step exists to prevent.
 */
export async function startPull(
  knex: Knex,
  tenant: string,
  userId: string,
  migrationJobId: string,
  options: unknown,
): Promise<MigrationPullActionResult> {
  const job = await requirePullJob(knex, tenant, migrationJobId);
  if (job.state !== 'pull_review') throw new MspManagerUploadError('AMP_PULL_STATE_INVALID');
  const progress = parseProgress(job.pull_progress);
  // The options may have been edited since the last count; if they differ, the
  // counts on screen are not the counts for this selection, so it is recounted
  // rather than started against stale numbers.
  const stored = parsePullOptionsRecord(job.pull_options) ?? { since: null, excludeBoards: [], excludeRecordTypes: [] };
  const requested = options === undefined ? stored : requestedPullOptions(String(job.source_type), options, stored);
  if (!matchesReviewedFeeds(progress, requirePuller(String(job.source_type)).feeds)
    || requested.since !== stored.since
    || requested.excludeRecordTypes.join(',') !== stored.excludeRecordTypes.join(',')
    || requested.excludeBoards.join(',') !== stored.excludeBoards.join(',')) {
    return recountPull(knex, tenant, userId, migrationJobId, options);
  }
  if (isPullOverLimit(progress)) throw new MspManagerUploadError('AMP_PULL_OVER_LIMIT');

  const updated = await unlessHeld(knex, tenant, async (trx) => tenantDb(trx, tenant).table('migration_jobs')
    // Another recount can finish between reading the limits and this write.
    .where({
      migration_job_id: migrationJobId, state: 'pull_review',
      pull_options: job.pull_options, pull_progress: job.pull_progress,
    })
    .update({
      state: 'pulling',
      pull_progress: JSON.stringify({
        ...(progress ?? { feeds: [] }),
        phase: 'pulling',
        // Started, not claimed. The attempt writes the claim when it picks the
        // job up, and the one-pull-per-tenant guard reads that; a row that only
        // says `pulling` is one waiting its turn.
        claimedAt: null,
        startedAt: new Date().toISOString(),
      }),
      failure_code: null,
      error: null,
      updated_at: knex.fn.now(),
    }));
  if (!updated) throw new MspManagerUploadError('AMP_PULL_STATE_INVALID');
  await markConnectionUsed(knex, tenant, job.source_connection_id!);
  await schedulePull(tenant, userId, migrationJobId, 'pull');
  logger.info('[migrations] pull started', { tenant, migrationJobId, options: requested });
  return { state: 'pulling' };
}

/**
 * Cancel (FR28). The row's state is the signal: a running attempt sees it,
 * aborts the request in flight and removes the parts it stored. Nothing is
 * running in `connecting` or `pull_review`, and neither has stored anything.
 */
export async function cancelPull(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
): Promise<MigrationPullActionResult> {
  await requirePullJob(knex, tenant, migrationJobId);
  const updated = await tenantDb(knex, tenant).table('migration_jobs')
    .where({ migration_job_id: migrationJobId })
    .whereIn('state', ['connecting', 'pull_review', 'pulling'])
    .update({ state: 'cancelled', completed_at: knex.fn.now(), updated_at: knex.fn.now() });
  if (!updated) throw new MspManagerUploadError('AMP_PULL_STATE_INVALID');
  logger.info('[migrations] pull cancelled', { tenant, migrationJobId });
  return { state: 'cancelled' };
}

/**
 * Try again on a failed pull, reusing the saved connection (F048). A pull that
 * had already stored parts resumes from its checkpoint (FR24/FR34c); one that
 * failed while connecting or counting starts from the check, because there is
 * nothing to resume and the counts may have changed.
 */
export async function retryPull(
  knex: Knex,
  tenant: string,
  userId: string,
  migrationJobId: string,
): Promise<MigrationPullActionResult> {
  const job = await requirePullJob(knex, tenant, migrationJobId);
  if (job.state !== 'failed' && job.state !== 'cancelled') {
    throw new MspManagerUploadError('AMP_PULL_STATE_INVALID');
  }
  const progress = parseProgress(job.pull_progress);
  // A pull that finished is not retried from here. The job kept its stored
  // parts, so `resumable` would be true and every feed would be downloaded
  // again — for a failure that happened after the copying, in conversion,
  // which has its own retry and its own diagnostics.
  //
  // Unless the copy it finished with is not all there: a job whose parts an
  // older build recorded late, or whose bytes the retention sweep has since
  // reclaimed, has nothing left to convert. That one is pulled again from the
  // check, and its file list goes with the claim, so no conversion can be run
  // against the truncated set.
  const damaged = storedFeedPartGaps(progress).length > 0;
  if (progress?.phase === 'stored' && !damaged) throw new MspManagerUploadError('AMP_PULL_STATE_INVALID');
  // Resumable means the checkpoint *and* the objects it depends on are both
  // there. A checkpoint with no parts behind it — what the retention sweep
  // leaves — would resume inside feeds whose bytes are gone and import a
  // fraction of the source without saying so, so that job starts from the
  // check instead.
  const resumable = pullResumeIsIntact(progress)
    && matchesReviewedFeeds(progress, requirePuller(String(job.source_type)).feeds);
  const state = resumable ? 'pulling' : 'connecting';
  const updated = await unlessHeld(knex, tenant, async (trx) => tenantDb(trx, tenant).table('migration_jobs')
    .where({ migration_job_id: migrationJobId })
    .whereIn('state', ['failed', 'cancelled'])
    .update({
      state,
      failure_code: null,
      error: null,
      completed_at: null,
      // The list conversion would read, dropped with the copy it describes.
      ...(resumable ? {} : { source_file_ids: JSON.stringify([]) }),
      pull_progress: JSON.stringify({
        ...(progress ?? { feeds: [] }),
        phase: resumable ? 'pulling' : 'connecting',
        claimedAt: null,
        attemptId: null,
        failedFromAddress: null,
        finishedAt: null,
        // A resume that is not intact is not a resume: the row stops claiming
        // it, and the attempt's own sweep removes whatever objects are left
        // over, because the row no longer names them.
        ...(resumable ? {} : {
          checkpoint: null,
          storedParts: [],
          // An excluded feed may have a known count that the source cannot refresh.
          feeds: progress?.feeds?.filter(feed => feed.state === 'excluded') ?? [],
        }),
      }),
      updated_at: knex.fn.now(),
    }));
  if (!updated) throw new MspManagerUploadError('AMP_PULL_STATE_INVALID');
  await schedulePull(tenant, userId, migrationJobId, resumable ? 'pull' : 'check');
  logger.info('[migrations] pull retried', { tenant, migrationJobId, resumable });
  return { state };
}
