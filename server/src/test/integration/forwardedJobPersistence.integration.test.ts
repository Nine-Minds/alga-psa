import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getUserWithRoles, tenantDb } from '@alga-psa/db';
import { Document as DocumentModel } from '@alga-psa/documents/models';
import { StorageService } from '@alga-psa/storage/StorageService';
import { JobService } from '../../services/job.service';
import { JobStatus } from '../../types/job';
import { InvoiceZipJobHandler } from '../../lib/jobs/handlers/invoiceZipHandler';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createUser } from '../../../test-utils/testDataFactory';
import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';

describe('forwarded job persistence', () => {
  let db: Knex;
  const jobService = new JobService({} as any);
  const tenant = uuidv4();

  function tenantTable(table: string) {
    return tenantDb(db, tenant).table(table);
  }

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ runSeeds: false });
    await tenantDb(db, '__test_tenant_fixture__')
      .unscoped('tenants', 'forwarded job persistence fixture')
      .insert({ tenant, client_name: `Forwarded Job ${tenant.slice(0, 8)}`, email: `${tenant}@example.com` });
  });

  afterAll(async () => {
    if (db) {
      await tenantTable('job_details').where({ tenant }).del();
      await tenantTable('jobs').where({ tenant }).del();
      for (const table of ['user_roles', 'role_permissions', 'roles', 'permissions', 'users']) {
        await tenantTable(table).where({ tenant }).del();
      }
      await tenantDb(db, '__test_tenant_fixture__')
        .unscoped('tenants', 'forwarded job persistence cleanup')
        .where({ tenant }).del();
      await db.destroy();
    }
  });

  async function insertJob(
    metadata: Record<string, unknown>,
    status: JobStatus,
    type = 'invoice_email',
  ): Promise<string> {
    const jobId = uuidv4();
    await tenantTable('jobs').insert({
      tenant,
      job_id: jobId,
      type,
      status,
      metadata: JSON.stringify(metadata),
      created_at: new Date(),
      updated_at: new Date(),
    });
    return jobId;
  }

  async function getJob(jobId: string) {
    return tenantTable('jobs').where({ job_id: jobId }).first('status', 'metadata');
  }

  it('preserves a workflow timeout when a late handler writes progress and completion', async () => {
    const executionId = uuidv4();
    const jobId = await insertJob({
      serverExecution: { executionId, status: 'failed', error: 'delivery outcome is unknown' },
      stepResults: [],
    }, JobStatus.Failed);

    await jobService.updateJobStatus(jobId, JobStatus.Processing, {
      tenantId: tenant,
      forwardedExecutionId: executionId,
      stepResult: { step: 'invoice_email', status: 'started', details: 'late progress' },
    });
    let persisted = await getJob(jobId);
    let metadata = typeof persisted.metadata === 'string' ? JSON.parse(persisted.metadata) : persisted.metadata;
    expect(persisted.status).toBe(JobStatus.Failed);
    expect(metadata.serverExecution).toEqual({ executionId, status: 'failed', error: 'delivery outcome is unknown' });

    await jobService.updateJobStatus(jobId, JobStatus.Completed, {
      tenantId: tenant,
      forwardedExecutionId: executionId,
      details: 'late handler completion',
    });

    persisted = await getJob(jobId);
    metadata = typeof persisted.metadata === 'string' ? JSON.parse(persisted.metadata) : persisted.metadata;
    expect(persisted.status).toBe(JobStatus.Failed);
    expect(metadata.serverExecution).toEqual({ executionId, status: 'failed', error: 'delivery outcome is unknown' });
    expect(metadata.stepResults).toEqual([
      { step: 'invoice_email', status: 'started', details: 'late progress' },
    ]);
  });

  it('preserves a workflow failure across late ZIP progress and completion', async () => {
    const executionId = uuidv4();
    const jobId = await insertJob({
      serverExecution: { executionId, status: 'failed', error: 'ZIP delivery outcome is unknown' },
      stepResults: [],
    }, JobStatus.Failed, 'invoice_zip');
    const handler = new InvoiceZipJobHandler(jobService, {} as StorageService);
    const zipPath = path.join(os.tmpdir(), `forwarded-zip-${uuidv4()}.zip`);
    const updateJobStatus = jobService.updateJobStatus.bind(jobService);
    const persistedSnapshots: Array<{
      status: JobStatus;
      serverExecution: unknown;
      stepResults: unknown[];
    }> = [];
    const updateStatusSpy = vi.spyOn(jobService, 'updateJobStatus').mockImplementation(async (...args) => {
      await updateJobStatus(...args);
      const persisted = await getJob(jobId);
      const metadata = typeof persisted.metadata === 'string' ? JSON.parse(persisted.metadata) : persisted.metadata;
      persistedSnapshots.push({
        status: persisted.status,
        serverExecution: metadata.serverExecution,
        stepResults: metadata.stepResults,
      });
    });
    const uploadSpy = vi.spyOn(StorageService, 'uploadFile').mockResolvedValue({
      file_id: uuidv4(), storage_path: 'test/invoice-bundle.zip', file_size: 4,
    } as any);
    const documentInsertSpy = vi.spyOn(DocumentModel, 'insert').mockResolvedValue(undefined as any);
    (handler as any).zipService.generateZipFromFileRecords = async () => {
      await fs.writeFile(zipPath, 'test');
      return zipPath;
    };

    const requesterId = await createUser(db, tenant);
    await grantUserPermissions(db, tenant, requesterId, [{ resource: 'billing', action: 'read' }]);
    const requester = await getUserWithRoles(requesterId, tenant);

    try {
      await (handler as any).executeInvoiceZipJob(jobId, {
        jobServiceId: jobId,
        forwardedExecutionId: executionId,
        tenantId: tenant,
        requesterId,
        invoiceIds: [],
        steps: [{ stepName: 'Create ZIP', type: 'zip', metadata: { tenantId: tenant } }],
        metadata: { user_id: requesterId, invoice_count: 0, tenantId: tenant },
      }, requester);

      expect(uploadSpy).toHaveBeenCalledOnce();
      expect(documentInsertSpy).toHaveBeenCalledOnce();
      expect(persistedSnapshots).toHaveLength(3);
      for (const snapshot of persistedSnapshots) {
        expect(snapshot.status).toBe(JobStatus.Failed);
        expect(snapshot.serverExecution).toEqual({ executionId, status: 'failed', error: 'ZIP delivery outcome is unknown' });
      }
      expect(persistedSnapshots[0].stepResults).toEqual([
        { step: 'zip', status: 'started', details: 'Creating ZIP archive for 0 invoice(s)' },
      ]);
      expect(persistedSnapshots[1].stepResults).toEqual([
        { step: 'zip', status: 'started', details: 'Creating ZIP archive for 0 invoice(s)' },
        expect.objectContaining({
          step: 'zip',
          status: 'completed',
          file_id: expect.any(String),
          storage_path: 'test/invoice-bundle.zip',
        }),
      ]);
      expect(persistedSnapshots[2].stepResults).toEqual(persistedSnapshots[1].stepResults);
      const persisted = await getJob(jobId);
      expect(persisted.status).toBe(JobStatus.Failed);
    } finally {
      updateStatusSpy.mockRestore();
      uploadSpy.mockRestore();
      documentInsertSpy.mockRestore();
      await fs.rm(zipPath, { force: true });
    }
  });

  it('merges interleaved handler progress with a persisted execution outcome', async () => {
    const executionId = uuidv4();
    const jobId = await insertJob({
      serverExecution: { executionId, status: 'processing' },
      stepResults: [],
    }, JobStatus.Processing);

    await Promise.all([
      jobService.updateJobStatus(jobId, JobStatus.Processing, {
        tenantId: tenant,
        forwardedExecutionId: executionId,
        stepResult: { step: 'invoice_email', status: 'completed', details: 'PDF emailed' },
      }),
      jobService.recordForwardedJobOutcome(jobId, tenant, executionId, { status: 'completed' }),
    ]);

    const persisted = await getJob(jobId);
    const metadata = typeof persisted.metadata === 'string' ? JSON.parse(persisted.metadata) : persisted.metadata;
    expect(metadata.serverExecution).toMatchObject({ executionId, status: 'completed' });
    expect(metadata.stepResults).toEqual([
      { step: 'invoice_email', status: 'completed', details: 'PDF emailed' },
    ]);
    // Handler progress is not allowed to claim terminal job status; the
    // workflow's status transition remains authoritative.
    expect(persisted.status).toBe(JobStatus.Processing);
  });

  it('retains normal status transitions for non-forwarded jobs', async () => {
    const jobId = await insertJob({ stepResults: [] }, JobStatus.Queued);
    await jobService.updateJobStatus(jobId, JobStatus.Completed, {
      tenantId: tenant,
      details: 'ordinary job completed',
    });
    expect((await getJob(jobId)).status).toBe(JobStatus.Completed);
  });
});
