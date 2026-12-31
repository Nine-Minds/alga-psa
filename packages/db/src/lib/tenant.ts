/**
 * @alga-psa/db - Tenant Database Utilities
 *
 * Provides tenant-aware database connections and transaction helpers.
 */

import Knex from './knex-turbopack';
import type { Knex as KnexType } from './knex-turbopack';
import { getKnexConfig } from './knexfile';
import logger from '@alga-psa/core/logger';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isReadOnlyError, retryOnReadOnly } from './readOnlyRetry';
import { flushAfterCommitHooks, settleSavepointHooks } from './afterCommit';

type PoolConfig = KnexType.PoolConfig & {
  afterCreate?: (connection: any, done: (err: Error | null, connection: any) => void) => void;
};

let sharedKnexInstance: KnexType | null = null;
let sharedKnexInitialization: Promise<KnexType> | null = null;
let sharedKnexDestruction: Promise<void> | null = null;
const tenantContext: AsyncLocalStorage<string | undefined> = (() => {
  const globalAny = globalThis as unknown as {
    __ALGA_PSA_TENANT_CONTEXT__?: AsyncLocalStorage<string | undefined>;
  };

  if (!globalAny.__ALGA_PSA_TENANT_CONTEXT__) {
    globalAny.__ALGA_PSA_TENANT_CONTEXT__ = new AsyncLocalStorage<string | undefined>();
  }

  return globalAny.__ALGA_PSA_TENANT_CONTEXT__;
})();

export function getTenantContext(): string | undefined {
  return tenantContext.getStore();
}

export async function runWithTenant<T>(tenant: string, fn: () => Promise<T>): Promise<T> {
  return tenantContext.run(tenant, fn);
}

/**
 * Runs `fn` with no tenant in context, whatever tenant the caller inherited.
 * The context is process-global, so a tenant entered elsewhere (e.g. via
 * createTenantKnex's enterWith) can otherwise reach code that never set one.
 */
export async function runWithoutTenant<T>(fn: () => Promise<T>): Promise<T> {
  return tenantContext.run(undefined, fn);
}

export async function getConnection(_tenantId?: string | null): Promise<KnexType> {
  if (sharedKnexDestruction) {
    await sharedKnexDestruction;
  }
  if (sharedKnexInstance) {
    return sharedKnexInstance;
  }

  // Configuration loads secrets asynchronously. Share the pending initialization
  // so concurrent cold requests cannot create and orphan separate pools.
  if (!sharedKnexInitialization) {
    sharedKnexInitialization = initializeTenantPool().finally(() => {
      sharedKnexInitialization = null;
    });
  }
  return sharedKnexInitialization;
}

async function initializeTenantPool(): Promise<KnexType> {
  const environment = process.env.NODE_ENV === 'test' ? 'development' : process.env.NODE_ENV || 'development';
  const baseConfig = await getKnexConfig(environment);
  logger.info('[db/tenant] Database configuration', {
    client: baseConfig.client,
    connection: {
      host: baseConfig.connection.host,
      port: baseConfig.connection.port,
      database: baseConfig.connection.database,
      user: baseConfig.connection.user,
      password: environment === 'development' ? baseConfig.connection.password : '[REDACTED]',
    },
    pool: baseConfig.pool,
  });

  const basePool = baseConfig.pool as PoolConfig | undefined;
  const parsedEnvMax = Number.parseInt(process.env.DB_POOL_MAX ?? '', 10);
  const configuredBaseMax = typeof basePool?.max === 'number' && basePool.max > 0 ? basePool.max : 12;
  // Cap default pool size so concurrent SSR bursts stay within direct Postgres/Citus max_connections (100).
  const poolMax = Number.isFinite(parsedEnvMax) && parsedEnvMax > 0 ? parsedEnvMax : Math.min(configuredBaseMax, 12);
  const parsedAcquireTimeout = Number.parseInt(process.env.DB_POOL_ACQUIRE_TIMEOUT ?? '', 10);
  const acquireTimeoutMillis =
    Number.isFinite(parsedAcquireTimeout) && parsedAcquireTimeout > 0 ? parsedAcquireTimeout : 10000;

  const poolConfig: PoolConfig = {
    ...basePool,
    min: 0,
    max: poolMax,
    idleTimeoutMillis: 30000,
    reapIntervalMillis: 1000,
    createTimeoutMillis: 3000, // REDUCED from 30s to 3s - fail fast instead of hanging
    acquireTimeoutMillis,
    destroyTimeoutMillis: 5000,
    afterCreate: (conn, done) => {
      conn.on('error', (err: Error) => {
        // A pool client can emit 'error' during shutdown (e.g. the test
        // database container stopping) after a test suite has swapped the
        // logger module. Logging is diagnostic here; never let it — or a
        // malformed logger binding — become an unhandled exception that
        // aborts the process.
        try {
          logger.error('[db/tenant] DB Connection Error:', err);
        } catch {
          // Connection errors are already surfaced by the pool's caller.
        }
      });
      done(null, conn);
    },
  };

  sharedKnexInstance = Knex({
    ...baseConfig,
    pool: poolConfig,
  });

  return sharedKnexInstance;
}

