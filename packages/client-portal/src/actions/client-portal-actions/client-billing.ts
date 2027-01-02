'use server';

/* eslint-disable custom-rules/no-feature-to-feature-imports -- Client portal billing actions intentionally compose billing feature APIs for end-user self-service flows. */

import { recordQuoteLifecycleTransition } from '@alga-psa/shared/lib/quotes/quoteLifecycleEvents';
import { getConnection, createTenantKnex, withTransaction, tenantDb, resolveTenantToday } from '@alga-psa/db';
import { enqueueImmediateJob, toCalendarDateString } from '@alga-psa/core';
import { buildDocumentFileName } from '@alga-psa/core/fileNames';
import { Knex } from 'knex';
import {
  IClientContractLine,
  IBillingResult,
  IBucketUsage,
  IQuote,
  IService,
  IUserWithRoles
} from '@alga-psa/types';
import {
  fetchInvoicesByClient,
  getInvoiceLineItems,
  getInvoiceForRendering,
  getResolvedInvoiceTemplateId
} from '@alga-psa/billing/actions/invoiceQueries';
import { getInvoiceTemplates } from '@alga-psa/billing/actions/invoiceTemplates';
import { finalizeInvoice, unfinalizeInvoice } from '@alga-psa/billing/actions/invoiceModification';
import { InvoiceViewModel, IInvoiceTemplate } from '@alga-psa/types';
import Invoice from '@alga-psa/billing/models/invoice';
import Quote from '@alga-psa/billing/models/quote';
import QuoteActivity from '@alga-psa/billing/models/quoteActivity';
import { authorizePortalUserForQuote, decideQuote, loadQuoteDecisionSnapshot, loadQuoteLineThumbnails, resolveQuoteItemTaxesIfIncluded, type QuoteDecisionResult } from '@alga-psa/billing/services';
import {
  isEnterpriseMarketplaceBuild,
  isMarketplaceCoreFlagEnabled,
  readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge,
  type MarketplaceClientSafeInvoiceEvidenceSnapshotBridge,
} from '@alga-psa/billing/services/enterpriseMarketplaceBridge';
import { withAuth } from '@alga-psa/auth';
import { buildInvoiceEmailJobPayload } from '@alga-psa/billing/lib/invoiceEmailJobPayload';
import { isClientUserType, JobStatus } from '@alga-psa/types';
import { normalizeLiveRecurringStorage } from '@alga-psa/shared/billingClients/recurrenceStorageModel';
import { loadLineCycleOverrides } from '@alga-psa/shared/billingClients/billingProfileCadence';
import { queryClientHourBlockBalances } from '@alga-psa/shared/billingClients/hourBlockReadQueries';
import { blockOwnerAtDate, computeRemainingBlockValueMinor } from '@alga-psa/shared/billingClients/hourBlockService';
import { getAvailableCredit } from '@alga-psa/billing/lib/creditBalance';
import {
  actionError,
  isActionMessageError,
  isActionPermissionError,
  isAuthorizationThrow,
  permissionError,
  type ActionMessageErrorShape,
  type ActionPermissionErrorShape,
} from '@alga-psa/ui/lib/errorHandling';
import {
  getClientIdFromPortalUser as getClientIdFromUser,
  hasClientBillingReadPermission as hasBillingPermission,
} from './clientBillingPermissions';
import { getPermittedBillingProfileIds } from './clientBillingProfileAccess';
import { restrictToInvoiceScope } from '@alga-psa/shared/billingClients/portalInvoiceScope';
import { isPortalAlgaPayEnabled, resolveFlaggedPortalInvoiceScope } from '@alga-psa/billing/lib/portalInvoiceScope';
import {
  getScopedOrdinaryCredit,
  listScopedClientCreditLedger,
  listScopedClientCredits,
  loadClientCreditScope,
} from '@alga-psa/billing/lib/clientCreditView';
import { selectJobArtifactFileId } from './jobArtifact';
import {
  projectClientQuoteDetail,
  projectClientQuoteListItem,
  projectClientQuoteSnapshot,
  projectClientQuoteSnapshotLocations,
  type ClientQuoteDetail,
  type ClientQuoteListItem,
} from './clientQuoteProjection';

export type ClientBillingActionError =
  | ActionMessageErrorShape
  | ActionPermissionErrorShape;

export type ClientBillingActionResult<T> = T | ClientBillingActionError;

/** An accept refused because the total is not the one the client was shown. The quote is still open. */
export type ClientQuoteTotalChanged = {
  status: 'changed';
  /** The open quote, with line taxes at today's rates and the MSP's stored selection. */
  quote: ClientQuoteDetail;
  /** Totals for the selection the client submitted. */
  totals: Pick<ClientQuoteDetail, 'subtotal' | 'discount_total' | 'tax' | 'total_amount'>;
};

/**
 * Whole-day difference between two YYYY-MM-DD calendar dates (`to` minus
 * `from`). Computed via Date.UTC on the calendar components so it is host-
 * timezone independent (no local Date math), matching the tenant-calendar
 * invariant used for hour-block expiring-soon badges.
 */
function calendarDayDifference(from: string, to: string): number {
  const [fromYear, fromMonth, fromDay] = from.split('-').map(Number);
  const [toYear, toMonth, toDay] = to.split('-').map(Number);
  return Math.round((Date.UTC(toYear, toMonth - 1, toDay) - Date.UTC(fromYear, fromMonth - 1, fromDay)) / 86_400_000);
}

