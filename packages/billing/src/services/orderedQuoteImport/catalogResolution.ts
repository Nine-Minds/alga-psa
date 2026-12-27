import type { Knex } from 'knex';
import { registerAfterCommit, tenantDb } from '@alga-psa/db';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import { enableInventoryInTransaction } from '@alga-psa/inventory/lib/productInventorySettings';
import { loadCatalogIndex } from '../../lib/catalog/catalogItemIndex';
import { describeCatalogCandidate, normalizeItemName, resolveCatalogItemKey, type CatalogItem } from '../../lib/catalog/catalogItemKey';
import { createProductCore, ProductCatalogCoreError } from '../../lib/catalog/productCatalogCore';
import { getEffectiveTenantDefaultCurrency } from '../../lib/catalog/tenantDefaultCurrency';
import { OrderedQuoteImportError, type ImportedProduct, type OrderedQuoteLine, type ParsedOrderedQuote } from './types';

export interface ResolvedLine {
  /** Null on a free-text line. */
  serviceId: string | null;
  isProduct: boolean;
}

export interface CatalogResolution {
  lines: ResolvedLine[];
  created: ImportedProduct[];
  warnings: string[];
}

const lineLabel = (line: OrderedQuoteLine, index: number): string => `Line ${index + 1} ("${line.description}")`;

/** One catalog item for a SKU, or null. More than one is the caller's problem to settle, never a guess. */
function matchBySku(
  index: Awaited<ReturnType<typeof loadCatalogIndex>>,
  itemKind: 'product' | 'service',
  sku: string,
  label: string,
  path: Array<string | number>,
): CatalogItem | null {
  const resolution = resolveCatalogItemKey({ itemKind, sku }, index, { allowCreate: false });
  if (resolution.outcome === 'matched') return resolution.item;
  if (resolution.outcome === 'ambiguous') {
    throw new OrderedQuoteImportError(
      'conflict',
      `${label}: more than one ${itemKind} has SKU ${sku} (${resolution.candidates.map(describeCatalogCandidate).join('; ')}). Send the service_id instead.`,
      path,
    );
  }
  return null;
}

/**
 * Give every line but a free-text one a catalog item: the named service_id, else a product by SKU or MPN, else a service
 * by SKU, else a new product when the options allow it. A new product carries no price and no cost,
 * because one client's deal must not become the price for every client; existing items are only read.
 */
export async function resolveCatalogLines(
  trx: Knex.Transaction,
  tenant: string,
  actingUserId: string,
  order: ParsedOrderedQuote,
): Promise<CatalogResolution> {
  const result: CatalogResolution = { lines: [], created: [], warnings: [] };
  /** Products without a SKU cannot be found again in the catalog, so two lines naming one share it here. */
  const createdWithoutSku = new Map<string, string>();

  for (const [index, line] of order.lines.entries()) {
    const label = lineLabel(line, index);
    const path = ['lines', index];

    if (line.custom) {
      result.lines.push({ serviceId: null, isProduct: false });
      continue;
    }

    if (line.service_id) {
      const row = await tenantDb(trx, tenant).table('service_catalog')
        .where({ service_id: line.service_id })
        .first('service_id', 'item_kind') as { service_id: string; item_kind: string } | undefined;
      if (!row) throw new OrderedQuoteImportError('not_found', `${label}: service_id matches no catalog item.`, [...path, 'service_id']);
      result.lines.push({ serviceId: row.service_id, isProduct: row.item_kind === 'product' });
      continue;
    }

    const product = line.product!;
    const keys = [...new Set([product.sku, product.mpn].filter((key): key is string => Boolean(key)))];
    const catalog = await loadCatalogIndex(trx, tenant, keys.map((sku) => ({ sku })));
    const products = new Map<string, CatalogItem>();
    for (const key of keys) {
      const match = matchBySku(catalog, 'product', key, label, [...path, 'product']);
      if (match) products.set(match.serviceId, match);
    }
    if (products.size > 1) {
      throw new OrderedQuoteImportError(
        'conflict',
        `${label}: the SKU and the MPN match different products (${[...products.values()].map(describeCatalogCandidate).join('; ')}). Send the service_id instead.`,
        [...path, 'product'],
      );
    }
    const match = [...products.values()][0]
      ?? (product.sku ? matchBySku(catalog, 'service', product.sku, label, [...path, 'product']) : null);
    if (match) {
      if (!match.isActive) result.warnings.push(`${label} matched "${match.name}", which is inactive in the catalog.`);
      result.lines.push({ serviceId: match.serviceId, isProduct: match.itemKind === 'product' });
      continue;
    }

    if (!order.options.create_missing_products) {
      throw new OrderedQuoteImportError(
        'validation',
        keys.length
          ? `${label}: no catalog item has SKU or MPN ${keys.join(' / ')}. Add the product, send its service_id, or allow create_missing_products.`
          : `${label}: a product without a SKU or MPN cannot be matched. Send its service_id, or allow create_missing_products.`,
        [...path, 'product'],
      );
    }

    const name = normalizeItemName(product.name) as string;
    const shared = keys.length === 0 ? createdWithoutSku.get(name) : undefined;
    if (shared) {
      result.lines.push({ serviceId: shared, isProduct: true });
      continue;
    }
    const serviceId = await createUnpricedProduct(trx, tenant, actingUserId, order, line, label, path);
    if (keys.length === 0) createdWithoutSku.set(name, serviceId);
    result.created.push({
      line: index,
      service_id: serviceId,
      name: product.name,
      sku: product.sku ?? product.mpn,
      needs: 'catalog_price',
      quoted_unit_price: line.unit_price,
      currency_code: order.currency_code,
    });
    result.lines.push({ serviceId, isProduct: true });
  }
  return result;
}

async function createUnpricedProduct(
  trx: Knex.Transaction,
  tenant: string,
  actingUserId: string,
  order: ParsedOrderedQuote,
  line: OrderedQuoteLine,
  label: string,
  path: Array<string | number>,
): Promise<string> {
  const product = line.product!;
  let created: Awaited<ReturnType<typeof createProductCore>>;
  try {
    created = await createProductCore(trx, tenant, {
      service_name: product.name,
      custom_service_type_id: order.options.product_service_type_id,
      sku: product.sku ?? product.mpn,
      vendor: product.vendor,
      manufacturer: product.manufacturer,
      cost: null,
      cost_currency: await getEffectiveTenantDefaultCurrency(trx, tenant),
    }, { unpriced: true });
  } catch (error) {
    if (error instanceof ProductCatalogCoreError) {
      throw new OrderedQuoteImportError('conflict', `${label}: ${error.message}`, [...path, 'product']);
    }
    throw error;
  }
  if (product.serialized) {
    await enableInventoryInTransaction(trx, tenant, created.serviceId, { is_serialized: true });
  }
  registerAfterCommit(trx, () => publishEvent({
    eventType: 'SERVICE_CATALOG_CREATED',
    payload: {
      tenantId: tenant,
      serviceId: created.serviceId,
      userId: actingUserId,
      itemKind: 'product',
      changedFields: created.changedFields,
      timestamp: new Date().toISOString(),
    },
  }), `SERVICE_CATALOG_CREATED service=${created.serviceId}`);
  return created.serviceId;
}
