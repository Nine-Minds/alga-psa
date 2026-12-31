import PgBoss, { Job } from 'pg-boss';
import logger from '@alga-psa/core/logger';
import { getPostgresConnection } from '@alga-psa/db';
import { runWithWriteOrigin } from '@alga-psa/db/writeOrigin';
import { JobService } from '../../../services/job.service';
import { StorageService } from '@alga-psa/storage/StorageService';
import { JobStatus } from '../../../types/job';
import { tenantDb } from '@alga-psa/db';
import {
  IJobRunner,
  JobHandlerConfig,
  ScheduleJobOptions,
  ScheduleJobResult,
  JobStatusInfo,
  BaseJobData,
  PgBossConfig,
} from '../interfaces';
import { createTenantKnex, runWithTenant } from '../../db';

/**
 * PG Boss implementation of the IJobRunner interface
 *
 * This class wraps the existing PG Boss job scheduler and provides
 * the unified IJobRunner interface. It maintains backward compatibility
 * with existing job handlers while enabling the abstraction layer.
 */
/**
 * pg-boss expires a job after 15 minutes by default and hands it to another
 * worker, which is fine for a job that cannot outlive that and wrong for one
 * that can: `migration_prepare` converts for hours, and a re-queued attempt
 * beside the live one would convert the same sources twice. A handler that
 * declares a longer `timeoutMs` gets it as its expiry; nothing gets less than
 * pg-boss's own default, so no existing job is cut shorter than it is today.
 */
const PGBOSS_DEFAULT_EXPIRY_MS = 15 * 60 * 1000;

function expiryFor(handler: JobHandlerConfig<any> | undefined): { expireInSeconds: number } | Record<string, never> {
  const declared = handler?.timeoutMs ?? 0;
  return declared > PGBOSS_DEFAULT_EXPIRY_MS ? { expireInSeconds: Math.ceil(declared / 1000) } : {};
}

export class PgBossJobRunner implements IJobRunner {
  private static instance: PgBossJobRunner | null = null;
  private boss: PgBoss;
  private jobService: JobService;
  private storageService: StorageService;
  private handlers: Map<string, JobHandlerConfig<any>> = new Map();
  private workerRegistrations = new Map<string, Promise<void>>();
  private isRunning: boolean = false;

  private constructor(
    boss: PgBoss,
    jobService: JobService,
    storageService: StorageService
  ) {
    this.boss = boss;
    this.jobService = jobService;
    this.storageService = storageService;
  }

  /**
   * Create a new PgBossJobRunner instance
   */
  public static async create(config?: PgBossConfig): Promise<PgBossJobRunner> {
    if (PgBossJobRunner.instance) {
      return PgBossJobRunner.instance;
    }

    try {
      const env = process.env.APP_ENV || 'development';
      const { host, port, user, database } = await getPostgresConnection();
      let { password } = await getPostgresConnection();

      logger.info('Initializing PgBossJobRunner with connection', {
        host,
        port,
        database,
        user,
      });

      // Ensure password is properly encoded for URL
      if (password) {
        password = encodeURIComponent(password);
      }

      const connectionString =
        config?.connectionString ??
        `postgres://${user}:${password}@${host}:${port}/${database}?application_name=${config?.applicationName ?? `pgboss_${env}`}`;

      const boss = new PgBoss({
        connectionString,
        retryLimit: config?.retryLimit ?? 3,
        retryBackoff: config?.retryBackoff ?? true,
      });

      boss.on('error', (error) => {
        logger.error('PgBossJobRunner error:', error);
      });

      await boss.start();

      const jobService = await JobService.create();
      const storageService = new StorageService();

      PgBossJobRunner.instance = new PgBossJobRunner(
        boss,
        jobService,
        storageService
      );

      logger.info('PgBossJobRunner initialized successfully');

      return PgBossJobRunner.instance;
    } catch (error) {
      logger.error('Failed to initialize PgBossJobRunner:', error);
      throw error;
    }
  }