// Narrows to the minimal shapes on purpose — see the note on the shared guards in
// @alga-psa/ui/lib/errorHandling: widening the predicate to the localizable shape
// stops TypeScript excluding this branch from a result union.
function isClientBillingActionError(
  value: unknown,
): value is { readonly actionError: string } | { readonly permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

function permissionErrorFrom(error: unknown): ClientBillingActionError | null {
  if (!(error instanceof Error)) {
    return null;
  }

  if (isAuthorizationThrow(error) || error.message.startsWith('Unauthorized')) {
    return permissionError(error.message);
  }

  return null;
}

function billingActionErrorFrom(error: unknown): ClientBillingActionError | null {
  if (isClientBillingActionError(error)) {
    return error;
  }

  const permission = permissionErrorFrom(error);
  if (permission) {
    return permission;
  }

  if (!(error instanceof Error)) {
    return null;
  }

  switch (error.message) {
    case 'Quote not found after marking viewed':
      return actionError('Quote not found or access denied', 'client-portal:errors.billing.quoteNotFound');
    case 'Quote not found after updating selections':
      return actionError('Quote is no longer available. Refresh the quote and try again.', 'client-portal:errors.billing.quoteStale');
    case 'Quote not found after acceptance':
      return actionError('Quote is no longer available. Refresh the quote before accepting it.', 'client-portal:errors.billing.quoteStaleAccept');
    case 'Quote not found after rejection':
      return actionError('Quote is no longer available. Refresh the quote before rejecting it.', 'client-portal:errors.billing.quoteStaleReject');
    case 'Invoice not found after authorization':
      return actionError('Invoice not found or access denied', 'client-portal:errors.billing.invoiceNotFound');
    case 'Job not found':
      return actionError('Job not found', 'client-portal:errors.billing.jobNotFound');
    default:
      return null;
  }
}

class JobNotFoundError extends Error {
  constructor() {
    super('Job not found');
    this.name = 'JobNotFoundError';
  }
}

async function getAuthorizedClientQuote(
  trx: Knex.Transaction,
  user: IUserWithRoles,
  tenant: string,
  quoteId: string,
  allowedStatuses?: string[]
): Promise<ClientBillingActionResult<IQuote>> {
  if (allowedStatuses?.length) {
    // Serialize status-sensitive reads so concurrent acceptances cannot both change selections.
    await tenantDb(trx, tenant).table('quotes').where({ quote_id: quoteId }).forUpdate().first('quote_id');
  }
  const access = await authorizePortalUserForQuote(trx, user, tenant, quoteId, allowedStatuses);
  if (!('reason' in access)) {
    return access.quote;
  }

  switch (access.reason) {
    case 'no_client':
      return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
    case 'no_billing_permission':
      return permissionError('Unauthorized to access quote data', 'client-portal:errors.access.quoteData');
    case 'invalid_state':
      return actionError('Quote is not in a valid state for this action', 'client-portal:errors.billing.quoteInvalidState');
    default:
      return actionError('Quote not found or access denied', 'client-portal:errors.billing.quoteNotFound');
  }
}

/** Maps a non-`decided` service result back to the portal's existing error shapes. */
function quoteDecisionErrorFor(result: Exclude<QuoteDecisionResult, { status: 'decided' | 'total_changed' }>): ClientBillingActionError {
  switch (result.status) {
    case 'forbidden':
      return result.reason === 'no_billing_permission'
        ? permissionError('Unauthorized to access quote data', 'client-portal:errors.access.quoteData')
        : permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
    case 'not_pending':
    case 'already_decided':
      return actionError('Quote is not in a valid state for this action', 'client-portal:errors.billing.quoteInvalidState');
    default:
      return actionError('Quote not found or access denied', 'client-portal:errors.billing.quoteNotFound');
  }
}

async function validateClientInvoiceAccess(
  trx: Knex.Transaction,
  user: IUserWithRoles,
  tenant: string,
  invoiceId: string
): Promise<ClientBillingActionError | null> {
  const clientId = await getClientIdFromUser(trx, user, tenant);
  if (!clientId) {
    return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
  }

  const hasAccess = await hasBillingPermission(trx, user, tenant);
  if (!hasAccess) {
    return permissionError('Unauthorized to access invoice data', 'client-portal:errors.access.invoiceData');
  }

  const invoiceQuery = tenantDb(trx, tenant).table('invoices')
    .where({
      invoice_id: invoiceId,
      client_id: clientId,
    })
    .whereNot('status', 'draft')
    // Waiting for its number from the accounting system: treated like a draft,
    // so the by-id, line-item, preview and PDF actions all refuse it too.
    .whereNot('invoice_number_source', 'pending_external');
  const scope = await resolveFlaggedPortalInvoiceScope(trx, tenant, user);
  if (scope) restrictToInvoiceScope(invoiceQuery, scope, 'billing_profile_id');
  const invoiceCheck = await invoiceQuery.first();

  if (!invoiceCheck) {
    return actionError('Invoice not found or access denied', 'client-portal:errors.billing.invoiceNotFound');
  }

  return null;
}

export const getClientContractLine = withAuth(async (user, { tenant }): Promise<ClientBillingActionResult<IClientContractLine | null>> => {
  const knex = await getConnection(tenant);

  try {
    const plan = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const clientId = await getClientIdFromUser(trx, user, tenant);
      if (!clientId) {
        return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
      }

      // Query via client_contracts -> contracts -> contract_lines
      // (contracts are client-specific via client_contracts)
      const scopedDb = tenantDb(trx, tenant);
      const planQuery = scopedDb.table('client_contracts as cc')
        .where({
          'cc.client_id': clientId,
          'cc.is_active': true,
          'cl.is_active': true,
        })
        .select(
          'cl.contract_line_id',
          'cl.contract_line_name',
          'cl.billing_frequency',
          'cl.billing_timing',
          'cl.cadence_owner',
          'cl.service_category',
          'cl.custom_rate',
          'cl.contract_id',
          'cl.is_active',
          'cl.tenant',
          'cc.client_id',
          'cc.start_date',
          'cc.end_date',
          'sc.category_name as service_category_name',
          // Under client cadence the line is billed once per THIS cycle,
          // whatever its own frequency column says, so the screens that state a
          // frequency can state the one the customer is charged on.
          'cli.billing_cycle as client_billing_cycle'
        )
        .orderBy('cc.start_date', 'desc')
        .first();
      scopedDb.tenantJoin(planQuery, 'contracts as c', 'cc.contract_id', 'c.contract_id');
      scopedDb.tenantJoin(planQuery, 'contract_lines as cl', 'c.contract_id', 'cl.contract_id');
      scopedDb.tenantJoin(planQuery, 'service_categories as sc', 'cl.service_category', 'sc.category_id', { type: 'left' });
      scopedDb.tenantJoin(planQuery, 'clients as cli', 'cc.client_id', 'cli.client_id');
      return await planQuery as any;
    });

    if (isClientBillingActionError(plan)) {
      return plan;
    }

    if (!plan) return null;
    // A billing profile with its own cycle bills the line on that one.
    const cycleOverrides = await loadLineCycleOverrides(knex, tenant, { contractLineIds: [plan.contract_line_id] });
    return normalizeLiveRecurringStorage({
      ...(plan as any),
      client_billing_cycle: cycleOverrides.get(plan.contract_line_id) ?? (plan as any).client_billing_cycle,
    }) as IClientContractLine;
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching client contract line:', error);
    throw error;
  }
});

/**
 * Fetch all invoices for the current client
 */
export const getClientInvoices = withAuth(async (user, { tenant }): Promise<ClientBillingActionResult<InvoiceViewModel[]>> => {
  const knex = await getConnection(tenant);

  try {
    // Get clientId and check permissions in a single transaction
    const clientId = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const id = await getClientIdFromUser(trx, user, tenant);
      if (!id) {
        return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
      }

      const hasAccess = await hasBillingPermission(trx, user, tenant);
      if (!hasAccess) {
        return permissionError('Unauthorized to access invoice data', 'client-portal:errors.access.invoiceData');
      }

      return id;
    });

    if (isClientBillingActionError(clientId)) {
      return clientId;
    }

    // Directly fetch only invoices for the current client
    const invoices = await fetchInvoicesByClient(clientId);
    if (isClientBillingActionError(invoices)) {
      return invoices;
    }
    // Filter out draft invoices - only finalized invoices should be visible in client portal
    // An invoice is finalized when finalized_at is set (not null)
    // An invoice still waiting for its Xero-assigned number is not client-facing yet.
    return invoices.filter(
      invoice => invoice.finalized_at != null && (invoice as { invoice_number_source?: string }).invoice_number_source !== 'pending_external'
    );
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching client invoices:', error);
    throw error;
  }
});

export interface ClientPortalCredit {
  credit_id: string;
  description: string | null;
  amount: number;
  remaining_amount: number;
  created_at: string;
  expiration_date: string | null;
  is_expired: boolean;
  currency_code: string | null;
}

export interface ClientPortalCreditSummary {
  available_credit: number;
  credits: ClientPortalCredit[];
}

/**
 * The client's available credit (derived from non-expired credit_tracking
 * remainders) plus their credit history, for portal billing surfaces.
 */
