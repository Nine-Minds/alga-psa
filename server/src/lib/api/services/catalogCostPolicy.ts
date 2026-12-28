import { resolveCatalogCostPolicy } from '@alga-psa/auth/lib/catalogCostPolicy';
import type { ServiceContext } from '@alga-psa/db';
import type { Knex } from 'knex';
import { hasApiContextPermission } from '../middleware/apiContextPermission';

export function catalogCostPolicyForApi(context: ServiceContext, knex: Knex) {
  return resolveCatalogCostPolicy(context.user, () =>
    hasApiContextPermission(context, 'service', 'update', knex, { enforceScope: true }),
  );
}
