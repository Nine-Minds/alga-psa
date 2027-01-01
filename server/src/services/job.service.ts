import { Knex } from 'knex';
import type { InvoiceEmailDeliverySummary } from '@alga-psa/jobs';
import { mergeInvoiceDeliverySummary } from '@alga-psa/jobs/lib/invoiceEmailDeliveryProgress';
import { JobScheduler } from '../lib/jobs/jobScheduler';
import { StorageService } from '@alga-psa/storage/StorageService';
import { JobStatus } from '../types/job';
import { createTenantKnex, runWithTenant } from 'server/src/lib/db';
import { getAdminConnection, tenantDb } from '@alga-psa/db';
import {
  claimForwardedJobExecution,
  recordForwardedJobExecutionOutcome,
  type ForwardedJobStatus,
} from '@alga-psa/jobs/lib/forwardedJobCompletion';

export interface JobStep {
  stepName: string;
  type: string;
  metadata: Record<string, unknown>;
}

export interface JobStepResult {
  step: string;
  status: 'started' | 'completed' | 'failed';
  deliveryOutcome?: InvoiceEmailDeliverySummary['results'][number]['status'];
  invoiceId?: string;
  file_id?: string;
  document_id?: string;
  storage_path?: string;
  recipientEmail?: string;
  error?: string;
  path?: string;
  client_id?: string;
  details?: string;
}

export interface JobHeader {
  id: string;
  type: string;
  status: JobStatus;
  createdAt: Date;
  metadata?: Record<string, unknown>;
}

export interface JobDetail {
  id: string;
  stepName: string;
  type: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  processedAt?: Date;
  retryCount: number;
  metadata?: Record<string, unknown>;
}

export interface JobData {
  id?: string;
  jobServiceId?: string;
  tenantId: string;
  jobName?: string;
  status?: JobStatus;
  scheduledJobId?: string | null;
  error?: string;
  steps?: JobStep[];
  stepResults?: JobStepResult[];
  [key: string]: any;
}

export type ScheduleType = 'immediate' | 'scheduled';

export interface ScheduleOptions {
  runAt?: Date;
}

export interface JobStatusUpdate {
  error?: any;
  tenantId: string;
  pgBossJobId?: string;
  stepResult?: JobStepResult;
  deliverySummary?: InvoiceEmailDeliverySummary;
  details?: string;
  /** Set by the server subscriber for a Temporal-forwarded handler. The
   * workflow owns jobs.status for these executions; handlers may still append
   * progress metadata, but cannot change the workflow's status. */
  forwardedExecutionId?: string;
}

export class JobService {
  private static instance: JobService | null = null;

  constructor(private storageService: StorageService) {}

  public static async create(): Promise<JobService> {
    if (!JobService.instance) {
      JobService.instance = new JobService(new StorageService());
    }
    return JobService.instance;
  }

  async createJob(
    jobName: string,
    data: Omit<JobData, 'jobName' | 'status'>,
    steps?: JobStep[]
  ): Promise<string> {
    const jobRecord = await this.createJobRecord({
      ...data,
      jobName,
      steps
    });
    return jobRecord.id!;
  }

  async createAndScheduleJob(
    jobName: string,
    data: JobData,
    scheduleType: ScheduleType = 'immediate',
    options?: ScheduleOptions
  ): Promise<{ jobRecord: JobData; scheduledJobId: string | null }> {
    // Create job record in the database
    const jobRecord = await this.createJobRecord({
      ...data,
      jobName
    });
    
    // Get job scheduler instance
    const scheduler = await JobScheduler.getInstance(this, this.storageService);
    let scheduledJobId: string | null = null;

    try {
      // Include jobServiceId in the data sent to pg-boss
      const jobData = {
        ...data,
        jobServiceId: jobRecord.id
      };

      switch (scheduleType) {
        case 'immediate':
          scheduledJobId = await scheduler.scheduleImmediateJob(jobName, jobData);
          break;
        case 'scheduled':
          if (!options?.runAt) {
            throw new Error('runAt is required for scheduled jobs');
          }
          scheduledJobId = await scheduler.scheduleScheduledJob(jobName, options.runAt, jobData);
          break;
      }

      // Update job record with the scheduled job ID
      if (scheduledJobId) {
        await this.updateJobRecord(jobRecord.id, { 
          scheduledJobId,
          status: JobStatus.Queued 
        }, data.tenantId);
        jobRecord.scheduledJobId = scheduledJobId;
        jobRecord.status = JobStatus.Queued;
      }
    } catch (error: any) {
      await this.updateJobRecord(jobRecord.id, { 
        error: error.message, 
        status: JobStatus.Failed 
      }, data.tenantId);
      throw error;
    }

    return { jobRecord, scheduledJobId };
  }

