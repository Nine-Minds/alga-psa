import { describe, expect, it } from 'vitest';
import path from 'path';
import { readFileSync } from 'node:fs';
import { TENANT_TABLE_MANIFEST, tenantDeletionOrder } from '../../../../../packages/db/src/lib/tenantTableManifest';
import { tenantTableMetadata } from '../../../../../packages/db/src/lib/tenantTableMetadata';

const CLOSE_EMAIL_DELIVERIES_TABLE = 'ticket_close_email_deliveries';

function readRepoFile(relativePathFromRepoRoot: string): string {
  const repoRoot = path.resolve(__dirname, '../../../../..');
  return readFileSync(path.join(repoRoot, relativePathFromRepoRoot), 'utf8');
}

describe('ticket close email deliveries tenant registration', () => {
  it('is a registered tenant table, so tenantDb can reach it at all', () => {
    // Unregistered, every `tenantDb(...).table('ticket_close_email_deliveries')` throws
    // "No tenant table metadata registered" — which is every Ticket Closed email that
    // carries the resolution's files.
    expect(tenantTableMetadata[CLOSE_EMAIL_DELIVERIES_TABLE]).toEqual({ scope: 'tenant' });
  });

  it('is deleted with the comment-email ledger, before the comments it names', () => {
    expect(TENANT_TABLE_MANIFEST.find((entry) => entry.table === CLOSE_EMAIL_DELIVERIES_TABLE)).toEqual({
      table: CLOSE_EMAIL_DELIVERIES_TABLE,
      deletion: 'ordered',
    });

    const order = tenantDeletionOrder();
    expect(order.indexOf(CLOSE_EMAIL_DELIVERIES_TABLE)).toBeGreaterThan(-1);
    expect(order.indexOf(CLOSE_EMAIL_DELIVERIES_TABLE)).toBeLessThan(order.indexOf('comments'));
  });

  it('is in the deletion-order literal the workflow runs', () => {
    // A tenant deleted without this entry keeps its close-delivery rows, and the
    // migration's own down() then refuses to drop the table.
    const source = readRepoFile('ee/temporal-workflows/src/activities/tenant-deletion-activities.ts');
    expect(source).toContain(`'${CLOSE_EMAIL_DELIVERIES_TABLE}'`);
  });
});
