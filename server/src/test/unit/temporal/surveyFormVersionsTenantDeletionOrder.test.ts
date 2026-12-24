import { describe, expect, it } from 'vitest';
import path from 'path';
import { readFileSync } from 'node:fs';
import { TENANT_TABLE_MANIFEST, tenantDeletionOrder } from '../../../../../packages/db/src/lib/tenantTableManifest';
import { tenantTableMetadata } from '../../../../../packages/db/src/lib/tenantTableMetadata';

const SURVEY_FORM_VERSIONS_TABLE = 'survey_form_versions';

function readRepoFile(relativePathFromRepoRoot: string): string {
  const repoRoot = path.resolve(__dirname, '../../../../..');
  return readFileSync(path.join(repoRoot, relativePathFromRepoRoot), 'utf8');
}

describe('survey form versions tenant registration', () => {
  it('is a registered tenant table, so tenantDb can reach it at all', () => {
    // Unregistered, every `tenantDb(...).table('survey_form_versions')` throws
    // "No tenant table metadata registered" — which is every survey send and
    // every respond-page load.
    expect(tenantTableMetadata[SURVEY_FORM_VERSIONS_TABLE]).toEqual({ scope: 'tenant' });
  });

  it('is registered for migrations too', () => {
    const migrationMetadata = readRepoFile('server/migrations/utils/tenantDb.cjs');
    expect(migrationMetadata).toContain(`${SURVEY_FORM_VERSIONS_TABLE}: { scope: 'tenant' }`);
  });

  it('is deleted with the other survey tables, before the template it snapshots', () => {
    expect(TENANT_TABLE_MANIFEST.find((entry) => entry.table === SURVEY_FORM_VERSIONS_TABLE)).toEqual({
      table: SURVEY_FORM_VERSIONS_TABLE,
      deletion: 'ordered',
    });

    const order = tenantDeletionOrder();
    expect(order.indexOf(SURVEY_FORM_VERSIONS_TABLE)).toBeGreaterThan(-1);
    expect(order.indexOf(SURVEY_FORM_VERSIONS_TABLE)).toBeLessThan(order.indexOf('survey_templates'));
  });

  it('is in the deletion-order literal the workflow runs', () => {
    const source = readRepoFile('ee/temporal-workflows/src/activities/tenant-deletion-activities.ts');
    expect(source).toContain(`'${SURVEY_FORM_VERSIONS_TABLE}'`);
  });
});