  async updateJobStatus(
    jobId: string, 
    status: JobStatus, 
    updates: JobStatusUpdate
  ): Promise<InvoiceEmailDeliverySummary | undefined> {
    const updateData: Partial<JobData> = {
      status,
      scheduledJobId: updates.pgBossJobId,
      deliverySummary: updates.deliverySummary,
    };
    updateData.forwardedExecutionId = updates.forwardedExecutionId;

    if (updates.error) {
      updateData.error = typeof updates.error === 'string' 
        ? updates.error 
        : updates.error.message || JSON.stringify(updates.error);
    }

    if (updates.stepResult) {
      updateData.stepResults = updateData.stepResults || [];
      updateData.stepResults.push(updates.stepResult);
    }

    if (updates.details) {
      updateData.details = updates.details;
    }

    return this.updateJobRecord(jobId, updateData, updates.tenantId);
  }

  /** Persist the server-side result of a Temporal-forwarded handler without
   * changing workflow-owned job status. The Temporal workflow remains the
   * authority for terminal/recurring status transitions. */
  async recordForwardedJobOutcome(
    jobId: string,
    tenantId: string,
    executionId: string,
    outcome: { status: 'completed' | 'failed'; error?: string },
  ): Promise<boolean> {
    const db = await getAdminConnection();
    return db.transaction(async (trx) => {
      await trx.raw('SELECT set_config(\'app.current_tenant\', ?, true)', [tenantId]);
      const table = tenantDb(trx, tenantId).table('jobs');
      const job = await table.where({ job_id: jobId }).forUpdate().first('metadata');
      if (!job) throw new Error(`Job with ID ${jobId} not found`);
      const metadata = job.metadata
        ? (typeof job.metadata === 'string' ? JSON.parse(job.metadata) : job.metadata)
        : {};
      const transition = recordForwardedJobExecutionOutcome(metadata, executionId, outcome);
      if (!transition.recorded) return false;
      await table.where({ job_id: jobId }).update({
        metadata: JSON.stringify(transition.metadata),
        updated_at: new Date(),
      });
      return true;
    });
  }

  /** Atomically move a forwarded run from queued to processing. Only the event
   * delivery that wins this row-locked transition may invoke the handler. */
  async claimForwardedJobExecution(
    jobId: string,
    tenantId: string,
    executionId: string,
  ): Promise<{ claimed: boolean; status?: ForwardedJobStatus }> {
    const db = await getAdminConnection();
    return db.transaction(async (trx) => {
      await trx.raw('SELECT set_config(\'app.current_tenant\', ?, true)', [tenantId]);
      const table = tenantDb(trx, tenantId).table('jobs');
      const job = await table.where({ job_id: jobId }).forUpdate().first('metadata');
      if (!job) throw new Error(`Job with ID ${jobId} not found`);
      const metadata = job.metadata
        ? (typeof job.metadata === 'string' ? JSON.parse(job.metadata) : job.metadata)
        : {};
      const transition = claimForwardedJobExecution(metadata, executionId);
      if (transition.claimed) {
        await table.where({ job_id: jobId }).update({
          metadata: JSON.stringify(transition.metadata),
          updated_at: new Date(),
        });
      }
      return { claimed: transition.claimed, status: transition.status };
    });
  }

