'use strict';

const knex = require('knex');
const { cutoverSoftwareInstallations } = require('../migrations/utils/softwareInstallationCutover.cjs');

async function main() {
  if (!process.argv.includes('--writers-drained') || !process.env.PGDATABASE || !process.env.PGHOST || !process.env.PGUSER) {
    throw new Error('Set PGDATABASE, PGHOST and PGUSER for the intended database, then pass --writers-drained');
  }

  const db = knex({ client: 'pg', connection: {} });
  try {
    await cutoverSoftwareInstallations(db);
    console.log('Software installation cutover complete');
  } finally {
    await db.destroy();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
