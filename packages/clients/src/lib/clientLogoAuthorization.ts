import type { IUserWithRoles } from '@alga-psa/types';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { canChangeClientLogo } from '@alga-psa/authorization/clientFieldRedaction';
import { createClientAccessDecider } from '@alga-psa/authorization/clientReadAuthorization';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import {
  getClientPortalUserClientId,
  hasMspOrClientPortalOwnClientPermission,
  isClientPortalUser,
} from './authHelpers';

type ClientLogoAuthUser = IUserWithRoles & { clientId?: string | null };

/**
 * Evaluates whether the caller may change a client's logo under coarse permissions,
 * record scope, client existence, and both read and update field policies.
 */
export async function authorizeClientLogoChange(
  user: ClientLogoAuthUser,
  tenant: string,
  clientId: string,
): Promise<boolean> {
  if (!clientId) {
    return false;
  }

  const { knex } = await createTenantKnex();

  if (!(await hasMspOrClientPortalOwnClientPermission(user, tenant, clientId, 'client', 'update', knex))) {
    return false;
  }

  let effectiveUser: ClientLogoAuthUser = user;
  if (isClientPortalUser(user)) {
    const resolvedClientId = await getClientPortalUserClientId(user, tenant, knex);
    if (!resolvedClientId || resolvedClientId !== clientId) {
      return false;
    }
    effectiveUser = { ...user, clientId: resolvedClientId };
  }

  const scope = await createClientScopeContext(knex, tenant, effectiveUser);
  if (!(await scope.permits('client', clientId))) {
    return false;
  }

  const client = await tenantDb(knex, tenant)
    .table('clients')
    .select('client_id', 'client_name')
    .where({ client_id: clientId })
    .first();

  if (!client) {
    return false;
  }

  const [decideRead, decideUpdate] = await Promise.all([
    createClientAccessDecider(knex, tenant, effectiveUser, 'read'),
    createClientAccessDecider(knex, tenant, effectiveUser, 'update'),
  ]);

  const [readDecision, updateDecision] = await Promise.all([
    decideRead(client),
    decideUpdate(client),
  ]);

  if (!readDecision.allowed || !updateDecision.allowed) {
    return false;
  }

  return canChangeClientLogo(readDecision.redactedFields, updateDecision.redactedFields);
}
