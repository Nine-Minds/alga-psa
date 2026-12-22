import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { tenantDb } from '@alga-psa/db';

/**
 * Records an administrator action against a SCIM connection.
 *
 * SCIM credential operations are security-relevant, so this write must land.
 */
export async function writeScimAudit(
  trx: Knex.Transaction,
  tenant: string,
  userId: string,
  operation: string,
  recordId: string,
  details: Record<string, unknown>
): Promise<void> {
  await tenantDb(trx, tenant).table('audit_logs').insert({
    tenant,
    audit_id: randomUUID(),
    user_id: userId,
    operation,
    table_name: 'scim_connections',
    record_id: recordId,
    changed_data: JSON.stringify({}),
    details: JSON.stringify(details),
    timestamp: trx.fn.now(),
  });
}