  /**
   * Get the singleton instance (throws if not initialized)
   */
  public static getInstance(): PgBossJobRunner {
    if (!PgBossJobRunner.instance) {
      throw new Error(
        'PgBossJobRunner not initialized. Call PgBossJobRunner.create() first.'
      );
    }
    return PgBossJobRunner.instance;
  }

  /**
   * Reset the singleton instance (for testing)
   */
  public static reset(): void {
    PgBossJobRunner.instance = null;
  }

  getRunnerType(): 'pgboss' | 'temporal' {
    return 'pgboss';
  }

  async registerHandler<T extends BaseJobData>(config: JobHandlerConfig<T>): Promise<void> {
    if (this.handlers.has(config.name)) {
      logger.warn(`Job handler ${config.name} is already registered, replacing`);
    }

    // Queue creation and discovery can overlap outside application initialization.
    // Share both pending and successful workers; remove a failed attempt before
    // rejecting its waiters so a subsequent call can retry it.
    let registration = this.workerRegistrations.get(config.name);
    if (!registration) {
      registration = this.registerWorker(config).catch(error => {
        this.workerRegistrations.delete(config.name);
        throw error;
      });
      this.workerRegistrations.set(config.name, registration);
    }
    await registration;
    this.handlers.set(config.name, config);
    logger.info(`Registered job handler: ${config.name}`);
  }

  private async registerWorker<T extends BaseJobData>(config: JobHandlerConfig<T>): Promise<void> {
    // Register with PG Boss
    // Note: expireInSeconds is set per job when sending, not in work options
    const work = async (jobs: Job<T>[]) => {
      for (const job of jobs) {
        const startTime = Date.now();
        const jobData = job.data;

        try {
          logger.debug(`Processing job ${config.name}`, {
            jobId: job.id,
            tenantId: jobData.tenantId,
          });

          // Update status to processing if we have a jobServiceId
          if (jobData.jobServiceId) {
            await this.jobService.updateJobStatus(
              jobData.jobServiceId,
              JobStatus.Processing,
              { tenantId: jobData.tenantId, pgBossJobId: job.id }
            );
          }

          // Preserve the stable job service id for lifecycle updates, but also
          // pass the per-delivery pg-boss id so handlers can distinguish
          // recurring occurrences from retries of the same occurrence.
          const rawScheduledAt = (
            (job as unknown as { startAfter?: Date | string | null }).startAfter
            ?? (job as unknown as { startafter?: Date | string | null }).startafter
            ?? null
          );
          const parsedScheduledAt = rawScheduledAt ? new Date(rawScheduledAt) : null;
          const jobScheduledAt = parsedScheduledAt && !Number.isNaN(parsedScheduledAt.getTime())
            ? parsedScheduledAt.toISOString()
            : undefined;

          // Replacing a handler updates execution without creating another worker.
          const current = this.handlers.get(config.name) ?? config;
          await runWithWriteOrigin({ kind: 'system' }, () => current.handler(jobData.jobServiceId || job.id, {
            ...jobData,
            jobExecutionId: job.id,
            jobScheduledAt
          }));

          // Update status to completed. For cron-driven recurring jobs the
          // record represents the schedule (one row per schedule, not per
          // run), so return it to queued — leaving it completed would make
          // consumers that diff against the jobs table (e.g. the RMM polling
          // reconciler) believe the schedule no longer exists.
          if (jobData.jobServiceId) {
            await this.jobService.updateJobStatus(
              jobData.jobServiceId,
              (jobData as { jobRecurring?: boolean }).jobRecurring ? JobStatus.Queued : JobStatus.Completed,
              { tenantId: jobData.tenantId }
            );
          }

          logger.debug(`Job ${config.name} completed`, {
            jobId: job.id,
            duration: Date.now() - startTime,
          });
        } catch (error) {
          logger.error(`Job ${config.name} failed:`, {
            jobId: job.id,
            error: error instanceof Error ? error.message : String(error),
          });

          // Update status to failed
          if (jobData.jobServiceId) {
            await this.jobService.updateJobStatus(
              jobData.jobServiceId,
              JobStatus.Failed,
              {
                tenantId: jobData.tenantId,
                error: error instanceof Error ? error.message : String(error),
              }
            );
          }

          // Re-throw to let PG Boss handle retries
          throw error;
        }
      }
    };
    // One pg-boss worker runs one job at a time.
    for (let worker = 0; worker < (config.concurrency ?? 1); worker += 1) {
      await this.boss.work<T>(config.name, {}, work);
    }
  }

