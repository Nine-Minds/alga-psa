import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { withCoManagedExportAdmin } from '@alga-psa/co-managed/exportAuthorization';
import { collectApiRoutes, collectMspPageRoutes } from './support/appRouteInventory';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const retiredRoute = /portable|(?:^|\/)(?:restore[^/]*workspace|workspace[^/]*restore)(?:\/|$)/i;

/** Every package entry the portable archive exposed from @alga-psa/co-managed. */
const retiredPackageEntries = [
  'portableArchive', 'portableAssetCatalog', 'portableAssetExport', 'portableBlobStaging', 'portableContributorRegistry',
  'portableConversationExport', 'portableCoreExport', 'portableCoreRegistry', 'portableDocumentCatalog', 'portableDocumentExport',
  'portableDownload', 'portableEngagementCatalog', 'portableEngagementExport', 'portableExport', 'portableFileExport',
  'portableMarkupReferences', 'portableNativeFilePath', 'portableOperationalCatalog', 'portableOperationalExport',
  'portableRecordValidation', 'portableRestoreIdentity', 'portableRestoreInstallationAuthority', 'portableRestoreUploads',
  'portableRichTextReferences', 'portableSnapshot', 'portableSupplementalFileExport', 'portableTemporaryDirectory',
  'portableTransfer', 'portableWorkCatalog', 'portableWorkExport', 'portableWorkflowCatalog', 'portableWorkflowExport',
  'portableWorkflowHistory', 'portableWorkspaceGraph', 'portableWorkspaceManifest', 'portableWorkspaceRestoreFiles',
  'portableWorkspaceRestoreRecords', 'portableWorkspaceExport', 'portableWorkspaceRestore',
].map(name => `@alga-psa/co-managed/${name}`);

/** Source files of the retired restore/activation stack that other packages could still import by path. */
const retiredFiles = [
  'server/scripts/restore-portable-workspace.ts',
  'server/src/lib/portableTemporaryRecovery.ts',
  'server/src/lib/jobs/portableRestoreJobs.ts',
  'packages/types/src/constants/portableRestoreSchedule.ts',
  'packages/ee/src/lib/co-managed/portableExportHandler.ts',
  'ee/server/src/lib/co-managed/portableExportHandler.ts',
  'ee/server/src/lib/co-managed/portableRestoreSeam.ts',
  'ee/server/src/lib/co-managed/portableWorkspaceActivation.ts',
  'ee/server/src/lib/co-managed/portableWorkspaceRestore.ts',
  'ee/server/src/lib/co-managed/portableWorkspaceRestoreDatabase.ts',
  'ee/server/src/lib/co-managed/portableWorkspaceRestoreVault.ts',
  'ee/server/src/lib/credentials/portable.ts',
  'ee/server/src/__tests__/unit/portableWorkspaceActivation.test.ts',
  'server/src/components/co-managed/CoManagedPortableExport.tsx',
  'server/src/lib/actions/coManagedPortableExportActions.ts',
];

const SKIP = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'coverage', '.turbo', 'secrets']);
const CODE = /\.(?:[cm]?[jt]sx?)$/;
function walk(directory: string, visit: (path: string) => void): void {
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; /* private or vanished directory */ }
  for (const entry of entries) {
    if (SKIP.has(entry.name) || entry.isSymbolicLink()) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walk(path, visit);
    else if (CODE.test(entry.name)) visit(path);
  }
}

// Historical migrations created these tables and must stay untouched; only the deletion migration may mention them.
const MIGRATION_EXEMPT = /^(?:server|ee\/server)\/migrations\/\d+_(?:.*portable.*|amp_workspace_import)\.cjs$/;

/** Tables of the retired restore stack that stay in place until a later contract migration (upgrade-order N-1 gate). */
const RETIRED_RESTORE_TABLES = [
  'portable_restore_suspensions', 'portable_workspace_restores', 'portable_workspace_restore_uploads', 'portable_workspace_activations',
];
/** True when migration code (comments already stripped) drops or otherwise references a retired restore table. */
function touchesRetiredRestoreTable(code: string): boolean {
  return RETIRED_RESTORE_TABLES.some(table => new RegExp(`\\b${table}\\b`, 'i').test(code));
}

