import { transitionQuoteStatus } from '@alga-psa/shared/lib/quotes/quoteLifecycleEvents';
import { calculateTaxAfterCommit } from '../lib/tax-provider/calculateAfterCommit';
import type { Knex } from 'knex';
import type {
  IContract,
  IInvoice,
  IQuote,
  IQuoteItem,
  ISalesOrder,
  ISalesOrderLine,
  QuoteConversionPreview,
  QuoteConversionPreviewDiscount,
  QuoteConversionPreviewItem,
} from '@alga-psa/types';
import {
  localDateForInstant,
  resolveEffectiveTimeZone,
  tenantDb,
  toTemporalInstant,
  withTransaction,
} from '@alga-psa/db';
import { resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';
import { v4 as uuidv4 } from 'uuid';
import { SharedNumberingService } from '@shared/services/numberingService';
import { isPendingOptional, isQuoteItemIncluded } from '../lib/quoteItemInclusion';
import { getEffectiveTaxSourceForClient } from '@alga-psa/shared/billingClients/taxSettings';
import {
  markInvoiceTaxPending,
  providerQuoteLineTaxResolver,
} from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import { resolveTaxProviderStamp } from '@alga-psa/shared/billingClients/taxProvider/resolveEffectiveTaxProvider';
import { resolveQuoteConversionTax, type ResolvedRowTax } from '@alga-psa/shared/billingClients/quoteRowTax';
import { ManualInvoiceError } from '../errors/manualInvoiceErrors';
import { resolveConvertedRecurringLineCadence } from '@alga-psa/shared/billingClients/convertedRecurringLineCadence';
import { getClientLineBillingCycle } from '@alga-psa/shared/billingClients/clientCadenceLineFrequency';
import { invoiceTermSnapshot } from '@alga-psa/shared/billingClients/invoiceTermSnapshot';
import { resolveInvoiceDates } from '../lib/billing/invoiceDueDate';
import {
  allocatedOneTimeAmountFor,
  allocatedReductionForBase,
  getSelectedOneTimeItems,
  getSelectedRecurringItems,
  insertContractLineDiscounts,
  planContractLineDiscounts,
  resolveQuoteDiscountConversionShares,
  summarizeContractSide,
  type QuoteDiscountConversionShare,
} from '@alga-psa/shared/billingClients/quoteConversionDiscounts';
import {
  assertRecurringItemsConvertible,
  insertQuoteContractLines,
  insertRowsUsingExistingColumns,
  isProductQuoteItem,
  resolveProductServiceIds,
  resolveQuoteContractStartDate,
  serviceLessRecurringMessage,
} from '@alga-psa/shared/billingClients/quoteToContractLines';
import { MATERIAL_CLAIM_REASON, quoteItemIdsAddedAsMaterials } from '@alga-psa/shared/billingClients/quoteMaterialClaims';
import Contract from '../models/contract';
import Quote from '../models/quote';
import QuoteActivity from '../models/quoteActivity';

export interface QuoteToContractConversionResult {
  quote: IQuote;
  contract: IContract;
  clientContractId?: string;
}

export interface QuoteToInvoiceConversionResult {
  quote: IQuote;
  invoice: IInvoice;
}

export interface QuoteToSalesOrderConversionResult {
  quote: IQuote;
  salesOrder: ISalesOrder & { lines: ISalesOrderLine[] };
}

export interface QuoteToBothConversionResult {
  quote: IQuote;
  contract: IContract;
  invoice: IInvoice;
  clientContractId?: string;
}

function toPreviewItem(
  item: IQuoteItem,
  target: QuoteConversionPreviewItem['target'],
  reason?: string | null,
  locationName?: string | null
): QuoteConversionPreviewItem {
  return {
    quote_item_id: item.quote_item_id,
    description: item.description,
    quantity: item.quantity,
    unit_price: item.unit_price,
    total_price: item.total_price,
    is_optional: item.is_optional,
    is_selected: item.is_selected,
    is_recurring: item.is_recurring,
    is_discount: item.is_discount,
    billing_method: item.billing_method ?? null,
    target,
    reason: reason ?? null,
    location_id: item.location_id ?? null,
    location_name: locationName ?? null,
  };
}

async function resolveLocationNames(
  knexOrTrx: Knex | Knex.Transaction | undefined,
  tenant: string | undefined,
  items: IQuoteItem[]
): Promise<Map<string, string>> {
  const locationIds = Array.from(
    new Set(
      items
        .map((item) => item.location_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    )
  );

  if (locationIds.length === 0 || !knexOrTrx || !tenant) {
    return new Map();
  }

  const rows = await tenantDb(knexOrTrx, tenant).table('client_locations')
    .whereIn('location_id', locationIds)
    .select('location_id', 'location_name', 'address_line1');

  const map = new Map<string, string>();
  for (const row of rows) {
    const name = row.location_name
      ?? row.address_line1
      ?? row.location_id;
    map.set(row.location_id as string, name as string);
  }

  return map;
}

function toIntegerCents(value: unknown): number | null {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  const numberValue = Number(value);
  if (!Number.isFinite(numberValue)) {
    return null;
  }

  return Math.round(numberValue);
}

type ProductPriceRow = { quantity: number; unit_price: number };

/** Preserve quantity and integer cents by splitting at most once between adjacent prices. */
export function productSalesOrderPrices(
  item: IQuoteItem,
  shares: Map<string, QuoteDiscountConversionShare>,
): ProductPriceRow[] {
  const quantity = Number(item.quantity);
  const net = quantity * Number(item.unit_price) - allocatedReductionForBase(shares, item.quote_item_id);
  if (!Number.isInteger(quantity) || quantity <= 0 || !Number.isSafeInteger(net) || net < 0) {
    throw new Error(`Product "${item.description}" must have a positive integer quantity and a non-negative net price in cents.`);
  }
  const lowerPrice = Math.floor(net / quantity);
  const higherQuantity = net % quantity;
  const rows = [{ quantity: quantity - higherQuantity, unit_price: lowerPrice }];
  if (higherQuantity > 0) rows.push({ quantity: higherQuantity, unit_price: lowerPrice + 1 });
  return rows;
}

/**
 * Existing orders may predate allocation or have been edited. Never assume a
 * product discount has been carried there merely because the order exists.
 * Compare quantity and net cents per service (independent of line splitting).
 * A mismatch requires explicit reconciliation, not a historical order rewrite.
 */
function existingSalesOrderDiscountError(
  products: IQuoteItem[],
  shares: Map<string, QuoteDiscountConversionShare>,
  salesOrder: ISalesOrder & { lines: ISalesOrderLine[] },
): string | null {
  if (!products.some((item) => allocatedReductionForBase(shares, item.quote_item_id) > 0)) return null;

  const totals = (rows: Array<{ serviceId: string; quantity: number; amount: number }>) => {
    const byService = new Map<string, { quantity: number; amount: number }>();
    for (const row of rows) {
      const current = byService.get(row.serviceId) ?? { quantity: 0, amount: 0 };
      byService.set(row.serviceId, { quantity: current.quantity + row.quantity, amount: current.amount + row.amount });
    }
    return byService;
  };
  const expected = totals(products.map((item) => ({
    serviceId: item.service_id ?? '',
    quantity: Number(item.quantity),
    amount: Number(item.quantity) * Number(item.unit_price) - allocatedReductionForBase(shares, item.quote_item_id),
  })));
  const actual = totals(salesOrder.lines.map((line) => ({
    serviceId: line.service_id,
    quantity: Number(line.quantity_ordered),
    amount: Number(line.quantity_ordered) * Number(line.unit_price),
  })));
  const matches = expected.size === actual.size && [...expected].every(([id, value]) => {
    const stored = actual.get(id);
    return stored?.quantity === value.quantity && stored.amount === value.amount;
  });
  return matches ? null : `Sales order ${salesOrder.so_number || salesOrder.so_id} does not match the quote's discounted product quantities and amounts. Reconcile the sales order with the quote before creating the remaining invoice.`;
}

export function getSelectedProductOneTimeItems(
  items: IQuoteItem[],
  productServiceIds: Set<string>
): IQuoteItem[] {
  return getSelectedOneTimeItems(items).filter((item) =>
    !item.is_discount && isProductQuoteItem(item, productServiceIds)
  );
}

async function getSalesOrderByQuoteId(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string
): Promise<(ISalesOrder & { lines: ISalesOrderLine[] }) | null> {
  const row = await knexOrTrx('sales_orders')
    .where({ tenant, quote_id: quoteId })
    .orderBy('created_at', 'desc')
    .first();

  if (!row) {
    return null;
  }

  const lines = await knexOrTrx('sales_order_lines')
    .where({ tenant, so_id: row.so_id })
    .orderBy('created_at', 'asc');

  return {
    ...(row as ISalesOrder),
    lines: lines as ISalesOrderLine[],
  };
}

async function resolveProductCostFallbacks(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  serviceIds: string[]
): Promise<Map<string, number | null>> {
  if (serviceIds.length === 0) {
    return new Map();
  }

  const rows = await knexOrTrx('service_catalog as sc')
    .leftJoin('product_inventory_settings as pis', function () {
      this.on('pis.service_id', '=', 'sc.service_id')
        .andOn('pis.tenant', '=', 'sc.tenant');
    })
    .where('sc.tenant', tenant)
    .whereIn('sc.service_id', serviceIds)
    .select(
      'sc.service_id',
      'sc.cost as catalog_cost',
      'pis.average_cost as average_cost'
    );

  const map = new Map<string, number | null>();
  for (const row of rows) {
    map.set(
      row.service_id as string,
      toIntegerCents(row.average_cost) ?? toIntegerCents(row.catalog_cost)
    );
  }

  return map;
}

export async function buildQuoteConversionPreview(
  quote: IQuote,
  knexOrTrx?: Knex | Knex.Transaction,
  tenant?: string
): Promise<QuoteConversionPreview> {
  const quoteItems = quote.quote_items ?? [];
  const recurringItems = getSelectedRecurringItems(quoteItems);
  const oneTimeItems = getSelectedOneTimeItems(quoteItems);
  const recurringIds = new Set(recurringItems.map((item) => item.quote_item_id));

  const resolvedTenant = tenant ?? quote.tenant;
  const locationNameMap = await resolveLocationNames(knexOrTrx, resolvedTenant, quoteItems);
  const lookupName = (item: IQuoteItem): string | null => (
    item.location_id ? (locationNameMap.get(item.location_id) ?? null) : null
  );

  // Mirror the conversions themselves: which product lines a sales order takes
  // (or has taken), and which one-time items an invoice conversion would still
  // bill after that. Without this the preview promises invoice charges the
  // conversion then refuses.
  const salesOrder = knexOrTrx && resolvedTenant
    ? await getSalesOrderByQuoteId(knexOrTrx, resolvedTenant, quote.quote_id)
    : null;
  const productServiceIds = knexOrTrx && resolvedTenant
    ? await resolveProductServiceIds(knexOrTrx, resolvedTenant, quoteItems)
    : new Set<string>();
  const materialItemIds = knexOrTrx && resolvedTenant
    ? await quoteItemIdsAddedAsMaterials(knexOrTrx, resolvedTenant, quoteItems.map((item) => item.quote_item_id))
    : new Set<string>();
  const shares = resolveQuoteDiscountConversionShares(quoteItems);

  // One-time base rows that would actually land on an invoice. When a sales
  // order exists its product rows are claimed there, so they (and the discount
  // share allocated to them) are excluded from the invoice.
  // Lines added to a ticket or project as materials bill there and convert nowhere.
  const oneTimeBaseItems = oneTimeItems.filter((item) => !item.is_discount && !materialItemIds.has(item.quote_item_id));
  const invoiceableBaseIds = new Set(
    (salesOrder
      ? oneTimeBaseItems.filter((item) => !isProductQuoteItem(item, productServiceIds))
      : oneTimeBaseItems
    ).map((item) => item.quote_item_id)
  );
  const productBaseIds = new Set(
    oneTimeBaseItems
      .filter((item) => isProductQuoteItem(item, productServiceIds))
      .map((item) => item.quote_item_id)
  );
  const newSalesOrderItemIds = new Set(
    getSelectedProductOneTimeItems(quoteItems, productServiceIds)
      .filter((item) => !materialItemIds.has(item.quote_item_id))
      .map((item) => item.quote_item_id)
  );

  // Sizing helper: preview rows must reflect the exact amounts the execution
  // paths write, so discount rows carry their allocated share, not the whole
  // persisted discount.
  const previewItem = (item: IQuoteItem, target: QuoteConversionPreviewItem['target'], reason?: string | null, totalPriceOverride?: number): QuoteConversionPreviewItem => {
    const row = toPreviewItem(item, target, reason ?? null, lookupName(item));
    if (totalPriceOverride !== undefined) {
      return { ...row, total_price: totalPriceOverride, unit_price: totalPriceOverride, quantity: 1 };
    }
    return row;
  };

  const productNetRows = (item: IQuoteItem): QuoteConversionPreviewItem[] =>
    productSalesOrderPrices(item, shares).map((price, index) => ({
      ...toPreviewItem(item, 'sales_order', null, lookupName(item)),
      quote_item_id: index === 0 ? item.quote_item_id : `${item.quote_item_id}:price-${index}`,
      ...price,
      total_price: price.quantity * price.unit_price,
    }));
  const invoiceError = salesOrder
    ? existingSalesOrderDiscountError(oneTimeBaseItems.filter((item) => productBaseIds.has(item.quote_item_id)), shares, salesOrder)
    : null;

  const contractItems: QuoteConversionPreviewItem[] = [];
  let contractBlockedReason: string | null = null;
  let contractBlockedItemDescription: string | null = null;
  const invoiceItems: QuoteConversionPreviewItem[] = [];
  const salesOrderItems: QuoteConversionPreviewItem[] = salesOrder
    ? salesOrder.lines.map((line) => {
      const source = quoteItems.find((item) => !item.is_discount && item.service_id === line.service_id);
      return {
        quote_item_id: line.so_line_id,
        description: source?.description ?? line.service_id,
        quantity: Number(line.quantity_ordered),
        unit_price: Number(line.unit_price),
        total_price: Number(line.quantity_ordered) * Number(line.unit_price),
        is_optional: false,
        is_selected: true,
        is_recurring: false,
        target: 'sales_order',
      };
    })
    : [];
  const excludedItems: QuoteConversionPreviewItem[] = [];

  // The recurring share of every discount lands on the converted contract as a
  // visible line discount (see shared quoteConversionDiscounts), so those
  // discounts belong on the contract side, never in `excluded_items`.
  const plannedDiscounts = planContractLineDiscounts(quoteItems);
  const carriedDiscountIds = new Set(plannedDiscounts.map((entry) => entry.quoteDiscountItemId));
  const recurringById = new Map(recurringItems.map((item) => [item.quote_item_id, item] as const));
  const contractDiscounts: QuoteConversionPreviewDiscount[] = plannedDiscounts.map((entry) => {
    const source = quoteItems.find((item) => item.quote_item_id === entry.quoteDiscountItemId);
    const line = recurringById.get(entry.baseQuoteItemId);
    return {
      quote_item_id: entry.quoteDiscountItemId,
      line_quote_item_id: entry.baseQuoteItemId,
      description: source?.description ?? entry.discountName,
      line_description: line?.description ?? '',
      discount_type: entry.discountType,
      percentage: entry.percentage,
      amount: entry.reductionCents,
      billing_frequency: entry.billingFrequency,
    };
  });
  const contractSide = summarizeContractSide(quoteItems, plannedDiscounts);

  for (const item of quoteItems) {
    if (recurringIds.has(item.quote_item_id)) {
      if (!item.service_id) {
        const message = serviceLessRecurringMessage(item);
        if (!contractBlockedReason) {
          contractBlockedReason = message;
          contractBlockedItemDescription = item.description;
        }
        excludedItems.push(toPreviewItem(item, 'excluded', message, lookupName(item)));
        continue;
      }
      contractItems.push(toPreviewItem(item, 'contract', null, lookupName(item)));
      continue;
    }

    if (item.is_discount) {
      const discountOnetime = allocatedOneTimeAmountFor(shares, item.quote_item_id, invoiceableBaseIds);
      // Product-attributed shares are carried by the reduced product rows on
      // the sales order, never double-listed as their own discount rows.
      if (discountOnetime > 0) {
        invoiceItems.push(previewItem(item, 'invoice', null, -discountOnetime));
        continue;
      }
      if (salesOrder && allocatedOneTimeAmountFor(shares, item.quote_item_id, productBaseIds) > 0) {
        continue;
      }
      if (allocatedOneTimeAmountFor(shares, item.quote_item_id, materialItemIds) > 0) {
        // Carried by the reduced price of the material rows.
        continue;
      }
      if (carriedDiscountIds.has(item.quote_item_id)) {
        // Listed in `contract_discounts`; nothing remains for the invoice.
        continue;
      }
      excludedItems.push(
        previewItem(
          item,
          'excluded',
          'Discount does not reduce any converted item',
        )
      );
      continue;
    }

    if (oneTimeBaseItems.some((base) => base.quote_item_id === item.quote_item_id)) {
      if (salesOrder && !invoiceableBaseIds.has(item.quote_item_id)) {
        // Existing rows above show actual stored prices, including legacy orders.
        continue;
      }
      if (!salesOrder && newSalesOrderItemIds.has(item.quote_item_id)) {
        // No sales order yet: this line invoices directly today, but is also
        // exactly what a sales-order conversion would take (at the reduced
        // per-unit price that conversion would write). Listed in both buckets
        // so either dialog mode shows the truth for its action.
        salesOrderItems.push(...productNetRows(item));
      }
      invoiceItems.push(toPreviewItem(item, 'invoice', null, lookupName(item)));
      continue;
    }

    let reason = 'Item is not eligible for conversion';
    if (materialItemIds.has(item.quote_item_id)) {
      reason = MATERIAL_CLAIM_REASON;
    } else if (isPendingOptional(item)) {
      reason = 'Optional item was not selected by the client';
    } else if (item.is_discount && item.is_recurring) {
      reason = 'Recurring discount rows are not converted as their own line; the discount is applied through the items it targets';
    } else if (item.is_recurring && !item.service_id) {
      reason = 'Recurring items must reference a catalog service before contract conversion';
    } else if (item.is_discount) {
      reason = 'Discount does not reduce any converted item';
    }

    excludedItems.push(toPreviewItem(item, 'excluded', reason, lookupName(item)));
  }

  const availableActions: QuoteConversionPreview['available_actions'] = [];
  if (contractItems.length > 0 && !contractBlockedReason) {
    availableActions.push('contract');
  }
  if (invoiceItems.length > 0 && !invoiceError) {
    availableActions.push('invoice');
  }
  if (contractItems.length > 0 && !contractBlockedReason && invoiceItems.length > 0 && !invoiceError) {
    availableActions.push('both');
  }
  // The same conditions convertQuoteToDraftSalesOrder checks: no order yet, not invoiced, and
  // every product line backed by a catalog product.
  if (!salesOrder && !quote.converted_invoice_id && newSalesOrderItemIds.size > 0
    && quoteItems.every((item) => !newSalesOrderItemIds.has(item.quote_item_id) || item.service_id)) {
    availableActions.push('sales_order');
  }

  return {
    quote_id: quote.quote_id,
    available_actions: availableActions,
    invoice_error: invoiceError,
    contract_blocked_reason: contractBlockedReason,
    contract_blocked_item_description: contractBlockedItemDescription,
    contract_items: contractItems,
    contract_discounts: contractBlockedReason ? [] : contractDiscounts,
    contract_monthly_before_discounts: contractSide.monthlyBeforeDiscountsCents,
    contract_monthly_total: contractSide.monthlyTotalCents,
    invoice_items: invoiceItems,
    sales_order_items: salesOrderItems,
    excluded_items: excludedItems,
    existing_sales_order: salesOrder
      ? { so_id: salesOrder.so_id, so_number: salesOrder.so_number ?? null }
      : null,
  };
}

async function convertQuoteToDraftContractRecords(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
  performedBy?: string | null
): Promise<QuoteToContractConversionResult> {
  const quote = await Quote.getById(knexOrTrx, tenant, quoteId);

  if (!quote) {
    throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
  }

  if (quote.is_template) {
    throw new Error('Quote templates cannot be converted to contracts');
  }

  if (quote.status !== 'accepted' && quote.status !== 'converted') {
    throw new Error('Only accepted quotes can be converted to contracts');
  }

  if (quote.converted_contract_id) {
    const existingContract = await Contract.getById(knexOrTrx, tenant, quote.converted_contract_id);
    if (existingContract) {
      return {
        quote: await Quote.getById(knexOrTrx, tenant, quote.quote_id) as IQuote,
        contract: existingContract,
      };
    }
  }

  const recurringItems = getSelectedRecurringItems(quote.quote_items ?? []);
  if (recurringItems.length === 0) {
    throw new Error('Quote does not contain any recurring items selected for contract conversion');
  }

  assertRecurringItemsConvertible(recurringItems);

  const billingFrequency = recurringItems[0]?.billing_frequency || 'monthly';

  if (!quote.client_id) {
    throw new Error('Quotes must be linked to a client before they can be converted to a contract');
  }

  // Resolve every item before the first write, including hourly and usage items.
  // A divergent item must not move matching siblings off the client's schedule.
  const clientBillingCycle = await getClientLineBillingCycle(knexOrTrx, tenant, quote.client_id);
  const convertedCadences = recurringItems.map((item) => resolveConvertedRecurringLineCadence({
    clientBillingCycle,
    quotedBillingFrequency: item.billing_frequency || billingFrequency,
    quoteItemName: item.description || item.quote_item_id,
  }));

  const contract = await Contract.create(knexOrTrx, tenant, {
    contract_name: quote.title,
    contract_description: quote.description ?? null,
    // The header records the cadence that actually bills, which under the
    // client's schedule is that client's cycle, not the quoted frequency.
    billing_frequency: convertedCadences[0].billing_frequency,
    currency_code: quote.currency_code,
    is_active: false,
    status: 'draft',
    is_template: false,
    owner_client_id: quote.client_id,
    template_metadata: {
      source_quote_id: quote.quote_id,
      source_quote_number: quote.quote_number ?? null,
      conversion_kind: 'quote_to_contract',
    },
  });

  const nowIso = new Date().toISOString();
  // Lines, services, configuration and the typed fixed/hourly/usage rows come
  // from the one shared builder the workflow runtime also calls.
  const { contractLineIdByBaseQuoteItemId } = await insertQuoteContractLines(knexOrTrx, tenant, {
    recurringItems,
    contractId: contract.contract_id,
    billingFrequency,
    clientBillingCycle,
    nowIso,
  });

  const db = tenantDb(knexOrTrx, tenant);
  const clientContractId = uuidv4();
  const clientContractStartDate = await resolveQuoteContractStartDate(knexOrTrx, tenant, quote, nowIso);
  await db.table('client_contracts').insert({
    tenant,
    client_contract_id: clientContractId,
    client_id: quote.client_id,
    contract_id: contract.contract_id,
    start_date: clientContractStartDate,
    end_date: null,
    // Draft contracts keep an inactive assignment until Set to Active; lines are always enabled.
    is_active: false,
    created_at: nowIso,
    updated_at: nowIso,
  });

  // The accepted discounts' recurring share, as visible per-line discounts.
  await insertContractLineDiscounts(knexOrTrx, tenant, {
    clientContractId,
    startDate: clientContractStartDate,
    contractLineIdByBaseQuoteItemId,
    planned: planContractLineDiscounts(quote.quote_items ?? [], billingFrequency),
    nowIso,
  });

  await db.table('quotes')
    .where({ quote_id: quote.quote_id })
    .update({
      converted_contract_id: contract.contract_id,
      updated_by: performedBy ?? quote.updated_by ?? quote.created_by ?? null,
      updated_at: nowIso,
    });

  await QuoteActivity.create(knexOrTrx, tenant, {
    quote_id: quote.quote_id,
    activity_type: 'converted_to_contract',
    description: `Quote converted to draft contract ${contract.contract_name}`,
    performed_by: performedBy ?? null,
    metadata: {
      contract_id: contract.contract_id,
      client_contract_id: clientContractId,
      recurring_item_count: recurringItems.length,
    },
  });

  const refreshedQuote = await Quote.getById(knexOrTrx, tenant, quote.quote_id);

  return {
    quote: refreshedQuote as IQuote,
    contract,
    clientContractId,
  };
}

async function convertQuoteToDraftSalesOrderRecords(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
  performedBy?: string | null
): Promise<QuoteToSalesOrderConversionResult> {
  const quote = await Quote.getById(knexOrTrx, tenant, quoteId);

  if (!quote) {
    throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
  }

  if (quote.is_template) {
    throw new Error('Quote templates cannot be converted to sales orders');
  }

  if (quote.status !== 'accepted' && quote.status !== 'converted') {
    throw new Error('Only accepted quotes can be converted to sales orders');
  }

  await knexOrTrx('quotes')
    .where({ tenant, quote_id: quote.quote_id })
    .forUpdate()
    .first();

  const existingSalesOrder = await getSalesOrderByQuoteId(knexOrTrx, tenant, quote.quote_id);
  if (existingSalesOrder) {
    return {
      quote: await Quote.getById(knexOrTrx, tenant, quote.quote_id) as IQuote,
      salesOrder: existingSalesOrder,
    };
  }

  if (quote.converted_invoice_id) {
    throw new Error('Quote already has a converted invoice; convert product lines to a sales order before invoice conversion');
  }

  if (!quote.client_id) {
    throw new Error('Quotes must be linked to a client before they can be converted to a sales order');
  }

  const quoteItems = quote.quote_items ?? [];
  const productServiceIds = await resolveProductServiceIds(knexOrTrx, tenant, quoteItems);
  const materialItemIds = await quoteItemIdsAddedAsMaterials(knexOrTrx, tenant, quoteItems.map((item) => item.quote_item_id));
  const productItems = getSelectedProductOneTimeItems(quoteItems, productServiceIds)
    .filter((item) => !materialItemIds.has(item.quote_item_id));

  if (productItems.length === 0) {
    throw new Error('Quote does not contain any one-time product items selected for sales order conversion');
  }

  const missingServiceItem = productItems.find((item) => !item.service_id);
  if (missingServiceItem) {
    throw new Error(`Product quote item ${missingServiceItem.quote_item_id} must reference a catalog product before sales order conversion`);
  }

  const invalidQuantityItem = productItems.find((item) => !Number.isInteger(Number(item.quantity)) || Number(item.quantity) <= 0);
  if (invalidQuantityItem) {
    throw new Error(`Product quote item ${invalidQuantityItem.quote_item_id} must have a positive integer quantity`);
  }

  const invalidPriceItem = productItems.find((item) => !Number.isInteger(Number(item.unit_price)));
  if (invalidPriceItem) {
    throw new Error(`Product quote item ${invalidPriceItem.quote_item_id} must have an integer unit price in cents`);
  }

  const nowIso = new Date().toISOString();
  const soNumber = await SharedNumberingService.getNextNumber('SALES_ORDER', { knex: knexOrTrx, tenant });

  const shares = resolveQuoteDiscountConversionShares(quoteItems);
  const pricedProducts = productItems.flatMap((item) =>
    productSalesOrderPrices(item, shares).map((price) => ({ item, price })),
  );

  const [salesOrder] = await knexOrTrx('sales_orders')
    .insert({
      tenant,
      so_number: soNumber,
      client_id: quote.client_id,
      status: 'draft',
      order_date: nowIso,
      expected_ship_date: null,
      ship_to: null,
      currency_code: quote.currency_code,
      client_po_number: quote.po_number ?? null,
      invoice_mode: 'on_fulfillment',
      allocation_mode: 'soft',
      notes: null,
      quote_id: quote.quote_id,
      created_by: performedBy ?? quote.accepted_by ?? quote.updated_by ?? quote.created_by ?? null,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .returning('*');

  const soId = (salesOrder as ISalesOrder).so_id;
  const serviceIds = Array.from(new Set(productItems.map((item) => item.service_id as string)));
  const costFallbacks = await resolveProductCostFallbacks(knexOrTrx, tenant, serviceIds);

  await knexOrTrx('sales_order_lines').insert(
    pricedProducts.map(({ item, price }) => {
      const serviceId = item.service_id as string;
      return {
        tenant,
        so_id: soId,
        service_id: serviceId,
        quantity_ordered: price.quantity,
        quantity_fulfilled: 0,
        quantity_invoiced: 0,
        unit_price: price.unit_price,
        cost_snapshot: toIntegerCents(item.cost) ?? costFallbacks.get(serviceId) ?? null,
        tax_rate_id: null,
        fulfillment_type: 'from_stock',
        parent_so_line_id: null,
        created_at: nowIso,
        updated_at: nowIso,
      };
    })
  );

  await knexOrTrx('quotes')
    .where({ tenant, quote_id: quote.quote_id })
    .update({
      updated_by: performedBy ?? quote.updated_by ?? quote.created_by ?? null,
      updated_at: nowIso,
    });

  await QuoteActivity.create(knexOrTrx, tenant, {
    quote_id: quote.quote_id,
    activity_type: 'converted_to_sales_order',
    description: `Quote converted to draft sales order ${soNumber}`,
    performed_by: performedBy ?? null,
    metadata: {
      so_id: soId,
      so_number: soNumber,
      product_item_count: productItems.length,
    },
  });

  const refreshedQuote = await Quote.getById(knexOrTrx, tenant, quote.quote_id);
  const refreshedSalesOrder = await getSalesOrderByQuoteId(knexOrTrx, tenant, quote.quote_id);

  return {
    quote: refreshedQuote as IQuote,
    salesOrder: refreshedSalesOrder as ISalesOrder & { lines: ISalesOrderLine[] },
  };
}

/** timestamptz columns come back from pg as Date at runtime despite the string typing. */
function toIsoString(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

/**
 * Refuse to bill a quote whose included one-time row has no tax rate: the
 * invoice engine would refuse the same line, and the quote's 0 is not a tax.
 */
async function resolveConversionTaxOrRefuse(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quote: IQuote
): Promise<Map<string, ResolvedRowTax>> {
  // Decided from a fresh engine resolution of the quote's rows, never from the
  // persisted `tax_unresolved` flag: that flag is stale once a rate is added and
  // absent on quotes saved before it existed. Read-only. Rows the quote
  // recorded as unresolved take their invoice tax from this same pass.
  const { rowTaxes, blocker } = await resolveQuoteConversionTax(
    knexOrTrx,
    tenant,
    quote as Parameters<typeof resolveQuoteConversionTax>[2],
    (quote.quote_items ?? []) as unknown as Parameters<typeof resolveQuoteConversionTax>[3],
  );
  if (blocker) {
    if (blocker.reason === 'invalid_default_rate') {
      throw new ManualInvoiceError('INVALID_DEFAULT_TAX_RATE', blocker.message, { date: blocker.date });
    }
    throw new ManualInvoiceError('NO_TAX_RATE', blocker.message, { region: blocker.region, date: blocker.date });
  }
  return rowTaxes;
}

async function convertQuoteToDraftInvoiceRecords(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
  performedBy?: string | null
): Promise<QuoteToInvoiceConversionResult> {
  const quote = await Quote.getById(knexOrTrx, tenant, quoteId);

  if (!quote) {
    throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
  }

  if (quote.is_template) {
    throw new Error('Quote templates cannot be converted to invoices');
  }

  if (quote.status !== 'accepted' && quote.status !== 'converted') {
    throw new Error('Only accepted quotes can be converted to invoices');
  }

  if (quote.converted_invoice_id) {
    const db = tenantDb(knexOrTrx, tenant);
    const existingInvoice = await db.table('invoices')
      .where({ invoice_id: quote.converted_invoice_id })
      .first();

    if (existingInvoice) {
      return {
        quote: await Quote.getById(knexOrTrx, tenant, quote.quote_id) as IQuote,
        invoice: {
          ...existingInvoice,
          invoice_charges: await db.table('invoice_charges').where({ invoice_id: existingInvoice.invoice_id }),
        } as IInvoice,
      };
    }
  }

  if (!quote.client_id) {
    throw new Error('Quotes must be linked to a client before they can be converted to an invoice');
  }

  const freshRowTaxes = await resolveConversionTaxOrRefuse(knexOrTrx, tenant, quote);

  const quoteItemsForInvoice = quote.quote_items ?? [];
  const shares = resolveQuoteDiscountConversionShares(quoteItemsForInvoice);
  const salesOrderForQuote = await getSalesOrderByQuoteId(knexOrTrx, tenant, quote.quote_id);
  const materialItemIds = await quoteItemIdsAddedAsMaterials(
    knexOrTrx,
    tenant,
    quoteItemsForInvoice.map((item) => item.quote_item_id),
  );
  const productServiceIds = salesOrderForQuote
    ? await resolveProductServiceIds(knexOrTrx, tenant, quoteItemsForInvoice)
    : new Set<string>();

  // One-time base rows the invoice actually bills. When a sales order exists,
  // its product rows are claimed there and their allocated discount share is
  // excluded from this invoice. Lines added as materials bill on their ticket or project.
  const oneTimeBaseItems = quoteItemsForInvoice.filter(
    (item) => !item.is_recurring && !item.is_discount && isQuoteItemIncluded(item)
      && !materialItemIds.has(item.quote_item_id),
  );
  if (salesOrderForQuote) {
    const error = existingSalesOrderDiscountError(
      oneTimeBaseItems.filter((item) => isProductQuoteItem(item, productServiceIds)),
      shares,
      salesOrderForQuote,
    );
    if (error) throw new Error(error);
  }
  const invoiceableBaseItems = salesOrderForQuote
    ? oneTimeBaseItems.filter((item) => !isProductQuoteItem(item, productServiceIds))
    : oneTimeBaseItems;
  const invoiceableBaseIds = new Set(invoiceableBaseItems.map((item) => item.quote_item_id));

  const invoiceableDiscounts = quoteItemsForInvoice
    .filter((item) => item.is_discount && isQuoteItemIncluded(item))
    .map((item) => ({
      item,
      amount: allocatedOneTimeAmountFor(shares, item.quote_item_id, invoiceableBaseIds),
    }))
    .filter((entry) => entry.amount > 0);

  if (invoiceableBaseItems.length === 0 && invoiceableDiscounts.length === 0) {
    throw new Error(salesOrderForQuote
      ? 'Quote does not contain any invoiceable one-time items after excluding sales-order product lines'
      : 'Quote does not contain any one-time items selected for invoice conversion');
  }

  const nowIso = new Date().toISOString();
  const invoiceNumber = await SharedNumberingService.getNextNumber('INVOICE', {
    knex: knexOrTrx,
    tenant,
  });

  const invoiceId = uuidv4();
  const db = tenantDb(knexOrTrx, tenant);
  // Header and charges bill the same profile, so resolve it once, before the
  // insert. A quote-converted charge has no contract line and no work item, so
  // the chain terminates immediately at the client default (F032). Terms
  // resolve profile first, then client.
  let explicitQuoteDate: string | undefined;
  if (quote.accepted_at) {
    const timeZone = await resolveEffectiveTimeZone(knexOrTrx, tenant);
    explicitQuoteDate = localDateForInstant(toTemporalInstant(quote.accepted_at), timeZone).toString();
  } else if (quote.quote_date) {
    explicitQuoteDate = toIsoString(quote.quote_date);
  }
  const { invoiceDate, billingTerms } = await resolveInvoiceDates(knexOrTrx, tenant, {
    invoiceDate: explicitQuoteDate,
    clientId: quote.client_id,
  });
  const quoteBillingProfileId = billingTerms!.billingProfileId;
  // A quote always estimates tax internally (quotes never reach the accounting
  // system), but the invoice it becomes must honour the client's effective tax
  // source like every other invoice path: the client decides, not the quote.
  // External clients start 'pending_external' with zero tax so the accounting
  // import fills it after export; internal clients keep the quote's tax so the
  // invoice matches the accepted quote line for line.
  const { taxSource: clientTaxSource } = await getEffectiveTaxSourceForClient(
    knexOrTrx,
    tenant,
    quote.client_id,
  );
  const taxIsExternal = clientTaxSource === 'external';
  const invoiceTaxSource = taxIsExternal ? 'pending_external' : 'internal';
  // A provider invoice keeps none of the quote's tax: the provider calculates it.
  const taxProviderStamp = await resolveTaxProviderStamp(knexOrTrx, tenant, quote.client_id, invoiceTaxSource);
  const providerLineTax = taxProviderStamp.tax_provider
    ? await providerQuoteLineTaxResolver(knexOrTrx, tenant, quoteItemsForInvoice)
    : null;
  const noLocalTax = taxIsExternal || providerLineTax !== null;
  await db.table('invoices').insert({
    ...taxProviderStamp,
    tenant,
    invoice_id: invoiceId,
    client_id: quote.client_id,
    po_number: quote.po_number ?? null,
    invoice_date: invoiceDate,
    ...invoiceTermSnapshot(billingTerms!),
    payment_method: billingTerms!.paymentMethod,
    billing_profile_id: billingTerms!.billingProfileId,
    subtotal: 0,
    tax: 0,
    total_amount: 0,
    currency_code: quote.currency_code,
    status: 'draft',
    invoice_number: invoiceNumber,
    credit_applied: 0,
    is_manual: true,
    tax_source: invoiceTaxSource,
  });

  const invoiceItemIdsByQuoteItemId = new Map<string, string>();

  /**
   * Converts a quote row into an invoice charge. Discount rows are always
   * written as FIXED allocated amounts (unit_price = -net, no discount_type /
   * discount_percentage) rather than carrying a percentage back to the invoice.
   * The quote already resolved the discount through allocation (capped,
   * stacked, or mixed cadence), so ordinary invoice recalculation must not
   * re-derive the amount from a percentage against an invoice target - that
   * would rewrite an allocated -$6.00 share into -$3.50. Editing semantics: a
   * converted percentage discount is a fixed-amount line on the invoice; users
   * adjust the amount directly.
   */
  const invoiceChargeRowFor = (
    source: IQuoteItem,
    netAmount: number,
    appliesToQuoteItemId: string | null = null,
  ): Record<string, unknown> => {
    const itemId = uuidv4();
    if (!source.is_discount) {
      invoiceItemIdsByQuoteItemId.set(source.quote_item_id, itemId);
    }

    const isDiscount = source.is_discount === true;
    // An external-tax invoice carries no tax of its own: the accounting system
    // computes it and the import writes it back after export.
    // The invoice matches the accepted quote line for line, so it carries the
    // quote's own tax. The one exception is a row the quote recorded as
    // unresolved: its stored 0 was never a tax, so the engine's figure replaces
    // it (the flag picks the amount here; it never decides whether to convert).
    const freshTax = !isDiscount && source.tax_unresolved === true
      ? freshRowTaxes.get(source.quote_item_id)
      : undefined;
    const taxAmount = isDiscount || noLocalTax
      ? 0
      : (freshTax ? freshTax.taxAmountIfIncluded : Number(source.tax_amount ?? 0));
    const unit = resolveUnitOfMeasure({ catalog: { code: source.unit_code, label: source.unit_of_measure }, fallback: 'C62' });

    return {
      tenant,
      item_id: itemId,
      invoice_id: invoiceId,
      service_id: source.service_id ?? null,
      service_item_kind: source.service_item_kind ?? null,
      service_sku: source.service_sku ?? null,
      service_name: source.service_name ?? null,
      unit_code: unit.code,
      unit_label: unit.label,
      description: source.description,
      quantity: isDiscount ? 1 : source.quantity,
      unit_price: isDiscount ? -Math.abs(netAmount) : source.unit_price,
      net_amount: netAmount,
      tax_amount: taxAmount,
      tax_region: source.tax_region ?? null,
      tax_rate: isDiscount || noLocalTax ? 0 : (freshTax ? freshTax.taxRate : (source.tax_rate ?? 0)),
      total_price: netAmount + taxAmount,
      is_manual: true,
      is_taxable: isDiscount ? false : (providerLineTax?.(source).is_taxable ?? source.is_taxable ?? true),
      ...(providerLineTax
        ? { tax_treatment: isDiscount ? 'non_taxable' : providerLineTax(source).tax_treatment }
        : {}),
      is_discount: isDiscount,
      discount_type: isDiscount ? null : (source.discount_type ?? null),
      discount_percentage: isDiscount ? null : (source.discount_percentage ?? null),
      applies_to_item_id: appliesToQuoteItemId,
      applies_to_service_id: source.applies_to_service_id ?? null,
      location_id: source.location_id ?? null,
      billing_profile_id: quoteBillingProfileId,
      billing_profile_source: 'client_default',
      created_by: quote.accepted_by ?? quote.updated_by ?? quote.created_by ?? null,
      updated_by: quote.accepted_by ?? quote.updated_by ?? quote.created_by ?? null,
      created_at: nowIso,
      updated_at: nowIso,
    };
  };

  const baseChargeRows = invoiceableBaseItems.map((item) => {
    const netAmount = Number(item.net_amount ?? (Number(item.quantity) * Number(item.unit_price)));
    return invoiceChargeRowFor(item, netAmount);
  });

  const resolveSingleAllocatedBaseId = (
    item: IQuoteItem,
    amount: number,
  ): string | null => {
    if (amount <= 0) return null;
    // Preserve the original item target when it is an invoiceable base row.
    if (
      item.applies_to_item_id
      && invoiceableBaseIds.has(item.applies_to_item_id)
    ) {
      return item.applies_to_item_id;
    }
    // Otherwise keep the mapping when the allocation lands on exactly one
    // invoiceable base row so downstream display can still point at it.
    const share = shares.get(item.quote_item_id);
    if (!share) return null;
    const targets = [...share.onetimeByBase.entries()]
      .filter(([baseItemId, value]) => value > 0 && invoiceableBaseIds.has(baseItemId));
    return targets.length === 1 ? (targets[0]?.[0] ?? null) : null;
  };

  const discountChargeRows = invoiceableDiscounts.map(({ item, amount }) =>
    invoiceChargeRowFor(item, -amount, resolveSingleAllocatedBaseId(item, amount)),
  );
  const invoiceChargeRows: Record<string, unknown>[] = [...baseChargeRows, ...discountChargeRows].map((row) => ({
    ...row,
    applies_to_item_id: row.applies_to_item_id
      ? (invoiceItemIdsByQuoteItemId.get(row.applies_to_item_id as string) ?? null)
      : null,
  }));

  await insertRowsUsingExistingColumns(knexOrTrx, tenant, 'invoice_charges', invoiceChargeRows);
  if (taxProviderStamp.tax_provider) {
    await markInvoiceTaxPending(knexOrTrx as Knex.Transaction, tenant, {
      invoiceId,
      provider: taxProviderStamp.tax_provider,
    });
    await calculateTaxAfterCommit(knexOrTrx as Knex.Transaction, tenant, invoiceId);
  }

  const invoiceSubtotal = invoiceChargeRows.reduce((sum, row) => sum + Number(row.net_amount), 0);
  const invoiceTax = invoiceChargeRows.reduce((sum, row) => sum + Number(row.tax_amount), 0);

  await db.table('invoices')
    .where({ invoice_id: invoiceId })
    .update({
      subtotal: Math.round(invoiceSubtotal),
      tax: Math.round(invoiceTax),
      total_amount: Math.round(invoiceSubtotal + invoiceTax),
    });

  const invoice = await db.table('invoices')
    .where({ invoice_id: invoiceId })
    .first();

  await db.table('quotes')
    .where({ quote_id: quote.quote_id })
    .update({
      converted_invoice_id: invoiceId,
      updated_by: performedBy ?? quote.updated_by ?? quote.created_by ?? null,
      updated_at: nowIso,
    });

  await QuoteActivity.create(knexOrTrx, tenant, {
    quote_id: quote.quote_id,
    activity_type: 'converted_to_invoice',
    description: `Quote converted to draft invoice ${invoiceNumber}`,
    performed_by: performedBy ?? null,
    metadata: {
      invoice_id: invoiceId,
      invoice_number: invoiceNumber,
      one_time_item_count: invoiceChargeRows.length,
    },
  });

  const refreshedQuote = await Quote.getById(knexOrTrx, tenant, quote.quote_id);

  return {
    quote: refreshedQuote as IQuote,
    invoice: {
      ...invoice,
      invoice_charges: invoiceChargeRows,
    } as IInvoice,
  };
}

async function convertQuoteToDraftContractAndInvoiceRecords(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
  performedBy?: string | null
): Promise<QuoteToBothConversionResult> {
  const quote = await Quote.getById(knexOrTrx, tenant, quoteId);

  if (!quote) {
    throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
  }

  if (quote.status !== 'accepted' && quote.status !== 'converted') {
    throw new Error('Only accepted quotes can be converted');
  }

  if (quote.converted_contract_id || quote.converted_invoice_id) {
    throw new Error('Quote has already started conversion and cannot be converted to both again');
  }

  const recurringItems = getSelectedRecurringItems(quote.quote_items ?? []);
  const oneTimeItems = getSelectedOneTimeItems(quote.quote_items ?? []);

  if (recurringItems.length === 0 || oneTimeItems.length === 0) {
    throw new Error('Quote must contain both recurring and one-time items to convert to both records');
  }

  // Checked before the contract is created so a refusal creates nothing.
  await resolveConversionTaxOrRefuse(knexOrTrx, tenant, quote);

  const contractResult = await convertQuoteToDraftContractRecords(knexOrTrx, tenant, quoteId, performedBy);
  const invoiceResult = await convertQuoteToDraftInvoiceRecords(knexOrTrx, tenant, quoteId, performedBy);
  const refreshedQuote = await Quote.getById(knexOrTrx, tenant, quoteId);

  return {
    quote: refreshedQuote as IQuote,
    contract: contractResult.contract,
    invoice: invoiceResult.invoice,
    clientContractId: contractResult.clientContractId,
  };
}

/** Create the destination records and complete one atomic quote conversion. */
export async function convertQuoteToDraftContract(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
  performedBy?: string | null,
): Promise<QuoteToContractConversionResult> {
  return withTransaction(knexOrTrx, async (trx) => {
    await tenantDb(trx, tenant).table('quotes').where({ quote_id: quoteId }).forUpdate().first();
    const result = await convertQuoteToDraftContractRecords(trx, tenant, quoteId, performedBy);
    const quote = await transitionQuoteStatus(trx, tenant, quoteId, 'converted', {
      reason: 'Quote converted to draft destination records',
      activity: { activity_type: 'converted', metadata: {} },
      actor: performedBy ? { actorType: 'USER', actorUserId: performedBy } : { actorType: 'SYSTEM' },
      patch: { converted_at: result.quote.converted_at ?? new Date().toISOString(), updated_by: performedBy ?? null },
    });
    return { ...result, quote: { ...result.quote, ...quote } };
  });
}

/** Create the destination records and complete one atomic quote conversion. */
export async function convertQuoteToDraftInvoice(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
  performedBy?: string | null,
): Promise<QuoteToInvoiceConversionResult> {
  return withTransaction(knexOrTrx, async (trx) => {
    await tenantDb(trx, tenant).table('quotes').where({ quote_id: quoteId }).forUpdate().first();
    const result = await convertQuoteToDraftInvoiceRecords(trx, tenant, quoteId, performedBy);
    const quote = await transitionQuoteStatus(trx, tenant, quoteId, 'converted', {
      reason: 'Quote converted to draft destination records',
      activity: { activity_type: 'converted', metadata: {} },
      actor: performedBy ? { actorType: 'USER', actorUserId: performedBy } : { actorType: 'SYSTEM' },
      patch: { converted_at: result.quote.converted_at ?? new Date().toISOString(), updated_by: performedBy ?? null },
    });
    return { ...result, quote: { ...result.quote, ...quote } };
  });
}

/** Create the destination records and complete one atomic quote conversion. */
export async function convertQuoteToDraftContractAndInvoice(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
  performedBy?: string | null,
): Promise<QuoteToBothConversionResult> {
  return withTransaction(knexOrTrx, async (trx) => {
    await tenantDb(trx, tenant).table('quotes').where({ quote_id: quoteId }).forUpdate().first();
    const result = await convertQuoteToDraftContractAndInvoiceRecords(trx, tenant, quoteId, performedBy);
    const quote = await transitionQuoteStatus(trx, tenant, quoteId, 'converted', {
      reason: 'Quote converted to draft destination records',
      activity: { activity_type: 'converted', metadata: {} },
      actor: performedBy ? { actorType: 'USER', actorUserId: performedBy } : { actorType: 'SYSTEM' },
      patch: { converted_at: result.quote.converted_at ?? new Date().toISOString(), updated_by: performedBy ?? null },
    });
    return { ...result, quote: { ...result.quote, ...quote } };
  });
}

/** Create the destination records and complete one atomic quote conversion. */
export async function convertQuoteToDraftSalesOrder(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
  performedBy?: string | null,
): Promise<QuoteToSalesOrderConversionResult> {
  return withTransaction(knexOrTrx, async (trx) => {
    await tenantDb(trx, tenant).table('quotes').where({ quote_id: quoteId }).forUpdate().first();
    const result = await convertQuoteToDraftSalesOrderRecords(trx, tenant, quoteId, performedBy);
    const quote = await transitionQuoteStatus(trx, tenant, quoteId, 'converted', {
      reason: 'Quote converted to draft destination records',
      activity: { activity_type: 'converted', metadata: {} },
      actor: performedBy ? { actorType: 'USER', actorUserId: performedBy } : { actorType: 'SYSTEM' },
      patch: { converted_at: result.quote.converted_at ?? new Date().toISOString(), updated_by: performedBy ?? null },
      details: { salesOrderId: result.salesOrder.so_id },
    });
    return { ...result, quote: { ...result.quote, ...quote } };
  });
}
