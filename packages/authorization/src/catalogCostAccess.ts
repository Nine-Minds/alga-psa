import { isMspPrincipalUserType } from '@alga-psa/types';

/**
 * The one catalog-cost rule: an MSP principal holding `service:update`.
 * The caller supplies the permission check so each layer keeps its own RBAC
 * entry point (request user, transaction or API key).
 */
export async function hasCatalogCostAccess(
  user: { user_type?: string | null } | null | undefined,
  checkServiceUpdate: () => Promise<boolean>,
): Promise<boolean> {
  return isMspPrincipalUserType(user?.user_type) && checkServiceUpdate();
}
