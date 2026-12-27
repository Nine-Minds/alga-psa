import { catalogCostPolicyForApi } from './catalogCostPolicy';
import type { IService } from '@/interfaces/billing.interfaces';
import { normalizeGtin } from '@alga-psa/core';
import { BaseService, ServiceContext, ListResult, tenantDb, withTransaction } from '@alga-psa/db';
import { onlyPublishedPriceBookRows } from '@alga-psa/billing/lib/catalog/priceBooks';
import { splitServicePricesByEffectiveDate } from '@alga-psa/billing/models/service';
import {
  createProductCore,
  updateProductCore,
  ProductCatalogCoreError,
} from '@alga-psa/billing/lib/catalog/productCatalogCore';
import { isServiceCatalogPricingError } from '@alga-psa/billing/lib/catalog/serviceCatalogPricing';
import { activateDuePriceBookItems } from '@alga-psa/billing/lib/catalog/priceBooks';
import { deleteServiceWithValidation } from '@alga-psa/shared/billingClients';
import { ListOptions } from '../controllers/types';
import { publishServiceCatalogSearchEvent } from './ServiceCatalogService';
import { ConflictError, NotFoundError, ValidationError } from '../middleware/apiMiddleware';

type SortField = 'service_name' | 'billing_method' | 'default_rate';

type FilterOptions = {
  search?: string;
  category_id?: string | null;
  is_active?: boolean;
  is_license?: boolean;
};

/** Map the transport-neutral core errors onto the REST error classes. */
function mapProductCoreError(error: unknown): never {
  if (error instanceof ProductCatalogCoreError) {
    if (error.code === 'not_found') throw new NotFoundError(error.message);
    if (error.code === 'validation') throw new ValidationError(error.message);
    throw new ConflictError(error.message);
  }
  if (isServiceCatalogPricingError(error)) {
    throw new ValidationError(error.message, { issues: error.issues });
  }
  throw error;
}

export class ProductCatalogService extends BaseService<IService> {
  constructor() {
    super({
      tableName: 'service_catalog',
      primaryKey: 'service_id',
      tenantColumn: 'tenant',
      searchableFields: ['service_name', 'description', 'sku', 'barcode', 'product_category'],
      defaultSort: 'service_name',
      defaultOrder: 'asc'
    });
  }

