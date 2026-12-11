/**
 * `migration_pull` — copying a source system's records into a job's source
 * files, off the web process.
 *
 * Two phases, one handler. The first authenticates and counts (`check`) and
 * stops in `pull_review`, because filtering by board needs the list of boards
 * and that only exists after connecting; the review step is also where the
 * selection is compared with what conversion can take (FR26). The second,
 * scheduled when the operator starts the pull, streams every feed into object
 * storage as ordered part objects and hands the job to `migration_prepare` —
 * the same hand-off an upload makes, so everything after this point is the
 * existing path.
 *
 * It lives in `@alga-psa/jobs` for the same reason `migration_prepare` does:
 * the Temporal worker runs it natively and cannot load the Next server tree
 * (FR23/NFR2). In Community there is no worker, so pg-boss runs it inside the
 * server process; the work is streamed and I/O-bound, which is the only
 * protection there (NFR3).
 *
 * The credential is read from the tenant secret provider on every attempt
 * (FR15) and never enters a job row, a job payload, a log line or an error
 * message (FR18).
 */
import type { Knex } from 'knex';
import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import {
  PullError,
  createRedactingLogger,
  normalizePullOptions,
  pullSecretValues,
  requirePuller,
  scrubSecrets,
  type PullCheckpoint,
  type PullContext,
  type PullFeedProgress,
  type PullOptions,
  type PullOutboundPolicy,
  type ValidatedPullConnection,
} from '@alga-psa/migration-sources';
import { getJobRunner } from '../jobRunnerAccessor';
import { MIGRATION_PREPARE_JOB, MIGRATION_PULL_JOB } from '../migrations/migrationJobNames';
import { isMigrationFailureCode, type MigrationFailureCode } from '../migrations/migrationFailure';
import { resolvePullConnection } from '../migrations/pullConnections';
import { loadPullOutboundPolicy } from '../migrations/pullDeployment';
import { PULL_ABANDONED_MS, PULL_HEARTBEAT_MS } from '../migrations/pullClaim';
import { livePullRunnerAddresses } from '../migrations/pullRunners';
import { PullStorageSink, type StoredPullPart } from '../migrations/pullStorageSink';
import { pullReviewProgress } from '../migrations/pullReview';
import type {
  MigrationPullFeedStatus,
  MigrationPullProgress,
} from '../migrations/types';

export interface MigrationPullJobData extends Record<string, unknown> {
  tenantId: string;
  userId: string;
  migrationJobId: string;
  /** `check` counts and stops for the operator; `pull` copies. */
  phase?: 'check' | 'pull';
}

/**
 * How often a live attempt stamps the row, so an abandoned one is visible.
 * Re-exported from `pullClaim`, which the maintenance sweep reads without
 * loading this handler.
 */
export { PULL_HEARTBEAT_MS };

/**
 * Nothing heard from the source for this long and the pull is given up on
 * (FR25). A pull has no total limit — a 500,000-record account takes most of a
 * day — so this replaces one: progress, not duration, is what says it is still
 * working.
 *
 * What counts as progress is a batch arriving, not a part being stored. A feed
 * reports every page it receives, and a part may take many pages to fill; a
 * watch that waited for the part would abort the largest feed of the largest
 * account, which is the one case this exists to see through.
 */
export const PULL_IDLE_MS = 15 * 60 * 1000;

/** Progress is written at most this often; a batch is reported every page. */
export const PULL_PROGRESS_WRITE_MS = 5 * 1000;

/** A second pull for the same tenant waits this long and asks again (NFR5). */
export const PULL_TENANT_BUSY_DEFER_MS = 60 * 1000;

interface MigrationPullJobRow {
  migration_job_id: string;
  state: string;
  owner_user_id: string;
  source_type: string | null;
  source_origin: string | null;
  source_connection_id: string | null;
  pull_options: unknown;
  pull_progress: unknown;
}

