'use server';

import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { AMP_LIMITS, AMP_WORKSPACE_TABLES } from '@alga-psa/migration-spec';
import { getUploadPolicy } from '@alga-psa/storage/config/storage';
import { getJobRunner } from '@/lib/jobs/JobRunnerFactory';
import { initializeJobRunner } from '@/lib/jobs/initializeJobRunner';
import { productArtifactFileIds } from '@alga-psa/storage/productArtifacts';
import { isTenantImportActiveError, unlessHeld } from '@alga-psa/jobs/lib/migrations/tenantHold';
import { CORE_ENTITY_TABLES } from '@alga-psa/jobs/lib/migrations/exportMemory';
import { ownRows } from '@alga-psa/jobs/lib/migrations/ownRows';
import { carriedAuditRows } from '@alga-psa/jobs/lib/migrations/auditEntries';
import { countInvoicePdfsToRender } from '@alga-psa/jobs/lib/migrations/invoicePdfs';
import { WORKSPACE_MAPPING } from './workspaceMapping';
import { TenantExportJobRepository, TenantExportSlotTakenError, reconcileTenantExportRunnerFailure, toTenantExportView } from '@alga-psa/jobs/lib/migrations/tenantExportJob';
import {
  STREAMED_EXPORT_ENTITIES,
  TENANT_EXPORT_JOB_NAME,
  summarizeTenantExportLimits,
  type TenantExportDetails,
  type TenantExportEstimate,
  type TenantExportFormat,
  type TenantExportJobRecord,
  type TenantExportList,
} from './types';

/** How many count queries run at once; an estimate must not monopolise the pool. */
const ESTIMATE_CONCURRENCY = 8;

async function requirePermission(action: 'read' | 'manage'): Promise<{ tenant: string; userId: string }> {
  const currentUser = await getCurrentUser();
  if (!currentUser) {
    throw new Error('No authenticated user found');
  }
  // An export is the whole book of business: client-portal users never see one.
  if (currentUser.user_type !== 'internal') {
    throw new Error('Permission denied for imports & exports');
  }
  const allowed = await hasPermission(currentUser, 'import_export', action);
  if (!allowed) {
    throw new Error('Permission denied for imports & exports');
  }
  if (!currentUser.tenant) {
    throw new Error('No tenant found');
  }
  return { tenant: currentUser.tenant, userId: currentUser.user_id };
}

/**
 * What an export would contain, so the dialog can say it before anything runs:
 * the record count per entity, the file bytes, and whether that fits the AMP
 * limits with files included.
 */
