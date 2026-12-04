'use server';
/* eslint-disable custom-rules/no-feature-to-feature-imports -- Quote lifecycle spans opportunities/documents in server action context */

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
import type { IContract, IInvoice, TemplateAst, IQuote, IQuoteItem, IQuoteListItem, PaginatedResult, QuoteConversionPreview, QuoteViewModel } from '@alga-psa/types';
import Quote, { type QuoteListOptions } from '../models/quote';
import QuoteActivity from '../models/quoteActivity';
import QuoteItem from '../models/quoteItem';
import { recalculateQuoteFinancials } from '../services/quoteCalculationService';
import { resolveInvoiceBillingRecipient } from '../services/invoiceBillingRecipientService';
import { decideQuote, listQuoteDecisions } from '../services/quoteDecisionService';
import { renderResolvedQuoteEmail, resolveQuoteEmail, type QuoteTemplateName } from '../lib/quoteEmailRendering';
import { loadQuoteAcceptance } from '../lib/quoteAcceptance';
import { fetchTenantParty } from '../lib/adapters/tenantPartyAdapter';
import { mapLoadedQuoteToViewModel, resolveQuoteAcceptedByName } from '../lib/adapters/quoteAdapters';
import { buildTenantPortalUrl } from '@alga-psa/tenancy/server';
import { resolveEmailLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import { getQuoteApprovalWorkflowSettings as loadQuoteApprovalWorkflowSettings, setQuoteApprovalWorkflowRequired as persistQuoteApprovalWorkflowRequired, getQuoteEmailLinkReviewSettings as loadQuoteEmailLinkReviewSettings, setQuoteEmailLinkReviewSettings as persistQuoteEmailLinkReviewSettings, type QuoteApprovalWorkflowSettings, type QuoteEmailLinkReviewSettings, validateQuoteEmailLinkLifetimeHours } from '../lib/quoteApprovalSettings';
import { buildQuoteReviewLink, canBuildQuoteReviewLink } from '../lib/quoteReviewLink';
import { mint as mintQuoteAccessLink, revoke as revokeQuoteAccessLinks } from '../services/quoteAccessLinks';
import { createQuoteFromTemplateItemsSchema, createQuoteItemSchema, createQuoteSchema, updateQuoteItemSchema, updateQuoteSchema } from '../schemas/quoteSchemas';
import {
  assertQuoteCreateAllowed,
  assertQuotePatchReferencesInScope,
  authorizeQuoteWrite,
  isQuoteScopeError,
  toQuoteAuthorizationRecord,
} from '../lib/quoteScope';
import { buildQuoteConversionPreview, convertQuoteToDraftContract, convertQuoteToDraftContractAndInvoice, convertQuoteToDraftInvoice, convertQuoteToDraftSalesOrder, createPDFGenerationService } from '../services';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  isSelfApprovalAttempt,
  isSelfApprovalBlocked,
  type AuthorizationRecord,
  type AuthorizationSubject,
} from '@alga-psa/authorization/kernel';
import { SELF_APPROVAL_AUDIT_METADATA, allowSelfQuoteApproval, resolveAllowSelfApprovalFlag } from '@alga-psa/authorization/quoteSelfApproval';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import { buildAuthorizationAwarePage } from '@alga-psa/authorization/pagination';
import { createRecordProjectionPolicy } from '@alga-psa/authorization/recordProjection';
import { QUOTE_LINE_RECORD_SOURCE, QUOTE_RECORD_SOURCE } from '@alga-psa/authorization/recordProjectionDescriptors';
import { getQuotePdfFileName } from '../lib/quoteFileNames';
import { getClientLogoUrlsBatch } from '@alga-psa/formatting/avatarUtils';
import { onQuoteSent } from '@alga-psa/opportunities/lib/quoteLifecycleHooks';
import { QUOTE_ACTIVITY_TYPES, buildApprovalChangesRequestedActivity } from '../lib/quoteActivityTypes';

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
    // Server-captured snapshot: never accepted from a caller.
    | 'catalog_description'
    | 'created_at'
    | 'updated_at'
  >
