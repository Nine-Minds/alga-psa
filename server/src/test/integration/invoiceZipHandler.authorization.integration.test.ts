/**
 * The invoice ZIP job checks its requester itself: real handler, real job
 * records, real authorization kernel and real Postgres. PDF rendering, archive
 * building and file storage are spies.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runWithApiKeyUser } from '@alga-psa/auth';
import { registerJobEnqueuer } from '@alga-psa/core';
import { tenantDb } from '@alga-psa/db';
import { Document as DocumentModel, DocumentAssociation } from '@alga-psa/documents/models';
import { StorageService } from '@alga-psa/storage/StorageService';
import { PDFGenerationService } from '@alga-psa/billing/services';
import { scheduleInvoiceZipAction } from '@alga-psa/billing/actions/invoiceJobActions';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { seedInvoiceZipFixture, type InvoiceZipFixture } from '../../../test-utils/invoiceZipFixture';
import { JobService } from '../../services/job.service';
import { ZipGenerationService } from '../../services/zip-generation.service';
import { JobStatus } from '../../types/job';
import { InvoiceZipJobHandler, type InvoiceZipJobData } from '../../lib/jobs/handlers/invoiceZipHandler';
import { JobHandlerRegistry } from '../../lib/jobs/jobHandlerRegistry';
import { registerMaintenanceJobSubscriber } from '../../lib/eventBus/subscribers/maintenanceJobSubscriber';

const bus = vi.hoisted(() => ({ handler: null as null | ((event: unknown) => Promise<void>) }));

vi.mock('../../lib/eventBus/index', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getEventBus: () => ({
    subscribe: async (_channel: string, handler: (event: unknown) => Promise<void>) => { bus.handler = handler; },
    unsubscribe: async () => undefined,
  }),
}));
// Only the forwarded-job path is under test; the maintenance schedules are not set up.
vi.mock('../../lib/jobs/runMaintenanceJobExclusive', () => ({
  prepareMaintenanceRegistry: async () => undefined,
  runMaintenanceJobExclusive: async () => undefined,
}));

const HOOK_TIMEOUT = 900_000;

describe('invoice ZIP job access (real kernel, real DB)', () => {
  let db: Knex;
  let fx: InvoiceZipFixture;
  const jobService = new JobService({} as any);
  const handler = new InvoiceZipJobHandler(jobService, {} as StorageService);

  beforeAll(async () => {
    db = await createTestDbConnection({ runSeeds: false });
    fx = await seedInvoiceZipFixture(db);
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy();
  });

  const spies = {} as {
    render: ReturnType<typeof vi.spyOn>;
    zip: ReturnType<typeof vi.spyOn>;
    upload: ReturnType<typeof vi.spyOn>;
    insert: ReturnType<typeof vi.spyOn>;
    status: ReturnType<typeof vi.spyOn>;
  };
  const zipPath = path.join(os.tmpdir(), `invoice-zip-access-${uuidv4()}.zip`);

  beforeEach(() => {
    spies.render = vi.spyOn(PDFGenerationService.prototype, 'generateAndStore')
      .mockResolvedValue({ file_id: uuidv4(), storage_path: 'test/invoice.pdf' } as any);
    spies.zip = vi.spyOn(ZipGenerationService.prototype, 'generateZipFromFileRecords')
      .mockImplementation(async () => {
        await fs.writeFile(zipPath, 'test');
        return zipPath;
      });
    spies.upload = vi.spyOn(StorageService, 'uploadFile')
      .mockResolvedValue({ file_id: uuidv4(), storage_path: 'test/bundle.zip', file_size: 4 } as any);
    spies.insert = vi.spyOn(DocumentModel, 'insert').mockResolvedValue(undefined as any);
    vi.spyOn(DocumentAssociation, 'create').mockResolvedValue(undefined as any);
    spies.status = vi.spyOn(jobService, 'updateJobStatus');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(zipPath, { force: true });
  });

  const insertJob = async (metadata: Record<string, unknown> = {}) => {
    const jobId = uuidv4();
    await tenantDb(db, fx.tenant).table('jobs').insert({
      tenant: fx.tenant, job_id: jobId, type: 'invoice_zip', status: JobStatus.Queued,
      metadata: JSON.stringify({ stepResults: [], ...metadata }), created_at: new Date(), updated_at: new Date(),
    });
    return jobId;
  };
  const jobData = (jobId: string, userId: string, invoiceIds: string[]): InvoiceZipJobData => ({
    jobServiceId: jobId,
    tenantId: fx.tenant,
    requesterId: userId,
    invoiceIds,
    steps: [
      ...invoiceIds.map((invoiceId) => ({
        stepName: 'Process Invoice', type: 'invoice_processing', metadata: { invoiceId, tenantId: fx.tenant },
      })),
      { stepName: 'Create ZIP Archive', type: 'zip_creation', metadata: { tenantId: fx.tenant } },
    ],
    metadata: { user_id: userId, invoice_count: invoiceIds.length, tenantId: fx.tenant },
  });
  const count = async (table: string) => {
    const row = await tenantDb(db, fx.tenant).table(table).count({ count: '*' }).first();
    return Number((row as any).count);
  };
  const storedRows = async () => [await count('documents'), await count('external_files')];

  /** The job failed without rendering, archiving or recording anything. */
  const expectNothingProduced = async (jobId: string, before: number[], invoiceIds: string[]) => {
    expect(spies.render).not.toHaveBeenCalled();
    expect(spies.zip).not.toHaveBeenCalled();
    expect(spies.upload).not.toHaveBeenCalled();
    expect(spies.insert).not.toHaveBeenCalled();
    expect(await storedRows()).toEqual(before);

    const job = await tenantDb(db, fx.tenant).table('jobs').where({ job_id: jobId }).first();
    expect(job.status).toBe(JobStatus.Failed);
    const details = await tenantDb(db, fx.tenant).table('job_details').where({ job_id: jobId });
    expect(details).toEqual([]);
    // The error handed to the job record names neither an invoice nor a cause.
    expect(spies.status).toHaveBeenLastCalledWith(jobId, JobStatus.Failed, expect.objectContaining({
      error: 'Failed to create invoice bundle: Permission denied: invoice access denied',
    }));
    const stored = JSON.stringify(job);
    for (const invoiceId of invoiceIds) expect(stored).not.toContain(invoiceId);
  };

  const expectRefused = async (userId: string, invoiceIds: string[]) => {
    const jobId = await insertJob();
    const before = await storedRows();
    await expect(handler.handleInvoiceZipJob(jobId, jobData(jobId, userId, invoiceIds)))
      .rejects.toThrow('Permission denied: invoice access denied');
    await expectNothingProduced(jobId, before, invoiceIds);
  };

  it('refuses narrowed staff an out-of-scope invoice', async () => {
    await expectRefused(fx.ids.narrowed, [fx.invoices.b1]);
  });

  it('renders nothing for in-scope invoices listed before an out-of-scope one', async () => {
    await expectRefused(fx.ids.narrowed, [fx.invoices.a1, fx.invoices.b1]);
  });

  it('refuses a portal requester, including for their own client\'s invoice', async () => {
    await expectRefused(fx.ids.portal, [fx.invoices.a1]);
  });

  it('refuses another tenant\'s invoice', async () => {
    await expectRefused(fx.ids.staff, [fx.invoices.a1, fx.invoices.otherTenant]);
  });

  it('refuses when access is removed between queueing and running', async () => {
    const enqueue = vi.fn(async () => ({ jobId: 'queued', scheduledJobId: 'scheduled' }));
    registerJobEnqueuer(enqueue);
    const user = await fx.userFor(fx.ids.narrowed);
    await runWithApiKeyUser(user, () => scheduleInvoiceZipAction([fx.invoices.a1]));
    const queued = (enqueue.mock.calls as unknown as Array<[string, InvoiceZipJobData]>)[0][1];
    const jobId = await insertJob();
    const before = await storedRows();

    await fx.setPortfolio([fx.clients.b]);
    try {
      await expect(handler.handleInvoiceZipJob(jobId, { ...queued, jobServiceId: jobId }))
        .rejects.toThrow('Permission denied: invoice access denied');
      await expectNothingProduced(jobId, before, [fx.invoices.a1]);
    } finally {
      await fx.setPortfolio([fx.clients.a]);
    }
  });

  it('produces the archive for narrowed staff, owned by the user who was checked', async () => {
    const jobId = await insertJob();
    const data = jobData(jobId, fx.ids.narrowed, [fx.invoices.a1]);
    // The acting user then comes from metadata alone.
    delete (data as Partial<InvoiceZipJobData>).requesterId;

    await handler.handleInvoiceZipJob(jobId, data);

    expect(spies.render).toHaveBeenCalledWith(expect.objectContaining({ userId: fx.ids.narrowed }));
    expect(spies.upload).toHaveBeenCalledWith(
      fx.tenant, expect.anything(), expect.any(String), expect.objectContaining({ uploaded_by_id: fx.ids.narrowed }),
    );
    expect(spies.insert).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ user_id: fx.ids.narrowed, created_by: fx.ids.narrowed }),
    );
    const job = await tenantDb(db, fx.tenant).table('jobs').where({ job_id: jobId }).first();
    expect(job.status).toBe(JobStatus.Completed);
  });

  it('refuses the same way when the job is forwarded through the maintenance subscriber', async () => {
    JobHandlerRegistry.register<any>({
      name: 'invoice_zip',
      handler: async (jobId, data) => handler.handleInvoiceZipJob(jobId, data),
    }, { includeInSchedule: false } as any);
    await registerMaintenanceJobSubscriber();
    const executionId = uuidv4();
    const jobId = await insertJob({ serverExecution: { executionId, status: 'queued' } });
    const before = await storedRows();

    await expect(bus.handler!({
      id: uuidv4(),
      eventType: 'MAINTENANCE_JOB_REQUESTED',
      timestamp: new Date().toISOString(),
      payload: {
        tenantId: fx.tenant,
        occurredAt: new Date().toISOString(),
        jobName: 'invoice_zip',
        jobId,
        executionId,
        data: jobData(jobId, fx.ids.narrowed, [fx.invoices.b1]),
      },
    })).rejects.toThrow('Permission denied: invoice access denied');

    expect(spies.render).not.toHaveBeenCalled();
    expect(spies.upload).not.toHaveBeenCalled();
    expect(await storedRows()).toEqual(before);
    const job = await tenantDb(db, fx.tenant).table('jobs').where({ job_id: jobId }).first();
    const metadata = typeof job.metadata === 'string' ? JSON.parse(job.metadata) : job.metadata;
    expect(metadata.serverExecution).toMatchObject({
      status: 'failed',
      error: 'Permission denied: invoice access denied',
    });
    expect(JSON.stringify(metadata)).not.toContain(fx.invoices.b1);
  });
});
