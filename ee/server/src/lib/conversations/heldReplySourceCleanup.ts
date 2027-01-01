import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { purgeExpiredHeldReplySources } from '@alga-psa/ee-email-conversations';

/** Tenants still holding a body, whatever their plan or status. */
export function tenantsWithHeldReplySources(db: ReturnType<typeof tenantDb>) {
  return db.unscoped<{ tenant: string; purged_at: Date | null }>(
    'email_conversation_held_sources',
    'maintenance fanout narrows held reply cleanup to tenants that still hold a source',
  ).whereNull('purged_at').distinct('tenant');
}

export async function purgeHeldReplySources(db: Knex, tenantId: string): Promise<void> {
  await purgeExpiredHeldReplySources(db, tenantId);
}
