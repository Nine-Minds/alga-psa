import {
  createRecordProjectionPolicy, QUOTE_RECORD_SOURCE, quoteRenderRecordSource, type QuoteClientEmailSource,
} from '@alga-psa/authorization/recordProjectionDescriptors';
import type { IQuote, QuoteViewModel, QuoteViewModelCadenceGroup, QuoteViewModelLineItem, QuoteViewModelLocation, QuoteViewModelLocationGroup, QuoteViewModelParty, QuoteViewModelPhase } from '@alga-psa/types';
import { getClientDocumentLogoUrl } from '@alga-psa/formatting/avatarUtils';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

import Quote from '../../models/quote';
import type { QuoteDiscountAllocationResult, QuoteDiscountItemAllocation } from '../../services/quoteDiscountAllocation';
import { fetchTenantParty } from './tenantPartyAdapter';
import { displayAddressField, displayCountry, formatPostalAddress } from '@alga-psa/core';
import {
  cadenceDefaultName,
  compareCadenceKeys,
  isRecurringCadenceKey,
  QUOTE_CADENCE_MONTHLY,
  QUOTE_CADENCE_ONE_TIME,
  resolveCadenceKey,
} from '../quoteItemCadence';
import { isPendingOptional, isQuoteItemIncluded, isSelected } from '../quoteItemInclusion';
import { resolveItemTaxesIfIncluded } from '../../services/quoteCalculationService';
import { allocateIncludedQuoteDiscounts, summarizeQuoteTotals } from '../quoteTotals';
import { buildQuoteViewModelAcceptance, loadQuoteAcceptance, toAcceptanceIso, type QuoteAcceptanceDetails } from '../quoteAcceptance';

/**
 * Every money figure below follows the shared inclusion rule
 * (`quoteItemInclusion`): required rows and selected optional rows count;
 * unselected optional rows are pending add-ons carried separately as the
 * "Optional if selected" bucket. The frozen `recurring_*`/`onetime_*`
 * bindings, the cadence bands and the overall totals all derive from it, so
 * the PDF, the editor, the quote list and conversion agree.
 */

type QuoteItemGroupSummary = {
  items: QuoteViewModelLineItem[];
  subtotal: number;
  tax: number;
  total: number;
};

/** Default (English) per-row markers for optional lines; localized by the PDF service. */
export const OPTIONAL_INCLUDED_LABEL = 'Optional (included)';
export const OPTIONAL_PENDING_LABEL = 'Optional (if selected)';

/**
 * Band name for the group holding rows that belong to no single site —
 * quote-wide discounts above all, which are deliberately never sited. The
 * by-location band header binds `path 'name'`, so without this the group
 * rendered as an unlabelled coloured bar on the client's quote. English
 * fallback; localized by the PDF service like the optional markers.
 */
export const UNASSIGNED_LOCATION_LABEL = 'Quote-wide';

const asTrimmedString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export const toIsoDateString = (value: unknown): string | null => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
};

export const toDateOnlyString = (value: unknown): string | null => {
  const normalized = toIsoDateString(value);
  if (!normalized) {
    return null;
  }

  const dateOnlyMatch = normalized.match(/^(\d{4}-\d{2}-\d{2})(?:$|T)/);
  return dateOnlyMatch?.[1] ?? normalized;
};

const toFiniteNumber = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const buildAddress = (record: Record<string, unknown> | null | undefined): string | null => {
  if (!record) {
    return null;
  }

  const parts = [
    displayAddressField(record.address_line1),
    displayAddressField(record.address_line2),
    displayAddressField(record.address_line3),
    displayAddressField(record.city),
    displayAddressField(record.state_province),
    displayAddressField(record.postal_code),
    displayCountry(record.country_name),
    displayAddressField(record.location_address),
    displayAddressField(record.address),
  ]
    .filter((value, index, collection) => value.length > 0 && collection.indexOf(value) === index);

  return formatPostalAddress(parts) || null;
};

