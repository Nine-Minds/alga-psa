import type { TicketCandidate } from '@alga-psa/authorization/ticketRecordAuthorization';
import type { IQuote } from '@alga-psa/types';
import type { QuoteActionDecision } from '@alga-psa/authorization/quoteActionAuthorization';
import { z } from 'zod';
import type { Knex } from 'knex';
import { isSupportedCurrency } from '@alga-psa/core/formatters';
import type { OpportunityCloseRefusal } from '@alga-psa/types';

/**
 * Input and result of the ordered-quote import: one quote the client already ordered in an outside
 * quoting tool. The schema is the one contract for server callers and for
 * POST /api/v1/quotes/import-ordered. Unknown keys are refused, so a caller learns that a field was
 * not stored; new optional fields (a line image URL, for example) can be added without breaking anyone.
 */

const uuid = z.string().guid();
const optionalText = (max: number) => z.string().trim().max(max).optional().nullable().transform((value) => value || null);
const minorUnits = z.number().int('must be an integer in minor units (e.g. cents)').min(0);

export const ORDERED_QUOTE_BILLING_FREQUENCIES = [
  'weekly', 'bi-weekly', 'monthly', 'quarterly', 'semi-annually', 'annually',
] as const;

/** Clock difference tolerated between the source system and this server. */
const ACCEPTED_AT_SKEW_MS = 5 * 60_000;

const discountSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('percentage'),
    percentage: z.number().gt(0).max(100),
    description: optionalText(1000),
  }).strict(),
  z.object({
    type: z.literal('fixed'),
    /** Amount off the whole line, or off the whole order for the order's own discount, in minor units. */
    amount: z.number().int('must be an integer in minor units (e.g. cents)').min(1),
    description: optionalText(1000),
  }).strict(),
]);

const productDescriptorSchema = z.object({
  name: z.string().trim().min(1).max(255),
  sku: optionalText(255),
  mpn: optionalText(255),
  /** Same meaning as the line's `cost`, which wins when both are sent. Never stored on the catalog. */
  cost: minorUnits.optional().nullable(),
  vendor: optionalText(255),
  manufacturer: optionalText(255),
  serialized: z.boolean().default(false),
}).strict();

const lineSchema = z.object({
  service_id: uuid.optional().nullable(),
  product: productDescriptorSchema.optional().nullable(),
  /** A free-text line (labour, a setup fee) that is no catalog item. One-time only; it stays on the quote. */
  custom: z.literal(true).optional(),
  description: z.string().trim().min(1).max(1000),
  quantity: z.number().int().min(1),
  unit_price: minorUnits,
  cost: minorUnits.optional().nullable(),
  discount: discountSchema.optional().nullable(),
  is_recurring: z.boolean().default(false),
  billing_frequency: z.enum(ORDERED_QUOTE_BILLING_FREQUENCIES).optional().nullable(),
}).strict();

const optionsSchema = z.object({
  one_time_products: z.enum(['sales_order', 'ticket_materials', 'project_materials', 'none']).default('none'),
  ticket_id: uuid.optional().nullable(),
  /** Instead of `ticket_id`: a ticket opened for this order, together with its materials. */
  new_ticket: z.object({
    board_id: uuid,
    /** The order's title when left out. */
    title: z.string().trim().min(1).max(255).optional().nullable(),
  }).strict().optional().nullable(),
  project_id: uuid.optional().nullable(),
  recurring_lines: z.enum(['draft_contract', 'none']).default('none'),
  create_missing_products: z.boolean().default(false),
  product_service_type_id: uuid.optional().nullable(),
  win_opportunity: z.boolean().default(false),
}).strict();