> & {
  local_id: string;
  description: string;
  quantity: number;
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
  | 'created_at'
  | 'updated_at'
> & Partial<Pick<IQuoteItem, 'display_order'>>;

type UpdateQuoteItemInput = Partial<IQuoteItem>;

interface SendQuoteInput {
  email_addresses?: string[];
  subject?: string;
  message?: string;
  senderId?: string;
}

const requireBillingCreatePermission = async (user: unknown): Promise<ActionPermissionError | null> => {
  if (!await hasPermission(user as any, 'billing', 'create')) {
    return permissionError('Permission denied: Cannot create quotes', 'msp/quotes:errors.permissions.create');
  }

  return null;
};

const requireBillingUpdatePermission = async (user: unknown): Promise<ActionPermissionError | null> => {
  if (!await hasPermission(user as any, 'billing', 'update')) {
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
  if (!await hasPermission(user as any, 'billing', 'delete')) {
    return permissionError('Permission denied: Cannot delete quotes', 'msp/quotes:errors.permissions.delete');
  }

  return null;
};

const requireSettingsUpdatePermission = async (user: unknown): Promise<ActionPermissionError | null> => {
  if (!await hasPermission(user as any, 'settings', 'update')) {
    return permissionError('Permission denied: Cannot update quote approval settings', 'msp/quotes:errors.permissions.updateApprovalSettings');
  }

  return null;
};

const requireQuoteApprovePermission = async (user: unknown): Promise<ActionPermissionError | null> => {
  if (!await hasPermission(user as any, 'quotes', 'approve')) {
    return permissionError('Permission denied: Cannot approve quotes', 'msp/quotes:errors.permissions.approve');
  }

  return null;
};

export type QuoteActionError = ActionPermissionError | ActionMessageError;

function quoteActionErrorFrom(error: unknown): QuoteActionError | null {
  if (isQuoteScopeError(error)) {
    // A contact, opportunity or location outside the quote's own client: a rejected write, not a crash.
    return actionError(error.message);
  }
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

    const expectedMessages = new Set([
      'Quantity must be greater than zero',
      'Unit price must not be negative',
      'Discount percentage must be between 0 and 100',
      'Cost must not be negative',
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
    ]);

    if (error.message === 'Quote templates cannot be marked as accepted') {
      return actionError(error.message, 'msp/quotes:errors.quote.templateCannotBeAccepted');
    }
    if (error.message === 'Only sent quotes can be marked as accepted') {
      return actionError(error.message, 'msp/quotes:errors.quote.onlySentCanBeAccepted');
    }

    if (expectedMessages.has(error.message) || /^Quote .+ is not a template$/.test(error.message)) {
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

function extractRoleIdsFromUser(user: BillingAuthUser): string[] {
  if (!Array.isArray(user.roles)) {
    return [];
  }

  return user.roles
    .map((role) => {
      if (typeof role === 'string') {
        return role;
      }
      return typeof role?.role_id === 'string' ? role.role_id : null;
    })
    .filter((value): value is string => Boolean(value));
}

// LEVERAGE: pattern authorization-subject-resolution — quote actions build their own subject; the shared resolver (packages/authorization/src/subject) already builds this subject, and S2 left this site to its own slice.
async function resolveAuthorizationSubjectForUser(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: BillingAuthUser
): Promise<AuthorizationSubject> {
  const db = tenantDb(knex, tenant);
  let roleIds = extractRoleIdsFromUser(user);
  if (roleIds.length === 0) {
    try {
      const roleRows = await db.table('user_roles')
        .where({ user_id: user.user_id })
        .select<{ role_id: string }[]>('role_id');
      roleIds = roleRows.map((row) => row.role_id);
    } catch {
      roleIds = [];
    }
  }

  const [teamRows, managedRows] = await Promise.all([
    db.table('team_members').where({ user_id: user.user_id }).select<{ team_id: string }[]>('team_id').catch(() => []),
    db.table('users').where({ reports_to: user.user_id }).select<{ user_id: string }[]>('user_id').catch(() => []),
  ]);

  return {
    tenant,
    userId: user.user_id,
    userType: user.user_type,
    roleIds,
    teamIds: teamRows.map((row) => row.team_id),
    managedUserIds: managedRows.map((row) => row.user_id),
    clientId: user.clientId ?? null,
    portfolioClientIds: user.clientId ? [user.clientId] : [],
  };
}

function createQuoteAuthorizationKernel(knex: Knex | Knex.Transaction, includeApproveGuard = false) {
  return createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({
      mutationGuards: includeApproveGuard
        ? [
            (input) => {
              // Shared decision: denies self-approval unless the caller established the
              // subject is the sole approver (mutation.allowSelfApproval).
              if (isSelfApprovalBlocked(input)) {
                return {
                  allowed: false,
                  reasons: [
                    {
                      stage: 'mutation' as const,
                      sourceType: 'builtin' as const,
                      code: 'billing_not_self_approver_denied',
                      message: 'Approvers cannot approve their own quotes.',
                    },
                  ],
                };
              }

              return {
                allowed: true,
                reasons: [],
              };
            },
          ]
        : [],
    }),
    bundleProvider: new BundleAuthorizationKernelProvider({
      // Fail closed: unresolved narrowing rules must not read as "no restriction" (this kernel also gates writes).
      resolveRules: async (input) => resolveBundleNarrowingRulesForEvaluation(knex, input),
    }),
    rbacEvaluator: async () => true,
  });
}

async function authorizeQuoteReadDecision(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: BillingAuthUser,
  quote: Partial<IQuote>
) {
  const subject = await resolveAuthorizationSubjectForUser(knex, tenant, user);
  const authorizationKernel = createQuoteAuthorizationKernel(knex);
  const decision = await authorizationKernel.authorizeResource({
    subject,
    resource: {
      type: 'billing',
      action: 'read',
      id: quote.quote_id ?? null,
    },
    record: toQuoteAuthorizationRecord(quote),
    requestCache: new RequestLocalAuthorizationCache(),
    knex,
  });

  return { decision, subject, authorizationKernel };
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

  return projectQuoteRecord(quote, decision.redactedFields);
}

async function assertQuoteReadAllowedForMutationWithDecision(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: BillingAuthUser,
  quoteId: string,
  deniedMessage: string
) {
  const quote = await Quote.getById(knex, tenant, quoteId);
  if (!quote) {
    throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
  }

  const { decision, subject, authorizationKernel } = await authorizeQuoteReadDecision(knex, tenant, user, quote);
  if (!decision.allowed) {
    throw new Error(deniedMessage);
  }

  return { quote, decision, subject, authorizationKernel };
}

async function assertQuoteReadAllowedForMutation(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: BillingAuthUser,
  quoteId: string,
  deniedMessage: string
): Promise<IQuote> {
  return (await assertQuoteReadAllowedForMutationWithDecision(knex, tenant, user, quoteId, deniedMessage)).quote;
}

/**
 * Projects a quote under its authorization decision with the recursive record policy, so a redaction such as
 * `quote_items.cost` reaches the nested lines (the old shallow helper only deleted top-level keys). Returns null
 * when the decision suppresses the quote itself.
 */
function projectQuoteRecord<T extends object>(quote: T, redactedFields: readonly string[] | undefined): T | null {
  if (!redactedFields || redactedFields.length === 0) {
    return quote;
  }
  return createRecordProjectionPolicy(redactedFields, QUOTE_RECORD_SOURCE)
    .project(quote as Record<string, any>, QUOTE_RECORD_SOURCE) as T | null;
}

/** A detached quote line, projected under its parent quote's decision. */
function projectQuoteItemRecord<T extends object>(item: T, redactedFields: readonly string[] | undefined): T | null {
  if (!redactedFields || redactedFields.length === 0) {
    return item;
  }
  return createRecordProjectionPolicy(redactedFields, QUOTE_RECORD_SOURCE)
    .project(item as Record<string, any>, QUOTE_LINE_RECORD_SOURCE) as T | null;
}

/**
 * A caller never overwrites what its policy hides from it. Reads drop redacted fields (for example
 * `quote_items.cost`), so an editor that writes back what it was shown would otherwise null the stored value.
 * A patch key the stored row has but its projection lacks is dropped, leaving the stored value in place. The
 * same policy decides both, so a write can never reach further than the read.
 */
function omitUnreadablePatchFields<P extends object>(
  patch: P,
  stored: object | undefined,
  projected: object | null | undefined
): P {
  if (!stored || !projected) {
    return patch;
  }
  const writable: Record<string, unknown> = { ...(patch as Record<string, unknown>) };
  for (const key of Object.keys(writable)) {
    if (Object.hasOwn(stored, key) && !Object.hasOwn(projected, key)) {
      delete writable[key];
    }
  }
  return writable as P;
}

const quoteReadSuppressedError = (): ActionPermissionError =>
  permissionError('Permission denied: Cannot read quotes', 'msp/quotes:errors.permissions.read');

/**
 * A quote a mutation just wrote goes back to the caller under the same read decision as `getQuote`. The quote
 * exists either way; a suppressed answer is a permission error, never the raw record.
 */
async function projectMutationQuoteResult(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: BillingAuthUser,
  quote: IQuote
): Promise<IQuote | ActionPermissionError> {
  const { decision } = await authorizeQuoteReadDecision(knex, tenant, user, quote);
  return projectQuoteRecord(quote, decision.redactedFields) ?? quoteReadSuppressedError();
}

/** A sent/resent/reminded quote, projected like any other quote return, with its delivery report attached. */
async function projectSendResult(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: BillingAuthUser,
  quote: IQuote,
  delivery: QuoteEmailDelivery
): Promise<QuoteSendResult | ActionPermissionError> {
  const projected = await projectMutationQuoteResult(knex, tenant, user, quote);
  return 'permissionError' in projected ? projected : withEmailDelivery(projected, delivery);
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
        const { link, token } = await withTransaction(knex, async (trx: Knex.Transaction) => {
          await revokeQuoteAccessLinks(trx, tenant, { quoteId: quote.quote_id, recipientEmail: email }, 'superseded');
          return await mintQuoteAccessLink(trx, tenant, {
            quote,
            recipient: { contactId, email },
            createdBy: actorUserId ?? null,
            lifetimeHours: linkSettings.linkLifetimeHours,
          });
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

export const createQuote = withAuth(async (user, { tenant }, input: CreateQuoteInput): Promise<IQuote | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingCreatePermission(user);
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  const parsedInput = normalizeQuoteDates(createQuoteSchema.parse({
    ...input,
    created_by: input.created_by ?? getActorUserId(user),
  }));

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

  // Before a quote number is allocated or anything is written: the candidate record's client must be in the
  // caller's scope, and its contact / opportunity must belong to that client.
  await assertQuoteCreateAllowed(knex, {
    tenant,
    user: user as BillingAuthUser,
    candidate: {
      client_id: parsedInput.client_id ?? null,
      contact_id: parsedInput.contact_id ?? null,
      opportunity_id: parsedInput.opportunity_id ?? null,
      created_by: parsedInput.created_by ?? null,
    },
  });

  const createdQuote = await Quote.create(knex, tenant, {
    ...parsedInput,
    currency_code: currencyCode,
    subtotal: input.subtotal ?? 0,
    discount_total: input.discount_total ?? 0,
    tax: input.tax ?? 0,
    total_amount: input.total_amount ?? 0,
  } as any);
  return await projectMutationQuoteResult(
    knex, tenant, user as BillingAuthUser, await Quote.getById(knex, tenant, createdQuote.quote_id) as IQuote
  );
  });
});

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
  const { quote: storedQuote, decision: readDecision, subject, authorizationKernel } = await assertQuoteReadAllowedForMutationWithDecision(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );
  const requestedInput = normalizeQuoteDates(updateQuoteSchema.parse({
    ...input,
    updated_by: input.updated_by ?? getActorUserId(user),
  }));
  const parsedInput = readDecision.redactedFields?.length
    ? omitUnreadablePatchFields(requestedInput, storedQuote, projectQuoteRecord(storedQuote, readDecision.redactedFields))
    : requestedInput;

  // The stored row was authorized above; a patch that moves the quote to another client, or re-points its contact
  // or opportunity, creates a different record. That candidate is judged too, and everything hanging off the quote
  // is re-validated against the destination client, in the same transaction as the write.
  const changesScope =
    (parsedInput.client_id !== undefined && (parsedInput.client_id ?? null) !== (storedQuote.client_id ?? null)) ||
    (parsedInput.contact_id !== undefined && (parsedInput.contact_id ?? null) !== (storedQuote.contact_id ?? null)) ||
    (parsedInput.opportunity_id !== undefined && (parsedInput.opportunity_id ?? null) !== (storedQuote.opportunity_id ?? null));

  const guardScope = async (trx: Knex.Transaction) => {
    // Lock the row so a concurrent item write (which locks it too) sees the quote's final client.
    const locked = await tenantDb(trx, tenant).table('quotes')
      .where({ quote_id: quoteId })
      .forUpdate()
      .first<IQuote>();
    if (!locked) {
      throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
    }
    const { reparented } = await assertQuotePatchReferencesInScope(trx, tenant, locked, parsedInput as Partial<IQuote>);
    if (reparented) {
      const candidateDecision = await authorizeQuoteWrite(trx, {
        subject,
        candidate: { ...locked, ...(parsedInput as Partial<IQuote>) },
        authorizationKernel,
      });
      if (!candidateDecision.allowed) {
        throw new Error('Permission denied: Cannot update quote');
      }
    }
  };

  const applyUpdate = async (conn: Knex | Knex.Transaction): Promise<IQuote> => {
    if (parsedInput.status === 'sent' || parsedInput.status === 'accepted') {
      return await withTransaction(conn, async (trx: Knex.Transaction) => {
        if (parsedInput.status === 'accepted') {
          // Acceptance always goes through the decision service (sent -> accepted only; see
          // QUOTE_ALLOWED_STATUS_TRANSITIONS): one conditional UPDATE, one quote_decisions row,
          // the hook exactly once. The service stamps accepted_at/accepted_by itself.
          const { status: _status, accepted_at: _acceptedAt, accepted_by: _acceptedBy, ...rest } = parsedInput;
          const result = await decideQuote({
            tenantId: tenant,
            quoteId,
            action: 'accept',
            actor: { kind: 'msp_user', userId: getActorUserId(user) },
          }, trx);
          if (result.status === 'not_found') {
            throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
          }
          if (result.status !== 'decided') {
            const current = result.status === 'not_pending' ? result.currentStatus : 'accepted';
            throw new Error(`Invalid quote status transition from ${current} to accepted`);
          }
          const hasOtherFields = Object.keys(rest).some((key) => key !== 'updated_by' && (rest as Record<string, unknown>)[key] !== undefined);
          return hasOtherFields
            ? await Quote.update(trx, tenant, quoteId, rest as Partial<IQuote>)
            : result.quote;
        }
        const lifecyclePatch = {
          ...parsedInput,
          ...(!parsedInput.sent_at ? { sent_at: new Date().toISOString() } : {}),
        } as Partial<IQuote>;
        const updated = await Quote.update(trx, tenant, quoteId, lifecyclePatch);
        if (updated.status === 'sent') await onQuoteSent(trx, updated);
        return updated;
      });
    }
    return await Quote.update(conn, tenant, quoteId, parsedInput as Partial<IQuote>);
  };

  const updatedQuote = changesScope
    ? await withTransaction(knex, async (trx: Knex.Transaction) => {
        await guardScope(trx);
        return await applyUpdate(trx);
      })
    : await applyUpdate(knex);

  return await projectMutationQuoteResult(
    knex, tenant, user as BillingAuthUser, await Quote.getById(knex, tenant, updatedQuote.quote_id) as IQuote
  );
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
  const quote = await getAuthorizedQuoteForRead(knex, tenant, user as BillingAuthUser, quoteId);
  if (!quote) return null;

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

  return quote;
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
  const quote = await getAuthorizedQuoteForRead(knex, tenant, user as BillingAuthUser, quoteId);
  if (!quote) return null;

  return mapLoadedQuoteToViewModel(knex, tenant, quote);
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

  const subject = await resolveAuthorizationSubjectForUser(knex, tenant, user as BillingAuthUser);
  const authorizationKernel = createQuoteAuthorizationKernel(knex);
  const requestCache = new RequestLocalAuthorizationCache();
  const authorizedPage = await buildAuthorizationAwarePage<IQuoteListItem>({
    page,
    limit: pageSize,
    fetchPage: (sourcePage, sourceLimit) =>
      Quote.listByTenant(knex, tenant, {
        ...options,
        page: sourcePage,
        pageSize: sourceLimit,
      }),
    authorizeRecord: async (quote) => {
      const decision = await authorizationKernel.authorizeResource({
        subject,
        resource: {
          type: 'billing',
          action: 'read',
          id: quote.quote_id,
        },
        record: toQuoteAuthorizationRecord(quote as unknown as Partial<IQuote>),
        requestCache,
        knex,
      });
      return decision.allowed;
    },
    scanLimit: Math.max(pageSize, 100),
  });
  const redactedRows = await Promise.all(
    authorizedPage.data.map(async (quote) => {
      const decision = await authorizationKernel.authorizeResource({
        subject,
        resource: {
          type: 'billing',
          action: 'read',
          id: quote.quote_id,
        },
        record: toQuoteAuthorizationRecord(quote as unknown as Partial<IQuote>),
        requestCache,
        knex,
      });
      return projectQuoteRecord(quote, decision.redactedFields);
    })
  );
  const redactedData = redactedRows.filter((quote): quote is NonNullable<typeof quote> => quote !== null);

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
  await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot delete quote'
  );
  return await Quote.delete(knex, tenant, quoteId);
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
  const parsedInput = createQuoteItemSchema.parse({
    ...input,
    created_by: input.created_by ?? getActorUserId(user),
  });
  const { decision } = await assertQuoteReadAllowedForMutationWithDecision(
    knex,
    tenant,
    user as BillingAuthUser,
    parsedInput.quote_id,
    'Permission denied: Cannot update quote'
  );

  const createdItem = await QuoteItem.create(knex, tenant, parsedInput as any);
  return projectQuoteItemRecord(createdItem, decision.redactedFields) ?? quoteReadSuppressedError();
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
  const parsedInput = updateQuoteItemSchema.parse({
    ...input,
    updated_by: input.updated_by ?? getActorUserId(user),
  });
  const quoteItem = await tenantDb(knex, tenant).table('quote_items')
    .where({ quote_item_id: quoteItemId })
    .first<{ quote_id: string; quote_item_id: string }>('quote_id', 'quote_item_id');
  if (!quoteItem) {
    throw new Error(`Quote item ${quoteItemId} not found in tenant ${tenant}`);
  }
  if (typeof parsedInput.quote_id === 'string' && parsedInput.quote_id !== quoteItem.quote_id) {
    throw new Error('Quote item updates cannot move items across quotes.');
  }
  const { quote: parentQuote, decision } = await assertQuoteReadAllowedForMutationWithDecision(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteItem.quote_id,
    'Permission denied: Cannot update quote'
  );
  const storedItem = parentQuote.quote_items?.find((item) => item.quote_item_id === quoteItemId);
  const writableInput = decision.redactedFields?.length && storedItem
    ? omitUnreadablePatchFields(parsedInput, storedItem, projectQuoteItemRecord(storedItem, decision.redactedFields))
    : parsedInput;

  const updatedItem = await QuoteItem.update(knex, tenant, quoteItemId, writableInput);
  return projectQuoteItemRecord(updatedItem, decision.redactedFields) ?? quoteReadSuppressedError();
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
  const quoteItem = await tenantDb(knex, tenant).table('quote_items')
    .where({ quote_item_id: quoteItemId })
    .first<{ quote_id: string; quote_item_id: string }>('quote_id', 'quote_item_id');
  if (!quoteItem) {
    throw new Error(`Quote item ${quoteItemId} not found in tenant ${tenant}`);
  }
  await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteItem.quote_id,
    'Permission denied: Cannot update quote'
  );
  return await QuoteItem.delete(knex, tenant, quoteItemId);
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
  const { decision } = await assertQuoteReadAllowedForMutationWithDecision(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );
  // The editor calls this after every save and rebuilds its lines from the answer, so it is a read of the lines.
  const reordered = await QuoteItem.reorder(knex, tenant, quoteId, orderedQuoteItemIds);
  const projected = reordered.map((item) => projectQuoteItemRecord(item, decision.redactedFields));
  return projected.some((item) => item === null)
    ? quoteReadSuppressedError()
    : (projected as IQuoteItem[]);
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
  options: { forceSelected?: boolean; createdBy?: string | null; clearLocations?: boolean } = {}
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
      cost: sourceItem.cost ?? null,
      cost_currency: sourceItem.cost_currency ?? null,
      // A target with no client (a template) has no locations to point at; the model rejects the rest.
      location_id: options.clearLocations === true ? null : (sourceItem.location_id ?? null),
      created_by: options.createdBy,
    }, { catalogDescriptionSnapshot: sourceItem.catalog_description ?? null });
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
  }
): Promise<void> {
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
      cost: draft.cost ?? null,
      cost_currency: draft.cost_currency ?? null,
      location_id: options.resolveLocationId(draft.location_id),
      created_by: options.createdBy,
    } as any);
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