/**
 * Destroy the cached tenant Knex pool. Used by refreshTenantConnection()
 * to discard a pool that's started handing out read-only backend
 * connections (e.g. PgBouncer in front of a Patroni HA setup retains
 * stale backend connections after a coordinator failover).
 */
export async function destroyTenantConnection(): Promise<void> {
  if (!sharedKnexDestruction) {
    sharedKnexDestruction = (async () => {
      // A reset during cold initialization must also release that pending pool.
      // Initialization failures leave no pool to destroy and remain visible to
      // the original getConnection callers.
      await sharedKnexInitialization?.catch(() => undefined);
      const instance = sharedKnexInstance;
      try {
        await instance?.destroy();
      } finally {
        sharedKnexInstance = null;
      }
    })().finally(() => {
      sharedKnexDestruction = null;
    });
  }
  return sharedKnexDestruction;
}

/**
 * Force-recreate the tenant pool. Callers should use this after catching a
 * "read-only transaction" / "writing to worker nodes" / "cannot execute
 * UPDATE in a read-only" error, so the next call to getConnection() returns
 * a freshly-reconnected pool. Mirrors refreshAdminConnection() from
 * @alga-psa/db/admin.
 */
export async function refreshTenantConnection(): Promise<KnexType> {
  await destroyTenantConnection();
  return await getConnection(null);
}

/**
 * Run an operation against the tenant pool with one automatic retry on
 * read-only errors. For callers that don't fit the single-transaction
 * shape of withTenantTransactionRetryReadOnly (e.g. code that issues
 * multiple separate queries inside runWithTenant blocks).
 */
export async function retryOnTenantReadOnly<T>(
  op: () => Promise<T>,
  context?: { logLabel?: string }
): Promise<T> {
  return retryOnReadOnly(op, refreshTenantConnection, {
    logLabel: context?.logLabel ?? 'db/tenant',
    logger,
  });
}

export async function withTransaction<T>(
  tenantId: string,
  callback: (trx: KnexType.Transaction) => Promise<T>
): Promise<T>;
export async function withTransaction<T>(
  knexOrTrx: KnexType | KnexType.Transaction,
  callback: (trx: KnexType.Transaction) => Promise<T>
): Promise<T>;
export async function withTransaction<T>(
  tenantIdOrKnexOrTrx: string | KnexType | KnexType.Transaction,
  callback: (trx: KnexType.Transaction) => Promise<T>
): Promise<T> {
  if (typeof tenantIdOrKnexOrTrx === 'string') {
    const tenantId = tenantIdOrKnexOrTrx;
    const knex = await getConnection(tenantId);
    return ownTransaction(knex, tenantId, callback);
  }

  const maybeTrx = tenantIdOrKnexOrTrx as unknown as {
    commit?: unknown;
    rollback?: unknown;
  };

  const tenantId = getTenantContext();

  if (typeof maybeTrx?.commit === 'function' && typeof maybeTrx?.rollback === 'function') {
    // Nested frame: reuse the caller's trx and do NOT own the commit.
    // After-commit hooks registered in here attach to the shared trx and
    // flush only when the outermost owning frame commits.
    if (tenantId) {
      return tenantContext.run(tenantId, () => callback(tenantIdOrKnexOrTrx as KnexType.Transaction));
    }
    return callback(tenantIdOrKnexOrTrx as KnexType.Transaction);
  }

  const knex = tenantIdOrKnexOrTrx as KnexType;
  return ownTransaction(knex, tenantId, callback);
}