const mapQuoteItemToViewModel = (
  item: NonNullable<IQuote['quote_items']>[number],
  locationsById: Map<string, QuoteViewModelLocation>,
): QuoteViewModelLineItem => {
  const locationId = item.location_id ?? null;
  const resolvedLocation = locationId ? locationsById.get(locationId) ?? null : null;
  return {
    quote_item_id: item.quote_item_id,
    service_id: item.service_id ?? null,
    service_item_kind: item.service_item_kind ?? null,
    service_name: item.service_name ?? null,
    service_sku: item.service_sku ?? null,
    billing_method: item.billing_method ?? null,
    description: item.description,
    catalog_description: item.catalog_description ?? null,
    quantity: toFiniteNumber(item.quantity),
    unit_price: toFiniteNumber(item.unit_price),
    total_price: toFiniteNumber(item.total_price),
    tax_amount: toFiniteNumber(item.tax_amount),
    net_amount: toFiniteNumber(item.net_amount),
    unit_of_measure: item.unit_of_measure ?? null,
    unit_code: item.unit_code ?? null,
    phase: item.phase ?? null,
    is_optional: Boolean(item.is_optional),
    is_selected: isSelected(item),
    // English fallback; the PDF service localizes it per render locale.
    optional_label: item.is_optional ? (isSelected(item) ? OPTIONAL_INCLUDED_LABEL : OPTIONAL_PENDING_LABEL) : null,
    is_recurring: Boolean(item.is_recurring),
    billing_frequency: item.billing_frequency ?? null,
    is_discount: Boolean(item.is_discount),
    discount_type: item.discount_type ?? null,
    discount_percentage: item.discount_percentage ?? null,
    applies_to_item_id: item.applies_to_item_id ?? null,
    applies_to_service_id: item.applies_to_service_id ?? null,
    tax_region: item.tax_region ?? null,
    tax_rate: item.tax_rate ?? null,
    location_id: locationId,
    location: resolvedLocation,
    // Filled by attachQuoteLineImages when the layout shows pictures.
    image_url: null,
    image_alt: item.description,
  };
};

const buildLocationAddress = (location: QuoteViewModelLocation | null): string | null => {
  if (!location) return null;
  const lines: string[] = [];
  for (const field of [location.address_line1, location.address_line2, location.address_line3]) {
    const trimmed = displayAddressField(field);
    if (trimmed) lines.push(trimmed);
  }
  const cityLine = [location.city, location.state_province, location.postal_code]
    .map(displayAddressField)
    .filter((v) => v.length > 0)
    .join(', ');
  if (cityLine) lines.push(cityLine);
  const country = displayCountry(location.country_name, location.country_code);
  if (country) lines.push(country);
  return lines.length > 0 ? lines.join('\n') : null;
};

const buildLocationGroups = (
  items: QuoteViewModelLineItem[],
): QuoteViewModelLocationGroup[] => {
  const order: string[] = [];
  const grouped = new Map<string, QuoteViewModelLocationGroup>();
  const UNASSIGNED = '__unassigned__';

  for (const item of items) {
    const key = item.location_id ?? UNASSIGNED;
    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        location_id: key === UNASSIGNED ? null : key,
        location: item.location ?? null,
        name: key === UNASSIGNED
          ? UNASSIGNED_LOCATION_LABEL
          : (item.location?.location_name ?? null),
        address: buildLocationAddress(item.location ?? null),
        items: [],
        subtotal: 0,
        tax: 0,
        total: 0,
      };
      grouped.set(key, entry);
      order.push(key);
    }
    entry.items.push(item);
  }

  for (const entry of grouped.values()) {
    const included = entry.items.filter((i) => !i.is_discount && isQuoteItemIncluded(i));
    entry.subtotal = included.reduce((sum, i) => sum + toFiniteNumber(i.total_price), 0);
    entry.tax = included.reduce((sum, i) => sum + toFiniteNumber(i.tax_amount), 0);
    entry.total = entry.subtotal + entry.tax;
  }

  return order.map((key) => grouped.get(key)!);
};

async function fetchQuoteItemLocations(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string | null | undefined,
  locationIds: string[],
): Promise<QuoteViewModelLocation[]> {
  if (!clientId || locationIds.length === 0) return [];
  const rows = await tenantDb(knexOrTrx, tenant).table('client_locations')
    .select(
      'location_id as id',
      'location_name',
      'address_line1',
      'address_line2',
      'address_line3',
      'city',
      'state_province',
      'postal_code',
      'country_code',
      'country_name',
      'region_code',
    )
    .where({ client_id: clientId }).whereIn('location_id', locationIds);

  return rows.map((row: Record<string, unknown>) => {
    const base: QuoteViewModelLocation = {
      id: String(row.id),
      location_name: (row.location_name as string | null) ?? null,
      address_line1: (row.address_line1 as string | null) ?? null,
      address_line2: (row.address_line2 as string | null) ?? null,
      address_line3: (row.address_line3 as string | null) ?? null,
      city: (row.city as string | null) ?? null,
      state_province: (row.state_province as string | null) ?? null,
      postal_code: (row.postal_code as string | null) ?? null,
      country_code: (row.country_code as string | null) ?? null,
      country_name: (row.country_name as string | null) ?? null,
      region_code: (row.region_code as string | null) ?? null,
    };
    return { ...base, full_address: buildLocationAddress(base) };
  });
}

