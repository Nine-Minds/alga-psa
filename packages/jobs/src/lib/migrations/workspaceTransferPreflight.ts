import { stat } from 'node:fs/promises';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { AMP_COMPATIBILITY, AMP_LIMITS, AMP_WORKSPACE_TABLES, type AmpManifest } from '@alga-psa/migration-spec';
import { AmpSqliteReader, validateAmpPackage } from '@alga-psa/migration-sdk';
import { WORKSPACE_MAPPING } from './apply/workspaceMapping';
import { unsupportedWorkspaceBilling } from './workspaceBillingSupport';
import { assertWorkspacePackageBinding, workspacePackageDigest } from './workspaceProvenance';

export interface WorkspaceTransferIssue {
  code: string;
  entity?: string;
  fields?: string[];
  message: string;
  recovery: string;
}

export interface WorkspaceTransferPreflight {
  state: 'blocked' | 'ready';
  package: { sha256: string; bytes: number; manifest?: AmpManifest; rowCounts: Record<string, number | undefined> };
  destination: { targetTenant: string; reader: typeof AMP_COMPATIBILITY; resumeJobId?: string };
  limits: typeof AMP_LIMITS;
  /** Informational package claims; never used for authorization or admission. */
  declaredCapabilities: unknown;
  capabilities: { financialHistoryTransport: true; fullBillingRestore: false; activation: false };
  exclusions: { count: number; sample: Record<string, unknown>[] };
  issues: WorkspaceTransferIssue[];
}

/** Read-only installation preflight. This deliberately distinguishes a format
 * this reader understands from a transfer this destination can safely finish.
 * No uploaded capability/policy enables a server capability, creates a tenant,
 * or clears a blocker. The report is also useful before provisioning a target.
 */
export async function preflightWorkspaceTransfer(knex: Knex, packagePath: string, targetTenant: string): Promise<WorkspaceTransferPreflight> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetTenant)) {
    throw new Error('A fresh target tenant UUID is required');
  }
  const bytes = (await stat(packagePath)).size;
  const sha256 = await workspacePackageDigest(packagePath);
  const validation = validateAmpPackage(packagePath);
  const report: WorkspaceTransferPreflight = {
    state: 'blocked',
    package: { sha256, bytes, manifest: validation.manifest, rowCounts: validation.rowCounts },
    destination: { targetTenant, reader: AMP_COMPATIBILITY }, limits: AMP_LIMITS,
    declaredCapabilities: null,
    capabilities: { financialHistoryTransport: true, fullBillingRestore: false, activation: false },
    exclusions: { count: 0, sample: [] }, issues: [],
  };
  const issue = (code: string, message: string, recovery: string, extra: Partial<WorkspaceTransferIssue> = {}) => {
    report.issues.push({ code, message, recovery, ...extra });
  };
  if (!validation.valid || !validation.manifest) {
    for (const diagnostic of validation.diagnostics) {
      issue(diagnostic.code, diagnostic.message, 'Keep the original package. Use a compatible reader or generate a new export on a supported source release; do not relabel its format version.');
    }
    return report;
  }
  const manifest = validation.manifest;
  report.declaredCapabilities = manifest.capabilities_json ? JSON.parse(manifest.capabilities_json) : null;
  if (manifest.source_system !== 'alga-psa') {
    issue('TRANSFER_SOURCE_UNSUPPORTED', 'A full tenant transfer requires an Alga tenant-owner export.', 'Use ordinary partial import for other producers, or download a tenant-owner AMP export from the source Settings screen.');
  }
  if (manifest.source_instance_id?.toLowerCase() === targetTenant.toLowerCase()) {
    issue('TRANSFER_SOURCE_EQUALS_TARGET', 'The source and destination tenant identifiers are identical.', 'Provision a different, fresh destination.');
  }
  const own = tenantDb(knex, targetTenant);
  const existing = await own.table('tenants').first('tenant');
  if (existing) {
    const job = await own.table('migration_jobs').where({ package_sha256: sha256, created_target: true }).first();
    try {
      if (!job) throw new Error('No server-owned admission exists for this package and target');
      assertWorkspacePackageBinding(job, targetTenant, sha256, manifest);
      report.destination.resumeJobId = job.migration_job_id;
    } catch {
      issue('TRANSFER_TARGET_NOT_FRESH', 'The target exists and is not an admitted resume of this package.', 'Use the original package for an admitted resume, or provision a different fresh destination. Never clear or overwrite an unrelated tenant.');
    }
  }
  const reader = new AmpSqliteReader(packagePath);
  try {
    for (const exclusion of reader.readRows('exclusions')) {
      report.exclusions.count++;
      if (report.exclusions.sample.length < 100) report.exclusions.sample.push(exclusion);
      // Credential exclusion is expected; omitted business records or bytes are
      // not a successful full transfer. The package is descriptive, not authority.
      if (exclusion.reason !== 'secret' && exclusion.package_record_id !== 'cross-tenant-stores-excluded') {
        if (!report.issues.some(item => item.code === 'TRANSFER_EXCLUSIONS')) {
          issue('TRANSFER_EXCLUSIONS', 'The package declares business data or file exclusions.', 'Review the exclusion inventory. Re-export missing source records/files or use a release that supports those entities; do not remove the exclusions to claim a complete transfer.');
        }
      }
    }
    for (const entity of AMP_WORKSPACE_TABLES) {
      if (!validation.rowCounts[entity]) continue;
      const mapping = WORKSPACE_MAPPING[entity];
      if (!await knex.schema.hasTable(mapping.table)) {
        issue('TRANSFER_DOMAIN_MISSING', `The destination does not provision ${entity}.`, 'Install the required domain and migrations before retrying; product edition alone does not establish deployment or restore capability.', { entity });
        continue;
      }
      const columns = await knex(mapping.table).columnInfo();
      const missing = [...new Set(['tenant', mapping.key, ...Object.values(mapping.columns)].filter(column => !columns[column]))];
      if (missing.length) issue('TRANSFER_FIELDS_MISSING', `The destination lacks mapped fields for ${entity}.`, 'Upgrade and migrate the destination to a compatible schema before retrying.', { entity, fields: missing });
    }
  } finally { reader.close(); }
  const unsupported = unsupportedWorkspaceBilling(validation.rowCounts);
  for (const entity of unsupported) {
    issue('TRANSFER_BILLING_NOT_APPLIED', `The destination carries ${entity} but cannot restore it.`, 'Keep the source and package. Use a destination release with billing appliers, balance reconciliation and activation controls.', { entity });
  }
  // Older packages and empty financial tables do not prove zero balances or
  // complete coverage. Current code cannot certify a full transfer at all.
  issue('TRANSFER_CAPABILITY_MISSING', 'Full billing restoration, reconciliation and authorized activation are not implemented on this destination.', 'Do not execute a production transfer. Keep the source active and retain the downloaded package until a destination release supports the complete transfer.');
  report.state = report.issues.length ? 'blocked' : 'ready';
  return report;
}
