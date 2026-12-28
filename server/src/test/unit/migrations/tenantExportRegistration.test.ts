import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TENANT_EXPORT_JOB_NAME } from '@/lib/migrations/types';

const read = (path: string) => readFileSync(resolve(__dirname, '../../../..', path), 'utf8');

/**
 * A job registered in one runner only is a job that silently never runs in the
 * other edition: pg-boss serves Community, the Temporal worker serves Enterprise.
 */
describe('tenant_export handler registration', () => {
  it('is registered on the pg-boss job-handler registry', () => {
    const source = read('src/lib/jobs/registerAllHandlers.ts');
    expect(source).toContain('TENANT_EXPORT_JOB_NAME');
    expect(source).toContain('handleTenantExportJob');
  });

  it('is registered on the legacy scheduler the same way migration_apply is', () => {
    const source = read('src/lib/jobs/index.ts');
    expect(source).toContain('registerJobHandler<TenantExportJobData>(TENANT_EXPORT_JOB_NAME, async job => {');
    expect(source).toContain('await handleTenantExportJob(job);');
  });

  // Without it an export still completes, but lists every invoice it would have to render as one without a PDF.
  it('loads a renderer for the missing invoice PDFs in every process that runs it', () => {
    for (const path of ['src/lib/jobs/registerAllHandlers.ts', 'src/lib/jobs/index.ts']) {
      expect(read(path), path).toMatch(/await import\('@alga-psa\/billing\/services\/invoicePdfExportRenderer'\);\s+await handleTenantExportJob\(/);
    }
    expect(read('../ee/temporal-workflows/src/activities/job-activities.ts')).toMatch(/registerForwardedInvoicePdfExport\(\);\s+await handleTenantExportJob\(/);
  });

  it('runs in the Temporal worker itself and is not forwarded to the server', () => {
    const source = read('../ee/temporal-workflows/src/activities/job-activities.ts');
    expect(source).toContain(`const TENANT_EXPORT_JOB = '${TENANT_EXPORT_JOB_NAME}'`);
    expect(source).toContain('registerJobHandlerForActivities(TENANT_EXPORT_JOB');
    expect(source).not.toContain('registerForwardedJobHandler(TENANT_EXPORT_JOB');
  });
});
