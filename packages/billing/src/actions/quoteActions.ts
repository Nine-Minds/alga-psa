'use server';
/* eslint-disable custom-rules/no-feature-to-feature-imports -- Quote lifecycle spans opportunities/documents in server action context */

import { rereadProviderInvoice } from '../lib/tax-provider/calculateAfterCommit';
import { isClientCadenceFrequencyNotAllowedError } from '@shared/billingClients/clientCadenceFrequencyRule';
import { clientCadenceFrequencyActionError } from '../lib/billing/clientCadenceFrequencyActionError';
import { isMspPrincipalUserType } from '@alga-psa/types';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth/withAuth';
import { withSerializableAuth } from './serializableAuth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { TenantEmailService } from '@alga-psa/email';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { TemplateAst, IInvoice, IQuote, IQuoteItem, IQuoteListItem, PaginatedResult, QuoteConversionPreview, QuoteViewModel } from '@alga-psa/types';
import Quote, { type QuoteListOptions } from '../models/quote';
import QuoteActivity from '../models/quoteActivity';
import QuoteItem, { type QuoteItemCreateOptions } from '../models/quoteItem';
import { recalculateQuoteFinancials, resolveQuoteDraftTax, type QuoteDraftTaxInput, type QuoteDraftTaxResult } from '../services/quoteCalculationService';
import { resolveInvoiceBillingRecipient } from '../services/invoiceBillingRecipientService';
import { decideQuote, listQuoteDecisions } from '../services/quoteDecisionService';
import { renderResolvedQuoteEmail, resolveQuoteEmail, type QuoteTemplateName } from '../lib/quoteEmailRendering';
import { loadQuoteAcceptance } from '../lib/quoteAcceptance';
import { fetchTenantParty } from '../lib/adapters/tenantPartyAdapter';
import { loadClientTaxAreas } from '@alga-psa/shared/lib/quotes/quoteClientChangeTax';
import { quoteLineImageOf, templateLineImageOf, type QuoteLineImageChoice } from '@alga-psa/shared/lib/quotes/quoteLineImages';
import { attachQuoteLineImages, generatePendingQuoteImagePreviews, loadQuoteLineThumbnails } from '../services/quoteLineImageService';
import { mapLoadedQuoteToViewModel, projectQuoteViewModel, resolveQuoteAcceptedByName } from '../lib/adapters/quoteAdapters';
import { buildTenantPortalUrl } from '@alga-psa/tenancy/server';
import { resolveEmailLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import { getQuoteApprovalWorkflowSettings as loadQuoteApprovalWorkflowSettings, setQuoteApprovalWorkflowRequired as persistQuoteApprovalWorkflowRequired, getQuoteEmailLinkReviewSettings as loadQuoteEmailLinkReviewSettings, setQuoteEmailLinkReviewSettings as persistQuoteEmailLinkReviewSettings, type QuoteApprovalWorkflowSettings, type QuoteEmailLinkReviewSettings, validateQuoteEmailLinkLifetimeHours } from '../lib/quoteApprovalSettings';
import { buildQuoteReviewLink, canBuildQuoteReviewLink } from '../lib/quoteReviewLink';
import { replaceLiveQuoteAccessLink, revoke as revokeQuoteAccessLinks } from '../services/quoteAccessLinks';
import { createQuoteItemSchema, createQuoteSchema, createQuoteSchemaInputFields, updateQuoteItemSchema, updateQuoteSchema } from '../schemas/quoteSchemas';
import { buildQuoteConversionPreview, convertQuoteToDraftContract, convertQuoteToDraftContractAndInvoice, convertQuoteToDraftInvoice, convertQuoteToDraftSalesOrder, createPDFGenerationService } from '../services';
import { loadQuoteExternalSource } from '../services/orderedQuoteImport/mappingRepository';
import { hasCatalogCostAccess } from '@alga-psa/authorization/catalogCostAccess';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { resolveAuthorizationSubject } from '@alga-psa/authorization/subject';
import { createQuoteActionAuthorizer, type QuoteAction } from '@alga-psa/authorization/quoteActionAuthorization';
import { createRecordProjectionPolicy, QUOTE_RECORD_SOURCE, QUOTE_LINE_RECORD_SOURCE, QUOTE_CONVERSION_PREVIEW_SOURCE } from '@alga-psa/authorization/recordProjectionDescriptors';
import { SELF_APPROVAL_AUDIT_METADATA, allowSelfQuoteApproval } from '@alga-psa/authorization/quoteSelfApproval';
import { buildAuthorizationAwarePage } from '@alga-psa/authorization/pagination';
import { getQuotePdfFileName } from '../lib/quoteFileNames';
import { getClientLogoUrlsBatch } from '@alga-psa/formatting/avatarUtils';
import { QuoteLifecycleCommandError } from '@alga-psa/shared/lib/quotes/quoteLifecycleEvents';
import { assertQuoteDecisionCommand, lockQuoteCommand, runQuoteLifecycleCommand } from '@alga-psa/shared/lib/quotes/quoteLifecycleCommands';
import { changeQuoteOpportunity } from '@alga-psa/opportunities/lib/changeQuoteOpportunity';
import { onQuoteSent } from '@alga-psa/opportunities/lib/quoteLifecycleHooks';
import { QUOTE_ACTIVITY_TYPES, buildApprovalChangesRequestedActivity } from '../lib/quoteActivityTypes';
import { isTaxConfigurationError, taxConfigurationMessageKey } from '../errors/manualInvoiceErrors';

type CreateQuoteInput = Omit<
  IQuote,
  | 'quote_id'
  | 'tenant'
  | 'quote_number'
  | 'quote_items'
  | 'quote_activities'
  | 'created_at'
  | 'updated_at'
  | 'status'
  | 'version'
> & Partial<Pick<IQuote, 'status' | 'version'>>;

/**
 * One editor draft row supplied as a create-from-template item override.
 *
 * `local_id` is the client-side row key: item-targeted discounts point their
 * `applies_to_item_id` at it, and the server remaps those references onto the
 * ids it assigns.
 */
export type CreateQuoteFromTemplateItemInput = Partial<
  Omit<
    IQuoteItem,
    | 'quote_item_id'
    | 'tenant'
    | 'quote_id'
    | 'total_price'
    | 'net_amount'
    | 'tax_amount'
    // Server-captured / server-derived fields: never accepted from a caller.
    | 'catalog_description_edited'
    | 'image_document_id'
    | 'image_file_id'
    | 'image_hidden'
    | 'created_by'
    | 'updated_by'
    | 'created_at'
    | 'updated_at'
  >
> & {
  local_id: string;
  description: string;
  quantity: number;
  /** Distinguishes a missing applicable catalog rate from an explicit zero. */
  needs_price?: boolean;
  image_choice?: QuoteLineImageChoice;
  /**
   * The template line this row was copied from, or null for a row the user
   * added. A user who cannot read prices or costs must send one or the other.
   */
  template_item_id?: string | null;
};

type CreateQuoteFromTemplateInput = Pick<CreateQuoteInput, 'client_id' | 'quote_date' | 'valid_until'>
  & Partial<Omit<CreateQuoteInput, 'client_id' | 'quote_date' | 'valid_until' | 'is_template'>>
  & {
    /**
     * The editor's current drafts. When present they replace the template's
     * own rows, so edits made before the first save — above all the user's
     * per-item location choices — survive the create.
     */
    items?: CreateQuoteFromTemplateItemInput[];
  };

type CreateQuoteItemInput = Omit<
  IQuoteItem,
  | 'quote_item_id'
  | 'tenant'
  | 'total_price'
  | 'net_amount'
  | 'tax_amount'
  | 'display_order'
  | 'created_by'
  | 'updated_by'
  | 'created_at'
  | 'updated_at'
> & Partial<Pick<IQuoteItem, 'display_order'>> & { image_choice?: QuoteLineImageChoice };

type UpdateQuoteItemInput = Partial<Omit<IQuoteItem, 'created_by' | 'updated_by'>> & { image_choice?: QuoteLineImageChoice };

/**
 * One editor row for `saveQuoteWithItems`. A row with `quote_item_id` is a
 * stored line; a row without one is new. `applies_to_item_id` may name another
 * row by its `local_id`. `service_id` only applies to new rows.
 */
export type SaveQuoteItemInput = UpdateQuoteItemInput & {
  local_id: string;
  needs_price?: boolean;
};

export interface SaveQuoteWithItemsInput {
  quote: Partial<IQuote>;
  /** Every line the quote should have afterwards, in display order. */
  items: SaveQuoteItemInput[];
  removed_item_ids: string[];
}

const QUOTE_LINES_CHANGED_MESSAGE = 'Quote lines changed since this quote was loaded. Please refresh and try again.';

const QUOTE_LINE_PRICE_FIELDS = ['unit_price', 'cost', 'cost_currency'] as const;

// Refusals around prices and costs the user cannot read. None may name a value.
const HIDDEN_PRICE_REFUSALS = {
  storedValue: {
    message: 'A price or cost on this quote is hidden from you, so it cannot be changed. Refresh the page and save again.',
    key: 'msp/quotes:errors.quote.hiddenPriceNotEditable',
  },
  templateSource: {
    message: 'Some prices or costs on this template are hidden from you, and these lines cannot be matched to it. Refresh the page and choose the template again. If this still happens, ask someone who can see them to create the quote.',
    key: 'msp/quotes:errors.quote.hiddenPriceTemplateUnmatched',
  },
  templateLine: {
    message: 'These lines no longer match the template. Refresh the page and choose the template again.',
    key: 'msp/quotes:errors.quote.templateLinesMismatch',
  },
  templateCurrency: {
    message: "Prices on this template are hidden from you, so they cannot be copied into this currency. Use the template's currency, or ask someone who can see the prices to create the quote.",
    key: 'msp/quotes:errors.quote.hiddenPriceCurrency',
  },
} as const;

interface SendQuoteInput {
  email_addresses?: string[];
  subject?: string;
  message?: string;
  senderId?: string;
}

const requireBillingCreatePermission = async (user: unknown): Promise<ActionPermissionError | null> => {
  if (!isMspPrincipalUserType((user as BillingAuthUser).user_type) || !await hasPermission(user as any, 'billing', 'create')) {
    return permissionError('Permission denied: Cannot create quotes', 'msp/quotes:errors.permissions.create');
  }

  return null;
};

const requireBillingUpdatePermission = async (user: unknown): Promise<ActionPermissionError | null> => {
  if (!isMspPrincipalUserType((user as BillingAuthUser).user_type) || !await hasPermission(user as any, 'billing', 'update')) {
    return permissionError('Permission denied: Cannot update quotes', 'msp/quotes:errors.permissions.update');
  }

  return null;
};

const requireBillingReadPermission = async (user: unknown): Promise<ActionPermissionError | null> => {
  if (!await hasPermission(user as any, 'billing', 'read')) {
    return permissionError('Permission denied: Cannot read quotes', 'msp/quotes:errors.permissions.read');
  }

  return null;
};

const requireBillingDeletePermission = async (user: unknown): Promise<ActionPermissionError | null> => {
  if (!isMspPrincipalUserType((user as BillingAuthUser).user_type) || !await hasPermission(user as any, 'billing', 'delete')) {
    return permissionError('Permission denied: Cannot delete quotes', 'msp/quotes:errors.permissions.delete');
  }

  return null;
};

const requireSettingsUpdatePermission = async (user: unknown): Promise<ActionPermissionError | null> => {
  if (!isMspPrincipalUserType((user as BillingAuthUser).user_type)) {
    return permissionError('Permission denied: Cannot update quote approval settings', 'msp/quotes:errors.permissions.updateApprovalSettings');
  }
  if (!await hasPermission(user as any, 'settings', 'update')) {
    return permissionError('Permission denied: Cannot update quote approval settings', 'msp/quotes:errors.permissions.updateApprovalSettings');
  }

  return null;
};

const requireQuoteApprovePermission = async (user: unknown): Promise<ActionPermissionError | null> => {
  if (!isMspPrincipalUserType((user as BillingAuthUser).user_type) || !await hasPermission(user as any, 'quotes', 'approve')) {
    return permissionError('Permission denied: Cannot approve quotes', 'msp/quotes:errors.permissions.approve');
  }

  return null;
};

export type QuoteActionError = ActionPermissionError | ActionMessageError;

function quoteActionErrorFrom(error: unknown): QuoteActionError | null {
  if (error instanceof Error) {
    if (error.message.startsWith('Permission denied') || error.message === 'user is not logged in') {
      return permissionError(error.message);
    }
    if (error.name === 'ZodError') {
      return actionError('Quote form contains invalid values. Please review and try again.', 'msp/quotes:errors.quote.formInvalid');
    }
    if (error.message.startsWith('Quote item ') && error.message.includes(' not found in tenant ')) {
      return actionError('Quote item not found. It may have been updated or deleted. Please refresh and try again.', 'msp/quotes:errors.quote.itemNotFoundRefresh');
    }
    if (error.message.startsWith('Quote template ') && error.message.includes(' not found in tenant ')) {
      return actionError('Quote template not found. It may have been updated or deleted. Please refresh and try again.', 'msp/quotes:errors.quote.templateNotFoundRefresh');
    }
    if (error.message.startsWith('Quote ') && error.message.includes(' not found in tenant ')) {
      return actionError('Quote not found. It may have been updated or deleted. Please refresh and try again.', 'msp/quotes:errors.quote.notFoundRefresh');
    }

    if (error.message === QUOTE_LINES_CHANGED_MESSAGE) {
      return actionError(error.message, 'msp/quotes:errors.quote.linesChangedRefresh');
    }
    const refusal = Object.values(HIDDEN_PRICE_REFUSALS).find((candidate) => candidate.message === error.message);
    if (refusal) {
      return actionError(refusal.message, refusal.key);
    }

    const expectedMessages = new Set([
      'Quote content can only be edited in draft status',
      'Quote item location_id must belong to the quote client',
      'Quote template classification cannot be changed',
      'Unlink the opportunity before changing the quote client',
      'Quote item updates cannot move items across quotes.',
      'Use createQuoteFromTemplate for business templates',
      'Quote is already a template',
      'Quote templates cannot be submitted for approval',
      'Only draft quotes can be submitted for approval',
      'Only quotes pending approval can be approved',
      'A comment is required when requesting quote changes',
      'Only quotes pending approval can be sent back for changes',
      'Quote templates cannot be sent to clients',
      'Only approved quotes can be sent when quote approval is required',
      'Only draft or approved quotes can be sent',
      'Quote templates cannot be resent to clients',
      'Only sent quotes can be resent',
      'Quote templates cannot receive reminders',
      'Only sent quotes can receive reminders',
      'Quote content can only be edited in draft status',
    ]);

    if (error.message === 'Quote templates cannot be marked as accepted') {
      return actionError(error.message, 'msp/quotes:errors.quote.templateCannotBeAccepted');
    }
    if (error.message === 'Only sent quotes can be marked as accepted') {
      return actionError(error.message, 'msp/quotes:errors.quote.onlySentCanBeAccepted');
    }

    if (error instanceof QuoteLifecycleCommandError || expectedMessages.has(error.message) || /^Quote .+ is not a template$/.test(error.message)) {
      return actionError(error.message);
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected quote values is invalid. Please refresh and try again.', 'msp/quotes:errors.quote.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required quote field: ${dbError.column}.`,
          'msp/quotes:errors.quote.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required quote field.', 'msp/quotes:errors.quote.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected quote, client, contact, or service no longer exists. Please refresh and try again.', 'msp/quotes:errors.quote.referenceMissing');
  }
  if (dbError?.code === '23505') {
    return actionError('This quote change conflicts with an existing record. Please refresh and try again.', 'msp/quotes:errors.quote.conflict');
  }
  if (dbError?.code === '23514') {
    return actionError('One of the quote values is not allowed. Please review the form and try again.', 'msp/quotes:errors.quote.notAllowed');
  }
  if (error instanceof Error && error.message.startsWith('Set an explicit ')) {
    return actionError(error.message, 'msp/quotes:errors.quote.priceRequired');
  }

  return null;
}

async function withQuoteActionErrors<T>(work: () => Promise<T>): Promise<T | QuoteActionError> {
  try {
    return await work();
  } catch (error) {
    const expected = quoteActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
}

const getActorUserId = (user: unknown): string | null => {
  if (!user || typeof user !== 'object') {
    return null;
  }

  const candidate = (user as { user_id?: string; id?: string }).user_id ?? (user as { id?: string }).id;
  return typeof candidate === 'string' ? candidate : null;
};

type BillingAuthUser = {
  user_id: string;
  user_type: 'internal' | 'client';
  clientId?: string | null;
  roles?: Array<{ role_id?: string } | string>;
};

async function quoteActionAuthorizer(knex: Knex | Knex.Transaction, tenant: string, user: BillingAuthUser) {
  const requestCache = new RequestLocalAuthorizationCache();
  const subject = await resolveAuthorizationSubject(knex, { tenant, user, requestCache });
  return createQuoteActionAuthorizer(knex, subject, (resource, action) => hasPermission(user as any, resource, action, knex), requestCache);
}

function runActionQuoteCommand(
  knex: Knex, tenant: string, user: BillingAuthUser, quoteId: string,
  command: Parameters<typeof runQuoteLifecycleCommand>[1]['command'],
  recordEffects?: Parameters<typeof runQuoteLifecycleCommand>[1]['recordEffects'],
) {
  return runQuoteLifecycleCommand(knex, {
    command, tenant, quoteId, actorUserId: getActorUserId(user), write: Quote.update,
    authorize: async (trx, action, quote) => (await quoteActionAuthorizer(trx, tenant, user))(action, quote),
    approvalRequired: async (trx) => (await loadQuoteApprovalWorkflowSettings(trx, tenant)).approvalRequired,
    beforeTransition: command === 'send' ? (trx) => generatePendingQuoteImagePreviews(trx, tenant, quoteId) : undefined,
    recordEffects,
  });
}

async function authorizeQuoteReadDecision(
  knex: Knex | Knex.Transaction, tenant: string, user: BillingAuthUser, quote: Partial<IQuote>
) {
  const authorize = await quoteActionAuthorizer(knex, tenant, user);
  return { decision: await authorize('read', quote) };
}

async function getAuthorizedQuoteForRead(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: BillingAuthUser,
  quoteId: string
): Promise<IQuote | null> {
  const quote = await Quote.getById(knex, tenant, quoteId);
  if (!quote) {
    return null;
  }

  const { decision } = await authorizeQuoteReadDecision(knex, tenant, user, quote);
  if (!decision.allowed) {
    return null;
  }

  return createRecordProjectionPolicy(decision.redactedFields, QUOTE_RECORD_SOURCE)
    .project(quote, QUOTE_RECORD_SOURCE) as IQuote | null;
}

async function assertAuthorizedQuoteMutation(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: BillingAuthUser,
  quoteId: string,
  deniedMessage: string,
  action: Exclude<QuoteAction, 'read' | 'create'> = 'update'
): Promise<IQuote> {
  if ('commit' in knex) {
    const { quote } = await lockQuoteCommand(knex as Knex.Transaction, tenant, quoteId, action,
      async (trx, name, record) => (await quoteActionAuthorizer(trx, tenant, user))(name, record));
    return quote;
  }
  const quote = await Quote.getById(knex, tenant, quoteId);
  if (!quote) throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
  const authorize = await quoteActionAuthorizer(knex, tenant, user);
  if (!(await authorize(action, quote)).allowed) throw new Error(deniedMessage);

  return quote;
}

async function getQuoteCopySource(
  trx: Knex.Transaction, tenant: string, user: BillingAuthUser, quoteId: string,
): Promise<IQuote> {
  const { quote } = await lockQuoteCommand(trx, tenant, quoteId, 'read',
    async (conn, action, record) => (await quoteActionAuthorizer(conn, tenant, user))(action, record));
  const source = quote.quote_items ? quote : await Quote.getById(trx, tenant, quoteId);
  if (!source) throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
  return source;
}

async function assertQuoteCreateAllowed(
  trx: Knex.Transaction, tenant: string, user: BillingAuthUser,
  destination: Pick<IQuote, 'client_id' | 'created_by' | 'status'>,
) {
  const authorize = await quoteActionAuthorizer(trx, tenant, user);
  if (!(await authorize('create', destination)).allowed) {
    throw new Error('Permission denied: Cannot create quotes');
  }
}

function applyQuoteRedactions<T extends object>(value: T, redactedFields: readonly string[]): T {
  return (createRecordProjectionPolicy(redactedFields, QUOTE_RECORD_SOURCE)
    .project(value as Record<string, unknown>, QUOTE_RECORD_SOURCE) ?? {}) as T;
}

// Acquisition cost is withheld by its own rule, separate from `decision.redactedFields`:
// conversion and the stored PDF stay available to users who only lack the catalog grant.
// Every response that carries a quote or its lines goes through these helpers.
const isQuoteCostField = (field: string): boolean => field === 'cost' || field === 'cost_currency';

function canViewQuoteCost(conn: Knex | Knex.Transaction, user: BillingAuthUser): Promise<boolean> {
  return hasCatalogCostAccess(user, () => hasPermission(user as any, 'service', 'update', conn));
}

function omitQuoteItemCost<T extends object>(item: T): T {
  const { cost: _cost, cost_currency: _currency, ...rest } = item as T & Partial<IQuoteItem>;
  return rest as T;
}

function omitQuoteCosts<T extends Partial<IQuote>>(quote: T): T {
  if (!quote.quote_items) return quote;
  return { ...quote, quote_items: quote.quote_items.map(omitQuoteItemCost) };
}

async function projectQuoteCosts<T extends Partial<IQuote>>(
  conn: Knex | Knex.Transaction, user: BillingAuthUser, quote: T,
): Promise<T> {
  if (!quote.quote_items || await canViewQuoteCost(conn, user)) return quote;
  return omitQuoteCosts(quote);
}

async function projectActionQuote<T extends IQuote>(conn: Knex, tenant: string, user: BillingAuthUser, quote: T): Promise<T> {
  const { decision } = await authorizeQuoteReadDecision(conn, tenant, user, quote);
  return decision.allowed ? projectQuoteCosts(conn, user, applyQuoteRedactions(quote, decision.redactedFields)) : {} as T;
}

async function projectActionItems(
  conn: Knex, tenant: string, user: BillingAuthUser, quoteId: string, items: IQuoteItem[],
): Promise<IQuoteItem[]> {
  const quote = await Quote.getById(conn, tenant, quoteId);
  if (!quote) return [];
  const { decision } = await authorizeQuoteReadDecision(conn, tenant, user, quote);
  if (!decision.allowed) return [];
  const policy = createRecordProjectionPolicy(decision.redactedFields, QUOTE_RECORD_SOURCE);
  if (!policy.project(quote, QUOTE_RECORD_SOURCE)) return [];
  const lines = items.flatMap((item) => {
    const line = policy.project(item, QUOTE_LINE_RECORD_SOURCE);
    return line ? [line as IQuoteItem] : [];
  });
  return await canViewQuoteCost(conn, user) ? lines : lines.map(omitQuoteItemCost);
}

const QUOTE_DATE_FIELDS = [
  'quote_date',
  'valid_until',
  'archived_at',
  'sent_at',
  'viewed_at',
  'accepted_at',
  'rejected_at',
  'cancelled_at',
  'expired_at',
  'converted_at',
] as const;

const normalizeQuoteDates = (value: Record<string, any>): Record<string, any> => {
  const normalized: Record<string, any> = { ...value };

  for (const field of QUOTE_DATE_FIELDS) {
    if (normalized[field] instanceof Date) {
      normalized[field] = normalized[field].toISOString();
    }
  }

  return normalized;
};

const getQuoteRecipients = async (
  knex: Knex,
  tenant: string,
  quote: IQuote,
  emailAddresses: string[] = []
): Promise<string[]> => {
  // The client's address is whoever its invoices go to (billing contact,
  // billing email, billing/default location), not the raw billing_email column.
  const [contactRecipient, clientRecipient] = await Promise.all([
    quote.contact_id
      ? tenantDb(knex, tenant).table('contacts')
        .select('email')
        .where({ contact_name_id: quote.contact_id })
        .first<{ email?: string | null }>()
      : Promise.resolve(null),
    quote.client_id
      ? resolveInvoiceBillingRecipient({ knexOrTrx: knex, tenantId: tenant, clientId: quote.client_id })
      : Promise.resolve(null),
  ]);

  return Array.from(
    new Set(
      [
        ...emailAddresses,
        contactRecipient?.email ?? '',
        clientRecipient?.recipientEmail ?? '',
      ]
        .map((email) => email.trim())
        .filter((email) => email.length > 0)
    )
  );
};

// Filing (documents row + quote association, /Quotes/Generated, client-visible)
// lives in the PDF service alongside invoice and sales-order filing.
const storeQuotePdf = async (
  tenant: string,
  quote: IQuote,
  userId: string
): Promise<string> => {
  const fileRecord = await createPDFGenerationService(tenant).generateAndStore({
    quoteId: quote.quote_id,
    quoteNumber: quote.quote_number ?? undefined,
    userId,
  });

  return fileRecord.file_id;
};

// Resolves the locale of the quote's primary recipient so the template lookup
// matches the invoice send path; contacts are client-portal users, so the
// client's default locale applies when the contact has no preference.
const resolveQuoteRecipientLocale = async (
  tenant: string,
  quote: IQuote,
  recipientEmail?: string
): Promise<string> => {
  if (!recipientEmail) {
    return 'en';
  }

  try {
    return await resolveEmailLocale(tenant, {
      email: recipientEmail,
      userType: 'client',
      ...(quote.client_id ? { clientId: quote.client_id } : {}),
    });
  } catch {
    // A locale lookup must never block sending the quote itself.
    return 'en';
  }
};

// Deep link to the quote in the client portal, on the tenant's portal origin
// (active custom domain, else the configured public base URL). Undefined when
// no public origin exists, so the email goes out without a link.
const buildQuotePortalLink = async (tenant: string, quoteId: string): Promise<string | undefined> => {
  try {
    return (await buildTenantPortalUrl(tenant, `/client-portal/billing/quotes/${encodeURIComponent(quoteId)}`)) ?? undefined;
  } catch {
    // A link lookup must never block sending the quote itself.
    return undefined;
  }
};

const sendQuoteEmailWithAttachment = async ({
  tenant,
  quote,
  user,
  recipients,
  subject,
  html,
  text,
  senderId,
  pdf,
}: {
  tenant: string;
  quote: IQuote;
  user: unknown;
  recipients: string[];
  subject: string;
  html: string;
  text: string;
  senderId?: string;
  /** Pre-generated PDF, so per-recipient sends generate it once. */
  pdf?: Buffer;
}) => {
  const actorId = getActorUserId(user);
  const pdfBuffer = pdf ?? await createPDFGenerationService(tenant).generatePDF({ quoteId: quote.quote_id, userId: actorId ?? '' });
  return await TenantEmailService.getInstance(tenant).sendEmail({
    mailClass: 'sales',
    senderId,
    tenantId: tenant,
    to: recipients,
    subject,
    html,
    text,
    attachments: [
      {
        filename: getQuotePdfFileName(quote),
        content: pdfBuffer,
        contentType: 'application/pdf',
      },
    ],
    entityType: 'quote',
    entityId: quote.quote_id,
    contactId: quote.contact_id ?? undefined,
    userId: getActorUserId(user) ?? undefined,
  });
};

export interface QuoteEmailRecipientResult {
  email: string;
  success: boolean;
  messageId: string | null;
  /** Access link minted for this recipient (id only, never the token). */
  linkId: string | null;
  /**
   * Set to 'not_rendered' when no link was minted because the template that
   * rendered does not show `{{quoteReviewLink}}` (earlier links left untouched).
   */
  reviewLink?: 'not_rendered';
  error?: string;
}

interface QuoteEmailDelivery {
  /** Recipients the email was attempted for. */
  recipients: string[];
  /** True when at least one send succeeded. */
  emailSent: boolean;
  /** Legacy combined message id (setting off) or the first successful per-recipient id. */
  messageId: string | null;
  /** Present only when per-recipient review links were used. */
  perRecipient?: QuoteEmailRecipientResult[];
}

const normalizeRecipientEmail = (email: string) => email.trim().toLowerCase();

// Contact in the quote's client with this email (case-insensitive), if any, and
// whether that contact has an active client-portal user.
const resolveRecipientContact = async (
  knex: Knex,
  tenant: string,
  quote: IQuote,
  email: string
): Promise<{ contactId: string | null; hasPortalAccess: boolean }> => {
  if (!quote.client_id) {
    return { contactId: null, hasPortalAccess: false };
  }
  const contact = await tenantDb(knex, tenant).table('contacts')
    .select('contact_name_id')
    .where({ client_id: quote.client_id })
    .whereRaw('lower(email) = ?', [email])
    .first<{ contact_name_id?: string } | undefined>();
  if (!contact?.contact_name_id) {
    return { contactId: null, hasPortalAccess: false };
  }
  const portalUser = await tenantDb(knex, tenant).table('users')
    .select('user_id')
    .where({ contact_id: contact.contact_name_id, user_type: 'client', is_inactive: false })
    .first();
  return { contactId: contact.contact_name_id, hasPortalAccess: Boolean(portalUser) };
};

/**
 * Sends (or resends / reminds) the quote email.
 *
 * Setting off: exactly the original behaviour - one combined send to all
 * recipients, no tokens minted or revoked, no review link.
 *
 * Setting on: one email per (deduplicated, case-folded) recipient, each with
 * its own review link. Per recipient, in one transaction, earlier live links
 * are revoked ('superseded') and a fresh one is minted; if the send then fails
 * the new link is revoked, so no live link exists for an email that never
 * went out. Other recipients are unaffected by one recipient's failure.
 */
const deliverQuoteEmails = async ({
  knex,
  tenant,
  quote,
  user,
  templateName,
  input,
  logLabel,
}: {
  knex: Knex;
  tenant: string;
  quote: IQuote;
  user: unknown;
  templateName: QuoteTemplateName;
  input: SendQuoteInput;
  logLabel: string;
}): Promise<QuoteEmailDelivery> => {
  const [recipients, tenantParty, linkSettings] = await Promise.all([
    getQuoteRecipients(knex, tenant, quote, input.email_addresses ?? []),
    fetchTenantParty(knex, tenant),
    loadQuoteEmailLinkReviewSettings(knex, tenant),
  ]);

  if (recipients.length === 0) {
    return { recipients: [], emailSent: false, messageId: null };
  }

  const companyName = tenantParty?.name || 'Your Company';
  const portalLink = await buildQuotePortalLink(tenant, quote.quote_id);

  if (!linkSettings.enabled) {
    try {
    const recipientLocale = await resolveQuoteRecipientLocale(tenant, quote, recipients[0]);
    const renderedEmail = renderResolvedQuoteEmail({
      resolved: await resolveQuoteEmail(knex, tenant, templateName, recipientLocale),
      quote,
      companyName,
      portalLink,
      customMessage: input.message,
    });
    const subject = input.subject?.trim() || renderedEmail.subject;

    const emailResult = await sendQuoteEmailWithAttachment({
      tenant,
      quote,
      user,
      recipients,
      subject,
      html: renderedEmail.html,
      text: renderedEmail.text,
      senderId: input.senderId,
    });
    if (!emailResult.success) {
      console.warn(`${logLabel}:`, emailResult.error);
    }
    return { recipients, emailSent: emailResult.success, messageId: emailResult.messageId ?? null };
    } catch (emailError) {
      console.warn(`${logLabel}:`, emailError);
      return { recipients, emailSent: false, messageId: null };
    }
  }

  // Per-recipient path. Dedupe on trimmed + lowercased address.
  const uniqueRecipients = Array.from(new Set(recipients.map(normalizeRecipientEmail)));
  const actorUserId = getActorUserId(user);
  const hasPublicOrigin = await canBuildQuoteReviewLink(tenant);
  const pdf = await createPDFGenerationService(tenant).generatePDF({ quoteId: quote.quote_id, userId: actorUserId ?? '' });
  const results: QuoteEmailRecipientResult[] = [];

  for (const email of uniqueRecipients) {
    let linkId: string | null = null;
    let reviewLinkState: QuoteEmailRecipientResult['reviewLink'];
    try {
      const { contactId, hasPortalAccess } = await resolveRecipientContact(knex, tenant, quote, email);

      // Resolve the template that will render BEFORE touching any token, so a
      // live link is never minted for an email that will not show it.
      const recipientLocale = await resolveQuoteRecipientLocale(tenant, quote, email);
      const resolved = await resolveQuoteEmail(knex, tenant, templateName, recipientLocale);

      let quoteReviewLink: string | undefined;
      if (hasPublicOrigin && !resolved.rendersReviewLink) {
        // Tenant override without {{quoteReviewLink}}: keep the portal link,
        // mint and revoke nothing (earlier delivered links stay valid).
        reviewLinkState = 'not_rendered';
      } else if (hasPublicOrigin) {
        const { link, token } = await replaceLiveQuoteAccessLink(knex, tenant, {
          quote,
          recipient: { contactId, email },
          createdBy: actorUserId ?? null,
          lifetimeHours: linkSettings.linkLifetimeHours,
        });
        linkId = link.link_id;
        quoteReviewLink = (await buildQuoteReviewLink(tenant, token)) ?? undefined;
        if (!quoteReviewLink) {
          // The origin vanished between the check and the mint: do not leave a live link nobody received.
          await revokeQuoteAccessLinks(knex, tenant, { linkId }, 'manual');
          linkId = null;
        }
      }

      const renderedEmail = renderResolvedQuoteEmail({
        resolved,
        quote,
        companyName,
        portalLink,
        quoteReviewLink,
        hasPortalAccess,
        customMessage: input.message,
      });
      const subject = input.subject?.trim() || renderedEmail.subject;

      const emailResult = await sendQuoteEmailWithAttachment({
        tenant,
        quote,
        user,
        recipients: [email],
        subject,
        html: renderedEmail.html,
        text: renderedEmail.text,
        senderId: input.senderId,
        pdf,
      });

      if (!emailResult.success) {
        throw new Error(emailResult.error ? String(emailResult.error) : 'Email send failed');
      }
      results.push({ email, success: true, messageId: emailResult.messageId ?? null, linkId, ...(reviewLinkState ? { reviewLink: reviewLinkState } : {}) });
    } catch (error) {
      if (linkId) {
        try {
          await revokeQuoteAccessLinks(knex, tenant, { linkId }, 'manual');
        } catch (revokeError) {
          console.error(`${logLabel}: failed to revoke link after send failure:`, revokeError);
        }
      }
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`${logLabel} (recipient):`, message);
      results.push({ email, success: false, messageId: null, linkId: null, ...(reviewLinkState ? { reviewLink: reviewLinkState } : {}), error: message });
    }
  }

  const firstSuccess = results.find((r) => r.success);
  return {
    recipients: uniqueRecipients,
    emailSent: Boolean(firstSuccess),
    messageId: firstSuccess?.messageId ?? null,
    perRecipient: results,
  };
};

// Activity metadata. Setting off keeps the original shape; per-recipient adds
// the per-recipient outcome (message id + link id, never the token).
const buildQuoteEmailActivityMetadata = (delivery: QuoteEmailDelivery) => ({
  recipients: delivery.recipients,
  email_sent: delivery.emailSent,
  message_id: delivery.messageId,
  ...(delivery.perRecipient
    ? {
        deliveries: delivery.perRecipient.map((r) => ({
          email: r.email,
          success: r.success,
          message_id: r.messageId,
          link_id: r.linkId,
          ...(r.reviewLink ? { review_link: r.reviewLink } : {}),
          ...(r.error ? { error: r.error } : {}),
        })),
        failed_recipients: delivery.perRecipient.filter((r) => !r.success).map((r) => r.email),
      }
    : {}),
});

/**
 * Result of a send / resend / reminder. `email_delivery` is present only when
 * per-recipient review links were used, and lists who got the email and who
 * did not, so callers can surface a partial failure.
 */
export type QuoteSendResult = IQuote & {
  email_delivery?: {
    sent: string[];
    failed: Array<{ email: string; error: string }>;
  };
};

const withEmailDelivery = (quote: IQuote, delivery: QuoteEmailDelivery): QuoteSendResult => {
  if (!delivery.perRecipient) {
    return quote;
  }
  return {
    ...quote,
    email_delivery: {
      sent: delivery.perRecipient.filter((r) => r.success).map((r) => r.email),
      failed: delivery.perRecipient.filter((r) => !r.success).map((r) => ({ email: r.email, error: r.error ?? 'Email send failed' })),
    },
  };
};

const describeQuoteEmailOutcome = (delivery: QuoteEmailDelivery, verb: string): string => {
  const sent = delivery.perRecipient
    ? delivery.perRecipient.filter((r) => r.success).map((r) => r.email)
    : delivery.recipients;
  const failed = delivery.perRecipient?.filter((r) => !r.success).map((r) => r.email) ?? [];
  return failed.length > 0 ? `${verb} to ${sent.join(', ') || 'no recipients'}; failed for ${failed.join(', ')}` : `${verb} to ${sent.join(', ')}`;
};

async function linkNewQuote(
  trx: Knex.Transaction, tenant: string, user: BillingAuthUser, quoteId: string, opportunityId: string,
) {
  return changeQuoteOpportunity(trx, {
    tenant, quoteId, opportunityId, actorUserId: user.user_id,
    authorize: async (conn, quote) => (await quoteActionAuthorizer(conn, tenant, user))('link', quote),
  });
}

export async function createQuote(input: CreateQuoteInput) {
  return createQuoteWithAssociation(input);
}

export async function createQuoteForOpportunity(opportunityId: string, input: CreateQuoteInput) {
  return createQuoteWithAssociation(input, opportunityId);
}

const createQuoteWithAssociation = withAuth(async (user, { tenant }, input: CreateQuoteInput, opportunityId?: string): Promise<IQuote | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingCreatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const parsedInput = normalizeQuoteDates(createQuoteSchema.parse(input));

  // DD-2/F-2: resolve currency when not explicitly provided. Precedence:
  // explicit input -> quote's client default -> tenant default
  // (default_billing_settings) -> 'USD'. We replicate resolveClientBillingCurrency()
  // with a direct, tenant-scoped read here rather than calling the withAuth action
  // (which would double-resolve auth/tenant and throws on multi-currency contracts).
  // Set explicitly because quotes.currency_code is NOT NULL DEFAULT 'USD'.
  let currencyCode = parsedInput.currency_code;
  if (!currencyCode) {
    if (parsedInput.client_id) {
      const client = await tenantDb(knex, tenant).table('clients')
        .where({ client_id: parsedInput.client_id })
        .select('default_currency_code')
        .first();
      currencyCode = client?.default_currency_code ?? undefined;
    }
    if (!currencyCode) {
      const billingSettings = await tenantDb(knex, tenant).table('default_billing_settings')
        .select('default_currency_code')
        .first();
      currencyCode = billingSettings?.default_currency_code ?? 'USD';
    }
  }

  return withTransaction(knex, async (trx) => {
  const actor = getActorUserId(user);
  await assertQuoteCreateAllowed(trx, tenant, user as BillingAuthUser, {
    client_id: parsedInput.client_id, created_by: actor, status: parsedInput.is_template ? null : 'draft',
  });
  const createdQuote = await Quote.create(trx, tenant, {
    ...parsedInput,
    created_by: actor,
    updated_by: actor,
    currency_code: currencyCode,
    subtotal: input.subtotal ?? 0,
    discount_total: input.discount_total ?? 0,
    tax: input.tax ?? 0,
    total_amount: input.total_amount ?? 0,
  } as any);
  if (opportunityId) await linkNewQuote(trx, tenant, user as BillingAuthUser, createdQuote.quote_id, opportunityId);
  return projectActionQuote(trx, tenant, user as BillingAuthUser, (await Quote.getById(trx, tenant, createdQuote.quote_id))!);
  });
  });
});

/** The saved quote with its lines, keeping what only the update itself could report. */
async function reloadUpdatedQuote(knex: Knex, tenant: string, updated: IQuote): Promise<IQuote> {
  const quote = await Quote.getById(knex, tenant, updated.quote_id) as IQuote;
  return updated.tax_area_changes ? { ...quote, tax_area_changes: updated.tax_area_changes } : quote;
}

export const updateQuote = withAuth(async (
  user,
  { tenant },
  quoteId: string,
  input: Partial<IQuote>
): Promise<IQuote | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
  await assertAuthorizedQuoteMutation(
    trx,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );
  const parsedInput = normalizeQuoteDates(updateQuoteSchema.parse(input));
  const updatedQuote = await Quote.update(trx, tenant, quoteId, { ...parsedInput, updated_by: getActorUserId(user) } as Partial<IQuote>);
  return projectActionQuote(trx, tenant, user as BillingAuthUser, updatedQuote);
  });
  });
});

export const cancelQuote = withAuth(async (user, { tenant }, quoteId: string): Promise<IQuote | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
    const { knex } = await createTenantKnex();
    const { quote } = await runActionQuoteCommand(knex, tenant, user as BillingAuthUser, quoteId, 'cancel',
      async (trx, before) => {
        await QuoteActivity.create(trx, tenant, {
          quote_id: quoteId, activity_type: QUOTE_ACTIVITY_TYPES.cancelled, description: 'Quote cancelled',
          performed_by: getActorUserId(user), metadata: { previous_status: before.status },
        });
      });
    return projectActionQuote(knex, tenant, user as BillingAuthUser, quote);
  });
});

export const getQuote = withAuth(async (
  user,
  { tenant },
  quoteId: string
): Promise<IQuote | null | ActionPermissionError> => {
  const denied = await requireBillingReadPermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const quote = await Quote.getById(knex, tenant, quoteId);
  if (!quote) return null;
  const { decision } = await authorizeQuoteReadDecision(knex, tenant, user as BillingAuthUser, quote);
  if (!decision.allowed) return null;

  // The signer's display name through the one shared resolver: the recorded
  // decision names a contact who signed through an emailed link (no users row,
  // so accepted_by is null); accepted_by covers portal and MSP acceptances.
  if (quote.accepted_at || quote.accepted_by) {
    const recorded = quote.accepted_at
      ? await loadQuoteAcceptance(knex, tenant, quote.quote_id).catch(() => null)
      : null;
    quote.accepted_by_name = await resolveQuoteAcceptedByName(knex, tenant, {
      acceptedBy: quote.accepted_by,
      signerName: recorded?.signerName,
      signerContactId: recorded?.signerContactId,
    });
  }

  // Who signed comes from quote_decisions: an email-link signer has no users row.
  try {
    quote.decisions = await listQuoteDecisions(knex, tenant, quote.quote_id);
  } catch {
    // Non-blocking
  }

  quote.external_source = await loadQuoteExternalSource(knex, tenant, quote.quote_id);

  const projected = createRecordProjectionPolicy(decision.redactedFields, QUOTE_RECORD_SOURCE)
    .project(quote, QUOTE_RECORD_SOURCE) as IQuote | null;
  return projected && projectQuoteCosts(knex, user as BillingAuthUser, projected);
});

/**
 * The editor's tax and totals for its draft rows, straight from the tax engine
 * (caps, brackets, composite rates, region fallbacks, unresolved regions). The
 * same resolution `recalculateQuoteFinancials` stores, so the editor shows what
 * saving will store. Read-only: runs in a tenant-scoped connection and writes
 * nothing, so it is safe to call on every (debounced) edit.
 */
export const calculateQuoteDraftTax = withAuth(async (
  user,
  { tenant },
  input: QuoteDraftTaxInput
): Promise<QuoteDraftTaxResult | ActionPermissionError> => {
  // An authoring aid: portal users never draft quotes, whatever client_id they send.
  if ((user as BillingAuthUser).user_type === 'client') {
    return permissionError('Permission denied: Cannot read quotes', 'msp/quotes:errors.permissions.read');
  }
  const denied = await requireBillingReadPermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  // The draft's tax is billing data about its client, so it is authorized as a
  // quote read: the saved quote (when there is one) and the draft as the editor
  // holds it (its client may have been changed but not yet saved).
  const billingUser = user as BillingAuthUser;
  const readDenied = () => permissionError('Permission denied: Cannot read quotes', 'msp/quotes:errors.permissions.read');
  let saved: IQuote | null = null;
  if (input.quote_id) {
    saved = await getAuthorizedQuoteForRead(knex, tenant, billingUser, input.quote_id);
    if (!saved) {
      return readDenied();
    }
  }
  const draftClientId = input.client_id ?? saved?.client_id ?? null;
  if (draftClientId && draftClientId !== saved?.client_id) {
    const { decision } = await authorizeQuoteReadDecision(knex, tenant, billingUser, {
      quote_id: saved?.quote_id,
      created_by: saved?.created_by ?? billingUser.user_id,
      client_id: draftClientId,
    });
    if (!decision.allowed) {
      return readDenied();
    }
  }

  return resolveQuoteDraftTax(knex, tenant, input);
});

/**
 * The quote's document render model — the same view model the PDF/email render uses, so a layout
 * preview of an existing quote matches what the client receives. Read-authorized per record.
 */
export const getQuoteForRendering = withAuth(async (
  user,
  { tenant },
  quoteId: string
): Promise<QuoteViewModel | null | ActionPermissionError> => {
  const denied = await requireBillingReadPermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const quote = await Quote.getById(knex, tenant, quoteId);
  if (!quote) return null;
  const { decision } = await authorizeQuoteReadDecision(knex, tenant, user as BillingAuthUser, quote);
  if (!decision.allowed) return null;
  const viewModel = await mapLoadedQuoteToViewModel(knex, tenant, quote);
  await attachQuoteLineImages(knex, tenant, viewModel);
  return projectQuoteViewModel(viewModel, decision.redactedFields);
});

export const listQuotes = withAuth(async (
  user,
  { tenant },
  options: QuoteListOptions = {}
): Promise<PaginatedResult<IQuoteListItem> | ActionPermissionError> => {
  const denied = await requireBillingReadPermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const page = Number.isFinite(options.page) && (options.page ?? 0) > 0 ? Number(options.page) : 1;
  const pageSize =
    Number.isFinite(options.pageSize) && (options.pageSize ?? 0) > 0
      ? Math.min(Number(options.pageSize), 200)
      : 25;

  const authorize = await quoteActionAuthorizer(knex, tenant, user as BillingAuthUser);
  const projections = new WeakMap<IQuoteListItem, IQuoteListItem>();
  const authorizedPage = await buildAuthorizationAwarePage<IQuoteListItem>({
    page,
    limit: pageSize,
    fetchPage: (sourcePage, sourceLimit) =>
      Quote.listByTenant(knex, tenant, { ...options, page: sourcePage, pageSize: sourceLimit }),
    authorizeRecord: async (quote) => {
      const decision = await authorize('read', quote);
      if (!decision.allowed) return false;
      const projected = createRecordProjectionPolicy(decision.redactedFields, QUOTE_RECORD_SOURCE)
        .project(quote, QUOTE_RECORD_SOURCE);
      if (!projected) return false;
      projections.set(quote, projected as IQuoteListItem);
      return true;
    },
    scanLimit: Math.max(pageSize, 100),
  });
  const redactedData = authorizedPage.data.map((quote) => projections.get(quote)!);

  const clientIds = Array.from(
    new Set(redactedData.map((q) => q.client_id).filter((id): id is string => Boolean(id)))
  );
  const logoUrlsMap = clientIds.length > 0
    ? await getClientLogoUrlsBatch(clientIds, tenant)
    : new Map<string, string | null>();
  const dataWithLogos = redactedData.map((q) => ({
    ...q,
    logoUrl: q.client_id ? logoUrlsMap.get(q.client_id) ?? null : null,
  }));

  return {
    data: dataWithLogos,
    total: authorizedPage.total,
    page,
    pageSize,
    totalPages: Math.ceil(authorizedPage.total / pageSize) || 1,
  };
});

export const deleteQuote = withAuth(async (
  user,
  { tenant },
  quoteId: string
): Promise<Awaited<ReturnType<typeof Quote.delete>> | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingDeletePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
  await assertAuthorizedQuoteMutation(
    trx,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot delete quote',
    'delete'
  );
  return await Quote.delete(trx, tenant, quoteId);
  });
  });
});

export const addQuoteItem = withAuth(async (
  user,
  { tenant },
  input: CreateQuoteItemInput
): Promise<IQuoteItem | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
  const parsedInput = createQuoteItemSchema.parse(input);
  await assertAuthorizedQuoteMutation(
    trx,
    tenant,
    user as BillingAuthUser,
    parsedInput.quote_id,
    'Permission denied: Cannot update quote'
  );

  const item = await QuoteItem.create(trx, tenant, { ...parsedInput, created_by: getActorUserId(user) } as any);
  return (await projectActionItems(trx, tenant, user as BillingAuthUser, parsedInput.quote_id, [item]))[0] ?? {} as IQuoteItem;
  });
  });
});

export const updateQuoteItem = withAuth(async (
  user,
  { tenant },
  quoteItemId: string,
  input: UpdateQuoteItemInput
): Promise<IQuoteItem | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
  const parsedInput = updateQuoteItemSchema.parse(input);
  const quoteItem = await tenantDb(trx, tenant).table('quote_items')
    .where({ quote_item_id: quoteItemId })
    .first<{ quote_id: string; quote_item_id: string }>('quote_id', 'quote_item_id');
  if (!quoteItem) {
    throw new Error(`Quote item ${quoteItemId} not found in tenant ${tenant}`);
  }
  if (typeof parsedInput.quote_id === 'string' && parsedInput.quote_id !== quoteItem.quote_id) {
    throw new Error('Quote item updates cannot move items across quotes.');
  }
  await assertAuthorizedQuoteMutation(
    trx,
    tenant,
    user as BillingAuthUser,
    quoteItem.quote_id,
    'Permission denied: Cannot update quote'
  );

  const item = await QuoteItem.update(trx, tenant, quoteItemId, { ...parsedInput, updated_by: getActorUserId(user) });
  return (await projectActionItems(trx, tenant, user as BillingAuthUser, quoteItem.quote_id, [item]))[0] ?? {} as IQuoteItem;
  });
  });
});

export const removeQuoteItem = withAuth(async (
  user,
  { tenant },
  quoteItemId: string
): Promise<boolean | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
  const quoteItem = await tenantDb(trx, tenant).table('quote_items')
    .where({ quote_item_id: quoteItemId })
    .first<{ quote_id: string; quote_item_id: string }>('quote_id', 'quote_item_id');
  if (!quoteItem) {
    throw new Error(`Quote item ${quoteItemId} not found in tenant ${tenant}`);
  }
  await assertAuthorizedQuoteMutation(
    trx,
    tenant,
    user as BillingAuthUser,
    quoteItem.quote_id,
    'Permission denied: Cannot update quote'
  );
  return await QuoteItem.delete(trx, tenant, quoteItemId);
  });
  });
});

export const reorderQuoteItems = withAuth(async (
  user,
  { tenant },
  quoteId: string,
  orderedQuoteItemIds: string[]
): Promise<IQuoteItem[] | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
  await assertAuthorizedQuoteMutation(
    trx,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );
  const items = await QuoteItem.reorder(trx, tenant, quoteId, orderedQuoteItemIds);
  return projectActionItems(trx, tenant, user as BillingAuthUser, quoteId, items);
  });
  });
});

// Columns the write path derives from one another: replacing the visible one
// would also rewrite the hidden one.
const QUOTE_COUPLED_FIELDS = [
  ['terms_and_conditions', 'terms_and_conditions_block'],
  ['unit_of_measure', 'unit_code'],
  // Not a column: the choice rewrites the line's stored picture.
  ['image_choice', 'image_document_id', 'image_file_id', 'image_hidden'],
];

/**
 * Drops the fields this user cannot read, so the editor's stand-in for a hidden
 * value (an empty string, 0, null) never replaces the stored one. It asks the
 * read policy about the field, not the value: a visible null is still written.
 */
function withoutUnreadableFields<T extends object>(input: T, readable: (field: string) => boolean): T {
  return Object.fromEntries(Object.entries(input).filter(([field]) =>
    (QUOTE_COUPLED_FIELDS.find((group) => group.includes(field)) ?? [field]).every(readable))) as T;
}

/**
 * The quote editor's save for an existing quote or business template: the
 * header and the full line list in one transaction. A client change has to be
 * atomic, because the header refuses lines still sited at the old client and
 * the lines refuse sites of a client the header does not name yet.
 */
export const saveQuoteWithItems = withAuth(async (
  user,
  { tenant },
  quoteId: string,
  input: SaveQuoteWithItemsInput
): Promise<IQuote | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
  // Locks the quote row, which every line writer also takes.
  const existingQuote = await assertAuthorizedQuoteMutation(
    trx,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );
  // Decided on the stored quote, before anything is written. Stored values the
  // user cannot read are left alone; new lines keep what the user entered.
  const { decision } = await authorizeQuoteReadDecision(trx, tenant, user as BillingAuthUser, existingQuote);
  if (!decision.allowed) {
    throw new Error('Permission denied: Cannot update quote');
  }
  const policy = createRecordProjectionPolicy(decision.redactedFields, QUOTE_RECORD_SOURCE);
  const costReadable = await canViewQuoteCost(trx, user as BillingAuthUser);
  const lineReadable = (field: string) =>
    (costReadable || !isQuoteCostField(field)) && policy.readable(field, QUOTE_LINE_RECORD_SOURCE);
  // Filtered before parsing: a stand-in such as an empty title would not validate.
  const header = normalizeQuoteDates(updateQuoteSchema.parse(
    withoutUnreadableFields(input.quote, (field) => policy.readable(field, QUOTE_RECORD_SOURCE)),
  ));
  const actor = getActorUserId(user);

  const storedIds = new Set(await tenantDb(trx, tenant).table('quote_items')
    .where({ quote_id: quoteId })
    .pluck('quote_item_id') as string[]);
  const keptIds = input.items.flatMap((item) => (item.quote_item_id ? [item.quote_item_id] : []));
  const namedIds = [...keptIds, ...input.removed_item_ids];
  const foreignId = namedIds.find((id) => !storedIds.has(id));
  if (foreignId) {
    throw new Error(`Quote item ${foreignId} not found in tenant ${tenant}`);
  }
  // Each stored line is named exactly once; anything else means the editor's
  // copy is out of date.
  if (namedIds.length !== storedIds.size || new Set(namedIds).size !== namedIds.length) {
    throw new Error(QUOTE_LINES_CHANGED_MESSAGE);
  }
  // The editor omits a hidden price or cost. One that arrives anyway (typed over,
  // or an old page's stand-in) is refused rather than dropped without a word.
  const hiddenPriceFields = QUOTE_LINE_PRICE_FIELDS.filter((field) => !lineReadable(field));
  if (input.items.some((item) => item.quote_item_id && hiddenPriceFields.some((field) => item[field] !== undefined))) {
    throw new Error(HIDDEN_PRICE_REFUSALS.storedValue.message);
  }

  for (const removedId of input.removed_item_ids) {
    await QuoteItem.delete(trx, tenant, removedId);
  }

  // A header write refuses to strand a line at the old client's location, so
  // kept sites are cleared first; each submitted site is then checked against
  // the new client.
  const clientChanged = header.client_id !== undefined && header.client_id !== existingQuote.client_id;
  // The editor still holds the old client's areas, and must not write them back.
  const oldClientAreas = clientChanged && !existingQuote.is_template
    ? (await loadClientTaxAreas(trx, tenant, existingQuote.client_id)).areas
    : null;
  if (clientChanged && keptIds.length > 0) {
    await tenantDb(trx, tenant).table('quote_items')
      .where({ quote_id: quoteId })
      .whereIn('quote_item_id', keptIds)
      .update({ location_id: null });
  }

  // A contact the user cannot see still belongs to the old client, like a site.
  const contactReset = clientChanged && !policy.readable('contact_id', QUOTE_RECORD_SOURCE) ? { contact_id: null } : {};
  const { tax_area_changes: taxAreaChanges } = await Quote.update(
    trx, tenant, quoteId, { ...header, ...contactReset, updated_by: actor } as Partial<IQuote>,
  );

  const storedIdByLocalId = new Map<string, string>(
    input.items.flatMap((item) => (item.quote_item_id ? [[item.local_id, item.quote_item_id] as const] : [])),
  );
  const savedIds: string[] = new Array(input.items.length);
  // Discounts last, so a discount can target a line created by this save.
  const writeOrder = input.items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => Number(Boolean(left.item.is_discount)) - Number(Boolean(right.item.is_discount)));

  for (const { item, index } of writeOrder) {
    const { local_id: localId, quote_item_id: storedId, needs_price: _needsPrice, ...fields } = item;
    // Same unmatched-target rule as createDraftItemsOnQuote: the id is kept so
    // the discount stays item-scoped instead of widening to the whole quote.
    const appliesToItemId = fields.applies_to_item_id
      ? (storedIdByLocalId.get(fields.applies_to_item_id) ?? fields.applies_to_item_id)
      : fields.applies_to_item_id;
    const payload = {
      ...fields,
      applies_to_item_id: appliesToItemId,
      // Same rule as the editor's preview: a saved line naming an old-client area is resolved again.
      ...(storedId && fields.tax_region && oldClientAreas?.has(fields.tax_region) ? { tax_region: null } : {}),
    };

    if (storedId) {
      const visible = withoutUnreadableFields(payload, lineReadable);
      await QuoteItem.update(trx, tenant, storedId, { ...updateQuoteItemSchema.parse(visible), updated_by: actor });
      savedIds[index] = storedId;
    } else {
      const parsed = createQuoteItemSchema.parse({ ...payload, quote_id: quoteId });
      const created = await QuoteItem.create(trx, tenant, { ...parsed, created_by: actor } as any);
      storedIdByLocalId.set(localId, created.quote_item_id);
      savedIds[index] = created.quote_item_id;
    }
  }

  if (savedIds.length > 0) {
    await QuoteItem.reorder(trx, tenant, quoteId, savedIds);
  }

  const saved = (await Quote.getById(trx, tenant, quoteId))!;
  return projectActionQuote(trx, tenant, user as BillingAuthUser,
    taxAreaChanges ? { ...saved, tax_area_changes: taxAreaChanges } : saved);
  });
  });
});

/**
 * Copy source quote items into a target quote, remapping item-targeted
 * discount references (applies_to_item_id) onto the newly created rows.
 *
 * Discount targets are base items, so all non-discount rows are created first
 * while their new ids are recorded; discounts are created afterwards with
 * applies_to_item_id pointing at the copied target. This keeps item-targeted
 * discounts resolvable even when a discount is stored ahead of its target in
 * the source list, and regardless of creation-time cadence flags.
 *
 * Every caller (create-from-template / duplicate / save-as-template) is one of
 * the server-internal copy flows allowed to replay a catalog-description
 * snapshot verbatim, so each row's stored snapshot is passed through
 * QuoteItem.create's internal channel rather than being re-derived from the
 * live catalog — including `null`, which records "no description captured".
 */
export async function copyQuoteItemsToQuote(
  trx: Knex.Transaction,
  tenant: string,
  targetQuoteId: string,
  sourceItems: IQuoteItem[],
  options: {
    forceSelected?: boolean;
    createdBy?: string | null;
    /** A line without a picture takes its product's current one, unless "No image" was chosen. */
    fromTemplate?: boolean;
    /** Keep the source's cost on catalog lines instead of the catalog's current one. */
    keepStoredCosts?: boolean;
  } = {}
): Promise<void> {
  const baseItems = sourceItems.filter((item) => !item.is_discount);
  const discountItems = sourceItems.filter((item) => item.is_discount);
  const oldToNew = new Map<string, string>();

  const createItem = async (sourceItem: IQuoteItem, appliesToItemId: string | null): Promise<IQuoteItem> => {
    return QuoteItem.create(trx, tenant, {
      quote_id: targetQuoteId,
      service_id: sourceItem.service_id ?? null,
      service_item_kind: sourceItem.service_item_kind ?? null,
      service_name: sourceItem.service_name ?? null,
      service_sku: sourceItem.service_sku ?? null,
      billing_method: sourceItem.billing_method ?? null,
      description: sourceItem.description,
      quantity: sourceItem.quantity,
      unit_price: sourceItem.unit_price,
      unit_of_measure: sourceItem.unit_of_measure ?? null,
      display_order: sourceItem.display_order,
      phase: sourceItem.phase ?? null,
      is_optional: sourceItem.is_optional,
      is_selected: options.forceSelected === true ? true : (sourceItem.is_selected ?? true),
      is_recurring: sourceItem.is_recurring,
      billing_frequency: sourceItem.billing_frequency ?? null,
      is_discount: sourceItem.is_discount ?? false,
      discount_type: sourceItem.discount_type ?? null,
      discount_percentage: sourceItem.discount_percentage ?? null,
      applies_to_item_id: appliesToItemId,
      applies_to_service_id: sourceItem.applies_to_service_id ?? null,
      is_taxable: sourceItem.is_taxable ?? true,
      tax_region: sourceItem.tax_region ?? null,
      tax_rate: sourceItem.tax_rate ?? null,
      location_id: sourceItem.location_id ?? null,
      created_by: options.createdBy,
    }, {
      // A line whose catalog entry is gone has only its stored cost to keep.
      ...(!sourceItem.service_id || options.keepStoredCosts
        ? { costSnapshot: { cost: sourceItem.cost ?? null, cost_currency: sourceItem.cost_currency ?? null } }
        : {}),
      catalogDescriptionSnapshot: sourceItem.catalog_description ?? null,
      catalogDescriptionEdited: sourceItem.catalog_description_edited ?? false,
      imageSnapshot: options.fromTemplate ? templateLineImageOf(sourceItem) : quoteLineImageOf(sourceItem),
    });
  };

  for (const item of baseItems) {
    const createdItem = await createItem(item, null);
    oldToNew.set(item.quote_item_id, createdItem.quote_item_id);
  }

  for (const item of discountItems) {
    // Preserve unmatched scope: when the discount's item target is not among
    // the copied base rows (it was already dangling/removed in the source),
    // keep the original target id so the copied discount stays item-scoped and
    // resolves to zero. Replacing it with null would turn the discount into a
    // whole-quote discount and broaden what it reduces.
    const remappedTarget = item.applies_to_item_id
      ? (oldToNew.get(item.applies_to_item_id) ?? item.applies_to_item_id)
      : null;
    await createItem(item, remappedTarget);
  }
}

const TEMPLATE_ROW_FIELDS = [
  'service_id', 'description', 'quantity', 'unit_price', 'unit_of_measure', 'unit_code', 'phase',
  'is_optional', 'is_selected', 'is_recurring', 'billing_frequency', 'billing_method', 'is_discount',
  'discount_type', 'discount_percentage', 'applies_to_item_id', 'applies_to_service_id', 'is_taxable',
  'tax_region', 'tax_rate', 'location_id', 'cost', 'cost_currency',
] as const;

type StoredLineCost = NonNullable<QuoteItemCreateOptions['costSnapshot']>;

/**
 * Completes the editor's create-from-template rows with the template values this
 * user cannot read, under the read decision on the template. A row that cannot
 * be traced to its template line is refused while a price or cost is hidden:
 * guessing would save it at zero.
 */
function fillHiddenTemplateValues(input: {
  template: IQuote;
  redactedFields: readonly string[];
  /** The user lacks the catalog-cost grant, whatever the record decision says. */
  costHidden: boolean;
  currencyCode: string | null | undefined;
  rows: CreateQuoteFromTemplateItemInput[];
  resolveLocationId: (locationId?: string | null) => string | null;
}): { rows: CreateQuoteFromTemplateItemInput[]; storedCosts: Map<CreateQuoteFromTemplateItemInput, StoredLineCost> } {
  const { template, rows } = input;
  const storedLines = new Map((template.quote_items ?? []).map((line) => [line.quote_item_id, line]));
  const localIdByTemplateItemId = new Map<string, string>();
  for (const row of rows) {
    const templateItemId = row.template_item_id;
    if (templateItemId === undefined || templateItemId === null) continue;
    // Also stops the field being used to copy prices from another quote.
    if (!storedLines.has(templateItemId) || localIdByTemplateItemId.has(templateItemId)) {
      throw new Error(HIDDEN_PRICE_REFUSALS.templateLine.message);
    }
    localIdByTemplateItemId.set(templateItemId, row.local_id);
  }

  const policy = createRecordProjectionPolicy(input.redactedFields, QUOTE_RECORD_SOURCE);
  const hidden = TEMPLATE_ROW_FIELDS.filter((field) =>
    (input.costHidden && isQuoteCostField(field)) || !policy.readable(field, QUOTE_LINE_RECORD_SOURCE));
  const hiddenPrices = QUOTE_LINE_PRICE_FIELDS.filter((field) => hidden.includes(field));
  // Rules that hide the lines themselves (or their ids) serve the editor none of them.
  const served = policy.project(template, QUOTE_RECORD_SOURCE)?.quote_items?.length ?? 0;
  if (served < storedLines.size
    || (hiddenPrices.length > 0 && rows.some((row) => row.template_item_id === undefined))) {
    throw new Error(HIDDEN_PRICE_REFUSALS.templateSource.message);
  }

  const storedCosts = new Map<CreateQuoteFromTemplateItemInput, StoredLineCost>();
  const filled = rows.map((row) => {
    const stored = row.template_item_id ? storedLines.get(row.template_item_id) : undefined;
    if (!stored) return row;
    if (hiddenPrices.some((field) => row[field] !== undefined)) {
      throw new Error(HIDDEN_PRICE_REFUSALS.storedValue.message);
    }
    // Stored numbers would silently take on another currency.
    if (hiddenPrices.includes('unit_price')
      && !(stored.is_discount && stored.discount_type === 'percentage')
      && (!policy.readable('currency_code', QUOTE_RECORD_SOURCE) || input.currencyCode !== template.currency_code)) {
      throw new Error(HIDDEN_PRICE_REFUSALS.templateCurrency.message);
    }

    const values: Record<string, unknown> = Object.fromEntries(hidden.map((field) => [field, stored[field] ?? null]));
    if (hidden.includes('location_id')) {
      // A site the user picked for the new quote is their own choice, not a stand-in.
      values.location_id = row.location_id ?? input.resolveLocationId(stored.location_id);
    }
    if (hidden.includes('applies_to_item_id') && stored.applies_to_item_id) {
      values.applies_to_item_id = localIdByTemplateItemId.get(stored.applies_to_item_id) ?? stored.applies_to_item_id;
    }
    const completed = { ...row, ...values } as CreateQuoteFromTemplateItemInput;
    // A line with no catalog entry has no other source for its cost.
    const customLine = !stored.service_id && !row.service_id;
    if (hidden.includes('cost') || hidden.includes('cost_currency') || customLine) {
      // The stored cost, even where a product's catalog cost has since changed.
      storedCosts.set(completed, { cost: stored.cost ?? null, cost_currency: stored.cost_currency ?? null });
    }
    return completed;
  });
  return { rows: filled, storedCosts };
}

/**
 * Create editor draft rows on a freshly created quote.
 *
 * Used by create-from-template when the user had already arranged items before
 * saving: those drafts — including their per-item locations — are what gets
 * persisted, instead of the template's own rows. Mirrors
 * `copyQuoteItemsToQuote`'s two-phase create so an item-targeted discount
 * still resolves, remapping each client `local_id` onto the id assigned here.
 *
 * Draft rows are caller-supplied, so they carry no catalog-description
 * snapshot: `QuoteItem.create` re-captures the authoritative catalog text.
 */
async function createDraftItemsOnQuote(
  trx: Knex.Transaction,
  tenant: string,
  targetQuoteId: string,
  draftItems: CreateQuoteFromTemplateItemInput[],
  options: {
    createdBy?: string | null;
    resolveLocationId: (locationId?: string | null) => string | null;
    /** Template costs to keep in place of the catalog's current ones. */
    storedCosts?: Map<CreateQuoteFromTemplateItemInput, StoredLineCost>;
  }
): Promise<void> {
  const unresolved = draftItems.find((item) => item.needs_price === true);
  if (unresolved) {
    throw new Error(`Set an explicit ${unresolved.service_name ?? 'item'} price in the quote currency before saving. Enter 0 if zero is intentional.`);
  }
  const localToNew = new Map<string, string>();
  const displayOrderByLocalId = new Map<string, number>();
  draftItems.forEach((item, index) => displayOrderByLocalId.set(item.local_id, index));

  const createItem = async (
    draft: CreateQuoteFromTemplateItemInput,
    appliesToItemId: string | null
  ): Promise<IQuoteItem> => {
    return QuoteItem.create(trx, tenant, {
      quote_id: targetQuoteId,
      service_id: draft.service_id ?? null,
      description: draft.description,
      quantity: draft.quantity,
      unit_price: draft.unit_price ?? 0,
      unit_of_measure: draft.unit_of_measure ?? null,
      unit_code: draft.unit_code ?? null,
      display_order: displayOrderByLocalId.get(draft.local_id) ?? 0,
      phase: draft.phase ?? null,
      is_optional: draft.is_optional ?? false,
      is_selected: draft.is_selected ?? true,
      is_recurring: draft.is_recurring ?? false,
      billing_frequency: draft.billing_frequency ?? null,
      billing_method: draft.billing_method ?? null,
      is_discount: draft.is_discount ?? false,
      discount_type: draft.discount_type ?? null,
      discount_percentage: draft.discount_percentage ?? null,
      applies_to_item_id: appliesToItemId,
      applies_to_service_id: draft.applies_to_service_id ?? null,
      is_taxable: draft.is_taxable ?? true,
      tax_region: draft.tax_region ?? null,
      tax_rate: draft.tax_rate ?? null,
      location_id: options.resolveLocationId(draft.location_id),
      // Override text is an explicit payload write (not the snapshot channel),
      // so the model derives the edited flag. Only present when the editor sent it.
      ...(draft.catalog_description !== undefined ? { catalog_description: draft.catalog_description } : {}),
      image_choice: draft.image_choice,
      created_by: options.createdBy,
    } as any, { costSnapshot: options.storedCosts?.get(draft) });
  };

  for (const draft of draftItems.filter((item) => !item.is_discount)) {
    const createdItem = await createItem(draft, null);
    localToNew.set(draft.local_id, createdItem.quote_item_id);
  }

  for (const draft of draftItems.filter((item) => item.is_discount)) {
    // Same unmatched-target rule as the copy path: an unresolvable target id
    // is kept so the discount stays item-scoped and resolves to zero rather
    // than silently widening into a whole-quote discount.
    const remappedTarget = draft.applies_to_item_id
      ? (localToNew.get(draft.applies_to_item_id) ?? draft.applies_to_item_id)
      : null;
    await createItem(draft, remappedTarget);
  }
}

export async function createQuoteFromTemplate(templateQuoteId: string, input: CreateQuoteFromTemplateInput) {
  return createQuoteFromTemplateWithAssociation(templateQuoteId, input);
}

export async function createQuoteFromTemplateForOpportunity(
  opportunityId: string, templateQuoteId: string, input: CreateQuoteFromTemplateInput,
) {
  return createQuoteFromTemplateWithAssociation(templateQuoteId, input, opportunityId);
}

const createQuoteFromTemplateWithAssociation = withAuth(async (
  user,
  { tenant },
  templateQuoteId: string,
  input: CreateQuoteFromTemplateInput,
  opportunityId?: string
): Promise<IQuote | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const allowedFields = createQuoteSchemaInputFields();
  for (const field of Object.keys(input)) {
    if (field !== 'items' && !allowedFields.has(field)) return actionError('Invalid quote creation field');
  }
  const denied = await requireBillingCreatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();

  const unresolvedPrice = input.items?.find((item) => item.needs_price === true);
  if (unresolvedPrice) {
    throw new Error(`Set an explicit ${unresolvedPrice.service_name ?? 'item'} price in the quote currency before saving. Enter 0 if zero is intentional.`);
  }

  return await withTransaction(knex, async (trx) => {
    const template = await getQuoteCopySource(trx, tenant, user as BillingAuthUser, templateQuoteId);

    if (!template.is_template) {
      throw new Error(`Quote ${templateQuoteId} is not a template`);
    }

    const actorUserId = getActorUserId(user);

    // Resolve the two terms fields together. `undefined` means "not supplied"
    // (inherit from the template); `null` means an explicit clear. Resolving
    // them independently would let a plain-text override silently inherit the
    // template's block (which then wins during normalization), and would turn
    // an explicit clear back into the template's terms.
    const termsSupplied =
      input.terms_and_conditions !== undefined || input.terms_and_conditions_block !== undefined;
    const resolvedTermsAndConditions = termsSupplied
      ? (input.terms_and_conditions !== undefined ? (input.terms_and_conditions ?? null) : null)
      : (template.terms_and_conditions ?? null);
    const resolvedTermsAndConditionsBlock = termsSupplied
      ? (input.terms_and_conditions_block !== undefined ? (input.terms_and_conditions_block ?? null) : null)
      : (template.terms_and_conditions_block ?? null);

    const parsedQuote = normalizeQuoteDates(createQuoteSchema.parse({
      client_id: input.client_id,
      contact_id: input.contact_id ?? null,
      title: input.title ?? template.title,
      description: input.description ?? template.description ?? null,
      quote_date: input.quote_date,
      valid_until: input.valid_until,
      po_number: input.po_number ?? null,
      recurring_section_title: input.recurring_section_title !== undefined
        ? input.recurring_section_title
        : template.recurring_section_title ?? null,
      onetime_section_title: input.onetime_section_title !== undefined
        ? input.onetime_section_title
        : template.onetime_section_title ?? null,
      internal_notes: input.internal_notes ?? template.internal_notes ?? null,
      client_notes: input.client_notes ?? template.client_notes ?? null,
      terms_and_conditions: resolvedTermsAndConditions,
      terms_and_conditions_block: resolvedTermsAndConditionsBlock,
      currency_code: input.currency_code ?? template.currency_code,
      is_template: false,
    }));

    await assertQuoteCreateAllowed(trx, tenant, user as BillingAuthUser, {
      client_id: parsedQuote.client_id, created_by: actorUserId, status: 'draft',
    });
    const createdQuote = await Quote.create(trx, tenant, {
      ...parsedQuote,
      created_by: actorUserId,
      updated_by: actorUserId,
      // `createQuoteSchema` has no template_id, so the parsed payload drops the
      // document-layout choice and the editor's selection came back as "use
      // default layout" after the first save. Carry it explicitly: a supplied
      // value wins (including an explicit null, which is what the editor sends
      // for "use default"), and a caller that omits it inherits the business
      // template's own layout.
      template_id: input.template_id !== undefined
        ? (input.template_id ?? null)
        : (template.template_id ?? null),
      subtotal: input.subtotal ?? 0,
      discount_total: input.discount_total ?? 0,
      tax: input.tax ?? 0,
      total_amount: input.total_amount ?? 0,
    } as any);

    // Locations belong to a client. A template authored against another client
    // (or a draft row carrying a previously selected client's location) must
    // never pin an item to a location this quote's client does not own, so
    // anything outside the client's own set is nulled here rather than
    // persisted and then rendered under a foreign address. The set is the same
    // active-locations set the editor's picker offers, so a nulled item lands
    // in a group the user can actually re-site.
    const clientLocationRows = parsedQuote.client_id
      ? await tenantDb(trx, tenant).table('client_locations')
          .select('location_id')
          .where({ client_id: parsedQuote.client_id, is_active: true })
      : [];
    const clientLocationIds = new Set(
      (clientLocationRows as Array<{ location_id?: string | null }>)
        .map((row) => row.location_id)
        .filter((locationId): locationId is string => Boolean(locationId))
    );
    const resolveLocationId = (locationId?: string | null): string | null =>
      locationId && clientLocationIds.has(locationId) ? locationId : null;

    const costHidden = !await canViewQuoteCost(trx, user as BillingAuthUser);
    if (Array.isArray(input.items)) {
      const { decision } = await authorizeQuoteReadDecision(trx, tenant, user as BillingAuthUser, template);
      const { rows, storedCosts } = fillHiddenTemplateValues({
        template,
        redactedFields: decision.redactedFields,
        costHidden,
        currencyCode: parsedQuote.currency_code,
        rows: input.items,
        resolveLocationId,
      });
      await createDraftItemsOnQuote(trx, tenant, createdQuote.quote_id, rows, {
        createdBy: actorUserId,
        resolveLocationId: (locationId) => locationId ?? null,
        storedCosts,
      });
    } else {
      await copyQuoteItemsToQuote(
        trx,
        tenant,
        createdQuote.quote_id,
        (template.quote_items ?? []).map((item) => ({
          ...item,
          location_id: resolveLocationId(item.location_id),
        })),
        // A user who cannot see the template's costs keeps them as stored.
        { createdBy: actorUserId, fromTemplate: true, keepStoredCosts: costHidden },
      );
    }

    await recalculateQuoteFinancials(trx, tenant, createdQuote.quote_id);

    if (opportunityId) await linkNewQuote(trx, tenant, user as BillingAuthUser, createdQuote.quote_id, opportunityId);
    return projectActionQuote(trx, tenant, user as BillingAuthUser, (await Quote.getById(trx, tenant, createdQuote.quote_id))!);
  });
  });
});

export const duplicateQuote = withAuth(async (
  user,
  { tenant },
  quoteId: string
): Promise<IQuote | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingCreatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();

  return await withTransaction(knex, async (trx) => {
    const sourceQuote = await getQuoteCopySource(trx, tenant, user as BillingAuthUser, quoteId);

    if (sourceQuote.is_template) {
      throw new Error('Use createQuoteFromTemplate for business templates');
    }

    const actorUserId = getActorUserId(user);
    await assertQuoteCreateAllowed(trx, tenant, user as BillingAuthUser, {
      client_id: sourceQuote.client_id ?? null, created_by: actorUserId, status: 'draft',
    });
    const duplicatedQuote = await Quote.create(trx, tenant, {
      client_id: sourceQuote.client_id ?? null,
      contact_id: sourceQuote.contact_id ?? null,
      title: sourceQuote.title,
      description: sourceQuote.description ?? null,
      quote_date: sourceQuote.quote_date ?? null,
      valid_until: sourceQuote.valid_until ?? null,
      po_number: sourceQuote.po_number ?? null,
      recurring_section_title: sourceQuote.recurring_section_title?.trim() || null,
      onetime_section_title: sourceQuote.onetime_section_title?.trim() || null,
      internal_notes: sourceQuote.internal_notes ?? null,
      client_notes: sourceQuote.client_notes ?? null,
      terms_and_conditions: sourceQuote.terms_and_conditions ?? null,
      terms_and_conditions_block: sourceQuote.terms_and_conditions_block ?? null,
      currency_code: sourceQuote.currency_code,
      tax_source: sourceQuote.tax_source ?? 'internal',
      is_template: false,
      created_by: actorUserId,
      subtotal: 0,
      discount_total: 0,
      tax: 0,
      total_amount: 0,
    } as any);

    await copyQuoteItemsToQuote(trx, tenant, duplicatedQuote.quote_id, sourceQuote.quote_items ?? [], {
      createdBy: actorUserId,
    });

    await recalculateQuoteFinancials(trx, tenant, duplicatedQuote.quote_id);

    await QuoteActivity.create(trx, tenant, {
      quote_id: duplicatedQuote.quote_id,
      activity_type: 'duplicated',
      description: `Quote duplicated from ${sourceQuote.quote_number || sourceQuote.title}`,
      performed_by: actorUserId,
      metadata: { source_quote_id: sourceQuote.quote_id },
    });

    return projectActionQuote(trx, tenant, user as BillingAuthUser, (await Quote.getById(trx, tenant, duplicatedQuote.quote_id))!);
  });
  });
});

export const saveQuoteAsTemplate = withAuth(async (
  user,
  { tenant },
  quoteId: string
): Promise<IQuote | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  if ((user as any).user_type === 'client') {
    throw new Error('Permission denied: operation not available in client portal');
  }

  const denied = await requireBillingCreatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();

  return await withTransaction(knex, async (trx) => {
    const sourceQuote = await getQuoteCopySource(trx, tenant, user as BillingAuthUser, quoteId);

    if (sourceQuote.is_template) {
      throw new Error('Quote is already a template');
    }

    const actorUserId = getActorUserId(user);
    await assertQuoteCreateAllowed(trx, tenant, user as BillingAuthUser, {
      client_id: null, created_by: actorUserId, status: null,
    });
    const templateQuote = await Quote.create(trx, tenant, {
      client_id: null,
      contact_id: null,
      title: `${sourceQuote.title} Template`,
      description: sourceQuote.description ?? null,
      quote_date: null,
      valid_until: null,
      po_number: null,
      recurring_section_title: sourceQuote.recurring_section_title?.trim() || null,
      onetime_section_title: sourceQuote.onetime_section_title?.trim() || null,
      internal_notes: sourceQuote.internal_notes ?? null,
      client_notes: sourceQuote.client_notes ?? null,
      terms_and_conditions: sourceQuote.terms_and_conditions ?? null,
      terms_and_conditions_block: sourceQuote.terms_and_conditions_block ?? null,
      currency_code: sourceQuote.currency_code,
      tax_source: sourceQuote.tax_source ?? 'internal',
      is_template: true,
      opportunity_id: null,
      created_by: actorUserId,
      subtotal: 0,
      discount_total: 0,
      tax: 0,
      total_amount: 0,
    } as any);

    await copyQuoteItemsToQuote(trx, tenant, templateQuote.quote_id, (sourceQuote.quote_items ?? []).map((item) => ({ ...item, location_id: null })), {
      forceSelected: true,
      createdBy: actorUserId,
    });

    await recalculateQuoteFinancials(trx, tenant, templateQuote.quote_id);

    await QuoteActivity.create(trx, tenant, {
      quote_id: templateQuote.quote_id,
      activity_type: 'created_from_quote',
      description: `Template created from ${sourceQuote.quote_number || sourceQuote.title}`,
      performed_by: actorUserId,
      metadata: { source_quote_id: sourceQuote.quote_id },
    });

    return projectActionQuote(trx, tenant, user as BillingAuthUser, (await Quote.getById(trx, tenant, templateQuote.quote_id))!);
  });
  });
});

export const createQuoteRevision = withAuth(async (
  user,
  { tenant },
  quoteId: string
): Promise<IQuote | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
  await assertAuthorizedQuoteMutation(
    trx,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );
  const revision = await Quote.createRevision(trx, tenant, quoteId, getActorUserId(user));
  return projectActionQuote(trx, tenant, user as BillingAuthUser, revision);
  });
  });
});


export const submitQuoteForApproval = withAuth(async (
  user,
  { tenant },
  quoteId: string
): Promise<IQuote | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  if ((user as any).user_type === 'client') {
    throw new Error('Permission denied: operation not available in client portal');
  }

  const denied = await requireBillingUpdatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const { quote } = await runActionQuoteCommand(knex, tenant, user as BillingAuthUser, quoteId, 'submit');
  return projectActionQuote(knex, tenant, user as BillingAuthUser, quote);
  });
});

export const listQuoteVersions = withAuth(async (
  user,
  { tenant },
  quoteId: string
): Promise<IQuote[] | ActionPermissionError> => {
  const denied = await requireBillingReadPermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const readableQuote = await getAuthorizedQuoteForRead(knex, tenant, user as BillingAuthUser, quoteId);
  if (!readableQuote) {
    return permissionError('Permission denied: Cannot read quote', 'msp/quotes:errors.permissions.readOne');
  }
  const versions = await Quote.listVersions(knex, tenant, quoteId);
  const authorize = await quoteActionAuthorizer(knex, tenant, user as BillingAuthUser);
  const costReadable = await canViewQuoteCost(knex, user as BillingAuthUser);
  const projected: IQuote[] = [];
  for (const version of versions) {
    const decision = await authorize('read', version);
    if (decision.allowed) {
      const record = createRecordProjectionPolicy(decision.redactedFields, QUOTE_RECORD_SOURCE).project(version, QUOTE_RECORD_SOURCE);
      if (record) projected.push(costReadable ? record as IQuote : omitQuoteCosts(record as IQuote));
    }
  }
  return projected;
});

/**
 * Approval workflow settings plus whether the current user is the tenant's only
 * possible quote approver. `currentUserIsSoleApprover` is only computed while approval
 * is required (that is the only time the UI shows it) and means: the user holds
 * `quotes:approve` and no other active MSP user does, so they may approve their own
 * quotes (alga-2026-0002597).
 */
export type QuoteApprovalSettingsView = QuoteApprovalWorkflowSettings & {
  currentUserIsSoleApprover: boolean;
  emailLinkReview: QuoteEmailLinkReviewSettings;
};

export const getQuoteApprovalSettings = withAuth(async (
  user,
  { tenant }
): Promise<QuoteApprovalSettingsView | ActionPermissionError> => {
  const denied = await requireBillingReadPermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const [settings, emailLinkReview] = await Promise.all([
    loadQuoteApprovalWorkflowSettings(knex, tenant),
    loadQuoteEmailLinkReviewSettings(knex, tenant),
  ]);

  const currentUserIsSoleApprover =
    settings.approvalRequired &&
    isMspPrincipalUserType((user as any).user_type) &&
    await hasPermission(user as any, 'quotes', 'approve') &&
    await allowSelfQuoteApproval(knex, tenant, (user as any).user_id);

  return { ...settings, currentUserIsSoleApprover, emailLinkReview };
});

export const updateQuoteApprovalSettings = withAuth(async (
  user,
  { tenant },
  approvalRequired: boolean
): Promise<QuoteApprovalWorkflowSettings | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  if ((user as any).user_type === 'client') {
    throw new Error('Permission denied: operation not available in client portal');
  }

  if (!await hasPermission(user as any, 'billing', 'update')) {
    return permissionError('Permission denied: Cannot update quote approval settings', 'msp/quotes:errors.permissions.updateApprovalSettings');
  }

  const { knex } = await createTenantKnex();
  return await persistQuoteApprovalWorkflowRequired(knex, tenant, approvalRequired);
  });
});

export const updateQuoteEmailLinkReviewSettings = withAuth(async (
  user,
  { tenant },
  input: QuoteEmailLinkReviewSettings
): Promise<QuoteEmailLinkReviewSettings | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  if ((user as any).user_type === 'client') {
    throw new Error('Permission denied: operation not available in client portal');
  }

  if (!await hasPermission(user as any, 'billing', 'update')) {
    return permissionError('Permission denied: Cannot update quote approval settings', 'msp/quotes:errors.permissions.updateApprovalSettings');
  }

  // Validation errors are expected user input problems, not server faults.
  let validated: QuoteEmailLinkReviewSettings;
  try {
    validated = {
      enabled: input?.enabled === true,
      linkLifetimeHours: validateQuoteEmailLinkLifetimeHours(input?.linkLifetimeHours),
    };
  } catch (error) {
    return actionError(
      error instanceof Error ? error.message : 'Invalid link lifetime',
      'msp/quotes:errors.emailLinkReview.invalidLifetime'
    );
  }

  const { knex } = await createTenantKnex();
  return await persistQuoteEmailLinkReviewSettings(knex, tenant, validated);
  });
});

export const approveQuote = withAuth(async (
  user,
  { tenant },
  quoteId: string,
  comment?: string
): Promise<IQuote | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireQuoteApprovePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const result = await runActionQuoteCommand(knex, tenant, user as BillingAuthUser, quoteId, 'approve',
    async (trx, _before, _after, selfApproved) => {
      await QuoteActivity.create(trx, tenant, {
        quote_id: quoteId,
        activity_type: QUOTE_ACTIVITY_TYPES.approved,
        description: comment?.trim() ? `Quote approved: ${comment.trim()}` : 'Quote approved',
        performed_by: getActorUserId(user),
        metadata: { comment: comment?.trim() || null, ...(selfApproved ? SELF_APPROVAL_AUDIT_METADATA : {}) },
      });
    });
  return projectActionQuote(knex, tenant, user as BillingAuthUser, result.quote);
  });
});

export const requestQuoteApprovalChanges = withAuth(async (
  user,
  { tenant },
  quoteId: string,
  comment: string
): Promise<IQuote | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireQuoteApprovePermission(user);
  if (denied) {
    return denied;
  }

  const trimmedComment = comment.trim();
  if (!trimmedComment) {
    throw new Error('A comment is required when requesting quote changes');
  }

  const { knex } = await createTenantKnex();
  const result = await runActionQuoteCommand(knex, tenant, user as BillingAuthUser, quoteId, 'requestChanges',
    async (trx) => {
      await QuoteActivity.create(trx, tenant, {
        quote_id: quoteId, ...buildApprovalChangesRequestedActivity(trimmedComment), performed_by: getActorUserId(user),
      });
    });
  return projectActionQuote(knex, tenant, user as BillingAuthUser, result.quote);
  });
});

/**
 * MSP-side "Mark as accepted": records that the client accepted a sent quote outside
 * the client portal (verbal / email acceptance). Moves sent -> accepted through the
 * normal transition map, stamps who/when, keeps an optional note, and runs the same
 * accepted-quote hook as portal acceptance so it flows into the Accepted ->
 * invoice/contract conversion path. Gated by billing:update like send and resend.
 */
export const markQuoteAccepted = withAuth(async (
  user,
  { tenant },
  quoteId: string,
  note?: string
): Promise<IQuote | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
    const denied = await requireBillingUpdatePermission(user);
    if (denied) return denied;

    const { knex } = await createTenantKnex();
    return withTransaction(knex, async (trx) => {
      const quote = await assertAuthorizedQuoteMutation(
        trx, tenant, user as BillingAuthUser, quoteId, 'Permission denied: Cannot update quote',
      );
      assertQuoteDecisionCommand('markAccepted', quote);

      const result = await decideQuote({
        tenantId: tenant,
        quoteId,
        action: 'accept',
        actor: { kind: 'msp_user', userId: getActorUserId(user) },
        comment: note,
      }, trx);

      if (result.status !== 'decided') throw new Error('Only sent quotes can be marked as accepted');
      return projectActionQuote(trx, tenant, user as BillingAuthUser, result.quote);
    });
  });
});

export const sendQuote = withAuth(async (
  user,
  { tenant },
  quoteId: string,
  input: SendQuoteInput = {}
): Promise<QuoteSendResult | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  if ((user as any).user_type === 'client') {
    throw new Error('Permission denied: operation not available in client portal');
  }

  const denied = await requireBillingUpdatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const actorUserId = getActorUserId(user);
  const { quote, transitioned } = await runActionQuoteCommand(knex, tenant, user as BillingAuthUser, quoteId, 'send',
    async (trx, _before, after) => onQuoteSent(trx, after));
  if (!transitioned) return projectActionQuote(knex, tenant, user as BillingAuthUser, quote);

  // Store the generated PDF as a document associated with the quote (best-effort)
  try {
    await storeQuotePdf(tenant, quote, actorUserId ?? quote.created_by ?? 'system');
  } catch (pdfStoreError) {
    console.error('Failed to store quote PDF:', pdfStoreError);
  }

  // Attempt email notification (best-effort — quote is already visible in client portal)
  let delivery: QuoteEmailDelivery = { recipients: [], emailSent: false, messageId: null };
  try {
    delivery = await deliverQuoteEmails({
      knex,
      tenant,
      quote,
      user,
      templateName: 'quote-email',
      input,
      logLabel: 'Quote email failed (quote is still published in client portal)',
    });
  } catch (emailError) {
    console.warn('Quote email failed (quote is still published in client portal):', emailError);
  }
  const emailSent = delivery.emailSent;
  const emailRecipients = delivery.recipients;

  const activityDescription = emailSent && emailRecipients.length > 0
    ? `${describeQuoteEmailOutcome(delivery, 'Quote sent')} and published in client portal`
    : 'Quote published in client portal';

  await QuoteActivity.create(knex, tenant, {
    quote_id: quoteId,
    activity_type: 'sent',
    description: activityDescription,
    performed_by: actorUserId,
    metadata: buildQuoteEmailActivityMetadata(delivery),
  });

  const result = withEmailDelivery((await Quote.getById(knex, tenant, quoteId))!, delivery);
  return projectActionQuote(knex, tenant, user as BillingAuthUser, result);
  });
});

export const resendQuote = withAuth(async (
  user,
  { tenant },
  quoteId: string,
  input: SendQuoteInput = {}
): Promise<QuoteSendResult | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  if ((user as any).user_type === 'client') {
    throw new Error('Permission denied: operation not available in client portal');
  }

  const denied = await requireBillingUpdatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const { quote } = await runActionQuoteCommand(knex, tenant, user as BillingAuthUser, quoteId, 'resend');

  let delivery: QuoteEmailDelivery = { recipients: [], emailSent: false, messageId: null };
  try {
    delivery = await deliverQuoteEmails({
      knex,
      tenant,
      quote,
      user,
      templateName: 'quote-email',
      input,
      logLabel: 'Quote resend email failed',
    });
  } catch (emailError) {
    console.warn('Quote resend email failed:', emailError);
  }
  const emailSent = delivery.emailSent;
  const emailRecipients = delivery.recipients;

  await QuoteActivity.create(knex, tenant, {
    quote_id: quoteId,
    activity_type: 'resent',
    description: emailSent ? describeQuoteEmailOutcome(delivery, 'Quote resent') : 'Quote resend attempted (email not configured)',
    performed_by: getActorUserId(user),
    metadata: buildQuoteEmailActivityMetadata(delivery),
  });

  const result = withEmailDelivery((await Quote.getById(knex, tenant, quoteId))!, delivery);
  return projectActionQuote(knex, tenant, user as BillingAuthUser, result);
  });
});

export const sendQuoteReminder = withAuth(async (
  user,
  { tenant },
  quoteId: string,
  input: SendQuoteInput = {}
): Promise<QuoteSendResult | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  if ((user as any).user_type === 'client') {
    throw new Error('Permission denied: operation not available in client portal');
  }

  const denied = await requireBillingUpdatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const { quote } = await runActionQuoteCommand(knex, tenant, user as BillingAuthUser, quoteId, 'remind');

  let delivery: QuoteEmailDelivery = { recipients: [], emailSent: false, messageId: null };
  try {
    delivery = await deliverQuoteEmails({
      knex,
      tenant,
      quote,
      user,
      templateName: 'quote-reminder-email',
      input,
      logLabel: 'Quote reminder email failed',
    });
  } catch (emailError) {
    console.warn('Quote reminder email failed:', emailError);
  }
  const emailSent = delivery.emailSent;
  const emailRecipients = delivery.recipients;

  await QuoteActivity.create(knex, tenant, {
    quote_id: quoteId,
    activity_type: 'reminder_sent',
    description: emailSent ? describeQuoteEmailOutcome(delivery, 'Quote reminder sent') : 'Quote reminder attempted (email not configured)',
    performed_by: getActorUserId(user),
    metadata: buildQuoteEmailActivityMetadata(delivery),
  });

  const result = withEmailDelivery((await Quote.getById(knex, tenant, quoteId))!, delivery);
  return projectActionQuote(knex, tenant, user as BillingAuthUser, result);
  });
});

export type QuoteConversionActionError = ActionPermissionError | ActionMessageError;

function quoteConversionActionErrorFrom(error: unknown): QuoteConversionActionError | null {
  if (isClientCadenceFrequencyNotAllowedError(error)) {
    return clientCadenceFrequencyActionError(error);
  }
  // Returned, not thrown: production hides the message of an error a server action throws.
  if (isTaxConfigurationError(error)) {
    const key = taxConfigurationMessageKey(error);
    return actionError(error.message, key, key ? error.params : undefined);
  }
  if (!(error instanceof Error)) return null;

  if (error.message.startsWith('Permission denied') || error.message === 'user is not logged in') {
    return permissionError(error.message);
  }

  if (error.message.startsWith('Quote ') && error.message.includes(' not found in tenant ')) {
    return actionError('Quote not found. It may have been updated or deleted. Please refresh and try again.', 'msp/quotes:errors.quote.notFoundRefresh');
  }

  if (
    error.message.startsWith('Quote templates cannot be converted') ||
    error.message.startsWith('Only accepted quotes can be converted') ||
    error.message.startsWith('Quote does not contain') ||
    error.message.startsWith('Quotes must be linked to a client') ||
    error.message.startsWith('Quote already has a converted invoice') ||
    error.message.startsWith('Product quote item ') ||
    error.message === 'Quote has already started conversion and cannot be converted to both again' ||
    error.message === 'Quote must contain both recurring and one-time items to convert to both records'
  ) {
    return actionError(error.message);
  }

  return null;
}

async function withQuoteConversionActionErrors<T>(work: () => Promise<T>): Promise<T | QuoteConversionActionError> {
  try {
    return await work();
  } catch (error) {
    const expected = quoteConversionActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
}

/** The converted invoice as it stands after the tax attempt that ran on commit. */
async function readConvertedInvoice<T extends { invoice: IInvoice }>(knex: Knex, tenant: string, result: T): Promise<T> {
  const { invoice_id: invoiceId } = result.invoice;
  const invoice = await rereadProviderInvoice(knex, tenant, invoiceId, result.invoice, async () => {
    const db = tenantDb(knex, tenant);
    const where = { invoice_id: invoiceId };
    return {
      ...(await db.table('invoices').where(where).first()),
      invoice_charges: await db.table('invoice_charges').where(where),
    } as IInvoice;
  });
  return { ...result, invoice };
}

async function runActionQuoteConversion<T extends { quote: IQuote }>(
  user: BillingAuthUser, tenant: string, quoteId: string,
  convert: (trx: Knex.Transaction, actorUserId: string | null) => Promise<T>,
  // Runs once the conversion has committed, and only on a result the caller may see.
  afterCommit?: (knex: Knex, result: T) => Promise<T>,
): Promise<T | { converted: true } | QuoteConversionActionError> {
  if (user.user_type === 'client') {
    return permissionError('Permission denied: operation not available in client portal', 'msp/billing:errors.permissions.clientPortalUnavailable');
  }
  return withQuoteConversionActionErrors(async () => {
    const createDenied = await requireBillingCreatePermission(user);
    if (createDenied) return createDenied;
    const updateDenied = await requireBillingUpdatePermission(user);
    if (updateDenied) return updateDenied;

    const { knex } = await createTenantKnex();
    const outcome = await withTransaction(knex, async (trx): Promise<T | { converted: true }> => {
      const authorize = await quoteActionAuthorizer(trx, tenant, user);
      const { authorization } = await lockQuoteCommand(trx, tenant, quoteId, 'convert',
        (_conn, action, record) => authorize(action, record));
      const result = await convert(trx, getActorUserId(user));
      const { decision } = await authorizeQuoteReadDecision(trx, tenant, user, result.quote);

      // Conversion records also contain quote-derived data under destination-specific fields.
      if (!decision.allowed || decision.redactedFields.length || authorization.redactedFields.length) {
        return { converted: true } as const;
      }
      return { ...result, quote: await projectQuoteCosts(trx, user, result.quote) };
    });
    return afterCommit && 'quote' in outcome ? afterCommit(knex, outcome as T) : outcome;
  });
}

export const convertQuoteToContract = withAuth(async (user, { tenant }, quoteId: string) =>
  runActionQuoteConversion(user as BillingAuthUser, tenant, quoteId,
    (trx, actor) => convertQuoteToDraftContract(trx, tenant, quoteId, actor)));

export const convertQuoteToSalesOrder = withAuth(async (user, { tenant }, quoteId: string) =>
  runActionQuoteConversion(user as BillingAuthUser, tenant, quoteId, async (trx, actor) => {
    const { quote, salesOrder } = await convertQuoteToDraftSalesOrder(trx, tenant, quoteId, actor);
    return { quote, so_id: salesOrder.so_id, so_number: salesOrder.so_number };
  }));

export const convertQuoteToInvoice = withAuth(async (user, { tenant }, quoteId: string) =>
  runActionQuoteConversion(user as BillingAuthUser, tenant, quoteId,
    (trx, actor) => convertQuoteToDraftInvoice(trx, tenant, quoteId, actor),
    (knex, result) => readConvertedInvoice(knex, tenant, result)));

export const convertQuoteToBoth = withAuth(async (user, { tenant }, quoteId: string) =>
  runActionQuoteConversion(user as BillingAuthUser, tenant, quoteId,
    (trx, actor) => convertQuoteToDraftContractAndInvoice(trx, tenant, quoteId, actor),
    (knex, result) => readConvertedInvoice(knex, tenant, result)));

export const getQuoteConversionPreview = withAuth(async (
  user,
  { tenant },
  quoteId: string,
): Promise<QuoteConversionPreview | QuoteConversionActionError> => {
  return withQuoteConversionActionErrors(async () => {
  const denied = await requireBillingReadPermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const quote = await Quote.getById(knex, tenant, quoteId);
  if (!quote) throw new Error('Permission denied: Cannot read quote');
  const { decision } = await authorizeQuoteReadDecision(knex, tenant, user as BillingAuthUser, quote);
  if (!decision.allowed) throw new Error('Permission denied: Cannot read quote');
  const preview = await buildQuoteConversionPreview(quote, knex, tenant);
  return (createRecordProjectionPolicy(decision.redactedFields, QUOTE_RECORD_SOURCE)
    .project(preview, QUOTE_CONVERSION_PREVIEW_SOURCE) ?? {}) as QuoteConversionPreview;
  });
});

export const getQuoteByConvertedContractId = withAuth(async (
  user,
  { tenant },
  contractId: string,
): Promise<IQuote | null | ActionPermissionError> => {
  const denied = await requireBillingReadPermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const quote = await Quote.getByConvertedContractId(knex, tenant, contractId);
  if (!quote) {
    return null;
  }
  const { decision } = await authorizeQuoteReadDecision(knex, tenant, user as BillingAuthUser, quote);
  if (!decision.allowed) {
    return null;
  }
  return projectQuoteCosts(knex, user as BillingAuthUser, applyQuoteRedactions(quote, decision.redactedFields));
});

export const getQuoteByConvertedInvoiceId = withSerializableAuth(withAuth(async (
  user,
  { tenant },
  invoiceId: string,
): Promise<IQuote | null | ActionPermissionError> => {
  const denied = await requireBillingReadPermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const quote = await Quote.getByConvertedInvoiceId(knex, tenant, invoiceId);
  if (!quote) {
    return null;
  }
  const { decision } = await authorizeQuoteReadDecision(knex, tenant, user as BillingAuthUser, quote);
  if (!decision.allowed) {
    return null;
  }
  return projectQuoteCosts(knex, user as BillingAuthUser, applyQuoteRedactions(quote, decision.redactedFields));
}));

/**
 * Get the most recent stored PDF file_id for a quote.
 * Returns null if no PDF has been stored yet.
 */
export const getQuotePdfFileId = withAuth(async (
  user,
  { tenant },
  quoteId: string,
): Promise<string | null | ActionPermissionError> => {
  const denied = await requireBillingReadPermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const quote = await Quote.getById(knex, tenant, quoteId);
  if (!quote) return null;
  const { decision } = await authorizeQuoteReadDecision(knex, tenant, user as BillingAuthUser, quote);
  if (!decision.allowed || decision.redactedFields.length > 0) return null;

  const db = tenantDb(knex, tenant);
  const docQuery = db.table('document_associations as da');
  db.tenantJoin(docQuery, 'documents as d', 'da.document_id', 'd.document_id');
  const doc = await docQuery
    .where({
      'da.entity_id': quoteId,
      'da.entity_type': 'quote',
      'da.tenant': tenant,
    })
    .whereNotNull('d.file_id')
    .orderBy('da.created_at', 'desc')
    .select('d.file_id')
    .first<{ file_id: string } | undefined>();

  return doc?.file_id ?? null;
});

/**
 * Generate a fresh PDF for a quote and store it, replacing any existing stored PDF.
 */
export const regenerateQuotePdf = withAuth(async (
  user,
  { tenant },
  quoteId: string,
): Promise<string | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const quote = await assertAuthorizedQuoteMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );

  const { decision } = await authorizeQuoteReadDecision(knex, tenant, user as BillingAuthUser, quote);
  if (!decision.allowed || decision.redactedFields.length > 0) {
    throw new Error('Permission denied: Cannot regenerate stored quote PDF');
  }
  const actorUserId = getActorUserId(user) ?? quote.created_by ?? 'system';
  const fileId = await storeQuotePdf(tenant, quote, actorUserId);
  return fileId;
  });
});

/** Small copies of the line pictures as embedded data, keyed by quote_item_id. Lines without one are absent. */
export const getQuoteLineImages = withAuth(async (
  user,
  { tenant },
  quoteId: string,
): Promise<Record<string, string> | ActionPermissionError> => {
  const denied = await requireBillingReadPermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const quote = await getAuthorizedQuoteForRead(knex, tenant, user as BillingAuthUser, quoteId);
  return quote ? loadQuoteLineThumbnails(knex, tenant, quote.quote_items ?? []) : {};
});

export const downloadQuotePdf = withAuth(async (
  user,
  { tenant },
  quoteId: string,
): Promise<{ pdfData: number[]; fileName: string } | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingReadPermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const quote = await Quote.getById(knex, tenant, quoteId);
  if (!quote) {
    throw new Error('Permission denied: Cannot read quote');
  }
  const { decision } = await authorizeQuoteReadDecision(knex, tenant, user as BillingAuthUser, quote);
  if (!decision.allowed || !createRecordProjectionPolicy(decision.redactedFields, QUOTE_RECORD_SOURCE).project(quote, QUOTE_RECORD_SOURCE)) {
    throw new Error('Permission denied: Cannot read quote');
  }


  const pdfService = createPDFGenerationService(tenant);
  const pdfBuffer = await pdfService.generatePDF({ quoteId, userId: user.user_id, redactedFields: decision.redactedFields });

  return {
    pdfData: Array.from(pdfBuffer),
    fileName: getQuotePdfFileName(quote),
  };
  });
});

export const renderQuotePreview = withAuth(async (
  user,
  { tenant },
  quoteId: string,
  templateId?: string,
  /**
   * `paginate` also returns the render as the pages it prints as (`documentHtml`), so a
   * layout with page breaks is read as separate sheets rather than one endless roll.
   */
  options?: { paginate?: boolean },
): Promise<{ html: string; css: string; documentHtml?: string } | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingReadPermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const quote = await Quote.getById(knex, tenant, quoteId);
  if (!quote) {
    throw new Error('Permission denied: Cannot read quote');
  }
  const { decision } = await authorizeQuoteReadDecision(knex, tenant, user as BillingAuthUser, quote);
  if (!decision.allowed || !createRecordProjectionPolicy(decision.redactedFields, QUOTE_RECORD_SOURCE).project(quote, QUOTE_RECORD_SOURCE)) {
    throw new Error('Permission denied: Cannot read quote');
  }


  let templateAst: TemplateAst | undefined;
  if (templateId) {
    const allTemplates = (await import('../models/quoteDocumentTemplate')).default;
    const templates = await allTemplates.getTemplates(knex, tenant);
    const match = templates.find((t) => t.template_id === templateId);
    if (match?.templateAst) {
      templateAst = match.templateAst;
    }
  }

  const service = createPDFGenerationService(tenant);
  const preview = await service.renderQuotePreview({ quoteId: quote.quote_id, templateAst, redactedFields: decision.redactedFields });
  if (!options?.paginate || !preview.templateAst) {
    return { html: preview.html, css: preview.css };
  }

  // The reader sees the pages this quote prints as, chunked by the engine that prints them.
  // Images are inlined first, or the chunker measures a header the reader's frame draws taller.
  const locale = (await service.resolveRenderLocale({ quoteId: quote.quote_id })) ?? undefined;
  const { buildTemplateHtmlDocument, inlinePreviewDocumentImages } = await import('../lib/invoice-template-ast/server-render');
  const { paginateDocumentPreviewHtml } = await import('../lib/invoice-template-ast/previewPagination.server');
  const paginated = await paginateDocumentPreviewHtml(
    await inlinePreviewDocumentImages(
      buildTemplateHtmlDocument(preview.templateAst, { html: preview.html, css: preview.css, locale }, { title: 'Quote preview' }),
    ),
    preview.templateAst,
  );
  return { html: preview.html, css: preview.css, documentHtml: paginated.html };
  });
});