const buildPhaseViewModels = (items: QuoteViewModelLineItem[]): QuoteViewModelPhase[] => {
  const grouped = new Map<string, QuoteViewModelLineItem[]>();

  for (const item of items) {
    const phaseName = asTrimmedString(item.phase) || 'General';
    const existing = grouped.get(phaseName);
    if (existing) {
      existing.push(item);
    } else {
      grouped.set(phaseName, [item]);
    }
  }

  return Array.from(grouped.entries()).map(([name, phaseItems]) => ({
    name,
    items: phaseItems,
  }));
};

const buildQuoteItemGroupSummary = (
  items: QuoteViewModelLineItem[],
  predicate: (item: QuoteViewModelLineItem) => boolean
): QuoteItemGroupSummary => {
  const filteredItems = items.filter(predicate);
  const subtotal = filteredItems.reduce((sum, item) => sum + toFiniteNumber(item.total_price), 0);
  const tax = filteredItems.reduce((sum, item) => sum + toFiniteNumber(item.tax_amount), 0);

  return {
    items: filteredItems,
    subtotal,
    tax,
    total: subtotal + tax,
  };
};

type QuoteDiscountCadenceSplit = Pick<QuoteDiscountAllocationResult, 'recurringAmount' | 'onetimeAmount'>;

interface ResolvedQuoteDiscounts {
  /** Per-discount cadence split keyed by quote_item_id. */
  splits: Map<string, QuoteDiscountCadenceSplit>;
  /** Per-discount fully-resolved positive amount keyed by quote_item_id. */
  amountsById: Map<string, number>;
  /** Per-discount per-base allocations keyed by quote_item_id. */
  allocationsByDiscountId: Map<string, QuoteDiscountItemAllocation[]>;
  /** Sum of all resolved discounts. */
  totalDiscount: number;
}

/**
 * Resolve each persisted discount row's derived reduction across the eligible
 * base items it targets. Discount cadence fields (`is_recurring`,
 * `billing_frequency`) are deliberately ignored here: a targeted discount is
 * classified by the cadence of the base items it actually reduces, so legacy
 * discounts persisted with `false`/null cadence land on the correct group.
 */
function resolveQuoteItemDiscounts(
  rawItems: NonNullable<IQuote['quote_items']>[number][]
): ResolvedQuoteDiscounts {
  const allocation = allocateIncludedQuoteDiscounts(rawItems, (item) => item.quote_item_id);
  const splits = new Map<string, QuoteDiscountCadenceSplit>();
  const amountsById = new Map<string, number>();
  const allocationsByDiscountId = new Map<string, QuoteDiscountItemAllocation[]>();
  for (const result of allocation.discounts) {
    splits.set(result.discountId, {
      recurringAmount: result.recurringAmount,
      onetimeAmount: result.onetimeAmount,
    });
    amountsById.set(result.discountId, result.resolvedAmount);
    allocationsByDiscountId.set(result.discountId, result.allocations);
  }

  return { splits, amountsById, allocationsByDiscountId, totalDiscount: allocation.totalDiscount };
}

/**
 * Build the recurring/one-time collections templates iterate over.
 *
 * Base items keep their own cadence membership and row amounts. Discount rows
 * are placed into the cadence group(s) their derived allocation actually
 * reduces, each entry carrying the (negative) allocated amount so the amount
 * column and the group subtotal agree. A discount split across both cadences
 * therefore appears once per group with its per-cadence share.
 */
