import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

/**
 * A tenant holding more attachment bytes than one package can carry.
 *
 * The co-managed customer-admin download has no estimate and no records-only
 * choice, so it keeps delivering the package that fits and declaring the
 * remainder. A tenant-owner export is started from an estimate that names the
 * overage and offers a records-only run, so it refuses the whole package.
 */

// Staging a real gibibyte proves nothing the budget arithmetic does not; the
// limit is narrowed so two small files straddle it.
vi.mock('@alga-psa/migration-spec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/migration-spec')>();
  return { ...actual, AMP_LIMITS: { ...actual.AMP_LIMITS, packageBytes: 12 } };
});

const { exportWorkspaceFiles } = await import('@alga-psa/jobs/lib/migrations/workspaceFiles');
const { CO_MANAGED_EXPORT_PROFILE, tenantOwnerExportProfile, WorkspaceExportLimitError } =
  await import('@alga-psa/jobs/lib/migrations/workspaceExport');

let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(() => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`CREATE TABLE external_files (
    tenant text, file_id text, storage_path text, file_size integer, is_deleted integer);
    INSERT INTO external_files VALUES ('tenant-a', 'file-1', 'tenant-a/first', 8, 0);
    INSERT INTO external_files VALUES ('tenant-a', 'file-2', 'tenant-a/second', 8, 0);`);
});
afterEach(async () => fixture.close());

// Distinct bytes per file: identical content would de-duplicate and never
// reach the cumulative budget.
const provider = {
  getReadStream: async (locator: string) => Readable.from([Buffer.alloc(8, locator.length)]),
} as any;

const rows = () => ({
  files: [
    { package_record_id: 'files:file-1', source_record_id: 'file-1', name: 'first.txt', media_type: 'text/plain' },
    { package_record_id: 'files:file-2', source_record_id: 'file-2', name: 'second.txt', media_type: 'text/plain' },
  ],
}) as any;

it('delivers what fits and declares the rest for the co-managed download', async () => {
  const carried = rows();
  const staged = await exportWorkspaceFiles(fixture.db as any, 'tenant-a', carried, {
    provider,
    profile: CO_MANAGED_EXPORT_PROFILE,
  });
  await staged.dispose();

  expect(staged.attachments).toHaveLength(1);
  expect(carried.files.map((row: any) => row.package_record_id)).toEqual(['files:file-1']);
  expect(carried.exclusions).toEqual([
    expect.objectContaining({ package_record_id: 'unreadable-file:file-2', reason: 'attachment_unreadable' }),
  ]);
});

it('refuses the whole package for a tenant-owner export', async () => {
  const carried = rows();
  await expect(
    exportWorkspaceFiles(fixture.db as any, 'tenant-a', carried, {
      provider,
      profile: tenantOwnerExportProfile({ includeFiles: true }),
    })
  ).rejects.toBeInstanceOf(WorkspaceExportLimitError);
});
