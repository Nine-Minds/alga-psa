import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from './tenantDb';
import { withViaPrincipal } from './viaPrincipal';

export interface AuditLogParams {
  /** Workspace that owns the audited event, independent of the database connection. */
  tenant: string;
  userId?: string;
  /** Principal the user's request came through; recorded as `via_principal_user_id` in details. */
  viaPrincipalUserId?: string | null;
  operation: string;
  tableName: string;
  recordId: string;
  changedData: Record<string, unknown>;
  details: Record<string, unknown>;
}

export async function auditLog(
  knex: Knex | Knex.Transaction,
  params: AuditLogParams,
): Promise<void> {
  await tenantDb(knex, params.tenant).table('audit_logs').insert({
    audit_id: uuidv4(),
    tenant: params.tenant,
    user_id: params.userId,
    operation: params.operation,
    table_name: params.tableName,
    record_id: params.recordId,
    changed_data: params.changedData,
    details: withViaPrincipal(params, params.details, 'via_principal_user_id'),
    timestamp: new Date().toISOString(),
  });
}