function buildCadenceCollections(
  lineItems: QuoteViewModelLineItem[],
  discountSplits: Map<string, QuoteDiscountCadenceSplit>
): { recurring: QuoteViewModelLineItem[]; onetime: QuoteViewModelLineItem[] } {
  const recurring: QuoteViewModelLineItem[] = [];
  const onetime: QuoteViewModelLineItem[] = [];

  const discountCopy = (source: QuoteViewModelLineItem, amount: number, isRecurring: boolean): QuoteViewModelLineItem => ({
    ...source,
    is_recurring: isRecurring,
    billing_frequency: isRecurring ? source.billing_frequency : null,
    quantity: 1,
    unit_price: -amount,
    total_price: -amount,
    net_amount: -amount,
    tax_amount: 0,
  });

  for (const item of lineItems) {
    if (item.is_discount) {
      const split = discountSplits.get(item.quote_item_id);
      if (!split) continue;
      if (split.recurringAmount > 0) {
        recurring.push(discountCopy(item, split.recurringAmount, true));
      }
      if (split.onetimeAmount > 0) {
        onetime.push(discountCopy(item, split.onetimeAmount, false));
      }
      continue;
    }

    if (item.is_recurring === true) {
      recurring.push(item);
    } else {
      onetime.push(item);
    }
  }

  return { recurring, onetime };
}

/**
 * Summaries count only items that actually contribute to the quote: included
 * base rows (required rows regardless of selection, optional rows only while
 * selected) plus the negative discount entries that reduce each group.
 */
const buildQuoteGroupSummary = (items: QuoteViewModelLineItem[]): QuoteItemGroupSummary => {
  const counted = items.filter((item) => item.is_discount || isQuoteItemIncluded(item));
  const subtotal = counted.reduce((sum, item) => sum + toFiniteNumber(item.total_price), 0);
  const tax = counted.reduce((sum, item) => sum + toFiniteNumber(item.tax_amount), 0);

  return {
    items,
    subtotal,
    tax,
    total: subtotal + tax,
  };
};

type CadenceBaseMeta = { cadenceKey: string; pending: boolean };

/**
 * Per-cadence bands for the grouped template.
 *
 * Included bases (required rows and selected optional rows) and the discount
 * allocations that land on them form the base bands (`groups_by_cadence`);
 * pending add-ons (optional rows not selected) form the "Optional (if
 * selected)" bands (`groups_by_cadence_with_optionals`). Discounts allocate
 * only across included bases, and an allocation is attributed to a band by
 * the cadence of the base item it reduces (never by the discount row's own
 * persisted cadence), so a whole-quote discount spanning monthly, annual and
 * one-time bases splits exactly and no band can go below zero.
 *
 * Only non-empty bands are emitted, in canonical cadence order. Both
 * collections are the same `QuoteViewModelCadenceGroup` shape: a group in
 * `groups_by_cadence` also carries its optional sub-bucket when it has one.
 *
 * `customBandNames` carries the quote's own section titles keyed by cadence.
 * A title replaces that band's vocabulary name (and is flagged so the document
 * localization keeps the author's wording); a blank one changes nothing.
 */