export async function handleMigrationPullJob(jobId: string, data: MigrationPullJobData): Promise<void> {
  const { tenantId, migrationJobId, userId } = data ?? ({} as MigrationPullJobData);
  const phase = data?.phase === 'pull' ? 'pull' : 'check';
  if (!tenantId) throw new Error('tenantId is required in job payload');
  if (!migrationJobId) throw new Error('migrationJobId is required in job payload');
  if (!userId) throw new Error('userId is required in job payload');

  await runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex(tenantId);
    const db = () => tenantDb(knex, tenantId);
    const job: MigrationPullJobRow | undefined = await db()
      .table('migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .first();
    if (!job) throw new Error(`Migration job ${migrationJobId} was not found for tenant ${tenantId}`);
    if (job.source_origin !== 'pull' || !job.source_connection_id) {
      logger.warn('[migration_pull] job does not pull from a connection', {
        tenant: tenantId, migrationJobId, origin: job.source_origin,
      });
      return;
    }

    const working = phase === 'check' ? 'connecting' : 'pulling';
    // A failure the attempt that recorded it asked the runner to retry stays
    // claimable, like `migration_prepare`'s: the retry is what resumes a pull
    // from its checkpoint (FR24), it starts seconds later, and it finds the row
    // already failed. A refused credential is not retried by the runner and not
    // claimable here — only the operator's Try again moves that one.
    const resuming = job.state === 'failed' && parsePullProgress(job.pull_progress)?.retryable === true;
    // The progress this attempt works from: the row's, with a resumed
    // attempt's failure marks already cleared, so no later write puts them back.
    const claimedProgress = resuming
      ? resumedProgress(job.pull_progress, working)
      : parsePullProgress(job.pull_progress);
    const claimable = resuming ? [working, 'failed'] : [working];
    if (!claimable.includes(job.state)) {
      // The operator cancelled, or this delivery is a duplicate of one that
      // already moved the job on. Either way there is nothing to do, and
      // nothing to fail.
      logger.info('[migration_pull] nothing to do', { tenant: tenantId, migrationJobId, phase, state: job.state });
      return;
    }

    // One pull per tenant (NFR5): a second waits rather than competing for the
    // source's rate limit and the host's sockets. What it waits for is another
    // attempt's *claim*, never another row's state — see `claimedAt`.
    if (phase === 'pull' && await anotherPullIsRunning(knex, tenantId, migrationJobId)) {
      await deferPull(knex, tenantId, userId, migrationJobId);
      return;
    }

    /**
     * This attempt's claim marker, so the guard above tells a pull that is
     * being copied from one that is only waiting to be. Written with the state,
     * in the same update, and cleared by every path that ends the attempt.
     */
    const workingProgress: MigrationPullProgress | null = phase === 'pull'
      ? {
        ...(claimedProgress ?? { phase: 'pulling' as const, feeds: [] }),
        claimedAt: new Date().toISOString(),
      }
      : resuming ? claimedProgress : null;

    /**
     * The row's state plus, for a pull, the marker above; the heartbeat below
     * stamps both. There is deliberately no stale-takeover window on the
     * pulling phase, unlike `migration_prepare`: the job runner already runs
     * one attempt of a job at a time, and a window long enough to outlive a
     * worker restart would make a legitimate Temporal retry — which starts
     * seconds later and is how a pull resumes — a silent no-op. What a dead
     * runner leaves behind is swept up by `reclaimAbandonedPreparations`
     * instead (FR13's sibling for pulls).
     */
    const claimed = await db().table('migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .whereIn('state', claimable)
      .update({
        state: working,
        failure_code: null,
        error: null,
        completed_at: null,
        // A resumed attempt owns the row again: the marks the failure left —
        // its phase, the address it came from, the time it stopped — go, while
        // the checkpoint and stored parts stay, because they are the resume.
        ...(workingProgress ? { pull_progress: JSON.stringify(workingProgress) } : {}),
        updated_at: knex.fn.now(),
      });
    if (!claimed) {
      logger.info('[migration_pull] nothing to claim', { tenant: tenantId, migrationJobId, phase, state: job.state });
      return;
    }

    const heartbeat = setInterval(() => {
      void db().table('migration_jobs')
        .where({ migration_job_id: migrationJobId })
        .whereIn('state', ['connecting', 'pulling'])
        .update({ updated_at: knex.fn.now() })
        .catch((error: unknown) => {
          logger.warn('[migration_pull] could not stamp the claim', { tenant: tenantId, migrationJobId, error });
        });
    }, PULL_HEARTBEAT_MS);
    heartbeat.unref?.();

    const controller = new AbortController();
    /** A cancel from the job page is a row change; the attempt watches for it (FR28). */
    const cancellation = setInterval(() => {
      void db().table('migration_jobs').where({ migration_job_id: migrationJobId }).first('state')
        .then((row: { state?: string } | undefined) => {
          if (row?.state === 'cancelled') controller.abort();
        })
        .catch(() => undefined);
    }, PULL_HEARTBEAT_MS);
    cancellation.unref?.();

    let connection: ValidatedPullConnection | null = null;
    let sink: PullStorageSink | null = null;
    try {
      const puller = requirePuller(String(job.source_type));
      const options = normalizePullOptions(puller.options, parsePullOptions(job.pull_options));
      // Read afresh, this attempt, from the provider: a Temporal retry and a
      // Try again days later both need it, and a connection the operator has
      // since removed fails as exactly that (FR15/FR17).
      ({ connection } = await resolvePullConnection(knex, tenantId, job.source_connection_id, puller.fields));
      const secrets = pullSecretValues(connection);
      const progress = workingProgress ?? claimedProgress;
      // The installation's outbound policy is read per attempt, so an
      // administrator's change (a proxy, private addresses) reaches this pull
      // without a redeployment (FR33/FR34e).
      const outbound = await loadPullOutboundPolicy();
      const outboundAddresses = await livePullRunnerAddresses(knex).catch(() => []);
      const context = pullContext({
        knex, tenant: tenantId, migrationJobId, secrets, controller, progress,
        outbound, outboundAddresses,
      });

      if (phase === 'check') {
        const checked = await puller.check(connection, options, context);
        const reviewed = pullReviewProgress(puller.feeds, checked, progress);
        await db().table('migration_jobs')
          .where({ migration_job_id: migrationJobId, state: 'connecting' })
          .update({
            state: 'pull_review',
            pull_progress: JSON.stringify({
              ...reviewed,
              // An unverified certificate was an explicit choice; the job says
              // so for as long as it exists (FR35).
              ...(connection.values.trustServerCertificate === true ? { trustServerCertificate: true } : {}),
            }),
            updated_at: knex.fn.now(),
          });
        logger.info('[migration_pull] checked', {
          tenant: tenantId, migrationJobId, feeds: checked.feeds.length,
          boards: checked.boards?.length ?? 0, unreadable: checked.unreadable?.length ?? 0,
        });
        return;
      }

      sink = new PullStorageSink({
        tenant: tenantId,
        userId,
        migrationJobId,
        existing: progress?.storedParts ?? [],
      });
      const idle = watchForIdleness(context, controller);
      let result;
      try {
        result = await puller.pull(connection, options, sink, context);
      } catch (error) {
        if (idle.stalled()) throw stalledPull();
        throw error;
      } finally {
        idle.stop();
      }

      if (idle.stalled()) throw stalledPull();
      if (controller.signal.aborted) throw new PullError('source_pull_failed', 'The pull was cancelled');
      const parts = sink.storedParts();
      await completePull(knex, tenantId, userId, migrationJobId, parts, result.feeds, context, result.address ?? null);
      logger.info('[migration_pull] pulled', {
        tenant: tenantId, migrationJobId, feeds: result.feeds.length, parts: parts.length,
        records: result.feeds.reduce((total, feed) => total + feed.records, 0),
      });
    } catch (error) {
      const cancelled = await isCancelled(knex, tenantId, migrationJobId);
      if (cancelled) {
        // Nothing the operator cancelled is kept: the parts go, and the job
        // stays `cancelled` rather than becoming a failure they did not cause.
        await sink?.discard();
        // Written over the row as it is *now*, not as this attempt found it, so
        // what the operator watched is what is kept — and with the checkpoint
        // cleared, because it points past parts that have just been removed.
        // A Try again on a cancelled pull therefore starts from the check
        // rather than resuming into feeds whose objects are gone (FR28).
        const current = await db().table('migration_jobs')
          .where({ migration_job_id: migrationJobId })
          .first('pull_progress');
        const latest = parsePullProgress(current?.pull_progress)
          ?? parsePullProgress(job.pull_progress)
          ?? { phase: 'failed' as const, feeds: [] };
        await db().table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
          pull_progress: JSON.stringify({
            ...latest,
            phase: 'failed',
            retryable: false,
            claimedAt: null,
            checkpoint: null,
            storedParts: [],
            finishedAt: new Date().toISOString(),
          }),
          updated_at: knex.fn.now(),
        });
        logger.info('[migration_pull] cancelled; stored parts removed', { tenant: tenantId, migrationJobId });
        return;
      }
      const secrets = connection ? pullSecretValues(connection) : [];
      await failPull(knex, tenantId, migrationJobId, error, secrets, sink?.storedParts() ?? []);
      logger.error('[migration_pull] failed', {
        tenant: tenantId, migrationJobId, phase,
        failureCode: pullFailureCode(error),
        error: scrubSecrets(error instanceof Error ? error.message : String(error), secrets),
      });
      // Only a failure another attempt could get further with is reported to
      // the runner; the attempt resumes from the checkpoint (FR24).
      if (error instanceof PullError && error.retryable) throw error;
    } finally {
      clearInterval(heartbeat);
      clearInterval(cancellation);
    }
  });
}

