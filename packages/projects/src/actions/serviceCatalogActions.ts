'use server';

import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { queryAuthorizedCatalog, type CatalogChoice } from '@alga-psa/authorization/catalogQuery';
import { assertResourceOperationOpen } from '@alga-psa/authorization/recordCreateAuthorization';

export interface PaginatedServicesResponse {
  services: CatalogChoice[];
  totalCount: number;
  page: number;
  pageSize: number;
}

export const getServices = withAuth(async (user, { tenant }, page: number = 1, pageSize: number = 999): Promise<PaginatedServicesResponse> => {
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
    await assertResourceOperationOpen(trx, { tenant, user, resourceType: 'project', operation: 'service_catalog' }, 'projects');
    const result = await queryAuthorizedCatalog(trx, tenant, user, 'choice', {
      page,
      limit: pageSize,
      item_kinds: ['service'],
    });
    if (!result) throw new Error('Permission denied: service read required');
    return { services: result.items, totalCount: result.totalCount, page, pageSize };
  });
});
