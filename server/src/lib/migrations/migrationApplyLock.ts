import createKnex, { type Knex } from 'knex';
import { Client } from 'pg';

/**
 * Use one dedicated direct PostgreSQL session for BOTH the lock and every
 * protected read/write, including independently committed ledger batches.
 * Losing the session therefore fences writes at PostgreSQL itself. Checking
 * an error flag while writing through another pool leaves a disconnect race.
 * A pooled application connection cannot own a session lock
 * safely when PgBouncer uses transaction pooling. The direct endpoint uses
 * the application's credentials, never the administrator's credentials.
 */
export async function withMigrationApplyLock(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  run: (session: Knex) => Promise<void>,
): Promise<void> {
  const host = process.env.DB_HOST_ADMIN;
  const port = Number(process.env.DB_PORT_ADMIN);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Migration apply requires DB_HOST_ADMIN and DB_PORT_ADMIN pointing directly to PostgreSQL (not PgBouncer).');
  }

  const connection = new Client({
    ...knex.client.connectionSettings,
    // Knex deliberately makes password non-enumerable; spreading its settings
    // omits it. Keep the application credential on the dedicated session.
    password: knex.client.connectionSettings.password,
    // Do not let a pooled URL override the explicit direct endpoint.
    connectionString: undefined,
    host,
    port,
    connectionTimeoutMillis: 5000,
    keepAlive: true,
  });
  const key = `amp-handler:${tenant.toLowerCase()}:${migrationJobId.toLowerCase()}`;
  let connectionError: Error | undefined;
  let session: Knex | undefined;
  // pg emits errors for an idle session's disconnection. Observe them instead
  // of allowing an unhandled event to crash the application process.
  connection.on('error', error => { connectionError = error; });
  connection.on('end', () => { connectionError ??= new Error('Migration apply session disconnected'); });
  try {
    await connection.connect();
    const result = await connection.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [key]);
    if (result.rows[0]?.locked) {
      // A single-resource pool serializes checkouts, so parallel reads cannot
      // run inside another caller's transaction. It can never reconnect: the
      // only resource it may use is the session that acquired the lock.
      // Retain the resource during idle conversion/file work as well.
      session = createKnex({ client: 'pg', connection: {}, pool: { min: 1, max: 1 } });
      let issued = false;
      session.client.acquireRawConnection = async () => {
        if (connectionError) throw connectionError;
        if (issued) throw new Error('Migration apply session cannot be replaced');
        issued = true;
        return connection;
      };
      session.client.validateConnection = () => !connectionError;
      // This helper owns the session's lifetime, not pool eviction.
      session.client.destroyRawConnection = async () => {};
      await run(session);
    }
    if (connectionError) throw connectionError;
  } finally {
    // Closing this non-pooled session releases its locks, including when an
    // acquisition response was lost. No unlock can reach a different backend.
    try {
      await session?.destroy();
    } finally {
      await connection.end();
    }
  }
}