describe('retired workspace archive surface', () => {
  it('resolves the current ESM export and exposes no retired package entry point', () => {
    expect(withCoManagedExportAdmin).toBeTypeOf('function');
    expect(import.meta.resolve('@alga-psa/co-managed/exportAuthorization')).toContain('exportAuthorization.ts');
    for (const entry of retiredPackageEntries) {
      expect(() => import.meta.resolve(entry), entry).toThrow(expect.objectContaining({ code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }));
    }
  });

  it('exports no retired symbol from the package indexes it used to extend', async () => {
    const types = (await import('@alga-psa/types')) as Record<string, unknown>;
    expect(types.PORTABLE_RESTORE_UPLOAD_CLEANUP_SCHEDULE).toBeUndefined();
    const coManaged = (await import('@alga-psa/co-managed')) as Record<string, unknown>;
    for (const name of ['cleanupPortableRestoreUploadsForInstallation', 'assertPortableRestoreInstallationAuthority']) {
      expect(coManaged[name], name).toBeUndefined();
    }
    expect(Object.keys(coManaged).filter(name => /portable/i.test(name))).toEqual([]);
  });

  it('does not register a retired export or restore route in the App Router', () => {
    const apiRoutes = collectApiRoutes();
    const pageRoutes = collectMspPageRoutes();
    // The gated AMP export keeps the same path; no portable or restore route may exist beside it.
    expect(apiRoutes).toContain('/api/co-management/export');
    expect(pageRoutes).toContain('/msp/co-management/export');
    expect([...apiRoutes, ...pageRoutes].filter(route => retiredRoute.test(route))).toEqual([]);
  });

  it('keeps the restore command, schedule constant and activation stack out of the tree', () => {
    for (const file of retiredFiles) expect(existsSync(join(root, file)), file).toBe(false);
  });

  it('has no portable module file or portable import/export/require specifier anywhere in the repository', () => {
    const files: string[] = [];
    const specifiers: string[] = [];
    // import ... from 'x' | export ... from 'x' | import('x') | require('x') | vi.mock('x')
    const specifier = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|vi\.mock\s*\(\s*)['"]([^'"]+)['"]/g;
    walk(root, path => {
      const name = relative(root, path).split('\\').join('/');
      if (MIGRATION_EXEMPT.test(name) || !CODE.test(path)) return;
      if (/portable/i.test(name.split('/').pop()!) && !/importable|reportable/i.test(name)) files.push(name);
      if (name.endsWith('ampRetiredWorkspaceSurface.test.ts')) return;
      for (const match of readFileSync(path, 'utf8').matchAll(specifier)) {
        if (/portable[A-Z]|\/portable[^/]*$|restore-portable/.test(match[1])) specifiers.push(`${name}: ${match[1]}`);
      }
    });
    expect(files).toEqual([]);
    expect(specifiers).toEqual([]);
  });

  it('leaves the historical restore migrations untouched and keeps their tables through this release (N-1)', () => {
    const migrations = readdirSync(join(root, 'server/migrations')).filter(name => name.endsWith('.cjs')).sort();
    const deletion = migrations.find(name => name.endsWith('_amp_workspace_import.cjs'))!;
    expect(deletion).toBeDefined();
    expect(deletion.slice(0, 14) > '20261124010000').toBe(true);
    for (const historical of migrations.filter(name => /portable/.test(name))) expect(historical < deletion, historical).toBe(true);
    const source = readFileSync(join(root, 'server/migrations', deletion), 'utf8');
    // The release still serving during blue/green reads these tables, so no migration of this change may drop
    // them (upgrade-order gate); a later contract migration does, once no deployed release references them.
    for (const name of migrations.filter(name => name >= deletion)) {
      const code = readFileSync(join(root, 'server/migrations', name), 'utf8').replace(/\/\/.*$/gm, '');
      expect(touchesRetiredRestoreTable(code), name).toBe(false);
    }
    expect(source).toMatch(/exports\.down = async function down\(\) \{\s*throw new Error/);
  });

  it('flags a later migration that drops a retired restore table but not one that rolls back its own table', () => {
    expect(touchesRetiredRestoreTable("await knex.schema.dropTableIfExists('portable_workspace_restores');")).toBe(true);
    expect(touchesRetiredRestoreTable('await knex.raw(`DROP TABLE IF EXISTS portable_restore_suspensions CASCADE`);')).toBe(true);
    expect(touchesRetiredRestoreTable("const T = 'portable_workspace_activations'; await knex.schema.dropTable(T);")).toBe(true);
    expect(touchesRetiredRestoreTable("const TABLE = 'checkouts';\nawait knex.schema.dropTableIfExists(TABLE);")).toBe(false);
    expect(touchesRetiredRestoreTable("await knex.raw('DROP TABLE IF EXISTS some_new_table');")).toBe(false);
  });
});