export const createQuoteFromTemplate = withAuth(async (
  user,
  { tenant },
  templateQuoteId: string,
  input: CreateQuoteFromTemplateInput
): Promise<IQuote | QuoteActionError> => {
  return withQuoteActionErrors(async () => {
  const denied = await requireBillingCreatePermission(user);
  if (denied) {
    return denied;
  }

  // The editor's draft rows are caller-supplied: parse the whole array (shape, ranges, at most 200 rows) before
  // any quote row — or quote number — exists, so a rejected override leaves nothing behind.
  const draftItems = input.items === undefined || input.items === null
    ? undefined
    : createQuoteFromTemplateItemsSchema.parse(input.items) as CreateQuoteFromTemplateItemInput[];

  const { knex } = await createTenantKnex();

  return await withTransaction(knex, async (trx) => {
    const template = await assertQuoteReadAllowedForMutation(
      trx,
      tenant,
      user as BillingAuthUser,
      templateQuoteId,
      'Permission denied: Cannot read quote template'
    );
    if (!template) {
      throw new Error(`Quote template ${templateQuoteId} not found in tenant ${tenant}`);
    }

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
      opportunity_id: input.opportunity_id ?? null,
      internal_notes: input.internal_notes ?? template.internal_notes ?? null,
      client_notes: input.client_notes ?? template.client_notes ?? null,
      terms_and_conditions: resolvedTermsAndConditions,
      terms_and_conditions_block: resolvedTermsAndConditionsBlock,
      currency_code: input.currency_code ?? template.currency_code,
      is_template: false,
      created_by: input.created_by ?? actorUserId,
    }));

    // Same create check as createQuote, before the quote number is allocated.
    await assertQuoteCreateAllowed(trx, {
      tenant,
      user: user as BillingAuthUser,
      candidate: {
        client_id: parsedQuote.client_id ?? null,
        contact_id: parsedQuote.contact_id ?? null,
        opportunity_id: parsedQuote.opportunity_id ?? null,
        created_by: parsedQuote.created_by ?? null,
      },
    });

    const createdQuote = await Quote.create(trx, tenant, {
      ...parsedQuote,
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

    if (draftItems) {
      await createDraftItemsOnQuote(trx, tenant, createdQuote.quote_id, draftItems, {
        createdBy: actorUserId,
        resolveLocationId,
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
        { createdBy: actorUserId },
      );
    }

    await recalculateQuoteFinancials(trx, tenant, createdQuote.quote_id);

    return await projectMutationQuoteResult(
      trx, tenant, user as BillingAuthUser, await Quote.getById(trx, tenant, createdQuote.quote_id) as IQuote
    );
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
    const sourceQuote = await assertQuoteReadAllowedForMutation(
      trx,
      tenant,
      user as BillingAuthUser,
      quoteId,
      'Permission denied: Cannot duplicate quote'
    );

    if (sourceQuote.is_template) {
      throw new Error('Use createQuoteFromTemplate for business templates');
    }

    const actorUserId = getActorUserId(user);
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
      opportunity_id: sourceQuote.opportunity_id ?? null,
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

    return await projectMutationQuoteResult(
      trx, tenant, user as BillingAuthUser, await Quote.getById(trx, tenant, duplicatedQuote.quote_id) as IQuote
    );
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
    const sourceQuote = await assertQuoteReadAllowedForMutation(
      trx,
      tenant,
      user as BillingAuthUser,
      quoteId,
      'Permission denied: Cannot read quote'
    );

    if (sourceQuote.is_template) {
      throw new Error('Quote is already a template');
    }

    const actorUserId = getActorUserId(user);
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

    await copyQuoteItemsToQuote(trx, tenant, templateQuote.quote_id, sourceQuote.quote_items ?? [], {
      forceSelected: true,
      createdBy: actorUserId,
      // A template belongs to no client, so no location applies to it.
      clearLocations: true,
    });

    await recalculateQuoteFinancials(trx, tenant, templateQuote.quote_id);

    await QuoteActivity.create(trx, tenant, {
      quote_id: templateQuote.quote_id,
      activity_type: 'created_from_quote',
      description: `Template created from ${sourceQuote.quote_number || sourceQuote.title}`,
      performed_by: actorUserId,
      metadata: { source_quote_id: sourceQuote.quote_id },
    });

    return await projectMutationQuoteResult(
      trx, tenant, user as BillingAuthUser, await Quote.getById(trx, tenant, templateQuote.quote_id) as IQuote
    );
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
  await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );
  const revisedQuote = await withTransaction(knex, (trx) => Quote.createRevision(trx, tenant, quoteId, getActorUserId(user)));
  return await projectMutationQuoteResult(knex, tenant, user as BillingAuthUser, revisedQuote);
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
  const quote = await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );

  if (quote.is_template) {
    throw new Error('Quote templates cannot be submitted for approval');
  }

  if (quote.status !== 'draft') {
    throw new Error('Only draft quotes can be submitted for approval');
  }

  return await Quote.update(knex, tenant, quoteId, {
    status: 'pending_approval',
    updated_by: getActorUserId(user),
  });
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
  // Every version carries its lines: each is answered under its own read decision, like getQuote.
  const versions = await Quote.listVersions(knex, tenant, quoteId);
  const projected = await Promise.all(versions.map(async (version) => {
    const { decision } = await authorizeQuoteReadDecision(knex, tenant, user as BillingAuthUser, version);
    return decision.allowed ? projectQuoteRecord(version, decision.redactedFields) : null;
  }));
  return projected.filter((version): version is IQuote => version !== null);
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
  const quote = await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot approve quote'
  );

  if (quote.status !== 'pending_approval') {
    throw new Error('Only quotes pending approval can be approved');
  }

  const subject = await resolveAuthorizationSubjectForUser(knex, tenant, user as BillingAuthUser);
  const authorizationKernel = createQuoteAuthorizationKernel(knex, true);
  const quoteRecord = toQuoteAuthorizationRecord(quote);
  // Self-approval is allowed only when no OTHER active approver exists in the tenant
  // (alga-2026-0002597). Computed here, not in the kernel, so the kernel stays DB-free.
  const allowSelfApproval = await resolveAllowSelfApprovalFlag(knex, tenant, subject.userId, quoteRecord.ownerUserId);
  const mutationInput = {
    subject,
    resource: {
      type: 'billing',
      action: 'approve',
      id: quote.quote_id,
    },
    record: quoteRecord,
    mutation: {
      kind: 'approve',
      record: quoteRecord,
      allowSelfApproval,
    },
    requestCache: new RequestLocalAuthorizationCache(),
    knex,
  };
  const mutationDecision = await authorizationKernel.authorizeMutation(mutationInput);
  if (!mutationDecision.allowed) {
    // Defers to the shared kernel decision above -- same answer the bundle
    // not_self_approver rule and the EE guard give for this input.
    throw new Error('Permission denied: Cannot approve your own quote');
  }

  const selfApproved = isSelfApprovalAttempt(mutationInput);

  const updatedQuote = await Quote.update(knex, tenant, quoteId, {
    status: 'approved',
    updated_by: getActorUserId(user),
  });

  await QuoteActivity.create(knex, tenant, {
    quote_id: quoteId,
    activity_type: QUOTE_ACTIVITY_TYPES.approved,
    description: comment?.trim() ? `Quote approved: ${comment.trim()}` : 'Quote approved',
    performed_by: getActorUserId(user),
    metadata: {
      comment: comment?.trim() || null,
      ...(selfApproved ? SELF_APPROVAL_AUDIT_METADATA : {}),
    },
  });

  return updatedQuote;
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
  const quote = await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );

  if (quote.status !== 'pending_approval') {
    throw new Error('Only quotes pending approval can be sent back for changes');
  }

  const updatedQuote = await Quote.update(knex, tenant, quoteId, {
    status: 'draft',
    updated_by: getActorUserId(user),
  });

  await QuoteActivity.create(knex, tenant, {
    quote_id: quoteId,
    ...buildApprovalChangesRequestedActivity(trimmedComment),
    performed_by: getActorUserId(user),
  });

  return updatedQuote;
  });
});

