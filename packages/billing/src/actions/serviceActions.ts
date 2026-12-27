'use server'

import { revalidatePath } from 'next/cache'
import Service, { parseServiceReadRows } from '../models/service';
import type { IService, IServiceType, IServicePrice, DeletionValidationResult } from '@alga-psa/types';
import { advanceCatalogRateRevision, createTenantKnex, readCatalogRateRevision, tenantDb, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { ServiceTypeModel } from '../models/serviceType'; // Import ServiceTypeModel
import { withAuth } from '@alga-psa/auth';
import { withSerializableAuth } from './serializableAuth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { hasCommercialReadPermission, COMMERCIAL_READ_DENIED_MESSAGE } from '@alga-psa/auth/lib/commercialAccess';
import {
  actionError,
  getActionErrorMessageKey,
  getActionErrorMessageParams,
  isAuthorizationThrow,
  permissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { normalizeGtin } from '@alga-psa/core';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { resolveCatalogTaxRateIdForCreate } from '@alga-psa/shared/billingClients/defaultTaxRate';
import {
  InvalidDefaultTaxRateError,
  InvalidTaxRateSelectionError,
} from '@alga-psa/shared/billingClients/defaultTaxRate';
import { applySystemTaskPatch } from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
import { detachProductDocuments, findProductImages } from '@alga-psa/shared/lib/productDocuments';
import { resolveDocumentReadScope } from '@alga-psa/shared/lib/documentAuthorization';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import {
  isServiceCatalogPricingError,
  writeServiceCatalogPricing,
  previewRemovedCurrentPrices,
  todayCalendarDate,
  type RemovedPricesPreview,
} from '../lib/catalog/serviceCatalogPricing';
import { lockTenantBilling } from '../lib/billing/billingMutationLock';
import { activateDuePriceBookItems, onlyPublishedPriceBookRows } from '../lib/catalog/priceBooks';
import {
  latestEffectivePriceRowsIncludingRetiredByCurrency,
  priceBookCreatedCatalogItemIds,
  primaryCurrencyFromEffectiveRows,
} from '../lib/catalog/publishedPriceBookRows';
import { getEffectiveTenantDefaultCurrency } from '../lib/catalog/tenantDefaultCurrency';

type ServiceCatalogSearchEventType =
  | 'SERVICE_CATALOG_CREATED'
  | 'SERVICE_CATALOG_UPDATED'
  | 'SERVICE_CATALOG_DELETED';

export type ServiceActionError = ActionMessageError | ActionPermissionError;

function isServiceActionError(value: unknown): value is ServiceActionError {
  return Boolean(
    value &&
      typeof value === 'object' &&
      ('actionError' in value || 'permissionError' in value)
  );
}

function serviceActionErrorFrom(error: unknown): ServiceActionError | null {
  if (error && typeof error === 'object') {
    const candidate = error as { permissionError?: unknown; actionError?: unknown };
    // Carry the key across the re-wrap; dropping it here would leave the boundary
    // with nothing to translate.
    const messageKey = getActionErrorMessageKey(error);
    const messageParams = getActionErrorMessageParams(error);
    if (typeof candidate.permissionError === 'string') {
      return permissionError(candidate.permissionError, messageKey, messageParams);
    }
    if (typeof candidate.actionError === 'string') {
      return actionError(candidate.actionError, messageKey, messageParams);
    }
  }

  if (error instanceof Error) {
    const message = error.message;
    if (isAuthorizationThrow(error)) {
      return permissionError(message);
    }
    if (message === 'Service type name is required') {
      return actionError(message);
    }
    if (message === 'custom_service_type_id is required to create a service.') {
      return actionError('Select a service type before saving.', 'msp/service-catalog:errors.service.selectType');
    }
    if (message.includes('ServiceType ID') && message.includes('not found')) {
      return actionError('The selected service type was not found. Please refresh and choose another service type.', 'msp/service-catalog:errors.service.typeNotFound');
    }
    if (message === 'billing_method is required to create a service.') {
      return actionError('Select a billing method before saving.', 'msp/service-catalog:errors.service.selectBillingMethod');
    }
    if (message.includes('Service with id') && message.includes('not found')) {
      return actionError('Service not found. It may have been deleted. Please refresh and try again.', 'msp/service-catalog:errors.service.notFoundRefresh');
    }
    if (message === 'Product not found') {
      return actionError('Product not found. It may have already been deleted.', 'msp/service-catalog:errors.product.alreadyDeleted');
    }
    if (message === 'Service type already exists') {
      return actionError('A service type with this name already exists.', 'msp/service-catalog:errors.serviceType.duplicateName');
    }
    if (message.includes('Service type with id') && message.includes('not found')) {
      return actionError('Service type not found. It may have been deleted. Please refresh and try again.', 'msp/service-catalog:errors.serviceType.notFoundRefresh');
    }
    if (message === 'Service type not found.') {
      return actionError('Service type not found. It may have been deleted. Please refresh and try again.', 'msp/service-catalog:errors.serviceType.notFoundRefresh');
    }
    if (message.includes('currently in use')) {
      return actionError(message);
    }
  }

  const dbError = error as { code?: string; constraint?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected service values is invalid. Please refresh and try again.', 'msp/service-catalog:errors.service.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required service field: ${dbError.column}.`,
          'msp/service-catalog:errors.service.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required service field.', 'msp/service-catalog:errors.service.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected service, category, tax rate, or service type is no longer available. Please refresh and try again.', 'msp/service-catalog:errors.service.referenceMissing');
  }
  if (dbError?.code === '23505') {
    if (dbError.constraint?.includes('service_catalog_product_barcode_unique')) {
      return actionError('A product with this barcode already exists. Use a different barcode or edit the existing product.', 'msp/service-catalog:errors.product.barcodeExists');
    }
    if (dbError.constraint?.includes('service_catalog_product_sku_unique')) {
      return actionError('A product with this SKU already exists. Use a different SKU or edit the existing product.', 'msp/service-catalog:errors.product.skuExists');
    }
    return actionError('A service or product with these values already exists.', 'msp/service-catalog:errors.service.duplicate');
  }

  return null;
}

async function publishServiceCatalogSearchEvent(
  eventType: ServiceCatalogSearchEventType,
  tenant: string,
  serviceId: string,
  options: {
    userId?: string;
    itemKind?: 'service' | 'product';
    changedFields?: string[];
  } = {},
): Promise<void> {
  try {
    await publishEvent({
      eventType,
      payload: {
        tenantId: tenant,
        serviceId,
        userId: options.userId,
        itemKind: options.itemKind,
        changedFields: options.changedFields,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (eventError) {
    console.error(`[serviceActions] Failed to publish ${eventType} search event:`, eventError);
  }
}

// Interface for paginated service response
export interface PaginatedServicesResponse {
  services: IService[];
  totalCount: number;
  page: number;
  pageSize: number;
}

export interface ServiceListOptions {
  search?: string;
  /**
   * Catalog kind filter.
   * - Omit to preserve legacy behavior (services only).
   * - Use 'product' for product-only lists.
   * - Use 'any' to include both services and products.
   */
  item_kind?: 'service' | 'product' | 'any';
  is_active?: boolean;
  billing_method?: 'fixed' | 'hourly' | 'usage';
  category_id?: string | null;
  custom_service_type_id?: string;
  sort?: 'service_name' | 'billing_method' | 'default_rate' | 'sku';
  order?: 'asc' | 'desc';
}

export interface CatalogPickerSearchOptions {
  search?: string;
  page?: number;
  limit?: number;
  is_active?: boolean;
  item_kinds?: Array<'service' | 'product'>;
  billing_methods?: Array<'fixed' | 'hourly' | 'usage'>;
  /** When provided, includes the currency-specific rate from service_prices (if available). */
  currency_code?: string;
  /** Adds `image_document_id` to products that have a picture the caller may read. */
  include_images?: boolean;
}

export type CatalogPickerItem = Pick<
  IService,
  'service_id' | 'service_name' | 'billing_method' | 'unit_of_measure' | 'unit_code' | 'item_kind' | 'sku' | 'description' | 'product_category' | 'tax_rate_id'
> & {
  default_rate: number;
  /** Rate from service_prices for the requested currency (null when no currency-specific price exists). */
  currency_rate?: number | null;
  /** True when the service has at least one row in service_prices (i.e. uses multi-currency pricing). */
  has_currency_prices?: boolean;
  /** Product cost in minor currency units (from service_catalog.cost). */
  cost?: number | null;
  /** ISO 4217 currency code for the cost field. */
  cost_currency?: string | null;
  /** Document whose thumbnail shows the product; only with `include_images`. */
  image_document_id?: string | null;
};

export const searchServiceCatalogForPicker = withAuth(async (
  user,
  { tenant },
  options: CatalogPickerSearchOptions = {}
): Promise<{ items: CatalogPickerItem[]; totalCount: number } | ServiceActionError> => {
  if (!await hasCommercialReadPermission(user)) {
    return permissionError(COMMERCIAL_READ_DENIED_MESSAGE);
  }
  // Cost is internal: only callers who can edit the catalog may see it.
  const canViewCost = await hasPermission(user, 'service', 'update');
  const canReadImages = options.include_images === true && await hasPermission(user, 'document', 'read');

  const { knex: db } = await createTenantKnex();

  const page = options.page ?? 1;
  const limit = options.limit ?? 10;
  const offset = (page - 1) * limit;

  const searchTerm = options.search?.trim() ? `%${options.search.trim()}%` : null;

  return withTransaction(db, async (trx: Knex.Transaction) => {
    await activateDuePriceBookItems(trx, tenant);
    const facade = tenantDb(trx, tenant);
    const base = facade.table('service_catalog as sc');

    if (options.is_active !== undefined) {
      base.andWhere('sc.is_active', options.is_active);
    }

    if (options.item_kinds?.length) {
      base.andWhere((qb) => qb.whereIn('sc.item_kind', options.item_kinds!));
    }

    if (options.billing_methods?.length) {
      base.andWhere((qb) => qb.whereIn('sc.billing_method', options.billing_methods!));
    }

    if (searchTerm) {
      // LEVERAGE: pattern catalog-search-predicate — this service_name/description/sku/product_category
      // ILIKE shape is duplicated in getServices (below), ServiceCatalogService.list,
      // ProductCatalogService.list (plus barcode), and inventory's queryCatalogPickerItems.
      // Consider a shared predicate helper once a sixth caller appears.
      base.andWhere((qb) => {
        qb.whereILike('sc.service_name', searchTerm)
          .orWhereILike('sc.description', searchTerm)
          .orWhereILike('sc.sku', searchTerm)
          .orWhereILike('sc.product_category', searchTerm);
      });
    }

    const countResult = await base
      .clone()
      .count('sc.service_id as count')
      .first();

    const totalCount = parseInt(countResult?.count as string) || 0;

    const query = base
      .clone()
      .select<CatalogPickerItem[]>(
        'sc.service_id as service_id',
        'sc.service_name as service_name',
        'sc.billing_method as billing_method',
        'sc.unit_of_measure as unit_of_measure',
        'sc.item_kind as item_kind',
        'sc.sku as sku',
        'sc.description as description',
        'sc.product_category as product_category',
        'sc.tax_rate_id as tax_rate_id',
        trx.raw('CAST(sc.default_rate AS FLOAT) as default_rate'),
        trx.raw('CAST(sc.cost AS FLOAT) as cost'),
        'sc.cost_currency as cost_currency'
      );

    const rows = await query
      .orderBy('sc.service_name', 'asc')
      .limit(limit)
      .offset(offset);

    const productIds = canReadImages
      ? rows.filter((row) => row.item_kind === 'product').map((row) => row.service_id)
      : [];
    if (productIds.length > 0) {
      const readScope = await resolveDocumentReadScope(trx, tenant, user);
      const images = await findProductImages(trx, tenant, productIds, (query) => readScope?.apply(query, 'documents'));
      for (const row of rows) row.image_document_id = images.get(row.service_id)?.document_id ?? null;
    }

    const maskedRows = canViewCost
      ? rows
      : rows.map((row) => ({ ...row, cost: null, cost_currency: null }));

    if (!options.currency_code || rows.length === 0) {
      return { items: maskedRows, totalCount };
    }

    // Pricebook rows are effective-dated, while the catalog contains all
    // future schedules in the same table. Resolve a single current row per
    // currency before shaping picker items so each selected product exactly
    // matches QuoteItem.create's quote-currency lookup and retirement rules.
    const currencyCode = options.currency_code.trim().toUpperCase();
    const today = todayCalendarDate();
    const serviceIds = rows.map((row) => row.service_id);
    const [tenantCurrency, currencyPriceIds, effectivePriceRows, importedItemIds] = await Promise.all([
      getEffectiveTenantDefaultCurrency(trx, tenant),
      facade.table('service_prices')
        .whereIn('service_id', serviceIds)
        .modify((builder) => onlyPublishedPriceBookRows(builder, 'service_prices'))
        .distinct('service_id')
        .select('service_id'),
      facade.table('service_prices')
        .whereIn('service_id', serviceIds)
        .where('effective_date', '<=', today)
        .modify((builder) => onlyPublishedPriceBookRows(builder, 'service_prices'))
        .select('service_id', 'currency_code', 'rate', 'effective_date', 'display_order', 'is_retired'),
      priceBookCreatedCatalogItemIds(trx, tenant, serviceIds),
    ]);
    const hasCurrencyPrices = new Set(currencyPriceIds.map((row: any) => String(row.service_id)));
    const latestByCurrency = latestEffectivePriceRowsIncludingRetiredByCurrency(effectivePriceRows as any[], today);
    const items = maskedRows.map((item) => {
      const exact = latestByCurrency.get(`${item.service_id}|${currencyCode}`) as
        { rate: number | string; is_retired?: boolean | null } | undefined;
      const primaryCurrency = primaryCurrencyFromEffectiveRows(latestByCurrency.values(), item.service_id);
      let currencyRate: number | null = exact && !exact.is_retired ? Number(exact.rate) : null;

      // The untagged legacy mirror is applicable only in tenant currency and
      // only when no effective primary row assigns it to another currency.
      if (!exact && currencyCode === tenantCurrency
        && (!primaryCurrency || primaryCurrency === currencyCode)
        && !importedItemIds.has(String(item.service_id))
        && item.default_rate != null) {
        currencyRate = Number(item.default_rate);
      }

      return {
        ...item,
        currency_rate: currencyRate,
        has_currency_prices: hasCurrencyPrices.has(item.service_id),
      };
    });

    return {
      items,
      totalCount,
    };
  });
});

/**
 * Cost is internal data: callers without 'service:update' get `cost` and
 * `cost_currency` nulled at the action layer (same policy as the picker and
 * getServiceCatalogCostInfo). The Service model stays unmasked for internal callers.
 */
function maskCatalogCost<T extends { cost?: number | null; cost_currency?: string | null }>(
  rows: T[],
  canViewCost: boolean,
): T[] {
  if (canViewCost) return rows;
  return rows.map((row) => ({ ...row, cost: null, cost_currency: null }));
}

/**
 * Catalog price per service in one currency, keyed by service id (null when the
 * service has no price in that currency). Same source as the picker's
 * `currency_rate`, for callers that already hold service ids — e.g. prefilling
 * the unit rate of a per-seat service that arrived from a contract template,
 * which is currency-neutral.
 */
export const getServiceCatalogRatesForCurrency = withAuth(async (
  user,
  { tenant },
  serviceIds: string[],
  currencyCode: string
): Promise<Record<string, number | null> | ActionPermissionError> => {
  if (!await hasCommercialReadPermission(user)) {
    return permissionError(COMMERCIAL_READ_DENIED_MESSAGE);
  }
  const uniqueServiceIds = Array.from(new Set(serviceIds.filter(Boolean)));
  const result: Record<string, number | null> = Object.fromEntries(
    uniqueServiceIds.map((serviceId) => [serviceId, null])
  );
  if (uniqueServiceIds.length === 0 || !currencyCode) {
    return result;
  }

  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    const rows = await tenantDb(trx, tenant)
      .table('service_prices')
      .whereIn('service_id', uniqueServiceIds)
      .where('currency_code', currencyCode)
      .select('service_id', trx.raw('CAST(rate AS FLOAT) as rate')) as Array<{ service_id: string; rate: number | null }>;

    for (const row of rows) {
      result[row.service_id] = row.rate != null && row.rate > 0 ? Math.round(row.rate) : null;
    }
    return result;
  });
});

export const getProductCatalogRateRevision = withAuth(async (user, { tenant }) => {
  if (!await hasCommercialReadPermission(user)) return permissionError(COMMERCIAL_READ_DENIED_MESSAGE);
  const { knex } = await createTenantKnex();
  const [revision, canViewCost] = await Promise.all([
    readCatalogRateRevision(knex, tenant),
    hasPermission(user, 'service', 'update'),
  ]);
  return { tenant, userId: user.user_id, revision, canViewCost };
});

export interface ProductCatalogCostInfo {
  /** Legacy currency-untagged catalog default rate (minor units). */
  default_rate: number | null;
  /** Catalog cost (minor units). Always null unless the caller may see cost. */
  cost: number | null;
  /** ISO 4217 currency of `cost`. Always null unless the caller may see cost. */
  cost_currency: string | null;
}

export interface ProductCatalogCostInfoResult {
  /** Cost is internal data: only callers who may edit the catalog ('service','update') see it. */
  canViewCost: boolean;
  items: Record<string, ProductCatalogCostInfo>;
}

/**
 * Legacy default rate plus (permission gated) cost for catalog items. Companion
 * to getServiceCatalogRatesForCurrency; both are read by useProductCatalogRates.
 * Cost is withheld server-side so it never reaches a caller who may not see it.
 */
export const getServiceCatalogCostInfo = withAuth(async (
  user,
  { tenant },
  serviceIds: string[]
): Promise<ProductCatalogCostInfoResult> => {
  const uniqueServiceIds = Array.from(new Set(serviceIds.filter(Boolean)));
  const canViewCost = await hasPermission(user, 'service', 'update');
  if (uniqueServiceIds.length === 0) {
    return { canViewCost, items: {} };
  }

  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    const rows = await tenantDb(trx, tenant)
      .table('service_catalog')
      .whereIn('service_id', uniqueServiceIds)
      .select(
        'service_id',
        trx.raw('CAST(default_rate AS FLOAT) as default_rate'),
        trx.raw('CAST(cost AS FLOAT) as cost'),
        'cost_currency'
      ) as Array<{ service_id: string; default_rate: number | null; cost: number | null; cost_currency: string | null }>;

    const items: Record<string, ProductCatalogCostInfo> = {};
    for (const row of rows) {
      items[row.service_id] = {
        default_rate: row.default_rate != null ? Math.round(row.default_rate) : null,
        cost: canViewCost && row.cost != null ? Math.round(row.cost) : null,
        cost_currency: canViewCost ? row.cost_currency ?? null : null,
      };
    }
    return { canViewCost, items };
  });
});

export const getServices = withAuth(async (
  user,
  { tenant },
  page: number = 1,
  pageSize: number = 999,
  options: ServiceListOptions = {}
): Promise<PaginatedServicesResponse | ServiceActionError> => {
    if (!await hasCommercialReadPermission(user)) {
        return permissionError(COMMERCIAL_READ_DENIED_MESSAGE);
    }
    const canViewCost = await hasPermission(user, 'service', 'update');
    try {
        const { knex: db } = await createTenantKnex();
        return withTransaction(db, async (trx: Knex.Transaction) => {
        await activateDuePriceBookItems(trx, tenant);

        // Calculate pagination offset
        const offset = (page - 1) * pageSize;

        type SortField = NonNullable<ServiceListOptions['sort']>;
        const sortFields: SortField[] = ['service_name', 'billing_method', 'default_rate', 'sku'];
        const sortField: SortField = sortFields.includes(options.sort as SortField)
          ? (options.sort as SortField)
          : 'service_name';

        const defaultOrderForSort: Record<SortField, 'asc' | 'desc'> = {
          service_name: 'asc',
          billing_method: 'asc',
          default_rate: 'asc',
          sku: 'asc'
        };

        const sortOrder: 'asc' | 'desc' =
          options.order === 'asc' || options.order === 'desc'
            ? options.order
            : defaultOrderForSort[sortField];

        const sanitizedOptions: ServiceListOptions & { sort: SortField; order: 'asc' | 'desc' } = {
          search: options.search?.trim() ? options.search.trim() : undefined,
          // Preserve legacy behavior: callers historically expect services only.
          item_kind: options.item_kind ?? 'service',
          is_active: options.is_active,
          billing_method: options.billing_method,
          category_id: options.category_id,
          custom_service_type_id: options.custom_service_type_id,
          sort: sortField,
          order: sortOrder
        };

        const applyFilters = (query: Knex.QueryBuilder) => {
          if (sanitizedOptions.item_kind && sanitizedOptions.item_kind !== 'any') {
            query.where('sc.item_kind', sanitizedOptions.item_kind);
          }

          if (sanitizedOptions.is_active !== undefined) {
            query.where('sc.is_active', sanitizedOptions.is_active);
          }

          if (sanitizedOptions.billing_method) {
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
              builder
                .whereILike('sc.service_name', term)
                .orWhereILike('sc.description', term)
                .orWhereILike('sc.sku', term)
                .orWhereILike('sc.product_category', term);
            });
          }

          return query;
        };

        const sortColumnMap: Record<SortField, string> = {
          service_name: 'sc.service_name',
          billing_method: 'sc.billing_method',
          default_rate: 'sc.default_rate',
          sku: 'sc.sku'
        };

        const facade = tenantDb(trx, tenant);
        const baseQuery = facade.table('service_catalog as sc');

        // Get total count for pagination
        const countQuery = applyFilters(baseQuery.clone());
        const countResult = await countQuery
          .count('sc.service_id as count')
          .first();

        const totalCount = parseInt(countResult?.count as string) || 0;

        // Fetch services with service type names by joining with custom service type table
        const servicesQuery = applyFilters(
          baseQuery
            .clone()
            .modify((queryBuilder) => {
              facade.tenantJoin(queryBuilder, 'service_types as st', 'sc.custom_service_type_id', 'st.id', { type: 'left' });
            })
            .select(
              'sc.service_id',
              'sc.service_name',
              'sc.custom_service_type_id',
              'sc.billing_method',
              trx.raw('CAST(sc.default_rate AS FLOAT) as default_rate'),
              'sc.unit_of_measure',
              'sc.category_id',
              'sc.tenant',
              'sc.description',
              'sc.item_kind',
              'sc.is_active',
              'sc.sku',
              'sc.barcode',
              trx.raw('CAST(sc.cost AS FLOAT) as cost'),
              'sc.cost_currency',
              'sc.vendor',
              'sc.manufacturer',
              'sc.product_category',
              'sc.is_license',
              'sc.license_term',
              'sc.license_billing_cadence',
              'sc.tax_rate_id', // Corrected: Use tax_rate_id based on schema
              'st.name as service_type_name' // Add service type name
            )
        )
          .modify((queryBuilder) => {
            if (sanitizedOptions.sort === 'sku') {
              // SKU is optional, so products without one trail in both directions
              // instead of heading the list on a descending sort.
              queryBuilder.orderBy(sortColumnMap.sku, sanitizedOptions.order, 'last');
            } else {
              queryBuilder.orderBy(sortColumnMap[sanitizedOptions.sort], sanitizedOptions.order);
            }
            if (sanitizedOptions.sort !== 'service_name') {
              queryBuilder.orderBy('sc.service_name', 'asc');
            }
            // Ensure stable pagination ordering for deterministic page boundaries.
            queryBuilder.orderBy('sc.service_id', 'asc');
          })
          .limit(pageSize)
          .offset(offset);

        const servicesData = await servicesQuery;

        // Fetch all prices for these services
        const serviceIds = servicesData.map((s: { service_id: string }) => s.service_id);
        const allPrices = serviceIds.length > 0
          ? await facade.table<IServicePrice>('service_prices')
              .whereIn('service_id', serviceIds)
              .select('*')
              .orderBy([{ column: 'display_order' }, { column: 'currency_code' }])
          : [];

        // Group prices by service_id
        const pricesByService = allPrices.reduce((acc: Record<string, IServicePrice[]>, price: IServicePrice) => {
          if (!acc[price.service_id]) {
            acc[price.service_id] = [];
          }
          acc[price.service_id].push(price);
          return acc;
        }, {} as Record<string, IServicePrice[]>);

        const validatedServices = parseServiceReadRows(servicesData, pricesByService);

            // Return paginated response
            return {
                services: maskCatalogCost(validatedServices, canViewCost),
                totalCount,
                page,
                pageSize
            };
        });
    } catch (error) {
        const expected = serviceActionErrorFrom(error);
        if (expected) return expected;
        console.error('Error fetching services:', error)
        throw error
    }
});

/** Same catalog read for the draft adjustment loader, with JSON-safe auth recovery. */
export const getServicesRecoverable = withSerializableAuth(getServices);

export const getServiceById = withAuth(async (user, { tenant }, serviceId: string): Promise<IService | null | ServiceActionError> => {
    if (!await hasCommercialReadPermission(user)) {
        return permissionError(COMMERCIAL_READ_DENIED_MESSAGE);
    }
    const canViewCost = await hasPermission(user, 'service', 'update');
    const { knex: db } = await createTenantKnex();
    try {
        const service = await withTransaction(db, async (trx: Knex.Transaction) => {
            await activateDuePriceBookItems(trx, tenant);
            return Service.getById(trx, serviceId);
        });
        return service ? maskCatalogCost([service], canViewCost)[0] : service;
    } catch (error) {
        const expected = serviceActionErrorFrom(error);
        if (expected) return expected;
        console.error(`Error fetching service with id ${serviceId}:`, error)
        throw error
    }
});

// Define a type for the input data
export type CreateServiceInput = Omit<IService, 'service_id' | 'tenant'>;

function normalizeCreateServiceError(serviceData: CreateServiceInput, error: unknown): ActionMessageError | null {
    const typedError = error as { code?: string; constraint?: string };

    if (error instanceof InvalidDefaultTaxRateError || error instanceof InvalidTaxRateSelectionError) {
        return actionError(error.message);
    }

    if (
        typedError?.code === '23505' &&
        serviceData.item_kind === 'product' &&
        serviceData.barcode?.trim() &&
        typedError.constraint?.includes('service_catalog_product_barcode_unique')
    ) {
        const normalizedBarcode = normalizeGtin(serviceData.barcode);
        return actionError(
            `A product with barcode "${normalizedBarcode}" already exists. Use a different barcode or edit the existing product.`,
            'msp/service-catalog:errors.product.barcodeExistsNamed',
            { barcode: normalizedBarcode },
        );
    }

    if (
        typedError?.code === '23505' &&
        serviceData.item_kind === 'product' &&
        serviceData.sku?.trim() &&
        typedError.constraint?.includes('service_catalog_product_sku_unique')
    ) {
        return actionError(
            `A product with SKU "${serviceData.sku.trim()}" already exists. Use a different SKU or edit the existing product.`,
            'msp/service-catalog:errors.product.skuExistsNamed',
            { sku: serviceData.sku.trim() },
        );
    }

    return null;
}


function safeRevalidate(path: string): void {
    try {
        revalidatePath(path)
    } catch (error) {
        console.warn(`[serviceActions] Failed to revalidate path "${path}":`, error instanceof Error ? error.message : error)
    }
}

/**
 * The Service form hands over numeric inputs that may carry float noise; round
 * at this UI edge only. The REST API passes rates to the writer untouched, which
 * rejects fractional values.
 */
function roundFormPrices(
    prices: Array<{ currency_code: string; rate: number }>,
): Array<{ currency_code: string; rate: number }> {
    return prices.map((price) => ({
        currency_code: price.currency_code,
        rate: Math.round(Number(price.rate || 0)),
    }));
}

/**
 * Insert a catalog row inside the caller's transaction. Shared by
 * `createService` and `createServiceWithPricing` so the two cannot drift.
 */
async function insertCatalogServiceInTransaction(
    trx: Knex.Transaction,
    userId: string,
    tenant: string,
    serviceData: CreateServiceInput,
    deferRateRevision = false,
): Promise<IService> {
    const { custom_service_type_id } = serviceData;

    if (!custom_service_type_id) {
        throw new Error('custom_service_type_id is required to create a service.');
    }

    // 1. Verify the custom service type exists
    const customServiceType = await tenantDb(trx, tenant).table<IServiceType>('service_types')
        .where('id', custom_service_type_id)
        .first();
    if (!customServiceType) {
        throw new Error(`ServiceType ID '${custom_service_type_id}' not found for tenant '${tenant}'.`);
    }

    // 2. Ensure a billing method was provided (use the one from serviceData, not from service type)
    if (!serviceData.billing_method) {
        throw new Error('billing_method is required to create a service.');
    }
    console.log(`[serviceActions] Creating service with billing method: ${serviceData.billing_method}`);

    // 3. Prepare final data
    // Catalog create contract: omitted tax_rate_id inherits the tenant
    // default (or NULL when unset); explicit null stays non-taxable; a UUID
    // is an explicit override validated in this tenant.
    const resolvedTaxRateId = await resolveCatalogTaxRateIdForCreate(
        trx,
        tenant,
        serviceData.tax_rate_id,
        undefined,
        { lock: true },
    );
    const finalServiceData = {
        ...serviceData,
        tenant: tenant, // Explicitly add tenant to the data
        billing_method: serviceData.billing_method, // Use the billing method from the form
        custom_service_type_id: custom_service_type_id,
        // Ensure default_rate is a number
        default_rate: typeof serviceData.default_rate === 'string'
            ? parseFloat(serviceData.default_rate) || 0
            : serviceData.default_rate,
        tax_rate_id: resolvedTaxRateId,
        barcode: serviceData.item_kind === 'product'
            ? normalizeGtin(serviceData.barcode ?? '') || null
            : null,
    };

    // 4. Create the service using the model
    const service = await Service.create(trx, finalServiceData as Omit<IService, 'service_id'>, { deferRateRevision });
    await publishServiceCatalogSearchEvent('SERVICE_CATALOG_CREATED', tenant, service.service_id, {
        userId,
        itemKind: service.item_kind,
        changedFields: Object.keys(finalServiceData),
    });
    console.log('[serviceActions] Service created successfully:', service);
    return service;
}

export const createService = withAuth(async (
    user,
    { tenant },
    serviceData: CreateServiceInput
): Promise<IService | ActionPermissionError | ActionMessageError> => {
    const canCreate = await hasPermission(user, 'service', 'create');
    if (!canCreate) {
      return permissionError('Permission denied: Cannot create services/products', 'msp/service-catalog:errors.permissions.createServices');
    }

    try {
        console.log('[serviceActions] createService called with data:', serviceData);
        const { knex: db } = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            const service = await insertCatalogServiceInTransaction(trx, user.user_id, tenant, serviceData);
            safeRevalidate('/msp/billing'); // Revalidate the billing page
            return service;
        });
    } catch (error) {
        console.error('[serviceActions] Error creating service:', error);
        const normalizedError = normalizeCreateServiceError(serviceData, error);
        if (normalizedError) {
            return normalizedError;
        }
        throw error; // Re-throw the error
    }
});

/**
 * Create a catalog row and its price rows in one transaction, so a failed price
 * write cannot leave behind a service with no prices (QuickAdd). `default_rate`
 * is derived from `prices[0]` by the pricing writer's mirror rule.
 */
export const createServiceWithPricing = withAuth(async (
    user,
    { tenant },
    serviceData: CreateServiceInput,
    prices: Array<{ currency_code: string; rate: number }>
): Promise<IService | ActionPermissionError | ActionMessageError> => {
    const canCreate = await hasPermission(user, 'service', 'create');
    if (!canCreate) {
      return permissionError('Permission denied: Cannot create services/products', 'msp/service-catalog:errors.permissions.createServices');
    }

    try {
        const { knex: db } = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            const created = await insertCatalogServiceInTransaction(trx, user.user_id, tenant, serviceData, true);
            const { servicePatch } = await writeServiceCatalogPricing(trx, tenant, created.service_id, {
                current: roundFormPrices(prices),
            });
            if (servicePatch.default_rate !== undefined && servicePatch.default_rate !== created.default_rate) {
                await Service.update(trx, created.service_id, servicePatch);
            }
            await advanceCatalogRateRevision(trx, tenant);
            const complete = await Service.getById(trx, created.service_id);
            safeRevalidate('/msp/billing');
            return (complete ?? created) as IService;
        });
    } catch (error) {
        if (isServiceCatalogPricingError(error)) {
            return actionError(error.message);
        }
        console.error('[serviceActions] Error creating service with pricing:', error);
        const normalizedError = normalizeCreateServiceError(serviceData, error);
        if (normalizedError) {
            return normalizedError;
        }
        throw error;
    }
});

export const updateService = withAuth(async (
    user,
    { tenant },
    serviceId: string,
    serviceData: Partial<IService>
): Promise<IService | ServiceActionError> => {
    const canUpdate = await hasPermission(user, 'service', 'update');
    if (!canUpdate) {
      return permissionError('Permission denied: Cannot update services/products', 'msp/service-catalog:errors.permissions.updateServices');
    }

    const { knex: db } = await createTenantKnex();
    try {
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            const normalizedServiceData = {
                ...serviceData,
                ...(serviceData.barcode !== undefined
                    ? { barcode: normalizeGtin(serviceData.barcode ?? '') || null }
                    : {}),
            };
            const updatedService = await Service.update(trx, serviceId, normalizedServiceData);
            safeRevalidate('/msp/billing'); // Revalidate the billing page

            if (updatedService === null) {
                throw new Error(`Service with id ${serviceId} not found or couldn't be updated`);
            }

            await publishServiceCatalogSearchEvent('SERVICE_CATALOG_UPDATED', tenant, serviceId, {
                userId: user.user_id,
                itemKind: updatedService.item_kind,
                changedFields: Object.keys(normalizedServiceData),
            });

            return updatedService as IService;
        });
    } catch (error) {
        console.error(`Error updating service with id ${serviceId}:`, error);
        const expected = serviceActionErrorFrom(error);
        if (expected) return expected;
        throw error; // Re-throw unexpected errors to be handled by the caller
    }
});

