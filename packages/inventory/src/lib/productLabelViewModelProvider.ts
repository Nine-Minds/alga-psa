import { hasPermission } from '@alga-psa/auth/rbac';
import { currencyFractionDigits, fromMinorUnits } from '@alga-psa/core';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import {
  recordUrl,
  type LabelRequestContext,
  type LabelViewModel,
  type LabelViewModelProvider,
} from '@alga-psa/types';

/**
 * Catalog product label data (shelf / bin / receiving labels). Read-only; no side effects.
 *
 * A product is a `service_catalog` row with `item_kind = 'product'`: a service row is NOT a product and
 * yields `null`, exactly like a missing row or a caller without permission. The gate is `service:read` OR
 * `inventory:read` (the two screens a product label prints from are Billing -> Products and Stock), the
 * same dual grant the RMA tag uses. The opt-in PRICE line needs `service:read` on its own: that grant is
 * what keeps catalog pricing from a commercial-blind role.
 *
 * The INTERNAL SKU is the identity on the label: it is the identifier, the Code 128 value and the QR's
 * alternative content. The manufacturer barcode (GTIN/UPC) is carried alongside for templates that want the
 * vendor code instead, never as the identity. `storageLocation` and `forLine` are left null here: they come
 * from the print context (see productLabelPrintContext), which only the composition root may supply.
 */

/** Code 128 encodes printable ASCII only; an SKU with anything else cannot be a barcode. */
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

const trimmed = (value: unknown): string | null => {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length > 0 ? text : null;
};

interface ProductLabelRow {
  service_id: string;
  service_name: string | null;
  sku: string | null;
  barcode: string | null;
  manufacturer: string | null;
  vendor: string | null;
  product_category: string | null;
  unit_of_measure: string | null;
  default_rate: string | number | null;
  price_rate: string | number | null;
  price_currency: string | null;
}

/** One `service_prices` row, as the catalog reads it. */
export interface ProductPriceRow {
  service_id: string;
  rate: string | number | null;
  currency_code: string | null;
  effective_date: string | Date | null;
  display_order: number | null;
}

/** `calendarDateOf` from the catalog reader: a date column, a timestamp or nothing, as `YYYY-MM-DD`. */
const calendarDate = (value: string | Date | null | undefined): string => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '1970-01-01' : value.toISOString().slice(0, 10);
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? ''));
  return match ? match[1] : '1970-01-01';
};

export const todayCalendarDate = (): string => new Date().toISOString().slice(0, 10);

/**
 * The one price a label shows, resolved exactly as `splitServicePricesByEffectiveDate` + `prices[0]`
 * does in packages/billing/src/models/service.ts: per currency keep the NEWEST row already in effect
 * (a future-dated row is a scheduled change, never today's price), then take the primary currency —
 * lowest `display_order` of the rows that are current, then the first currency code.
 *
 * The order matters and cannot be done in SQL as one `ORDER BY`: sorting by `display_order` first lets
 * a superseded row of the same currency outrank its own successor, which would print last year's rate.
 * The rule is mirrored rather than imported because `@alga-psa/inventory` does not depend on
 * `@alga-psa/billing` (billing reaches inventory, not the other way round).
 */
export function primaryCurrentPrice(
  rows: readonly ProductPriceRow[],
  asOf: string = todayCalendarDate()
): ProductPriceRow | null {
  const currentByCurrency = new Map<string, ProductPriceRow>();
  for (const row of rows) {
    const currency = trimmed(row.currency_code);
    if (!currency) continue;
    const effective = calendarDate(row.effective_date);
    if (effective > asOf) continue;
    const existing = currentByCurrency.get(currency);
    if (!existing || calendarDate(existing.effective_date) <= effective) currentByCurrency.set(currency, row);
  }
  const current = [...currentByCurrency.values()].sort(
    (a, b) =>
      (a.display_order ?? 0) - (b.display_order ?? 0) ||
      String(a.currency_code).localeCompare(String(b.currency_code))
  );
  return current[0] ?? null;
}

/**
 * "USD 129.00" — a bare number on a label says nothing, so a price with no currency is not printed.
 *
 * Catalog rates are stored in the ROW CURRENCY's own minor units, so the exponent is taken from that
 * currency (USD 2, JPY 0, KWD 3) exactly as the catalog screen (`minorUnitsToRateText`) and the document
 * renderer (`formatCurrencyFromMinorUnits`) take it. A fixed `/100` would print a ¥5,000 product as
 * "JPY 50.00" and a KWD 1.500 one as "KWD 15.00" while every other surface shows the real price. The
 * CODE is spelled out instead of a symbol because "$" on a shelf label does not say which dollar, and a
 * provider has no reader locale to localize one.
 */
export function productPriceLine(
  row: Pick<ProductLabelRow, 'default_rate' | 'price_rate' | 'price_currency'>,
  defaultCurrency: string | null
): string | null {
  const minorUnits = Number(row.price_rate ?? row.default_rate ?? Number.NaN);
  if (!Number.isFinite(minorUnits)) return null;
  const currency = trimmed(row.price_currency) ?? trimmed(defaultCurrency);
  if (!currency) return null;
  try {
    return `${currency} ${fromMinorUnits(minorUnits, undefined, currency).toFixed(currencyFractionDigits(currency))}`;
  } catch {
    // `currency_code` is a plain varchar(3), so a code `Intl` cannot resolve is bad data — it falls back
    // to hundredths rather than failing the whole print job.
    return `${currency} ${(minorUnits / 100).toFixed(2)}`;
  }
}