/**
 * MSP-side "Mark as accepted": records that the client accepted a sent quote outside
 * the client portal (verbal / email acceptance). Moves sent -> accepted through the
 * normal transition map, stamps who/when, keeps an optional note, and runs the same
 * accepted-quote hook as portal acceptance so it flows into the Accepted ->
 * invoice/contract conversion path. Gated by billing:update like send/resend and the
 * generic status update.
 */
export const markQuoteAccepted = withAuth(async (
  user,
  { tenant },
  quoteId: string,
  note?: string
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
  const quote = await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );

  if (quote.is_template) {
    throw new Error('Quote templates cannot be marked as accepted');
  }

  if (quote.status !== 'sent') {
    throw new Error('Only sent quotes can be marked as accepted');
  }

  const actorUserId = getActorUserId(user);

  return await withTransaction(knex, async (trx: Knex.Transaction) => {
    const result = await decideQuote({
      tenantId: tenant,
      quoteId,
      action: 'accept',
      actor: { kind: 'msp_user', userId: actorUserId },
      comment: note,
    }, trx);

    if (result.status !== 'decided') {
      // Somebody decided the quote between the status check above and the transition.
      throw new Error('Only sent quotes can be marked as accepted');
    }

    return await projectMutationQuoteResult(trx, tenant, user as BillingAuthUser, result.quote as IQuote);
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
  const quote = await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );

  if (quote.is_template) {
    throw new Error('Quote templates cannot be sent to clients');
  }

  const approvalSettings = await loadQuoteApprovalWorkflowSettings(knex, tenant);

  if (approvalSettings.approvalRequired) {
    if (quote.status !== 'approved') {
      throw new Error('Only approved quotes can be sent when quote approval is required');
    }
  } else if (quote.status !== 'draft' && quote.status !== 'approved') {
    throw new Error('Only draft or approved quotes can be sent');
  }

  // Transition to "sent" first — this publishes the quote in the client portal
  const actorUserId = getActorUserId(user);
  await withTransaction(knex, async (trx: Knex.Transaction) => {
    const sentQuote = await Quote.update(trx, tenant, quoteId, {
      status: 'sent',
      sent_at: new Date().toISOString(),
      updated_by: actorUserId,
    });
    await onQuoteSent(trx, sentQuote);
  });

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

  return await projectSendResult(knex, tenant, user as BillingAuthUser, await Quote.getById(knex, tenant, quoteId) as IQuote, delivery);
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
  const quote = await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );

  if (quote.is_template) {
    throw new Error('Quote templates cannot be resent to clients');
  }

  if (quote.status !== 'sent') {
    throw new Error('Only sent quotes can be resent');
  }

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

  return await projectSendResult(knex, tenant, user as BillingAuthUser, await Quote.getById(knex, tenant, quoteId) as IQuote, delivery);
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
  const quote = await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );

  if (quote.is_template) {
    throw new Error('Quote templates cannot receive reminders');
  }

  if (quote.status !== 'sent') {
    throw new Error('Only sent quotes can receive reminders');
  }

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

  return await projectSendResult(knex, tenant, user as BillingAuthUser, await Quote.getById(knex, tenant, quoteId) as IQuote, delivery);
  });
});

