import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import type { IPaymentProviderConfig } from '@alga-psa/types';

const primary = 'stripe_payment_secret_key';
const alternate = 'stripe_payment_secret_key_alternate';

// Older rows used the path only to indicate a configured tenant key.
function activeSlot(tenant: string, config?: IPaymentProviderConfig) {
  return config?.credentials_vault_path === `tenant/${tenant}/${alternate}` ? alternate : primary;
}

export function inactiveStripeKey(tenant: string, config?: IPaymentProviderConfig) {
  return activeSlot(tenant, config) === primary ? alternate : primary;
}

export async function readStripeCredentials(knex: Knex, tenant: string) {
  const provider = await getSecretProviderInstance();
  return knex.transaction(async (trx) => {
    // Keep the selected row and its vault value together while a rotation commits.
    const config = await tenantDb(trx, tenant).table<IPaymentProviderConfig>('payment_provider_configs')
      .where({ provider_type: 'stripe' }).forShare().first();
    const secretKey = config && await provider.getTenantSecret(tenant, activeSlot(tenant, config));
    return { config, secretKey };
  });
}

export async function withLockedStripeConfig<T>(
  knex: Knex, tenant: string,
  callback: (trx: Knex.Transaction, config: IPaymentProviderConfig | undefined, afterCommit: (work: (connection?: unknown) => Promise<void>) => void) => Promise<T>,
) {
  const afterCommitWork: Array<(connection?: unknown) => Promise<void>> = [];
  const lockName = `stripe-connect:${tenant}`;
  // A session lock survives the config transaction's commit, allowing external
  // cleanup to finish (or remain retryable) before a new connection can enter.
  const connection = (knex as any).client?.acquireConnection
    ? await (knex as any).client.acquireConnection()
    : undefined;
  try {
    if (connection) await connection.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockName]);
    const result = await knex.transaction(async (trx) => {
      // Test doubles without a dedicated connection retain transaction locking.
      if (!connection) await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [lockName]);
      const config = await tenantDb(trx, tenant).table<IPaymentProviderConfig>('payment_provider_configs')
        .where({ provider_type: 'stripe' }).forUpdate().first();
      return callback(trx, config, (work) => afterCommitWork.push(work));
    }, connection ? { connection } : undefined);
    for (const work of afterCommitWork) await work(connection);
    return result;
  } finally {
    if (connection) {
      try { await connection.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockName]); }
      finally { await (knex as any).client.releaseConnection(connection); }
    }
  }
}