  async getForwardedJobExecution(jobId: string, tenantId: string): Promise<{
    executionId: string;
    status: ForwardedJobStatus;
    error?: string;
  } | undefined> {
    return runWithTenant(tenantId, async () => {
      const { knex } = await createTenantKnex();
      const job = await tenantDb(knex, tenantId).table('jobs')
        .where({ job_id: jobId }).first('metadata');
      if (!job) return undefined;
      const metadata = job.metadata
        ? (typeof job.metadata === 'string' ? JSON.parse(job.metadata) : job.metadata)
        : {};
      const execution = metadata.serverExecution;
      if (typeof execution?.executionId !== 'string') return undefined;
      return {
        executionId: execution.executionId,
        status: execution.status,
        ...(typeof execution.error === 'string' ? { error: execution.error } : {}),
      };
    });
  }

  async getJobDetails(jobId: string, knexOrTrx?: Knex | Knex.Transaction): Promise<JobDetail[]> {
    const db = knexOrTrx || (await createTenantKnex()).knex;
    const job = await tenantDb(db, '__job_details_tenant_discovery__')
      .unscoped<{ tenant: string }>(
        'jobs',
        'job details lookup resolves the tenant from job_id before reading job_details'
      )
      .where('job_id', jobId)
      .first('tenant');

    if (!job?.tenant) {
      return [];
    }

    // Get job details from job_details table with correct column names
    const details = await tenantDb(db, job.tenant).table<any>('job_details')
      .select(
        'detail_id as id',
        'step_name as stepName',
        'step_name as type', // Using step_name for type since there's no type column
        'status',
        'processed_at as processedAt',
        'retry_count as retryCount',
        'metadata'
      )
      .where('job_id', jobId)
      .orderBy('processed_at', 'asc');

    return details.map(detail => ({
      ...detail,
      metadata: detail.metadata ?
        (typeof detail.metadata === 'string' ? JSON.parse(detail.metadata) : detail.metadata)
        : undefined
    }));
  }

  private async createJobRecord(data: Partial<JobData>): Promise<JobData> {
    if (!data.tenantId) {
      throw new Error('Tenant ID is required for job creation');
    }
    const tenantId = data.tenantId;
    return await runWithTenant(tenantId, async () => {
      const { knex } = await createTenantKnex();
      
      // Ensure metadata is properly stringified
      const metadataObj = {
        ...data.metadata,
        scheduledJobId: data.scheduledJobId,
        stepResults: data.stepResults || []
      };
  
      const jobRecord = {
        tenant: tenantId,
        type: data.jobName,
        status: JobStatus.Pending,
        metadata: typeof metadataObj === 'string' ? metadataObj : JSON.stringify(metadataObj),
        created_at: new Date(),
        user_id: data.metadata?.user_id
      };

      const [inserted] = await tenantDb(knex, tenantId).table('jobs')
        .insert(jobRecord)
        .returning('*');

      const metadata = inserted.metadata ?
        (typeof inserted.metadata === 'string' ? JSON.parse(inserted.metadata) : inserted.metadata)
        : {};

      return {
        id: inserted.job_id,
        tenantId: inserted.tenant,
        jobName: inserted.type,
        status: inserted.status,
        scheduledJobId: metadata.scheduledJobId,
        metadata: metadata,
        stepResults: metadata.stepResults || [],
        createdAt: inserted.created_at
      };
    });
  }

  async createJobDetail(jobId: string, stepName: string, status: 'pending' | 'processing' | 'completed' | 'failed', metadata?: Record<string, unknown>): Promise<string> {
    const { knex } = await createTenantKnex();
    
    // Get the tenant ID from the job record
    const job = await tenantDb(knex, '__job_detail_create_tenant_discovery__')
      .unscoped<{ tenant: string }>(
        'jobs',
        'job detail creation resolves the tenant from job_id before inserting job_details'
      )
      .where('job_id', jobId)
      .first('tenant');
      
    if (!job) {
      throw new Error(`Job with ID ${jobId} not found`);
    }

    const [detail] = await tenantDb(knex, job.tenant).table('job_details')
      .insert({
        tenant: job.tenant,
        job_id: jobId,
        step_name: stepName,
        status,
        processed_at: new Date(),
        retry_count: 0,
        metadata: metadata ? JSON.stringify(metadata) : null,
        result: metadata ? JSON.stringify(metadata) : null // For backward compatibility
      })
      .returning('detail_id');

    return detail.detail_id;
  }

