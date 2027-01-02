import type { Knex } from 'knex';
import { advanceCatalogRateRevision, catalogRateFieldsChanged, hasCatalogRateFields, lockCatalogRateFields, withTransaction, tenantDb } from '@alga-psa/db';
import { v4 as uuidv4 } from 'uuid';
import { RequestLocalAuthorizationCache, resolveNarrowedReadScope } from '@alga-psa/authorization';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { applySystemTaskPatch } from '../lib/projects/projectTaskWriteCore';
import { lockTenantBilling } from './billingMutationLock';
import { detachProductDocuments } from '../lib/productDocuments';
import type { DeletionValidationResult, IService, IServicePrice, IServiceCategory, ISO8601String, IUserWithRoles } from '@alga-psa/types';

export type ServiceListOptions = {
  search?: string;
  item_kind?: 'service' | 'product' | 'any';
  is_active?: boolean;
  billing_method?: 'fixed' | 'hourly' | 'usage' | 'per_unit';
  category_id?: string | null;
  custom_service_type_id?: string;
  sort?: 'service_name' | 'billing_method' | 'default_rate';
  order?: 'asc' | 'desc';
};

export type PaginatedServicesResponse = {
  services: IService[];
  totalCount: number;
  page: number;
  pageSize: number;
};

export async function getServiceCategories(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string
): Promise<IServiceCategory[]> {
  return tenantDb(knexOrTrx, tenant).table<IServiceCategory>('service_categories').select('*');
}

