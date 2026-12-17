import { describe, expect, it } from 'vitest';
import type { AmpPackageRows } from '@alga-psa/migration-spec';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';
import {
  EXPORT_ARTIFACT_METADATA_KEY,
  productArtifactFileIds,
  tenantExportArtifactMetadata,
} from '@alga-psa/storage/productArtifacts';
import { withholdProductArtifacts, type WorkspaceExclude } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import { EXPORT_EXCLUSION_COPY } from '@/components/settings/migrations/migrationUi';
import englishSettings from '../../../../public/locales/en/msp/settings.json';

const SCHEMA = `CREATE TABLE external_files (
  tenant text, file_id text, original_name text, file_size integer,
  is_deleted integer DEFAULT 0, metadata text);`;

const fileRow = (tenant: string, fileId: string, metadata?: Record<string, unknown>) => ({
  tenant,
  file_id: fileId,
  original_name: `${fileId}.bin`,
  file_size: 10,
  is_deleted: 0,
  metadata: metadata ? JSON.stringify(metadata) : null,
});

const rowsWithFiles = (...fileIds: string[]): AmpPackageRows =>
  ({
    files: fileIds.map(fileId => ({ package_record_id: `files:${fileId}`, source_record_id: fileId, name: `${fileId}.bin` })),
  } as never as AmpPackageRows);

const collector = () => {
  const declared: Array<{ reason: string; detail: string; code?: string; count?: number }> = [];
  const exclude: WorkspaceExclude = (reason, detail, note) => declared.push({ reason, detail, ...note });
  return { declared, exclude };
};

/**
 * An export artifact is a file-store row with no document, which is the exact
 * shape the `files` entity reads. Left unmarked, Monday's package travels inside
 * Tuesday's and the tenant's own data compounds until the package limit refuses
 * the run.
 */
describe('a stored export artifact is not tenant content', () => {
  it('marks the file-store row of an artifact with its export and format', () => {
    const metadata = tenantExportArtifactMetadata({ exportJobId: 'export-1', kind: 'amp' });
    expect(metadata[EXPORT_ARTIFACT_METADATA_KEY]).toBe('tenant-export');
    expect(metadata).toMatchObject({ export_job_id: 'export-1', artifact_kind: 'amp' });
  });

  it('finds this tenant’s marked artifacts and nothing else', async () => {
    const fixture = itilSqliteKnex();
    try {
      fixture.sqlite.exec(SCHEMA);
      await fixture.db('external_files').insert([
        fileRow('tenant-a', 'contract-scan'),
        fileRow('tenant-a', 'source', { alga_artifact: 'migration-source' }),
        fileRow('tenant-a', 'unrelated', { alga_artifact: 'unrecognized' }),
        fileRow('tenant-a', 'part', { migrationJobId: 'pull-1', migrationPullPart: { part: 1 } }),
        { ...fileRow('tenant-a', 'expired', { alga_artifact: 'tenant-export' }), is_deleted: 1 },
        fileRow('tenant-a', 'logo', { source: 'branding' }),
        fileRow('tenant-a', 'amp-artifact', tenantExportArtifactMetadata({ exportJobId: 'export-1', kind: 'amp' })),
        fileRow('tenant-a', 'csv-artifact', tenantExportArtifactMetadata({ exportJobId: 'export-1', kind: 'csv' })),
        fileRow('tenant-b', 'their-artifact', tenantExportArtifactMetadata({ exportJobId: 'export-9', kind: 'amp' })),
      ]);

      const mine = await productArtifactFileIds(fixture.db as never, 'tenant-a');
      expect([...mine].sort()).toEqual(['amp-artifact', 'csv-artifact', 'part', 'source']);
      expect(await productArtifactFileIds(fixture.db as never, 'tenant-b')).toEqual(new Set(['their-artifact']));
    } finally {
      await fixture.close();
    }
  });

  it('withholds the artifacts from the files entity and declares how many', () => {
    const rows = rowsWithFiles('contract-scan', 'amp-artifact', 'csv-artifact');
    const { declared, exclude } = collector();

    expect(withholdProductArtifacts(rows, new Set(['amp-artifact', 'csv-artifact']), exclude)).toBe(2);
    expect(rows.files!.map(row => row.source_record_id)).toEqual(['contract-scan']);
    expect(declared).toEqual([
      {
        reason: 'deferred',
        detail: '2 export or migration artifact(s) were not carried as tenant files.',
        code: 'PRODUCT_ARTIFACTS',
        count: 2,
      },
    ]);
  });

  it('says nothing when a tenant has never exported', () => {
    const rows = rowsWithFiles('contract-scan');
    const { declared, exclude } = collector();

    expect(withholdProductArtifacts(rows, new Set(), exclude)).toBe(0);
    expect(withholdProductArtifacts(rows, new Set(['an-artifact-of-another-export']), exclude)).toBe(0);
    expect(rows.files).toHaveLength(1);
    expect(declared).toEqual([]);
  });

  it('states the omission in the admin’s language', () => {
    expect(EXPORT_EXCLUSION_COPY).toHaveProperty('PRODUCT_ARTIFACTS');
    expect(englishSettings.importExport.export.exclusionDetails).toHaveProperty('PRODUCT_ARTIFACTS');
  });
});