export const deleteService = withAuth(async (
    _user,
    { tenant },
    serviceId: string
  ): Promise<DeletionValidationResult & { success: boolean; deleted?: boolean } | ActionPermissionError> => {
    if (!await hasPermission(_user, 'service', 'delete')) {
      return permissionError('Permission denied: Cannot delete services', 'msp/service-catalog:errors.permissions.deleteServices');
    }

    try {
        const { knex } = await createTenantKnex();
        const existing = await tenantDb(knex, tenant).table('service_catalog')
            .where({ service_id: serviceId })
            .select('item_kind')
            .first();

        // withTransaction owns the commit, so the events of the tasks that lose this service go out after it.
        const result = await withTransaction(knex, (outer) => deleteEntityWithValidation('service', serviceId, outer, tenant, async (trx) => {
            await Service.delete(trx, serviceId, _user.user_id);
            safeRevalidate('/msp/billing');
            safeRevalidate('/msp/settings/billing');
        }));

        if (result.deleted === true) {
            await publishServiceCatalogSearchEvent('SERVICE_CATALOG_DELETED', tenant, serviceId, {
                userId: _user.user_id,
                itemKind: existing?.item_kind,
            });
        }

        return {
            ...result,
            success: result.deleted === true,
            deleted: result.deleted
        };
    } catch (error) {
        console.error(`Error deleting service with id ${serviceId}:`, error);
        return {
            success: false,
            canDelete: false,
            code: 'VALIDATION_FAILED',
            message: 'Failed to delete service',
            dependencies: [],
            alternatives: []
        };
    }
});

