import type { Knex } from 'knex';
import type { AuthorizationDecision } from '@alga-psa/authorization/kernel';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  createAssetReadContext,
  type AssetReadAuthorizationContext,
} from './assetReadAuthorization';

export type AssetClientReadAuthorizer = (clientId: string) => Promise<boolean>;

export function clientMatchesAssetReadScope(
  clientId: string,
  decision: AuthorizationDecision,
): boolean {
  // Kernel grants and row constraints are separate; client lookups and cross-client
  // checkout holder checks must enforce the full conjunction because they do not pass
  // through a scoped SQL adapter.
  if (!decision.allowed || decision.scope.denied) return false;

  return (decision.scope.constraints ?? []).every((constraint) => {
    if (!constraint || typeof constraint !== 'object' || constraint.field !== 'client_id') return false;

    if (constraint.operator === 'eq') {
      return typeof constraint.value === 'string' && clientId === constraint.value;
    }
    if (constraint.operator === 'in') {
      return Array.isArray(constraint.value) &&
        constraint.value.every((value): value is string => typeof value === 'string') &&
        constraint.value.includes(clientId);
    }
    return false;
  });
}

export async function isClientInAssetReadScope(
  trx: Knex | Knex.Transaction,
  context: AssetReadAuthorizationContext,
  clientId: string,
): Promise<boolean> {
  const decision = await context.authorizationKernel.authorizeResource({
    subject: context.subject,
    resource: { type: 'asset', action: 'read', id: clientId },
    record: { id: clientId, clientId },
    requestCache: context.requestCache,
    knex: trx,
  });
  return clientMatchesAssetReadScope(clientId, decision);
}

export async function createAssetClientReadAuthorizer(
  trx: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
): Promise<AssetClientReadAuthorizer> {
  const context = await createAssetReadContext(trx, tenant, user);
  return async (clientId) => isClientInAssetReadScope(trx, context, clientId);
}
