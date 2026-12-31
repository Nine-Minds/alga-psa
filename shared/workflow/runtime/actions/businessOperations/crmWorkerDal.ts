import { invoiceTermSnapshot } from '../../../../billingClients/invoiceTermSnapshot';
import { resolveInvoiceBillingTerms } from '../../../../billingClients/invoiceBillingTerms';
import { assertQuoteLifecycleTransition, recordQuoteLifecycleTransition, transitionQuoteStatus, type QuoteLifecycleOptions } from '../../../../lib/quotes/quoteLifecycleEvents';
import { withQuoteLineImage, type QuoteLineImage, type QuoteLineImageSource } from '../../../../lib/quotes/quoteLineImages';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import type {
  IContract,
  IInvoice,
  IQuote,
  IQuoteItem,
  IQuoteActivity,
  QuoteConversionPreview,
  QuoteConversionPreviewDiscount,
  QuoteConversionPreviewItem,
  QuoteStatus,
  TaggedEntityType,
} from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { withTransaction } from '@alga-psa/db';
import {
  allocatedOneTimeAmountFor,
  getSelectedOneTimeItems,
  getSelectedRecurringItems,
  insertContractLineDiscounts,
  planContractLineDiscounts,
  resolveQuoteDiscountConversionShares,
  summarizeContractSide,
} from '../../../../billingClients/quoteConversionDiscounts';
import {
  assertRecurringItemsConvertible,
  insertQuoteContractLines,
  insertRowsUsingExistingColumns,
  resolveQuoteContractStartDate,
} from '../../../../billingClients/quoteToContractLines';
import {
  MATERIAL_CLAIM_REASON,
  quoteItemIdsAddedAsMaterials,
  selectedOneTimeItemsNotMaterials,
} from '../../../../billingClients/quoteMaterialClaims';
import { allocateIncludedQuoteDiscounts } from '../../../../billingClients/quoteDiscountAllocation';
import { deriveServiceTaxTreatment } from '../../../../billingClients/serviceTaxTreatment';
import { getEffectiveTaxSourceForClient } from '../../../../billingClients/taxSettings';
import { markInvoiceTaxPending, providerQuoteLineTaxResolver } from '../../../../billingClients/taxProvider/invoiceTaxPending';
import { calculateWorkflowInvoiceTaxAfterCommit } from '../../registries/workflowInvoiceTaxRegistry';
import { resolveTaxProviderStamp } from '../../../../billingClients/taxProvider/resolveEffectiveTaxProvider';
import { calculateTaxForAmount } from '../../../../billingClients/taxEngine';
import { toQuoteTaxDate } from '../../../../billingClients/quoteTaxResolution';
import { resolveQuoteConversionTax, type QuoteConversionTax } from '../../../../billingClients/quoteRowTax';
import { resolveConvertedRecurringLineCadence } from '../../../../billingClients/convertedRecurringLineCadence';
import { getClientLineBillingCycle } from '../../../../billingClients/clientCadenceLineFrequency';
import { prepareQuoteTermsForDb } from '../../../../lib/quoteTerms';
import { SharedNumberingService } from '../../../../services/numberingService';

export const quoteStatusSchema = z.enum([
  'draft',
  'pending_approval',
  'approved',
  'sent',
  'accepted',
  'rejected',
  'expired',
  'converted',
  'cancelled',
  'superseded',
  'archived',
]);

const quoteItemBillingMethodSchema = z.enum(['fixed', 'hourly', 'usage']);
const quoteDiscountTypeSchema = z.enum(['percentage', 'fixed']);

function tenantScopedTable(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  table: string
): Knex.QueryBuilder {
  return tenantDb(knexOrTrx, tenant).table(table);
}

const createQuoteBaseSchema = z.object({
  client_id: z.string().guid().optional().nullable(),
  contact_id: z.string().guid().optional().nullable(),
  title: z.string().trim().min(1),
  description: z.string().trim().optional().nullable(),
  quote_date: z.coerce.date(),
  valid_until: z.coerce.date(),
  po_number: z.string().trim().max(255).optional().nullable(),
  opportunity_id: z.string().guid().optional().nullable(),
  internal_notes: z.string().optional().nullable(),
  client_notes: z.string().optional().nullable(),
  terms_and_conditions: z.string().optional().nullable(),
  currency_code: z.string().trim().length(3).default('USD'),
  tax_source: z.enum(['internal', 'external', 'pending_external']).default('internal'),
  is_template: z.boolean().default(false),
  created_by: z.string().guid().optional().nullable(),
});

export const createQuoteSchema = createQuoteBaseSchema.superRefine((value, ctx) => {
  if (!value.is_template && !value.client_id) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'client_id is required for non-template quotes',
      path: ['client_id'],
    });
  }

  if (value.valid_until < value.quote_date) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'valid_until must be on or after quote_date',
      path: ['valid_until'],
    });
  }
});

const createQuoteItemBaseSchema = z.object({
  quote_id: z.string().guid(),
  service_id: z.string().guid().optional().nullable(),
  description: z.string().trim().min(1),
  quantity: z.number().int().positive(),
  unit_price: z.number().int().min(0).optional(),
  unit_of_measure: z.string().trim().optional().nullable(),
  display_order: z.number().int().min(0).optional(),
  phase: z.string().trim().optional().nullable(),
  is_optional: z.boolean().default(false),
  is_selected: z.boolean().default(true),
  is_recurring: z.boolean().default(false),
  billing_frequency: z.string().trim().optional().nullable(),
  billing_method: quoteItemBillingMethodSchema.optional().nullable(),
  is_discount: z.boolean().default(false),
  discount_type: quoteDiscountTypeSchema.optional().nullable(),
  discount_percentage: z.number().int().min(0).max(100).optional().nullable(),
  applies_to_item_id: z.string().guid().optional().nullable(),
  applies_to_service_id: z.string().guid().optional().nullable(),
  // Left optional so "not sent" stays distinguishable from an explicit `true`:
  // an omitted value is derived from the service's tax configuration.
  is_taxable: z.boolean().optional(),
  tax_region: z.string().trim().optional().nullable(),
  // `quote_items.tax_rate` is numeric: a fractional rate like 6.875 is
  // valid and must not be rejected.
  tax_rate: z.number().min(0).optional().nullable(),
  location_id: z.string().guid().optional().nullable(),
  cost: z.number().int().min(0).optional().nullable(),
  cost_currency: z.string().trim().length(3).optional().nullable(),
  created_by: z.string().guid().optional().nullable(),
});