export type QuoteConversionActionError = ActionPermissionError | ActionMessageError;

function quoteConversionActionErrorFrom(error: unknown): QuoteConversionActionError | null {
  if (isClientCadenceFrequencyNotAllowedError(error)) {
    return clientCadenceFrequencyActionError(error);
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

export const convertQuoteToContract = withAuth(async (
  user,
  { tenant },
  quoteId: string,
): Promise<{ quote: IQuote; contract: IContract } | QuoteConversionActionError> => {
  if ((user as any).user_type === 'client') {
    return permissionError('Permission denied: operation not available in client portal', 'msp/billing:errors.permissions.clientPortalUnavailable');
  }

  return withQuoteConversionActionErrors(async () => {
  const createDenied = await requireBillingCreatePermission(user);
  if (createDenied) {
    return createDenied;
  }

  const updateDenied = await requireBillingUpdatePermission(user);
  if (updateDenied) {
    return updateDenied;
  }

  const { knex } = await createTenantKnex();
  await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot convert quote'
  );

  return await withTransaction(knex, async (trx) => {
    return convertQuoteToDraftContract(trx, tenant, quoteId, getActorUserId(user));
  });
  });
});

/**
 * Convert an accepted quote's product one-time lines into a draft sales order
 * (invoice_mode 'on_fulfillment', sales_orders.quote_id backlink). Product lines
 * converted here are excluded from any draft-invoice conversion — the SO→invoice
 * bridge bills them at fulfillment (F001-F003, D2).
 */
export const convertQuoteToSalesOrder = withAuth(async (
  user,
  { tenant },
  quoteId: string,
): Promise<{ quote: IQuote; so_id: string; so_number: string } | QuoteConversionActionError> => {
  if ((user as any).user_type === 'client') {
    return permissionError('Permission denied: operation not available in client portal', 'msp/billing:errors.permissions.clientPortalUnavailable');
  }

  return withQuoteConversionActionErrors(async () => {
  const createDenied = await requireBillingCreatePermission(user);
  if (createDenied) {
    return createDenied;
  }

  const updateDenied = await requireBillingUpdatePermission(user);
  if (updateDenied) {
    return updateDenied;
  }

  const { knex } = await createTenantKnex();
  await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot convert quote'
  );

  return await withTransaction(knex, async (trx) => {
    const result = await convertQuoteToDraftSalesOrder(trx, tenant, quoteId, getActorUserId(user));
    return {
      quote: result.quote,
      so_id: result.salesOrder.so_id,
      so_number: result.salesOrder.so_number,
    };
  });
  });
});

