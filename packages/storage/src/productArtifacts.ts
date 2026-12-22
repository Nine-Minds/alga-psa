import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * Product output and migration inputs share the file store with tenant content:
 * a stored export artifact is an `external_files` row with no `documents` row.
 * The marker below, written with the row itself, tells them apart. It lives in
 * this package because every reader of the file store has to honour it — an
 * export is a full copy of a tenant, and knowing its file id grants nothing.
 */
export const EXPORT_ARTIFACT_METADATA_KEY = 'alga_artifact';

/** Metadata stamped on the file-store row of a stored tenant-export artifact. */
export function tenantExportArtifactMetadata(input: {
  exportJobId: string;
  kind: string;
}): Record<string, string> {
  return {
    [EXPORT_ARTIFACT_METADATA_KEY]: 'tenant-export',
    export_job_id: input.exportJobId,
    artifact_kind: input.kind,
  };
}

export class ProductArtifactAccessError extends Error {
  constructor(message = 'Export artifacts and migration files are not documents') {
    super(message);
    this.name = 'ProductArtifactAccessError';
  }
}

/** Whether a file-store row carries an export artifact, a migration source or a package. */
export function isProductArtifact(file: { metadata?: unknown } | null | undefined): boolean {
  const metadata = file?.metadata;
  if (metadata == null) return false;
  const fields = (typeof metadata === 'string' ? safeParse(metadata) : metadata) as Record<string, unknown> | null;
  const marker = fields?.[EXPORT_ARTIFACT_METADATA_KEY];
  return marker === 'tenant-export' || marker === 'migration-source' || marker === 'migration-package'
    || Boolean(fields?.migrationJobId && fields.migrationPullPart);
}

/**
 * Call with the full row before streaming `external_files` bytes straight from
 * the provider. Reads through `StorageService` apply their own check.
 */
export function assertServableFile(file: { metadata?: unknown }): void {
  if (isProductArtifact(file)) throw new ProductArtifactAccessError();
}

/** Refuse to make a document out of product output or a migration input. */
export async function assertFilesCanBackDocument(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  fileIds: ReadonlyArray<string | null | undefined>
): Promise<void> {
  const candidates = [...new Set(fileIds.filter((id): id is string => Boolean(id)))];
  if (candidates.length === 0) return;
  const artifacts = await productArtifactFileIds(knexOrTrx, tenant, candidates);
  if (artifacts.size > 0) throw new ProductArtifactAccessError();
}

function safeParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

// Legacy uploads and conversions predate the atomic storage marker. Their
// tenant-scoped session and job records still establish ownership.
export async function productArtifactFileIds(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  among?: readonly string[]
): Promise<Set<string>> {
  const db = tenantDb(knexOrTrx, tenant);
  const ids = new Set<string>();
  const add = (id: string) => {
    if (!among || among.includes(id)) ids.add(id);
  };
  const narrow = (query: Knex.QueryBuilder) => (among ? query.whereIn('file_id', [...among]) : query);
  if (await knexOrTrx.schema.hasColumn('external_files', 'metadata')) {
    const files = await narrow(db.table('external_files').where({ is_deleted: false })
      .whereNotNull('metadata')).select('file_id', 'metadata');
    for (const file of files) if (isProductArtifact(file)) add(file.file_id);
  }
  if (await knexOrTrx.schema.hasColumn('document_upload_sessions', 'purpose')) {
    const sessions = await narrow(db.table('document_upload_sessions').where({ purpose: 'migration-source' })
      .whereNotNull('file_id')).select('file_id');
    for (const session of sessions) add(session.file_id);
  }
  if (await knexOrTrx.schema.hasColumn('migration_jobs', 'source_file_ids')) {
    const jobs = await db.table('migration_jobs').select('source_file_id', 'source_file_ids');
    for (const job of jobs) {
      if (job.source_file_id) add(job.source_file_id);
      const sources = typeof job.source_file_ids === 'string' ? JSON.parse(job.source_file_ids) : job.source_file_ids;
      if (Array.isArray(sources)) for (const id of sources) add(id);
    }
  }
  return ids;
}