export const createQuoteItemSchema = createQuoteItemBaseSchema.superRefine((value, ctx) => {
  if (value.is_recurring && !value.billing_frequency) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'billing_frequency is required for recurring items',
      path: ['billing_frequency'],
    });
  }

  if (value.is_discount && !value.discount_type) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'discount_type is required for discount items',
      path: ['discount_type'],
    });
  }

  if (value.discount_type === 'percentage' && (value.discount_percentage === undefined || value.discount_percentage === null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'discount_percentage is required for percentage discounts',
      path: ['discount_percentage'],
    });
  }
});



function toNumber(value: unknown): number {
  return Number(value ?? 0);
}

function isQuoteItemIncluded(item: { is_optional?: boolean | null; is_selected?: boolean | null }): boolean {
  if (!item.is_optional) return true;
  return item.is_selected === true;
}

function calculateDiscountAmount(
  item: { quantity?: number | string | null; unit_price?: number | string | null; discount_type?: string | null; discount_percentage?: number | string | null },
  baseAmount: number
): number {
  if (item.discount_type === 'percentage') {
    return Math.round(baseAmount * (toNumber(item.discount_percentage) / 100));
  }

  return Math.abs(toNumber(item.quantity || 1) * toNumber(item.unit_price));
}

async function recalculateQuoteFinancials(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string
): Promise<void> {
  const quote = await tenantScopedTable(knexOrTrx, tenant, 'quotes')
    .where('quote_id', quoteId)
    .first() as (Record<string, unknown> & { quote_id: string; client_id?: string | null; quote_date?: string | null; currency_code?: string | null; tax_source?: 'internal' | 'external' | 'pending_external' | null }) | undefined;

  if (!quote) {
    return;
  }

  const items = await tenantScopedTable(knexOrTrx, tenant, 'quote_items')
    .where('quote_id', quoteId)
    .orderBy('display_order', 'asc')
    .orderBy('created_at', 'asc') as Array<Record<string, unknown> & {
      quote_item_id: string;
      service_id?: string | null;
      quantity: number | string;
      unit_price: number | string;
      is_discount?: boolean | null;
      discount_type?: 'percentage' | 'fixed' | null;
      discount_percentage?: number | string | null;
      applies_to_item_id?: string | null;
      applies_to_service_id?: string | null;
      is_optional?: boolean | null;
      is_selected?: boolean | null;
      is_taxable?: boolean | null;
      tax_region?: string | null;
      tax_rate?: number | string | null;
      location_id?: string | null;
    }>;

  const client = quote.client_id
    ? await tenantScopedTable(knexOrTrx, tenant, 'clients')
        .where('client_id', quote.client_id)
        .select('region_code')
        .first()
    : null;

  const distinctLocationIds = Array.from(
    new Set(
      items
        .map((item) => item.location_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    )
  );
  const locationRegionMap = new Map<string, string | null>();
  if (distinctLocationIds.length > 0) {
    const locationRows = await tenantScopedTable(knexOrTrx, tenant, 'client_locations')
      .whereIn('location_id', distinctLocationIds)
      .select('location_id', 'region_code');
    for (const row of locationRows) {
      locationRegionMap.set(row.location_id as string, (row.region_code as string | null | undefined) ?? null);
    }
  }

  const quoteDate = toQuoteTaxDate(quote.quote_date);
  const currencyCode = quote.currency_code ?? 'USD';
  const taxSource = quote.tax_source ?? 'internal';
  const includedBaseItems = items.filter((item) => !item.is_discount && isQuoteItemIncluded(item));
  const baseSubtotal = includedBaseItems.reduce((sum, item) => sum + (toNumber(item.quantity) * toNumber(item.unit_price)), 0);
  const baseItemTotals = new Map(includedBaseItems.map((item) => [item.quote_item_id, toNumber(item.quantity) * toNumber(item.unit_price)]));
  const baseServiceTotals = new Map<string, number>();

  for (const item of includedBaseItems) {
    if (!item.service_id) {
      continue;
    }

    baseServiceTotals.set(
      item.service_id,
      (baseServiceTotals.get(item.service_id) ?? 0) + (toNumber(item.quantity) * toNumber(item.unit_price))
    );
  }

  // LEVERAGE: pattern quote-recalc-dup — tax now comes from the shared engine (billingClients/taxEngine), so only the surrounding recalculation is still duplicated: this mirrors recalculateQuoteFinancials in packages/billing (discount allocation before tax, row totals, quote totals persistence).
  // Discount reduction each base row absorbs (same allocation as
  // recalculateQuoteFinancials); tax is computed on the discounted base.
  const shareByBaseId = new Map<string, number>();
  for (const result of allocateIncludedQuoteDiscounts(items as any[], (item: any) => item.quote_item_id).discounts) {
    for (const line of result.allocations) {
      shareByBaseId.set(line.baseItemId, (shareByBaseId.get(line.baseItemId) ?? 0) + line.amount);
    }
  }

  let subtotal = 0;
  let discountTotal = 0;
  let tax = 0;

  for (const item of items) {
    const totalPrice = toNumber(item.quantity) * toNumber(item.unit_price);
    const isIncludedInTotals = isQuoteItemIncluded(item);
    const isDiscount = item.is_discount === true;
    const locationRegionCode = item.location_id ? (locationRegionMap.get(item.location_id) ?? null) : null;
    const taxRegion = item.tax_region ?? locationRegionCode ?? client?.region_code ?? null;

    const scopedBaseAmount = item.applies_to_item_id
      ? (baseItemTotals.get(item.applies_to_item_id) ?? 0)
      : item.applies_to_service_id
        ? (baseServiceTotals.get(item.applies_to_service_id) ?? 0)
        : baseSubtotal;
    const resolvedTotalPrice = isDiscount ? calculateDiscountAmount(item, scopedBaseAmount) : totalPrice;

    const netAmount = isIncludedInTotals ? resolvedTotalPrice : 0;
    let taxAmount = 0;
    let taxRate = isIncludedInTotals ? toNumber(item.tax_rate) : 0;
    let taxUnresolved = false;

    if (isDiscount) {
      discountTotal += isIncludedInTotals ? resolvedTotalPrice : 0;
    } else {
      subtotal += isIncludedInTotals ? resolvedTotalPrice : 0;

      if (isIncludedInTotals && quote.client_id && taxSource === 'internal') {
        const taxResult = await calculateTaxForAmount(knexOrTrx, tenant, {
          clientId: quote.client_id,
          netAmount: Math.max(0, netAmount - (shareByBaseId.get(item.quote_item_id) ?? 0)),
          date: quoteDate,
          regionCode: taxRegion ?? undefined,
          isTaxable: item.is_taxable !== false,
          currencyCode,
        });

        if (taxResult.resolved) {
          taxAmount = taxResult.taxAmount;
          // Store the exact percentage: rounding 6.875 to 7 displayed a rate the
          // line was never charged at. `quote_items.tax_rate` is numeric.
          taxRate = Number(taxResult.taxRate ?? 0);
        } else {
          // No active rate for the region: store 0 and flag the row.
          taxAmount = 0;
          taxRate = 0;
          taxUnresolved = true;
        }
      } else if (taxSource !== 'internal') {
        taxAmount = 0;
        taxRate = 0;
      }

      tax += taxAmount;
    }

    await tenantScopedTable(knexOrTrx, tenant, 'quote_items')
      .where('quote_item_id', item.quote_item_id)
      .update({
        total_price: resolvedTotalPrice,
        net_amount: netAmount,
        tax_amount: taxAmount,
        tax_region: taxRegion,
        tax_rate: taxRate,
        tax_unresolved: taxUnresolved,
        updated_at: knexOrTrx.fn.now(),
      });
  }

  await tenantScopedTable(knexOrTrx, tenant, 'quotes')
    .where('quote_id', quoteId)
    .update({
      subtotal,
      discount_total: discountTotal,
      tax,
      total_amount: subtotal - discountTotal + tax,
      updated_at: knexOrTrx.fn.now(),
    });
}

/**
 * Refuse to bill a quote whose included one-time row has no tax rate, from a
 * fresh engine resolution (never the persisted `tax_unresolved` flag). Read-only.
 * The error carries the `NO_TAX_RATE` code and the same message invoice
 * generation gives for a region with no rate.
 */
async function resolveQuoteConversionTaxOrRefuse(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quote: IQuote
): Promise<QuoteConversionTax> {
  const resolved = await resolveQuoteConversionTax(
    knexOrTrx,
    tenant,
    quote as Parameters<typeof resolveQuoteConversionTax>[2],
    (quote.quote_items ?? []) as unknown as Parameters<typeof resolveQuoteConversionTax>[3],
  );
  if (resolved.blocker) {
    if (resolved.blocker.reason === 'invalid_default_rate') {
      throw Object.assign(new Error(resolved.blocker.message), {
        code: 'INVALID_DEFAULT_TAX_RATE',
        params: { date: resolved.blocker.date },
      });
    }
    throw Object.assign(new Error(resolved.blocker.message), {
      code: 'NO_TAX_RATE',
      params: { region: resolved.blocker.region, date: resolved.blocker.date },
    });
  }
  return resolved;
}

function normalizeQuoteItem(row: Record<string, unknown>): IQuoteItem {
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

/** Empty or whitespace-only catalog text snapshots as `null`. */
function normalizeCatalogDescription(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// LEVERAGE: friction quote-item-dal-dup — second instance (alga-2026-0002804):
// the explicit-write rule below mirrors resolveCatalogDescriptionWrite in
// packages/billing/src/lib/quoteItemCatalogDescription.ts, ported by hand again
// because shared/ cannot import from packages/billing. Keep the two identical.
function resolveCatalogDescriptionWrite(
  callerValue: unknown,
  catalogText: unknown
): { catalog_description: string | null; catalog_description_edited: boolean } {
  const written = normalizeCatalogDescription(callerValue);
  return {
    catalog_description: written,
    catalog_description_edited: written !== normalizeCatalogDescription(catalogText),
  };
}

async function getNextQuoteItemDisplayOrder(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string
): Promise<number> {
  const result = await tenantScopedTable(knexOrTrx, tenant, 'quote_items')
    .where('quote_id', quoteId)
    .max<{ max?: number | string }>('display_order as max')
    .first();

  return Number(result?.max ?? -1) + 1;
}

function ensureIntegerField(value: unknown, fieldName: string): void {
  if (value !== undefined && value !== null && !Number.isInteger(Number(value))) {
    throw new Error(`${fieldName} must be an integer`);
  }
}

function getTodayStartUTC(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function isExpiredOnAccess(quote: Pick<IQuote, 'status' | 'valid_until'>): boolean {
  if (quote.status !== 'sent' || !quote.valid_until) {
    return false;
  }

  return new Date(quote.valid_until) < getTodayStartUTC();
}

// LEVERAGE: pattern quote-expire-on-read — billing and worker duplicate the same transition.
async function expireQuoteIfNeeded(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quote: IQuote | null
): Promise<IQuote | null> {
  if (!quote || !isExpiredOnAccess(quote)) {
    return quote;
  }

  const candidate = quote;
  return withTransaction(knexOrTrx, async (trx) => {
    const [expiredQuote] = await tenantScopedTable(trx, tenant, 'quotes')
      .where({ quote_id: candidate.quote_id, status: 'sent' }).where('valid_until', '<', getTodayStartUTC().toISOString())
      .update({
        status: 'expired',
        expired_at: trx.fn.now(),
        updated_at: trx.fn.now(),
      })
      .returning('*');

    if (!expiredQuote) {
      return (await tenantScopedTable(trx, tenant, 'quotes').where({ quote_id: candidate.quote_id }).first() as IQuote | undefined) ?? null;
    }

    const activity = await QuoteActivity.create(trx, tenant, {
      quote_id: candidate.quote_id,
      activity_type: 'expired',
      description: 'Quote automatically expired on access',
      performed_by: null,
      metadata: { previous_status: candidate.status },
    });

    await recordQuoteLifecycleTransition(trx, tenant, candidate, expiredQuote as IQuote, activity, { actor: { actorType: 'SYSTEM' } });
    return expiredQuote as IQuote;
  });
}

async function mapQuoteRecord(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quote: IQuote | null
): Promise<IQuote | null> {
  const resolvedQuote = await expireQuoteIfNeeded(knexOrTrx, tenant, quote);
  if (!resolvedQuote) {
    return null;
  }

  resolvedQuote.quote_items = await QuoteItem.listByQuoteId(knexOrTrx, tenant, resolvedQuote.quote_id);
  resolvedQuote.quote_activities = await QuoteActivity.listByQuoteId(knexOrTrx, tenant, resolvedQuote.quote_id);
  return resolvedQuote;
}

export const QuoteActivity = {
  async create(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    activity: Omit<IQuoteActivity, 'activity_id' | 'tenant' | 'created_at'>
  ): Promise<IQuoteActivity> {
    if (!tenant) {
      throw new Error('Tenant context is required for creating quote activity');
    }

    const [createdActivity] = await tenantScopedTable(knexOrTrx, tenant, 'quote_activities')
      .insert({ tenant, ...activity, metadata: activity.metadata ?? {} })
      .returning('*');

    return createdActivity as IQuoteActivity;
  },

  async listByQuoteId(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quoteId: string
  ): Promise<IQuoteActivity[]> {
    if (!tenant) {
      throw new Error('Tenant context is required for listing quote activities');
    }

    return tenantScopedTable(knexOrTrx, tenant, 'quote_activities')
      .where({ quote_id: quoteId })
      .orderBy('created_at', 'asc') as Promise<IQuoteActivity[]>;
  },
};

/**
 * Internal-only channel for the catalog-description snapshot. Only trusted,
 * server-internal copy flows (create-from-template) supply this so the stored
 * snapshot survives the copy verbatim — including `null` for lines whose catalog
 * entry was deleted (service_id SET NULL). Caller-facing payloads never carry a
 * snapshot: fresh catalog-backed lines capture it from the tenant-scoped catalog
 * row, and custom/discount lines store `null`.
 */
export type QuoteItemCreateOptions = {
  catalogDescriptionSnapshot?: string | null;
  /** Carries the divergence flag with the snapshot; wins over any payload value. */
  catalogDescriptionEdited?: boolean;
  /** The picture of the source line. Without it a product line takes the product's current picture. */
  imageSnapshot?: QuoteLineImage;
};

// LEVERAGE: friction quote-item-dal-dup — this QuoteItem DAL duplicates
// packages/billing/src/models/quoteItem.ts (create/normalize/snapshot policy).
// The billing-model catalog_description snapshot fix had to be re-ported here by
// hand; the two copies must be kept behaviorally identical. A shared quote-item
// persistence layer would remove this divergence class.
export const QuoteItem = {
  async listByQuoteId(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quoteId: string
  ): Promise<IQuoteItem[]> {
    if (!tenant) {
      throw new Error('Tenant context is required for listing quote items');
    }

    const items = await tenantScopedTable(knexOrTrx, tenant, 'quote_items')
      .where({ quote_id: quoteId })
      .orderBy('display_order', 'asc')
      .orderBy('created_at', 'asc') as Record<string, unknown>[];

    return items.map((item) => normalizeQuoteItem(item));
  },

  async create(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    item: Omit<IQuoteItem, 'quote_item_id' | 'tenant' | 'total_price' | 'net_amount' | 'tax_amount' | 'display_order' | 'catalog_description_edited' | 'created_at' | 'updated_at'> & Partial<Pick<IQuoteItem, 'display_order'>>,
    options: QuoteItemCreateOptions = {}
  ): Promise<IQuoteItem> {
    if (!tenant) {
      throw new Error('Tenant context is required for creating quote item');
    }

    ensureIntegerField(item.quantity, 'Quantity');
    ensureIntegerField(item.unit_price, 'Unit price');

    // `catalog_description` is an explicit write only on a catalog-backed line
    // (handled below). The divergence flag is never read from the payload.
    let resolvedItem = { ...item } as Record<string, unknown> & { service_id?: string | null; quote_id: string; display_order?: number; unit_price?: number | null; quantity?: number | null; description?: string | null; service_item_kind?: string | null; cost?: number | null; cost_currency?: string | null; is_taxable?: boolean; tax_region?: string | null };
    const callerCatalogDescription = (item as { catalog_description?: string | null }).catalog_description;
    const callerSuppliedCatalogDescription = callerCatalogDescription !== undefined;
    delete (resolvedItem as { catalog_description?: string | null }).catalog_description;
    delete (resolvedItem as { catalog_description_edited?: boolean }).catalog_description_edited;
    delete resolvedItem.image_document_id;
    delete resolvedItem.image_file_id;
    delete resolvedItem.image_hidden;
    let imageSource: QuoteLineImageSource | null = options.imageSnapshot ? { copyOf: options.imageSnapshot } : null;

    const snapshotFromOptions =
      options.catalogDescriptionSnapshot !== undefined
        ? normalizeCatalogDescription(options.catalogDescriptionSnapshot)
        : undefined;

    if (item.service_id) {
      const service = await tenantScopedTable(knexOrTrx, tenant, 'service_catalog')
        .where({ service_id: item.service_id })
        .select(
          'service_name',
          'description',
          'sku',
          'default_rate',
          'unit_of_measure',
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

      let resolvedUnitPrice = resolvedItem.unit_price;
      if (resolvedUnitPrice == null) {
        const quote = await tenantScopedTable(knexOrTrx, tenant, 'quotes')
          .where({ quote_id: item.quote_id })
          .select('currency_code')
          .first();
        const currencyCode = quote?.currency_code ?? 'USD';

        const priceRow = await tenantScopedTable(knexOrTrx, tenant, 'service_prices')
          .where({ service_id: item.service_id, currency_code: currencyCode })
          .select('rate')
          .first();

        if (!priceRow && service.default_rate == null) {
          // No catalog price at all (never a price of 0): same refusal as the billing QuoteItem model.
          throw new Error('Set an explicit price in the quote currency when no applicable catalog rate exists. Enter 0 if zero is intentional.');
        }
        resolvedUnitPrice = Number(priceRow ? priceRow.rate : service.default_rate);
      }

      const resolvedItemKind = resolvedItem.service_item_kind ?? service.item_kind ?? 'service';
      if (!imageSource && service.item_kind === 'product') imageSource = { productId: item.service_id };

      // Catalog-description policy (same rules as the billing model): the
      // internal copy channel keeps text and flag verbatim and wins; otherwise
      // an explicit payload value is resolved against the catalog text and the
      // flag derived; otherwise the catalog text is captured, not edited.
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
        ? await deriveServiceTaxTreatment(knexOrTrx, tenant, service.tax_rate_id)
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
        cost: resolvedItemKind === 'product' && service.cost != null ? Number(service.cost) : resolvedItem.cost ?? null,
        cost_currency: resolvedItemKind === 'product' && service.cost_currency ? service.cost_currency : resolvedItem.cost_currency ?? null,
      };
    } else {
      // Custom and discount lines have no catalog identity, so there is no
      // snapshot to capture. When a trusted copy flow passes a verbatim snapshot
      // (a copy of a line whose catalog entry was deleted and whose FK was SET
      // NULL), keep it so create-from-template preserves historical output;
      // otherwise store null.
      resolvedItem = {
        ...resolvedItem,
        catalog_description: snapshotFromOptions !== undefined ? snapshotFromOptions : null,
        catalog_description_edited: snapshotFromOptions !== undefined
          ? (options.catalogDescriptionEdited ?? false)
          : false,
      };
    }

    // Always explicit on insert: the column default (true) must never be the
    // thing that decides a line's tax treatment.
    resolvedItem.is_taxable = resolvedItem.is_taxable ?? true;

    const quantity = Number(resolvedItem.quantity ?? 1);
    const unitPrice = Number(resolvedItem.unit_price ?? 0);
    const totalPrice = quantity * unitPrice;
    const displayOrder = resolvedItem.display_order ?? await getNextQuoteItemDisplayOrder(knexOrTrx, tenant, item.quote_id);

    const [createdItem] = await withQuoteLineImage(knexOrTrx, tenant, imageSource, async (conn, image) =>
      tenantScopedTable(conn, tenant, 'quote_items')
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

    await recalculateQuoteFinancials(knexOrTrx, tenant, item.quote_id);

    const refreshedItem = await tenantScopedTable(knexOrTrx, tenant, 'quote_items')
      .where({ quote_item_id: createdItem.quote_item_id })
      .first();

    return normalizeQuoteItem(refreshedItem ?? createdItem);
  },
};

export const Quote = {
  async getById(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quoteId: string
  ): Promise<IQuote | null> {
    if (!tenant) {
      throw new Error('Tenant context is required for getting quote');
    }

    const quote = await tenantScopedTable(knexOrTrx, tenant, 'quotes')
      .where({ quote_id: quoteId })
      .first();

    return mapQuoteRecord(knexOrTrx, tenant, (quote ?? null) as IQuote | null);
  },

  async create(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quote: Omit<IQuote, 'quote_id' | 'tenant' | 'quote_number' | 'quote_items' | 'quote_activities' | 'created_at' | 'updated_at' | 'status' | 'version'> & Partial<Pick<IQuote, 'status' | 'version'>>
  ): Promise<IQuote> {
    if (!tenant) {
      throw new Error('Tenant context is required for creating quote');
    }

    const quoteNumber = quote.is_template
      ? null
      : await SharedNumberingService.getNextNumber('QUOTE', { knex: knexOrTrx, tenant });

    const [createdQuote] = await tenantScopedTable(knexOrTrx, tenant, 'quotes')
      .insert({
        tenant,
        ...prepareQuoteTermsForDb(quote as Record<string, unknown>),
        quote_number: quoteNumber,
        status: quote.is_template ? null : (quote.status ?? 'draft'),
        version: quote.version ?? 1,
      })
      .returning('*');

    await QuoteActivity.create(knexOrTrx, tenant, {
      quote_id: createdQuote.quote_id,
      activity_type: 'created',
      description: quote.is_template ? 'Quote template created' : 'Quote created',
      performed_by: createdQuote.created_by ?? null,
      metadata: { is_template: createdQuote.is_template },
    });

    return createdQuote as IQuote;
  },

  // LEVERAGE: pattern quote-update-dal — billing and worker share transition semantics but duplicate record persistence and recalculation.
  async update(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quoteId: string,
    updateData: Partial<IQuote>,
    options: QuoteLifecycleOptions = {}
  ): Promise<IQuote> {
    if (!tenant) throw new Error('Tenant context is required for updating quote');
    return withTransaction(knexOrTrx, async (trx) => {
      const existingQuote = await tenantScopedTable(trx, tenant, 'quotes').where({ quote_id: quoteId }).forUpdate().first();
      if (!existingQuote) throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
      if (updateData.status) assertQuoteLifecycleTransition(existingQuote as IQuote, updateData.status, options);
      const [updatedQuote] = await tenantScopedTable(trx, tenant, 'quotes').where({ quote_id: quoteId })
        .update({ ...prepareQuoteTermsForDb(updateData as Record<string, unknown>), updated_at: trx.fn.now() }).returning('*');
      const changed = updateData.status && updateData.status !== existingQuote.status;
      const activity = await QuoteActivity.create(trx, tenant, {
        quote_id: quoteId, activity_type: changed ? 'status_changed' : 'updated',
        description: changed ? `Quote status changed from ${existingQuote.status} to ${updateData.status}` : 'Quote updated',
        performed_by: updateData.updated_by ?? null,
        metadata: changed ? { previous_status: existingQuote.status, next_status: updateData.status } : {},
      });
      if (!updatedQuote.is_template) await recalculateQuoteFinancials(trx, tenant, quoteId);
      const finalQuote = (await tenantScopedTable(trx, tenant, 'quotes').where({ quote_id: quoteId }).first() ?? updatedQuote) as IQuote;
      await recordQuoteLifecycleTransition(trx, tenant, existingQuote as IQuote, finalQuote, activity, options);
      return finalQuote;
    });
  },
};

export interface QuoteApprovalWorkflowSettings {
  approvalRequired: boolean;
}

function normalizeSettings(rawSettings: unknown): Record<string, any> {
  if (!rawSettings) {
    return {};
  }

  if (typeof rawSettings === 'string') {
    try {
      return JSON.parse(rawSettings);
    } catch {
      return {};
    }
  }

  if (typeof rawSettings === 'object') {
    return rawSettings as Record<string, any>;
  }

  return {};
}

export async function getQuoteApprovalWorkflowSettings(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string
): Promise<QuoteApprovalWorkflowSettings> {
  const row = await tenantScopedTable(knexOrTrx, tenant, 'tenant_settings')
    .select('settings')
    .first<{ settings?: unknown }>();

  const settings = normalizeSettings(row?.settings);
  return {
    approvalRequired: settings.billing?.quotes?.approvalRequired === true,
  };
}

export interface QuoteToContractConversionResult {
  quote: IQuote;
  contract: IContract;
  clientContractId?: string;
}

export interface QuoteToInvoiceConversionResult {
  quote: IQuote;
  invoice: IInvoice;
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

  const rows = await tenantScopedTable(knexOrTrx, tenant, 'client_locations')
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

export async function buildQuoteConversionPreview(
  quote: IQuote,
  knexOrTrx?: Knex | Knex.Transaction,
  tenant?: string
): Promise<QuoteConversionPreview> {
  const quoteItems = quote.quote_items ?? [];
  const recurringItems = getSelectedRecurringItems(quoteItems);
  const materialItemIds = knexOrTrx && (tenant ?? quote.tenant)
    ? await quoteItemIdsAddedAsMaterials(knexOrTrx, (tenant ?? quote.tenant) as string, quoteItems.map((item) => item.quote_item_id))
    : new Set<string>();
  const oneTimeItems = selectedOneTimeItemsNotMaterials(quoteItems, materialItemIds);
  const recurringIds = new Set(recurringItems.map((item) => item.quote_item_id));
  const oneTimeIds = new Set(oneTimeItems.map((item) => item.quote_item_id));
  const shares = resolveQuoteDiscountConversionShares(quoteItems);
  const oneTimeBaseIds = new Set(
    oneTimeItems.filter((item) => !item.is_discount).map((item) => item.quote_item_id),
  );
  const plannedDiscounts = planContractLineDiscounts(quoteItems);
  const carriedDiscountIds = new Set(plannedDiscounts.map((entry) => entry.quoteDiscountItemId));
  const recurringById = new Map(recurringItems.map((item) => [item.quote_item_id, item] as const));
  const contractDiscounts: QuoteConversionPreviewDiscount[] = plannedDiscounts.map((entry) => ({
    quote_item_id: entry.quoteDiscountItemId,
    line_quote_item_id: entry.baseQuoteItemId,
    description: quoteItems.find((item) => item.quote_item_id === entry.quoteDiscountItemId)?.description ?? entry.discountName,
    line_description: recurringById.get(entry.baseQuoteItemId)?.description ?? '',
    discount_type: entry.discountType,
    percentage: entry.percentage,
    amount: entry.reductionCents,
    billing_frequency: entry.billingFrequency,
  }));
  const contractSide = summarizeContractSide(quoteItems, plannedDiscounts);

  const resolvedTenant = tenant ?? quote.tenant;
  const locationNameMap = await resolveLocationNames(knexOrTrx, resolvedTenant, quoteItems);
  const lookupName = (item: IQuoteItem): string | null => (
    item.location_id ? (locationNameMap.get(item.location_id) ?? null) : null
  );

  const contractItems: QuoteConversionPreviewItem[] = [];
  const invoiceItems: QuoteConversionPreviewItem[] = [];
  const excludedItems: QuoteConversionPreviewItem[] = [];

  for (const item of quoteItems) {
    if (recurringIds.has(item.quote_item_id)) {
      contractItems.push(toPreviewItem(item, 'contract', null, lookupName(item)));
      continue;
    }

    if (oneTimeIds.has(item.quote_item_id)) {
      const row = toPreviewItem(item, 'invoice', null, lookupName(item));
      if (item.is_discount) {
        // Only the one-time share of a discount reaches the invoice.
        const amount = allocatedOneTimeAmountFor(shares, item.quote_item_id, oneTimeBaseIds);
        invoiceItems.push({ ...row, quantity: 1, unit_price: -amount, total_price: -amount });
      } else {
        invoiceItems.push(row);
      }
      continue;
    }

    if (item.is_discount && carriedDiscountIds.has(item.quote_item_id)) {
      // Carried onto the contract lines; listed in `contract_discounts`.
      continue;
    }

    let reason = 'Item is not eligible for conversion';
    if (materialItemIds.has(item.quote_item_id)) {
      reason = MATERIAL_CLAIM_REASON;
    } else if (item.is_optional && item.is_selected !== true) {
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

  const availableActions: Array<'contract' | 'invoice' | 'both'> = [];
  if (contractItems.length > 0) {
    availableActions.push('contract');
  }
  if (invoiceItems.length > 0) {
    availableActions.push('invoice');
  }
  if (contractItems.length > 0 && invoiceItems.length > 0) {
    availableActions.push('both');
  }

  return {
    quote_id: quote.quote_id,
    available_actions: availableActions,
    contract_items: contractItems,
    contract_discounts: contractDiscounts,
    contract_monthly_before_discounts: contractSide.monthlyBeforeDiscountsCents,
    contract_monthly_total: contractSide.monthlyTotalCents,
    invoice_items: invoiceItems,
    // The worker DAL predates sales orders and does not model the sales-order
    // exclusion; the server-side quoteConversionService preview is the
    // authoritative one. Empty here means "not computed", not "none".
    sales_order_items: [],
    excluded_items: excludedItems,
    existing_sales_order: null,
  };
}

const Contract = {
  async getById(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    contractId: string
  ): Promise<IContract | null> {
    const contract = await tenantScopedTable(knexOrTrx, tenant, 'contracts')
      .where({ contract_id: contractId })
      .andWhere((builder) => builder.whereNull('is_template').orWhere('is_template', false))
      .first();
    return (contract ?? null) as IContract | null;
  },

  async create(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    contract: Omit<IContract, 'contract_id'>
  ): Promise<IContract> {
    const timestamp = new Date().toISOString();
    const ownerClientId = typeof contract.owner_client_id === 'string' && contract.owner_client_id.trim().length > 0
      ? contract.owner_client_id.trim()
      : null;
    if (!contract.is_template && !ownerClientId) {
      throw new Error('Non-template contracts require an owning client');
    }

    const [created] = await tenantScopedTable(knexOrTrx, tenant, 'contracts')
      .insert({
        ...contract,
        owner_client_id: ownerClientId,
        contract_id: uuidv4(),
        tenant,
        created_at: timestamp,
        updated_at: timestamp,
      })
      .returning('*');

    return created as IContract;
  },
};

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

  // Same refusal as the UI path: a recurring item with no catalog service
  // becomes a Fixed line the engine cannot bill (FIXED_LINE_NO_SERVICES).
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
  } as Omit<IContract, 'contract_id'>);

  const nowIso = new Date().toISOString();
  // Lines, services, configuration and the typed fixed/hourly/usage rows come
  // from the one shared builder the UI conversion service also calls.
  const { contractLineIdByBaseQuoteItemId } = await insertQuoteContractLines(knexOrTrx, tenant, {
    recurringItems,
    contractId: contract.contract_id,
    billingFrequency,
    clientBillingCycle,
    nowIso,
  });

  const clientContractId = uuidv4();
  const clientContractStartDate = await resolveQuoteContractStartDate(knexOrTrx, tenant, quote, nowIso);
  await tenantScopedTable(knexOrTrx, tenant, 'client_contracts').insert({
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

  // The accepted discounts' recurring share, as visible per-line discounts
  // (same shared implementation as packages/billing quoteConversionService).
  await insertContractLineDiscounts(knexOrTrx, tenant, {
    clientContractId,
    startDate: clientContractStartDate,
    contractLineIdByBaseQuoteItemId,
    planned: planContractLineDiscounts(quote.quote_items ?? [], billingFrequency),
    nowIso,
  });

  await tenantScopedTable(knexOrTrx, tenant, 'quotes')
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
    const existingInvoice = await tenantScopedTable(knexOrTrx, tenant, 'invoices')
      .where({ invoice_id: quote.converted_invoice_id })
      .first();

    if (existingInvoice) {
      return {
        quote: await Quote.getById(knexOrTrx, tenant, quote.quote_id) as IQuote,
        invoice: {
          ...existingInvoice,
          invoice_charges: await tenantScopedTable(knexOrTrx, tenant, 'invoice_charges').where({ invoice_id: existingInvoice.invoice_id }),
        } as IInvoice,
      };
    }
  }

  if (!quote.client_id) {
    throw new Error('Quotes must be linked to a client before they can be converted to an invoice');
  }

  // Same fresh engine resolution and refusal as the billing conversion (one
  // shared resolver): decided from the engine now, never from the persisted
  // `tax_unresolved` flag.
  const { rowTaxes: freshRowTaxes } = await resolveQuoteConversionTaxOrRefuse(knexOrTrx, tenant, quote);

  // Lines added to a ticket or project as materials bill there, never here as well.
  const materialItemIds = await quoteItemIdsAddedAsMaterials(
    knexOrTrx, tenant, (quote.quote_items ?? []).map((item) => item.quote_item_id),
  );
  const oneTimeItems = selectedOneTimeItemsNotMaterials(quote.quote_items ?? [], materialItemIds);
  if (oneTimeItems.length === 0) {
    throw new Error('Quote does not contain any one-time items selected for invoice conversion');
  }
  // Only a discount's ONE-TIME share belongs on the invoice; its recurring
  // share is carried on the contract lines, so the whole persisted amount
  // would count that reduction twice.
  const discountShares = resolveQuoteDiscountConversionShares(quote.quote_items ?? []);
  const oneTimeBaseIds = new Set(
    oneTimeItems.filter((item) => !item.is_discount).map((item) => item.quote_item_id),
  );

  const nowIso = new Date().toISOString();
  const invoiceNumber = await SharedNumberingService.getNextNumber('INVOICE', {
    knex: knexOrTrx,
    tenant,
  });

  const invoiceId = uuidv4();
  // LEVERAGE: pattern quote-convert-tax-source — same resolution as
  // convertQuoteToDraftInvoiceRecords in packages/billing; both paths must agree.
  // A quote always estimates tax internally (quotes never reach the accounting
  // system), but the invoice it becomes must honour the client's effective tax
  // source. External clients start 'pending_external' with zero tax so the
  // accounting import fills it after export; internal clients keep the quote's
  // tax so the invoice matches the accepted quote line for line.
  const { taxSource: clientTaxSource } = await getEffectiveTaxSourceForClient(
    knexOrTrx,
    tenant,
    quote.client_id,
  );
  const delegatesTax = clientTaxSource === 'external';
  const issueDate: unknown = quote.accepted_at || quote.quote_date || nowIso;
  const terms = await resolveInvoiceBillingTerms(knexOrTrx, tenant, quote.client_id,
    issueDate instanceof Date ? issueDate.toISOString() : String(issueDate));
  // A provider invoice keeps none of the quote's tax: the provider calculates it.
  const taxProviderStamp = await resolveTaxProviderStamp(
    knexOrTrx,
    tenant,
    quote.client_id,
    delegatesTax ? 'pending_external' : 'internal',
  );
  const providerLineTax = taxProviderStamp.tax_provider
    ? await providerQuoteLineTaxResolver(knexOrTrx, tenant, oneTimeItems)
    : null;
  const noLocalTax = delegatesTax || providerLineTax !== null;
  await tenantScopedTable(knexOrTrx, tenant, 'invoices').insert({
    ...taxProviderStamp,
    tenant,
    invoice_id: invoiceId,
    client_id: quote.client_id,
    po_number: quote.po_number ?? null,
    invoice_date: issueDate,
    ...invoiceTermSnapshot(terms),
    billing_profile_id: terms.billingProfileId,
    payment_method: terms.paymentMethod,
    subtotal: 0,
    tax: 0,
    total_amount: 0,
    currency_code: quote.currency_code,
    status: 'draft',
    invoice_number: invoiceNumber,
    credit_applied: 0,
    is_manual: true,
    tax_source: delegatesTax ? 'pending_external' : 'internal',
  });

  const invoiceItemIdsByQuoteItemId = new Map<string, string>();
  const invoiceChargeRows = oneTimeItems.map((item) => {
    const itemId = uuidv4();
    invoiceItemIdsByQuoteItemId.set(item.quote_item_id, itemId);

    const netAmount = item.is_discount
      ? -allocatedOneTimeAmountFor(discountShares, item.quote_item_id, oneTimeBaseIds)
      : Number(item.net_amount ?? (item.quantity * item.unit_price));
    // Pending-external charges carry no tax (matching calculateAndDistributeTax).
    // Same rule as the billing conversion: the quote's own tax, except a row it
    // recorded as unresolved, whose stored 0 was never a tax.
    const freshTax = !item.is_discount && item.tax_unresolved === true
      ? freshRowTaxes.get(item.quote_item_id)
      : undefined;
    const taxAmount = item.is_discount || noLocalTax
      ? 0
      : (freshTax ? freshTax.taxAmountIfIncluded : Number(item.tax_amount ?? 0));

    return {
      tenant,
      item_id: itemId,
      invoice_id: invoiceId,
      service_id: item.service_id ?? null,
      service_item_kind: item.service_item_kind ?? null,
      service_sku: item.service_sku ?? null,
      service_name: item.service_name ?? null,
      description: item.description,
      quantity: item.is_discount ? 1 : item.quantity,
      unit_price: item.is_discount ? netAmount : item.unit_price,
      net_amount: netAmount,
      tax_amount: taxAmount,
      tax_region: item.tax_region ?? null,
      tax_rate: noLocalTax ? 0 : (freshTax ? freshTax.taxRate : (item.tax_rate ?? 0)),
      total_price: netAmount + taxAmount,
      is_manual: true,
      is_taxable: item.is_discount ? false : (providerLineTax?.(item).is_taxable ?? item.is_taxable ?? true),
      ...(providerLineTax
        ? { tax_treatment: item.is_discount ? 'non_taxable' : providerLineTax(item).tax_treatment }
        : {}),
      is_discount: item.is_discount ?? false,
      // Allocated discounts are written as fixed amounts (as the billing
      // service does) so invoice recalculation cannot re-derive a percentage.
      discount_type: item.is_discount ? null : (item.discount_type ?? null),
      discount_percentage: item.is_discount ? null : (item.discount_percentage ?? null),
      applies_to_item_id: item.applies_to_item_id ?? null,
      applies_to_service_id: item.applies_to_service_id ?? null,
      location_id: item.location_id ?? null,
      created_by: quote.accepted_by ?? quote.updated_by ?? quote.created_by ?? null,
      updated_by: quote.accepted_by ?? quote.updated_by ?? quote.created_by ?? null,
      created_at: nowIso,
      updated_at: nowIso,
    };
  }).map((row) => ({
    ...row,
    applies_to_item_id: row.applies_to_item_id
      ? (invoiceItemIdsByQuoteItemId.get(row.applies_to_item_id) ?? null)
      : null,
  }));

  await insertRowsUsingExistingColumns(knexOrTrx, tenant, 'invoice_charges', invoiceChargeRows);
  if (taxProviderStamp.tax_provider) {
    await markInvoiceTaxPending(knexOrTrx as Knex.Transaction, tenant, {
      invoiceId,
      provider: taxProviderStamp.tax_provider,
    });
    calculateWorkflowInvoiceTaxAfterCommit(knexOrTrx as Knex.Transaction, tenant, invoiceId);
  }

  const invoiceSubtotal = invoiceChargeRows.reduce((sum, row) => sum + Number(row.net_amount), 0);
  const invoiceTax = invoiceChargeRows.reduce((sum, row) => sum + Number(row.tax_amount), 0);

  await tenantScopedTable(knexOrTrx, tenant, 'invoices')
    .where({ invoice_id: invoiceId })
    .update({
      subtotal: Math.round(invoiceSubtotal),
      tax: Math.round(invoiceTax),
      total_amount: Math.round(invoiceSubtotal + invoiceTax),
    });

  const invoice = await tenantScopedTable(knexOrTrx, tenant, 'invoices')
    .where({ invoice_id: invoiceId })
    .first();

  await tenantScopedTable(knexOrTrx, tenant, 'quotes')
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
      one_time_item_count: oneTimeItems.length,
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

  await resolveQuoteConversionTaxOrRefuse(knexOrTrx, tenant, quote);

  const recurringItems = getSelectedRecurringItems(quote.quote_items ?? []);
  const oneTimeItems = getSelectedOneTimeItems(quote.quote_items ?? []);

  if (recurringItems.length === 0 || oneTimeItems.length === 0) {
    throw new Error('Quote must contain both recurring and one-time items to convert to both records');
  }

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

export interface ITagDefinition {
  tenant: string;
  tag_id: string;
  tag_text: string;
  tagged_type: TaggedEntityType;
  board_id?: string | null;
  background_color?: string | null;
  text_color?: string | null;
  created_at?: Date;
}

export interface ITagMapping {
  tenant: string;
  mapping_id: string;
  tag_id: string;
  tagged_id: string;
  tagged_type: TaggedEntityType;
  created_at?: Date;
  created_by?: string | null;
}

export const TagDefinition = {
  async findByTextAndType(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    tagText: string,
    taggedType: TaggedEntityType
  ): Promise<ITagDefinition | undefined> {
    return tenantScopedTable(knexOrTrx, tenant, 'tag_definitions')
      .where('tag_text', tagText.trim())
      .where('tagged_type', taggedType)
      .first();
  },

  async insert(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    definition: Omit<ITagDefinition, 'tag_id' | 'tenant' | 'created_at'>
  ): Promise<ITagDefinition> {
    const normalizedDefinition = {
      ...definition,
      tag_text: definition.tag_text.trim(),
      tag_id: uuidv4(),
      tenant,
    };

    const [inserted] = await tenantScopedTable(knexOrTrx, tenant, 'tag_definitions')
      .insert(normalizedDefinition)
      .returning('*');
    return inserted;
  },

  async getOrCreateWithStatus(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    tagText: string,
    taggedType: TaggedEntityType,
    defaults: Partial<Omit<ITagDefinition, 'tag_id' | 'tenant' | 'tag_text' | 'tagged_type'>> = {}
  ): Promise<{ definition: ITagDefinition; created: boolean }> {
    let definition = await TagDefinition.findByTextAndType(knexOrTrx, tenant, tagText, taggedType);

    if (definition) {
      return { definition, created: false };
    }

    try {
      definition = await TagDefinition.insert(knexOrTrx, tenant, {
        tag_text: tagText,
        tagged_type: taggedType,
        ...defaults,
      });
      return { definition, created: true };
    } catch (insertError: unknown) {
      const errorCode =
        typeof insertError === 'object' && insertError !== null && 'code' in insertError
          ? String((insertError as { code?: unknown }).code)
          : undefined;
      const errorMessage = insertError instanceof Error ? insertError.message : undefined;

      if (errorCode === '23505' || errorMessage?.includes('duplicate')) {
        definition = await TagDefinition.findByTextAndType(knexOrTrx, tenant, tagText, taggedType);
        if (!definition) {
          throw insertError;
        }
        return { definition, created: false };
      }
      throw insertError;
    }
  },
};

export const TagMapping = {
  async insert(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    mapping: Omit<ITagMapping, 'mapping_id' | 'tenant' | 'created_at'>,
    userId?: string
  ): Promise<ITagMapping> {
    const fullMapping = {
      ...mapping,
      mapping_id: uuidv4(),
      tenant,
      created_by: userId || mapping.created_by || null,
    };

    const [inserted] = await tenantScopedTable(knexOrTrx, tenant, 'tag_mappings')
      .insert(fullMapping)
      .returning('*');

    return inserted;
  },
};


/** Create the destination records and complete one atomic quote conversion. */
export async function convertQuoteToDraftContract(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
  performedBy?: string | null,
  options: QuoteLifecycleOptions = {},
): Promise<QuoteToContractConversionResult> {
  return withTransaction(knexOrTrx, async (trx) => {
    await tenantDb(trx, tenant).table('quotes').where({ quote_id: quoteId }).forUpdate().first();
    const result = await convertQuoteToDraftContractRecords(trx, tenant, quoteId, performedBy);
    const quote = await transitionQuoteStatus(trx, tenant, quoteId, 'converted', {
      ...options,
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
  options: QuoteLifecycleOptions = {},
): Promise<QuoteToInvoiceConversionResult> {
  return withTransaction(knexOrTrx, async (trx) => {
    await tenantDb(trx, tenant).table('quotes').where({ quote_id: quoteId }).forUpdate().first();
    const result = await convertQuoteToDraftInvoiceRecords(trx, tenant, quoteId, performedBy);
    const quote = await transitionQuoteStatus(trx, tenant, quoteId, 'converted', {
      ...options,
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
  options: QuoteLifecycleOptions = {},
): Promise<QuoteToBothConversionResult> {
  return withTransaction(knexOrTrx, async (trx) => {
    await tenantDb(trx, tenant).table('quotes').where({ quote_id: quoteId }).forUpdate().first();
    const result = await convertQuoteToDraftContractAndInvoiceRecords(trx, tenant, quoteId, performedBy);
    const quote = await transitionQuoteStatus(trx, tenant, quoteId, 'converted', {
      ...options,
      reason: 'Quote converted to draft destination records',
      activity: { activity_type: 'converted', metadata: {} },
      actor: performedBy ? { actorType: 'USER', actorUserId: performedBy } : { actorType: 'SYSTEM' },
      patch: { converted_at: result.quote.converted_at ?? new Date().toISOString(), updated_by: performedBy ?? null },
    });
    return { ...result, quote: { ...result.quote, ...quote } };
  });
}