export async function estimateTenantExport(): Promise<TenantExportEstimate> {
  const { tenant } = await requirePermission('read');
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  const sources = new Map<string, string>();
  for (const [entity, table] of Object.entries(CORE_ENTITY_TABLES)) sources.set(entity, table);
  for (const entity of AMP_WORKSPACE_TABLES) sources.set(entity, WORKSPACE_MAPPING[entity].table);

  const entities: Array<{ entity: string; count: number }> = [];
  sources.delete('files');
  const pending = [...sources.entries()];
  while (pending.length > 0) {
    const batch = pending.splice(0, ESTIMATE_CONCURRENCY);
    const counted = await Promise.all(
      batch.map(async ([entity, table]) => {
        // An installation that does not provision a domain is not an error here;
        // the export declares the same omission as an exclusion.
        if (!(await knex.schema.hasTable(table))) return { entity, count: 0 };
        const query = ownRows(db, table);
        const row = await (entity === 'audit_entries' ? carriedAuditRows(query) : query).count({ count: '*' }).first();
        return { entity, count: Number(row?.count ?? 0) };
      })
    );
    entities.push(...counted.filter(item => item.count > 0));
  }

  // A stored export artifact is a file row the export itself never carries, so
  // the estimate must not promise its bytes either.
  const artifactFiles = [...await productArtifactFileIds(knex, tenant)];
  const tenantFiles = () => {
    const query = db.table('external_files').where({ is_deleted: false });
    return artifactFiles.length > 0 ? query.whereNotIn('file_id', artifactFiles) : query;
  };

  // Bytes are summed over the files that will actually travel. One file over
  // the per-attachment cap is excluded by the writer and declared, so charging
  // its bytes to the package total would refuse an export that fits.
  const fileTotals = await tenantFiles()
    .select(knex.raw('count(*)::int AS count'),
      knex.raw('coalesce(sum(file_size) FILTER (WHERE file_size <= ?), 0)::bigint AS bytes', [AMP_LIMITS.attachmentBytes]))
    .first();
  const oversizeFiles = await tenantFiles()
    .where('file_size', '>', AMP_LIMITS.attachmentBytes)
    .count({ count: '*' })
    .first();

  const fileCount = Number(fileTotals?.count ?? 0);
  if (fileCount) entities.push({ entity: 'files', count: fileCount });
  entities.sort((left, right) => right.count - left.count);
  const totalRows = entities.reduce((total, item) => total + item.count, 0);
  const fileBytes = Number(fileTotals?.bytes ?? 0);
  const oversizeFileCount = Number(oversizeFiles?.count ?? 0);

  const invoicePdfsToRender = await countInvoicePdfsToRender(knex, tenant);

  // An artifact also has to be storable: the provider's own per-file ceiling
  // (STORAGE_*_MAX_FILE_SIZE, 500 MiB by default) can be lower than the AMP
  // package limit, and it is the one that would refuse the finished export.
  const packageBytes = Math.min(AMP_LIMITS.packageBytes, (await getUploadPolicy()).maxFileSize);

  return {
    entities,
    totalRows,
    fileCount,
    fileBytes,
    invoicePdfsToRender,
    ...summarizeTenantExportLimits({
      totalRows,
      fileCount: fileCount + invoicePdfsToRender,
      fileBytes,
      oversizeFileCount,
      packageBytes,
      // The CSV bundle's own entries, which the AMP package does not have.
      entityCount: entities.length,
      largestEntity: entities.find(item => !STREAMED_EXPORT_ENTITIES.has(item.entity)),
      largestStreamedEntity: entities.find(item => STREAMED_EXPORT_ENTITIES.has(item.entity)),
    }),
  };
}

/**
 * Start an export. The job row is inserted first: the partial unique index is
 * the per-tenant slot, so a second concurrent start is refused by the database
 * rather than by a read-then-write race.
 */
export async function startTenantExport(input: {
  formats: TenantExportFormat[];
  includeFiles: boolean;
}): Promise<{ exportJobId: string } | { error: 'TENANT_IMPORT_ACTIVE' }> {
  const { tenant, userId } = await requirePermission('manage');
  const formats = [...new Set(input.formats)].filter((format): format is TenantExportFormat =>
    format === 'amp' || format === 'csv'
  );
  if (formats.length === 0) {
    throw new Error('Choose at least one export format.');
  }

  const { knex } = await createTenantKnex(tenant);
  const repository = new TenantExportJobRepository(knex, tenant);

  // An export whose worker died must not hold the slot until someone opens the list.
  const active = await repository.active();
  if (active) await reconcileTenantExportRunnerFailure(knex, tenant, active.exportJobId);

  let record: TenantExportJobRecord;
  try {
    record = await unlessHeld(knex, tenant, trx =>
      new TenantExportJobRepository(trx, tenant).create({ requestedBy: userId, formats, includeFiles: input.includeFiles }));
  } catch (error) {
    // Returned rather than thrown: a production build hides the message of a thrown error.
    if (isTenantImportActiveError(error)) return { error: error.code };
    if (error instanceof TenantExportSlotTakenError) {
      throw new Error('An export is already running for this tenant. Wait for it to finish, or cancel it first.');
    }
    throw error;
  }

  // The export must run on the same edition-aware runner that registers its
  // worker handler: pg-boss on CE, Temporal on EE.
  try {
    await initializeJobRunner();
    const runner = await getJobRunner();
    const scheduled = await runner.scheduleJob(TENANT_EXPORT_JOB_NAME, {
      tenantId: tenant,
      metadata: { user_id: userId, exportJobId: record.exportJobId },
      exportJobId: record.exportJobId,
      userId,
    });
    if (!scheduled.jobId) {
      throw new Error('Export scheduling completed without returning a job id.');
    }
    await repository.linkRunner(record.exportJobId, scheduled.jobId);
  } catch (error) {
    // Includes runner startup failures. Release only a still-queued row;
    // a worker that already claimed it owns its lifecycle from that point.
    await repository.releaseUnscheduled(record.exportJobId);
    throw error;
  }

  return { exportJobId: record.exportJobId };
}

