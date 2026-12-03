import type { Knex } from 'knex';

/**
 * A session lock spans the handler's independently committed ledger batches.
 * PostgreSQL releases it when the worker dies; no elapsed-time guess can evict
 * a slow but live handler. Reconciliation takes the same lock before recovery.
 */
export async function withMigrationApplyLock(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  run: () => Promise<void>,
): Promise<void> {
  const connection = await knex.client.acquireConnection();
  const key = `amp-handler:${tenant.toLowerCase()}:${migrationJobId.toLowerCase()}`;
  let locked = false;
  try {
    const result = await knex.raw('SELECT pg_try_advisory_lock(hashtextextended(?, 0)) AS locked', [key]).connection(connection);
    locked = Boolean(result.rows[0]?.locked);
    if (locked) await run();
  } catch (error) {
    if (!locked) {
      // A lost acquisition response may still have acquired the server lock.
      connection.__knex__disposed = error;
      await knex.client.destroyRawConnection(connection);
    }
    throw error;
  } finally {
    try {
      if (locked) await knex.raw('SELECT pg_advisory_unlock(hashtextextended(?, 0))', [key]).connection(connection);
    } catch (error) {
      // Never return a possibly locked session to the pool.
      connection.__knex__disposed = error;
      await knex.client.destroyRawConnection(connection);
      throw error;
    } finally {
      await knex.client.releaseConnection(connection);
    }
  }
}