export interface ProductAssociationCheck {
  canDelete: boolean;
  associations: {
    type: string;
    count: number;
    description: string;
  }[];
}

/**
 * Check if a product/service can be permanently deleted.
 * Returns information about any associations that would block deletion.
 */
export const checkProductCanBeDeleted = withAuth(async (user, { tenant }, serviceId: string): Promise<ProductAssociationCheck | ServiceActionError> => {
    const { knex: db } = await createTenantKnex();

    try {
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            const associations: ProductAssociationCheck['associations'] = [];

            // Check invoice_items
            const db = tenantDb(trx, tenant);

            const invoiceItemsResult = await db.table('invoice_items')
                .where({ service_id: serviceId })
                .count('* as count')
                .first();
            const invoiceItemsCount = parseInt(String(invoiceItemsResult?.count ?? 0));
            if (invoiceItemsCount > 0) {
                associations.push({
                    type: 'invoice_items',
                    count: invoiceItemsCount,
                    description: `Used in ${invoiceItemsCount} invoice line item(s)`
                });
            }

            // Check time_entries
            const timeEntriesResult = await db.table('time_entries')
                .where({ service_id: serviceId })
                .count('* as count')
                .first();
            const timeEntriesCount = parseInt(String(timeEntriesResult?.count ?? 0));
            if (timeEntriesCount > 0) {
                associations.push({
                    type: 'time_entries',
                    count: timeEntriesCount,
                    description: `Associated with ${timeEntriesCount} time entr${timeEntriesCount === 1 ? 'y' : 'ies'}`
                });
            }

            // Check ticket_materials
            const ticketMaterialsResult = await db.table('ticket_materials')
                .where({ service_id: serviceId })
                .count('* as count')
                .first();
            const ticketMaterialsCount = parseInt(String(ticketMaterialsResult?.count ?? 0));
            if (ticketMaterialsCount > 0) {
                associations.push({
                    type: 'ticket_materials',
                    count: ticketMaterialsCount,
                    description: `Used in ${ticketMaterialsCount} ticket material(s)`
                });
            }

            // Check project_materials
            const projectMaterialsResult = await db.table('project_materials')
                .where({ service_id: serviceId })
                .count('* as count')
                .first();
            const projectMaterialsCount = parseInt(String(projectMaterialsResult?.count ?? 0));
            if (projectMaterialsCount > 0) {
                associations.push({
                    type: 'project_materials',
                    count: projectMaterialsCount,
                    description: `Used in ${projectMaterialsCount} project material(s)`
                });
            }

            // Check contract_line_services
            const contractLineServicesResult = await db.table('contract_line_services')
                .where({ service_id: serviceId })
                .count('* as count')
                .first();
            const contractLineServicesCount = parseInt(String(contractLineServicesResult?.count ?? 0));
            if (contractLineServicesCount > 0) {
                associations.push({
                    type: 'contract_line_services',
                    count: contractLineServicesCount,
                    description: `Used in ${contractLineServicesCount} contract line(s)`
                });
            }

            // Check contract_line_service_configuration
            const contractLineServiceConfigResult = await db.table('contract_line_service_configuration')
                .where({ service_id: serviceId })
                .count('* as count')
                .first();
            const contractLineServiceConfigCount = parseInt(String(contractLineServiceConfigResult?.count ?? 0));
            if (contractLineServiceConfigCount > 0) {
                associations.push({
                    type: 'contract_line_service_configuration',
                    count: contractLineServiceConfigCount,
                    description: `Configured in ${contractLineServiceConfigCount} contract line(s)`
                });
            }

            // Check bucket_usage
            const bucketUsageResult = await db.table('bucket_usage')
                .where({ service_catalog_id: serviceId })
                .count('* as count')
                .first();
            const bucketUsageCount = parseInt(String(bucketUsageResult?.count ?? 0));
            if (bucketUsageCount > 0) {
                associations.push({
                    type: 'bucket_usage',
                    count: bucketUsageCount,
                    description: `Has ${bucketUsageCount} usage record(s)`
                });
            }

            // Check inventory stock (levels / units / movements) — block deletion if any exist.
            const stockLevelsCount = parseInt(String((await trx('stock_levels')
                .where({ service_id: serviceId, tenant }).count('* as count').first())?.count ?? 0));
            if (stockLevelsCount > 0) {
                associations.push({ type: 'stock_levels', count: stockLevelsCount, description: `Has stock balances at ${stockLevelsCount} location(s)` });
            }
            const stockUnitsCount = parseInt(String((await trx('stock_units')
                .where({ service_id: serviceId, tenant }).count('* as count').first())?.count ?? 0));
            if (stockUnitsCount > 0) {
                associations.push({ type: 'stock_units', count: stockUnitsCount, description: `Has ${stockUnitsCount} serialized unit(s)` });
            }
            const stockMovementsCount = parseInt(String((await trx('stock_movements')
                .where({ service_id: serviceId, tenant }).count('* as count').first())?.count ?? 0));
            if (stockMovementsCount > 0) {
                associations.push({ type: 'stock_movements', count: stockMovementsCount, description: `Has ${stockMovementsCount} stock movement(s)` });
            }

            return {
                canDelete: associations.length === 0,
                associations
            };
        });
    } catch (error) {
        const expected = serviceActionErrorFrom(error);
        if (expected) return expected;
        console.error(`Error checking product associations for ${serviceId}:`, error);
        throw error;
    }
});