export const getClientCreditSummary = withAuth(async (user, { tenant }): Promise<ClientBillingActionResult<ClientPortalCreditSummary>> => {
  const knex = await getConnection(tenant);

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const clientId = await getClientIdFromUser(trx, user, tenant);
      if (!clientId) {
        return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
      }

      const hasAccess = await hasBillingPermission(trx, user, tenant);
      if (!hasAccess) {
        return permissionError('Unauthorized to access billing data', 'client-portal:errors.access.billingData');
      }

      if (await isPortalAlgaPayEnabled(tenant, user.user_id)) {
        const scope = await loadClientCreditScope(trx, tenant, clientId,
          await getPermittedBillingProfileIds(trx, tenant, user, clientId));
        return {
          available_credit: await getScopedOrdinaryCredit(trx, tenant, scope),
          credits: await listScopedClientCredits(trx, tenant, scope, 50),
        };
      }

      const db = tenantDb(trx, tenant);
      const [availableCredit, credits] = await Promise.all([
        getAvailableCredit(trx, tenant, clientId),
        db.table('credit_tracking')
          .where({ 'credit_tracking.client_id': clientId, 'credit_tracking.tenant': tenant })
          .modify((q: Knex.QueryBuilder) =>
            db.tenantJoin(q, 'transactions', 'credit_tracking.transaction_id', 'transactions.transaction_id', { type: 'left' })
          )
          .select(
            'credit_tracking.credit_id',
            'credit_tracking.amount',
            'credit_tracking.remaining_amount',
            'credit_tracking.created_at',
            'credit_tracking.expiration_date',
            'credit_tracking.is_expired',
            'credit_tracking.currency_code',
            { description: 'transactions.description' }
          )
          .orderBy('credit_tracking.created_at', 'desc')
          .limit(50),
      ]);

      return {
        available_credit: availableCredit,
        credits: credits.map((row: Record<string, unknown>) => ({
          credit_id: String(row.credit_id),
          description: (row.description as string) ?? null,
          amount: Number(row.amount ?? 0),
          remaining_amount: Number(row.remaining_amount ?? 0),
          created_at: String(row.created_at),
          // LEVERAGE: friction pg-date-stringify — same unsafe String(pg DATE) mapping as the hour-block surface (fixed on the branch); consolidate on toCalendarDateString.
          expiration_date: row.expiration_date ? String(row.expiration_date) : null,
          is_expired: Boolean(row.is_expired),
          currency_code: (row.currency_code as string) ?? null,
        })),
      };
    });
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching client credit summary:', error);
    throw error;
  }
});

export interface ClientPortalCreditHistoryEntry {
  transaction_id: string;
  type: string;
  description: string | null;
  amount: number;
  balance_after: number | null;
  created_at: string;
  invoice_id: string | null;
  invoice_number: string | null;
  currency_code: string | null;
}

/**
 * Recent credit transactions for the portal client, newest first (limit 20).
 *
 * This mirrors the MSP `getCreditHistory` query shape but runs under portal
 * auth: the caller's client is resolved from the portal user and gated by the
 * client billing read permission. Only a whitelist of credit-bearing types is
 * returned, and the row shape deliberately excludes MSP-internal fields
 * (metadata, parent/related transaction ids) — the ledger only needs the
 * signed amount, the running balance, and an invoice reference when one exists.
 */
export const getClientCreditHistory = withAuth(async (user, { tenant }): Promise<ClientBillingActionResult<ClientPortalCreditHistoryEntry[]>> => {
  const knex = await getConnection(tenant);

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const clientId = await getClientIdFromUser(trx, user, tenant);
      if (!clientId) {
        return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
      }

      const hasAccess = await hasBillingPermission(trx, user, tenant);
      if (!hasAccess) {
        return permissionError('Unauthorized to access billing data', 'client-portal:errors.access.billingData');
      }

      if (await isPortalAlgaPayEnabled(tenant, user.user_id)) {
        const scope = await loadClientCreditScope(trx, tenant, clientId,
          await getPermittedBillingProfileIds(trx, tenant, user, clientId));
        return listScopedClientCreditLedger(trx, tenant, scope, 20);
      }

      const db = tenantDb(trx, tenant);
      const query = db.table('transactions as t')
        .where({
          't.client_id': clientId,
          't.tenant': tenant,
        })
        .whereIn('t.type', [
          'credit_issuance',
          'prepayment',
          'credit_application',
          'credit_adjustment',
          'credit_expiration',
          'credit_transfer',
          'credit_issuance_from_negative_invoice',
        ])
        .select(
          't.transaction_id',
          't.type',
          't.description',
          't.amount',
          't.balance_after',
          't.created_at',
          't.invoice_id',
          't.currency_code',
          { invoice_number: 'i.invoice_number' },
          { invoice_number_source: 'i.invoice_number_source' }
        )
        .orderBy('t.created_at', 'desc')
        .limit(20);
      db.tenantJoin(query, 'invoices as i', 't.invoice_id', 'i.invoice_id', { type: 'left' });

      const rows = await query;

      return rows.map((row: Record<string, unknown>) => ({
        transaction_id: String(row.transaction_id),
        type: String(row.type),
        description: row.description ? String(row.description) : null,
        amount: Number(row.amount ?? 0),
        balance_after: row.balance_after != null ? Number(row.balance_after) : null,
        created_at: String(row.created_at),
        invoice_id: row.invoice_id ? String(row.invoice_id) : null,
        // A provisional number must not surface through credit history either.
        invoice_number: row.invoice_number && row.invoice_number_source !== 'pending_external' ? String(row.invoice_number) : null,
        currency_code: row.currency_code ? String(row.currency_code) : null,
      }));
    });
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching client credit history:', error);
    throw error;
  }
});

export const getClientQuotes = withAuth(async (user, { tenant }): Promise<ClientBillingActionResult<ClientQuoteListItem[]>> => {
  const knex = await getConnection(tenant);

  try {
    const clientId = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const id = await getClientIdFromUser(trx, user, tenant);
      if (!id) {
        return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
      }

      const hasAccess = await hasBillingPermission(trx, user, tenant);
      if (!hasAccess) {
        return permissionError('Unauthorized to access quote data', 'client-portal:errors.access.quoteData');
      }

      return id;
    });

    if (isClientBillingActionError(clientId)) {
      return clientId;
    }

    const quotes = await Quote.listByClient(knex, tenant, clientId);
    return quotes
      .filter((quote) => quote.status && quote.status !== 'draft')
      .map(projectClientQuoteListItem);
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching client quotes:', error);
    throw error;
  }
});

function loadClientQuoteSnapshot(trx: Knex.Transaction, tenant: string, quote: IQuote) {
  // Sent quotes still support live optional-item selection. A missing snapshot on
  // a historical decision explicitly keeps the legacy view. Invalid snapshots throw.
  return quote.status === 'sent' ? null : loadQuoteDecisionSnapshot(trx, tenant, quote.quote_id);
}

async function projectClientDecidedQuote(trx: Knex.Transaction, tenant: string, quote: IQuote) {
  const snapshot = await loadClientQuoteSnapshot(trx, tenant, quote);
  return snapshot?.kind === 'snapshot'
    ? projectClientQuoteSnapshot(
        quote, snapshot.content.view, snapshot.content.pdf.viewModel.line_items, snapshot.rejectionReason,
      )
    : projectClientQuoteDetail(quote);
}

