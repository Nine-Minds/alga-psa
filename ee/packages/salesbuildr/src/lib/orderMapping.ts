/**
 * Pure: an ordered Salesbuildr quote → the input of AlgaPSA's ordered-quote
 * import. Nothing is guessed: a company, product, quantity or term that cannot
 * be carried over exactly refuses the order with a code the screen explains.
 */
import { toMinorUnits } from '@alga-psa/core/formatters';
import type { SalesbuildrIntakeSettings, SalesbuildrOrderCode } from './contracts';
import type { SalesbuildrQuoteDto } from './client';
import { payloadHash } from './payloads';

interface Named { id: string; name: string | null }

/** What is stored of a quote. `shareLink` opens the customer's view without a login and is never kept. */
export interface QuoteSnapshot {
  id: string;
  number: string | null;
  title: string | null;
  status: string | null;
  approvedAt: string | null;
  poNumber: string | null;
  link: string | null;
  currency: string | null;
  company: Named | null;
  contact: (Named & { email: string | null }) | null;
  opportunity: Named | null;
  approver: { name: string | null; email: string | null; date: string | null } | null;
  items: Array<{
    name: string; description: string | null; quantity: number; price: number | null; cost: number | null; term: string | null;
    setupPrice: number | null; setupCost: number | null; mpn: string | null; manufacturer: string | null;
    product: Named | null;
  }>;
  discount: { name: string | null; type: string; amount: number; percentage: number } | null;
  totals: number[];
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const number = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const plain = (value: unknown): string | null => text(typeof value === 'string' ? value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') : null);
const named = (value: any): Named | null => (value && typeof value.id === 'string' ? { id: value.id, name: text(value.name) } : null);

export function reduceQuote(quote: SalesbuildrQuoteDto): QuoteSnapshot {
  const source = quote as Record<string, any>;
  const contact = named(source.contact);
  const [approver] = Array.isArray(source.approvers) ? source.approvers : [];
  return {
    id: quote.id,
    number: text(source.number),
    title: text(source.title),
    status: text(source.status),
    approvedAt: text(source.approvedAt),
    poNumber: text(source.poNumber),
    link: /^https?:\/\//i.test(source.link ?? '') ? source.link : null,
    // Line prices are in the account's currency, whatever the quote shows the customer.
    currency: text(source.tenantCurrency) ?? text(source.currency),
    company: named(source.company),
    contact: contact ? { ...contact, email: text(source.contact.email) } : null,
    opportunity: named(source.opportunity),
    approver: approver ? { name: text(approver.name), email: text(approver.email), date: text(approver.date) } : null,
    items: (Array.isArray(source.items) ? source.items : []).map((item: any) => ({
      name: text(item.name) ?? text(item.product?.name) ?? 'Item',
      description: plain(item.description),
      quantity: number(item.quantity) ?? 0,
      price: number(item.price),
      cost: number(item.cost),
      term: text(item.term),
      setupPrice: number(item.setupPrice),
      setupCost: number(item.setupCost),
      mpn: text(item.mpn),
      manufacturer: text(item.manufacturer?.name),
      product: named(item.product),
    })),
    discount: source.discount ? {
      name: text(source.discount.name), type: String(source.discount.type),
      amount: number(source.discount.finalAmount) ?? 0, percentage: number(source.discount.finalPercentage) ?? 0,
    } : null,
    totals: (Array.isArray(source.totals) ? source.totals : []).flatMap((total: any) => number(total?.price) ?? []),
  };
}

export const quoteHash = (snapshot: QuoteSnapshot): string => payloadHash(snapshot);

/** An order AlgaPSA cannot import as it stands; `detail` names the record to fix. */
export class OrderMappingError extends Error {
  constructor(public readonly code: SalesbuildrOrderCode, public readonly detail: string | null = null) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'OrderMappingError';
  }
}

/** AlgaPSA ids of the records this quote names, null where there is no link. */
export interface OrderReferences {
  clientId: string | null;
  contactId: string | null;
  opportunityId: string | null;
  serviceIds: ReadonlyMap<string, string>;
}

type BillingFrequency = 'weekly' | 'monthly' | 'quarterly' | 'semi-annually' | 'annually';

interface OrderLine {
  service_id?: string;
  product?: { name: string; sku?: string; mpn?: string; manufacturer?: string };
  custom?: true;
  description: string;
  quantity: number;
  unit_price: number;
  cost?: number;
  is_recurring: boolean;
  billing_frequency?: BillingFrequency;
}

/** Structurally the engine's `OrderedQuoteImportInput`, which this package does not import. */
export interface MappedOrder {
  source: { system: 'salesbuildr'; external_quote_id: string; external_number: string | null; url: string | null };
  client_id: string;
  contact_id: string | null;
  opportunity_id: string | null;
  currency_code: string;
  title: string;
  po_number: string | null;
  accepted_at: string;
  accepted_by: { name: string | null; email: string | null };
  discount: { type: 'percentage'; percentage: number; description: string | null } | { type: 'fixed'; amount: number; description: string | null } | null;
  lines: OrderLine[];
  options: {
    one_time_products: SalesbuildrIntakeSettings['oneTimeProducts'];
    new_ticket: { board_id: string; title: string } | null;
    recurring_lines: SalesbuildrIntakeSettings['recurringLines'];
    create_missing_products: boolean;
    product_service_type_id: string | null;
    win_opportunity: boolean;
  };
}

/** The Salesbuildr item behind each line of the mapped order, by position. */
export interface OrderLineSource {
  name: string;
  /** Null for free text and for a setup fee. */
  product: Named | null;
}

/** Salesbuildr's terms the import has a billing frequency for. Not here: several years, `trial` and `activation`. */
const FREQUENCY: Record<string, { is_recurring: false } | { is_recurring: true; billing_frequency: BillingFrequency }> = {
  'one-time': { is_recurring: false },
  week: { is_recurring: true, billing_frequency: 'weekly' },
  month: { is_recurring: true, billing_frequency: 'monthly' },
  quarter: { is_recurring: true, billing_frequency: 'quarterly' },
  '6-month': { is_recurring: true, billing_frequency: 'semi-annually' },
  year: { is_recurring: true, billing_frequency: 'annually' },
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function mapOrder(
  quote: QuoteSnapshot,
  references: OrderReferences,
  settings: SalesbuildrIntakeSettings,
  now: Date,
  /** Description of a setup fee, in the language of the customer who reads the quote. */
  setupLabel: (item: string) => string,
): { order: MappedOrder; sources: OrderLineSource[]; warnings: SalesbuildrOrderCode[] } {
  const warnings: SalesbuildrOrderCode[] = [];
  const sources: OrderLineSource[] = [];
  if (!references.clientId) throw new OrderMappingError('unknown_company', quote.company?.name ?? quote.company?.id ?? null);
  const currency = quote.currency ?? '';
  const minor = (value: number) => toMinorUnits(value, 'en-US', currency || 'USD');

  const lines = quote.items.filter((item) => item.quantity !== 0).flatMap((item): OrderLine[] => {
    if (!Number.isInteger(item.quantity) || item.quantity < 0) throw new OrderMappingError('fractional_quantity', `${item.name} × ${item.quantity}`);
    if (item.price === null || item.price < 0) throw new OrderMappingError('invalid_price', item.name);
    const frequency = FREQUENCY[item.term?.toLowerCase() ?? ''];
    if (!frequency) throw new OrderMappingError('unknown_term', `${item.name}: ${item.term ?? '—'}`);
    // A contract bills recurring lines on a catalog item, so free text cannot recur.
    if (frequency.is_recurring && !item.product) throw new OrderMappingError('recurring_free_text', item.name);
    const serviceId = item.product ? references.serviceIds.get(item.product.id) : undefined;
    const line: OrderLine = {
      // A line nobody picked from the catalog has no product to look for.
      ...(serviceId ? { service_id: serviceId }
        : item.product ? { product: { name: item.name.slice(0, 255), ...(item.mpn ? { sku: item.mpn } : {}), ...(item.manufacturer ? { manufacturer: item.manufacturer } : {}) } }
          : { custom: true as const }),
      description: (item.description && item.description !== item.name ? `${item.name} - ${item.description}` : item.name).slice(0, 1000),
      quantity: item.quantity,
      unit_price: minor(item.price),
      ...(item.cost !== null && item.cost >= 0 ? { cost: minor(item.cost) } : {}),
      ...frequency,
    };
    if (line.product && !item.mpn && !settings.createMissingProducts) throw new OrderMappingError('unknown_product', item.name);
    sources.push({ name: item.name, product: item.product });
    if (!item.setupPrice || item.setupPrice < 0) return [line];
    sources.push({ name: item.name, product: null });
    return [line, {
      custom: true, description: setupLabel(item.name).slice(0, 1000), quantity: item.quantity, unit_price: minor(item.setupPrice),
      ...(item.setupCost !== null && item.setupCost >= 0 ? { cost: minor(item.setupCost) } : {}),
      is_recurring: false,
    }];
  });
  if (lines.length === 0) throw new OrderMappingError('no_lines');

  const discount = mapDiscount(quote, minor);
  if (!totalsAgree(quote, lines, discount, minor)) warnings.push('total_mismatch');
  if (quote.contact && !references.contactId) warnings.push('contact_not_linked');
  if (quote.opportunity && !references.opportunityId) warnings.push('opportunity_not_linked');

  const approvedAt = Date.parse(quote.approvedAt ?? quote.approver?.date ?? '');
  const person = quote.approver?.name || quote.approver?.email ? quote.approver : quote.contact;
  const title = (quote.title ?? `Salesbuildr ${quote.number ?? quote.id}`).slice(0, 500);
  return {
    warnings,
    sources,
    order: {
      source: { system: 'salesbuildr', external_quote_id: quote.id, external_number: quote.number, url: quote.link },
      client_id: references.clientId,
      contact_id: references.contactId,
      opportunity_id: references.opportunityId,
      currency_code: currency,
      title,
      po_number: quote.poNumber?.slice(0, 255) ?? null,
      accepted_at: new Date(Number.isFinite(approvedAt) ? Math.min(approvedAt, now.getTime()) : now).toISOString(),
      accepted_by: {
        name: (person?.name ?? quote.company?.name ?? 'Salesbuildr').slice(0, 255),
        email: person?.email && EMAIL.test(person.email) ? person.email : null,
      },
      discount,
      lines,
      options: {
        one_time_products: settings.oneTimeProducts,
        new_ticket: settings.oneTimeProducts === 'ticket_materials' && settings.ticketBoardId
          ? { board_id: settings.ticketBoardId, title: `${quote.number ? `${quote.number}: ` : ''}${title}`.slice(0, 255) } : null,
        recurring_lines: settings.recurringLines,
        create_missing_products: settings.createMissingProducts,
        product_service_type_id: settings.createMissingProducts ? settings.productServiceTypeId : null,
        win_opportunity: settings.winOpportunity && references.opportunityId !== null,
      },
    },
  };
}

function mapDiscount(quote: QuoteSnapshot, minor: (value: number) => number): MappedOrder['discount'] {
  const { discount } = quote;
  if (!discount || (discount.amount <= 0 && discount.percentage <= 0)) return null;
  if (discount.type === 'percentage' && discount.percentage > 0 && discount.percentage <= 1) {
    return { type: 'percentage', percentage: Math.round(discount.percentage * 1e6) / 1e4, description: discount.name };
  }
  const amount = minor(discount.amount);
  return amount > 0 ? { type: 'fixed', amount, description: discount.name } : null;
}

/**
 * The spec does not say whether `price` already carries the line discount, nor
 * what each total covers. Our figures per billing period must therefore appear
 * among Salesbuildr's totals, one by one or added up, before or after the
 * discount; anything else is shown to the admin as a difference to check.
 */
function totalsAgree(quote: QuoteSnapshot, lines: readonly OrderLine[], discount: MappedOrder['discount'], minor: (value: number) => number): boolean {
  if (quote.totals.length === 0) return true;
  const byPeriod = new Map<string, number>();
  for (const line of lines) {
    const period = line.billing_frequency ?? 'once';
    byPeriod.set(period, (byPeriod.get(period) ?? 0) + line.quantity * line.unit_price);
  }
  const gross = [...byPeriod.values()].filter((amount) => amount > 0);
  const sum = gross.reduce((total, amount) => total + amount, 0);
  const off = !discount ? 0 : discount.type === 'fixed' ? discount.amount : Math.round((sum * discount.percentage) / 100);
  const theirs = quote.totals.map(minor);
  const theirSum = theirs.reduce((total, amount) => total + amount, 0);
  const near = (a: number, b: number) => Math.abs(a - b) <= lines.length;
  const listed = (amount: number) => theirs.some((total) => near(total, amount)) || near(theirSum, amount);
  return gross.every(listed) || listed(sum) || listed(sum - off);
}
