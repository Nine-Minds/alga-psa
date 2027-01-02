import { assertQuoteItemLocation, lockEditableQuote } from '@alga-psa/shared/lib/quotes/quoteContentWrites';
import type { Knex } from 'knex';
import type { IQuoteItem } from '@alga-psa/types';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { recalculateQuoteFinancials } from '../services/quoteCalculationService';
import {
  normalizeCatalogDescription,
  resolveCatalogDescriptionWrite,
} from '../lib/quoteItemCatalogDescription';
import { resolveTenantUnitCodeForLabel } from '@alga-psa/shared/billingClients/tenantUnitsOfMeasure';
import { deriveServiceTaxTreatment } from '@alga-psa/shared/billingClients/serviceTaxTreatment';
import { knownUnitCodeForLabel } from '@alga-psa/core/unitOfMeasure';
import { onlyPublishedPriceBookRows } from '../lib/catalog/priceBooks';
import { getEffectiveTenantDefaultCurrency } from '../lib/catalog/tenantDefaultCurrency';
import {
  withQuoteLineImage,
  type QuoteLineImage,
  type QuoteLineImageChoice,
  type QuoteLineImageSource,
} from '@alga-psa/shared/lib/quotes/quoteLineImages';
import { releaseQuoteImageFiles } from '../services/quoteImageFiles';
import { selectEffectiveCatalogRate } from '../lib/catalog/effectiveCatalogRate';
import { priceBookCreatedCatalogItemIds } from '../lib/catalog/publishedPriceBookRows';

function ensureIntegerField(value: unknown, fieldName: string): void {
  if (value !== undefined && value !== null && !Number.isInteger(Number(value))) {
    throw new Error(`${fieldName} must be an integer`);
  }
}

function normalizeQuoteItem(row: Record<string, any>): IQuoteItem {
  return {
    ...row,
    quantity: Number(row.quantity),
    unit_price: Number(row.unit_price),
    total_price: Number(row.total_price),
    tax_amount: Number(row.tax_amount),
    net_amount: Number(row.net_amount),
    discount_percentage: row.discount_percentage == null ? row.discount_percentage : Number(row.discount_percentage),
    display_order: Number(row.display_order),
    tax_rate: row.tax_rate == null ? row.tax_rate : Number(row.tax_rate),
    cost: row.cost == null ? null : Number(row.cost),
    cost_currency: row.cost_currency ?? null,
    catalog_description: row.catalog_description ?? null,
    tax_unresolved: row.tax_unresolved === true,
  } as IQuoteItem;
}

function quoteTable<Row extends object = Record<string, unknown>>(
  conn: Knex | Knex.Transaction,
  tenant: string,
  tableExpression: string
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(conn, tenant).table<Row>(tableExpression);
}

type QuoteItemServiceLookupRow = {
  tenant?: string;
  service_id?: string;
  service_name: string;
  description?: string | null;
  sku?: string | null;
  default_rate?: number | string | null;
  unit_of_measure?: string | null;
  unit_code?: string | null;
  billing_method?: IQuoteItem['billing_method'];
  item_kind?: IQuoteItem['service_item_kind'];
  cost?: number | string | null;
  cost_currency?: string | null;
  tax_rate_id?: string | null;
};

type QuoteCurrencyLookupRow = {
  tenant?: string;
  quote_id?: string;
  currency_code?: string | null;
};

type ServicePriceLookupRow = {
  tenant?: string;
  service_id: string;
  currency_code: string;
  rate?: number | string | null;
  effective_date: unknown;
  display_order?: number | null;
  is_retired?: boolean | null;
};

async function getNextDisplayOrder(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string
): Promise<number> {
  const result = await quoteTable(knexOrTrx, tenant, 'quote_items')
    .where({ quote_id: quoteId })
    .max<{ max?: number | string }>('display_order as max')
    .first();

  return Number(result?.max ?? -1) + 1;
}


/**
 * Internal-only channel for the catalog-description snapshot and its flag.
 * Only trusted, server-internal copy flows (duplicate / save-as-template /
 * create-from-template) supply these so the stored text and divergence flag
 * survive the copy verbatim — including `null` text for lines whose catalog
 * entry was deleted. When this channel is used it wins over any payload value.
 * `catalog_description_edited` is never accepted from callers: it is either
 * derived from an explicit payload write or carried through here.
 */