/** The quote as the portal shows it. The caller has already authorized the user for it. */
async function loadClientQuoteDetail(
  trx: Knex.Transaction,
  tenant: string,
  quoteId: string,
): Promise<ClientQuoteDetail | null> {
  const quote = await Quote.getById(trx, tenant, quoteId);
  if (!quote) return null;

  // Read-only: resolved per-row tax and the exact rate behind it, so the
  // portal can preview optional-item toggles locally with the same math as
  // the server (including discounts before tax). Only needed while the
  // client can still change selections.
  if (quote.status === 'sent' && quote.quote_items?.length) {
    const taxByItemId = await resolveQuoteItemTaxesIfIncluded(trx, tenant, quoteId);
    quote.quote_items = quote.quote_items.map((item) => {
      const rowTax = taxByItemId.get(item.quote_item_id);
      return rowTax
        ? {
            ...item,
            tax_amount_if_included: rowTax.taxAmount,
            tax_rate_if_included: rowTax.taxPercentage,
          }
        : item;
    });
  }

  return projectClientDecidedQuote(trx, tenant, quote);
}

export const getClientQuoteById = withAuth(async (user, { tenant }, quoteId: string): Promise<ClientBillingActionResult<ClientQuoteDetail>> => {
  const knex = await getConnection(tenant);

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const quote = await getAuthorizedClientQuote(trx, user, tenant, quoteId);
      if (isClientBillingActionError(quote)) {
        return quote;
      }

      if (!quote.viewed_at) {
        const viewedAt = new Date().toISOString();

        const markedViewed = await tenantDb(trx, tenant).table('quotes')
          .where({ quote_id: quoteId })
          .whereNull('viewed_at')
          .update({
            viewed_at: viewedAt,
            updated_at: trx.fn.now(),
            updated_by: user.user_id,
          });

        if (markedViewed) {
          const activity = await QuoteActivity.create(trx, tenant, {
            quote_id: quoteId,
            activity_type: 'viewed',
            description: 'Quote viewed by client in portal',
            performed_by: user.user_id,
            metadata: {
              viewed_at: viewedAt,
            },
          });
          await recordQuoteLifecycleTransition(trx, tenant, quote, { ...quote, viewed_at: viewedAt }, activity, { actor: { actorType: 'CONTACT', actorContactId: user.contact_id! } }, 'QUOTE_VIEWED');
        }
      }

      const detail = await loadClientQuoteDetail(trx, tenant, quoteId);
      return detail
        ?? actionError('Quote not found or access denied', 'client-portal:errors.billing.quoteNotFound');
    });
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching client quote details:', error);
    throw error;
  }
});

/**
 * Small copies of the line pictures as embedded data, by quote_item_id. The browser gets no document
 * id or file id, and the product documents stay internal.
 */
export const getClientQuoteImages = withAuth(async (
  user,
  { tenant },
  quoteId: string
): Promise<ClientBillingActionResult<Record<string, string>>> => {
  const knex = await getConnection(tenant);
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const quote = await getAuthorizedClientQuote(trx, user, tenant, quoteId);
    if (isClientBillingActionError(quote)) {
      return quote;
    }
    const snapshot = await loadClientQuoteSnapshot(trx, tenant, quote);
    return snapshot?.kind === 'snapshot'
      ? snapshot.content.images
      : loadQuoteLineThumbnails(trx, tenant, quote.quote_items ?? []);
  });
});

export const acceptClientQuote = withAuth(async (
  user,
  { tenant },
  quoteId: string,
  selectedOptionalQuoteItemIds: string[],
  shownTotalAmount: number
): Promise<ClientBillingActionResult<ClientQuoteDetail | ClientQuoteTotalChanged>> => {
  const knex = await getConnection(tenant);

  // Required: a caller must not skip the comparison by leaving the total out.
  if (!Number.isSafeInteger(shownTotalAmount)) {
    return actionError('Quote is no longer available. Refresh the quote before accepting it.', 'client-portal:errors.billing.quoteStaleAccept');
  }

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const result = await decideQuote({
        tenantId: tenant,
        quoteId,
        action: 'accept',
        actor: { kind: 'portal_user', userId: user.user_id },
        selections: { selectedOptionalQuoteItemIds: selectedOptionalQuoteItemIds },
        expectedTotalAmount: shownTotalAmount,
      }, trx);
      if (result.status === 'total_changed') {
        const quote = await loadClientQuoteDetail(trx, tenant, quoteId);
        if (!quote) throw new Error('Quote not found after a refused accept');
        return { status: 'changed' as const, quote, totals: result.totals };
      }
      if (result.status !== 'decided') {
        return quoteDecisionErrorFor(result);
      }

      return projectClientDecidedQuote(trx, tenant, result.quote);
    });
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error accepting client quote:', error);
    throw error;
  }
});

export const rejectClientQuote = withAuth(async (
  user,
  { tenant },
  quoteId: string,
  rejectionReason: string
): Promise<ClientBillingActionResult<ClientQuoteDetail>> => {
  const knex = await getConnection(tenant);
  const trimmedReason = rejectionReason.trim();

  if (!trimmedReason) {
    return actionError('A rejection comment is required', 'client-portal:errors.billing.rejectionCommentRequired');
  }

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const result = await decideQuote({
        tenantId: tenant,
        quoteId,
        action: 'reject',
        actor: { kind: 'portal_user', userId: user.user_id },
        comment: trimmedReason,
      }, trx);
      // Only an accept compares totals.
      if (result.status === 'total_changed') throw new Error('Unexpected total comparison on reject');
      if (result.status !== 'decided') {
        return quoteDecisionErrorFor(result);
      }

      return projectClientDecidedQuote(trx, tenant, result.quote);
    });
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error rejecting client quote:', error);
    throw error;
  }
});

/**
 * Get invoice details by ID
 */
export const getClientInvoiceById = withAuth(async (user, { tenant }, invoiceId: string): Promise<ClientBillingActionResult<InvoiceViewModel>> => {
  const knex = await getConnection(tenant);

  try {
    // Get clientId, check permissions, and verify invoice in a single transaction
    const accessError = await withTransaction(knex, async (trx: Knex.Transaction) => {
      return validateClientInvoiceAccess(trx, user, tenant, invoiceId);
    });

    if (accessError) {
      return accessError;
    }

    // Get full invoice details
    const invoice = await getInvoiceForRendering(invoiceId);
    if (isClientBillingActionError(invoice)) {
      return invoice;
    }
    if (!invoice) {
      return actionError('Invoice not found or access denied', 'client-portal:errors.billing.invoiceNotFound');
    }
    return invoice;
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching client invoice details:', error);
    throw error;
  }
});

export type ClientInvoiceLicenceBreakdown = MarketplaceClientSafeInvoiceEvidenceSnapshotBridge;

/**
 * Load the optional, customer-safe marketplace licence breakdown from the
 * saved S12 invoice evidence snapshot for the portal user's own finalized
 * invoice (plan pl-1c2265e9, slice S18, feature F036).
 *
 * Returns `null` when:
 * - running on Community Edition (CE),
 * - `marketplace-core` feature flag is disabled, or
 * - the invoice has no saved snapshot / zero breakdown segments (unbound/legacy).
 *
 * Never exposes wholesale cost, margin, supplier offers, pricing policies,
 * internal IDs, version tokens, or pool residuals.
 */