/**
 * Permanently delete a product/service.
 * Will fail if the product has any associations (invoices, contracts, etc.)
 */
export const deleteProductPermanently = withAuth(async (
  user,
  { tenant },
  serviceId: string
): Promise<void | ActionPermissionError | ActionMessageError> => {
    const canDelete = await hasPermission(user, 'service', 'delete');
    if (!canDelete) {
      return permissionError('Permission denied: Cannot delete services/products', 'msp/service-catalog:errors.permissions.deleteServicesProducts');
    }

    const { knex: db } = await createTenantKnex();

    try {
        return await withTransaction(db, async (trx: Knex.Transaction): Promise<void | ActionMessageError> => {
            await lockTenantBilling(trx, tenant);
            // Re-check associations within the transaction to prevent race conditions
            const check = await checkProductCanBeDeleted(serviceId);
            if (isServiceActionError(check)) {
                return check;
            }
            if (!check.canDelete) {
                const reasons = check.associations.map(a => a.description).join(', ');
                return actionError(`Cannot delete product: ${reasons}`, 'msp/service-catalog:errors.product.cannotDelete', { reasons });
            }

            // Delete related records that are safe to remove (pricing, config records)
            // These have CASCADE on delete but we do it explicitly for clarity
            const db = tenantDb(trx, tenant);
            await db.table('service_prices')
                .where({ service_id: serviceId })
                .del();

            await tenantDb(trx, tenant).table('service_rate_tiers')
                .where({ service_id: serviceId })
                .del();

            // Clear nullable references
            await applySystemTaskPatch(trx, tenant, { userId: user.user_id }, { serviceId }, { service_id: null });

            await db.table('project_template_tasks')
                .where({ service_id: serviceId })
                .update({ service_id: null });

            await db.table('project_phases')
                .where({ service_id: serviceId })
                .update({ service_id: null });

            await db.table('projects')
                .where({ service_id: serviceId })
                .update({ service_id: null });

            await db.table('invoice_charge_details')
                .where({ service_id: serviceId })
                .update({ service_id: null });

            // Delete the product
            const deletedCount = await db.table('service_catalog')
                .where({ service_id: serviceId })
                .del();

            if (deletedCount === 0) {
                return actionError('Product not found', 'msp/service-catalog:errors.product.notFound');
            }
            await detachProductDocuments(trx, tenant, serviceId);
            await advanceCatalogRateRevision(trx, tenant);

            await publishServiceCatalogSearchEvent('SERVICE_CATALOG_DELETED', tenant, serviceId, {
                userId: user.user_id,
            });

            safeRevalidate('/msp/billing');
            safeRevalidate('/msp/settings/billing');
        });
    } catch (error) {
        console.error(`Error permanently deleting product ${serviceId}:`, error);
        const expected = serviceActionErrorFrom(error);
        if (expected) return expected;
        if (error instanceof Error && (
            error.message.startsWith('Cannot delete product:') ||
            error.message === 'Product not found'
        )) {
            return actionError(error.message);
        }
        throw error;
    }
});