export const orderedQuoteImportSchema = z.object({
  source: z.object({
    system: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,49}$/, 'must be a lowercase key such as "salesbuildr"'),
    external_quote_id: z.string().trim().min(1).max(255),
    external_number: optionalText(255),
    url: z.string().url().max(2000)
      .refine((value) => /^https?:\/\//i.test(value), 'must be an http or https URL')
      .optional().nullable(),
  }).strict(),
  client_id: uuid,
  contact_id: uuid.optional().nullable(),
  opportunity_id: uuid.optional().nullable(),
  currency_code: z.string().trim().toUpperCase().refine(isSupportedCurrency, 'is not a supported currency'),
  title: z.string().trim().min(1).max(500),
  po_number: optionalText(255),
  /** When the client accepted, with a UTC offset. */
  accepted_at: z.string().datetime({ offset: true }),
  accepted_by: z.object({
    name: optionalText(255),
    email: z.string().trim().email().max(320).optional().nullable(),
  }).strict().refine((value) => Boolean(value.name || value.email), 'needs a name or an email'),
  lines: z.array(lineSchema).min(1).max(500),
  /** Off the whole order, on top of the discounts of its lines. */
  discount: discountSchema.optional().nullable(),
  options: optionsSchema.default({
    one_time_products: 'none',
    recurring_lines: 'none',
    create_missing_products: false,
    win_opportunity: false,
  }),
}).strict().superRefine((value, ctx) => {
  const issue = (path: Array<string | number>, message: string) => ctx.addIssue({ code: 'custom', path, message });
  const { options } = value;

  if (new Date(value.accepted_at).getTime() > Date.now() + ACCEPTED_AT_SKEW_MS) {
    issue(['accepted_at'], 'cannot be in the future');
  }
  if (options.one_time_products === 'ticket_materials') {
    if (Boolean(options.ticket_id) === Boolean(options.new_ticket)) {
      issue(['options', 'ticket_id'], 'or new_ticket, exactly one of them, is required with one_time_products "ticket_materials"');
    }
  } else {
    if (options.ticket_id) issue(['options', 'ticket_id'], 'is only used with one_time_products "ticket_materials"');
    if (options.new_ticket) issue(['options', 'new_ticket'], 'is only used with one_time_products "ticket_materials"');
  }
  if ((options.one_time_products === 'project_materials') !== Boolean(options.project_id)) {
    issue(['options', 'project_id'], 'is required with one_time_products "project_materials", and only then');
  }
  if (options.create_missing_products && !options.product_service_type_id) {
    issue(['options', 'product_service_type_id'], 'is required when create_missing_products is true');
  }
  if (options.win_opportunity && !value.opportunity_id) {
    issue(['options', 'win_opportunity'], 'needs an opportunity_id');
  }

  let orderNet = 0;
  value.lines.forEach((line, index) => {
    if ([line.service_id, line.product, line.custom].filter(Boolean).length !== 1) {
      issue(['lines', index], 'needs exactly one of service_id, product and custom');
    }
    if (line.custom && line.is_recurring) {
      issue(['lines', index, 'custom'], 'cannot be recurring: a contract bills recurring lines on a catalog item');
    }
    if (line.is_recurring !== Boolean(line.billing_frequency)) {
      issue(['lines', index, 'billing_frequency'], 'is required on a recurring line, and only there');
    }
    const gross = line.quantity * line.unit_price;
    if (!Number.isSafeInteger(gross)) {
      issue(['lines', index, 'unit_price'], 'makes the line total too large');
    }
    if (line.discount?.type === 'fixed' && line.discount.amount > gross) {
      issue(['lines', index, 'discount', 'amount'], 'is larger than the line total');
    }
    orderNet += gross - (line.discount?.type === 'fixed' ? line.discount.amount
      : line.discount ? Math.round((gross * line.discount.percentage) / 100) : 0);
  });
  if (value.discount?.type === 'fixed' && value.discount.amount > orderNet) {
    issue(['discount', 'amount'], 'is larger than the order total');
  }
});

export type OrderedQuoteImportInput = z.input<typeof orderedQuoteImportSchema>;
export type ParsedOrderedQuote = z.output<typeof orderedQuoteImportSchema>;
export type OrderedQuoteLine = ParsedOrderedQuote['lines'][number];
export type OrderedQuoteOptions = ParsedOrderedQuote['options'];

export type OrderedQuoteImportErrorCode = 'validation' | 'forbidden' | 'not_found' | 'conflict';

/** A refusal the caller can act on. A previously committed import can still be resumed. */
export class OrderedQuoteImportError extends Error {
  constructor(
    public readonly code: OrderedQuoteImportErrorCode,
    message: string,
    /** Path into the input, e.g. ['lines', 2, 'product', 'sku']. */
    public readonly path: Array<string | number> = [],
  ) {
    super(message);
    this.name = 'OrderedQuoteImportError';
  }
}

