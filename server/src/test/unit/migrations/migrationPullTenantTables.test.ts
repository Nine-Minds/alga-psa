/**
 * `migration_source_connections` has to be registered with the tenant-table
 * registry, or every read and write of a saved connection throws before it
 * reaches Postgres.
 *
 * This suite exists because the rest of the pull tests mock `@alga-psa/db`
 * wholesale — the mock answers `table()` for any name, so a table missing from
 * the registry looks fine in all of them and fails on the first real request.
 * Here the registry and `tenantDb` are the real ones, against a knex that
 * builds SQL and never connects.
 */
import { afterAll, describe, expect, it } from 'vitest';
import knexFactory from 'knex';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { tenantDb } from '@alga-psa/db';
import { TENANT_TABLE_MANIFEST, tenantDeletionOrder } from '@alga-psa/db/tenantTableManifest';
import { MIGRATION_SOURCE_CONNECTIONS_TABLE } from '@alga-psa/jobs/lib/migrations/pullConnections';

const knex = knexFactory({ client: 'pg' });
const repoRoot = path.resolve(__dirname, '../../../../..');

afterAll(async () => {
  await knex.destroy();
});

describe('migration pull tenant tables', () => {
  it('reaches saved connections through tenantDb, scoped to the tenant', () => {
    const query = tenantDb(knex, 'tenant-1')
      .table(MIGRATION_SOURCE_CONNECTIONS_TABLE)
      .where({ connection_id: 'connection-1' });

    expect(query.toString()).toBe(
      'select * from "migration_source_connections" where "migration_source_connections"."tenant" = \'tenant-1\''
      + ' and "connection_id" = \'connection-1\'',
    );
  });

  it('declares the table for tenant deletion and export', () => {
    const entry = TENANT_TABLE_MANIFEST.find(candidate => candidate.table === MIGRATION_SOURCE_CONNECTIONS_TABLE);
    expect(entry).toMatchObject({ deletion: 'ordered' });
    expect(tenantDeletionOrder()).toContain(MIGRATION_SOURCE_CONNECTIONS_TABLE);
  });

  it('names the table in the deletion activity literal, before tenants go', () => {
    const activity = readFileSync(
      path.join(repoRoot, 'ee/temporal-workflows/src/activities/tenant-deletion-activities.ts'),
      'utf8',
    );
    expect(activity).toContain(`'${MIGRATION_SOURCE_CONNECTIONS_TABLE}'`);
  });
});