export const getClientInvoiceLicenceBreakdown = withAuth(async (
  user,
  { tenant },
  invoiceId: string
): Promise<ClientBillingActionResult<ClientInvoiceLicenceBreakdown | null>> => {
  if (!isEnterpriseMarketplaceBuild()) {
    return null;
  }

  const flagEnabled = await isMarketplaceCoreFlagEnabled({
    tenantId: tenant,
    userId: user.user_id,
  });
  if (!flagEnabled) {
    return null;
  }

  if (user.user_type && !isClientUserType(user.user_type)) {
    return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
  }

  const knex = await getConnection(tenant);

  try {
    const accessError = await withTransaction(knex, async (trx: Knex.Transaction) => {
      return validateClientInvoiceAccess(trx, user, tenant, invoiceId);
    });
    if (accessError) {
      return accessError;
    }

    const snapshot = await readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge(knex, tenant, {
      invoiceId,
      user: {
        user_id: user.user_id,
        tenant: user.tenant ?? tenant,
        user_type: 'client',
        contact_id: user.contact_id ?? null,
      },
      allowDraftPreviewForInternal: false,
    });

    if (!snapshot || !Array.isArray(snapshot.segments) || snapshot.segments.length === 0) {
      return null;
    }

    return snapshot;
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === 'unauthorized') {
      return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
    }
    if (code === 'forbidden') {
      return permissionError(
        'Unauthorized to access invoice data',
        'client-portal:errors.access.invoiceData'
      );
    }
    if (code === 'not_finalized') {
      return actionError(
        'Invoice not found or access denied',
        'client-portal:errors.billing.invoiceNotFound'
      );
    }

    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching client invoice licence breakdown:', error);
    throw error;
  }
});

/**
 * Get invoice line items
 */
export const getClientInvoiceLineItems = withAuth(async (user, { tenant }, invoiceId: string) => {
  const knex = await getConnection(tenant);

  try {
    // Get clientId, check permissions, and verify invoice in a single transaction
    const accessError = await withTransaction(knex, async (trx: Knex.Transaction) => {
      return validateClientInvoiceAccess(trx, user, tenant, invoiceId);
    });

    if (accessError) {
      return accessError;
    }

    // Get invoice items
    const lineItems = await getInvoiceLineItems(invoiceId);
    if (isClientBillingActionError(lineItems)) {
      return lineItems;
    }
    return lineItems;
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching client invoice line items:', error);
    throw error;
  }
});

/**
 * Get invoice templates
 */
export const getClientInvoiceTemplates = withAuth(async (user, { tenant }): Promise<ClientBillingActionResult<IInvoiceTemplate[]>> => {
  const knex = await getConnection(tenant);

  try {
    // Same client-context + billing read gate as the other client billing actions
    const accessError = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const clientId = await getClientIdFromUser(trx, user, tenant);
      if (!clientId) {
        return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
      }

      const hasAccess = await hasBillingPermission(trx, user, tenant);
      if (!hasAccess) {
        return permissionError('Unauthorized to access invoice data', 'client-portal:errors.access.invoiceData');
      }

      return null;
    });

    if (accessError) {
      return accessError;
    }

    // Get all templates (both standard and tenant-specific)
    const templates = await getInvoiceTemplates();
    if (isClientBillingActionError(templates)) {
      return templates;
    }
    return templates;
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching invoice templates:', error);
    throw error;
  }
});

export interface ClientInvoicePreviewData {
  invoice: InvoiceViewModel;
  template: IInvoiceTemplate | null;
}

/**
 * Invoice + resolved template for the portal preview, with the template logo
 * and designer-picked images already inlined as `data:` URIs.
 *
 * The browser cannot fetch those images itself: `/api/documents/view/<id>`
 * only serves a portal user their own client's documents, and the logo and
 * designer images belong to the MSP's own company. They are read here, after
 * the invoice access check, with the tenant applied explicitly. The documents
 * route guard is intentionally unchanged.
 */
export const getClientInvoicePreview = withAuth(async (user, { tenant }, invoiceId: string): Promise<ClientBillingActionResult<ClientInvoicePreviewData>> => {
  const knex = await getConnection(tenant);

  try {
    const accessError = await withTransaction(knex, async (trx: Knex.Transaction) => {
      return validateClientInvoiceAccess(trx, user, tenant, invoiceId);
    });
    if (accessError) {
      return accessError;
    }

    const invoice = await getInvoiceForRendering(invoiceId);
    if (isClientBillingActionError(invoice)) {
      return invoice;
    }
    if (!invoice) {
      return actionError('Invoice not found or access denied', 'client-portal:errors.billing.invoiceNotFound');
    }

    const [templates, resolvedTemplateId] = await Promise.all([
      getInvoiceTemplates(),
      getResolvedInvoiceTemplateId(invoiceId),
    ]);
    if (isClientBillingActionError(templates)) {
      return templates;
    }
    if (isClientBillingActionError(resolvedTemplateId)) {
      return resolvedTemplateId;
    }

    // Client override / tenant default when it is among the available
    // templates, otherwise the first standard template, then the first one.
    const resolvedTemplate = resolvedTemplateId
      ? templates.find((entry) => entry.template_id === resolvedTemplateId)
      : undefined;
    const template = resolvedTemplate || templates.find((entry) => entry.isStandard) || templates[0] || null;

    // Loaded on demand: the template renderer module is heavy and only this action needs it.
    //
    // Only MSP-authored image fields are inlined: the tenant logo binding and
    // the src of image nodes in the template. The rest of the invoice (client
    // name, address, line descriptions, notes) can be edited by the portal
    // user, so resolving document URLs found there would let them read any
    // image in the tenant by file id.
    //
    // An image that cannot be inlined (missing, not an image, too large) is
    // dropped rather than left as a URL: the browser would only get a 403 for
    // it and render a broken image.
    const { inlineDocumentImageUrl, inlineTemplateImageSources } = await import('@alga-psa/billing/lib/invoice-template-ast/server-render');
    const inlineOptions = { knex, tenant, unresolved: 'drop' as const };
    const [logoUrl, inlinedTemplateAst] = await Promise.all([
      inlineDocumentImageUrl(invoice.tenantClient?.logoUrl, inlineOptions),
      template?.templateAst ? inlineTemplateImageSources(template.templateAst, inlineOptions) : Promise.resolve(null),
    ]);
    const inlinedInvoice: InvoiceViewModel = invoice.tenantClient
      ? { ...invoice, tenantClient: { ...invoice.tenantClient, logoUrl: (logoUrl as string | null | undefined) ?? null } }
      : invoice;
    const inlinedTemplate: IInvoiceTemplate | null = template
      ? { ...template, templateAst: template.templateAst ? inlinedTemplateAst : template.templateAst }
      : null;

    return { invoice: inlinedInvoice, template: inlinedTemplate };
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching client invoice preview:', error);
    throw error;
  }
});

/**
 * Download invoice PDF response.
 *
 * Exactly one of `fileId` / `pdfData` is set on success: a file id when the
 * client already has a published document to fetch, raw bytes when the PDF had
 * to be rendered for this download. See downloadClientInvoicePdf for why a
 * fresh render is never handed back as a file id.
 */
export interface DownloadPdfResult {
  success: boolean;
  fileId?: string;
  pdfData?: number[];
  invoiceNumber?: string;
  fileName?: string;
  error?: string;
}

/**
 * Download invoice PDF - serves the published document when one exists,
 * otherwise renders the invoice and returns the bytes directly.
 */
