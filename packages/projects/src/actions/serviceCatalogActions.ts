'use server';

import { catalogCostPolicyForUser } from '@alga-psa/auth/lib/catalogCostPolicy';
import type { IService } from '@alga-psa/types';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { assertCommercialReadPermission } from '@alga-psa/auth/lib/commercialAccess';
import type { Knex } from 'knex';
import { assertResourceOperationOpen } from '@alga-psa/authorization/recordCreateAuthorization';

export interface PaginatedServicesResponse {
  services: IService[];
  totalCount: number;
  page: number;
  pageSize: number;
}

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

export const getServices = withAuth(async (user, { tenant }, page: number = 1, pageSize: number = 999): Promise<PaginatedServicesResponse> => {
  await assertCommercialReadPermission(user);
  const costPolicy = await catalogCostPolicyForUser(user);
  const { knex: db } = await createTenantKnex();
  // The catalog (names, rates) is closed to a seat technician whatever role they hold (`SEAT_AUTHORITY_PROJECTION.project`).
  await assertResourceOperationOpen(db, { tenant, user, resourceType: 'project', operation: 'service_catalog' }, 'projects');

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const offset = (page - 1) * pageSize;

    const base = tenantScopedTable(trx, 'service_catalog as sc', tenant)
      .where({ 'sc.item_kind': 'service' });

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