export async function listTenantExports(): Promise<TenantExportList> {
  const { tenant, userId } = await requirePermission('read');
  const currentUser = await getCurrentUser();
  const { knex } = await createTenantKnex(tenant);
  const repository = new TenantExportJobRepository(knex, tenant);

  // A worker that died leaves a row claiming to be running; reconcile on read
  // so the tenant is not locked out of starting another export.
  for (const active of (await repository.list()).filter(record => ['queued', 'running'].includes(record.state))) {
    await reconcileTenantExportRunnerFailure(knex, tenant, active.exportJobId);
  }

  // The names in a statement can run to thousands and this list is polled; the details of one export keep them.
  const exports = (await repository.list()).map(toTenantExportView)
    .map(record => ({ ...record, exclusions: record.exclusions.map(({ names: _names, ...exclusion }) => exclusion) }));
  return {
    exports,
    active: exports.find(record => !record.exportKind && ['queued', 'running'].includes(record.state)) ?? null,
    userNames: await resolveUserNames(knex, tenant, exports.map(record => record.requestedBy)),
    canManage: currentUser ? await hasPermission(currentUser, 'import_export', 'manage') : false,
    viewerId: userId,
  };
}

/** A history row names a person, not a UUID. Unknown or removed users stay anonymous. */
async function resolveUserNames(
  knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  tenant: string,
  userIds: readonly string[]
): Promise<Record<string, string>> {
  const unique = [...new Set(userIds)].filter(Boolean);
  if (unique.length === 0) return {};
  const rows = await tenantDb(knex, tenant)
    .table('users')
    .whereIn('user_id', unique)
    .select('user_id', 'first_name', 'last_name', 'username', 'email');
  return Object.fromEntries(
    rows.map(row => [
      String(row.user_id),
      [row.first_name, row.last_name].filter(Boolean).join(' ') || row.username || row.email || String(row.user_id),
    ])
  );
}

export async function getTenantExportDetails(exportJobId: string): Promise<TenantExportDetails> {
  const { tenant, userId } = await requirePermission('read');
  const currentUser = await getCurrentUser();
  const { knex } = await createTenantKnex(tenant);
  const repository = new TenantExportJobRepository(knex, tenant);

  await reconcileTenantExportRunnerFailure(knex, tenant, exportJobId);
  const record = await repository.get(exportJobId);
  if (!record) {
    throw new Error('Export not found');
  }
  const downloads = await repository.listDownloads(exportJobId);
  return {
    export: toTenantExportView(record),
    downloads,
    userNames: await resolveUserNames(knex, tenant, [record.requestedBy, ...downloads.map(download => download.userId)]),
    canManage: currentUser ? await hasPermission(currentUser, 'import_export', 'manage') : false,
    viewerId: userId,
  };
}

export async function cancelTenantExport(exportJobId: string): Promise<void> {
  const { tenant } = await requirePermission('manage');
  const { knex } = await createTenantKnex(tenant);
  const repository = new TenantExportJobRepository(knex, tenant);

  const record = await repository.get(exportJobId);
  // A list or REST export is cancelled by the person who started it, where they started it.
  if (!record || record.exportKind) {
    throw new Error('Export not found');
  }
  if (!['queued', 'running'].includes(record.state)) {
    throw new Error(`An export that is ${record.state} cannot be cancelled.`);
  }
  if (!await repository.requestCancel(exportJobId)) {
    throw new Error('Export has ended or cancellation is already pending.');
  }
  // A queued export has no worker to notice the request, so end it here.
  if (record.state === 'queued') {
    await repository.markCancelled(exportJobId);
  }
}
