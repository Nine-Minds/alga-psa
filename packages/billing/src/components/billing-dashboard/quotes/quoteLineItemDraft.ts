import type { CatalogPickerItem } from '../../../actions/serviceActions';
import type { IQuoteItem } from '@alga-psa/types';
import type { QuoteDraftTaxItem } from '../../../services/quoteCalculationService';
import { allocateQuoteDiscounts } from '../../../services/quoteDiscountAllocation';
import { compareCadenceKeys, cadenceDefaultName, isRecurringCadenceKey, resolveCadenceKey } from '../../../lib/quoteItemCadence';
import { isPendingOptional } from '../../../lib/quoteItemInclusion';
import { buildQuoteDiscountAllocationInputs, summarizeQuoteTotals } from '../../../lib/quoteTotals';
import { formatCurrencyWithSymbol } from '@alga-psa/core/formatters';
import { normalizeCatalogDescription, resolveCatalogDescriptionWrite } from '../../../lib/quoteItemCatalogDescription';

export type DraftQuoteItem = {
  local_id: string;
  quote_item_id?: string;
  service_id?: string | null;
  service_item_kind?: 'service' | 'product' | null;
  service_name?: string | null;
  service_sku?: string | null;
  billing_method?: 'fixed' | 'hourly' | 'usage' | 'per_unit' | null;
  description: string;
  /** The line's product description (null for custom, discount, and legacy
   *  lines). For a picker-added line this is preview text only: the server
   *  captures the authoritative text on persistence. It is written back only
   *  when `catalog_description_dirty` is set. */
  catalog_description?: string | null;
  /** From the server row: the text differed from the product at the line's
   *  last explicit write. Never sent back; the server derives it. */
  catalog_description_edited?: boolean;
  /** Client only: the user changed or refreshed this text in this session.
   *  Only dirty lines send `catalog_description`; cleared when the draft is
   *  rebuilt from the saved row. */
  catalog_description_dirty?: boolean;
  quantity: number;
  /** Absent when `price_hidden`: a value the user cannot read has no stand-in. */
  unit_price?: number;
  price_hidden?: boolean;
  /** The user cannot read this line's cost; `cost` and `cost_currency` are absent. */
  cost_hidden?: boolean;
  /** The row was copied from the selected business template. */
  from_template?: boolean;
  /** The template line it was copied from; absent when the user cannot read line ids. */
  template_item_id?: string;
  /** Product cost snapshot in minor currency units (from service_catalog). */
  cost?: number | null;
  /** ISO 4217 currency code for the cost field. */
  cost_currency?: string | null;
  /** True when the service has no price in the quote's currency and the user must enter one. */
  needs_price?: boolean;
  unit_of_measure?: string | null;
  unit_code?: string | null;
  phase?: string | null;
  is_optional: boolean;
  is_selected: boolean;
  is_recurring: boolean;
  billing_frequency?: string | null;
  is_discount?: boolean;
  discount_type?: 'percentage' | 'fixed' | null;
  discount_percentage?: number | null;
  applies_to_item_id?: string | null;
  applies_to_service_id?: string | null;
  is_taxable?: boolean;
  tax_region?: string | null;
  tax_rate?: number | null;
  location_id?: string | null;
  /** Unsaved line only: the product's picture document, for the editor's thumbnail. */
  image_document_id?: string | null;
  /** What the user asked for since the last save; undefined leaves the picture alone. */
  image_choice?: 'none' | 'product';
};

/**
 * Tax-free arithmetic over the draft rows (amounts and discount allocation).
 * Tax is never computed in the browser: every tax figure and every quote total
 * comes from the server's tax engine (see `useQuoteDraftTax`). A figure is null
 * when it depends on a price the user cannot read.
 */
export interface DraftNetTotals {
  subtotal: number | null;
  discount_total: number | null;
  /** Optional (if-selected) add-ons, excluded from the base figures above. */
  optional_subtotal: number | null;
}

/** The engine totals that rest on a price the user cannot read. */
export interface DraftHiddenTotals {
  subtotal: boolean;
  discount_total: boolean;
  tax: boolean;
  total_amount: boolean;
  optional_subtotal: boolean;
  optional_tax: boolean;
  optional_total: boolean;
}