function buildCadenceGroups(
  lineItems: QuoteViewModelLineItem[],
  discountAllocations: Map<string, QuoteDiscountItemAllocation[]>,
  baseMeta: Map<string, CadenceBaseMeta>,
  customBandNames: Record<string, string | null> = {},
  ifSelectedTaxById: Map<string, number> = new Map(),
): { groups: QuoteViewModelCadenceGroup[]; optionalGroups: QuoteViewModelCadenceGroup[] } {
  const groupsByKey = new Map<string, QuoteViewModelCadenceGroup>();

  const ensureGroup = (cadenceKey: string): QuoteViewModelCadenceGroup => {
    let group = groupsByKey.get(cadenceKey);
    if (!group) {
      const customName = customBandNames[cadenceKey] || null;
      const name = customName ?? cadenceDefaultName(cadenceKey);
      group = {
        cadence_key: cadenceKey,
        name,
        total_label: `${name} Total`,
        is_recurring: isRecurringCadenceKey(cadenceKey),
        items: [],
        subtotal: 0,
        tax: 0,
        total: 0,
        optional_items: [],
        optional_subtotal: 0,
        optional_tax: 0,
        optional_total: 0,
      };
      if (customName) group.name_is_custom = true;
      groupsByKey.set(cadenceKey, group);
    }
    return group;
  };

  const discountCopy = (
    source: QuoteViewModelLineItem,
    amount: number,
    cadenceKey: string,
  ): QuoteViewModelLineItem => ({
    ...source,
    is_recurring: isRecurringCadenceKey(cadenceKey),
    billing_frequency: isRecurringCadenceKey(cadenceKey) ? cadenceKey : null,
    quantity: 1,
    unit_price: -amount,
    total_price: -amount,
    net_amount: -amount,
    tax_amount: 0,
  });

  // Included and pending base rows, grouped by their own cadence.
  for (const item of lineItems) {
    if (item.is_discount) continue;
    const group = ensureGroup(resolveCadenceKey(item));
    if (isPendingOptional(item)) {
      group.optional_items.push(item);
    } else {
      group.items.push(item);
    }
  }

  // Aggregate each discount's per-base allocations into one row per
  // (discount, band, included/pending) so a discount spanning several bases in
  // one band renders once, mirroring the legacy recurring/one-time split.
  const aggregated = new Map<
    string,
    { source: QuoteViewModelLineItem; amount: number; pending: boolean; cadenceKey: string }
  >();
  for (const item of lineItems) {
    if (!item.is_discount) continue;
    const allocations = discountAllocations.get(item.quote_item_id);
    if (!allocations || allocations.length === 0) continue;
    for (const allocation of allocations) {
      const meta = baseMeta.get(allocation.baseItemId);
      if (!meta) continue;
      const key = `${item.quote_item_id}::${meta.cadenceKey}::${meta.pending ? 'opt' : 'req'}`;
      const existing = aggregated.get(key);
      if (existing) {
        existing.amount += allocation.amount;
      } else {
        aggregated.set(key, {
          source: item,
          amount: allocation.amount,
          pending: meta.pending,
          cadenceKey: meta.cadenceKey,
        });
      }
    }
  }

  for (const entry of aggregated.values()) {
    if (entry.amount <= 0) continue;
    const group = ensureGroup(entry.cadenceKey);
    const row = discountCopy(entry.source, entry.amount, entry.cadenceKey);
    if (entry.pending) group.optional_items.push(row);
    else group.items.push(row);
  }

  for (const group of groupsByKey.values()) {
    group.subtotal = group.items.reduce((sum, item) => sum + toFiniteNumber(item.total_price), 0);
    group.tax = group.items.reduce((sum, item) => sum + toFiniteNumber(item.tax_amount), 0);
    group.total = group.subtotal + group.tax;
    group.optional_subtotal = group.optional_items.reduce((sum, item) => sum + toFiniteNumber(item.total_price), 0);
    group.optional_tax = group.optional_items.reduce((sum, item) => sum + (ifSelectedTaxById.get(item.quote_item_id) ?? 0), 0);
    group.optional_total = group.optional_subtotal + group.optional_tax;
  }

  const ordered = Array.from(groupsByKey.values())
    .filter((group) => group.items.length > 0 || group.optional_items.length > 0)
    .sort((left, right) => compareCadenceKeys(left.cadence_key, right.cadence_key));

  return {
    groups: ordered.filter((group) => group.items.length > 0),
    optionalGroups: ordered.filter((group) => group.optional_items.length > 0),
  };
}

/** Internal provenance is stored with the render snapshot and stripped before serialization. */
export type QuoteRenderViewModel = QuoteViewModel & { clientEmailSource?: QuoteClientEmailSource };

export function projectQuoteViewModel(
  viewModel: QuoteRenderViewModel, redactedFields: readonly string[] = [],
): QuoteViewModel | null {
  const { clientEmailSource, ...record } = viewModel;
  return createRecordProjectionPolicy(redactedFields, QUOTE_RECORD_SOURCE)
    .project(record, quoteRenderRecordSource(clientEmailSource)) as QuoteViewModel | null;
}

async function fetchClientParty(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientId?: string | null
): Promise<{ party: QuoteViewModelParty; emailSource: QuoteClientEmailSource } | null> {
  if (!clientId) {
    return null;
  }

  const db = tenantDb(knexOrTrx, tenant);
  const query = db.table('clients as c');
  db.tenantJoin(query, 'client_locations as cl', 'c.client_id', 'cl.client_id', {
    type: 'left',
    on(join) {
      join.andOn(function preferredLocation() {
        this.on('cl.is_billing_address', '=', knexOrTrx.raw('true'))
          .orOn('cl.is_default', '=', knexOrTrx.raw('true'));
      });
    },
  });

  const client = await query
    .select(
      'c.client_name',
      'c.billing_email',
      'cl.phone',
      'cl.email',
      'cl.address_line1',
      'cl.address_line2',
      'cl.address_line3',
      'cl.city',
      'cl.state_province',
      'cl.postal_code',
      'cl.country_name'
    )
    .where({ 'c.client_id': clientId })
    .orderByRaw('cl.is_billing_address DESC NULLS LAST, cl.is_default DESC NULLS LAST')
    .first<Record<string, unknown>>();

  if (!client) {
    return null;
  }

  const logoUrl = await getClientDocumentLogoUrl(clientId, tenant).catch(() => null);

  const billingEmail = asTrimmedString(client.billing_email);
  return {
    emailSource: billingEmail ? 'billing' : 'location',
    party: {
      name: asTrimmedString(client.client_name) || 'Client',
      address: buildAddress(client),
      email: billingEmail || asTrimmedString(client.email) || null,
      phone: asTrimmedString(client.phone) || null,
      logo_url: logoUrl || null,
    },
  };
}

