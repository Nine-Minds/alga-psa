import { changeQuoteOpportunity } from '@alga-psa/opportunities/lib/changeQuoteOpportunity';
import { QuoteAuthorizationRulesUnavailableError } from '@alga-psa/authorization/quoteActionAuthorization';
/**
 * Ordered-quote import: a quote the client already ordered in an outside quoting tool lands here as
 * an accepted quote, then as a contract, a sales order or materials, and a won opportunity.
 *
 * Two kinds of work, two kinds of transaction:
 *
 * 1. The quote, its products, its lines, the import record and the acceptance are ONE transaction.
 *    Either all of it exists or none of it does.
 * 2. Each follow-up step (contract, then products, then opportunity) is its own transaction that
 *    locks the import record, does the work and saves the outcome. A step is therefore either done
 *    and remembered, or not done at all, and sending the same quote again runs what is missing.
 *
 * A refusal by a business rule (a close gate, a billing frequency the client cannot use, missing
 * stock) is an outcome: it is saved and reported again on a repeat, and the MSP finishes by hand. An
 * unexpected error is not saved, so a repeat tries that step again.
 *
 * Catalog prices and costs are never written here. The quoted price and the supplied cost live on
 * the quote line and on what is converted from it.
 */
import type { Knex } from 'knex';
import { ZodError } from 'zod';
import logger from '@alga-psa/core/logger';
import { localDateForInstant, resolveEffectiveTimeZone, tenantDb, withSavepoint, withTransaction } from '@alga-psa/db';
import { addMaterial, MaterialValidationError } from '@alga-psa/inventory/lib/materials';
import { InsufficientStockError, insufficientStockMessageFrom } from '@alga-psa/inventory/lib/consume';
import { OpportunityCloseRefusedError } from '@alga-psa/opportunities/lib/closeGates';
import { winOpportunityInTransaction } from '@alga-psa/opportunities/lib/opportunityWinCore';
import { isClientCadenceFrequencyNotAllowedError } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import { quoteItemIdsAddedAsMaterials } from '@alga-psa/shared/billingClients/quoteMaterialClaims';
import { resolveQuoteDiscountConversionShares } from '@alga-psa/shared/billingClients/quoteConversionDiscounts';
import { resolveProductServiceIds } from '@alga-psa/shared/billingClients/quoteToContractLines';
import { contactSuppressedTicketCreation } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { resolveEmailLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import { WorkflowEventPublisher } from '@alga-psa/shared/workflow/adapters/workflowEventPublisher';
import type { IQuote, IQuoteItem } from '@alga-psa/types';
import Quote from '../../models/quote';
import QuoteActivity from '../../models/quoteActivity';
import QuoteItem from '../../models/quoteItem';
import { decideQuote } from '../quoteDecisionService';
import { generatePendingQuoteImagePreviews } from '../quoteLineImageService';
import {
  convertQuoteToDraftContract,
  convertQuoteToDraftSalesOrder,
  getSelectedProductOneTimeItems,
  productSalesOrderPrices,
} from '../quoteConversionService';
import { resolveCatalogLines } from './catalogResolution';
import {
  contentHash,
  findImport,
  insertImport,
  lockImport,
  optionsDiffer,
  saveStepOutcome,
  type ImportedLine,
  type ImportMapping,
  type ImportMetadata,
} from './mappingRepository';
import {
  OrderedQuoteImportError,
  orderedQuoteImportSchema,
  type ImportedMaterial,
  type ImportStepName,
  type ImportStepOutcome,
  type OrderedQuoteImportAuthorizer,
  type OrderedQuoteImportInput,
  type OrderedQuoteImportResult,
  type OrderedQuoteOptions,
  type ParsedOrderedQuote,
  type UnconvertedLine,
} from './types';

export interface OrderedQuoteImportContext {
  tenant: string;
  /** The user the import runs as: creator of the quote and of everything converted from it. */
  actingUserId: string;
  authorizer: OrderedQuoteImportAuthorizer;
  /** A connection, not a transaction: the steps commit one by one. */
  knex: Knex;
  /** Include numeric stock counts in insufficient_stock refusals (true only when caller holds inventory:read). */
  includeStockCounts?: boolean;
}

type StepContext = Pick<OrderedQuoteImportContext, 'tenant' | 'actingUserId' | 'includeStockCounts'>;

export async function importOrderedQuote(
  context: OrderedQuoteImportContext,
  input: OrderedQuoteImportInput,
): Promise<OrderedQuoteImportResult> {
  const { knex, tenant } = context;
  if ((knex as { isTransaction?: boolean }).isTransaction) {
    throw new Error('importOrderedQuote commits step by step and cannot run inside a transaction');
  }
  const order = parseOrder(input);
  await requirePermissions(context, IMPORT_PERMISSIONS);

  const existing = await findImport(knex, tenant, order.source);
  if (existing) return repeatImport(context, order, existing);

  await authorizeOptions(context, order.options, order.opportunity_id ?? null, mayCreateSerialized(order));
  let imported: ImportMapping;
  try {
    imported = await withTransaction(knex, (trx) => createAcceptedQuote(trx, context, order));
  } catch (error) {
    // The same quote sent twice at once: the other call committed first, and this one lost on a
    // unique index. Nothing of this call was kept, so it continues as a repeat.
    const winner = await findImport(knex, tenant, order.source);
    if (winner) return repeatImport(context, order, winner);
    throw error;
  }
  return finishImport(context, order, imported, 'imported');
}

function parseOrder(input: OrderedQuoteImportInput): ParsedOrderedQuote {
  try {
    return orderedQuoteImportSchema.parse(input);
  } catch (error) {
    if (error instanceof ZodError) {
      const [first] = error.issues;
      const path = first.path.filter((part): part is string | number => typeof part !== 'symbol');
      throw new OrderedQuoteImportError('validation', `${path.join('.') || 'input'}: ${first.message}`, path);
    }
    throw error;
  }
}

const mayCreateSerialized = (order: ParsedOrderedQuote): boolean =>
  order.options.create_missing_products && order.lines.some((line) => line.product?.serialized);

type RequiredPermission = [resource: string, action: string];

const IMPORT_PERMISSIONS: readonly RequiredPermission[] = [['billing', 'create'], ['billing', 'update']];

/** What an order's options and references touch; only whether each one is set counts. */
interface PermissionUses {
  recurring_lines?: unknown;
  one_time_products?: unknown;
  create_missing_products?: unknown;
  ticket_id?: unknown;
  new_ticket?: unknown;
  project_id?: unknown;
  opportunity?: unknown;
  createsSerialized?: boolean;
}

function optionPermissions(uses: PermissionUses): RequiredPermission[] {
  const required: RequiredPermission[] = [];
  // Converting to a contract or a sales order reads the quote.
  if (uses.recurring_lines === 'draft_contract' || uses.one_time_products === 'sales_order') required.push(['billing', 'read']);
  if (uses.create_missing_products) required.push(['service', 'create']);
  if (uses.createsSerialized) required.push(['inventory', 'create']);
  if (uses.ticket_id) required.push(['ticket', 'update']);
  if (uses.new_ticket) required.push(['ticket', 'create']);
  if (uses.project_id) required.push(['project', 'update']);
  if (uses.opportunity) required.push(['opportunities', 'update']);
  return required;
}

/**
 * Every role permission an import checks. A caller that keeps its options for later orders asks
 * here whether a user could run them, instead of finding out when an order is refused.
 */
export const orderedQuotePermissions = (uses: PermissionUses): RequiredPermission[] => [...IMPORT_PERMISSIONS, ...optionPermissions(uses)];

async function requirePermissions(context: OrderedQuoteImportContext, required: readonly RequiredPermission[]): Promise<void> {
  for (const [resource, action] of required) {
    if (!(await context.authorizer.hasPermission(resource, action))) {
      throw new OrderedQuoteImportError('forbidden', `Permission denied: ${resource}:${action} is required for this import`);
    }
  }
}

/** Everything the chosen options will touch, checked before the first write and again on a repeat. */
async function authorizeOptions(
  context: OrderedQuoteImportContext,
  options: OrderedQuoteOptions,
  opportunityId: string | null,
  createsSerialized: boolean,
): Promise<void> {
  const { authorizer, knex } = context;
  await requirePermissions(context, optionPermissions({ ...options, opportunity: opportunityId, createsSerialized }));

  // A record the user may not see is reported as missing, not as forbidden.
  if (options.ticket_id && !(await authorizer.canUpdateTicket(knex, options.ticket_id))) {
    throw new OrderedQuoteImportError('not_found', 'Ticket not found', ['options', 'ticket_id']);
  }
  if (options.project_id && !(await authorizer.canUpdateProject(knex, options.project_id))) {
    throw new OrderedQuoteImportError('not_found', 'Project not found', ['options', 'project_id']);
  }
}

async function repeatImport(
  context: OrderedQuoteImportContext,
  order: ParsedOrderedQuote,
  mapping: ImportMapping,
): Promise<OrderedQuoteImportResult> {
  const { metadata } = mapping;
  await authorizeOptions(context, metadata.options, metadata.opportunity_id, metadata.may_create_serialized);
  if (!(await context.authorizer.canReadQuote(context.knex, mapping.quoteId))) {
    throw new OrderedQuoteImportError('not_found', 'The quote imported for this order was not found');
  }
  return finishImport(context, order, mapping, 'already_imported');
}

/** The records named by the order exist and belong to its client. */
async function assertReferences(trx: Knex.Transaction, tenant: string, order: ParsedOrderedQuote): Promise<void> {
  const db = tenantDb(trx, tenant);
  const { options } = order;
  const mustMatch = async (table: string, where: Record<string, string>, label: string, path: string[], column = 'client_id') => {
    const row = await db.table(table).where(where).first(column) as Record<string, unknown> | undefined;
    if (!row) throw new OrderedQuoteImportError('not_found', `${label} not found`, path);
    if (row.client_id !== undefined && row.client_id !== order.client_id) {
      throw new OrderedQuoteImportError('validation', `${label} belongs to another client`, path);
    }
  };

  await mustMatch('clients', { client_id: order.client_id }, 'Client', ['client_id']);
  if (order.contact_id) await mustMatch('contacts', { contact_name_id: order.contact_id }, 'Contact', ['contact_id']);
  if (order.opportunity_id) await mustMatch('opportunities', { opportunity_id: order.opportunity_id }, 'Opportunity', ['opportunity_id']);
  if (options.ticket_id) await mustMatch('tickets', { ticket_id: options.ticket_id }, 'Ticket', ['options', 'ticket_id']);
  if (options.new_ticket) {
    const board = await db.table('boards').where({ board_id: options.new_ticket.board_id }).first('is_inactive') as { is_inactive: boolean | null } | undefined;
    if (!board) throw new OrderedQuoteImportError('not_found', 'Board not found', ['options', 'new_ticket', 'board_id']);
    if (board.is_inactive) throw new OrderedQuoteImportError('validation', 'The board is inactive', ['options', 'new_ticket', 'board_id']);
  }
  if (options.project_id) await mustMatch('projects', { project_id: options.project_id }, 'Project', ['options', 'project_id']);
  if (options.product_service_type_id) {
    await mustMatch('service_types', { id: options.product_service_type_id }, 'Service type', ['options', 'product_service_type_id'], 'id');
  }
  if (order.opportunity_id) {
    // The acceptance hook refuses this too; asked here, the caller gets a conflict instead of a failure.
    const other = await db.table('quotes')
      .where({ opportunity_id: order.opportunity_id })
      .whereIn('status', ['accepted', 'converted'])
      .whereNot('currency_code', order.currency_code)
      .first('quote_id');
    if (other) {
      throw new OrderedQuoteImportError('conflict', 'The opportunity already has an accepted quote in another currency', ['currency_code']);
    }
  }
}

type OrderDiscount = NonNullable<ParsedOrderedQuote['discount']>;

/**
 * A quote holds whole percentages only: the column, the discount allocation and the contract all round
 * them. A fraction such as 12.5% is therefore stored as the amount it takes off, rounded as they do.
 */
function storedDiscount(discount: OrderDiscount, lines: ParsedOrderedQuote['lines']): OrderDiscount {
  if (discount.type !== 'percentage' || Number.isInteger(discount.percentage)) return discount;
  const base = lines.reduce((sum, line) => sum + line.quantity * line.unit_price, 0);
  return { type: 'fixed', amount: Math.round((base * discount.percentage) / 100), description: discount.description };
}

/** Translator for text the import writes where the client reads it, in the language of that client's documents. */
async function clientLabels(trx: Knex.Transaction, tenant: string, clientId: string): Promise<(key: string, options: Record<string, string>) => string> {
  const locale = await resolveEmailLocale(tenant, { email: '', userType: 'client', clientId }, trx);
  // Loaded here, so that importing this module does not pull in Next's request APIs.
  const { getServerTranslation } = await import('@alga-psa/ui/lib/i18n/serverOnly');
  const { t } = await getServerTranslation(locale, 'documents');
  return (key, options) => String(t(key, options));
}

async function createAcceptedQuote(
  trx: Knex.Transaction,
  context: StepContext & Pick<OrderedQuoteImportContext, 'authorizer'>,
  order: ParsedOrderedQuote,
): Promise<ImportMapping> {
  const { tenant, actingUserId } = context;
  if (!(await context.authorizer.authorizeQuote(trx, 'create', { client_id: order.client_id, created_by: actingUserId })).allowed) {
    throw new OrderedQuoteImportError('forbidden', 'Permission denied: Cannot create quote');
  }
  await assertReferences(trx, tenant, order);
  const catalog = await resolveCatalogLines(trx, tenant, actingUserId, order);

  const timeZone = await resolveEffectiveTimeZone(trx, tenant, actingUserId);
  const acceptedAt = new Date(order.accepted_at).toISOString();
  const quote = await Quote.create(trx, tenant, {
    client_id: order.client_id,
    contact_id: order.contact_id ?? null,
    title: order.title,
    quote_date: localDateForInstant(new Date(order.accepted_at), timeZone).toString(),
    po_number: order.po_number,
    currency_code: order.currency_code,
    is_template: false,
    subtotal: 0,
    discount_total: 0,
    tax: 0,
    total_amount: 0,
    created_by: actingUserId,
    updated_by: actingUserId,
  });

  if (order.opportunity_id) {
    await changeQuoteOpportunity(trx, {
      tenant, quoteId: quote.quote_id, opportunityId: order.opportunity_id, actorUserId: actingUserId,
      authorize: (conn, record) => context.authorizer.authorizeQuote(conn, 'link', record),
    });
  }
  const lines: ImportedLine[] = [];
  const author = { quote_id: quote.quote_id, created_by: actingUserId, updated_by: actingUserId };
  for (const [index, line] of order.lines.entries()) {
    const { serviceId, isProduct } = catalog.lines[index];
    const cost = line.cost ?? line.product?.cost;
    const item = await QuoteItem.create(trx, tenant, {
      ...author,
      service_id: serviceId,
      description: line.description,
      quantity: line.quantity,
      unit_price: line.unit_price,
      is_optional: false,
      is_selected: true,
      is_recurring: line.is_recurring,
      billing_frequency: line.billing_frequency ?? null,
      // The order fixes a price per period. A product's own catalog method is usage, which would
      // convert to a line that bills nothing until somebody records usage.
      ...(line.is_recurring ? { billing_method: 'fixed' as const } : {}),
    }, cost == null ? {} : { costSnapshot: { cost, cost_currency: order.currency_code } });
    lines.push({ quote_item_id: item.quote_item_id, is_product: isProduct, is_recurring: line.is_recurring });
  }
  const discounts = [
    ...order.lines.map(({ discount }, index) => ({ discount, appliesTo: lines[index].quote_item_id as string | null })),
    { discount: order.discount, appliesTo: null },
  ];
  for (const { discount: ordered, appliesTo } of discounts) {
    if (!ordered) continue;
    const discount = storedDiscount(ordered, order.lines.filter((_line, index) => appliesTo === null || lines[index].quote_item_id === appliesTo));
    await QuoteItem.create(trx, tenant, {
      ...author,
      service_id: null,
      description: discount.description ?? (await clientLabels(trx, tenant, order.client_id))('labels.orderImport.discount', { defaultValue: 'Discount' }),
      quantity: 1,
      unit_price: discount.type === 'fixed' ? discount.amount : 0,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
      is_discount: true,
      discount_type: discount.type,
      discount_percentage: discount.type === 'percentage' ? discount.percentage : null,
      applies_to_item_id: appliesTo,
      is_taxable: false,
    });
  }

  const metadata: ImportMetadata = {
    kind: 'ordered_quote',
    external_number: order.source.external_number,
    external_url: order.source.url ?? null,
    content_hash: contentHash(order),
    options: order.options,
    opportunity_id: order.opportunity_id ?? null,
    may_create_serialized: mayCreateSerialized(order),
    lines,
    products_created: catalog.created,
    warnings: catalog.warnings,
    steps: {},
  };
  const id = await insertImport(trx, tenant, order.source, quote.quote_id, metadata);

  // The quote is accepted without ever being sent, so this is the last moment to store its pictures.
  if (!(await context.authorizer.authorizeQuote(trx, 'update', quote)).allowed) {
    throw new OrderedQuoteImportError('forbidden', 'Permission denied: Cannot accept this imported quote');
  }
  await generatePendingQuoteImagePreviews(trx, tenant, quote.quote_id);
  const decision = await decideQuote({
    tenantId: tenant,
    quoteId: quote.quote_id,
    action: 'accept',
    actor: {
      kind: 'external',
      userId: actingUserId,
      sourceSystem: order.source.system,
      externalQuoteId: order.source.external_quote_id,
    },
    signer: { name: order.accepted_by.name, email: order.accepted_by.email },
    decidedAt: acceptedAt,
  }, trx);
  if (decision.status !== 'decided') {
    throw new Error(`The imported quote could not be accepted: ${decision.status}`);
  }
  return { id, quoteId: quote.quote_id, metadata };
}

const STEPS: ImportStepName[] = ['contract', 'products', 'opportunity'];

async function finishImport(
  context: OrderedQuoteImportContext,
  order: ParsedOrderedQuote,
  mapping: ImportMapping,
  outcome: OrderedQuoteImportResult['outcome'],
): Promise<OrderedQuoteImportResult> {
  const steps: Partial<Record<ImportStepName, ImportStepOutcome>> = {};
  const warnings = [...mapping.metadata.warnings];
  let failed = false;
  for (const step of STEPS) {
    if (failed) {
      steps[step] = { status: 'not_done', code: 'not_attempted', reason: 'An earlier step failed. Send the quote again to continue.' };
      continue;
    }
    try {
      steps[step] = await runStep(context, mapping.id, step, steps, warnings);
    } catch (error) {
      if (error instanceof QuoteAuthorizationRulesUnavailableError ||
          (error instanceof OrderedQuoteImportError && error.code === 'forbidden')) throw error;
      failed = true;
      logger.error('[orderedQuoteImport] step failed; the quote can be sent again', {
        tenant: context.tenant,
        quoteId: mapping.quoteId,
        step,
        error: error instanceof Error ? error.message : String(error),
      });
      steps[step] = { status: 'not_done', code: 'failed', reason: 'This step failed unexpectedly. Send the quote again to retry it.' };
    }
  }
  return buildResult(context, order, mapping, outcome, steps as Record<ImportStepName, ImportStepOutcome>, warnings, !failed);
}

async function runStep(
  context: OrderedQuoteImportContext,
  mappingId: string,
  step: ImportStepName,
  previous: Partial<Record<ImportStepName, ImportStepOutcome>>,
  warnings: string[],
): Promise<ImportStepOutcome> {
  const { knex, tenant } = context;
  // Filled by after-commit hooks, so it is complete only once the transaction has resolved.
  const assetWarnings: string[] = [];
  const result = await withTransaction(knex, async (trx) => {
    const mapping = await lockImport(trx, tenant, mappingId);
    const saved = mapping.metadata.steps[step];
    if (saved) return saved;
    const stepOutcome = await performStep(trx, context, mapping, step, previous, assetWarnings);
    await saveStepOutcome(trx, tenant, mapping, step, stepOutcome);
    return stepOutcome;
  });
  warnings.push(...assetWarnings);
  return result;
}

async function performStep(
  trx: Knex.Transaction,
  context: StepContext & Pick<OrderedQuoteImportContext, 'authorizer'>,
  mapping: ImportMapping,
  step: ImportStepName,
  previous: Partial<Record<ImportStepName, ImportStepOutcome>>,
  assetWarnings: string[],
): Promise<ImportStepOutcome> {
  const { options, opportunity_id: opportunityId } = mapping.metadata;
  const requested = step === 'contract' ? options.recurring_lines !== 'none'
    : step === 'products' ? options.one_time_products !== 'none'
      : options.win_opportunity;
  if (!requested) return { status: 'not_requested' };

  await tenantDb(trx, context.tenant).table('quotes').where({ quote_id: mapping.quoteId }).forUpdate().first('quote_id');
  const quote = await Quote.getById(trx, context.tenant, mapping.quoteId);
  if (quote?.status !== 'accepted' && quote?.status !== 'converted') {
    return {
      status: 'not_done',
      code: 'quote_changed',
      reason: quote ? `The quote is now ${quote.status}.` : 'The quote was deleted.',
    };
  }
  const action = step === 'contract' || (step === 'products' && options.one_time_products === 'sales_order')
    ? 'convert' : 'update';
  if (!(await context.authorizer.authorizeQuote(trx, action, quote)).allowed) {
    throw new OrderedQuoteImportError('forbidden', 'Permission denied: Cannot continue this imported quote');
  }
  if (step === 'contract') return contractStep(trx, context, quote, mapping.metadata);
  if (step === 'products') return productsStep(trx, context, quote, mapping.metadata, assetWarnings);
  return opportunityStep(trx, context, opportunityId as string, previous.contract?.contract_id);
}

async function contractStep(
  trx: Knex.Transaction,
  { tenant, actingUserId }: StepContext,
  quote: IQuote,
  { lines, opportunity_id: opportunityId }: ImportMetadata,
): Promise<ImportStepOutcome> {
  if (!lines.some((line) => line.is_recurring)) return { status: 'nothing_to_do' };
  try {
    const { contract } = await withSavepoint(trx, (sp) => convertQuoteToDraftContract(sp, tenant, quote.quote_id, actingUserId));
    if (opportunityId) await recordContractOnWonDeal(trx, tenant, opportunityId, contract.contract_id);
    return { status: 'done', contract_id: contract.contract_id };
  } catch (error) {
    if (isClientCadenceFrequencyNotAllowedError(error)) {
      return { status: 'not_done', code: 'frequency_not_allowed', reason: error.message };
    }
    throw error;
  }
}

/**
 * A deal can be won before its order arrives, by hand or in the outside tool. Without the contract
 * it would keep asking for the conversion this import has already done.
 */
async function recordContractOnWonDeal(trx: Knex.Transaction, tenant: string, opportunityId: string, contractId: string): Promise<void> {
  await tenantDb(trx, tenant).table('opportunities')
    .where({ opportunity_id: opportunityId, status: 'won' })
    .whereNull('converted_contract_id')
    .update({ converted_contract_id: contractId, updated_at: new Date().toISOString() });
}

async function productsStep(
  trx: Knex.Transaction,
  context: StepContext & Pick<OrderedQuoteImportContext, 'authorizer'>,
  quote: IQuote,
  { options, external_number: externalNumber }: ImportMetadata,
  assetWarnings: string[],
): Promise<ImportStepOutcome> {
  const { tenant, actingUserId } = context;
  const items = quote.quote_items ?? [];
  const productItems = getSelectedProductOneTimeItems(items, await resolveProductServiceIds(trx, tenant, items));
  if (productItems.length === 0) return { status: 'nothing_to_do' };

  // The MSP may have converted by hand before this step ran (the process stopped in between).
  const salesOrder = await tenantDb(trx, tenant).table('sales_orders')
    .where({ quote_id: quote.quote_id })
    .first('so_id') as { so_id: string } | undefined;
  if (quote.converted_invoice_id && !salesOrder) {
    return { status: 'not_done', code: 'already_invoiced', reason: 'The quote was already converted to an invoice.' };
  }

  if (options.one_time_products === 'sales_order') {
    const { salesOrder: order } = await convertQuoteToDraftSalesOrder(trx, tenant, quote.quote_id, actingUserId);
    return { status: 'done', so_id: order.so_id, so_number: order.so_number ?? null };
  }
  if (salesOrder) {
    return { status: 'not_done', code: 'already_on_sales_order', reason: 'The product lines are already on a sales order.' };
  }
  const claimed = await quoteItemIdsAddedAsMaterials(trx, tenant, productItems.map((item) => item.quote_item_id));
  const open = productItems.filter((item) => !claimed.has(item.quote_item_id));
  if (!options.new_ticket) {
    const parent = materialParent(options);
    if (parent.parent_type === 'ticket' && !(await context.authorizer.canUpdateTicket(trx, parent.parent_id))) {
      throw new OrderedQuoteImportError('forbidden', 'Permission denied: Cannot update ticket', ['options', 'ticket_id']);
    }
    return materialsStep(trx, context, quote, open, parent, assetWarnings);
  }
  if (open.length === 0) return { status: 'done', materials: [] };
  const ticket = await openOrderTicket(trx, context, quote, options.new_ticket, externalNumber);
  return {
    ...await materialsStep(trx, context, quote, open, { parent_type: 'ticket', parent_id: ticket.ticket_id }, assetWarnings),
    ...ticket,
  };
}

/** The client ordered in the outside tool and heard from it there, so this ticket sends the contact nothing. */
async function openOrderTicket(
  trx: Knex.Transaction,
  { tenant, actingUserId, authorizer }: StepContext & Pick<OrderedQuoteImportContext, 'authorizer'>,
  quote: IQuote,
  { board_id: boardId, title }: NonNullable<OrderedQuoteOptions['new_ticket']>,
  externalNumber: string | null,
): Promise<{ ticket_id: string; ticket_number: string }> {
  const label = await clientLabels(trx, tenant, quote.client_id as string);
  const number = quote.quote_number ?? quote.quote_id;
  const ticket = await TicketModel.createTicketWithRetry(
    {
      title: title ?? quote.title.slice(0, 255),
      description: externalNumber
        ? label('labels.orderImport.importedNumbered', { order: externalNumber, quote: number, defaultValue: 'Order {{order}} was imported as quote {{quote}}.' })
        : label('labels.orderImport.imported', { quote: number, defaultValue: 'The order was imported as quote {{quote}}.' }),
      client_id: quote.client_id as string,
      contact_id: quote.contact_id ?? undefined,
      board_id: boardId,
      entered_by: actingUserId,
      source: 'ordered_quote',
    },
    tenant,
    trx,
    { boardFieldPolicy: 'fallback' },
    contactSuppressedTicketCreation(
      new WorkflowEventPublisher({ transaction: trx }),
      'the client placed the order in the outside quoting tool, which confirms it to them',
    ),
    undefined,
    actingUserId,
    3,
    { authorizeCandidate: (candidate) => authorizer.authorizeTicketCandidate(trx, candidate) },
  );
  return { ticket_id: ticket.ticket_id, ticket_number: ticket.ticket_number };
}

/** Each line in its own savepoint: a line that is refused never takes the others with it. */
async function materialsStep(
  trx: Knex.Transaction,
  { tenant, actingUserId, includeStockCounts }: StepContext,
  quote: IQuote,
  productItems: IQuoteItem[],
  parent: MaterialParent,
  assetWarnings: string[],
): Promise<ImportStepOutcome> {
  const shares = resolveQuoteDiscountConversionShares(quote.quote_items ?? []);
  const serialized = new Set(await tenantDb(trx, tenant).table('product_inventory_settings')
    .where({ track_stock: true, is_serialized: true })
    .whereIn('service_id', productItems.map((item) => item.service_id as string))
    .pluck('service_id') as string[]);

  const materials: ImportedMaterial[] = [];
  const refused: NonNullable<ImportStepOutcome['refused_lines']> = {};
  for (const item of productItems) {
    const serviceId = item.service_id as string;
    if (serialized.has(serviceId)) {
      refused[item.quote_item_id] = {
        code: 'needs_serial_number',
        reason: 'This product is tracked by serial number. Pick the unit on the ticket or project.',
      };
      continue;
    }
    try {
      materials.push(...await withSavepoint(trx, async (sp) => {
        const added: ImportedMaterial[] = [];
        // The same net price and rounding a sales order would carry, discount share included.
        for (const { quantity, unit_price: rate } of productSalesOrderPrices(item, shares)) {
          const row = await addMaterial(sp, tenant, {
            ...parent,
            service_id: serviceId,
            quantity,
            rate,
            currency_code: quote.currency_code,
            description: item.description,
          }, actingUserId, { quoteItemId: item.quote_item_id, assetWarnings });
          added.push({
            material_id: 'ticket_material_id' in row ? row.ticket_material_id : row.project_material_id,
            quote_item_id: item.quote_item_id,
            service_id: serviceId,
            quantity,
            rate,
          });
        }
        return added;
      }));
    } catch (error) {
      if (error instanceof InsufficientStockError) {
        refused[item.quote_item_id] = {
          code: 'insufficient_stock',
          reason: insufficientStockMessageFrom(error, { includeCounts: includeStockCounts === true }),
        };
      } else if (error instanceof MaterialValidationError) {
        refused[item.quote_item_id] = { code: 'refused', reason: error.message };
      } else {
        throw error;
      }
    }
  }

  const refusedCount = Object.keys(refused).length;
  if (materials.length > 0) {
    await QuoteActivity.create(trx, tenant, {
      quote_id: quote.quote_id,
      activity_type: 'added_as_materials',
      description: `Product lines added to the ${parent.parent_type} as materials`,
      performed_by: actingUserId,
      metadata: { ...parent, material_ids: materials.map((material) => material.material_id) },
    });
  }
  return {
    status: materials.length > 0 || refusedCount === 0 ? 'done' : 'not_done',
    ...(refusedCount > 0
      ? { code: 'lines_refused', reason: `${refusedCount} of ${productItems.length} product lines were not added.`, refused_lines: refused }
      : {}),
    materials,
  };
}

interface MaterialParent { parent_type: 'ticket' | 'project'; parent_id: string }

function materialParent(options: OrderedQuoteOptions, newTicketId?: string): MaterialParent {
  return options.one_time_products === 'ticket_materials'
    ? { parent_type: 'ticket', parent_id: options.ticket_id ?? newTicketId as string }
    : { parent_type: 'project', parent_id: options.project_id as string };
}

async function opportunityStep(
  trx: Knex.Transaction,
  { tenant, actingUserId }: StepContext,
  opportunityId: string,
  contractId: string | undefined,
): Promise<ImportStepOutcome> {
  const opportunity = await tenantDb(trx, tenant).table('opportunities')
    .where({ opportunity_id: opportunityId })
    .first('status') as { status: string } | undefined;
  if (!opportunity) return { status: 'not_done', code: 'opportunity_missing', reason: 'The opportunity was deleted.' };
  if (opportunity.status === 'won') {
    // Won since the contract step, which may have run in an earlier call.
    if (contractId) await recordContractOnWonDeal(trx, tenant, opportunityId, contractId);
    return { status: 'done', code: 'already_won', reason: 'The opportunity was already won.' };
  }
  if (opportunity.status !== 'open') {
    return { status: 'not_done', code: 'opportunity_closed', reason: `The opportunity is ${opportunity.status} and was left as it is.` };
  }
  try {
    await withSavepoint(trx, (sp) => winOpportunityInTransaction(sp, tenant, opportunityId, actingUserId, {
      ...(contractId ? { converted_contract_id: contractId } : {}),
    }));
    return { status: 'done' };
  } catch (error) {
    if (error instanceof OpportunityCloseRefusedError) {
      return { status: 'not_done', code: 'close_gate_refused', reason: error.message, ...(error.refusal ? { refusal: error.refusal } : {}) };
    }
    throw error;
  }
}

async function buildResult(
  { knex, tenant }: OrderedQuoteImportContext,
  order: ParsedOrderedQuote,
  mapping: ImportMapping,
  outcome: OrderedQuoteImportResult['outcome'],
  steps: Record<ImportStepName, ImportStepOutcome>,
  warnings: string[],
  complete: boolean,
): Promise<OrderedQuoteImportResult> {
  const { metadata } = mapping;
  const quote = await Quote.getById(knex, tenant, mapping.quoteId);
  if (!quote) throw new OrderedQuoteImportError('conflict', 'The quote imported for this order was deleted in AlgaPSA');
  const opportunity = metadata.opportunity_id
    ? await tenantDb(knex, tenant).table('opportunities')
        .where({ opportunity_id: metadata.opportunity_id })
        .first('opportunity_id', 'opportunity_number', 'status') as OrderedQuoteImportResult['opportunity'] | undefined
    : null;
  const repeated = outcome === 'already_imported';

  return {
    outcome,
    complete,
    content_differs: repeated && contentHash(order) !== metadata.content_hash,
    options_differ: repeated && optionsDiffer(order.options, metadata.options),
    source: {
      system: order.source.system,
      external_quote_id: order.source.external_quote_id,
      external_number: metadata.external_number,
      url: metadata.external_url,
    },
    quote: {
      quote_id: quote.quote_id,
      quote_number: quote.quote_number ?? null,
      status: quote.status ?? null,
      currency_code: quote.currency_code,
      subtotal: Number(quote.subtotal),
      discount_total: Number(quote.discount_total),
      tax: Number(quote.tax),
      total_amount: Number(quote.total_amount),
    },
    products_created: metadata.products_created,
    contract: steps.contract.contract_id ? { contract_id: steps.contract.contract_id } : null,
    sales_order: steps.products.so_id ? { so_id: steps.products.so_id, so_number: steps.products.so_number ?? null } : null,
    ticket: steps.products.ticket_id
      ? { ticket_id: steps.products.ticket_id, ticket_number: steps.products.ticket_number as string } : null,
    materials: (steps.products.materials ?? [])
      .map((material) => ({ ...material, ...materialParent(metadata.options, steps.products.ticket_id) })),
    opportunity: opportunity ?? null,
    steps,
    not_converted: unconvertedLines(metadata.lines, quote.quote_items ?? [], steps),
    warnings,
  };
}

/** Every imported line that is still only on the quote, and why, so the MSP can finish in the UI. */
function unconvertedLines(
  lines: ImportedLine[],
  items: IQuoteItem[],
  steps: Record<ImportStepName, ImportStepOutcome>,
): UnconvertedLine[] {
  const itemsById = new Map(items.map((item) => [item.quote_item_id, item]));
  return lines.flatMap((line, index) => {
    let why: { code: string; reason: string } | undefined;
    if (!line.is_recurring && !line.is_product) {
      why = { code: 'one_time_service', reason: 'One-time services and free-text lines stay on the accepted quote. Convert it from the quote.' };
    } else {
      const step = line.is_recurring ? steps.contract : steps.products;
      why = step.refused_lines?.[line.quote_item_id];
      if (!why && step.status !== 'done') {
        why = {
          code: step.code ?? step.status,
          reason: step.reason ?? 'The import options did not ask for this line to be converted.',
        };
      }
    }
    return why
      ? [{ line: index, quote_item_id: line.quote_item_id, description: itemsById.get(line.quote_item_id)?.description ?? '', ...why }]
      : [];
  });
}