/** Hand the job back for later, unclaimed, when the tenant is already pulling. */
async function deferPull(
  knex: Knex,
  tenantId: string,
  userId: string,
  migrationJobId: string,
): Promise<void> {
  // The row keeps its state, but it is stamped: the job is being handled, and
  // the sweep that gives up on a pull nothing is coming back for reads that
  // stamp. A tenant's first pull can run for hours with this one waiting.
  await tenantDb(knex, tenantId)
    .table('migration_jobs')
    .where({ migration_job_id: migrationJobId })
    .whereIn('state', ['connecting', 'pulling'])
    .update({ updated_at: knex.fn.now() })
    .catch((error: unknown) => {
      logger.warn('[migration_pull] could not stamp a deferred pull', { tenant: tenantId, migrationJobId, error });
    });
  const runner = await getJobRunner();
  await runner.scheduleJobAt(MIGRATION_PULL_JOB, {
    tenantId,
    userId,
    migrationJobId,
    phase: 'pull',
    metadata: { user_id: userId, migrationJobId },
  }, new Date(Date.now() + PULL_TENANT_BUSY_DEFER_MS));
  logger.info('[migration_pull] tenant already pulling; deferred', {
    tenant: tenantId, migrationJobId, deferredMs: PULL_TENANT_BUSY_DEFER_MS,
  });
}

