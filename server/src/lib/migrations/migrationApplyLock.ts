import type { Knex } from 'knex';
import { Client } from 'pg';

/**
 * Hold a dedicated direct PostgreSQL session across independently committed
 * ledger batches. A pooled application connection cannot own a session lock
 * safely when PgBouncer uses transaction pooling. The direct endpoint uses
 * the application's credentials, never the administrator's credentials.
 */
export async function withMigrationApplyLock(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  run: () => Promise<void>,
): Promise<void> {
  const host = process.env.DB_HOST_ADMIN;
  const port = Number(process.env.DB_PORT_ADMIN);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Migration apply requires DB_HOST_ADMIN and DB_PORT_ADMIN pointing directly to PostgreSQL (not PgBouncer).');
  }

  const connection = new Client({
    ...knex.client.connectionSettings,
    // Do not let a pooled URL override the explicit direct endpoint.
    connectionString: undefined,
    host,
    port,
    connectionTimeoutMillis: 5000,
    keepAlive: true,
  });
  const key = `amp-handler:${tenant.toLowerCase()}:${migrationJobId.toLowerCase()}`;
  let connectionError: Error | undefined;
  // pg emits errors for an idle session's disconnection. Observe them instead
  // of allowing an unhandled event to crash the application process.
  connection.on('error', error => { connectionError = error; });
  try {
    await connection.connect();
    const result = await connection.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [key]);
    if (result.rows[0]?.locked) await run();
    if (connectionError) throw connectionError;
  } finally {
    // Closing this non-pooled session releases its locks, including when an
    // acquisition response was lost. No unlock can reach a different backend.
    await connection.end();
  }
}