export const convertQuoteToInvoice = withAuth(async (
  user,
  { tenant },
  quoteId: string,
): Promise<{ quote: IQuote; invoice: IInvoice } | QuoteConversionActionError> => {
  if ((user as any).user_type === 'client') {
    return permissionError('Permission denied: operation not available in client portal', 'msp/billing:errors.permissions.clientPortalUnavailable');
  }

  return withQuoteConversionActionErrors(async () => {
  const createDenied = await requireBillingCreatePermission(user);
  if (createDenied) {
    return createDenied;
  }

  const updateDenied = await requireBillingUpdatePermission(user);
  if (updateDenied) {
    return updateDenied;
  }

  const { knex } = await createTenantKnex();
  await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot convert quote'
  );

  return await withTransaction(knex, async (trx) => {
    return convertQuoteToDraftInvoice(trx, tenant, quoteId, getActorUserId(user));
  });
  });
});

export const convertQuoteToBoth = withAuth(async (
  user,
  { tenant },
  quoteId: string,
): Promise<{ quote: IQuote; contract: IContract; invoice: IInvoice } | QuoteConversionActionError> => {
  if ((user as any).user_type === 'client') {
    return permissionError('Permission denied: operation not available in client portal', 'msp/billing:errors.permissions.clientPortalUnavailable');
  }

  return withQuoteConversionActionErrors(async () => {
  const createDenied = await requireBillingCreatePermission(user);
  if (createDenied) {
    return createDenied;
  }

  const updateDenied = await requireBillingUpdatePermission(user);
  if (updateDenied) {
    return updateDenied;
  }

  const { knex } = await createTenantKnex();
  await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot convert quote'
  );

  return await withTransaction(knex, async (trx) => {
    const result = await convertQuoteToDraftContractAndInvoice(trx, tenant, quoteId, getActorUserId(user));
    return {
      quote: result.quote,
      contract: result.contract,
      invoice: result.invoice,
    };
  });
  });
});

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
  const quote = await getAuthorizedQuoteForRead(knex, tenant, user as BillingAuthUser, quoteId);
  if (!quote) {
    throw new Error('Permission denied: Cannot read quote');
  }

  return buildQuoteConversionPreview(quote, knex, tenant);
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
  return projectQuoteRecord(quote, decision.redactedFields);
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
  return projectQuoteRecord(quote, decision.redactedFields);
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
  const quote = await getAuthorizedQuoteForRead(knex, tenant, user as BillingAuthUser, quoteId);
  if (!quote) {
    return null;
  }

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
  const quote = await assertQuoteReadAllowedForMutation(
    knex,
    tenant,
    user as BillingAuthUser,
    quoteId,
    'Permission denied: Cannot update quote'
  );

  const actorUserId = getActorUserId(user) ?? quote.created_by ?? 'system';
  const fileId = await storeQuotePdf(tenant, quote, actorUserId);
  return fileId;
  });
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
  const quote = await getAuthorizedQuoteForRead(knex, tenant, user as BillingAuthUser, quoteId);
  if (!quote) {
    throw new Error('Permission denied: Cannot read quote');
  }

  const pdfService = createPDFGenerationService(tenant);
  const pdfBuffer = await pdfService.generatePDF({ quoteId, userId: user.user_id });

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
  const quote = await getAuthorizedQuoteForRead(knex, tenant, user as BillingAuthUser, quoteId);
  if (!quote) {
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
  const preview = await service.renderQuotePreview({ quoteId: quote.quote_id, templateAst });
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