export const getServicesByCategory = withAuth(async (user, { tenant }, categoryId: string): Promise<IService[] | ServiceActionError> => {
    if (!await hasCommercialReadPermission(user)) {
        return permissionError(COMMERCIAL_READ_DENIED_MESSAGE);
    }
    const canViewCost = await hasPermission(user, 'service', 'update');
    const { knex: db } = await createTenantKnex();
    try {
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await activateDuePriceBookItems(trx, tenant);
            const services = await Service.getByCategoryId(trx, categoryId)
            return maskCatalogCost(services, canViewCost)
        });
    } catch (error) {
        const expected = serviceActionErrorFrom(error);
        if (expected) return expected;
        console.error(`Error fetching services for category ${categoryId}:`, error)
        throw error
    }
});

// New action to get combined service types for UI selection
export const getServiceTypesForSelection = withAuth(async (user, { tenant }): Promise<{ id: string; name: string; is_standard: boolean }[] | ServiceActionError> => {
   try {
       const { knex: db } = await createTenantKnex();
       const serviceTypes = await withTransaction(db, async (trx: Knex.Transaction) => {
           return await ServiceTypeModel.findAllIncludingStandard(trx, tenant);
       });
       // No validation needed here as it's directly from the model method designed for this
       return serviceTypes;
   } catch (error) {
       const expected = serviceActionErrorFrom(error);
       if (expected) return expected;
       console.error('Error fetching service types for selection:', error);
       throw error;
   }
});

