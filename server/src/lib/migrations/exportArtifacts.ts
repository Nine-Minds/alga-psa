import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * A stored export artifact is a `external_files` row with no `documents` row,
 * which is exactly the shape the `files` entity of a workspace export reads. It
 * is product output, not tenant content: carried as a file it would embed every
 * previous export in the next one and compound until the package limit refused
 * the run. The marker below is what tells the two apart, written with the row
 * itself so an artifact is never stored unmarked.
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

function marked(metadata: unknown): boolean {
  if (metadata == null) return false;
  const parsed = typeof metadata === 'string' ? safeParse(metadata) : metadata;
  const fields = parsed as Record<string, unknown> | null;
  const marker = fields?.[EXPORT_ARTIFACT_METADATA_KEY];
  return marker === 'tenant-export' || marker === 'migration-source' || marker === 'migration-package'
    || Boolean(fields?.migrationJobId && fields.migrationPullPart);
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
  tenant: string
): Promise<Set<string>> {
  const db = tenantDb(knexOrTrx, tenant);
  const ids = new Set<string>();
  if (await knexOrTrx.schema.hasColumn('external_files', 'metadata')) {
    const files = await db.table('external_files').where({ is_deleted: false })
      .whereNotNull('metadata').select('file_id', 'metadata');
    for (const file of files) if (marked(file.metadata)) ids.add(file.file_id);
  }
  if (await knexOrTrx.schema.hasColumn('document_upload_sessions', 'purpose')) {
    const sessions = await db.table('document_upload_sessions').where({ purpose: 'migration-source' })
      .whereNotNull('file_id').select('file_id');
    for (const session of sessions) ids.add(session.file_id);
  }
  if (await knexOrTrx.schema.hasColumn('migration_jobs', 'source_file_ids')) {
    const jobs = await db.table('migration_jobs').select('source_file_id', 'source_file_ids');
    for (const job of jobs) {
      if (job.source_file_id) ids.add(job.source_file_id);
      const sources = typeof job.source_file_ids === 'string' ? JSON.parse(job.source_file_ids) : job.source_file_ids;
      if (Array.isArray(sources)) for (const id of sources) ids.add(id);
    }
  }
  return ids;
}