export const downloadClientInvoicePdf = withAuth(async (user, { tenant }, invoiceId: string): Promise<ClientBillingActionResult<DownloadPdfResult>> => {
  const knex = await getConnection(tenant);

  try {
    // Get clientId, check permissions, and verify invoice in a single transaction
    const accessError = await withTransaction(knex, async (trx: Knex.Transaction) => {
      return validateClientInvoiceAccess(trx, user, tenant, invoiceId);
    });

    if (accessError) {
      return accessError;
    }

    // Serve the document that was issued rather than re-rendering it — the copy
    // published to the client first, so a later MSP-side re-render cannot change
    // what they download. Invoices generated before documents were filed fall
    // through to the job below.
    const scopedDb = tenantDb(knex, tenant);
    const docQuery = scopedDb.table('document_associations as da')
      .where({
        'da.entity_id': invoiceId,
        'da.entity_type': 'invoice',
      })
      .whereNotNull('d.file_id')
      // Only the published copy: an MSP-side render stays hidden until the
      // invoice is sent, and serving its file id would just 403 at download.
      .where('d.is_client_visible', true)
      .orderBy('da.created_at', 'desc')
      .select('d.file_id')
      .first<{ file_id: string } | undefined>();
    scopedDb.tenantJoin(docQuery, 'documents as d', 'da.document_id', 'd.document_id');
    const storedDoc = await docQuery;

    if (storedDoc?.file_id) {
      return { success: true, fileId: storedDoc.file_id };
    }

    // No published PDF yet — render one and hand back the bytes.
    //
    // Deliberately NOT a file id: generateAndStore files invoice documents with
    // is_client_visible = false (they become visible when the invoice is sent),
    // and the documents download route denies a portal user any document that is
    // not client-visible unless they happen to own it. A brand new document is
    // owned by whoever rendered it, but a refresh of an MSP-filed one keeps the
    // MSP's created_by — so returning the file id would work or 404 depending on
    // whether the MSP had rendered the invoice first. Bytes are unconditional.
    //
    // The alternative — publishing the render as client-visible — was rejected:
    // it would put an unsent invoice's document into the client's Documents list
    // as a side effect of clicking Download, changing MSP-side send semantics.
    const invoice = await tenantDb(knex, tenant).table('invoices')
      .where({ invoice_id: invoiceId })
      .first<{ invoice_number?: string | null } | undefined>('invoice_number');
    const invoiceNumber = invoice?.invoice_number ?? invoiceId;

    const { getStoredInvoicePdf } = await import('@alga-psa/billing/services');
    const pdfBuffer = await getStoredInvoicePdf({
      tenant,
      invoiceId,
      invoiceNumber,
      userId: user.user_id,
      actor: {
        user_id: user.user_id,
        tenant: user.tenant ?? tenant,
        user_type: user.user_type ?? 'client',
        contact_id: user.contact_id ?? null,
      },
      logLabel: '[downloadClientInvoicePdf]',
    });

    return {
      success: true,
      pdfData: Array.from(pdfBuffer),
      invoiceNumber,
    };
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    // Next.js redacts thrown server-action messages in production, so throwing
    // here lands every failure on the UI's generic "Failed to download PDF"
    // toast and tells the operator nothing. Return a typed error instead, and
    // log the real one with enough context to find it.
    console.error(
      `[downloadClientInvoicePdf] Invoice PDF download failed (tenant=${tenant} ` +
        `invoice=${invoiceId} user=${user.user_id}):`,
      error
    );
    return actionError(
      'The invoice PDF could not be generated. Please try again, and contact support if the problem continues.'
    );
  }
});

/**
 * Send invoice email response
 */
export interface SendEmailResult {
  success: boolean;
  error?: string;
}

/**
 * Send invoice email - schedules job, waits for completion
 */
export const sendClientInvoiceEmail = withAuth(async (user, { tenant }, invoiceId: string): Promise<ClientBillingActionResult<SendEmailResult>> => {
  if (!isClientUserType(user.user_type)) {
    return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
  }

  const knex = await getConnection(tenant);

  try {
    // Get clientId, check permissions, and verify invoice in a single transaction
    const accessError = await withTransaction(knex, async (trx: Knex.Transaction) => {
      return validateClientInvoiceAccess(trx, user, tenant, invoiceId);
    });

    if (accessError) {
      return accessError;
    }

    // Portal resend is deliberately narrow: the invoice and recipient are
    // derived from the authenticated portal identity and server-side records.
    // No sender or message controls are exposed to the client. The job payload
    // itself is built by the billing layer so it cannot drift from the MSP path.
    const jobData = buildInvoiceEmailJobPayload({
      tenant,
      userId: user.user_id,
      invoiceIds: [invoiceId],
      // The person asking wants the invoice; the client's other copy recipients did not ask again.
      includeCopies: false,
    });
    const { jobId, scheduledJobId } = await enqueueImmediateJob('invoice_email', jobData);

    if (!scheduledJobId || !jobId) {
      return actionError('Failed to start email sending', 'client-portal:errors.billing.emailSendFailed');
    }

    // Poll until job completes
    const status = await pollJobUntilComplete(jobId, tenant);

    if (status.status === 'completed') {
      return { success: true };
    } else {
      return actionError(status.error || 'Email sending failed');
    }
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error sending invoice email:', error);
    throw error;
  }
});

/**
 * Job status response for client portal
 */
export interface ClientJobStatus {
  status: 'pending' | 'processing' | 'completed' | 'failed';
  fileId?: string;
  error?: string;
}

/**
 * Get job status - internal helper for polling
 */
async function getJobStatus(jobId: string, tenant: string): Promise<ClientJobStatus> {
  const { knex } = await createTenantKnex(tenant);

  // Get job record
  const scopedDb = tenantDb(knex, tenant);

  const job = await scopedDb.table('jobs')
    .where({ job_id: jobId })
    .first();

  if (!job) {
    throw new JobNotFoundError();
  }

  // Map job status
  let status: ClientJobStatus['status'] = 'pending';
  if (job.status === JobStatus.Processing || job.status === JobStatus.Active) {
    status = 'processing';
  } else if (job.status === JobStatus.Completed) {
    status = 'completed';
  } else if (job.status === JobStatus.Failed) {
    status = 'failed';
  }

  // If completed, get the file_id from job details. Ordered by completion time
  // (detail_id only to break ties deterministically) so the deliverable — the
  // last artifact the job produced — wins over the intermediates before it.
  let fileId: string | undefined;
  if (status === 'completed') {
    const details = await scopedDb.table('job_details')
      .where({ job_id: jobId })
      .orderBy([{ column: 'processed_at', order: 'asc' }, { column: 'detail_id', order: 'asc' }])
      .select('step_name', 'status', 'metadata');
    fileId = selectJobArtifactFileId(details);
  }

  // If failed, get error message
  let error: string | undefined;
  if (status === 'failed' && job.metadata?.error) {
    error = job.metadata.error;
  }

  return { status, fileId, error };
}

/**
 * Poll job until completion or failure
 * Returns the final status with fileId if successful
 */
async function pollJobUntilComplete(
  jobId: string,
  tenant: string,
  maxAttempts: number = 30,
  intervalMs: number = 2000
): Promise<ClientJobStatus> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const status = await getJobStatus(jobId, tenant);

    if (status.status === 'completed' || status.status === 'failed') {
      return status;
    }

    // Wait before next poll
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }

  // Timeout - job took too long
  return {
    status: 'failed',
    error: 'Job timed out. Please try again.'
  };
}

/**
 * Get job status for polling - used to check if PDF generation is complete
 */
