import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { getUserWithRoles, tenantDb } from '@alga-psa/db';
import type { RecordsExportDefinition } from '@alga-psa/shared/lib/recordsExport/definition';
import type { IUserWithRoles } from '@alga-psa/types';
import type { RecordsExportRequest } from '../types';

/** A screen is used by people of the organization; the API also by its service principals. */
const mayAsk = (definition: RecordsExportDefinition, user: IUserWithRoles): boolean =>
  user.user_type === 'internal' || (definition.origin === 'api' && (user.user_type as string) === 'service');

/** The user as they are now, or null when they may not act any more. */
export async function activeRequester(tenant: string, definition: RecordsExportDefinition, userId: string): Promise<IUserWithRoles | null> {
  const user = await getUserWithRoles(userId, tenant) as IUserWithRoles | null;
  return user && !user.is_inactive && mayAsk(definition, user) ? { ...user, tenant } : null;
}

/** Whether this person may read the records, and with them the service principal that asked on their behalf. */
export async function mayReadRecords(
  knex: Knex, tenant: string, definition: RecordsExportDefinition, user: IUserWithRoles, viaPrincipalUserId?: string,
): Promise<boolean> {
  if (!mayAsk(definition, user) || !await hasPermission({ ...user, tenant }, definition.resource, 'read', knex)) return false;
  if (!viaPrincipalUserId) return true;
  const principal = await activeRequester(tenant, definition, viaPrincipalUserId);
  return principal !== null && hasPermission(principal, definition.resource, 'read', knex);
}

/** Whether the key that started the export could still start it. */
export async function keyStillWorks(knex: Knex, tenant: string, userId: string, request: RecordsExportRequest): Promise<boolean> {
  if (!request.apiKeyId) return true;
  return Boolean(await tenantDb(knex, tenant).table('api_keys')
    .where({ api_key_id: request.apiKeyId, user_id: request.viaPrincipalUserId ?? userId, active: true })
    .where((key) => key.whereNull('expires_at').orWhere('expires_at', '>', knex.fn.now()))
    .first('api_key_id'));
}
