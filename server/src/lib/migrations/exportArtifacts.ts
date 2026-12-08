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
  return Boolean((parsed as Record<string, unknown> | null)?.[EXPORT_ARTIFACT_METADATA_KEY]);
}

function safeParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * The file ids this tenant's own product artifacts occupy. Only rows that carry
 * metadata at all are read, so the scan is a fraction of the file table, and a
 * missing `metadata` column (an installation behind on migrations) simply means
 * there are no marked artifacts yet.
 */
export async function productArtifactFileIds(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string
): Promise<Set<string>> {
  if (!(await knexOrTrx.schema.hasColumn('external_files', 'metadata'))) return new Set();
  const rows = await tenantDb(knexOrTrx, tenant)
    .table('external_files')
    .whereNotNull('metadata')
    .select('file_id', 'metadata');
  return new Set(rows.filter(row => marked(row.metadata)).map(row => String(row.file_id)));
}