  async updateJobDetailRecord(detailId: string, status: 'pending' | 'processing' | 'completed' | 'failed', metadata?: Record<string, unknown>): Promise<void> {
    const { knex } = await createTenantKnex();
    
    const detail = await tenantDb(knex, '__job_detail_update_tenant_discovery__')
      .unscoped<{ tenant: string; retry_count: number }>(
        'job_details',
        'job detail update resolves the tenant from detail_id before updating job_details'
      )
      .where('detail_id', detailId)
      .first();
      
    if (!detail) {
      throw new Error(`Job detail with ID ${detailId} not found`);
    }

    await tenantDb(knex, detail.tenant).table('job_details')
      .where('detail_id', detailId)
      .whereRaw("(metadata->>'deliverySettled') IS DISTINCT FROM 'true'")
      .update({
        status,
        processed_at: new Date(),
        metadata: metadata ? JSON.stringify(metadata) : null,
        result: metadata ? JSON.stringify(metadata) : null, // For backward compatibility
        retry_count: status === 'failed' ? knex.raw('retry_count + 1') : detail.retry_count
      });
  }

  private async updateJobRecord(id: string | undefined, updates: Partial<JobData>, tenantId?: string): Promise<InvoiceEmailDeliverySummary | undefined> {
    if (!id) {
      throw new Error('Job ID is required for updates');
    }
    const resolvedTenant = tenantId || updates.tenantId;
    if (!resolvedTenant) {
      throw new Error('Tenant ID is required when updating a job record');
    }

    const db = await getAdminConnection();
    return db.transaction(async (trx) => {
      await trx.raw('SELECT set_config(\'app.current_tenant\', ?, true)', [resolvedTenant]);
      const table = tenantDb(trx, resolvedTenant).table('jobs');
      const currentJob = await table.where('job_id', id).forUpdate().first();
      if (!currentJob) throw new Error(`Job with ID ${id} not found`);

      const currentMetadata = currentJob.metadata
        ? (typeof currentJob.metadata === 'string' ? JSON.parse(currentJob.metadata) : currentJob.metadata)
        : {};
      // Serialize all metadata writers on the jobs row. In particular, a
      // progress append must merge the latest serverExecution outcome rather
      // than replace it with a stale snapshot.
      const deliverySummary = updates.deliverySummary
        ? mergeInvoiceDeliverySummary(currentMetadata.deliverySummary, updates.deliverySummary)
        : undefined;
      const updatedMetadata = {
        ...currentMetadata,
        scheduledJobId: updates.scheduledJobId ?? currentMetadata.scheduledJobId,
        ...(deliverySummary ? { deliverySummary } : {}),
        stepResults: [
          ...(currentMetadata.stepResults || []),
          ...(updates.stepResults || []).filter((step) => !currentMetadata.deliverySummary?.results.some(
            (result: InvoiceEmailDeliverySummary['results'][number]) =>
              result.invoiceId === step.invoiceId && result.settledByWorker &&
              (result.status === 'sent' || result.status === 'failed') && 'deliveryOutcome' in step,
          )),
        ],
      };
      const updateData: Record<string, any> = {
        updated_at: new Date(),
        metadata: JSON.stringify(updatedMetadata),
      };
      const isForwardedHandler = Boolean(updates.forwardedExecutionId);
      if (!isForwardedHandler) {
        updateData.status = updates.status === JobStatus.Failed && deliverySummary &&
          deliverySummary.failureCount < deliverySummary.results.length ? JobStatus.Completed : updates.status;
      }
      await table.where('job_id', id).update(updateData);
      return deliverySummary;
    });
  }
}
