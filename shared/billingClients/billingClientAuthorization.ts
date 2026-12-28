import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { assertMspResourcePermission, MspPermissionError } from '@alga-psa/authorization/rbac';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';

export async function requireBillingClient(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  clientId: string,
  resource: 'billing' | 'client',
  action: 'read' | 'create' | 'update' | 'delete',
  allowTestBypass = true,
) {
  await assertMspResourcePermission(
    user, tenant, resource, action, `Permission denied: ${resource} ${action} required`, trx, allowTestBypass,
  );
  const query = await scopedBillingClientQuery(trx, tenant, user, clientId, action);
  const client = await (action === 'read' ? query.row : query.row.forUpdate()).first();
  if (!client) {
    throw new MspPermissionError('Permission denied: you do not have access to this client’s billing.');
  }
  return client;
}

export async function scopedBillingClientQuery(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  clientId: string,
  action: 'read' | 'create' | 'update' | 'delete',
) {
  const scope = await createClientScopeContext(conn, tenant, user);
  const row = tenantDb(conn, tenant).table('clients').where({ client_id: clientId });
  (await scope.narrowing('client')).apply(row);
  if (action !== 'read') (await scope.narrowing('client', undefined, action)).apply(row);
  return { row };
}
