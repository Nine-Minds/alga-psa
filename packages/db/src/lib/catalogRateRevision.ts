import type { Knex } from 'knex';
import { tenantDb } from './tenantDb';

const TABLE = 'catalog_rate_revisions';
const RATE_FIELDS = ['default_rate', 'cost', 'cost_currency'] as const;

export async function readCatalogRateRevision(db: Knex, tenant: string): Promise<string> {
  const row = await tenantDb(db, tenant).table(TABLE).first('revision');
  return String(row?.revision ?? 0);
}

/**
 * Record a live catalog change inside its owning transaction. Bind the xid from
 * the coordinator before routing the upsert to the tenant shard. The conflict
 * predicate increments once per tenant and transaction, including nested
 * writers and bulk imports, and naturally rolls back with a savepoint.
 */
export async function advanceCatalogRateRevision(trx: Knex.Transaction, tenant: string): Promise<void> {
  if (!trx.isTransaction) throw new Error('A catalog rate revision requires a transaction');
  const { rows: [transaction] } = await trx.raw('SELECT pg_current_xact_id()::text AS id');
  await trx(TABLE)
    .insert({ tenant, revision: 1, writer_transaction: transaction.id })
    .onConflict('tenant')
    .merge({
      revision: trx.raw('??.revision + 1', [TABLE]),
      writer_transaction: transaction.id,
    })
    .whereRaw('??.writer_transaction <> ?', [TABLE, transaction.id]);
}

export function hasCatalogRateFields(patch: object): boolean {
  const values = patch as Record<string, unknown>;
  return RATE_FIELDS.some((field) => values[field] !== undefined);
}

export async function lockCatalogRateFields(
  trx: Knex.Transaction, tenant: string, serviceId: string, patch: object,
): Promise<Record<string, unknown> | undefined> {
  if (!hasCatalogRateFields(patch)) return;
  return tenantDb(trx, tenant).table('service_catalog')
    .where({ service_id: serviceId }).forUpdate().first(...RATE_FIELDS);
}

export function catalogRateFieldsChanged(before: Record<string, unknown> | undefined, patch: object): boolean {
  if (!before) return false;
  const values = patch as Record<string, unknown>;
  return RATE_FIELDS.some((field) => {
    const value = values[field];
    if (value === undefined) return false;
    if (field === 'cost_currency' || value === null || before[field] === null) return value !== before[field];
    return Number(value) !== Number(before[field]);
  });
}
