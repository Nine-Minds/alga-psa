'use server';

import { catalogCostPolicyForUser } from '@alga-psa/auth/lib/catalogCostPolicy';
import type { IService } from '@alga-psa/types';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import { assertCommercialReadPermission } from '@alga-psa/auth/lib/commercialAccess';

export interface PaginatedServicesResponse {
  services: IService[];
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
  await assertCommercialReadPermission(user);
  const costPolicy = await catalogCostPolicyForUser(user);
  const { knex: db } = await createTenantKnex();

  const itemKind = options.item_kind ?? 'service';

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const offset = (page - 1) * pageSize;

    const base = tenantDb(trx, tenant).table('service_catalog as sc');
    if (itemKind !== 'any') {
      base.andWhere('sc.item_kind', itemKind);
    }

    const countRow = await base.clone().count('* as count').first();
    const totalCount = parseInt((countRow?.count as any) ?? '0', 10);

    const services = (await base
      .clone()
      .select('sc.*')
      .orderBy('sc.service_name', 'asc')
      .limit(pageSize)
      .offset(offset)) as unknown as IService[];

    return { services: services.map(costPolicy.project), totalCount, page, pageSize };
  });
});
