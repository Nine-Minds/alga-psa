import { withSavepoint, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import type { ISecretProvider } from '@alga-psa/core/secrets';

export function readCommittedSecret(provider: ISecretProvider, tenant: string, name: string) {
  return provider.getCommittedTenantSecret
    ? provider.getCommittedTenantSecret(tenant, name)
    : provider.getTenantSecret(tenant, name);
}

export function readLegacySecrets(provider: ISecretProvider, tenant: string, names: readonly string[]) {
  return provider.getTenantSecretGroup
    ? provider.getTenantSecretGroup(tenant, names)
    : Promise.all(names.map((name) => provider.getTenantSecret(tenant, name)));
}


/**
 * Serialize lazy migration with credential writes and deletion across replicas.
 * The transaction holds the lock only for persistence, never for endpoint I/O.
 */
export function withCredentialLock<T>(knex: Knex, tenant: string, operation: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
  const locked = async (trx: Knex.Transaction) => {
    await trx.raw('select pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['integration-credential-envelope', tenant]);
    return operation(trx);
  };
  return knex.isTransaction
    ? withSavepoint(knex as Knex.Transaction, locked)
    : withTransaction(knex, locked);
}

export function parseCredentialEnvelope(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
