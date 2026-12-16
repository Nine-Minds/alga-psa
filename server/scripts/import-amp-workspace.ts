#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { package: { type: 'string' }, tenant: { type: 'string' }, name: { type: 'string' }, email: { type: 'string' }, 'check-transfer': { type: 'boolean' }, help: { type: 'boolean' } } });
if (values.help) {
  process.stdout.write('Import AMP into a fresh tenant (installation database owner only). Repeat the same package and tenant to resume.\n--package <workspace.amp> --tenant <new UUID> --name <workspace name> --email <owner email>\nUsers remain inactive, workflows paused, calendars cancelled, and connections require reauthorization.\n');
  process.stdout.write('--check-transfer --package <downloaded.amp> --tenant <new UUID>: read-only full-transfer preflight; emits JSON with versions, limits, exclusions and blockers. No tenant is provisioned. Exit 2 means blocked.\n');
} else {
  if (!values.package || !values.tenant || (!values['check-transfer'] && (!values.name || !values.email))) throw new Error('Package and fresh tenant UUID required; import also requires name and email');
  const { getAdminConnection } = await import('@alga-psa/db/admin');
  const { AmpWorkspaceImportService } = await import('../src/lib/migrations/AmpWorkspaceImportService');
  const db = await getAdminConnection();
  try {
    if (values['check-transfer']) {
      const { preflightWorkspaceTransfer } = await import('@alga-psa/jobs/lib/migrations/workspaceTransferPreflight');
      const report = await preflightWorkspaceTransfer(db, resolve(values.package), values.tenant);
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      if (report.state !== 'ready') process.exitCode = 2;
    } else {
      const result = await new AmpWorkspaceImportService(db).importPackage({ packagePath: resolve(values.package), targetTenant: values.tenant, name: values.name!, email: values.email! });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      if (result.state !== 'completed') process.exitCode = 1;
    }
  } finally { await db.destroy(); }
}