/**
 * Who the import runs as. Required, so no caller can skip the checks: the service asks it for every
 * permission the chosen options need before the first write, and again on a repeat.
 */
export interface OrderedQuoteImportAuthorizer {
  hasPermission(resource: string, action: string): Promise<boolean>;
  /** Record-level access, on top of the resource permission. */
  canUpdateTicket(conn: Knex | Knex.Transaction, ticketId: string): Promise<boolean>;
  authorizeTicketCandidate(trx: Knex.Transaction, candidate: TicketCandidate): Promise<void>;
  canUpdateProject(conn: Knex | Knex.Transaction, projectId: string): Promise<boolean>;
  authorizeQuote(conn: Knex.Transaction, action: 'create' | 'update' | 'convert' | 'link', quote: Partial<IQuote>):
    Promise<Pick<QuoteActionDecision, 'allowed' | 'subject'>>;
  canReadQuote(conn: Knex | Knex.Transaction, quoteId: string): Promise<boolean>;
}

export type ImportStepName = 'contract' | 'products' | 'opportunity';
export type ImportStepStatus = 'done' | 'not_requested' | 'nothing_to_do' | 'not_done';

export interface ImportedMaterial {
  material_id: string;
  quote_item_id: string;
  service_id: string;
  quantity: number;
  rate: number;
}

/** Why a step did what it did, for a caller that explains it in its own words. */
export type ImportStepCode =
  | 'quote_changed' | 'frequency_not_allowed' | 'already_invoiced' | 'already_on_sales_order' | 'lines_refused'
  | 'already_won' | 'opportunity_missing' | 'opportunity_closed' | 'close_gate_refused' | 'failed' | 'not_attempted';

/** What one follow-up step did. Saved with its records, in the same transaction. */
export interface ImportStepOutcome {
  status: ImportStepStatus;
  code?: ImportStepCode;
  reason?: string;
  /** With `close_gate_refused`: what the gate asks for, if it says so in a translatable way. */
  refusal?: OpportunityCloseRefusal;
  contract_id?: string;
  so_id?: string;
  so_number?: string | null;
  materials?: ImportedMaterial[];
  /** The ticket opened for the order (`options.new_ticket`). */
  ticket_id?: string;
  ticket_number?: string;
  /** Product lines this step could not convert, by quote item id. */
  refused_lines?: Record<string, { code: string; reason: string }>;
}

/** A product the import added to the catalog. It has no catalog price until somebody sets one. */
export interface ImportedProduct {
  line: number;
  service_id: string;
  name: string;
  sku: string | null;
  needs: 'catalog_price';
  /** What this client was quoted, for reference. Not stored on the catalog. */
  quoted_unit_price: number;
  currency_code: string;
}

export interface UnconvertedLine {
  line: number;
  quote_item_id: string;
  description: string;
  code: string;
  reason: string;
}

export interface OrderedQuoteImportResult {
  outcome: 'imported' | 'already_imported';
  /** False when a step failed unexpectedly. Send the same quote again to run what is missing. */
  complete: boolean;
  /** On a repeat: the quote sent now is not the one that was imported. Nothing was changed. */
  content_differs: boolean;
  /** On a repeat: other options were sent. The options of the first import are the ones that count. */
  options_differ: boolean;
  source: { system: string; external_quote_id: string; external_number: string | null; url: string | null };
  quote: {
    quote_id: string;
    quote_number: string | null;
    status: string | null;
    currency_code: string;
    subtotal: number;
    discount_total: number;
    tax: number;
    total_amount: number;
  };
  products_created: ImportedProduct[];
  contract: { contract_id: string } | null;
  sales_order: { so_id: string; so_number: string | null } | null;
  /** The ticket opened for the order, when the options asked for a new one. */
  ticket: { ticket_id: string; ticket_number: string } | null;
  materials: Array<ImportedMaterial & { parent_type: 'ticket' | 'project'; parent_id: string }>;
  opportunity: { opportunity_id: string; opportunity_number: string | null; status: string | null } | null;
  steps: Record<ImportStepName, ImportStepOutcome>;
  not_converted: UnconvertedLine[];
  warnings: string[];
}