/** Stable client-side row key for a draft line item. */
export function buildDraftLocalId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }

  return `quote-item-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * The read projection omits the keys a user cannot read, whereas a visible empty
 * cost arrives as null. That difference is what marks a draft field hidden.
 */
export function createDraftQuoteItemFromQuoteItem(item: IQuoteItem): DraftQuoteItem {
  const priceHidden = item.unit_price === undefined;
  const costHidden = item.cost === undefined || item.cost_currency === undefined;
  return {
    local_id: item.quote_item_id,
    quote_item_id: item.quote_item_id,
    service_id: item.service_id ?? null,
    service_item_kind: item.service_item_kind ?? null,
    service_name: item.service_name ?? null,
    service_sku: item.service_sku ?? null,
    billing_method: item.billing_method ?? null,
    description: item.description,
    catalog_description: item.catalog_description ?? null,
    catalog_description_edited: item.catalog_description_edited ?? false,
    // Explicit, so merging a saved row over a draft (`{ ...draft, ...fromRow }`)
    // clears the session marker instead of inheriting it.
    catalog_description_dirty: false,
    quantity: Number(item.quantity ?? 1),
    ...(priceHidden ? { price_hidden: true } : { unit_price: Number(item.unit_price) }),
    ...(costHidden ? { cost_hidden: true } : { cost: item.cost, cost_currency: item.cost_currency }),
    unit_of_measure: item.unit_of_measure ?? null,
    unit_code: item.unit_code ?? null,
    phase: item.phase ?? null,
    is_optional: Boolean(item.is_optional),
    is_selected: item.is_selected ?? true,
    is_recurring: Boolean(item.is_recurring),
    billing_frequency: item.billing_frequency ?? null,
    is_discount: item.is_discount ?? false,
    discount_type: item.discount_type ?? null,
    discount_percentage: item.discount_percentage ?? null,
    applies_to_item_id: item.applies_to_item_id ?? null,
    applies_to_service_id: item.applies_to_service_id ?? null,
    is_taxable: item.is_taxable ?? true,
    tax_region: item.tax_region ?? null,
    tax_rate: item.tax_rate ?? null,
    location_id: item.location_id ?? null,
    image_choice: undefined,
  };
}

/**
 * The draft rows a create starts from when the user picks a business template.
 * These are new rows, so they get fresh local ids, and each remembers its
 * template line for the server.
 */
export function createDraftQuoteItemsFromTemplate(templateItems: IQuoteItem[]): DraftQuoteItem[] {
  // An item-targeted discount must follow its base row onto the new id: the
  // drafts are submitted as the create-from-template item override, so a target
  // left pointing at the template's row id would dangle.
  const localIdByTemplateItemId = new Map<string, string>(
    templateItems.map((item) => [item.quote_item_id, buildDraftLocalId()]),
  );
  return templateItems.map((item) => ({
    ...createDraftQuoteItemFromQuoteItem(item),
    local_id: localIdByTemplateItemId.get(item.quote_item_id) ?? buildDraftLocalId(),
    quote_item_id: undefined,
    from_template: true,
    template_item_id: item.quote_item_id,
    // A new line follows its product, so only the choice to show no picture is passed on.
    // These drafts replace the template's rows on create, so the server would
    // recapture the live catalog text. A template line the author edited must
    // keep that wording: send it as an explicit write (the server re-derives
    // the flag). Unedited lines keep recapturing.
    catalog_description_dirty: Boolean(item.catalog_description_edited && item.service_id),
    image_choice: item.image_hidden ? 'none' as const : undefined,
    // An unmatched target keeps its original id so the discount stays
    // item-scoped (resolving to zero) rather than widening to the quote.
    applies_to_item_id: item.applies_to_item_id
      ? (localIdByTemplateItemId.get(item.applies_to_item_id) ?? item.applies_to_item_id)
      : null,
    // Templates may originate from a different client — drop the template's
    // location_id so the primary-location auto-assign effect can pick the
    // correct one for the new client.
    location_id: null,
  }));
}

export function createDraftQuoteItemFromService(item: CatalogPickerItem, quoteCurrencyCode?: string): DraftQuoteItem {
  const hasCurrencyRate = item.currency_rate != null;
  // A default_rate is currency-neutral legacy data only when the picker has
  // already resolved it as applicable in the requested tenant currency.
  // Missing or retired quote-currency rates must remain unresolved.
  const needsPrice = Boolean(quoteCurrencyCode) && !hasCurrencyRate;

  return {
    local_id: buildDraftLocalId(),
    service_id: item.service_id,
    service_item_kind: item.item_kind,
    service_name: item.service_name,
    service_sku: item.sku ?? null,
    billing_method: item.billing_method,
    description: item.service_name,
    catalog_description: normalizeCatalogDescription(item.description),
    quantity: 1,
    unit_price: needsPrice ? 0 : Number(item.currency_rate ?? item.default_rate ?? 0),
    cost: item.item_kind === 'product' ? (item.cost ?? null) : null,
    cost_currency: item.item_kind === 'product' ? (item.cost_currency ?? null) : null,
    needs_price: needsPrice,
    unit_of_measure: item.unit_of_measure ?? null,
    unit_code: item.unit_code ?? null,
    phase: null,
    is_optional: false,
    is_selected: true,
    is_recurring: false,
    billing_frequency: null,
    is_discount: false,
    discount_type: null,
    discount_percentage: null,
    applies_to_item_id: null,
    applies_to_service_id: null,
    // A catalog service with no tax rate is non-taxable, matching how the
    // invoice side reads the same catalog field. The server re-derives this on
    // persistence; the draft value keeps the editor's preview honest.
    is_taxable: item.tax_rate_id != null,
    tax_region: null,
    tax_rate: null,
    location_id: null,
    image_document_id: item.image_document_id ?? null,
  };
}

export function createCustomDraftQuoteItem(input: {
  description: string;
  quantity?: number;
  unit_price?: number;
  unit_of_measure?: string | null;
}): DraftQuoteItem {
  return {
    local_id: buildDraftLocalId(),
    service_id: null,
    service_item_kind: null,
    service_name: null,
    service_sku: null,
    billing_method: null,
    description: input.description,
    catalog_description: null,
    quantity: Number(input.quantity ?? 1),
    unit_price: Number(input.unit_price ?? 0),
    unit_of_measure: input.unit_of_measure ?? null,
    phase: null,
    is_optional: false,
    is_selected: true,
    is_recurring: false,
    billing_frequency: null,
    is_discount: false,
    discount_type: null,
    discount_percentage: null,
    applies_to_item_id: null,
    applies_to_service_id: null,
    is_taxable: true,
    tax_region: null,
    tax_rate: null,
    location_id: null,
  };
}

export function createDraftDiscountQuoteItem(input: {
  description: string;
  discount_type: 'percentage' | 'fixed';
  discount_percentage?: number | null;
  fixed_amount?: number;
  applies_to_item_id?: string | null;
  applies_to_service_id?: string | null;
}): DraftQuoteItem {
  return {
    local_id: buildDraftLocalId(),
    service_id: null,
    service_item_kind: null,
    service_name: null,
    service_sku: null,
    billing_method: null,
    description: input.description,
    catalog_description: null,
    quantity: 1,
    unit_price: input.discount_type === 'fixed' ? Number(input.fixed_amount ?? 0) : 0,
    unit_of_measure: null,
    phase: null,
    is_optional: false,
    is_selected: true,
    is_recurring: false,
    billing_frequency: null,
    is_discount: true,
    discount_type: input.discount_type,
    discount_percentage: input.discount_type === 'percentage' ? (input.discount_percentage ?? 0) : null,
    applies_to_item_id: input.applies_to_item_id ?? null,
    applies_to_service_id: input.applies_to_service_id ?? null,
    is_taxable: false,
    tax_region: null,
    tax_rate: 0,
    location_id: null,
  };
}

/**
 * Apply a product-description change to a draft line: stores the text and marks
 * the line dirty so the save payload carries it. Shared by typing and by
 * "Use current product description".
 */
export function withEditedCatalogDescription(item: DraftQuoteItem, text: string | null): DraftQuoteItem {
  return { ...item, catalog_description: text, catalog_description_dirty: true };
}

/**
 * Whether to show the "Edited for this quote" caption: the line is flagged by
 * the server or edited in this session, and its text differs from the product's
 * current text. `currentText` is `undefined` while loading or when the product
 * is gone, in which case there is nothing to compare against and no caption.
 */
export function isCatalogDescriptionDiverged(item: DraftQuoteItem, currentText: string | null | undefined): boolean {
  if (currentText === undefined) return false;
  if (!item.catalog_description_edited && !item.catalog_description_dirty) return false;
  return resolveCatalogDescriptionWrite(item.catalog_description, currentText).catalog_description_edited;
}


/** The row key the server echoes results under; matches the discount allocation's base id. */
export const draftBaseItemId = (item: Pick<DraftQuoteItem, 'quote_item_id' | 'local_id'>): string =>
  item.quote_item_id ?? item.local_id;

export function toDraftTaxItem(item: DraftQuoteItem): QuoteDraftTaxItem {
  return {
    id: draftBaseItemId(item),
    service_id: item.service_id ?? null,
    quantity: item.quantity,
    // A hidden price is left out, never sent as a number the user did not read.
    ...(item.price_hidden ? {} : { unit_price: item.unit_price }),
    is_discount: item.is_discount ?? false,
    discount_type: item.discount_type ?? null,
    discount_percentage: item.discount_percentage ?? null,
    applies_to_item_id: item.applies_to_item_id ?? null,
    applies_to_service_id: item.applies_to_service_id ?? null,
    is_optional: item.is_optional,
    is_selected: item.is_selected,
    is_recurring: item.is_recurring,
    billing_frequency: item.billing_frequency ?? null,
    is_taxable: item.is_taxable,
    tax_region: item.tax_region ?? null,
    tax_rate: item.tax_rate ?? null,
    location_id: item.location_id ?? null,
  };
}

export const draftTaxRowKey = draftBaseItemId;

/**
 * Allocation inputs shared by the draft totals, the discount amount column and
 * the cadence summary. Built by the shared `quoteTotals` helper so the editor,
 * the rendered PDF and the persisted recalculation derive identical
 * allocations: required rows and selected optional rows are bases, pending
 * add-ons are not.
 */
function buildDraftAllocationInputs(items: DraftQuoteItem[]) {
  return buildQuoteDiscountAllocationInputs(items, draftBaseItemId);
}

/**
 * Which derived figures rest on a hidden price: each base row's net after
 * discounts, and each discount row's resolved amount. A percentage discount
 * needs only its targets' prices; a fixed one needs its own as well. A fixed
 * amount is shared out by the targets' sizes, so when it is unknown, or one of
 * them is, none of their nets is known.
 */
export function resolveDraftHiddenAmounts(items: DraftQuoteItem[]): { nets: Set<string>; discounts: Set<string> } {
  const bases = items.filter((item) => !item.is_discount && !isPendingOptional(item));
  const nets = new Set(bases.filter((item) => item.price_hidden).map(draftBaseItemId));
  const discounts = new Set<string>();
  for (const discount of items.filter((item) => item.is_discount)) {
    const targets = bases.filter((base) => {
      if (discount.applies_to_item_id) return draftBaseItemId(base) === discount.applies_to_item_id;
      if (discount.applies_to_service_id) return base.service_id === discount.applies_to_service_id;
      return true;
    });
    const ownHidden = discount.discount_type !== 'percentage' && Boolean(discount.price_hidden);
    if (targets.length === 0 || (!ownHidden && !targets.some((base) => base.price_hidden))) continue;
    discounts.add(draftBaseItemId(discount));
    if (discount.discount_type !== 'percentage') targets.forEach((base) => nets.add(draftBaseItemId(base)));
  }
  return { nets, discounts };
}

const grossAmount = (item: DraftQuoteItem): number => item.quantity * (item.unit_price ?? 0);

/**
 * Which engine totals must show as hidden. The engine only sees the draft, so
 * it has no price for a hidden row and its figure over such a row is not real.
 * Any taxable row with an unknown net makes the tax unknown: the persisted rate
 * cannot show whether the engine would charge it (caps and brackets).
 */
export function resolveDraftHiddenTotals(items: DraftQuoteItem[]): DraftHiddenTotals {
  const hidden = resolveDraftHiddenAmounts(items);
  const baseItems = items.filter((item) => !item.is_discount);
  const included = baseItems.filter((item) => !isPendingOptional(item));
  const pending = baseItems.filter(isPendingOptional);
  const taxed = (item: DraftQuoteItem) => item.is_taxable !== false;
  const subtotal = included.some((item) => item.price_hidden);
  const discountTotal = hidden.discounts.size > 0;
  const tax = included.some((item) => taxed(item) && hidden.nets.has(draftBaseItemId(item)));
  const optionalSubtotal = pending.some((item) => item.price_hidden);
  const optionalTax = pending.some((item) => taxed(item) && item.price_hidden);
  return {
    subtotal,
    discount_total: discountTotal,
    tax,
    total_amount: subtotal || discountTotal || tax,
    optional_subtotal: optionalSubtotal,
    optional_tax: optionalTax,
    optional_total: optionalSubtotal || optionalTax,
  };
}

export function calculateDraftNetTotals(items: DraftQuoteItem[]): DraftNetTotals {
  const { bases, discounts } = buildDraftAllocationInputs(items);
  const allocation = allocateQuoteDiscounts(bases, discounts);
  const net = summarizeQuoteTotals(items, {
    amountOf: grossAmount,
    taxOf: () => 0,
    discountTotal: allocation.totalDiscount,
  });
  const hidden = resolveDraftHiddenTotals(items);
  return {
    subtotal: hidden.subtotal ? null : net.subtotal,
    discount_total: hidden.discount_total ? null : net.discount_total,
    optional_subtotal: hidden.optional_subtotal ? null : net.optional_subtotal,
  };
}

/**
 * Resolve the displayed reduction of every discount row from the current item
 * state, keyed by the row's stable id. Used by the editor's amount column so
 * discount rows and the sidebar discount total always agree (both derive from
 * the shared allocation).
 */
export function resolveDraftDiscountAmounts(items: DraftQuoteItem[]): Map<string, number | null> {
  const { bases, discounts } = buildDraftAllocationInputs(items);
  const allocation = allocateQuoteDiscounts(bases, discounts);
  const byId = new Map<string, number | null>();
  for (const result of allocation.discounts) {
    byId.set(result.discountId, result.resolvedAmount);
  }
  resolveDraftHiddenAmounts(items).discounts.forEach((id) => byId.set(id, null));
  return byId;
}

export interface DraftCadenceSummary {
  cadence_key: string;
  name: string;
  is_recurring: boolean;
  /** Included net for the band (required + selected optional) after its share of the discount allocation. */
  net: number | null;
  /** Pending (unselected optional) add-on total for the band (if selected). */
  optional_total: number | null;
}

/**
 * Per-cadence included nets and pending add-on totals for the editor summary.
 *
 * Discounts are attributed to a band by the base item they reduce (via the
 * shared allocation), so the editor's per-cadence figures equal the PDF's
 * per-band totals on the same quote. Pending (unselected optional) rows are
 * reported separately and never reduce `net`.
 */
export function calculateDraftCadenceSummary(items: DraftQuoteItem[]): DraftCadenceSummary[] {
  const { bases, discounts } = buildDraftAllocationInputs(items);
  const allocation = allocateQuoteDiscounts(bases, discounts);
  const consumedByBase = new Map<string, number>();
  for (const result of allocation.discounts) {
    for (const itemAllocation of result.allocations) {
      consumedByBase.set(
        itemAllocation.baseItemId,
        (consumedByBase.get(itemAllocation.baseItemId) ?? 0) + itemAllocation.amount,
      );
    }
  }

  const byCadence = new Map<string, DraftCadenceSummary>();
  const ensure = (key: string): DraftCadenceSummary => {
    let entry = byCadence.get(key);
    if (!entry) {
      entry = {
        cadence_key: key,
        name: cadenceDefaultName(key),
        is_recurring: isRecurringCadenceKey(key),
        net: 0,
        optional_total: 0,
      };
      byCadence.set(key, entry);
    }
    return entry;
  };

  const hidden = resolveDraftHiddenAmounts(items);
  for (const item of items) {
    if (item.is_discount) continue;
    const entry = ensure(resolveCadenceKey(item));
    const base = grossAmount(item);
    if (isPendingOptional(item)) {
      entry.optional_total = item.price_hidden || entry.optional_total === null ? null : entry.optional_total + base;
    } else {
      entry.net = hidden.nets.has(draftBaseItemId(item)) || entry.net === null
        ? null
        : entry.net + Math.max(0, base - (consumedByBase.get(draftBaseItemId(item)) ?? 0));
    }
  }

  return Array.from(byCadence.values()).sort((left, right) =>
    compareCadenceKeys(left.cadence_key, right.cadence_key),
  );
}

/**
 * Recurring monthly net after derived discount allocation, in minor units.
 *
 * Feeds the "$X recurring / month" sidebar figure. It starts from the same
 * per-base allocations as the group subtotals so discounts aimed at recurring
 * monthly services reduce the figure (two $5 discounts over $25 + $35 monthly
 * services read $50, not $60). Mixed billing frequencies participate through
 * their own allocations; only strictly-monthly (or unset-frequency) required
 * base rows contribute to the per-month figure.
 */
export function calculateDraftMonthlyRecurringNet(items: DraftQuoteItem[]): number | null {
  const monthly = calculateDraftCadenceSummary(items).find((entry) => entry.cadence_key === 'monthly');
  return monthly ? monthly.net : 0;
}

export function formatDraftQuoteMoney(minorUnits: number, currencyCode: string): string {
  // LEVERAGE: pattern currency-minor-units — hard-coded /100 assumes a 2-digit currency; display/compute formatting should go through formatCurrencyFromMinorUnits (alga0002091 follow-up)
  return formatCurrencyWithSymbol((minorUnits || 0) / 100, undefined, currencyCode);
}

/**
 * Fields every persisted item write shares — the per-item create/update calls
 * and the create-from-template item override. `appliesToItemId` is resolved by
 * the caller, which owns the local-id → persisted-id mapping.
 */
export const buildQuoteItemWritePayload = (item: DraftQuoteItem, appliesToItemId: string | null) => ({
  description: item.description,
  quantity: item.quantity,
  // A hidden value is left out altogether, so the server keeps or copies the stored one.
  ...(item.price_hidden ? {} : { unit_price: item.unit_price }),
  needs_price: item.needs_price,
  unit_of_measure: item.unit_of_measure ?? null,
  unit_code: item.unit_code ?? null,
  phase: item.phase ?? null,
  is_optional: item.is_optional,
  is_selected: item.is_selected,
  is_recurring: item.is_recurring,
  billing_frequency: item.billing_frequency ?? null,
  billing_method: item.billing_method ?? null,
  is_discount: item.is_discount ?? false,
  discount_type: item.discount_type ?? null,
  discount_percentage: item.discount_percentage ?? null,
  applies_to_item_id: appliesToItemId,
  applies_to_service_id: item.applies_to_service_id ?? null,
  // Sent as-is: an omitted value lets the server derive the treatment
  // from the service's tax configuration instead of forcing `true`.
  is_taxable: item.is_taxable,
  tax_region: item.tax_region ?? null,
  tax_rate: item.tax_rate ?? null,
  location_id: item.location_id ?? null,
  ...(item.cost_hidden ? {} : { cost: item.cost ?? null, cost_currency: item.cost_currency ?? null }),
  // Explicit product-description write: only for lines the user edited or
  // refreshed. Leaving the key out always means "no change".
  ...(item.catalog_description_dirty
    ? { catalog_description: normalizeCatalogDescription(item.catalog_description) }
    : {}),
  image_choice: item.image_choice,
});

/**
 * Which template line a create-from-template row came from: its id, null for a
 * row the user added, and nothing when the id could not be read.
 */
export const templateLineReference = (item: DraftQuoteItem) =>
  item.from_template
    ? (item.template_item_id ? { template_item_id: item.template_item_id } : {})
    : { template_item_id: null };

/**
 * Rows left over from a template that is no longer selected become ordinary new
 * rows. One with a hidden value cannot: there is no value to create it from.
 */
export const detachTemplateRows = (items: DraftQuoteItem[]): DraftQuoteItem[] =>
  items
    .filter((item) => !item.price_hidden && !item.cost_hidden)
    .map(({ from_template: _from, template_item_id: _id, ...item }) => item);