/**
 * Is another of this tenant's pulls actually being copied right now?
 *
 * The claim marker, not the state. `startPull` sets a row to `pulling` before
 * any attempt for it exists, so two pulls started inside one runner fetch — or
 * two Temporal workflows starting a second apart — were both `pulling` before
 * either handler looked, and each deferred on the other for ever while the
 * deferral's own stamp kept the abandoned-pull sweep away. A marker only a live
 * attempt writes cannot do that: a waiting row does not hold one, and a runner
 * that died holding one stops stamping, so the claim goes stale.
 */
async function anotherPullIsRunning(knex: Knex, tenant: string, migrationJobId: string): Promise<boolean> {
  const row = await tenantDb(knex, tenant)
    .table('migration_jobs')
    .where({ state: 'pulling' })
    .whereNot({ migration_job_id: migrationJobId })
    .whereRaw(`coalesce(pull_progress ->> 'claimedAt', '') <> ''`)
    .where('updated_at', '>', new Date(Date.now() - PULL_ABANDONED_MS))
    .first('migration_job_id');
  return Boolean(row);
}

async function isCancelled(knex: Knex, tenant: string, migrationJobId: string): Promise<boolean> {
  const row = await tenantDb(knex, tenant)
    .table('migration_jobs')
    .where({ migration_job_id: migrationJobId })
    .first('state');
  return row?.state === 'cancelled';
}

interface PullContextOptions {
  knex: Knex;
  tenant: string;
  migrationJobId: string;
  secrets: readonly string[];
  controller: AbortController;
  progress: MigrationPullProgress | null;
  outbound: PullOutboundPolicy;
  outboundAddresses: readonly string[];
}

/**
 * What the puller is given: a signal, a logger that cannot print a credential,
 * a checkpoint store on the job row, and a throttled progress callback.
 */
