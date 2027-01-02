'use server';

import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { queryAuthorizedCatalog, type CatalogMappingChoice } from '@alga-psa/authorization/catalogQuery';

export interface PaginatedServicesResponse {
  services: CatalogMappingChoice[];
  totalCount: number;
  page: number;
  pageSize: number;
}

export interface ServiceListOptions {
  /**
   * Catalog kind filter.
   * - Omit to preserve legacy behavior (services only).
   * - Use 'product' for product-only lists.
   * - Use 'any' to include both services and products.
   */
  item_kind?: 'service' | 'product' | 'any';
}

export const getServices = withAuth(async (
  user,
  { tenant },
  page: number = 1,
  pageSize: number = 999,
  options: ServiceListOptions = {}
): Promise<PaginatedServicesResponse> => {
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
    const kind = options.item_kind ?? 'service';
    const result = await queryAuthorizedCatalog(trx, tenant, user, 'mapping', {
      page,
      limit: pageSize,
      item_kinds: kind === 'any' ? undefined : [kind],
    });
    if (!result) throw new Error('Permission denied: service read required');
    return { services: result.items, totalCount: result.totalCount, page, pageSize };
  });
});
