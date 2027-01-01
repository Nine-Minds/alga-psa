import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { Knex } from 'knex';

export function trackerTestDatabaseConnection() {
  return process.env.LEGACY_TRACKER_TEST_DATABASE_URL ?? {
    host: process.env.DB_HOST_ADMIN || process.env.DB_HOST,
    port: Number(process.env.DB_PORT_ADMIN || process.env.DB_PORT),
    database: process.env.DB_NAME_SERVER,
    user: process.env.DB_USER_ADMIN,
    password: process.env.DB_PASSWORD_ADMIN,
  };
}

// Load the deployment migration as a fixture from disk. The worker has no
// runtime dependency on the server package that owns the migrations.
export async function migrateTrackerJournal(knex: Knex) {
  const migrations = new URL('../../../../server/migrations/', import.meta.url);
  const migrationPath = fileURLToPath(new URL('20261228000000_create_legacy_maintenance_schedule_deletions.cjs', migrations));
  const require = createRequire(import.meta.url);
  const migration = require(migrationPath) as { up: (db: Knex) => Promise<void> };
  await migration.up(knex);
}