function pullContext(options: PullContextOptions): PullContext & { lastProgressAt: () => number } {
  const { knex, tenant, migrationJobId, secrets, controller } = options;
  const db = () => tenantDb(knex, tenant);
  let progress: MigrationPullProgress = options.progress
    ? { ...options.progress, phase: 'pulling', startedAt: options.progress.startedAt ?? new Date().toISOString() }
    : { phase: 'pulling', feeds: [], startedAt: new Date().toISOString() };
  let lastWrite = 0;
  let lastProgressAt = Date.now();

  const write = async (force: boolean): Promise<void> => {
    const now = Date.now();
    if (!force && now - lastWrite < PULL_PROGRESS_WRITE_MS) return;
    lastWrite = now;
    await db().table('migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .whereIn('state', ['connecting', 'pulling'])
      .update({ pull_progress: JSON.stringify(progress), updated_at: knex.fn.now() })
      .catch((error: unknown) => {
        logger.warn('[migration_pull] could not write progress', { tenant, migrationJobId, error });
      });
  };

  return {
    signal: controller.signal,
    outbound: options.outbound,
    outboundAddresses: options.outboundAddresses,
    logger: createRedactingLogger(secrets, {
      info: (message, fields) => logger.info(message, { tenant, migrationJobId, ...fields }),
      warn: (message, fields) => logger.warn(message, { tenant, migrationJobId, ...fields }),
      error: (message, fields) => logger.error(message, { tenant, migrationJobId, ...fields }),
    }),
    checkpoints: {
      load: async () => {
        const row = await db().table('migration_jobs').where({ migration_job_id: migrationJobId }).first('pull_progress');
        return parsePullProgress(row?.pull_progress)?.checkpoint ?? null;
      },
      save: async (checkpoint: PullCheckpoint) => {
        progress = { ...progress, checkpoint };
        lastProgressAt = Date.now();
        // A checkpoint is the one thing that must not be throttled away: it is
        // what a restart reads.
        await write(true);
      },
    },
    onProgress: async (feed: PullFeedProgress) => {
      // A report at all is the source answering, so it is what the idle watch
      // reads. Not a growing count: a batch whose records the options filter
      // out — every comment of an excluded board — stores nothing and is still
      // a round trip the source answered.
      lastProgressAt = Date.now();
      const feeds = [...progress.feeds];
      const index = feeds.findIndex((candidate) => candidate.feed === feed.feed);
      const existing: MigrationPullFeedStatus | undefined = index >= 0 ? feeds[index] : undefined;
      const updated: MigrationPullFeedStatus = {
        feed: feed.feed,
        fileName: feed.fileName,
        atSource: feed.atSource ?? existing?.atSource ?? null,
        selected: feed.selected ?? existing?.selected ?? null,
        received: feed.received,
        parts: feed.parts,
        state: feed.state,
      };
      if (index >= 0) feeds[index] = updated;
      else feeds.push(updated);
      progress = { ...progress, feeds };
      await write(feed.state === 'stored');
    },
    lastProgressAt: () => lastProgressAt,
  };
}

/**
 * FR25's failure, named by the watch that caused it.
 *
 * The idle watch aborts the same signal a cancel does, so every puller answers
 * it the only way it can — as a cancellation, or as an unreachable source if a
 * request was in flight. Both are untrue and both point the operator at the
 * wrong thing: nobody cancelled, and the source is reachable, it just stopped
 * talking. Only the watch knows that, so only the watch says it.
 */
function stalledPull(): PullError {
  return new PullError(
    'source_pull_stalled',
    `The source sent nothing for ${Math.round(PULL_IDLE_MS / 60_000)} minutes, so the pull was stopped`,
    { retryable: true },
  );
}

/** Abort a pull the source has told nothing for the idle period (FR25). */
function watchForIdleness(
  context: { lastProgressAt: () => number },
  controller: AbortController,
): { stop: () => void; stalled: () => boolean } {
  let stalled = false;
  const timer = setInterval(() => {
    if (Date.now() - context.lastProgressAt() <= PULL_IDLE_MS) return;
    stalled = true;
    controller.abort();
  }, Math.min(PULL_IDLE_MS, 60 * 1000));
  timer.unref?.();
  return { stop: () => clearInterval(timer), stalled: () => stalled };
}

/**
 * The hand-off (FR29): the stored parts become the job's source files, the
 * state becomes `uploaded`, and `migration_prepare` is scheduled. From here a
 * pulled job and an uploaded one are the same job.
 */
async function completePull(
  knex: Knex,
  tenant: string,
  userId: string,
  migrationJobId: string,
  parts: readonly StoredPullPart[],
  feeds: readonly { feed: string; fileName: string; records: number; parts: number }[],
  context: PullContext,
  address: string | null,
): Promise<void> {
  const db = () => tenantDb(knex, tenant);
  const row = await db().table('migration_jobs').where({ migration_job_id: migrationJobId }).first('pull_progress');
  const progress = parsePullProgress(row?.pull_progress) ?? { phase: 'pulling' as const, feeds: [] };
  const stored: MigrationPullProgress = {
    ...progress,
    phase: 'stored',
    feeds: progress.feeds.map((feed) => {
      const finished = feeds.find((candidate) => candidate.feed === feed.feed);
      return finished
        ? { ...feed, received: finished.records, parts: finished.parts, state: 'stored' as const }
        : feed;
    }),
    storedParts: [...parts],
    claimedAt: null,
    checkpoint: null,
    ...(address ? { addresses: [address] } : {}),
    finishedAt: new Date().toISOString(),
  };
  await db().table('migration_jobs')
    .where({ migration_job_id: migrationJobId, state: 'pulling' })
    .update({
      state: 'uploaded',
      source_file_ids: JSON.stringify(parts.map((part) => part.fileId)),
      pull_progress: JSON.stringify(stored),
      updated_at: knex.fn.now(),
    });

  try {
    const runner = await getJobRunner();
    await runner.scheduleJob(MIGRATION_PREPARE_JOB, {
      tenantId: tenant,
      userId,
      migrationJobId,
      metadata: { user_id: userId, migrationJobId },
    });
  } catch (error) {
    context.logger.error('[migration_pull] could not schedule preparation', {
      error: error instanceof Error ? error.message : String(error),
    });
    await db().table('migration_jobs')
      .where({ migration_job_id: migrationJobId, state: 'uploaded' })
      .update({
        state: 'failed',
        failure_code: 'scheduling_failed' satisfies MigrationFailureCode,
        error: 'The pulled files could not be handed to conversion',
        updated_at: knex.fn.now(),
      });
    throw error;
  }
}

async function failPull(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  error: unknown,
  secrets: readonly string[],
  parts: readonly StoredPullPart[],
): Promise<void> {
  const db = () => tenantDb(knex, tenant);
  const row = await db().table('migration_jobs').where({ migration_job_id: migrationJobId }).first('pull_progress');
  const progress = parsePullProgress(row?.pull_progress) ?? { phase: 'failed' as const, feeds: [] };
  const address = error instanceof PullError ? error.address : null;
  // A source error is where a credential most often reappears, so the message
  // is scrubbed before it is stored and before it is logged (FR18).
  const message = scrubSecrets(error instanceof Error ? error.message : String(error), secrets).slice(0, 2000);
  await db().table('migration_jobs')
    .where({ migration_job_id: migrationJobId })
    .whereIn('state', ['connecting', 'pulling'])
    .update({
      state: 'failed',
      failure_code: pullFailureCode(error),
      error: message,
      pull_progress: JSON.stringify({
        ...progress,
        phase: 'failed',
        // Recorded because the next attempt reads it: a failure this one asked
        // the runner to retry leaves the job claimable, a terminal one does not.
        retryable: error instanceof PullError && error.retryable,
        // The attempt is over, so it no longer holds the tenant's one pull.
        claimedAt: null,
        storedParts: [...parts],
        ...(address ? { failedFromAddress: address } : {}),
        finishedAt: new Date().toISOString(),
      }),
      completed_at: knex.fn.now(),
      updated_at: knex.fn.now(),
    })
    .catch((updateError: unknown) => {
      logger.error('[migration_pull] could not record the failure', { tenant, migrationJobId, updateError });
    });
}

function pullFailureCode(error: unknown): MigrationFailureCode {
  if (error instanceof PullError && isMigrationFailureCode(error.code)) return error.code;
  return 'source_pull_failed';
}

function parsePullOptions(raw: unknown): PullOptions {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const options = value as { since?: unknown; excludeBoards?: unknown };
  return {
    since: typeof options.since === 'string' ? options.since : null,
    excludeBoards: Array.isArray(options.excludeBoards) ? options.excludeBoards.map(String) : [],
  };
}

/**
 * The pull progress of an attempt that took a failed job back: working again,
 * with everything the failure wrote cleared. The checkpoint and the stored
 * parts are untouched — they are what makes it a resume rather than a restart.
 */
function resumedProgress(raw: unknown, phase: 'connecting' | 'pulling'): MigrationPullProgress {
  const progress = parsePullProgress(raw) ?? { phase, feeds: [] };
  return { ...progress, phase, retryable: false, failedFromAddress: null, finishedAt: null };
}

export function parsePullProgress(raw: unknown): MigrationPullProgress | null {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const progress = value as MigrationPullProgress;
  return { ...progress, feeds: Array.isArray(progress.feeds) ? progress.feeds : [] };
}
