import 'server-only';

import type { Knex } from 'knex';
import { isMspPrincipalUserType, type IUser } from '@alga-psa/types';
import { hasPermission } from '@alga-psa/auth/rbac';
import { hasCatalogCostAccess } from '@alga-psa/authorization/catalogCostAccess';

const catalogCostFields = ['cost', 'cost_currency', 'catalog_unit_cost', 'catalog_cost_currency'] as const;
type CatalogCostFields = Partial<Record<(typeof catalogCostFields)[number], unknown>>;

/** Resolve once at the response boundary using the entry point's authenticated principal. */
export async function resolveCatalogCostPolicy(
  user: Pick<IUser, 'user_type'> | null | undefined,
  checkServiceUpdate: () => Promise<boolean>,
) {
  const msp = isMspPrincipalUserType(user?.user_type);
  const canViewCost = await hasCatalogCostAccess(user, checkServiceUpdate);

  return {
    canViewCost,
    project<T extends object>(row: T): T {
      const response: T & CatalogCostFields = { ...row };
      if (canViewCost) return response;

      for (const field of catalogCostFields) {
        if (!msp) {
          delete response[field];
        } else if (Object.hasOwn(response, field)) {
          response[field] = null;
        }
      }
      return response;
    },
  };
}

export function catalogCostPolicyForUser(user: IUser, knex?: Knex) {
  return resolveCatalogCostPolicy(user, () => hasPermission(user, 'service', 'update', knex));
}