export const getClientJobStatus = withAuth(async (user, { tenant }, jobId: string): Promise<ClientBillingActionResult<ClientJobStatus>> => {
  const knex = await getConnection(tenant);

  try {
    const gate = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const clientId = await getClientIdFromUser(trx, user, tenant);
      if (!clientId) {
        return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
      }

      const hasAccess = await hasBillingPermission(trx, user, tenant);
      if (!hasAccess) {
        return permissionError('Unauthorized to access invoice data', 'client-portal:errors.access.invoiceData');
      }

      // Jobs carry no client context — restrict access to jobs the caller
      // created so a portal user cannot read other users' generated artifact
      // fileIds. Report foreign/missing jobs identically to avoid an oracle.
      const job = await tenantDb(trx, tenant).table('jobs')
        .where({ job_id: jobId })
        .first('user_id');
      if (!job || job.user_id !== user.user_id) {
        return actionError('Job not found', 'client-portal:errors.billing.jobNotFound');
      }

      return null;
    });
    if (gate) {
      return gate;
    }
    return await getJobStatus(jobId, tenant);
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error getting job status:', error);
    throw error;
  }
});

const currentUsageServiceFields = [
  'tenant', 'service_id', 'service_name', 'description',
  'default_rate', 'unit_of_measure', 'category_id', 'billing_method',
  'custom_service_type_id', 'tax_rate_id', 'item_kind', 'is_active',
  'sku', 'vendor', 'manufacturer', 'product_category',
  'is_license', 'license_term', 'license_billing_cadence', 'barcode',
  'unit_code', 'available_from_price_book_id', 'available_from', 'available_requested_active',
  'created_at',
] as const;

export type CurrentUsageService = Pick<IService, Extract<(typeof currentUsageServiceFields)[number], keyof IService>>;

export const getCurrentUsage = withAuth(async (user, { tenant }): Promise<ClientBillingActionResult<{
  bucketUsage: IBucketUsage | null;
  services: CurrentUsageService[];
}>> => {
  const knex = await getConnection(tenant);

  try {
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const clientId = await getClientIdFromUser(trx, user, tenant);
      if (!clientId) {
        return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
      }

      if (!(await hasBillingPermission(trx, user, tenant)) ||
          (await getPermittedBillingProfileIds(trx, tenant, user, clientId)) !== null) {
        return permissionError('Unauthorized to access billing data', 'client-portal:errors.access.billingData');
      }

      const currentDate = new Date().toISOString().slice(0, 10);
      const scopedDb = tenantDb(trx, tenant);

      // Get current bucket usage if any
      const bucketUsage = await scopedDb.table('bucket_usage')
        .select('*')
        .where({
          client_id: clientId,
        })
        .andWhere('period_start', '<=', currentDate)
        .andWhere('period_end', '>', currentDate)
        .orderBy('period_start', 'desc')
        .first();

      // Get all services associated with the client's plan
      const servicesQuery = scopedDb.table('service_catalog')
        .select(currentUsageServiceFields.map((field) => `service_catalog.${field}`))
        .where({
          'cc.client_id': clientId,
          'cc.is_active': true,
          'cl.is_active': true,
        });
      scopedDb.tenantJoin(servicesQuery, 'contract_line_services', 'service_catalog.service_id', 'contract_line_services.service_id');
      scopedDb.tenantJoin(servicesQuery, 'contract_lines as cl', 'contract_line_services.contract_line_id', 'cl.contract_line_id');
      scopedDb.tenantJoin(servicesQuery, 'client_contracts as cc', 'cl.contract_id', 'cc.contract_id');
      const services = await servicesQuery;

      return {
        bucketUsage: (bucketUsage ?? null) as IBucketUsage | null,
        services: services as unknown as CurrentUsageService[]
      };
    });

    return result;
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching current usage:', error);
    throw error;
  }
});

/**
 * Download quote PDF - looks up the stored PDF file_id for the quote.
 * If no PDF exists yet (quote was created before PDF storage was added),
 * generates and stores one on the fly.
 */
export const downloadClientQuotePdf = withAuth(async (
  user,
  { tenant },
  quoteId: string
): Promise<ClientBillingActionResult<DownloadPdfResult>> => {
  const knex = await getConnection(tenant);

  try {
    const quote = await withTransaction(knex, async (trx: Knex.Transaction) => {
      return getAuthorizedClientQuote(trx, user, tenant, quoteId);
    });
    if (isClientBillingActionError(quote)) {
      return quote;
    }

    // Look for an existing stored PDF document
    const scopedDb = tenantDb(knex, tenant);
    const docQuery = scopedDb.table('document_associations as da')
      .where({
        'da.entity_id': quoteId,
        'da.entity_type': 'quote',
      })
      .whereNotNull('d.file_id')
      .orderBy('da.created_at', 'desc')
      .select('d.file_id', 'd.document_name')
      .first<{ file_id: string; document_name: string } | undefined>();
    scopedDb.tenantJoin(docQuery, 'documents as d', 'da.document_id', 'd.document_id');
    const doc = await docQuery;

    const expectedFileName = buildDocumentFileName(quote.title, `Quote_${quote.quote_number ?? quote.quote_id}`);
    if (doc?.file_id && doc.document_name === expectedFileName) {
      return {
        success: true,
        fileId: doc.file_id,
        fileName: expectedFileName,
      };
    }

    // No stored PDF yet — generate one on the fly
    const { createPDFGenerationService } = await import('@alga-psa/billing/services');
    const pdfService = createPDFGenerationService(tenant);
    const fileRecord = await pdfService.generateAndStore({
      quoteId: quote.quote_id,
      quoteNumber: quote.quote_number ?? undefined,
      userId: user.user_id,
    });

    return {
      success: true,
      fileId: fileRecord.file_id,
      fileName: expectedFileName,
    };
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error downloading quote PDF:', error);
    throw error;
  }
});

/**
 * Client-portal location summary used for rendering location-grouped
 * quote/invoice detail pages. Returns only the locations referenced by the
 * given quote, scoped to the authenticated client user's own client_id.
 */
export interface ClientPortalLocationSummary {
  location_id: string;
  location_name?: string | null;
  address_line1?: string | null;
  address_line2?: string | null;
  address_line3?: string | null;
  city?: string | null;
  state_province?: string | null;
  postal_code?: string | null;
  country_code?: string | null;
  country_name?: string | null;
  region_code?: string | null;
}

export const getLocationsForClientQuote = withAuth(async (
  user,
  { tenant },
  quoteId: string,
): Promise<ClientBillingActionResult<ClientPortalLocationSummary[]>> => {
  const knex = await getConnection(tenant);

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    // Authorizes + confirms the quote belongs to this portal user's client.
    const quote = await getAuthorizedClientQuote(trx, user, tenant, quoteId);
    if (isClientBillingActionError(quote)) {
      return quote;
    }
    const snapshot = await loadClientQuoteSnapshot(trx, tenant, quote);
    if (snapshot?.kind === 'snapshot') {
      return projectClientQuoteSnapshotLocations(snapshot.content.view.locations);
    }
    if (!quote.client_id) return [];

    return tenantDb(trx, tenant).table('client_locations')
      .select<ClientPortalLocationSummary[]>(
        'location_id',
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
      .where({ client_id: quote.client_id, is_active: true })
      .orderBy('is_default', 'desc')
      .orderBy('location_name', 'asc');
  });
});

export interface ClientExternalCreditNotice {
  hasExternalCredit: boolean;
  note: string | null;
}

/**
 * Whether the signed-in client holds a credit balance in the MSP's accounting
 * system. Alga has no record of external credits, so between an invoice
 * finalizing and the bookkeeper applying the credit, the customer would
 * otherwise look unpaid in the portal. The MSP sets this flag per client.
 */
