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

export const getServices = withAuth(async (user, { tenant }, page: number = 1, pageSize: number = 999): Promise<PaginatedServicesResponse> => {
  await assertCommercialReadPermission(user);
  const costPolicy = await catalogCostPolicyForUser(user);
  const { knex: db } = await createTenantKnex();

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const offset = (page - 1) * pageSize;
    const scopedDb = tenantDb(trx, tenant);

    const base = scopedDb.table('service_catalog as sc').where({ 'sc.item_kind': 'service' });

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