// --- CRUD Actions for Tenant-Specific Service Types ---

export const createServiceType = withAuth(async (
  user,
  { tenant },
  data: Omit<IServiceType, 'id' | 'created_at' | 'updated_at' | 'tenant'>
): Promise<IServiceType | ServiceActionError> => {
  if (!await hasPermission(user, 'service', 'create')) {
    return permissionError('Permission denied: Cannot create service types', 'msp/service-catalog:errors.permissions.createServiceTypes');
  }

  try {
      // ServiceTypeModel is imported at the top of the file
      // Tenant context is handled within the model method
      const { knex: db } = await createTenantKnex();
      const newServiceType = await withTransaction(db, async (trx: Knex.Transaction) => {
          return await ServiceTypeModel.create(trx, tenant, data);
      });
      // Optionally revalidate paths if there's a UI for managing these
      // revalidatePath('/path/to/service/type/management');
      return newServiceType;
  } catch (error) {
      const expected = serviceActionErrorFrom(error);
      if (expected) return expected;
      console.error('Error creating service type:', error);
      throw error;
  }
});

export const updateServiceType = withAuth(async (
  user,
  { tenant },
  id: string,
  data: Partial<Omit<IServiceType, 'id' | 'tenant' | 'created_at' | 'updated_at'>>
): Promise<IServiceType | ServiceActionError> => {
  if (!await hasPermission(user, 'service', 'update')) {
    return permissionError('Permission denied: Cannot update service types', 'msp/service-catalog:errors.permissions.updateServiceTypes');
  }

  try {
      // ServiceTypeModel is imported at the top of the file
      // Tenant context is handled within the model method
      const { knex: db } = await createTenantKnex();
      const updatedServiceType = await withTransaction(db, async (trx: Knex.Transaction) => {
          return await ServiceTypeModel.update(trx, tenant, id, data);
      });
      if (!updatedServiceType) {
          throw new Error(`Service type with id ${id} not found or could not be updated.`);
      }
      // Optionally revalidate paths
      // revalidatePath('/path/to/service/type/management');
      return updatedServiceType;
  } catch (error) {
      const expected = serviceActionErrorFrom(error);
      if (expected) return expected;
      console.error(`Error updating service type ${id}:`, error);
      throw error;
  }
});

