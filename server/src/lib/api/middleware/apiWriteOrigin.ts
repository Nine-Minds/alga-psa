import { runWithWriteOrigin, type WriteOrigin } from '@alga-psa/db/writeOrigin';
import { runWithTenant } from '../../db';
import type { ApiContext } from './apiMiddleware';

/** The parts of an authenticated API context that say through which credential the request came in. */
export type ApiOriginContext = Pick<ApiContext, 'apiKeyId' | 'viaPrincipalUserId' | 'principal' | 'kind'> & {
  user?: { user_id?: string; user_type?: string | null } | null;
};

/**
 * Where the changes of an API request come from: the service principal behind the key, also when it acts
 * as a user, otherwise the key itself. The store's own key belongs to no workspace, so it counts as the system.
 */
export function apiWriteOrigin(context: ApiOriginContext): WriteOrigin {
  if (context.kind === 'system') return { kind: 'system' };

  const principalId =
    (context.principal?.kind === 'service' ? context.principal.userId : null)
    ?? context.viaPrincipalUserId
    ?? (context.user?.user_type === 'service' ? context.user.user_id : null);
  if (principalId) return { kind: 'service_principal', id: principalId };

  return { kind: 'api_key', ...(context.apiKeyId ? { id: context.apiKeyId } : {}) };
}

/** Runs an API handler in its tenant, with the origin of its changes set. Every REST handler goes through this. */
export function runWithApiContext<T>(context: ApiOriginContext & { tenant: string }, fn: () => Promise<T>): Promise<T> {
  return runWithWriteOrigin(apiWriteOrigin(context), () => runWithTenant(context.tenant, fn));
}