export async function getServices(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  page: number = 1,
  pageSize: number = 999,
  options: ServiceListOptions = {}
): Promise<PaginatedServicesResponse> {
  const offset = (page - 1) * pageSize;

  type SortField = NonNullable<ServiceListOptions['sort']>;
  const sortFields: SortField[] = ['service_name', 'billing_method', 'default_rate'];
  const sortField: SortField = sortFields.includes(options.sort as SortField)
    ? (options.sort as SortField)
    : 'service_name';

  const defaultOrderForSort: Record<SortField, 'asc' | 'desc'> = {
    service_name: 'asc',
    billing_method: 'asc',
    default_rate: 'asc'
  };

  const sortOrder: 'asc' | 'desc' =
    options.order === 'asc' || options.order === 'desc' ? options.order : defaultOrderForSort[sortField];

  const sanitizedOptions: ServiceListOptions & { sort: SortField; order: 'asc' | 'desc' } = {
    search: options.search?.trim() ? options.search.trim() : undefined,
    item_kind: options.item_kind ?? 'service',
    is_active: options.is_active,
    billing_method: options.billing_method,
    category_id: options.category_id,
    custom_service_type_id: options.custom_service_type_id,
    sort: sortField,
    order: sortOrder
  };
  const supportsServiceBillingMetadata = sanitizedOptions.item_kind === 'service';

  const applyFilters = (query: Knex.QueryBuilder) => {
    if (sanitizedOptions.item_kind && sanitizedOptions.item_kind !== 'any') {
      query.where('sc.item_kind', sanitizedOptions.item_kind);
    }

    if (sanitizedOptions.is_active !== undefined) {
      query.where('sc.is_active', sanitizedOptions.is_active);
    }

    if (sanitizedOptions.billing_method && supportsServiceBillingMetadata) {
      query.where('sc.billing_method', sanitizedOptions.billing_method);
    }

    if (sanitizedOptions.custom_service_type_id) {
      query.where('sc.custom_service_type_id', sanitizedOptions.custom_service_type_id);
    }

    if (sanitizedOptions.category_id !== undefined) {
      if (sanitizedOptions.category_id === null) {
        query.whereNull('sc.category_id');
      } else {
        query.where('sc.category_id', sanitizedOptions.category_id);
      }
    }

    if (sanitizedOptions.search) {
      const term = `%${sanitizedOptions.search}%`;
      query.andWhere((builder) => {
        builder.whereILike('sc.service_name', term).orWhereILike('sc.description', term).orWhereILike('sc.sku', term);
      });
    }

    return query;
  };

  const sortColumnMap: Record<SortField, string> = {
    service_name: 'sc.service_name',
    billing_method: 'sc.billing_method',
    default_rate: 'sc.default_rate'
  };
  const effectiveSortField: SortField =
    sanitizedOptions.sort === 'billing_method' && !supportsServiceBillingMetadata
      ? 'service_name'
      : sanitizedOptions.sort;

  const db = tenantDb(knexOrTrx, tenant);
  const baseQuery = db.table('service_catalog as sc');

  const countResult = await applyFilters(baseQuery.clone()).count('sc.service_id as count').first();
  const totalCount = parseInt((countResult?.count as string) || '0', 10);

  const servicesData = await applyFilters(
    (() => {
      const query = baseQuery.clone();
      db.tenantJoin(query, 'service_types as st', 'sc.custom_service_type_id', 'st.id', { type: 'left' });
      return query.select(
        'sc.service_id',
        'sc.service_name',
        'sc.custom_service_type_id',
        'sc.billing_method',
        knexOrTrx.raw('CAST(sc.default_rate AS FLOAT) as default_rate'),
        'sc.unit_of_measure',
        'sc.category_id',
        'sc.tenant',
        'sc.description',
        'sc.item_kind',
        'sc.is_active',
        'sc.sku',
        knexOrTrx.raw('CAST(sc.cost AS FLOAT) as cost'),
        'sc.cost_currency',
        'sc.vendor',
        'sc.manufacturer',
        'sc.product_category',
        'sc.is_license',
        'sc.license_term',
        'sc.license_billing_cadence',
        'sc.tax_rate_id',
        'st.name as service_type_name'
      );
    })()
  )
    .orderBy(sortColumnMap[effectiveSortField], sanitizedOptions.order)
    .modify((queryBuilder) => {
      if (effectiveSortField !== 'service_name') {
        queryBuilder.orderBy('sc.service_name', 'asc');
      }
      queryBuilder.orderBy('sc.service_id', 'asc');
    })
    .limit(pageSize)
    .offset(offset);

  const serviceIds = servicesData.map((s: { service_id: string }) => s.service_id);
  const allPrices = serviceIds.length
    ? await db.table<IServicePrice>('service_prices').whereIn('service_id', serviceIds).select('*')
    : [];

  const pricesByService = allPrices.reduce<Record<string, IServicePrice[]>>((acc, price) => {
    if (!acc[price.service_id]) acc[price.service_id] = [];
    acc[price.service_id].push(price);
    return acc;
  }, {});

  const services: IService[] = servicesData.map((row: any) => ({
    ...row,
    prices: pricesByService[row.service_id] ?? []
  })) as IService[];

  return { services, totalCount, page, pageSize };
}

export type CreateServiceInput = Omit<IService, 'service_id' | 'tenant'>;

export async function createService(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  serviceData: CreateServiceInput
): Promise<IService> {
  if (!knexOrTrx.isTransaction) return withTransaction(knexOrTrx, (trx) => createService(trx, tenant, serviceData));
  const service_id = uuidv4();
  const now = (knexOrTrx as any).fn?.now ? (knexOrTrx as any).fn.now() : new Date().toISOString();

  const [created] = await tenantDb(knexOrTrx, tenant).table('service_catalog')
    .insert({
      ...serviceData,
      service_id,
      tenant,
      item_kind: (serviceData as any).item_kind ?? 'service',
      created_at: now,
      updated_at: now
    })
    .returning('*');

  await advanceCatalogRateRevision(knexOrTrx as Knex.Transaction, tenant);
  return created as IService;
}