export type QuoteItemCreateOptions = {
  catalogDescriptionSnapshot?: string | null;
  catalogDescriptionEdited?: boolean;
  /**
   * A cost already on record (ordered-quote import, or a template line the user
   * cannot read). Replaces the catalog cost snapshot on a product line.
   */
  costSnapshot?: { cost: number | null; cost_currency: string | null };
  /** Copy flows: the picture of the source line. Without it a product line takes the product's current picture. */
  imageSnapshot?: QuoteLineImage;
};

/** Drops what only the server may write, whatever slipped past schema validation. */
function withoutServerFields<T extends Partial<IQuoteItem>>(item: T & { image_choice?: unknown }): T {
  const {
    catalog_description: _snapshot, catalog_description_edited: _edited, image_document_id: _document, image_file_id: _file, image_hidden: _hidden,
    image_choice: _choice, cost: _cost, cost_currency: _costCurrency, ...rest
  } = item;
  return rest as unknown as T;
}

/** Payload accepted by `QuoteItem.create`. `catalog_description` is an optional
 *  explicit write (honoured only with a `service_id`); the flag is never part
 *  of the caller-facing shape. */
type CreateQuoteItemPayload = Omit<
  IQuoteItem,
  | 'quote_item_id'
  | 'tenant'
  | 'total_price'
  | 'net_amount'
  | 'tax_amount'
  | 'display_order'
  | 'catalog_description_edited'
  | 'image_document_id'
  | 'image_file_id'
  | 'image_hidden'
  | 'created_at'
  | 'updated_at'
> & Partial<Pick<IQuoteItem, 'display_order'>> & { image_choice?: QuoteLineImageChoice };