export const getClientExternalCreditNotice = withAuth(async (
  user,
  { tenant }
): Promise<ClientExternalCreditNotice> => {
  const knex = await getConnection(tenant);

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const clientId = await getClientIdFromUser(trx, user, tenant);
    if (!clientId) {
      throw new Error('Unauthorized');
    }

    const row = await trx('client_billing_settings')
      .where({ tenant, client_id: clientId })
      .select('has_external_credit', 'external_credit_note')
      .first();

    return {
      hasExternalCredit: Boolean(row?.has_external_credit),
      note: row?.external_credit_note ?? null
    };
  });
});

export interface ClientPortalHourBlock {
  block_id: string;
  service_name: string;
  total_minutes: number;
  remaining_minutes: number;
  hours_remaining: number;
  hours_total: number;
  expiration_date: string | null;
  status: string;
  currency_code: string | null;
  /** The block's hourly rate in minor units of `currency_code`; null when it carries none. */
  hourly_rate: number | null;
  /**
   * Value of the remaining hours in minor units of `currency_code` (remaining hours x the
   * block's hourly rate), rounded once here so the portal only formats it. 0 when the block
   * carries no rate.
   */
  remaining_value: number;
  /** First day the block can be drawn (cadence blocks); null when it has no lower bound. */
  valid_from: string | null;
  /** Owning contract's name for contract-issued (Prepaid Block) blocks; null for ad-hoc blocks. */
  contract_name: string | null;
  expiring_soon_days: number | null;
}

export interface ClientPortalHourBlockBurnEntry {
  allocation_id: string;
  minutes: number;
  hours: number;
  entry_date: string | null;
  work_item_title: string | null;
  /** Owning contract's name when the drawn block is contract-issued; null otherwise. */
  contract_name: string | null;
}

/**
 * The signed-in client's active hour blocks (non-zero balance, including those
 * expiring soon), oldest purchase first. Contract-issued blocks carry the owning
 * contract's name; pending blocks (draft invoice) are never shown. Rows
 * are scoped to the portal user's client and gated by the client billing read
 * permission. No cross-client or MSP-internal fields leak through.
 */
export const getClientHourBlocks = withAuth(async (user, { tenant }): Promise<ClientBillingActionResult<ClientPortalHourBlock[]>> => {
  const knex = await getConnection(tenant);

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const clientId = await getClientIdFromUser(trx, user, tenant);
      if (!clientId) {
        return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
      }

      const hasAccess = await hasBillingPermission(trx, user, tenant);
      if (!hasAccess || (await getPermittedBillingProfileIds(trx, tenant, user, clientId)) !== null) {
        return permissionError('Unauthorized to access billing data', 'client-portal:errors.access.billingData');
      }

      // "Today" for the expiring-soon badge is the TENANT's calendar date (same
      // invariant as auto-expiration / the burn engine): the badge must be
      // worker-independent, so a UTC server cannot shift a Berlin tenant's
      // "expires in N days". The report and bucket card share this resolution.
      const today = (await resolveTenantToday(trx, tenant)).toString();
      const rows = await queryClientHourBlockBalances(trx, tenant, clientId, today);

      return rows.map((row: Record<string, unknown>) => {
        const remaining = Number(row.remaining_minutes ?? 0);
        const total = Number(row.total_minutes ?? 0);
        let expiringSoonDays: number | null = null;
        // Normalize the pg DATE column to a plain YYYY-MM-DD string (node-postgres
        // materializes DATE as a local-midnight Date, so String() would emit a
        // locale/timezone-dependent blob). The same value also drives the badge.
        let expirationDate: string | null = null;
        if (row.expiration_date) {
          const expDate = toCalendarDateString(row.expiration_date as string | Date | null);
          if (expDate) {
            expirationDate = expDate;
            const days = calendarDayDifference(today, expDate);
            if (days <= 7 && days >= 0) {
              expiringSoonDays = days;
            }
          }
        }
        return {
          block_id: String(row.block_id),
          service_name: (row.service_name as string) ?? '',
          total_minutes: total,
          remaining_minutes: remaining,
          hours_remaining: Math.round((remaining / 60) * 10) / 10,
          hours_total: Math.round((total / 60) * 10) / 10,
          expiration_date: expirationDate,
          status: String(row.status),
          currency_code: (row.currency_code as string) ?? null,
          hourly_rate: row.hourly_rate == null ? null : Number(row.hourly_rate),
          remaining_value: computeRemainingBlockValueMinor({
            remaining_minutes: remaining,
            hourly_rate: row.hourly_rate as number | string | null,
          }),
          valid_from: toCalendarDateString(row.valid_from as string | Date | null),
          contract_name: (row.contract_name as string | null) ?? null,
          expiring_soon_days: expiringSoonDays,
        };
      });
    });
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching client hour blocks:', error);
    throw error;
  }
});

/**
 * Recent hour-block burn history for the signed-in client (newest first,
 * limit 20). Scoped and permission-gated like getClientHourBlocks.
 */
export const getClientHourBlockBurnHistory = withAuth(async (user, { tenant }): Promise<ClientBillingActionResult<ClientPortalHourBlockBurnEntry[]>> => {
  const knex = await getConnection(tenant);

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const clientId = await getClientIdFromUser(trx, user, tenant);
      if (!clientId) {
        return permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
      }

      const hasAccess = await hasBillingPermission(trx, user, tenant);
      if (!hasAccess || (await getPermittedBillingProfileIds(trx, tenant, user, clientId)) !== null) {
        return permissionError('Unauthorized to access billing data', 'client-portal:errors.access.billingData');
      }

      const db = tenantDb(trx, tenant);
      const query = db.table('hour_block_time_allocations as hba');
      db.tenantJoin(query, 'hour_blocks as hb', 'hba.block_id', 'hb.block_id');
      db.tenantJoin(query, 'time_entries as te', 'hba.time_entry_id', 'te.entry_id', { type: 'left' });
      db.tenantJoin(query, 'tickets as tk', 'te.work_item_id', 'tk.ticket_id', { type: 'left' });
      db.tenantJoin(query, 'project_tasks as pt', 'te.work_item_id', 'pt.task_id', { type: 'left' });
      // Burn history belongs to the owner on the entry's work date, even after renewal.
      query.leftJoin('contract_lines as cl', function () {
        this.on('cl.tenant', '=', 'hb.tenant')
          .andOn('cl.contract_line_id', '=', blockOwnerAtDate(trx, tenant, trx.raw('te.work_date::text'), 'contract_line_id'));
      });
      db.tenantJoin(query, 'contracts as ct', 'cl.contract_id', 'ct.contract_id', { type: 'left' });
      const rows = await query
        .where({ 'hb.client_id': clientId })
        // Pending blocks (draft invoice) hold allocations that clients must not see yet.
        .whereNot({ 'hb.status': 'pending' })
        .select(
          'ct.contract_name',
          'hba.allocation_id',
          'hba.minutes',
          'hba.created_at',
          'te.work_date',
          'tk.title as ticket_title',
          'pt.task_name as task_title',
        )
        .orderBy('hba.created_at', 'desc')
        .limit(20);

      return rows.map((row: Record<string, unknown>) => ({
        allocation_id: String(row.allocation_id),
        minutes: Number(row.minutes ?? 0),
        hours: Math.round((Number(row.minutes ?? 0) / 60) * 10) / 10,
        entry_date: toCalendarDateString(row.work_date as string | Date | null),
        work_item_title: (row.ticket_title as string) ?? (row.task_title as string) ?? null,
        contract_name: (row.contract_name as string | null) ?? null,
      }));
    });
  } catch (error) {
    const expected = billingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching client hour block burn history:', error);
    throw error;
  }
});
