/**
 * `migration_stage` — the staging half of preparation (phase 1).
 *
 * `migration_prepare` converts and validates off the web process; copying the
 * validated rows into Postgres staging is comparatively cheap (the benchmark
 * reads the incident-shaped package back in 653 ms, under 0.2 % of its
 * conversion) and it is all database work, so it stays on the server for now —
 * in Enterprise the Temporal worker forwards this job rather than running it.
 * Phase 2 moves it into the worker and this hand-off goes away.
 *
 * What makes the hand-off safe is the checksum: staging does not re-validate,
 * it re-hashes. The validation result travels with the job, and
 * `MigrationStager` refuses it unless the stored package still hashes to the
 * digest it was produced from.
 */
import type { Knex } from 'knex';
import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import type { AmpValidationResult } from '@alga-psa/migration-sdk';
import { MigrationStager, PackageChecksumMismatchError } from '@/lib/migrations/MigrationStager';
import type { MigrationFailureCode } from '@alga-psa/jobs/lib/migrations/migrationFailure';
import { withPackageFile } from '@alga-psa/jobs/lib/migrations/packageFile';

export interface MigrationStageJobData extends Record<string, unknown> {
  tenantId: string;
  userId: string;
  migrationJobId: string;
  /** Digest the validation result below was produced from. */
  packageSha256: string;
  validation: AmpValidationResult & { diagnosticCount?: number };
}

export async function handleMigrationStageJob(_jobId: string, data: MigrationStageJobData): Promise<void> {
  const { tenantId, migrationJobId } = data ?? ({} as MigrationStageJobData);
  if (!tenantId) throw new Error('tenantId is required in job payload');
  if (!migrationJobId) throw new Error('migrationJobId is required in job payload');
  if (!data.packageSha256) throw new Error('packageSha256 is required in job payload');

  await runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex(tenantId);
    const job = await tenantDb(knex, tenantId)
      .table('migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .first<{ state: string; source_file_id: string | null; package_sha256: string | null } | undefined>();
    if (!job) throw new Error(`Migration job ${migrationJobId} was not found for tenant ${tenantId}`);
    // Only a job waiting to be staged is staged. A repeat delivery of an
    // already-staged job does nothing (FR13), and a job that has moved on
    // (configured, applying) is never restaged behind the operator's back.
    if (job.state !== 'inspecting') {
      logger.info('[migration_stage] nothing to stage', { tenant: tenantId, migrationJobId, state: job.state });
      return;
    }
    if (!job.source_file_id) throw new Error(`Migration job ${migrationJobId} has no stored package to stage`);

    try {
      const staged = await withPackageFile(job.source_file_id, async (packagePath) =>
        new MigrationStager(knex, tenantId).stage(migrationJobId, packagePath, {
          validation: {
            valid: data.validation.valid,
            diagnostics: data.validation.diagnostics ?? [],
            rowCounts: data.validation.rowCounts ?? {},
            ...(data.validation.manifest ? { manifest: data.validation.manifest } : {}),
          },
          packageSha256: data.packageSha256,
        }));
      logger.info('[migration_stage] staged', {
        tenant: tenantId, migrationJobId, rejected: staged.rejected, counts: staged.stagedCounts,
      });
    } catch (error) {
      await recordFailure(knex, tenantId, migrationJobId,
        error instanceof PackageChecksumMismatchError ? 'checksum_mismatch' : 'staging_failed', error);
      throw error;
    }
  });
}

async function recordFailure(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  code: MigrationFailureCode,
  error: unknown,
): Promise<void> {
  await tenantDb(knex, tenant)
    .table('migration_jobs')
    .where({ migration_job_id: migrationJobId, state: 'inspecting' })
    .update({
      state: 'failed',
      failure_code: code,
      failure_diagnostics: null,
      error: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
      updated_at: knex.fn.now(),
    })
    .catch((updateError) => {
      logger.error('[migration_stage] could not record the failure', { tenant, migrationJobId, updateError });
    });
}