const QuoteItem = {
  async listByQuoteId(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quoteId: string
  ): Promise<IQuoteItem[]> {
    if (!tenant) {
      throw new Error('Tenant context is required for listing quote items');
    }

    const items = await quoteTable(knexOrTrx, tenant, 'quote_items')
      .where({ quote_id: quoteId })
      .orderBy('display_order', 'asc')
      .orderBy('created_at', 'asc');

    return items.map((item) => normalizeQuoteItem(item));
  },

  async create(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    item: CreateQuoteItemPayload,
    options: QuoteItemCreateOptions = {}
  ): Promise<IQuoteItem> {
    if (!tenant) {
      throw new Error('Tenant context is required for creating quote item');
    }

    return withTransaction(knexOrTrx, async (trx) => {
      const quote = await lockEditableQuote(trx, tenant, item.quote_id);
      await assertQuoteItemLocation(trx, tenant, quote.client_id, item.location_id);

      ensureIntegerField(item.quantity, 'Quantity');
      ensureIntegerField(item.unit_price, 'Unit price');

      // `catalog_description` is an explicit write only on a catalog-backed line.
      // Capture the caller's value and whether the key is present from the ORIGINAL
      // payload before `withoutServerFields()` strips it; the flag is never read
      // from the payload.
      const callerCatalogDescription = item.catalog_description;
      const callerSuppliedCatalogDescription = Object.prototype.hasOwnProperty.call(item, 'catalog_description')
        && callerCatalogDescription !== undefined;
      let resolvedItem: Partial<IQuoteItem> = withoutServerFields(item);
      let imageSource: QuoteLineImageSource | null = options.imageSnapshot ? { copyOf: options.imageSnapshot } : null;

      const snapshotFromOptions =
        options.catalogDescriptionSnapshot !== undefined
          ? normalizeCatalogDescription(options.catalogDescriptionSnapshot)
          : undefined;

      if (item.service_id) {
        const service = await quoteTable<QuoteItemServiceLookupRow>(trx, tenant, 'service_catalog')
          .where({ service_id: item.service_id })
          .select(
            'service_name',
            'description',
            'sku',
            'default_rate',
            'unit_of_measure',
            'unit_code',
            'billing_method',
            'item_kind',
            'cost',
            'cost_currency',
            'tax_rate_id'
          )
          .first();

        if (!service) {
          throw new Error(`Service ${item.service_id} not found in tenant ${tenant}`);
        }

        // Look up currency-specific price from service_prices when unit_price not explicitly provided
        let resolvedUnitPrice = resolvedItem.unit_price;
        if (resolvedUnitPrice == null) {
          const quote = await quoteTable<QuoteCurrencyLookupRow>(trx, tenant, 'quotes')
            .where({ quote_id: item.quote_id })
            .select('currency_code')
            .first();
          const tenantCurrency = await getEffectiveTenantDefaultCurrency(trx, tenant);
          const currencyCode = quote?.currency_code ?? tenantCurrency;

          // Only the price effective today: a future-dated row scheduled through
          // the catalog rollout is not the price to quote yet.
          const today = new Date().toISOString().slice(0, 10);
          const priceRows = await onlyPublishedPriceBookRows(
            quoteTable<ServicePriceLookupRow>(trx, tenant, 'service_prices'),
            'service_prices',
          )
            .where({ service_id: item.service_id })
            .where('effective_date', '<=', today)
            .orderBy('effective_date', 'desc')
            .select('service_id', 'currency_code', 'rate', 'effective_date', 'display_order', 'is_retired');
          const importedItemIds = await priceBookCreatedCatalogItemIds(trx, tenant, [item.service_id]);
          // Zero is a valid quote price only when the caller supplied it
          // explicitly, so a missing rate stays missing.
          resolvedUnitPrice = selectEffectiveCatalogRate<ServicePriceLookupRow>({
            serviceId: item.service_id,
            priceRows,
            currencyCode,
            tenantCurrency,
            defaultRate: service.default_rate,
            createdByPriceBook: importedItemIds.has(String(item.service_id)),
            today,
          }) ?? undefined;
          if (resolvedUnitPrice == null) {
            throw new Error('Set an explicit price in the quote currency when no applicable catalog rate exists. Enter 0 if zero is intentional.');
          }
        }

        const resolvedItemKind = resolvedItem.service_item_kind ?? service.item_kind ?? 'service';
        if (!imageSource && service.item_kind === 'product') {
          imageSource = item.image_choice === 'none' ? 'hidden' : { productId: item.service_id };
        }

        // Catalog-description policy (plan §2/§3):
        //  1. a trusted copy flow (`options.catalogDescriptionSnapshot`) keeps the
        //     text verbatim, and the flag from `options.catalogDescriptionEdited`
        //     (default false); the options channel wins over the payload;
        //  2. otherwise an explicit payload value is resolved against the catalog
        //     text and the flag is derived;
        //  3. otherwise the authoritative, tenant-scoped catalog text is captured
        //     and the line is not edited.
        let resolvedCatalogDescription: string | null;
        let resolvedCatalogDescriptionEdited: boolean;
        if (snapshotFromOptions !== undefined) {
          resolvedCatalogDescription = snapshotFromOptions;
          resolvedCatalogDescriptionEdited = options.catalogDescriptionEdited ?? false;
        } else if (callerSuppliedCatalogDescription) {
          const write = resolveCatalogDescriptionWrite(callerCatalogDescription, service.description);
          resolvedCatalogDescription = write.catalog_description;
          resolvedCatalogDescriptionEdited = write.catalog_description_edited;
        } else {
          resolvedCatalogDescription = normalizeCatalogDescription(service.description);
          resolvedCatalogDescriptionEdited = false;
        }

        // Tax treatment follows the catalog service unless the caller made an
        // explicit choice. A service with no tax_rate_id is non-taxable (the
        // invoice rule), so a quote can no longer charge phantom tax on a
        // non-taxable service via the client's default rate.
        const taxTreatment = resolvedItem.is_taxable === undefined
          ? await deriveServiceTaxTreatment(trx, tenant, service.tax_rate_id)
          : null;

        resolvedItem = {
          ...resolvedItem,
          ...(taxTreatment
            ? {
              is_taxable: taxTreatment.isTaxable,
              tax_region: resolvedItem.tax_region ?? taxTreatment.taxRegion,
            }
            : {}),
          service_name: resolvedItem.service_name ?? service.service_name,
          service_sku: resolvedItem.service_sku ?? service.sku ?? null,
          unit_price: resolvedUnitPrice,
          unit_of_measure: resolvedItem.unit_of_measure ?? service.unit_of_measure ?? null,
          billing_method: resolvedItem.billing_method ?? service.billing_method ?? null,
          service_item_kind: resolvedItemKind,
          description: resolvedItem.description || service.service_name,
          catalog_description: resolvedCatalogDescription,
          catalog_description_edited: resolvedCatalogDescriptionEdited,
          // Snapshot cost for product items so markup can be calculated on the quote
          cost: service.item_kind === 'product' && service.cost != null ? Number(service.cost) : null,
          cost_currency: service.item_kind === 'product' ? service.cost_currency ?? null : null,
        };
      } else {
        // Custom and discount lines have no catalog identity, so a caller value
        // is refused (dropped). When a trusted copy flow passes a verbatim
        // snapshot (a copy of a line whose catalog entry was deleted and whose
        // FK was SET NULL), keep it, and its flag, so duplication/template flows
        // preserve historical output; otherwise store null / not edited.
        resolvedItem = {
          ...resolvedItem,
          catalog_description: snapshotFromOptions !== undefined ? snapshotFromOptions : null,
          catalog_description_edited: snapshotFromOptions !== undefined
            ? (options.catalogDescriptionEdited ?? false)
            : false,
        };
      }

      if (options.costSnapshot) {
        resolvedItem = { ...resolvedItem, ...options.costSnapshot };
      }

      // Always explicit on insert: the column default (true) must never be the
      // thing that decides a line's tax treatment.
      resolvedItem.is_taxable = resolvedItem.is_taxable ?? true;

      if (resolvedItem.unit_of_measure !== undefined) {
        resolvedItem.unit_code = await resolveTenantUnitCodeForLabel(
          trx, tenant, resolvedItem.unit_of_measure, resolvedItem.unit_code,
        );
      }

      const quantity = Number(resolvedItem.quantity ?? 1);
      const unitPrice = Number(resolvedItem.unit_price ?? 0);
      const totalPrice = quantity * unitPrice;
      const displayOrder = resolvedItem.display_order ?? await getNextDisplayOrder(trx, tenant, item.quote_id);

      const [createdItem] = await withQuoteLineImage(trx, tenant, imageSource, async (conn, image) =>
        quoteTable<IQuoteItem>(conn, tenant, 'quote_items')
          .insert({
            tenant,
            ...resolvedItem,
            ...image,
            quantity,
            unit_price: unitPrice,
            total_price: totalPrice,
            net_amount: totalPrice,
            tax_amount: 0,
            display_order: displayOrder,
          })
          .returning('*'));

      await recalculateQuoteFinancials(trx, tenant, item.quote_id);

      const refreshedItem = await quoteTable<IQuoteItem>(trx, tenant, 'quote_items')
        .where({ quote_item_id: createdItem.quote_item_id })
        .first();

      return normalizeQuoteItem(refreshedItem ?? createdItem);
    });
  },

  async update(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quoteItemId: string,
    updateData: Omit<Partial<IQuoteItem>, 'catalog_description_edited' | 'image_document_id' | 'image_file_id' | 'image_hidden'>
      & { image_choice?: QuoteLineImageChoice }
  ): Promise<IQuoteItem> {
    if (!tenant) {
      throw new Error('Tenant context is required for updating quote item');
    }

    return withTransaction(knexOrTrx, async (trx) => {
      let existingItem = await quoteTable<IQuoteItem>(trx, tenant, 'quote_items')
        .where({ quote_item_id: quoteItemId })
        .first();

      if (!existingItem) {
        throw new Error(`Quote item ${quoteItemId} not found in tenant ${tenant}`);
      }


      const quote = await lockEditableQuote(trx, tenant, existingItem.quote_id);
      existingItem = await quoteTable<IQuoteItem>(trx, tenant, 'quote_items')
        .where({ quote_item_id: quoteItemId, quote_id: quote.quote_id }).first();
      if (!existingItem) throw new Error(`Quote item ${quoteItemId} not found in tenant ${tenant}`);
      if (updateData.quote_id !== undefined && updateData.quote_id !== quote.quote_id) {
        throw new Error('Quote item updates cannot move items across quotes.');
      }
      await assertQuoteItemLocation(trx, tenant, quote.client_id,
        updateData.location_id === undefined ? existingItem.location_id : updateData.location_id);
      const { created_by: _createdBy, ...mutableItemData } = updateData;
      updateData = mutableItemData;
      const quantity = Number(updateData.quantity ?? existingItem.quantity);
      const unitPrice = Number(updateData.unit_price ?? existingItem.unit_price);

      ensureIntegerField(quantity, 'Quantity');
      ensureIntegerField(unitPrice, 'Unit price');

      const totalPrice = Number(quantity) * Number(unitPrice);

      // `catalog_description` is an explicit write only when the key is present.
      // Capture value and key presence from the ORIGINAL payload before
      // `withoutServerFields()` strips it; it is applied below only on a
      // catalog-backed line whose `service_id` is not changing.
      // `catalog_description_edited` is never caller-writable.
      const callerCatalogDescriptionKeyPresent =
        Object.prototype.hasOwnProperty.call(updateData, 'catalog_description')
        && updateData.catalog_description !== undefined;
      const callerCatalogDescription = updateData.catalog_description;
      let resolvedUpdate: Partial<IQuoteItem> = withoutServerFields(updateData);
      let imageSource: QuoteLineImageSource | null = null;

      // Catalog selection change: recapture name/SKU/kind/catalog description
      // together from the fresh, tenant-scoped catalog row. Ordinary edits
      // (quantity, price, line description) leave service_id unchanged and never
      // touch the snapshot. No caller may override the recaptured value.
      const serviceSelectionChanged =
        updateData.service_id !== undefined && updateData.service_id !== existingItem.service_id;

      if (serviceSelectionChanged) {
        if (updateData.service_id) {
          const service = await quoteTable<QuoteItemServiceLookupRow>(trx, tenant, 'service_catalog')
            .where({ service_id: updateData.service_id })
            .select('service_name', 'description', 'sku', 'unit_of_measure', 'unit_code', 'billing_method', 'item_kind', 'tax_rate_id', 'cost', 'cost_currency')
            .first();

          if (!service) {
            throw new Error(`Service ${updateData.service_id} not found in tenant ${tenant}`);
          }

          // Re-deriving tax treatment belongs with the rest of the catalog
          // recapture: a new service brings its own tax configuration unless the
          // caller sent an explicit choice in the same update.
          const taxTreatment = updateData.is_taxable === undefined
            ? await deriveServiceTaxTreatment(trx, tenant, service.tax_rate_id)
            : null;

          resolvedUpdate = {
            ...resolvedUpdate,
            ...(taxTreatment
              ? {
                is_taxable: taxTreatment.isTaxable,
                tax_region: updateData.tax_region ?? taxTreatment.taxRegion,
              }
              : {}),
            service_name: service.service_name,
            service_sku: service.sku ?? null,
            unit_of_measure: updateData.unit_of_measure ?? service.unit_of_measure ?? null,
            unit_code: updateData.unit_code ?? (updateData.unit_of_measure === undefined ? service.unit_code : null) ?? null,
            billing_method: service.billing_method ?? null,
            service_item_kind: service.item_kind ?? 'service',
            // Recapture wins over any caller value, and clears the flag.
            catalog_description: normalizeCatalogDescription(service.description),
            catalog_description_edited: false,
            cost: service.item_kind === 'product' && service.cost != null ? Number(service.cost) : null,
            cost_currency: service.item_kind === 'product' ? service.cost_currency ?? null : null,
          };
          imageSource = service.item_kind === 'product' ? { productId: updateData.service_id } : 'none';
        } else {
          imageSource = 'none';
          resolvedUpdate = {
            ...resolvedUpdate,
            service_name: null,
            service_sku: null,
            service_item_kind: null,
            catalog_description: null,
            catalog_description_edited: false,
            cost: null,
            cost_currency: null,
          };
        }
      } else if (callerCatalogDescriptionKeyPresent && existingItem.service_id) {
        // Explicit write on a catalog-backed line with an unchanged product.
        // Custom, discount and deleted-product lines (no stored `service_id`)
        // fall through: the value is refused and the snapshot stays frozen.
        const service = await quoteTable<QuoteItemServiceLookupRow>(trx, tenant, 'service_catalog')
          .where({ service_id: existingItem.service_id })
          .select('description')
          .first();

        if (!service) {
          throw new Error(`Service ${existingItem.service_id} not found in tenant ${tenant}`);
        }

        resolvedUpdate = {
          ...resolvedUpdate,
          ...resolveCatalogDescriptionWrite(callerCatalogDescription, service.description),
        };
      }

      const productId = updateData.service_id === undefined ? existingItem.service_id : updateData.service_id;
      if (updateData.image_choice === 'none') {
        imageSource = 'hidden';
      } else if (updateData.image_choice === 'product' && productId) {
        imageSource = { productId };
      }

      if (resolvedUpdate.unit_of_measure !== undefined || resolvedUpdate.unit_code !== undefined) {
        const label = resolvedUpdate.unit_of_measure ?? existingItem.unit_of_measure ?? null;
        const labelChanged = label !== existingItem.unit_of_measure;
        const suppliedCode = resolvedUpdate.unit_code;
        const previousCodeMatches = labelChanged && suppliedCode != null &&
          (suppliedCode === existingItem.unit_code || suppliedCode === knownUnitCodeForLabel(existingItem.unit_of_measure));
        resolvedUpdate.unit_code = await resolveTenantUnitCodeForLabel(
          trx, tenant, label,
          labelChanged && (!suppliedCode || previousCodeMatches) ? null : suppliedCode ?? existingItem.unit_code,
        );
      }

      const [updatedItem] = await withQuoteLineImage(trx, tenant, imageSource, async (conn, image) => {
        const rows = await quoteTable<IQuoteItem>(conn, tenant, 'quote_items')
          .where({ quote_item_id: quoteItemId })
          .update({
            ...resolvedUpdate,
            ...image,
            quantity,
            unit_price: unitPrice,
            total_price: totalPrice,
            net_amount: totalPrice,
          })
          .returning('*');
        if (imageSource && existingItem.image_file_id !== image.image_file_id) {
          await releaseQuoteImageFiles(conn, tenant, [existingItem.image_file_id]);
        }
        return rows;
      });

      await recalculateQuoteFinancials(trx, tenant, existingItem.quote_id);

      const refreshedItem = await quoteTable<IQuoteItem>(trx, tenant, 'quote_items')
        .where({ quote_item_id: quoteItemId })
        .first();

      return normalizeQuoteItem(refreshedItem ?? updatedItem);
    });
  },

  async delete(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quoteItemId: string
  ): Promise<boolean> {
    if (!tenant) {
      throw new Error('Tenant context is required for deleting quote item');
    }

    return withTransaction(knexOrTrx, async (trx) => {
      const existingItem = await quoteTable<IQuoteItem>(trx, tenant, 'quote_items')
        .where({ quote_item_id: quoteItemId })
        .select('quote_id', 'image_file_id')
        .first();

      if (!existingItem) {
        throw new Error(`Quote item ${quoteItemId} not found in tenant ${tenant}`);
      }
      await lockEditableQuote(trx, tenant, existingItem.quote_id);

      await quoteTable(trx, tenant, 'quote_items')
        .where({ quote_item_id: quoteItemId })
        .del();
      await releaseQuoteImageFiles(trx, tenant, [existingItem.image_file_id]);

      const remainingItems = await quoteTable<IQuoteItem>(trx, tenant, 'quote_items')
        .where({ quote_id: existingItem.quote_id })
        .orderBy('display_order', 'asc')
        .orderBy('created_at', 'asc');

      for (const [index, item] of remainingItems.entries()) {
        if (item.display_order !== index) {
          await quoteTable(trx, tenant, 'quote_items')
            .where({ quote_item_id: item.quote_item_id })
            .update({ display_order: index });
        }
      }

      await recalculateQuoteFinancials(trx, tenant, existingItem.quote_id);

      return true;
    });
  },

  async reorder(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quoteId: string,
    orderedQuoteItemIds: string[]
  ): Promise<IQuoteItem[]> {
    if (!tenant) {
      throw new Error('Tenant context is required for reordering quote items');
    }

    return withTransaction(knexOrTrx, async (trx) => {
      await lockEditableQuote(trx, tenant, quoteId);

      const actualItemIds = await quoteTable(trx, tenant, 'quote_items')
        .where({ quote_id: quoteId })
        .pluck('quote_item_id') as string[];

      if (orderedQuoteItemIds.length !== actualItemIds.length || new Set(orderedQuoteItemIds).size !== actualItemIds.length) {
        throw new Error(`Reorder list length (${orderedQuoteItemIds.length}) does not match actual item count (${actualItemIds.length})`);
      }

      const actualIdSet = new Set(actualItemIds);
      const invalidIds = orderedQuoteItemIds.filter((id) => !actualIdSet.has(id));
      if (invalidIds.length > 0) {
        throw new Error(`Reorder list contains item IDs not belonging to this quote: ${invalidIds.join(', ')}`);
      }

      for (const [index, quoteItemId] of orderedQuoteItemIds.entries()) {
        await quoteTable(trx, tenant, 'quote_items')
          .where({ quote_id: quoteId, quote_item_id: quoteItemId })
          .update({ display_order: index });
      }

      await recalculateQuoteFinancials(trx, tenant, quoteId);

      return QuoteItem.listByQuoteId(trx, tenant, quoteId);
    });
  }
};

export default QuoteItem;