export const getAllServiceTypes = withAuth(async (user, { tenant }): Promise<IServiceType[] | ServiceActionError> => {
  try {
    // ServiceTypeModel is imported at the top of the file
    const { knex: db } = await createTenantKnex();
    const serviceTypes = await withTransaction(db, async (trx: Knex.Transaction) => {
      return await ServiceTypeModel.findAll(trx, tenant);
    });
    return serviceTypes;
  } catch (error) {
    const expected = serviceActionErrorFrom(error);
    if (expected) return expected;
    console.error('Error fetching all service types:', error);
    throw error;
  }
});

export const deleteServiceType = withAuth(async (
  user,
  { tenant },
  id: string
): Promise<void | ActionPermissionError | ActionMessageError> => {
  if (!await hasPermission(user, 'service', 'delete')) {
    return permissionError('Permission denied: Cannot delete service types', 'msp/service-catalog:errors.permissions.deleteServiceTypes');
  }

  try {
    // ServiceTypeModel is imported at the top of the file

    // First check if the service type is in use by any services
    const { knex: db } = await createTenantKnex();

    const tenantId = tenant;

    return withTransaction(db, async (trx: Knex.Transaction): Promise<void | ActionMessageError> => {
      // Check if any services are using this service type
      const servicesUsingType = await tenantDb(trx, tenantId).table('service_catalog')
        .where({ custom_service_type_id: id })
        .count('service_id as count')
        .first();

      if (servicesUsingType && parseInt(String(servicesUsingType.count)) > 0) {
        return actionError(
          `Cannot delete service type because it is currently in use by ${servicesUsingType.count} service(s).`,
          'msp/service-catalog:errors.serviceType.inUseByCount',
          { serviceCount: String(servicesUsingType.count) },
        );
      }

      // Tenant context is handled within the model method
      const deleted = await ServiceTypeModel.delete(trx, tenantId, id);
      if (!deleted) {
        // Handle the case where the type wasn't found
        return actionError('Service type not found.', 'msp/service-catalog:errors.serviceType.notFound');
      }

      // Revalidate paths for the service type management page
      safeRevalidate('/msp/settings/billing');
    });
  } catch (error: any) {
      console.error(`Error deleting service type ${id}:`, error);

      // Check for PostgreSQL foreign key constraint violation
      if (error.code === '23503' || (error.message && error.message.includes('foreign key constraint'))) {
          return actionError('Cannot delete service type because it is currently in use by one or more services.', 'msp/service-catalog:errors.serviceType.inUse');
      }

      // If we already have a specific error message, use it
      if (error instanceof Error && (
          error.message.includes('currently in use') ||
          error.message.includes('not found')
      )) {
          return actionError(error.message);
      }

      // Fallback to generic error
      throw error;
  }
});

// --- Inline Service Type Management Actions (for editable dropdown) ---

/**
 * Create a new service type with just a name (inline creation)
 * Generates the next order number
 */
export const createServiceTypeInline = withAuth(async (
  user,
  { tenant },
  name: string
): Promise<IServiceType | ServiceActionError> => {
  if (!await hasPermission(user, 'service', 'create')) {
    return permissionError('Permission denied: Cannot create service types', 'msp/service-catalog:errors.permissions.createServiceTypes');
  }

  try {
    const { knex: db } = await createTenantKnex();

    return withTransaction(db, async (trx: Knex.Transaction) => {
      const normalizedName = name.trim();
      if (!normalizedName) {
        throw new Error('Service type name is required');
      }

      // If it already exists for this tenant, return it (avoid 23505 on repeated clicks)
      const existing = await tenantDb(trx, tenant).table<IServiceType>('service_types').where({ name: normalizedName }).first();
      if (existing) {
        return existing;
      }

      // Get the highest order number to calculate next order
      const maxOrderResult = await tenantDb(trx, tenant).table('service_types')
        .max('order_number as max_order')
        .first();

      const nextOrder = (maxOrderResult?.max_order || 0) + 1;

      // Create service type with default billing method and next order.
      // Use ON CONFLICT DO NOTHING to make the action idempotent under concurrency.
      const inserted = await tenantDb(trx, tenant).table<IServiceType>('service_types')
        .insert({
          tenant,
          name: normalizedName,
          description: null,
          is_active: true,
          order_number: nextOrder,
        })
        .onConflict(['tenant', 'name'])
        .ignore()
        .returning('*');

      if (inserted.length > 0) {
        safeRevalidate('/msp/settings/billing');
        return inserted[0];
      }

      // Insert was skipped due to conflict; fetch and return the existing row.
      const afterConflict = await tenantDb(trx, tenant).table<IServiceType>('service_types').where({ name: normalizedName }).first();
      if (!afterConflict) {
        throw new Error('Service type insert conflicted but the existing row could not be found.');
      }

      safeRevalidate('/msp/settings/billing');
      return afterConflict;
    });
  } catch (error) {
    console.error('Error creating service type inline:', error);

    // If we somehow still hit a unique constraint, surface a friendlier message
    if ((error as any)?.code === '23505') {
      return actionError('A service type with this name already exists.', 'msp/service-catalog:errors.serviceType.duplicateName');
    }

    const expected = serviceActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Update a service type name (inline editing)
 */
export const updateServiceTypeInline = withAuth(async (user, { tenant }, id: string, name: string): Promise<IServiceType | ServiceActionError> => {
  if (!await hasPermission(user, 'service', 'update')) {
    return permissionError('Permission denied: Cannot update service types', 'msp/service-catalog:errors.permissions.updateServiceTypes');
  }

  try {
    // ServiceTypeModel is imported at the top of the file
    const { knex: db } = await createTenantKnex();

    const updatedServiceType = await withTransaction(db, async (trx: Knex.Transaction) => {
      return await ServiceTypeModel.update(trx, tenant, id, { name: name.trim() });
    });

    if (!updatedServiceType) {
      throw new Error(`Service type with id ${id} not found or could not be updated.`);
    }

      safeRevalidate('/msp/settings/billing');
    return updatedServiceType;
  } catch (error) {
    const expected = serviceActionErrorFrom(error);
    if (expected) return expected;
    console.error(`Error updating service type ${id}:`, error);
    throw error;
  }
});

/**
 * Delete a service type (inline deletion with usage check)
 */
export const deleteServiceTypeInline = withAuth(async (
  user,
  { tenant },
  id: string
): Promise<void | ActionPermissionError | ActionMessageError> => {
  if (!await hasPermission(user, 'service', 'delete')) {
    return permissionError('Permission denied: Cannot delete service types', 'msp/service-catalog:errors.permissions.deleteServiceTypes');
  }

  // This is the same as deleteServiceType but renamed for clarity
  return deleteServiceType(id);
});

// ========== Service Price Actions ==========

/**
 * Get all prices for a service
 */
export const getServicePrices = withAuth(async (user, { tenant }, serviceId: string): Promise<IServicePrice[] | ServiceActionError> => {
  if (!await hasCommercialReadPermission(user)) {
    return permissionError(COMMERCIAL_READ_DENIED_MESSAGE);
  }
  const { knex: db } = await createTenantKnex();
  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      return await Service.getPrices(trx, serviceId);
    });
  } catch (error) {
    const expected = serviceActionErrorFrom(error);
    if (expected) return expected;
    console.error(`Error fetching prices for service ${serviceId}:`, error);
    throw error;
  }
});

