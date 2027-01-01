import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { getUserWithRoles, tenantDb } from '@alga-psa/db';
import type { RecordsExportDefinition } from '@alga-psa/shared/lib/recordsExport/definition';
import type { IUserWithRoles } from '@alga-psa/types';
import type { RecordsExportCredential, RecordsExportRequest } from '../types';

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

/**
 * MCP and the AI chat make a key for every request and drop it afterwards. What such a caller has again the next time
 * is the connection, the agent or the chat behind the key. Undefined for a key that is itself the credential.
 */
export async function credentialBehindKey(knex: Knex, tenant: string, apiKeyId: string): Promise<RecordsExportCredential | undefined> {
  const key = await tenantDb(knex, tenant).table('api_keys').where({ api_key_id: apiKeyId }).first();
  const id = {
    mcp_user: key?.metadata?.grant_id,
    mcp_agent: key?.agent_id,
    // Every chat of a person has that person's full access, and a new chat has no id yet.
    ai_session: key?.user_id,
  }[key?.purpose as RecordsExportCredential['kind']] as string | undefined;
  return id ? { kind: key.purpose, id } : undefined;
}

/** Whether the key that started the export, or the credential behind it, could still start it. */
export async function keyStillWorks(knex: Knex, tenant: string, userId: string, request: RecordsExportRequest): Promise<boolean> {
  if (!request.apiKeyId) return true;
  switch (request.credential?.kind) {
    case 'mcp_user':
      return Boolean(await knex('mcp_oauth_grants')
        .where({ tenant, grant_id: request.credential.id, user_id: userId }).whereNull('revoked_at').first('grant_id'));
    case 'mcp_agent':
      return Boolean(await tenantDb(knex, tenant).table('agents')
        .where({ agent_id: request.credential.id, service_user_id: request.viaPrincipalUserId ?? userId, active: true }).first('agent_id'));
    case 'ai_session':
      return request.credential.id === userId;
  }
  return Boolean(await tenantDb(knex, tenant).table('api_keys')
    .where({ api_key_id: request.apiKeyId, user_id: request.viaPrincipalUserId ?? userId, active: true })
    .where((key) => key.whereNull('expires_at').orWhere('expires_at', '>', knex.fn.now()))
    .first('api_key_id'));
}