  /**
   * Check if a handler is registered for a job type
   */
  hasHandler(jobName: string): boolean {
    return this.handlers.has(jobName);
  }

  async scheduleJob<T extends BaseJobData>(
    jobName: string,
    data: T,
    options?: ScheduleJobOptions
  ): Promise<ScheduleJobResult> {
    if (!data.tenantId) {
      throw new Error('tenantId is required in job data');
    }

    // Validate handler exists
    if (!this.handlers.has(jobName)) {
      throw new Error(
        `No handler registered for job type: ${jobName}. Register a handler before scheduling jobs.`
      );
    }

    // Create job record in database
    const jobRecord = await this.createJobRecord(jobName, data, options);

    // Schedule with PG Boss
    await this.boss.createQueue(jobName);
    const externalId = await this.boss.send(jobName, {
      ...data,
      jobServiceId: jobRecord.jobId,
    }, expiryFor(this.handlers.get(jobName)));

    // Update job record with external ID
    if (externalId) {
      await this.updateJobExternalId(jobRecord.jobId, externalId, data.tenantId);
    }

    return {
      jobId: jobRecord.jobId,
      externalId,
    };
  }

  async scheduleJobAt<T extends BaseJobData>(
    jobName: string,
    data: T,
    runAt: Date,
    options?: ScheduleJobOptions
  ): Promise<ScheduleJobResult> {
    if (!data.tenantId) {
      throw new Error('tenantId is required in job data');
    }

    // Validate handler exists
    if (!this.handlers.has(jobName)) {
      throw new Error(
        `No handler registered for job type: ${jobName}. Register a handler before scheduling jobs.`
      );
    }

    // Create job record in database
    const jobRecord = await this.createJobRecord(jobName, data, options);

    // Schedule with PG Boss
    await this.boss.createQueue(jobName);
    const externalId = await this.boss.send(
      jobName,
      { ...data, jobServiceId: jobRecord.jobId },
      { startAfter: runAt }
    );

    // Update job record with external ID
    if (externalId) {
      await this.updateJobExternalId(jobRecord.jobId, externalId, data.tenantId);
    }

    return {
      jobId: jobRecord.jobId,
      externalId,
    };
  }

