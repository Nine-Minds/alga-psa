import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/** While a tenant is held for a full import, the runner skips every other job it is given and reports success. */
export class TenantImportActiveError extends Error {
  readonly code = 'TENANT_IMPORT_ACTIVE';
  constructor() {
    super('TENANT_IMPORT_ACTIVE');
    this.name = 'TenantImportActiveError';
  }
}

/** By code: each built module carries its own copy of the class, so `instanceof` fails between them. */
export function isTenantImportActiveError(error: unknown): error is TenantImportActiveError {
  return (error as { code?: unknown } | null)?.code === 'TENANT_IMPORT_ACTIVE';
}

export async function isHeldForTenantImport(knex: Knex, tenant: string): Promise<boolean> {
  return Boolean(await tenantDb(knex, tenant).table('tenants').where({ suspended_reason: 'amp_tenant_import' }).first('tenant'));
}

/**
 * Throws when the tenant is held. The shared lock orders the caller's transaction against a hold that is
 * starting: either the hold is seen here, or it finds what this transaction wrote and withdraws it.
 */
export async function refuseWhileHeld(trx: Knex.Transaction, tenant: string): Promise<void> {
  const target = await tenantDb(trx, tenant).table('tenants').forShare().first('suspended_reason');
  if (target?.suspended_reason === 'amp_tenant_import') throw new TenantImportActiveError();
}

/** Writes the row a background job is about to be scheduled for, unless the runner would skip that job. */
export async function unlessHeld<T>(knex: Knex, tenant: string, write: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
  return knex.transaction(async trx => {
    await refuseWhileHeld(trx, tenant);
    return write(trx);
  });
}