/** The label fields for one readable product row. `priceLine` is null for a caller without `service:read`. */
export function buildProductLabelViewModel(
  row: ProductLabelRow,
  baseUrl: string,
  defaultCurrency: string | null,
  canReadPricing = true
): LabelViewModel {
  const sku = trimmed(row.sku);
  const manufacturerBarcode = trimmed(row.barcode);
  const name = trimmed(row.service_name);
  return {
    labelClass: 'product-identity',
    entityType: 'product',
    recordId: row.service_id,
    url: recordUrl('product', row.service_id, baseUrl),
    // A product with no SKU still prints a QR label; only the Code 128 templates refuse it.
    identifier: sku ?? manufacturerBarcode ?? name ?? row.service_id,
    code128Value: sku && PRINTABLE_ASCII.test(sku) ? sku : null,
    title: name,
    clientName: null,
    detail: trimmed(row.manufacturer),
    secondaryIdentifier: null,
    serialSuffix: null,
    product: {
      sku,
      manufacturerBarcode,
      manufacturer: trimmed(row.manufacturer),
      vendor: trimmed(row.vendor),
      categoryLabel: trimmed(row.product_category),
      unitOfMeasure: trimmed(row.unit_of_measure),
      priceLine: canReadPricing ? productPriceLine(row, defaultCurrency) : null,
      storageLocation: null,
      forLine: null,
    },
  };
}

export const productLabelViewModelProvider: LabelViewModelProvider = {
  entityType: 'product',
  labelClass: 'product-identity',

  async getLabelViewModels(context: LabelRequestContext, ids: readonly string[]) {
    if (ids.length === 0) return [];
    // Authorization first: nothing is read until the caller is allowed to read products.
    // `service:read` is the commercial grant (a commercial-blind role, e.g. Seat Technician, is denied it
    // deliberately), so it alone opens the opt-in price line; `inventory:read` prints the rest.
    const canReadPricing = await hasPermission(context.user, 'service', 'read');
    const allowed = canReadPricing || (await hasPermission(context.user, 'inventory', 'read'));
    if (!allowed) return ids.map(() => null);

    const { knex } = await createTenantKnex(context.tenant);
    const facade = tenantDb(knex, context.tenant);

    const catalogRows = (await facade
      .table('service_catalog as sc')
      .whereIn('sc.service_id', [...ids])
      .where('sc.item_kind', 'product')
      .select(
        'sc.service_id',
        'sc.service_name',
        'sc.sku',
        'sc.barcode',
        'sc.manufacturer',
        'sc.vendor',
        'sc.product_category',
        'sc.unit_of_measure',
        'sc.default_rate'
      )) as Array<Omit<ProductLabelRow, 'price_rate' | 'price_currency'>>;

    // `service_prices` is effective-dated and multi-currency, so the rows are read in the catalog
    // reader's own order and reduced to one price per product by the catalog's own rule (see
    // primaryCurrentPrice). A caller without `service:read` never reads pricing at all.
    const priceByProduct = new Map<string, ProductPriceRow>();
    if (canReadPricing && catalogRows.length > 0) {
      const priceRows = (await facade
        .table('service_prices')
        .whereIn(
          'service_id',
          catalogRows.map((row) => row.service_id)
        )
        .select('service_id', 'rate', 'currency_code', 'effective_date', 'display_order')
        .orderBy([{ column: 'display_order' }, { column: 'currency_code' }])) as ProductPriceRow[];
      const byProduct = new Map<string, ProductPriceRow[]>();
      for (const row of priceRows) {
        const list = byProduct.get(row.service_id);
        if (list) list.push(row);
        else byProduct.set(row.service_id, [row]);
      }
      for (const [serviceId, list] of byProduct) {
        const price = primaryCurrentPrice(list);
        if (price) priceByProduct.set(serviceId, price);
      }
    }

    const rows: ProductLabelRow[] = catalogRows.map((row) => {
      const price = priceByProduct.get(row.service_id);
      return {
        ...row,
        price_rate: price?.rate ?? null,
        price_currency: price?.currency_code ?? null,
      };
    });

    // Only needed for a product with no price row of its own; a bare amount is not printed.
    let defaultCurrency: string | null = null;
    if (canReadPricing && rows.some((row) => !row.price_currency)) {
      const settings = await facade.table('default_billing_settings').first('default_currency_code');
      defaultCurrency = (settings as { default_currency_code?: string | null } | undefined)?.default_currency_code ?? null;
    }

    const byId = new Map<string, ProductLabelRow>();
    for (const row of rows) {
      if (!byId.has(row.service_id)) byId.set(row.service_id, row);
    }
    // One entry per requested id, in order; a missing, non-product or unreadable row is the same null.
    return ids.map((id) => {
      const row = byId.get(id);
      return row ? buildProductLabelViewModel(row, context.baseUrl, defaultCurrency, canReadPricing) : null;
    });
  },
};
