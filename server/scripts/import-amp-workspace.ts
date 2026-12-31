#!/usr/bin/env node
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { rm } from 'node:fs/promises';
import { parseArgs } from 'node:util';

// The server and jobs workspaces have different module formats. Resolve
// both through the same tsx loader and the server's source aliases.
const require = createRequire(import.meta.url);
const { values } = parseArgs({ options: {
  package: { type: 'string' }, tenant: { type: 'string' }, name: { type: 'string' }, email: { type: 'string' },
  'check-transfer': { type: 'boolean' }, transfer: { type: 'boolean' }, sha256: { type: 'string' },
  'upload-tenant': { type: 'string' }, 'upload-job': { type: 'string' },
  'activate-job': { type: 'string' }, 'reviewed-and-reconnected': { type: 'boolean' }, 'accept-not-carried': { type: 'boolean' }, help: { type: 'boolean' },
} });
const print = (result: unknown) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);

async function run() {
  if (values.help) {
    process.stdout.write(`Installation database owner only. Always supply --tenant <fresh UUID>.
--check-transfer --package <file.amp>    Read-only report. Exit 2 means blocked.
--transfer --sha256 <reviewed digest> --package <file.amp> --name <name> --email <email>
    Provision, stage and queue apply. Repeat with the same target and package to resume.
    Add --accept-not-carried once you have reviewed the report's "notCarried" list.
    For either operation, --upload-tenant <UUID> --upload-job <UUID> can replace --package.
--activate-job <UUID> --sha256 <digest> --reviewed-and-reconnected
    Reconcile again and lift suspension. Users and workflows stay disabled.
--package <file.amp> --name <name> --email <email>    Legacy workspace import.
`);
    return;
  }
  const tenant = values.tenant;
  if (!tenant || [values.transfer, values['check-transfer'], values['activate-job']].filter(Boolean).length > 1) throw new Error('Specify one operation and a target UUID');
  const { getAdminConnection } = require('@alga-psa/db/admin') as typeof import('@alga-psa/db/admin');
  const { AmpWorkspaceImportService } = require('../src/lib/migrations/AmpWorkspaceImportService') as typeof import('../src/lib/migrations/AmpWorkspaceImportService');
  const { destroyTenantConnection } = require('@alga-psa/db') as typeof import('@alga-psa/db');
  const db = await getAdminConnection();
  let directory: string | undefined;
  try {
    const service = new AmpWorkspaceImportService(db);
    await service.requireOwner();
    const digest = values.sha256;
    if ((values.transfer || values['activate-job']) && !digest?.match(/^[a-f0-9]{64}$/)) throw new Error('Supply the reviewed SHA-256 digest');
    if (values['activate-job']) {
      if (!values['reviewed-and-reconnected']) throw new Error('Review and reconnect the destination before activation');
      print(await service.activate(tenant, values['activate-job'], digest!));
      return;
    }
    let path = values.package && resolve(values.package);
    const uploadTenant = values['upload-tenant'], uploadJob = values['upload-job'];
    if (uploadTenant || uploadJob) {
      if (!uploadTenant || !uploadJob || path || !(values.transfer || values['check-transfer'])) throw new Error('Specify a single upload tenant and job for a transfer');
      const { tenantDb, runWithTenant } = require('@alga-psa/db') as typeof import('@alga-psa/db');
      const job = await tenantDb(db, uploadTenant).table('migration_jobs').where({
        migration_job_id: uploadJob, source_type: 'amp', created_target: false,
      }).where(job => job.where({ failure_code: 'transfer_handoff' }).orWhere({ entity_type: 'workspaces' })).first();
      if (!job?.source_file_id || !job.package_sha256) throw new Error('No validated transfer upload in this tenant');
      const { createAmpTemporaryDirectory } = require('@alga-psa/migration-sdk') as typeof import('@alga-psa/migration-sdk');
      const { downloadMigrationSources } = require('@alga-psa/jobs/lib/migrations/migrationSourceFiles') as typeof import('@alga-psa/jobs/lib/migrations/migrationSourceFiles');
      directory = createAmpTemporaryDirectory('package');
      const [file] = await runWithTenant(uploadTenant, () => downloadMigrationSources([{ fileId: job.source_file_id, name: 'transfer.amp' }], directory!));
      if (file.sha256 !== job.package_sha256) throw new Error('Stored package changed. Upload the original download again.');
      path = file.path;
    }
    if (!path) throw new Error('Package or validated upload required');
    if (values['check-transfer']) {
      const { preflightWorkspaceTransfer } = require('@alga-psa/jobs/lib/migrations/workspaceTransferPreflight') as typeof import('@alga-psa/jobs/lib/migrations/workspaceTransferPreflight');
      const report = await preflightWorkspaceTransfer(db, path, tenant);
      print(report);
      if (report.state !== 'ready') process.exitCode = 2;
      return;
    }
    if (!values.name || !values.email) throw new Error('Specify destination name and email');
    const result = await service.importPackage({ packagePath: path, targetTenant: tenant, name: values.name,
      email: values.email, transfer: values.transfer, expectedDigest: digest, acceptNotCarried: values['accept-not-carried'] });
    if (values.transfer && result.state === 'ready') {
      const { getJobRunner } = require('../src/lib/jobs/JobRunnerFactory') as typeof import('../src/lib/jobs/JobRunnerFactory');
      const { handleMigrationApplyJob } = require('@alga-psa/jobs/handlers/migrationApplyHandler') as typeof import('@alga-psa/jobs/handlers/migrationApplyHandler');
      const runner = await getJobRunner();
      try {
        await runner.start();
        await runner.registerHandler({
          name: 'migration_apply', retry: { maxAttempts: 3 }, timeoutMs: 3600000, workflowExecutionTimeoutMs: 46800000,
          handler: (id, data) => handleMigrationApplyJob({ id, data } as Parameters<typeof handleMigrationApplyJob>[0]),
        });
        const runnerId = await service.dispatch(tenant, result.migrationJobId, digest!, async payload =>
          (await runner.scheduleJob('migration_apply', { ...payload, metadata: { user_id: payload.userId, migrationJobId: payload.migrationJobId } })).jobId);
        print({ ...result, state: 'queued', runnerId });
      } finally { await runner.stop(); }
    } else {
      print(result);
      if (!['completed', 'applying', 'queued'].includes(result.state)) process.exitCode = 1;
    }
  } finally {
    try { if (directory) await rm(directory, { recursive: true, force: true }); }
    finally { await Promise.all([destroyTenantConnection(), db.destroy()]); }
  }
}
await run();
