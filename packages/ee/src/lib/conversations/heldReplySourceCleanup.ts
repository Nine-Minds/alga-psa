import type { Knex } from 'knex';

/** Community Edition holds no conversation replies. */
export async function tenantsWithHeldReplySources(_db: unknown): Promise<Array<{ tenant: string }>> {
  return [];
}

export async function purgeHeldReplySources(_db: Knex, _tenantId: string): Promise<void> {}