/**
 * Run `callback` in a new transaction this frame owns: open it (inside the
 * tenant context when one applies), and after a successful commit flush any
 * hooks registered via registerAfterCommit() before returning.
 */
async function ownTransaction<T>(
  knex: KnexType,
  tenantId: string | undefined,
  callback: (trx: KnexType.Transaction) => Promise<T>
): Promise<T> {
  const run = async (): Promise<T> => {
    let owned: KnexType.Transaction | undefined;
    const result = await knex.transaction((trx) => {
      owned = trx;
      return tenantId ? tenantContext.run(tenantId, () => callback(trx)) : callback(trx);
    });
    if (owned) {
      await flushAfterCommitHooks(owned, knex);
    }
    return result;
  };

  return tenantId ? tenantContext.run(tenantId, run) : run();
}

/**
 * Run a callback inside a tenant-scoped transaction with one automatic
 * retry on read-only errors.
 *
 * If the inner work throws a "read-only" error (see isReadOnlyError),
 * this drops the cached tenant pool, recreates it, and re-runs the
 * callback once. The original transaction has already been rolled back
 * by Knex when its inner query failed, so the retry executes a fresh
 * transaction against the new pool. Non-read-only errors propagate
 * unchanged.
 *
 * Use this in temporal activities and other tenant-path code that does
 * DB writes and may sit behind PgBouncer/Patroni HA.
 */
export async function withTenantTransactionRetryReadOnly<T>(
  tenantId: string,
  callback: (trx: KnexType.Transaction) => Promise<T>
): Promise<T> {
  try {
    const knex = await getConnection(tenantId);
    return await ownTransaction(knex, tenantId, callback);
  } catch (err) {
    if (!isReadOnlyError(err)) throw err;
    logger.warn(
      '[db/tenant] tenant pool returned a read-only connection (likely post-failover stale pool); refreshing pool and retrying once',
      { error: err instanceof Error ? err.message : String(err) }
    );
    await refreshTenantConnection();
    const knex = await getConnection(tenantId);
    return await ownTransaction(knex, tenantId, callback);
  }
}

/** Explicit rollback boundary within an existing transaction. Successful hooks
 * move to the parent; neither release nor rollback dispatches external work. */
export async function withSavepoint<T>(parent: KnexType.Transaction, callback: (trx: KnexType.Transaction) => Promise<T>): Promise<T> {
  if (!parent?.isTransaction) throw new Error('A savepoint requires an owning transaction');
  let savepoint: KnexType.Transaction | undefined;
  try {
    const result = await parent.transaction(trx => { savepoint = trx; return callback(trx); });
    if (savepoint) settleSavepointHooks(savepoint, parent);
    return result;
  } catch (error) {
    if (savepoint) settleSavepointHooks(savepoint);
    throw error;
  }
}

export async function createTenantKnex(
  tenantId?: string | null
): Promise<{ knex: KnexType; tenant: string | null }> {
  let tenant = tenantId ?? getTenantContext() ?? null;

  // Development-only escape hatch: fallback to the first tenant in the DB.
  // Default is strict (no fallback) so missing tenant wiring fails fast in dev.
  if (!tenant && process.env.NODE_ENV !== 'production' && process.env.ALGA_TENANT_FALLBACK === '1') {
    try {
      const knex = await getConnection(null);
      const row = await knex<{ tenant: string }>('tenants').select('tenant').first();
      tenant = row?.tenant ?? null;
    } catch {
      // ignore (DB might not be migrated yet)
    }
  }

  const knex = await getConnection(tenant);

  // Ensure downstream helpers relying on AsyncLocalStorage (e.g. requireTenantId)
  // can resolve the tenant in production when callers pass an explicit tenantId.
  // NOTE: enterWith does not reliably persist across async boundaries in Next.js turbopack.
  // Use runWithTenant() for guaranteed context propagation.
  if (tenant && getTenantContext() !== tenant) {
    tenantContext.enterWith(tenant);
  }

  return { knex, tenant };
}

/**
 * Backwards-compatibility hook used by some legacy pool code. For the new model,
 * tenant context is managed via AsyncLocalStorage; the pool connection itself is shared.
 */
export async function setTenantContext(_conn: any, tenantId?: string | null): Promise<void> {
  if (tenantId) {
    tenantContext.enterWith(tenantId);
  }
}

export async function resetTenantConnectionPool(): Promise<void> {
  await destroyTenantConnection();
}
