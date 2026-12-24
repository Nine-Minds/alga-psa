import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import knex, { type Knex } from 'knex';

const secrets = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../secrets');

/**
 * The database a transfer suite may write tenants into: an explicit
 * `amp_*_test` database, or the one scripts/run-workspace-db-tests.mjs
 * provisions and announces with REQUIRE_DB=1 + TEST_DB_NAME (the CI lane).
 */
export function ampTestDatabaseName(explicit = process.env.AMP_WORKSPACE_TEST_DATABASE): string {
  if (explicit) {
    if (!/^amp_.*_test$/.test(explicit)) throw new Error('Transfer databases must be isolated amp_*_test databases');
    return explicit;
  }
  const provisioned = process.env.REQUIRE_DB === '1' ? process.env.TEST_DB_NAME : undefined;
  if (!provisioned) throw new Error('Set AMP_WORKSPACE_TEST_DATABASE to an isolated amp_*_test database');
  return provisioned;
}

/**
 * No default port: checkouts share a host, and a guessed port is another
 * checkout's Postgres.
 */
export function openAmpTestDatabase(database: string, maxConnections = 8): Knex {
  const port = Number(process.env.TEST_DB_PORT || process.env.DB_PORT);
  if (!port) throw new Error('Set TEST_DB_PORT (or DB_PORT) to the Postgres that holds the test database');
  const configured = process.env.DB_PASSWORD_ADMIN;
  const password = configured && !configured.startsWith('/')
    ? configured : fs.readFileSync(path.join(secrets, 'postgres_password'), 'utf8').trim();
  return knex({
    client: 'pg',
    connection: { host: process.env.DB_HOST || '127.0.0.1', port, database, user: process.env.DB_USER_ADMIN || 'postgres', password },
    pool: { min: 0, max: maxConnections },
  });
}