async function fetchContactParty(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  contactId?: string | null
): Promise<QuoteViewModelParty | null> {
  if (!contactId) {
    return null;
  }

  const db = tenantDb(knexOrTrx, tenant);
  const contact = await db.table<Record<string, unknown>>('contacts')
    .select('full_name', 'email')
    .where({ contact_name_id: contactId })
    .first<Record<string, unknown>>();

  if (!contact) {
    return null;
  }

  let phoneNumber: string | null = null;
  const hasContactPhoneNumbersTable = await knexOrTrx.schema.hasTable('contact_phone_numbers');
  if (hasContactPhoneNumbersTable) {
    const phoneRecord = await db.table<Record<string, unknown>>('contact_phone_numbers')
      .select('phone_number')
      .where({ contact_name_id: contactId })
      .orderBy('is_default', 'desc')
      .orderBy('display_order', 'asc')
      .first<Record<string, unknown>>();

    phoneNumber = asTrimmedString(phoneRecord?.phone_number) || null;
  }

  return {
    name: asTrimmedString(contact.full_name) || 'Contact',
    email: asTrimmedString(contact.email) || null,
    phone: phoneNumber,
    address: null,
    logo_url: null,
  };
}

// fetchTenantParty is now imported from './tenantPartyAdapter' and used directly
// as its return type (TenantParty) is compatible with QuoteViewModelParty.

export interface AcceptedByIdentity {
  /** `quotes.accepted_by`: a users.user_id (portal client user or MSP user). */
  acceptedBy?: string | null;
  /** The name typed at acceptance, when the signer typed one. */
  signerName?: string | null;
  /** The signer's contact, for acceptances made through an emailed link. */
  signerContactId?: string | null;
}

/**
 * The one resolver behind `accepted_by_name` — the quote document binding and
 * the quote detail screen both call it. Order: the name the signer typed, then
 * the signer's contact, then the accepting user (through that user's contact
 * when it has one, as portal client users do, else the user's own name).
 */
export async function resolveQuoteAcceptedByName(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  identity: AcceptedByIdentity
): Promise<string | null> {
  const typedName = asTrimmedString(identity.signerName);
  if (typedName) return typedName;

  if (!identity.signerContactId && !identity.acceptedBy) return null;

  try {
    const db = tenantDb(knexOrTrx, tenant);
    const contactName = async (contactId: string): Promise<string | null> => {
      const contact = await db.table<{ full_name?: string }>('contacts')
        .select('full_name')
        .where('contact_name_id', contactId)
        .first();
      return asTrimmedString(contact?.full_name) || null;
    };

    if (identity.signerContactId) {
      const name = await contactName(identity.signerContactId);
      if (name) return name;
    }

    if (identity.acceptedBy) {
      const user = await db.table<{ first_name?: string; last_name?: string; contact_id?: string | null }>('users')
        .select('first_name', 'last_name', 'contact_id')
        .where('user_id', identity.acceptedBy)
        .first();
      if (user?.contact_id) {
        const name = await contactName(user.contact_id);
        if (name) return name;
      }
      if (user) {
        const name = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
        if (name) return name;
      }
    }
  } catch {
    // Non-blocking — return null on any lookup error
  }

  return null;
}

async function loadRecordedAcceptanceForName(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quote: IQuote
): Promise<QuoteAcceptanceDetails | null> {
  if (!quote.accepted_at) {
    return null;
  }
  try {
    return await loadQuoteAcceptance(knexOrTrx, tenant, quote.quote_id);
  } catch {
    // Non-blocking: fall back to quotes.accepted_by.
    return null;
  }
}

