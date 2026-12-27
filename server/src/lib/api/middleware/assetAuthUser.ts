import type { AssetAuthUser } from '@alga-psa/authorization/assetReadAuthorization';
import type { ApiContext } from './apiMiddleware';

type AssetPrincipalContext = Pick<ApiContext, 'userId' | 'apiKeyId' | 'viaPrincipalUserId'> & {
  user?: (Omit<Partial<AssetAuthUser>, 'user_type' | 'roles'> & {
    user_type?: string | null;
    roles?: unknown;
  }) | null;
};

/** Map a verified transport context, including both parties to delegated access. */
export function toAssetAuthUser(context: AssetPrincipalContext): AssetAuthUser | null {
  const { user } = context;
  const userId = context.userId || user?.user_id;
  if (!user || !userId) return null;
  return {
    user_id: userId,
    user_type: user.user_type === 'client' || user.user_type === 'service' ? user.user_type : 'internal',
    clientId: user.clientId ?? user.client_id,
    portfolioClientIds: user.portfolioClientIds,
    roles: Array.isArray(user.roles) ? user.roles : undefined,
    role_ids: user.role_ids,
    apiKeyId: context.apiKeyId,
    viaPrincipalUserId: context.viaPrincipalUserId,
  };
}