  async list(options: ListOptions, context: ServiceContext): Promise<ListResult<IService>> {
    const { knex } = await this.getKnex();
    const tenant = context.tenant;
    const db = tenantDb(knex, tenant);
    await activateDuePriceBookItems(knex, tenant);

    const page = options.page ?? 1;
    const limit = options.limit ?? 25;
    const offset = (page - 1) * limit;

    const filters = (options.filters ?? {}) as FilterOptions;

    const sortField = this.normalizeSortField(options.sort);
    const sortOrder = this.normalizeOrder(options.order);

    const applyFilters = (query: any) => {
      // Always filter to products only
      query.where('sc.item_kind', 'product');

      if (filters.is_active !== undefined) {
        query.where('sc.is_active', filters.is_active);
      }
      if (filters.category_id !== undefined) {
        if (filters.category_id === null) {
          query.whereNull('sc.category_id');
        } else {
          query.where('sc.category_id', filters.category_id);
        }
      }
      const trimmedSearch = filters.search?.trim();
      if (trimmedSearch) {
        const term = `%${trimmedSearch}%`;
        const barcodeTerm = `%${normalizeGtin(trimmedSearch)}%`;
        query.andWhere((builder: any) => {
          builder
            .whereILike('sc.service_name', term)
            .orWhereILike('sc.description', term)
            .orWhereILike('sc.sku', term)
            .orWhereILike('sc.barcode', barcodeTerm)
            .orWhereILike('sc.product_category', term);
        });
      }
      return query;
    };

    const sortColumnMap: Record<SortField, string> = {
      service_name: 'sc.service_name',
      billing_method: 'sc.billing_method',
      default_rate: 'sc.default_rate'
    };

    const baseQuery = db.table('service_catalog as sc');

    // Count
    const countResult = await applyFilters(baseQuery.clone())
      .count('sc.service_id as count')
      .first();
    const total = parseInt(countResult?.count as string) || 0;

    // Data query with join
    const productsQuery = applyFilters(
      db.tenantJoin(baseQuery.clone(), 'service_types as st', 'sc.custom_service_type_id', 'st.id', { type: 'left' })
        .select(
          'sc.service_id',
          'sc.service_name',
          'sc.custom_service_type_id',
          'sc.billing_method',
          knex.raw('CAST(sc.default_rate AS FLOAT) as default_rate'),
          'sc.unit_of_measure',
          'sc.category_id',
          'sc.tenant',
          'sc.description',
          'sc.item_kind',
          'sc.is_active',
          'sc.sku',
          'sc.barcode',
          knex.raw('CAST(sc.cost AS FLOAT) as cost'),
          'sc.cost_currency',
          'sc.vendor',
          'sc.manufacturer',
          'sc.product_category',
          'sc.is_license',
          'sc.license_term',
          'sc.license_billing_cadence',
          'sc.tax_rate_id',
          'st.name as service_type_name'
        )
    )
      .orderBy(sortColumnMap[sortField], sortOrder)
      .modify((qb: any) => {
        if (sortField !== 'service_name') {
          qb.orderBy('sc.service_name', 'asc');
        }
        qb.orderBy('sc.service_id', 'asc');
      })
      .limit(limit)
      .offset(offset);

    const productsData = await productsQuery;

    // Fetch prices for returned products
    const serviceIds = productsData.map((s: any) => s.service_id);
    const allPrices = serviceIds.length > 0
      ? await onlyPublishedPriceBookRows(db.table('service_prices'), 'service_prices')
          .whereIn('service_id', serviceIds)
          .select('*')
          .orderBy([{ column: 'display_order' }, { column: 'currency_code' }])
      : [];

    const pricesByService: Record<string, any[]> = {};
    for (const price of allPrices) {
      if (!pricesByService[price.service_id]) {
        pricesByService[price.service_id] = [];
      }
      pricesByService[price.service_id].push(price);
    }

    // Current price per currency in `prices`; future-dated rows in
    // `scheduled_prices` (same split as the service catalog and the model read
    // paths) so an API consumer cannot read a not-yet-effective rate.
    const costPolicy = await catalogCostPolicyForApi(context, knex);
    let products = productsData.map((service: any) => {
      const { current, scheduled } = splitServicePricesByEffectiveDate(
        pricesByService[service.service_id] || [],
      );
      const primary = current.find((price: any) => Number(price.display_order ?? 0) === 0);
      return costPolicy.project({ ...service, ...(primary ? { default_rate: Number(primary.rate) } : {}), prices: current, scheduled_prices: scheduled });
    });

    // Post-filter by is_license if specified
    if (filters.is_license !== undefined) {
      products = products.filter((p: any) => Boolean(p.is_license) === filters.is_license);
      return {
        data: products,
        total: products.length
      };
    }

    return { data: products, total };
  }

  async getById(id: string, context: ServiceContext): Promise<IService | null> {
    const { knex } = await this.getKnex();
    const tenant = context.tenant;
    const db = tenantDb(knex, tenant);
    await activateDuePriceBookItems(knex, tenant);

    const product = await db.tenantJoin(db.table('service_catalog as sc'), 'service_types as st', 'sc.custom_service_type_id', 'st.id', { type: 'left' })
      .where('sc.service_id', id)
      .select(
        'sc.*',
        knex.raw('CAST(sc.default_rate AS FLOAT) as default_rate'),
        knex.raw('CAST(sc.cost AS FLOAT) as cost'),
        'st.name as service_type_name'
      )
      .first();

    if (!product) return null;
    if (product.item_kind !== 'product') return null;

    const prices = await onlyPublishedPriceBookRows(db.table('service_prices'), 'service_prices')
      .where('service_id', id)
      .select('*')
      .orderBy([{ column: 'display_order' }, { column: 'currency_code' }]);

    const { current, scheduled } = splitServicePricesByEffectiveDate(prices);
    const primary = current.find((price: any) => Number(price.display_order ?? 0) === 0);
    const costPolicy = await catalogCostPolicyForApi(context, knex);
    return costPolicy.project({ ...product, ...(primary ? { default_rate: Number(primary.rate) } : {}), prices: current, scheduled_prices: scheduled } as IService);
  }