/**
 * Get a specific price for a service in a given currency
 */
export const getServicePrice = withAuth(async (user, { tenant }, serviceId: string, currencyCode: string): Promise<IServicePrice | null | ServiceActionError> => {
  if (!await hasCommercialReadPermission(user)) {
    return permissionError(COMMERCIAL_READ_DENIED_MESSAGE);
  }
  const { knex: db } = await createTenantKnex();
  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      return await Service.getPrice(trx, serviceId, currencyCode);
    });
  } catch (error) {
    const expected = serviceActionErrorFrom(error);
    if (expected) return expected;
    console.error(`Error fetching price for service ${serviceId} in ${currencyCode}:`, error);
    throw error;
  }
});

/**
 * Set multiple prices for a service at once (replaces the current price window;
 * scheduled future prices are left alone). `default_rate` follows `prices[0]`.
 */
export const setServicePrices = withAuth(async (
  user,
  { tenant },
  serviceId: string,
  prices: Array<{ currency_code: string; rate: number }>
): Promise<IServicePrice[] | ServiceActionError | ActionPermissionError> => {
  const canUpdate = await hasPermission(user, 'service', 'update');
  if (!canUpdate) {
    return permissionError('Permission denied: Cannot update service pricing', 'msp/service-catalog:errors.permissions.updatePricing');
  }

  const { knex: db } = await createTenantKnex();
  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      const { prices: written, servicePatch } = await writeServiceCatalogPricing(trx, tenant, serviceId, {
        current: roundFormPrices(prices),
      });
      if (servicePatch.default_rate !== undefined) {
        await Service.update(trx, serviceId, servicePatch);
      }
      safeRevalidate('/msp/billing');
      return written;
    });
  } catch (error) {
    if (isServiceCatalogPricingError(error)) {
      return actionError(error.message);
    }
    console.error(`Error setting prices for service ${serviceId}:`, error);
    throw error;
  }
});

/**
 * Save a service's editable fields and its price rows in one transaction.
 *
 * `default_rate` is the currency-untagged mirror of the primary price row; it is
 * derived here from the rows being written rather than from an `onBlur`
 * side-effect, so a save with the price field still focused cannot leave the two
 * stores divergent. A non-atomic `updateService` + `setServicePrices` pair could
 * commit one and lose the other.
 */
export const updateServicePricing = withAuth(async (
  user,
  { tenant },
  serviceId: string,
  servicePatch: Partial<IService>,
  prices: Array<{ currency_code: string; rate: number }>
): Promise<{ service: IService; prices: IServicePrice[] } | ServiceActionError | ActionPermissionError> => {
  const canUpdate = await hasPermission(user, 'service', 'update');
  if (!canUpdate) {
    return permissionError('Permission denied: Cannot update services/products', 'msp/service-catalog:errors.permissions.updateServices');
  }

  const { knex: db } = await createTenantKnex();
  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      const notFound = () => actionError(
        `Service with id ${serviceId} not found or couldn't be updated`,
        'msp/service-catalog:errors.product.notFound',
      );
      const existing = await tenantDb(trx, tenant).table('service_catalog')
        .where({ service_id: serviceId })
        .first('service_id');
      if (!existing) {
        return notFound();
      }

      // Window replace, billing lock, validation and the default_rate mirror
      // live in the shared writer; a bad price rolls the whole save back before
      // the catalog row is touched.
      const { prices: updatedPrices, servicePatch: pricingPatch } = await writeServiceCatalogPricing(
        trx,
        tenant,
        serviceId,
        { current: roundFormPrices(prices) },
      );

      const normalizedServiceData: Partial<IService> = {
        ...servicePatch,
        ...pricingPatch,
        ...(servicePatch.barcode !== undefined
          ? { barcode: normalizeGtin(servicePatch.barcode ?? '') || null }
          : {}),
      };

      const updatedService = await Service.update(trx, serviceId, normalizedServiceData);
      if (updatedService === null) {
        throw new Error(`Service with id ${serviceId} not found during pricing update`);
      }

      await publishServiceCatalogSearchEvent('SERVICE_CATALOG_UPDATED', tenant, serviceId, {
        userId: user.user_id,
        itemKind: updatedService.item_kind,
        changedFields: Object.keys(normalizedServiceData),
      });

      safeRevalidate('/msp/billing');
      safeRevalidate('/msp/settings/billing');

      return { service: updatedService as IService, prices: updatedPrices };
    });
  } catch (error) {
    if (isServiceCatalogPricingError(error)) {
      return actionError(error.message);
    }
    console.error(`Error updating service pricing for ${serviceId}:`, error);
    const expected = serviceActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Remove a specific price for a service
 */
export const removeServicePrice = withAuth(async (user, { tenant }, serviceId: string, currencyCode: string): Promise<boolean | ActionPermissionError> => {
  const canUpdate = await hasPermission(user, 'service', 'update');
  if (!canUpdate) {
    return permissionError('Permission denied: Cannot update service pricing', 'msp/service-catalog:errors.permissions.updatePricing');
  }

  const { knex: db } = await createTenantKnex();
  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      await lockTenantBilling(trx, tenant);
      const result = await Service.removePrice(trx, serviceId, currencyCode);
      safeRevalidate('/msp/billing');
      return result;
    });
  } catch (error) {
    console.error(`Error removing price for service ${serviceId} in ${currencyCode}:`, error);
    throw error;
  }
});

/**
 * Validate that services have prices in the required currency
 * Returns services that are missing the required currency price
 */
export const validateServiceCurrencyPrices = withAuth(async (
  user,
  { tenant },
  serviceIds: string[],
  requiredCurrency: string
): Promise<{ valid: boolean; missingServices: Array<{ service_id: string; service_name: string }> } | ServiceActionError> => {
  const { knex: db } = await createTenantKnex();
  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      return await Service.validateCurrencyPrices(trx, serviceIds, requiredCurrency);
    });
  } catch (error) {
    const expected = serviceActionErrorFrom(error);
    if (expected) return expected;
    console.error(`Error validating currency prices for services:`, error);
    throw error;
  }
});

/**
 * Read-only companion of `updateServicePricing`: how many historical prices (and
 * which price books) saving this price list would delete. The service form asks
 * before saving a list that drops a currency.
 */
export const previewServicePriceRemoval = withAuth(async (
  user,
  { tenant },
  serviceId: string,
  keptCurrencies: string[],
): Promise<RemovedPricesPreview | ServiceActionError | ActionPermissionError> => {
  if (!(await hasPermission(user, 'service', 'update'))) {
    return permissionError('Permission denied: Cannot update services/products', 'msp/service-catalog:errors.permissions.updateServices');
  }
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, (trx: Knex.Transaction) =>
    previewRemovedCurrentPrices(trx, tenant, serviceId, keptCurrencies));
});