  async scheduleRecurringJob<T extends BaseJobData>(
    jobName: string,
    data: T,
    interval: string,
    options?: ScheduleJobOptions
  ): Promise<ScheduleJobResult> {
    if (!data.tenantId) {
      throw new Error('tenantId is required in job data');
    }

    // Validate handler exists
    if (!this.handlers.has(jobName)) {
      throw new Error(
        `No handler registered for job type: ${jobName}. Register a handler before scheduling jobs.`
      );
    }

    // Create singleton key for recurring jobs
    const singletonKey =
      options?.singletonKey ?? `${jobName}:${data.tenantId}`;

    // Check if this is a cron expression (contains spaces or asterisks)
    const isCronExpression = /\s/.test(interval) || interval.includes('*');

    // For cron schedules, PG Boss uses `name` as the queue identifier, so we
    // need a unique queue per schedule to support multiple schedules per job type.
    const queueName = isCronExpression ? singletonKey : jobName;

    // Create job record in database
    const jobRecord = await this.createJobRecord(queueName, data, {
      ...options,
      singletonKey,
      metadata: {
        ...options?.metadata,
        recurring: true,
        interval,
        jobName,
      },
    });

    // Ensure queue exists
    await this.boss.createQueue(queueName);

    let externalId: string | null = null;

    if (isCronExpression) {
      // Ensure a handler exists for this per-schedule queue.
      if (!this.handlers.has(queueName)) {
        const base = this.handlers.get(jobName);
        if (!base) {
          throw new Error(`No handler registered for job type: ${jobName}. Register a handler before scheduling jobs.`);
        }
        await this.registerHandler({ ...base, name: queueName });
      }

      // Use PG Boss schedule() for cron-based recurring jobs.
      const cronTz =
        options?.metadata && typeof (options.metadata as Record<string, unknown>).timezone === 'string'
          ? String((options.metadata as Record<string, unknown>).timezone).trim() || 'UTC'
          : 'UTC';
      try {
        await this.boss.schedule(
          queueName,
          interval,
          // jobRecurring tells the worker wrapper the record is a schedule
          // marker: run completions return it to queued instead of completed.
          { ...data, jobServiceId: jobRecord.jobId, jobRecurring: true },
          {
            retryLimit: 3,
            retryBackoff: true,
            tz: cronTz,
          }
        );
        externalId = queueName;
        logger.info('Created cron schedule for recurring job', {
          jobName,
          singletonKey: queueName,
          cronExpression: interval,
        });
      } catch (error) {
        // Schedule may already exist, which is okay
        if (
          error instanceof Error &&
          error.message.includes('already exists')
        ) {
          logger.info('Recurring job schedule already exists', {
            jobName,
            singletonKey: queueName,
          });
          externalId = queueName;
        } else {
          throw error;
        }
      }
    } else {
      // For interval strings like "24 hours", use send() with startAfter
      // This creates a one-time delayed job (handler should reschedule if needed)
      externalId = await this.boss.send(
        queueName,
        { ...data, jobServiceId: jobRecord.jobId },
        {
          startAfter: interval,
          retryLimit: 3,
          retryBackoff: true,
          singletonKey,
        }
      );

      if (!externalId) {
        logger.info('Recurring job already exists (singleton)', {
          jobName,
          singletonKey,
        });
      }
    }

    // Update job record with external ID
    if (externalId) {
      await this.updateJobExternalId(jobRecord.jobId, externalId, data.tenantId);
    }

    return {
      jobId: jobRecord.jobId,
      externalId,
    };
  }

  /**
   * Schedule a genuinely recurring, non-tenant job through pg-boss's durable
   * `schedule` table. The schedule is persisted (independent of this process)
   * and fires on its cron; the worker is registered from the already-registered
   * base handler, so a restart re-registers it without recreating the schedule.
   * Unlike {@link scheduleRecurringJob} it does not write a tenant-attributed
   * jobs tracker row, which a global sweep cannot satisfy.
   */
  async scheduleGlobalRecurringJob(
    jobName: string,
    interval: string,
    options: {
      scheduleId?: string;
      timezone?: string;
      data?: Record<string, unknown>;
      queuePolicy?: 'standard' | 'stately';
      expireInSeconds?: number;
    } = {},
  ): Promise<{ scheduleId: string }> {
    const base = this.handlers.get(jobName);
    if (!base) {
      throw new Error(
        `No handler registered for job type: ${jobName}. Register a handler before scheduling jobs.`,
      );
    }

    const scheduleId = options.scheduleId ?? `global-${jobName}`;
    // createQueue never changes the policy of an existing queue.
    await this.boss.createQueue(
      scheduleId,
      options.queuePolicy ? { name: scheduleId, policy: options.queuePolicy } : undefined,
    );
    await this.registerHandler({ ...base, name: scheduleId });

    const timezone = options.timezone?.trim() || 'UTC';
    await this.boss.schedule(scheduleId, interval, options.data ?? {}, {
      retryLimit: 3,
      retryBackoff: true,
      tz: timezone,
      ...(options.expireInSeconds !== undefined ? { expireInSeconds: options.expireInSeconds } : {}),
    });

    logger.info('Scheduled global recurring job', {
      jobName,
      scheduleId,
      cronExpression: interval,
      timezone,
    });

    return { scheduleId };
  }