export async function updateService(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  serviceId: string,
  serviceData: Partial<IService>
): Promise<IService> {
  const now = (knexOrTrx as any).fn?.now ? (knexOrTrx as any).fn.now() : new Date().toISOString();
  if (!knexOrTrx.isTransaction) return withTransaction(knexOrTrx, (trx) => updateService(trx, tenant, serviceId, serviceData));
  const trx = knexOrTrx as Knex.Transaction;
  if (hasCatalogRateFields(serviceData)) await lockTenantBilling(trx, tenant);
  const previousRates = await lockCatalogRateFields(trx, tenant, serviceId, serviceData);
  const [updated] = await tenantDb(trx, tenant).table('service_catalog')
    .where({ service_id: serviceId })
    .update({ ...serviceData, updated_at: now })
    .returning('*');

  if (updated && catalogRateFieldsChanged(previousRates, updated)) await advanceCatalogRateRevision(trx, tenant);
  return updated as IService;
}

/** Catalog deletion checks dependencies and clears references across the tenant. */
export async function canAccessCatalogDeletionDependencies(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles
): Promise<boolean> {
  const requestCache = new RequestLocalAuthorizationCache();
  for (const resourceType of ['project', 'ticket', 'time_entry']) {
    // Filtering dependencies would hide blockers and leave some references intact.
    if (await resolveNarrowedReadScope(knex, { tenant, user, resourceType, requestCache })) {
      return false;
    }
  }
  return true;
}

export async function deleteServiceWithValidation(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  serviceId: string,
  actorUserId?: string,
  requiredKind?: 'product'
): Promise<DeletionValidationResult & { deleted?: boolean; itemKind?: 'service' | 'product' }> {
  return withTransaction(knexOrTrx, async (outer) => {
    await lockTenantBilling(outer, tenant);
    const existing = await tenantDb(outer, tenant)
      .table<Pick<IService, 'item_kind' | 'service_id'>>('service_catalog')
      .where({ service_id: serviceId })
      .forUpdate()
      .first('service_id', 'item_kind');

    if (!existing || (requiredKind && existing.item_kind !== requiredKind)) {
      return { canDelete: false, code: 'NOT_FOUND', dependencies: [], alternatives: [] };
    }

    const canonicalId = existing.service_id;
    const result = await deleteEntityWithValidation('service', canonicalId, outer, tenant, async (trx) => {
      const db = tenantDb(trx, tenant);
      await applySystemTaskPatch(
        trx, tenant, actorUserId ? { userId: actorUserId } : null,
        { serviceId: canonicalId }, { service_id: null }
      );
      for (const table of ['invoice_charge_details', 'project_template_tasks', 'project_phases', 'projects']) {
        await db.table(table).where({ service_id: canonicalId }).update({ service_id: null });
      }
      await db.table('service_request_definitions')
        .where({ linked_service_id: canonicalId })
        .update({ linked_service_id: null, linked_service_name_snapshot: null });

      // Service prices and rate tiers cascade through their catalog foreign keys.
      const removed = await db.table('service_catalog').where({ service_id: canonicalId }).del();
      if (removed > 0) await advanceCatalogRateRevision(trx, tenant);
      await detachProductDocuments(trx, tenant, canonicalId);
    });

    return { ...result, itemKind: existing.item_kind };
  });
}

export async function deleteService(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  serviceId: string,
  actorUserId?: string
): Promise<void> {
  const result = await deleteServiceWithValidation(knexOrTrx, tenant, serviceId, actorUserId);
  if (!result.deleted && result.code !== 'NOT_FOUND') {
    throw new Error(result.message ?? 'Cannot delete service');
  }
}

export async function getServiceTypesForSelection(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string
): Promise<Array<{ id: string; name: string; is_standard: boolean }>> {
  const rows = await tenantDb(knexOrTrx, tenant).table('service_types')
    .where({ is_active: true })
    .select('id', 'name')
    .orderBy('name', 'asc');
  return rows.map((r: any) => ({
    ...r,
    is_standard: false,
  }));
}