export async function mapLoadedQuoteToViewModel(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quote: IQuote,
  options: { acceptance?: QuoteAcceptanceDetails | null } = {}
): Promise<QuoteRenderViewModel> {
  // `acceptance` stamps the signed copy; only the signed-copy render passes it.
  // Every other render still names the signer: the recorded decision is the
  // only place a contact who accepted through an emailed link appears.
  const acceptance = options.acceptance ?? null;
  const signer = acceptance ?? (await loadRecordedAcceptanceForName(knexOrTrx, tenant, quote));
  const rawItems = quote.quote_items ?? [];
  const locationIds = Array.from(
    new Set(
      rawItems
        .map((item) => item.location_id)
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
    ),
  );

  const [client, contact, tenantParty, acceptedByName, locations] = await Promise.all([
    fetchClientParty(knexOrTrx, tenant, quote.client_id),
    fetchContactParty(knexOrTrx, tenant, quote.contact_id),
    fetchTenantParty(knexOrTrx, tenant),
    resolveQuoteAcceptedByName(knexOrTrx, tenant, {
      acceptedBy: quote.accepted_by,
      signerName: signer?.signerName,
      signerContactId: signer?.signerContactId,
    }),
    fetchQuoteItemLocations(knexOrTrx, tenant, quote.client_id, locationIds),
  ]);

  const locationsById = new Map<string, QuoteViewModelLocation>();
  for (const location of locations) {
    locationsById.set(location.id, location);
  }

  const mappedItems = rawItems.map((item) => mapQuoteItemToViewModel(item, locationsById));

  // "Optional (if selected)" tax comes from the engine, resolved for the row's
  // own amount: a pending row persists tax_amount 0, so its would-be tax is
  // never derived here.
  const pendingRows = rawItems.filter((item) => !item.is_discount && isPendingOptional(item));
  const ifSelectedTaxById = new Map<string, number>();
  if (pendingRows.length > 0) {
    const resolvedIfSelected = await resolveItemTaxesIfIncluded(
      knexOrTrx,
      tenant,
      quote as Parameters<typeof resolveItemTaxesIfIncluded>[2],
      pendingRows as unknown as Parameters<typeof resolveItemTaxesIfIncluded>[3],
    );
    for (const [id, resolved] of resolvedIfSelected) ifSelectedTaxById.set(id, resolved.taxAmount);
  }
  const resolvedDiscounts = resolveQuoteItemDiscounts(rawItems);

  const baseMeta = new Map<string, CadenceBaseMeta>();
  for (const item of mappedItems) {
    if (item.is_discount) continue;
    baseMeta.set(item.quote_item_id, {
      cadenceKey: resolveCadenceKey(item),
      pending: isPendingOptional(item),
    });
  }

  // The general collection keeps discount rows positive but shows each at its
  // derived resolved amount (a legacy $40 row on a $25 base renders $25, an
  // unmatched row renders $0), so displayed rows, group totals, and the
  // overall totals below all tell the same derived story.
  const lineItems = mappedItems.map((item) => {
    if (!item.is_discount) return item;
    const resolvedAmount = resolvedDiscounts.amountsById.get(item.quote_item_id) ?? 0;
    return {
      ...item,
      quantity: 1,
      unit_price: resolvedAmount,
      total_price: resolvedAmount,
      net_amount: resolvedAmount,
      tax_amount: 0,
    };
  });

  const cadenceCollections = buildCadenceCollections(lineItems, resolvedDiscounts.splits);
  const recurringSummary = buildQuoteGroupSummary(cadenceCollections.recurring);
  const onetimeSummary = buildQuoteGroupSummary(cadenceCollections.onetime);
  const serviceSummary = buildQuoteItemGroupSummary(lineItems, (item) => item.service_item_kind === 'service');
  const productSummary = buildQuoteItemGroupSummary(lineItems, (item) => item.service_item_kind === 'product');
  // The grouped layout's band headings are data-driven, so the quote's own
  // section titles rename the monthly and one-time bands here rather than in
  // the template AST. Other cadences keep their vocabulary name.
  const cadenceGroups = buildCadenceGroups(lineItems, resolvedDiscounts.allocationsByDiscountId, baseMeta, {
    [QUOTE_CADENCE_MONTHLY]: quote.recurring_section_title?.trim() || null,
    [QUOTE_CADENCE_ONE_TIME]: quote.onetime_section_title?.trim() || null,
  }, ifSelectedTaxById);

  // Overall financials are derived from the same included bases and resolved
  // discounts the groups show, through the shared `summarizeQuoteTotals`:
  // required rows and selected optional rows are the total; pending (unselected
  // optional) add-ons are reported separately as "Optional if selected" with
  // the tax they would carry. Legacy quotes saved under the old positive-sum
  // rules may carry a discount_total/total_amount that no longer matches the
  // derived allocation (unmatched targets, oversized discounts). Presenting
  // the persisted values next to derived groups was internally inconsistent
  // ($0 grouped total beside a -$15 overall total), so the view model reports
  // derived figures everywhere. A later save recalculates the stored row the
  // same way (`recalculateQuoteFinancials` shares this derivation).
  const totals = summarizeQuoteTotals(rawItems, {
    amountOf: (item) => toFiniteNumber(item.total_price),
    // Included rows: the persisted engine figure. Pending optional rows: the engine's if-selected figure.
    taxOf: (item) => (isQuoteItemIncluded(item)
      ? toFiniteNumber(item.tax_amount)
      : (ifSelectedTaxById.get(item.quote_item_id) ?? 0)),
    discountTotal: resolvedDiscounts.totalDiscount,
  });

  return {
    quote_id: quote.quote_id,
    quote_number: quote.quote_number ?? `Draft ${quote.quote_id}`,
    title: quote.title,
    description: quote.description ?? null,
    scope_of_work: quote.description ?? null,
    quote_date: toDateOnlyString(quote.quote_date),
    valid_until: toDateOnlyString(quote.valid_until),
    status: quote.status ?? null,
    version: Number(quote.version ?? 1),
    po_number: quote.po_number ?? null,
    recurring_section_title: quote.recurring_section_title?.trim() || null,
    onetime_section_title: quote.onetime_section_title?.trim() || null,
    currency_code: quote.currency_code,
    subtotal: totals.subtotal,
    discount_total: totals.discount_total,
    tax: totals.tax,
    total_amount: totals.total_amount,
    terms_and_conditions: quote.terms_and_conditions ?? null,
    terms_and_conditions_block: quote.terms_and_conditions_block ?? null,
    terms_and_conditions_rich: quote.terms_and_conditions_block ?? quote.terms_and_conditions ?? null,
    client_notes: quote.client_notes ?? null,
    client_id: quote.client_id ?? null,
    contact_id: quote.contact_id ?? null,
    client: client?.party ?? null,
    clientEmailSource: client?.emailSource,
    contact,
    tenant: tenantParty,
    line_items: lineItems,
    recurring_items: recurringSummary.items,
    onetime_items: onetimeSummary.items,
    service_items: serviceSummary.items,
    product_items: productSummary.items,
    recurring_subtotal: recurringSummary.subtotal,
    recurring_tax: recurringSummary.tax,
    recurring_total: recurringSummary.total,
    onetime_subtotal: onetimeSummary.subtotal,
    onetime_tax: onetimeSummary.tax,
    onetime_total: onetimeSummary.total,
    service_subtotal: serviceSummary.subtotal,
    service_tax: serviceSummary.tax,
    service_total: serviceSummary.total,
    product_subtotal: productSummary.subtotal,
    product_tax: productSummary.tax,
    product_total: productSummary.total,
    phases: buildPhaseViewModels(lineItems),
    groups_by_location: buildLocationGroups(lineItems),
    groups_by_cadence: cadenceGroups.groups,
    groups_by_cadence_with_optionals: cadenceGroups.optionalGroups,
    optional_subtotal: totals.optional_subtotal,
    optional_tax: totals.optional_tax,
    optional_total: totals.optional_total,
    has_multiple_locations: locationsById.size >= 2,
    accepted_by_name: acceptedByName,
    accepted_at: acceptance ? toAcceptanceIso(acceptance.acceptedAt) : toIsoDateString(quote.accepted_at),
    acceptance: acceptance ? buildQuoteViewModelAcceptance(acceptance, acceptedByName) : null,
  };
}

export async function mapDbQuoteToViewModel(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
  options: { acceptance?: QuoteAcceptanceDetails | null } = {}
): Promise<QuoteRenderViewModel | null> {
  const quote = await Quote.getById(knexOrTrx, tenant, quoteId);

  if (!quote) {
    return null;
  }

  return mapLoadedQuoteToViewModel(knexOrTrx, tenant, quote, options);
}