  /** List the durable pg-boss schedules whose name starts with `prefix`. */
  async listGlobalRecurringJobs(prefix: string): Promise<Array<{ scheduleId: string; cron: string; timezone: string }>> {
    // pg-boss returns the whole schedule row (including `timezone`), which its typings omit.
    const schedules = (await this.boss.getSchedules()) as Array<{ name: string; cron: string; timezone?: string }>;
    return schedules
      .filter((schedule) => schedule.name.startsWith(prefix))
      .map((schedule) => ({ scheduleId: schedule.name, cron: schedule.cron, timezone: schedule.timezone ?? 'UTC' }));
  }

  /** Remove a schedule created by scheduleGlobalRecurringJob, and best-effort its queue. */
  async unscheduleGlobalRecurringJob(scheduleId: string): Promise<void> {
    await this.boss.unschedule(scheduleId);
    try {
      // Stop this process's worker first so it does not poll a deleted queue.
      await this.boss.offWork(scheduleId);
      await this.boss.deleteQueue(scheduleId);
    } catch (error) {
      logger.warn('Failed to delete queue of unscheduled global recurring job', {
        scheduleId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    this.handlers.delete(scheduleId);
    this.workerRegistrations.delete(scheduleId);
  }

  async cancelJob(jobId: string, tenantId: string): Promise<boolean> {
    try {
      // Get the external ID and job type from our database
      const { knex } = await createTenantKnex();
      const job = await runWithTenant(tenantId, async () => {
        return tenantDb(knex, tenantId).table('jobs')
          .where({ job_id: jobId })
          .first('external_id', 'status', 'type', 'metadata');
      });

      if (!job) {
        logger.warn(`Job not found for cancellation: ${jobId}`);
        return false;
      }

      const metadata = job.metadata
        ? typeof job.metadata === 'string'
          ? JSON.parse(job.metadata)
          : job.metadata
        : {};

      // If job is already completed or failed, cannot cancel. Recurring
      // records are exempt: they represent the schedule itself, which stays
      // cancellable no matter what the last run did.
      if (
        !metadata?.recurring &&
        (job.status === JobStatus.Completed || job.status === JobStatus.Failed)
      ) {
        logger.warn(`Cannot cancel job in status: ${job.status}`);
        return false;
      }

      // For cron schedules, external_id is the schedule name and must be removed via unschedule().
      if (metadata?.recurring) {
        if (typeof job.external_id === 'string' && job.external_id) {
          try {
            await this.boss.unschedule(job.external_id);
            try {
              await this.boss.deleteQueue(job.external_id);
            } catch {
              // Best-effort queue cleanup; ignore failures.
            }
          } catch (e) {
            logger.warn('Failed to unschedule recurring job', { jobId, tenantId, error: e });
          }
        }
        // A cancelled schedule is routine teardown, not a failure — closing it
        // as failed would trip failure metrics forever. Clear the schedule
        // pointer so repeat cancels (and reconcilers scanning for live
        // schedules) see this record as already torn down.
        await runWithTenant(tenantId, async () => {
          await tenantDb(knex, tenantId).table('jobs')
            .where({ job_id: jobId })
            .update({
              status: JobStatus.Completed,
              metadata: JSON.stringify({
                ...metadata,
                cancelReason: 'Schedule cancelled',
                cancelledAt: new Date().toISOString(),
              }),
              external_id: null,
              updated_at: new Date(),
            });
        });
        return true;
      } else {
        // Cancel in PG Boss if we have an external ID
        // pg-boss cancel() requires both queue name (type) and job ID (external_id)
        if (job.external_id && job.type) {
          await this.boss.cancel(job.type, job.external_id);
        }
      }

      // Update our database
      await this.jobService.updateJobStatus(jobId, JobStatus.Failed, {
        tenantId,
        error: 'Job cancelled by user',
      });

      return true;
    } catch (error) {
      logger.error('Failed to cancel job:', error);
      return false;
    }
  }

  async getJobStatus(
    jobId: string,
    tenantId: string
  ): Promise<JobStatusInfo | null> {
    try {
      const { knex } = await createTenantKnex();
      const job = await runWithTenant(tenantId, async () => {
        return tenantDb(knex, tenantId).table('jobs')
          .where({ job_id: jobId })
          .first();
      });

      if (!job) {
        return null;
      }

      const metadata = job.metadata
        ? typeof job.metadata === 'string'
          ? JSON.parse(job.metadata)
          : job.metadata
        : {};

      return {
        status: job.status as JobStatus,
        progress: metadata.progress,
        error: metadata.error,
        metadata,
        createdAt: job.created_at,
        startedAt: job.processed_at,
        completedAt:
          job.status === JobStatus.Completed || job.status === JobStatus.Failed
            ? job.updated_at
            : undefined,
      };
    } catch (error) {
      logger.error('Failed to get job status:', error);
      return null;
    }
  }

  async start(): Promise<void> {
    if (this.isRunning) {
      logger.warn('PgBossJobRunner is already running');
      return;
    }

    // PG Boss starts automatically in create(), but we mark it as running
    this.isRunning = true;
    logger.info('PgBossJobRunner started');
  }

  async stop(): Promise<void> {
    if (!this.isRunning) {
      return;
    }

    try {
      await this.boss.stop({ graceful: true });
      this.workerRegistrations.clear();
      this.isRunning = false;
      logger.info('PgBossJobRunner stopped');
    } catch (error) {
      logger.error('Error stopping PgBossJobRunner:', error);
      throw error;
    }
  }

  async isHealthy(): Promise<boolean> {
    try {
      // Simple health check - try to get queue info
      await this.boss.getQueueSize('health-check');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Get the underlying PG Boss instance for advanced operations
   * This is provided for backward compatibility with existing code
   */
  public getBoss(): PgBoss {
    return this.boss;
  }

  /**
   * Get the job service instance
   */
  public getJobService(): JobService {
    return this.jobService;
  }

  /**
   * Get the storage service instance
   */
  public getStorageService(): StorageService {
    return this.storageService;
  }

  // LEVERAGE: friction runner-recurring-tracker-row — scheduleRecurringJob inserts a new `jobs` row on every call, but boss.schedule upserts, so each boot leaves the previous row queued and the 'already exists' catch is dead; converge on the existing tracker row instead.
  /**
   * Create a job record in the database
   */
  private async createJobRecord(
    jobName: string,
    data: BaseJobData,
    options?: ScheduleJobOptions
  ): Promise<{ jobId: string }> {
    return runWithTenant(data.tenantId, async () => {
      const { knex } = await createTenantKnex();

      const metadata = {
        ...options?.metadata,
        singletonKey: options?.singletonKey,
        priority: options?.priority,
      };

      let userId: string | null = options?.userId ?? null;
      if (!userId) {
        const row = await tenantDb(knex, data.tenantId).table('users')
          .orderBy([{ column: 'created_at', order: 'asc' }])
          .first(['user_id']);
        userId = row?.user_id ? String(row.user_id) : null;
      }
      if (!userId) {
        throw new Error(`Unable to attribute job to a user for tenant ${data.tenantId}`);
      }

      const [inserted] = await tenantDb(knex, data.tenantId).table('jobs')
        .insert({
          tenant: data.tenantId,
          type: jobName,
          status: JobStatus.Pending,
          metadata: JSON.stringify(metadata),
          created_at: new Date(),
          user_id: userId,
          runner_type: 'pgboss',
        })
        .returning('job_id');

      return { jobId: inserted.job_id };
    });
  }

  /**
   * Update the external ID for a job record
   */
  private async updateJobExternalId(
    jobId: string,
    externalId: string,
    tenantId: string
  ): Promise<void> {
    await runWithTenant(tenantId, async () => {
      const { knex } = await createTenantKnex();
      await tenantDb(knex, tenantId).table('jobs')
        .where({ job_id: jobId })
        .update({
          external_id: externalId,
          status: JobStatus.Queued,
          updated_at: new Date(),
        });
    });
  }
}