  async create(data: Partial<IService>, context: ServiceContext): Promise<IService> {
    const { knex } = await this.getKnex();
    const tenant = context.tenant;

    const rawData = data as any;
    const {
      prices,
      scheduled_prices: scheduledPrices,
      billing_method: _billing_method,
      unit_of_measure,
      ...rest
    } = rawData;
    // currency_code (single-price shorthand) rides in `rest`; createProductCore
    // owns its expansion into prices[] and keeps it out of the insert.

    // DD-2/F-2: resolve the product cost currency when not explicitly provided.
    // Products are tenant-scoped (no client_id), so precedence is:
    // explicit input -> tenant default (default_billing_settings) -> 'USD'.
    // We read default_billing_settings directly with the tenant-scoped knex
    // rather than calling resolveClientBillingCurrency() (a withAuth action that
    // would double-resolve auth/tenant). Set explicitly because
    // service_catalog.cost_currency DB column defaults to 'USD' when unset.
    let costCurrency = rest.cost_currency;
    if (!costCurrency) {
      const billingSettings = await tenantDb(knex, tenant).table('default_billing_settings')
        .select('default_currency_code')
        .first();
      // LEVERAGE: friction tenant-currency-usd-fallback — REST create still falls back to 'USD'; the AMP applier resolves strictly via resolveConfiguredTenantCurrency and fails the row instead.
      costCurrency = billingSettings?.default_currency_code || 'USD';
    }

    // Publication happens only after commit so search consumers can read it.
    const createdResult = await withTransaction(knex, async (trx) => {
      try {
        const created = await createProductCore(trx, tenant, {
          ...rest,
          prices,
          scheduled_prices: scheduledPrices,
          unit_of_measure,
          cost_currency: costCurrency,
        });
        return {
          serviceId: created.serviceId,
          itemKind: 'product' as const,
          changedFields: created.changedFields,
        };
      } catch (error) {
        mapProductCoreError(error);
      }
    });

    await publishServiceCatalogSearchEvent('SERVICE_CATALOG_CREATED', tenant, createdResult.serviceId, {
      userId: context.userId,
      itemKind: createdResult.itemKind,
      changedFields: createdResult.changedFields,
    });

    return this.getById(createdResult.serviceId, context) as Promise<IService>;
  }

  async update(id: string, data: Partial<IService>, context: ServiceContext): Promise<IService> {
    const { knex } = await this.getKnex();
    const tenant = context.tenant;

    // One transaction for the catalog row and its prices: a failure after the
    // catalog write leaves no partial state.
    const { changedFields } = await withTransaction(knex, async (trx) => {
      try {
        return await updateProductCore(trx, tenant, id, data as Record<string, any>);
      } catch (error) {
        mapProductCoreError(error);
      }
    });

    await publishServiceCatalogSearchEvent('SERVICE_CATALOG_UPDATED', tenant, id, {
      userId: context.userId,
      itemKind: 'product',
      changedFields,
    });

    return this.getById(id, context) as Promise<IService>;
  }

  async delete(id: string, context: ServiceContext): Promise<void> {
    const { knex } = await this.getKnex();
    const tenant = context.tenant;

    const result = await deleteServiceWithValidation(knex, tenant, id, context.userId, 'product');
    if (result.code === 'NOT_FOUND') {
      throw new NotFoundError('Product not found');
    }
    if (!result.deleted) {
      throw new ConflictError(result.message ?? 'Cannot delete product', {
        dependencies: result.dependencies.filter((dependency) => dependency.blocking !== false),
      });
    }

    await publishServiceCatalogSearchEvent('SERVICE_CATALOG_DELETED', tenant, id, {
      userId: context.userId,
      itemKind: 'product',
    });
  }

  private normalizeSortField(sort?: string | null): SortField {
    const allowed: SortField[] = ['service_name', 'billing_method', 'default_rate'];
    if (allowed.includes(sort as SortField)) {
      return sort as SortField;
    }
    return 'service_name';
  }

  private normalizeOrder(order: string | null | undefined): 'asc' | 'desc' {
    if (order === 'asc' || order === 'desc') {
      return order;
    }
    return 'asc';
  }
}
