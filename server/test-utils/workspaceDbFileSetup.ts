import { createRequire } from 'node:module';
import type { Knex } from 'knex';
import { activateSoftwareInstallations } from './softwareInstallationActivation';

// Files in this lane share one database, and package-local harnesses rebuild it
// with migrations alone. Activate whatever the previous file left behind, so a
// suite that writes software does not depend on file order.
const database = process.env.TEST_DB_NAME;
if (process.env.REQUIRE_DB === '1' && database && /(^|_)test(_|$)/.test(database)) {
  // Native require keeps this connection out of the suite's module mocks.
  const { knex } = createRequire(import.meta.url)('knex') as typeof import('knex');
  const admin: Knex = knex({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: process.env.DB_PASSWORD_ADMIN,
      database,
    },
    pool: { min: 0, max: 1 },
  });
  try {
    await activateSoftwareInstallations(admin);
  } catch (error) {
    // 3D000: the previous file dropped the database and this one will create it.
    if ((error as { code?: string }).code !== '3D000') throw error;
  } finally {
    await admin.destroy();
  }
}
