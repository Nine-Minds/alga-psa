#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

export function compareShape(manifest, actual, hasVector = false) {
  const expected = { ...manifest.tables };
  for (const [table, difference] of Object.entries(manifest.differences)) {
    if (difference.withoutVector && hasVector) continue;
    if (difference.fresh === null) delete expected[table];
    else expected[table] = difference.fresh;
  }

  const differences = [];
  for (const table of [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()) {
    if (!Object.hasOwn(expected, table)) {
      differences.push(`${table}: ${actual[table]}, ${Object.hasOwn(manifest.differences, table) ? 'expected absent' : 'missing from manifest'}`);
    } else if (expected[table] !== actual[table]) {
      differences.push(`${table}: expected ${expected[table]}, found ${actual[table] ?? 'absent'}`);
    }
  }
  return differences;
}

export async function readShape(client) {
  // Include ordinary and partitioned tables, including plain coordinator tables
  // that have no row in citus_tables. Citus hides physical shards in pg_class.
  const { rows } = await client.query(`
    SELECT c.relname, coalesce(t.citus_table_type, 'local') AS type
      FROM pg_class c
      LEFT JOIN citus_tables t ON t.table_name = c.oid
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
     ORDER BY c.relname
  `);
  return Object.fromEntries(rows.map(({ relname, type }) => [relname, type]));
}

async function main() {
  const manifest = JSON.parse(readFileSync(new URL('./lib/citus-shape-manifest.json', import.meta.url)));
  const client = new pg.Client({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    user: process.env.DB_USER_ADMIN,
    password: process.env.DB_PASSWORD_ADMIN,
    database: process.env.DB_NAME_SERVER,
  });
  await client.connect();
  try {
    const actual = await readShape(client);
    const vector = await client.query("SELECT 1 FROM pg_available_extensions WHERE name = 'vector'");
    const differences = compareShape(manifest, actual, vector.rowCount > 0);
    for (const difference of differences) console.error(difference);
    const label = differences.length === 1 ? 'difference' : 'differences';
    console.log(`Checked ${Object.keys(actual).length} public tables, ${differences.length} ${label}`);
    if (differences.length) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
