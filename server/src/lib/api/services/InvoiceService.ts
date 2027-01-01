/**
 * Invoice API Service
 * Comprehensive service layer for all invoice-related operations
 * Integrates with existing invoice server actions and database operations
 */

import { markInvoiceTaxPending } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import { remarkProviderInvoiceTax } from '@alga-psa/billing/lib/tax-provider/remarkInvoiceTax';
import { calculateTaxAfterCommit, rereadAfterTaxAttempt } from '@alga-psa/billing/lib/tax-provider/calculateAfterCommit';
import { resolveTaxProviderStamp } from '@alga-psa/shared/billingClients/taxProvider/resolveEffectiveTaxProvider';
import { Knex } from 'knex';
import { claimDelivery, finishDelivery, readDelivery, type DeliveryFinishState } from '@shared/lib/deliveryLedger';
import {
  INVOICE_EMAIL_LEDGER, InvoiceDeliveryIncompleteError, invoiceEmailOperation, type InvoiceEmailDeliveryRow,
} from './invoiceEmailDelivery';
import { Temporal } from '@js-temporal/polyfill';
import { v4 as uuidv4 } from 'uuid';
import { BaseService, ServiceContext, ListOptions, ListResult, tenantDb } from '@alga-psa/db';
import { resolveTenantToday, withTransaction, listInvoiceAuditHistory, writeAccountingAudit, type InvoiceHistoryEntry } from '@alga-psa/db';
import { formatLocationAddress } from '@alga-psa/core';
import { DEFAULT_UNIT_CODE, resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';
import { createTenantKnex } from '../../db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { isMspPrincipalUserType } from '@alga-psa/types';
import { describeStatusChangeBlock } from '../../invoices/invoiceStatusPolicy';
import { auditLog } from '../../logging/auditLog';
import { publishEvent, publishUnregisteredEventType, publishWorkflowEvent } from '../../eventBus/publishers';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, NotImplementedError, UnprocessableEntityError, ValidationError } from '../middleware/apiMiddleware';
import {
  buildInvoiceDueDateChangedPayload,
  buildInvoiceOverduePayload,
  buildInvoiceSentPayload,
  buildInvoiceStatusChangedPayload,
  buildInvoiceFinalizedPayload,
  buildInvoiceWrittenOffPayload,
  summarizeInvoiceRecurringProvenance,
  inferInvoiceDeliveryMethod,
  toIsoDateString,
} from './invoiceWorkflowEvents';
import { buildPaymentAppliedPayload, buildPaymentRecordedPayload, buildPaymentRefundedPayload } from './paymentWorkflowEvents';

// Import existing service functions
import {
  generateInvoiceForSelectionInput,
  generateInvoiceForSelectionInputs,
  generateInvoiceNumber,
  previewGroupedInvoicesForSelectionInputs,
  previewInvoiceForSelectionInput,
} from '@alga-psa/billing/actions/invoiceGeneration';
import { getAvailableRecurringDueWork } from '@alga-psa/billing/actions/billingAndTax';
import {
  NO_ACTIVE_CONTRACT_LINES_MESSAGE_KEY,
  NOTHING_TO_BILL_MESSAGE_KEY,
  RECURRING_PERIODS_NOT_MATERIALIZED_MESSAGE_KEY,
} from '@alga-psa/billing/actions/invoiceGeneration.constants';
import { hasAlgaPayPendingPayment } from '@alga-psa/billing/services/algapay/hostedLinkResolver';
import { resolveInvoiceDeliveryPlan } from '@alga-psa/billing/services/algapay/invoiceDeliveryService';
import { BillingEngine } from '@alga-psa/billing/services';
import { isAlgaPayFlagEnabled } from '@alga-psa/billing/services/algapay/hostedLinkResolver';
import { isAlgaPaySettlementEligibleInvoice } from '@alga-psa/billing/services/algapay/publishPolicy';
import { applyCreditToInvoiceInternal } from '@alga-psa/billing/actions/creditActions';
import { changeInvoiceTaxSourceInternal } from '@alga-psa/billing/actions/taxSourceActions';
import { assertInvoiceNotExported, findInvoiceVoidStateRefusal } from '@alga-psa/billing/services/accountingSync/invoiceExportGuards';
import { findLocalVoidBlocker, voidInvoiceLocally } from '@alga-psa/billing/lib/invoiceVoidCore';
import {
  assertNotLinkedRefundNote,
  findLinkedInvoiceRecords,
  findLinkedRefundNoteRefusal,
  LINKED_REFUND_MESSAGE,
} from '@alga-psa/billing/lib/algapayLinkedRecords';
import {
  guardAlgaPayDelegatedInvoiceMutationInTx,
  isAlgaPayDelegationBlockedError,
  isAlgaPayDelegationGuardBlocked,
} from '@alga-psa/billing/services/algapay/delegationMutationGuard';
import { computeBalanceDue, deriveInvoiceStatus } from '@alga-psa/billing/lib/balanceDue';
import { hasConnectedQboRealm } from '@alga-psa/billing/services/accountingSync/accountingSyncSettings';
import { enqueueInvoiceVoid } from '@alga-psa/billing/services/accountingSync/syncProducers';
import { signalAutopayInvoiceSettled } from '@alga-psa/billing/services/autopayBridge';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { parseRecurringServicePeriodScheduleKey } from '@alga-psa/shared/billingClients/recurringServicePeriodKeys';
import { subjectFromServiceContext } from './serviceContextSubject';
import type { IRecurringDueWorkRow, InvoiceViewModel, TaxSource } from '@alga-psa/types';
import { settlePrepaidReplenishmentInvoice } from '@alga-psa/billing/services/prepaidReplenishmentSettlement';
import {
  deleteInvoiceWithKnex,
  finalizeInvoiceWithKnex,
} from '@alga-psa/billing/actions/invoiceModification';
import { ExpectedInvoiceActionError, InvoiceNotDraftError, InvoiceHasPaymentsError } from '@alga-psa/billing/lib/invoiceDeletionErrors';
import { TaxService } from '@alga-psa/billing/services/taxService';
import { NumberingService } from '@shared/services/numberingService';
import { PDFGenerationService, createPDFGenerationService } from '@alga-psa/billing/services';
import { notifyInvoiceTerminalStatus } from '@alga-psa/billing/services';
import { StorageService } from '@alga-psa/storage/StorageService';
import { InvalidPaymentTermError } from '@alga-psa/shared/billingClients/paymentTermValidation';
import { invoiceTermSnapshot } from '@alga-psa/shared/billingClients/invoiceTermSnapshot';
import { resolveInvoiceDates } from '@alga-psa/billing/lib/billing/invoiceDueDate';
import InvoiceModel from '@alga-psa/billing/models/invoice';

// Import schemas and interfaces
import {
  CreateInvoice,
  UpdateInvoice,
  ManualInvoiceRequest,
  GenerateInvoice,
  FinalizeInvoice,
  SendInvoice,
  ApplyCredit,
  InvoicePayment,
  InvoiceRefund,
  InvoiceFilter,
  BulkInvoiceStatusUpdate,
  BulkInvoiceSend,
  BulkInvoiceDelete,
  BulkInvoiceCredit,
  TaxCalculationRequest,
  TaxCalculationResponse,
  RecurringInvoiceTemplate,
  CreateRecurringInvoiceTemplate,
  UpdateRecurringInvoiceTemplate,
  InvoicePreviewRequest,
  BillablePeriod,
  BillablePeriodGap,
  BillablePeriodsQuery,
} from '../schemas/invoiceSchemas';
import { INVOICE_UPDATE_FIELDS, LIFECYCLE_OWNED_FIELDS } from '../schemas/invoiceUpdateFields';
import { checkInvoicePayload } from '../schemas/invoiceFieldPolicy';

import {
  IInvoice,
  IInvoiceCharge,
  InvoiceStatus,
  DiscountType,
  PreviewInvoiceResponse
} from '../../../interfaces/invoice.interfaces';

import { IBillingResult, IBillingCharge, IClientContractLineCycle } from '../../../interfaces/billing.interfaces';
import { IClient } from '../../../interfaces/client.interfaces';
import { ISO8601String } from '../../../types/types.d';
import {
  getClientDetails,
  persistManualInvoiceCharges,
  calculateAndDistributeTax,
  updateInvoiceTotalsAndRecordTransaction,
  recomputeInvoiceHeaderTotals
} from '@alga-psa/billing/services/invoiceService';
import { isTaxConfigurationError } from '@alga-psa/billing/errors/manualInvoiceErrors';
import { getClientDefaultTaxRegionCode } from '@alga-psa/shared/billingClients';
import { applyDraftBillingProfileChange } from '@alga-psa/billing/lib/billing/applyDraftBillingProfileChange';
import {
  MissingManualInvoiceCurrencyError,
  resolveManualInvoiceCurrency,
} from '@alga-psa/billing/lib/billing/resolveManualInvoiceCurrency';
import { getClientDefaultBillingProfileId } from '@alga-psa/billing/lib/billing/billingProfileLookup';

type DeferredEvent = () => Promise<void>;

async function publishDeferredEvents(events: DeferredEvent[]): Promise<void> {
  for (const publish of events) {
    await publish();
  }
}

// Contract lines of several profiles are refused by message, time and usage outside a contract by key.
const MIXED_PROFILE_SELECTION_KEY = 'msp/invoicing:manualInvoices.errors.BILLING_PROFILE_MISMATCH';
const MIXED_PROFILE_SELECTION_MESSAGE = 'A recurring invoice selection cannot combine lines';

function throwRecurringInvoiceApiError(error: unknown): never {
  if (!(error instanceof Error)) {
    throw error;
  }

  const message = error.message;

  if (message === 'Permission denied: invoice create or generate required') {
    throw new ForbiddenError(message);
  }

  if (message === 'Invoice already exists for this recurring execution window') {
    throw new ConflictError(message, {
      code: (error as { code?: unknown }).code,
      executionIdentityKey: (error as { executionIdentityKey?: unknown }).executionIdentityKey,
      invoiceId: (error as { invoiceId?: unknown }).invoiceId,
    });
  }

  if (
    message === 'Nothing to bill' ||
    message === 'No active contract lines found for this client in the selected billing period.' ||
    message.startsWith('Recurring service periods were not materialized') ||
    message.startsWith('Cannot generate invoice: No billing email address for ') ||
    message.startsWith('Blocked until approval: ') ||
    /^Service ".+" has an undefined rate$/.test(message) ||
    /^Client '.+' does not have a default tax region configured\. Please set one before generating invoices\.$/.test(message) ||
    message === 'Purchase Order is required for this contract but has not been provided. Please add a PO number to the contract before generating invoices.'
  ) {
    throw new ConflictError(message);
  }

  // The selection was valid when it was listed; its periods changed since.
  if (message.startsWith('The selected client-cadence period does not resolve to an eligible persisted')) {
    throw new ConflictError(message);
  }

  if (
    message.startsWith(MIXED_PROFILE_SELECTION_MESSAGE) ||
    message === 'A recurring selection contains inconsistent client identifiers.' ||
    message === 'Recurring selector input execution window kind is not supported.' ||
    message === 'Recurring selector input is missing client-cadence assignment identity (schedule key).' ||
    message === 'Recurring selector input is missing contract-cadence assignment identity (contract line).' ||
    message === 'No recurring execution windows selected' ||
    message === 'Grouped recurring selection inputs must share the same client and invoice window.' ||
    message === 'Invalid billing cycle dates'
  ) {
    throw new ValidationError(message);
  }

  if (/^Billing cycle .+ not found for client .+$/.test(message)) {
    throw new NotFoundError('Billing cycle not found');
  }

  if (/^Billing cycle .+ has invalid dates/.test(message)) {
    throw new ValidationError('Billing cycle has invalid dates');
  }

  if (/^Client .+ not found in tenant .+$/.test(message)) {
    throw new NotFoundError('Client not found');
  }

  if (/^Billing Error: Client .+ has active contracts in multiple currencies \(.+\)\. Mixed currency billing is not supported\.$/.test(message)) {
    throw new ConflictError('This client has active contracts in multiple currencies. Mixed currency billing is not supported.');
  }

  throw error;
}

// Expected engine refusals the generation action returns keyed, with operator-facing
// wording; recognized by key so the API answers 409 however the sentence reads.
const RECURRING_CONFLICT_MESSAGE_KEYS: ReadonlySet<string> = new Set([
  RECURRING_PERIODS_NOT_MATERIALIZED_MESSAGE_KEY,
  NO_ACTIVE_CONTRACT_LINES_MESSAGE_KEY,
  NOTHING_TO_BILL_MESSAGE_KEY,
  'msp/invoicing:manualInvoices.errors.BILLING_PROFILE_NOT_FOUND',
]);

type ReturnedActionError =
  | { readonly actionError: string; readonly messageKey?: string }
  | { readonly permissionError: string };

function isReturnedActionError(value: unknown): value is ReturnedActionError {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (
        typeof (value as { actionError?: unknown }).actionError === 'string' ||
        typeof (value as { permissionError?: unknown }).permissionError === 'string'
      ),
  );
}

function throwReturnedActionError(error: ReturnedActionError): never {
  if ('actionError' in error && error.messageKey === MIXED_PROFILE_SELECTION_KEY) {
    throw new ValidationError(error.actionError);
  }
  if ('actionError' in error && error.messageKey && RECURRING_CONFLICT_MESSAGE_KEYS.has(error.messageKey)) {
    throw new ConflictError(error.actionError);
  }
  throwRecurringInvoiceApiError(new Error('permissionError' in error ? error.permissionError : error.actionError));
}

export interface InvoiceServiceContext extends ServiceContext {
  permissions?: string[];
}

export interface InvoiceListOptions extends ListOptions {
  include_items?: boolean;
  include_client?: boolean;
  include_billing_cycle?: boolean;
  include_transactions?: boolean;
}

export interface InvoiceAnalytics {
  totalInvoices: number;
  totalAmount: number;
  averageAmount: number;
  statusBreakdown: Record<InvoiceStatus, number>;
  monthlyTrends: Array<{
    month: string;
    count: number;
    amount: number;
  }>;
  topClients: Array<{
    client_id: string;
    client_name: string;
    total_amount: number;
    invoice_count: number;
  }>;
  overdueMetrics: {
    count: number;
    amount: number;
    averageDaysOverdue: number;
  };
}

export interface InvoicePDFResult {
  buffer: Buffer;
  filename: string;
  contentType: 'application/pdf';
}

export interface InvoiceHATEOASLinks {
  self: string;
  items?: string;
  client?: string;
  billing_cycle?: string;
  transactions?: string;
  pdf?: string;
  finalize?: string;
  send?: string;
  approve?: string;
  reject?: string;
  duplicate?: string;
  credit?: string;
  payment?: string;
}

const TAX_SOURCES: ReadonlySet<string> = new Set<TaxSource>(['internal', 'external', 'pending_external']);
// The update schema already validates tax_source; this narrows the inferred
// request type to TaxSource for the shared tax-source change.
const isTaxSource = (value: unknown): value is TaxSource =>
  typeof value === 'string' && TAX_SOURCES.has(value);

// Single, connection-based denial for every remote-affecting void refused for an
// actor without accounting_integrations:remote_mutate. Same text as the user-facing
// void action (voidInvoiceActions) so the denial is identical on both surfaces.
// LEVERAGE: pattern void-remote-mutate-denial — duplicated from voidInvoiceActions ('use server' files cannot export constants)
const VOID_REMOTE_MUTATE_DENIAL = 'Permission denied: voiding invoices while the accounting integration is connected requires the accounting remote-mutate permission.';

/** Tax configuration the caller can fix is a 422 with its reason, not a 500. */
async function withTaxConfigurationAs422<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!isTaxConfigurationError(error)) throw error;
    throw new UnprocessableEntityError(error.message, { code: error.code, ...error.params });
  }
}

export class InvoiceService extends BaseService<IInvoice> {
  private taxService: TaxService;
  private billingEngine: BillingEngine;
  private storageService: StorageService;

  constructor() {
    super({
      tableName: 'invoices',
      primaryKey: 'invoice_id',
      tenantColumn: 'tenant',
      auditFields: {
        createdBy: 'created_by',
        updatedBy: 'updated_by',
        createdAt: 'created_at',
        updatedAt: 'updated_at'
      },
      searchableFields: ['invoice_number'],
      defaultSort: 'created_at',
      defaultOrder: 'desc'
    });
    
    this.taxService = new TaxService();
    this.billingEngine = new BillingEngine();
    this.storageService = new StorageService();
  }

  /**
   * Range keys the invoice list accepts: the common created_ and updated_ keys
   * plus the invoice due/finalized date windows. Any other `_from`/`_to` key is
   * rejected by `applyRangeFilters` rather than silently dropped.
   */
  protected rangeFilterColumns(): Record<string, string> {
    return {
      ...super.rangeFilterColumns(),
      created_from: 'invoices.created_at',
      created_to: 'invoices.created_at',
      updated_from: 'invoices.updated_at',
      updated_to: 'invoices.updated_at',
      invoice_date_from: 'invoices.invoice_date',
      invoice_date_to: 'invoices.invoice_date',
      due_date_from: 'invoices.due_date',
      due_date_to: 'invoices.due_date',
      finalized_date_from: 'invoices.finalized_at',
      finalized_date_to: 'invoices.finalized_at',
    };
  }

  // Helper to get PDF service for specific tenant
  private getPdfService(tenant: string): PDFGenerationService {
    return createPDFGenerationService(tenant);
  }

  private async getInvoiceAmountDue(trx: Knex.Transaction, params: { invoiceId: string; totalAmount: number; creditApplied: number; tenantId: string }) {
    const payments = await tenantDb(trx, params.tenantId).table('invoice_payments')
      .where({ invoice_id: params.invoiceId })
      .sum('amount as total_paid');

    const totalPayments = Number((payments as Array<{ total_paid: string }>)[0]?.total_paid || 0);
    const amountDue = params.totalAmount - (params.creditApplied + totalPayments);
    return Math.max(0, amountDue);
  }

  private async getInvoiceRecurringProvenance(trx: Knex.Transaction, tenant: string, invoiceId: string) {
    const charges = await InvoiceModel.getInvoiceCharges(trx, tenant, invoiceId);
    return summarizeInvoiceRecurringProvenance(charges);
  }

  private async assertClientInTenant(trx: Knex.Transaction, tenant: string, clientId: unknown): Promise<void> {
    const client = typeof clientId === 'string' && clientId
      ? await tenantDb(trx, tenant).table('clients').where({ client_id: clientId }).first('client_id')
      : undefined;
    if (!client) {
      throw new ValidationError('The selected client is not available', {
        code: 'CLIENT_NOT_FOUND',
        clientId,
      });
    }
  }

  private async assertBillingProfileBelongsToClient(
    trx: Knex.Transaction,
    tenant: string,
    clientId: string,
    billingProfileId: string,
  ): Promise<void> {
    const profile = await tenantDb(trx, tenant).table('client_billing_profiles')
      .where({ billing_profile_id: billingProfileId })
      .first('client_id', 'is_active');
    if (!profile || profile.client_id !== clientId || profile.is_active === false) {
      throw new ValidationError('The selected billing profile is not available for this client', {
        code: 'BILLING_PROFILE_NOT_FOUND',
        billingProfileId,
      });
    }
  }

  /**
   * Recurring-period summary per invoice, read in its own standalone statement.
   *
   * HARD RULE: no statement on the REST invoice read path may reference
   * recurring_service_periods together with `invoices` (or any other
   * distributed table). rsp is not distributed, so any such statement makes the
   * Citus coordinator open a connection back to itself, which is refused when
   * connection slots are exhausted. The summary is therefore merged in JS.
   *
   * Invoices without rsp rows get null for all six recurring_* fields.
   */
  private async mergeRecurringSummary<T extends { invoice_id?: string }>(
    trx: Knex.Transaction,
    context: ServiceContext,
    rows: T[]
  ): Promise<T[]> {
    const ids = Array.from(new Set(rows.map((row) => row.invoice_id).filter((id): id is string => !!id)));
    const summaries = new Map<string, any>();

    if (ids.length > 0) {
      const summaryRows = await tenantDb(trx, context.tenant).table('recurring_service_periods as rsp')
        .whereNotNull('rsp.invoice_id')
        .whereIn('rsp.invoice_id', ids)
        .select('rsp.tenant')
        .select('rsp.invoice_id')
        .min('rsp.service_period_start as recurring_service_period_start')
        .max('rsp.service_period_end as recurring_service_period_end')
        .min('rsp.invoice_window_start as recurring_invoice_window_start')
        .max('rsp.invoice_window_end as recurring_invoice_window_end')
        .max('rsp.cadence_owner as recurring_cadence_owner')
        .groupBy('rsp.tenant', 'rsp.invoice_id');
      for (const row of summaryRows as any[]) {
        summaries.set(row.invoice_id, row);
      }
    }

    return rows.map((row) => {
      const summary = row.invoice_id ? summaries.get(row.invoice_id) : undefined;
      const owner = summary?.recurring_cadence_owner;
      return {
        ...row,
        recurring_service_period_start: summary?.recurring_service_period_start ?? null,
        recurring_service_period_end: summary?.recurring_service_period_end ?? null,
        recurring_invoice_window_start: summary?.recurring_invoice_window_start ?? null,
        recurring_invoice_window_end: summary?.recurring_invoice_window_end ?? null,
        recurring_execution_window_kind:
          owner === 'contract' ? 'contract_cadence_window' : owner === 'client' ? 'client_cadence_window' : null,
        recurring_cadence_source:
          owner === 'contract' ? 'contract_anniversary' : owner === 'client' ? 'client_schedule' : null,
      };
    });
  }

  /**
   * Resolves the execution_window_kind / cadence_source filters to invoice ids
   * with a standalone rsp query (same semantics as before: filter on the
   * aggregated max(cadence_owner) per invoice). Returns null when no recognised
   * cadence filter is present (no-op), otherwise the matching invoice ids
   * (possibly empty).
   */
  private async resolveCadenceFilterInvoiceIds(
    trx: Knex.Transaction,
    context: ServiceContext,
    filters?: InvoiceFilter
  ): Promise<string[] | null> {
    if (!filters) return null;
    const f = filters as Record<string, unknown>;
    const owners: string[] = [];

    if (f.execution_window_kind === 'contract_cadence_window') owners.push('contract');
    else if (f.execution_window_kind === 'client_cadence_window') owners.push('client');
    if (f.cadence_source === 'contract_anniversary') owners.push('contract');
    else if (f.cadence_source === 'client_schedule') owners.push('client');

    if (owners.length === 0) return null;
    // Both filters set to different owners can never match (previously two ANDed predicates).
    if (new Set(owners).size > 1) return [];

    const rows = await tenantDb(trx, context.tenant).table('recurring_service_periods as rsp')
      .whereNotNull('rsp.invoice_id')
      .select('rsp.invoice_id')
      .groupBy('rsp.tenant', 'rsp.invoice_id')
      .havingRaw('max(rsp.cadence_owner) = ?', [owners[0]]);
    return (rows as any[]).map((row) => row.invoice_id);
  }

  /**
   * Net recorded payments per invoice, in cents. Same definition as
   * recordExternalPayment's sumPayments: every invoice_payments row counts
   * (reversals are stored as negative rows), no status filter. Grouped by
   * tenant so the join in buildBaseQuery is co-located on the distribution key.
   */
  private buildInvoicePaymentsSummaryQuery(trx: Knex.Transaction, context: ServiceContext) {
    return tenantDb(trx, context.tenant).table('invoice_payments as ip')
      .select('ip.tenant')
      .select('ip.invoice_id')
      .sum({ total_paid: 'ip.amount' })
      .groupBy('ip.tenant', 'ip.invoice_id')
      .as('invoice_payments_summary');
  }

  // ============================================================================
  // CRUD Operations
  // ============================================================================

  /**
   * List invoices with advanced filtering and pagination
   */
  async list(
    options: ListOptions,
    context: ServiceContext,
    filters?: InvoiceFilter
  ): Promise<ListResult<IInvoice & { _links?: any }>> {
    await this.validatePermissions(context, 'invoice', 'read');

    const { knex } = await this.getKnex();
    
    return withTransaction(knex, async (trx) => {
      const db = tenantDb(trx, context.tenant);
      const cadenceInvoiceIds = await this.resolveCadenceFilterInvoiceIds(trx, context, filters);
      if (cadenceInvoiceIds !== null && cadenceInvoiceIds.length === 0) {
        return { data: [], total: 0 };
      }

      let query = this.buildBaseQuery(trx, context);

      // Apply filters
      if (filters) {
        query = this.applyInvoiceFilters(query, filters, cadenceInvoiceIds);
      }

      // Add joins based on include options
      if ((options as any).include_client) {
        query = this.joinClientBillingAddress(trx, context, query);
      }

      if ((options as any).include_billing_cycle) {
        query = db.tenantJoin(
          query,
          'client_billing_cycles',
          'invoices.billing_cycle_id',
          'client_billing_cycles.billing_cycle_id',
          { type: 'left' }
        )
          .select(
            'client_billing_cycles.period_start_date as period_start',
            'client_billing_cycles.period_end_date as period_end',
          );
      }

      if ((options as any).include_tax_details) {
        query = db.tenantJoin(
          query,
          'tax_rates',
          'invoices.tax_rate_id',
          'tax_rates.tax_rate_id',
          { type: 'left' }
        )
          .select('tax_rates.rate_percentage', 'tax_rates.tax_name');
      }

      // Apply pagination, sorting, and execute
      const { page = 1, limit = 25, sort, order } = options;
      const offset = (page - 1) * limit;
      
      const sortField = sort || this.defaultSort;
      const sortOrder = order || this.defaultOrder;
      
      query.orderBy(`invoices.${sortField}`, sortOrder);
      query.limit(limit).offset(offset);

      // Count uses the same base query and the same resolved cadence ids as the data query.
      const countQuery = this.buildBaseQuery(trx, context)
        .clearSelect()
        .clearOrder();

      if (filters) {
        this.applyInvoiceFilters(countQuery, filters, cadenceInvoiceIds);
      }

      const [pageRows, [{ count }]] = await Promise.all([
        query,
        countQuery.countDistinct('invoices.invoice_id as count')
      ]);

      // Recurring fields come from a separate tenant query (never joined with invoices).
      const data = await this.mergeRecurringSummary(trx, context, pageRows as any[]);

      // Add HATEOAS links
      const dataWithLinks = data.map((row: any) => {
        const invoice = (options as any).include_client
          ? this.withFormattedBillingAddress(row)
          : row;
        return {
          ...invoice,
          _links: this.generateInvoiceLinks(invoice)
        };
      });

      return {
        data: dataWithLinks,
        total: parseInt(count as string)
      };
    });
  }

  /**
   * Get invoice by ID with detailed information
   */
  async getById(id: string, context: ServiceContext, options?: any): Promise<IInvoice | null> {
    await this.validatePermissions(context, 'invoice', 'read');
    return this.loadInvoice(id, context, options);
  }

  /** Hydrate a response after the calling command has authorized and committed. */
  private async loadInvoice(id: string, context: ServiceContext, options?: any): Promise<IInvoice | null> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      const baseInvoice = await this.buildBaseQuery(trx, context)
        .where('invoices.invoice_id', id)
        .first();

      if (!baseInvoice) {
        return null;
      }

      const [invoice] = await this.mergeRecurringSummary(trx, context, [baseInvoice as any]);

      // Get related data based on options
      const includeItems = options?.include_items !== false;
      const includeTransactions = options?.include_transactions === true;
      const includeClient = options?.include_client !== false;

      const [lineItems, client, billingCycle, taxDetails, payments, credits] = await Promise.all([
        includeItems ? InvoiceModel.getInvoiceCharges(trx, context.tenant, id) : [],
        includeClient ? this.getInvoiceClient(invoice.client_id, trx, context) : null,
        invoice.billing_cycle_id ? this.getBillingCycle(invoice.billing_cycle_id, trx, context) : null,
        invoice.tax_rate_id ? this.getTaxDetails(invoice.tax_rate_id, trx, context) : null,
        includeTransactions ? this.getInvoicePayments(id, trx, context) : [],
        includeTransactions ? this.getInvoiceCredits(id, trx, context) : []
      ]);

      const result: any = {
        ...invoice,
        _links: this.generateInvoiceLinks(invoice)
      };

      if (includeItems) {
        result.line_items = lineItems;
        result.invoice_charges = lineItems; // Alias for controller compatibility
      }
      if (includeClient) {
        result.client = client;
      }
      if (billingCycle) {
        result.billing_cycle = billingCycle;
      }
      if (taxDetails) {
        result.tax_details = taxDetails;
      }
      if (includeTransactions) {
        result.payments = payments;
        result.credits = credits;
        result.transactions = [...payments, ...credits]; // Combined for transactions endpoint
      }

      return result;
    });
  }

  /**
   * Create a new invoice
   * Overloads for BaseService compatibility
   */
  async create(data: Partial<IInvoice>, context: ServiceContext): Promise<IInvoice>;
  async create(data: CreateInvoice, context: ServiceContext): Promise<IInvoice>;
  async create(data: any, context: ServiceContext): Promise<IInvoice> {
    return this.createDraft(data, context, {});
  }

  /**
   * Duplicate an invoice as a new manual draft. is_manual is provenance the server sets
   * here; it is not accepted from a create body.
   */
  async duplicate(invoiceId: string, context: ServiceContext): Promise<IInvoice> {
    await this.validatePermissions(context, 'invoice', 'create');
    const original: any = await this.getById(invoiceId, context, { include_items: true });
    if (!original) {
      throw new NotFoundError('Invoice not found');
    }
    return this.createDraft(
      {
        client_id: original.client_id,
        billing_profile_id: original.billing_profile_id ?? null,
        items: original.invoice_charges || [],
      },
      context,
      { is_manual: true },
    );
  }

  /** Body-validated draft creation; `provenance` is set by server-side operations only. */
  private async createDraft(
    data: any,
    context: ServiceContext,
    provenance: { is_manual?: boolean; is_prepayment?: boolean },
  ): Promise<IInvoice> {
    await this.validatePermissions(context, 'invoice', 'create');

    // A created invoice is always a draft. Lifecycle, credit and provenance are owned by
    // dedicated commands and header totals are derived from the charges, so the create
    // body cannot set them. Enforced here (not only in the controller) so every caller
    // of the service inherits the check.
    const { forbidden } = checkInvoicePayload('create', data);
    if (forbidden.length > 0) {
      const first = forbidden[0];
      throw new ValidationError(
        `Field '${first.key}' cannot be set when creating an invoice; ${
          first.command
            ? `use the dedicated invoice command (${first.command}) instead`
            : 'it is not settable on create'
        }`,
        forbidden.map((f) => ({
          path: [f.key],
          message: f.command
            ? `Field is managed by the ${f.command} invoice command`
            : 'Field is not settable on create',
        }))
      );
    }

    const { knex } = await this.getKnex();
    const deferredEvents: DeferredEvent[] = [];
    const taxProviderStamp = await resolveTaxProviderStamp(knex, context.tenant, data.client_id);
    
    const invoiceId = await withTransaction(knex, async (trx) => {
      // Generate invoice number
      const invoiceNumber = await generateInvoiceNumber(trx);

      // The invoice's client must belong to the caller's tenant. The row's tenant is forced
      // from the context, so a foreign client_id would otherwise be persisted against it.
      await this.assertClientInTenant(trx, context.tenant, data.client_id);

      // Terms follow the client's effective billing identity; explicit caller
      // values win.
      if (data.billing_profile_id) {
        await this.assertBillingProfileBelongsToClient(trx, context.tenant, data.client_id, data.billing_profile_id);
      }
      const { invoiceDate, dueDate, billingTerms } = await resolveInvoiceDates(trx, context.tenant, {
        invoiceDate: data.invoice_date,
        dueDate: data.due_date,
        clientId: data.client_id,
        billingProfileId: data.billing_profile_id,
        paymentTermId: data.payment_term_id,
      }).catch((error: unknown) => {
        if (error instanceof InvalidPaymentTermError) throw new ValidationError(error.message);
        throw error;
      });

      // Prepare invoice data
      const invoiceData = await this.filterAuditFields(trx, {
        invoice_id: uuidv4(),
        invoice_number: invoiceNumber,
        client_id: data.client_id,
        status: 'draft',
        finalized_at: null,
        invoice_date: invoiceDate,
        ...invoiceTermSnapshot(billingTerms!, data.due_date ? dueDate : undefined),
        payment_method: data.payment_method ?? billingTerms?.paymentMethod ?? null,
        billing_profile_id: data.billing_profile_id ?? billingTerms?.billingProfileId ?? null,
        // Header totals are engine-derived from the charges below; never caller-supplied.
        subtotal: 0,
        tax: 0,
        total_amount: 0,
        // `billing_period_start/end` stores the invoice window, not the service period.
        // This generic create endpoint trusts the caller; rename to `invoice_window_*` is pending.
        billing_period_start: data.billing_period_start,
        billing_period_end: data.billing_period_end,
        // Provenance never comes from the body (checkInvoicePayload refuses true above).
        is_manual: provenance.is_manual ?? false,
        is_prepayment: provenance.is_prepayment ?? false,
        credit_applied: 0,
        created_by: context.userId,
        updated_by: context.userId,
        tenant: context.tenant,
        created_at: new Date(),
        updated_at: new Date()
      }, 'invoices');

      // Insert invoice
      const [invoice] = await tenantDb(trx, context.tenant).table('invoices')
        .insert({ ...invoiceData, ...taxProviderStamp })
        .returning('*');

      // Create line items if provided
      if (data.items?.length) {
        // Only a caller-supplied profile makes the charges 'explicit'; a header
        // profile back-filled from billingTerms keeps them 'client_default'.
        await this.createInvoiceLineItems(invoice.invoice_id, data.items, trx, context, data.billing_profile_id ?? null);

        // Totals come from the charges through the billing engine (the same tax
        // distribution + header-totals derivation invoice generation and manual
        // invoices use). A client with no configured tax region simply gets no tax;
        // we do not fabricate a region.
        const client = await getClientDetails(trx, context.tenant, invoice.client_id);
        await withTaxConfigurationAs422(() =>
          calculateAndDistributeTax(trx, invoice.invoice_id, client, this.taxService, context.tenant));
        await recomputeInvoiceHeaderTotals(trx, invoice.invoice_id, context.tenant);
      } else if (taxProviderStamp.tax_provider) {
        // A provider invoice always has its document, even before it has lines.
        await markInvoiceTaxPending(trx, context.tenant, {
          invoiceId: invoice.invoice_id,
          provider: taxProviderStamp.tax_provider,
        });
      }

      // Audit log
      await auditLog(trx, {
        tenant: context.tenant,
        userId: context.userId,
        viaPrincipalUserId: context.viaPrincipalUserId ?? null,
        operation: 'CREATE',
        tableName: 'invoices',
        recordId: invoice.invoice_id,
        changedData: { invoice_id: invoice.invoice_id, invoice_number: invoiceNumber },
        details: { action: 'invoice.created' }
      });

      deferredEvents.push(() => publishEvent({
        eventType: 'INVOICE_CREATED',
        payload: {
          tenantId: context.tenant,
          invoiceId: invoice.invoice_id,
          clientId: invoice.client_id,
          userId: context.userId,
          timestamp: new Date().toISOString()
        }
      }));

      return invoice.invoice_id;
    });
    await calculateTaxAfterCommit(knex, context.tenant, invoiceId);

    await publishDeferredEvents(deferredEvents);

    // Hydrate the response after commit so the pooled read sees the command result.
    return this.loadInvoice(invoiceId, context) as Promise<IInvoice>;
  }

  /**
   * Update an existing invoice
   */
  async update(id: string, data: UpdateInvoice, context: ServiceContext): Promise<IInvoice> {
    await this.validatePermissions(context, 'invoice', 'update');

    // Defense in depth behind updateInvoiceSchema: status, identity and monetary
    // fields are owned by dedicated commands (finalize/send/recordPayment/void/...),
    // so a caller holding only invoice:update can never write them here.
    const allowedFields: readonly string[] = INVOICE_UPDATE_FIELDS;
    const lifecycleFields: readonly string[] = LIFECYCLE_OWNED_FIELDS;
    const submittedKeys = Object.keys(data ?? {}).filter(
      (key) => (data as Record<string, unknown>)[key] !== undefined
    );
    const lifecycleKey = submittedKeys.find((key) => lifecycleFields.includes(key));
    if (lifecycleKey) {
      throw new ValidationError(
        `Field '${lifecycleKey}' cannot be changed by updating an invoice; use the dedicated invoice command instead`,
        [{ path: [lifecycleKey], message: 'Field is managed by an invoice lifecycle command' }]
      );
    }
    const unknownKey = submittedKeys.find((key) => !allowedFields.includes(key));
    if (unknownKey) {
      throw new ValidationError(`Field '${unknownKey}' is not editable on an invoice`, [
        { path: [unknownKey], message: 'Unrecognized field' },
      ]);
    }

    const { knex } = await this.getKnex();
    const deferredEvents: DeferredEvent[] = [];

    await withTransaction(knex, async (trx) => {
      const existing = await tenantDb(trx, context.tenant).table('invoices')
        .where({ invoice_id: id })
        .forUpdate()
        .first();

      if (!existing) {
        throw new NotFoundError('Invoice not found');
      }

      // An invoice already exported (or being exported) to an accounting system
      // is frozen; same guard as the invoice editor, inside this transaction.
      if (submittedKeys.length > 0) {
        try {
          await assertInvoiceNotExported(trx, context.tenant, id, 'edit');
        } catch (error) {
          throw new ConflictError(error instanceof Error ? error.message : 'Invoice has been exported');
        }
      }

      if (data.due_date_overridden !== undefined && (data.due_date_overridden !== false || data.due_date !== undefined)) {
        throw new ValidationError('To restore calculated terms send due_date_overridden=false and omit due_date');
      }
      if ((existing.status !== 'draft' || existing.finalized_at) &&
          (data.payment_term_id !== undefined || data.due_date_overridden === false ||
            (existing.finalized_at && existing.status === 'draft' && (data.due_date !== undefined || data.invoice_date !== undefined)))) {
        throw new ConflictError('Payment terms and dates can only be changed on unfinalized draft invoices');
      }
      // Invoice and due dates are draft-only billing terms, as in the editor.
      for (const dateField of ['invoice_date', 'due_date'] as const) {
        const next = data[dateField];
        if (next !== undefined && existing.status !== 'draft') {
          const toDay = (value: unknown) =>
            value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? '').slice(0, 10);
          if (toDay(next) !== toDay(existing[dateField])) {
            throw new ConflictError(`${dateField} can only be changed on draft invoices`);
          }
        }
      }

      // Payment method is a draft-only term; an unchanged value (null and
      // undefined alike) is a harmless round-trip. Billing profile must belong
      // to the invoice's client and is locked once any payment is recorded.
      if (
        data.payment_method !== undefined
        && existing.status !== 'draft'
        && (data.payment_method ?? null) !== (existing.payment_method ?? null)
      ) {
        throw new ConflictError('Payment method can only be changed on draft invoices');
      }
      const billingProfileChanged = data.billing_profile_id !== undefined
        && data.billing_profile_id !== existing.billing_profile_id;
      if (billingProfileChanged && existing.status === 'draft' && existing.finalized_at) {
        throw new ConflictError('Billing profiles cannot be changed on finalized drafts');
      }
      if (data.billing_profile_id) {
        await this.assertBillingProfileBelongsToClient(
          trx,
          context.tenant,
          existing.client_id,
          data.billing_profile_id,
        );
      }
      if (billingProfileChanged) {
        const recordedPayment = await tenantDb(trx, context.tenant).table('invoice_payments')
          .where({ invoice_id: id })
          .first('invoice_id');
        if (recordedPayment) {
          throw new ConflictError('Billing profile cannot be changed once payments exist against the invoice');
        }
      }

      if (billingProfileChanged) {
        const linkedRefusal = await findLinkedRefundNoteRefusal(trx, context.tenant, id);
        if (linkedRefusal) {
          throw new ConflictError(linkedRefusal.message);
        }
      }

      // Item replacement rewrites invoice_charges, so it is only valid for drafts
      // that are not tied to recurring service periods. Check before any write.
      if (data.items) {
        if (existing.finalized_at) {
          throw new ConflictError('Items can only be replaced on draft invoices');
        }
        const hasRecurringLinkage = await tenantDb(trx, context.tenant).table('recurring_service_periods')
          .where({ invoice_id: id })
          .first('record_id');
        const chargeIds = await tenantDb(trx, context.tenant).table('invoice_charges')
          .where({ invoice_id: id })
          .pluck('item_id');
        const hasRecurringDetails = chargeIds.length > 0
          ? await tenantDb(trx, context.tenant).table('invoice_charge_details')
            .whereIn('item_id', chargeIds)
            .first('item_detail_id')
          : undefined;
        if (hasRecurringLinkage || hasRecurringDetails) {
          throw new ConflictError(
            'Items of recurring invoices cannot be replaced; delete the draft and regenerate it instead'
          );
        }
      }

      // A tax-source change has its own rules and side effects (draft tax
      // recalculation, finalized-invoice guard), so it never rides the header
      // update below.
      if (isTaxSource(data.tax_source) && data.tax_source !== existing.tax_source) {
        const newTaxSource = data.tax_source;
        const taxSourceChange = await withTaxConfigurationAs422(() =>
          changeInvoiceTaxSourceInternal(trx, context.tenant, id, newTaxSource));
        if (!taxSourceChange.success) {
          throw new ConflictError(taxSourceChange.error);
        }
      }

      // Single canonical AlgaPay delegation guard for finalized header edits.
      if (existing.status !== 'draft' && submittedKeys.length > 0) {
        const incompatibleHeaderChange =
          (data.billing_profile_id !== undefined &&
            data.billing_profile_id !== existing.billing_profile_id) ||
          (data.payment_method !== undefined &&
            (data.payment_method ?? null) !== (existing.payment_method ?? null));
        const paidRow = await tenantDb(trx, context.tenant)
          .table('invoice_payments')
          .where({ invoice_id: id })
          .sum('amount as total')
          .first();
        const headerGuard = await guardAlgaPayDelegatedInvoiceMutationInTx({
          trx,
          tenant: context.tenant,
          invoiceId: id,
          mutationKind: 'header_edit',
          targetStatus: (data as { status?: string | null }).status ?? null,
          totalAmount: Number(existing.total_amount ?? 0),
          creditApplied: Number(existing.credit_applied ?? 0),
          totalPaid: Number(paidRow?.total ?? 0),
          incompatibleHeaderChange,
          actorUserId: context.userId,
        });
        if (isAlgaPayDelegationGuardBlocked(headerGuard)) {
          throw new ConflictError(headerGuard.message);
        }
      }

      // Prepare update data. `items` and `tax_source` are handled separately.
      const { items: _items, tax_source: _taxSource, payment_term_id: selection, due_date_overridden: override, ...headerData } = data;
      const updateData: any = await this.addUpdateAuditFields(trx, headerData, context, 'invoices');

      // Changing the billing profile of a draft re-resolves the profile-derived
      // terms (payment method, due date) and re-points header-following charges
      // unless line items are being replaced in the same request; caller-supplied
      // values win and clearing the profile (null) falls back to the client default.
      if (existing.status === 'draft' && !existing.finalized_at && existing.client_id) {
        const rawInvoiceDate = data.invoice_date ?? existing.invoice_date;
        const termsInvoiceDate = rawInvoiceDate instanceof Date
          ? rawInvoiceDate.toISOString()
          : String(rawInvoiceDate);
        const profileChange = await applyDraftBillingProfileChange(trx, {
          tenant: context.tenant,
          invoiceId: id,
          clientId: existing.client_id,
          invoiceDate: termsInvoiceDate,
          previousBillingProfileId: existing.billing_profile_id,
          requestedBillingProfileId: data.billing_profile_id,
          termChanges: {
            existing,
            selection,
            restore: override === false,
            dueDate: data.due_date ?? undefined,
            dateChanged: data.invoice_date !== undefined && data.invoice_date !== toIsoDateString(existing.invoice_date),
          },
          explicitDueDateProvided: data.due_date !== undefined,
          explicitPaymentMethodProvided: data.payment_method !== undefined,
          repointCharges: !data.items,
        }).catch((error: unknown) => {
          if (error instanceof InvalidPaymentTermError) throw new ValidationError(error.message);
          throw error;
        });
        Object.assign(updateData, profileChange.termPatch);
        if (profileChange.changed) {
          updateData.billing_profile_id = profileChange.billingProfileId;
          if (profileChange.paymentMethod !== undefined) {
            updateData.payment_method = profileChange.paymentMethod;
          }
        }
      }

      // Remove undefined values
      Object.keys(updateData).forEach(key => {
        if (updateData[key] === undefined) {
          delete updateData[key];
        }
      });

      // Update invoice
      await tenantDb(trx, context.tenant).table('invoices')
        .where({ invoice_id: id })
        .update(updateData);

      // Update line items if provided
      if (data.items) {
        const replacedItemIds = await tenantDb(trx, context.tenant).table('invoice_charges')
          .where({ invoice_id: id })
          .pluck('item_id');

        await tenantDb(trx, context.tenant).table('invoice_charges')
          .where({ invoice_id: id })
          .del();

        for (const itemId of replacedItemIds) {
          deferredEvents.push(() => publishEvent({
            eventType: 'INVOICE_ITEM_DELETED',
            payload: {
              tenantId: context.tenant,
              invoiceId: id,
              itemId,
              userId: context.userId,
              timestamp: new Date().toISOString()
            }
          }));
        }
        
      // Normalize header alias: prefer is_bundle_header, but accept is_bundle_header
      const normalizedItems = data.items.map((it: any) => {
        if (it && typeof it === 'object') {
          if (it.is_bundle_header !== undefined && it.is_bundle_header === undefined) {
            return { ...it, is_bundle_header: it.is_bundle_header };
          }
        }
        return it;
      });

      // Caller intent: a profile named in this request, else the header's
      // existing profile unless it is just the client default.
      let callerProfileId: string | null;
      if (data.billing_profile_id !== undefined) {
        callerProfileId = data.billing_profile_id;
      } else {
        const defaultProfileId = existing.client_id
          ? await getClientDefaultBillingProfileId(trx, context.tenant, existing.client_id)
          : null;
        callerProfileId = existing.billing_profile_id && existing.billing_profile_id !== defaultProfileId
          ? existing.billing_profile_id
          : null;
      }
      if (normalizedItems.length > 0) {
        await this.createInvoiceLineItems(id, normalizedItems, trx, context, callerProfileId);
      }

      // A replacement changes the tax base, so discard caller-provided tax and
      // derive both charge tax and invoice totals from the new charges. Keep the
      // calculation in this transaction so the response and later reads observe
      // one consistent replacement. An empty list still recalculates to zero.
      const client = await getClientDetails(trx, context.tenant, existing.client_id);
      await withTaxConfigurationAs422(() =>
        calculateAndDistributeTax(trx, id, client, this.taxService, context.tenant));
      await recomputeInvoiceHeaderTotals(trx, id, context.tenant);
      } else if (
        existing.tax_provider
        && ((data.invoice_date !== undefined && data.invoice_date !== toIsoDateString(existing.invoice_date))
          || (updateData.billing_profile_id !== undefined && updateData.billing_profile_id !== existing.billing_profile_id))
      ) {
        // The date and the billing profile are inputs to a tax provider's answer.
        await remarkProviderInvoiceTax(trx, context.tenant, id);
      }

      const recurringProvenance = await this.getInvoiceRecurringProvenance(trx, context.tenant, id);

      // Audit log
      await auditLog(trx, {
        tenant: context.tenant,
        userId: context.userId,
        viaPrincipalUserId: context.viaPrincipalUserId ?? null,
        operation: 'UPDATE',
        tableName: 'invoices',
        recordId: id,
        changedData: data,
        details: {
          action: 'invoice.updated',
          ...(recurringProvenance ? { recurring_provenance: recurringProvenance } : {}),
        }
      });

      const occurredAt = new Date().toISOString();
      const previousStatus = String(existing.status);
      const newStatus = updateData.status ? String(updateData.status) : previousStatus;

      if (newStatus === 'paid') {
        await settlePrepaidReplenishmentInvoice(trx, context.tenant, id);
      }

      const previousDueDate = toIsoDateString(existing.due_date);
      const nextDueDate = updateData.due_date ? toIsoDateString(updateData.due_date) : previousDueDate;

      if (newStatus !== previousStatus) {
        deferredEvents.push(() => publishWorkflowEvent({
          eventType: 'INVOICE_STATUS_CHANGED',
          payload: buildInvoiceStatusChangedPayload({
            invoiceId: id,
            previousStatus,
            newStatus,
            changedAt: occurredAt,
            recurringProvenance,
          }),
          ctx: {
            tenantId: context.tenant,
            occurredAt,
            actor: { actorType: 'USER', actorUserId: context.userId },
          },
        }));
      }

      if (previousDueDate && nextDueDate && previousDueDate !== nextDueDate) {
        deferredEvents.push(() => publishWorkflowEvent({
          eventType: 'INVOICE_DUE_DATE_CHANGED',
          payload: buildInvoiceDueDateChangedPayload({
            invoiceId: id,
            previousDueDate,
            newDueDate: nextDueDate,
            changedAt: occurredAt,
            recurringProvenance,
          }),
          ctx: {
            tenantId: context.tenant,
            occurredAt,
            actor: { actorType: 'USER', actorUserId: context.userId },
          },
        }));
      }

      if (newStatus === 'overdue' && previousStatus !== 'overdue') {
        const totalAmount = Number(updateData.total_amount ?? existing.total_amount ?? 0);
        const creditApplied = Number(updateData.credit_applied ?? existing.credit_applied ?? 0);
        const amountDue = await this.getInvoiceAmountDue(trx, {
          invoiceId: id,
          totalAmount,
          creditApplied,
          tenantId: context.tenant,
        });

        deferredEvents.push(() => publishWorkflowEvent({
          eventType: 'INVOICE_OVERDUE',
          payload: buildInvoiceOverduePayload({
            invoiceId: id,
            clientId: existing.client_id,
            overdueAt: occurredAt,
            dueDate: nextDueDate || previousDueDate,
            amountDue,
            currency: String(updateData.currency_code ?? existing.currency_code ?? 'USD'),
            recurringProvenance,
          }),
          ctx: {
            tenantId: context.tenant,
            occurredAt,
            actor: { actorType: 'USER', actorUserId: context.userId },
          },
        }));
      }

      if (previousStatus === 'overdue' && newStatus === 'cancelled') {
        const totalAmount = Number(updateData.total_amount ?? existing.total_amount ?? 0);
        const creditApplied = Number(updateData.credit_applied ?? existing.credit_applied ?? 0);
        const amountDue = await this.getInvoiceAmountDue(trx, {
          invoiceId: id,
          totalAmount,
          creditApplied,
          tenantId: context.tenant,
        });

        if (amountDue > 0) {
          deferredEvents.push(() => publishWorkflowEvent({
            eventType: 'INVOICE_WRITTEN_OFF',
            payload: buildInvoiceWrittenOffPayload({
              invoiceId: id,
              writtenOffAt: occurredAt,
              amountWrittenOff: amountDue,
              currency: String(updateData.currency_code ?? existing.currency_code ?? 'USD'),
              recurringProvenance,
            }),
            ctx: {
              tenantId: context.tenant,
              occurredAt,
              actor: { actorType: 'USER', actorUserId: context.userId },
            },
          }));
        }
      }

      deferredEvents.push(() => publishEvent({
        eventType: 'INVOICE_UPDATED',
        payload: {
          tenantId: context.tenant,
          invoiceId: id,
          clientId: existing.client_id,
          userId: context.userId,
          changes: data as Record<string, unknown>,
          timestamp: occurredAt
        }
      }));
    });

    await calculateTaxAfterCommit(knex, context.tenant, id);
    await publishDeferredEvents(deferredEvents);

    // Hydrate the response after commit so the pooled read sees the command result.
    return this.loadInvoice(id, context) as Promise<IInvoice>;
  }

  /**
   * Delete a draft invoice. Delegates to the same engine as the UI's
   * hardDeleteInvoice so both surfaces share one delete behaviour (releases
   * recurring periods, time/usage links, credits, etc.). Finalized invoices are
   * refused with a 409; they must be voided, never deleted or soft-cancelled.
   */
  async delete(id: string, context: ServiceContext): Promise<void> {
    await this.validatePermissions(context, 'invoice', 'delete');

    const { knex } = await this.getKnex();

    // Read before the engine removes the charges the provenance is derived from.
    const recurringProvenance = await withTransaction(knex, (trx) =>
      this.getInvoiceRecurringProvenance(trx, context.tenant, id)
    );

    let result: { deleted: boolean };
    try {
      result = await deleteInvoiceWithKnex(knex, context.tenant, id, context.userId, {
        requireDraft: true,
        // The engine writes the invoice_deleted audit row (writeInvoiceAudit) in the
        // delete transaction; recurring provenance rides along as extra details.
        auditDetails: recurringProvenance ? { recurring_provenance: recurringProvenance } : undefined,
      });
    } catch (error) {
      if (error instanceof InvoiceNotDraftError || error instanceof InvoiceHasPaymentsError) {
        throw new ConflictError(error.message);
      }
      if (error instanceof ExpectedInvoiceActionError) {
        throw new ConflictError(error.message);
      }
      throw error;
    }

    if (!result.deleted) {
      throw new NotFoundError('Invoice not found');
    }

    // A draft has no auto-pay workflow; kept so any pending one is stopped.
    await notifyInvoiceTerminalStatus({ knex, tenantId: context.tenant, invoiceId: id, newStatus: 'cancelled' });
  }

  // ============================================================================
  // Invoice Operations
  // ============================================================================

  /**
   * Finalize an invoice (make it ready for sending)
   */
  async finalizeInvoice(data: FinalizeInvoice, context: ServiceContext): Promise<IInvoice> {
    await this.validatePermissions(context, 'invoice', 'finalize');

    const { knex } = await this.getKnex();

    // Cheap REST-contract pre-checks (404 / 409) before delegating. The engine
    // re-validates under the row lock, so these are not a race.
    const invoice = await tenantDb(knex, context.tenant).table('invoices')
      .where({ invoice_id: data.invoice_id })
      .first();
    if (!invoice) {
      throw new NotFoundError('Invoice not found');
    }
    if (invoice.status !== 'draft') {
      throw new ConflictError('Only draft invoices can be finalized');
    }
    const lineItems = await InvoiceModel.getInvoiceCharges(knex, context.tenant, data.invoice_id);
    if (!lineItems.length) {
      throw new ConflictError('Invoice must have line items to be finalized');
    }

    // REST and the UI share ONE finalize engine (finalizeInvoiceWithKnex): same
    // locking, tax-source and export-readiness guards, hour-block activation,
    // prepayment / negative-total credit issuance, audit row and best-effort
    // post-commit steps. `internalValidation` because API-key requests carry no
    // session; permission was checked above. Previously this method re-derived
    // totals from the line items and skipped all of that.
    let warnings: Array<{ step: string; message: string }> = [];
    try {
      const recurringProvenance = await withTransaction(knex, (trx) =>
        this.getInvoiceRecurringProvenance(trx, context.tenant, data.invoice_id)
      );
      ({ warnings } = await finalizeInvoiceWithKnex(data.invoice_id, knex, context.tenant, context.userId, {
        internalValidation: true,
        finalizedAt: data.finalized_at || undefined,
        auditDetails: recurringProvenance ? { recurring_provenance: recurringProvenance } : undefined,
      }));
    } catch (error) {
      if (error instanceof ExpectedInvoiceActionError) {
        throw new ConflictError(error.message);
      }
      throw error;
    }

    // INVOICE_FINALIZED / INVOICE_STATUS_CHANGED are API-surface events whose
    // payload builders live in the server package (billing cannot import them),
    // so they are published here, after the commit, best-effort.
    try {
      const recurringProvenance = await this.getInvoiceRecurringProvenance(knex as any, context.tenant, data.invoice_id);
      const finalized = await tenantDb(knex, context.tenant).table('invoices')
        .where({ invoice_id: data.invoice_id })
        .first();
      const finalizedAt = new Date().toISOString();
      await publishDeferredEvents([
        () => publishWorkflowEvent({
          eventType: 'INVOICE_FINALIZED',
          payload: buildInvoiceFinalizedPayload({
            invoiceId: data.invoice_id,
            totalAmount: Number(finalized?.total_amount ?? 0),
            userId: context.userId,
            occurredAt: finalizedAt,
          }),
          ctx: {
            tenantId: context.tenant,
            occurredAt: finalizedAt,
            actor: { actorType: 'USER', actorUserId: context.userId },
          },
        }),
        () => publishWorkflowEvent({
          eventType: 'INVOICE_STATUS_CHANGED',
          payload: buildInvoiceStatusChangedPayload({
            invoiceId: data.invoice_id,
            previousStatus: String(invoice.status),
            newStatus: String(finalized?.status ?? 'sent'),
            changedAt: new Date().toISOString(),
            recurringProvenance,
          }),
          ctx: {
            tenantId: context.tenant,
            actor: { actorType: 'USER', actorUserId: context.userId },
          },
        }),
      ]);
    } catch (error) {
      console.error('[InvoiceService.finalizeInvoice] Failed to publish finalize events', error);
    }

    if (warnings.length > 0) {
      console.warn('[InvoiceService.finalizeInvoice] Finalized with post-commit warnings', {
        invoiceId: data.invoice_id,
        warnings,
      });
    }

    return this.loadInvoice(data.invoice_id, context) as Promise<IInvoice>;
  }

  /**
   * Send an invoice to the customer
   */
  async sendInvoice(data: SendInvoice, context: ServiceContext): Promise<IInvoice> {
    await this.validatePermissions(context, 'invoice', 'send');

    const { knex } = await this.getKnex();
    const deferredEvents: DeferredEvent[] = [];
    const operation = invoiceEmailOperation(data);
    const deliveryRows = (conn: Knex) => tenantDb(conn, context.tenant)
      .table<InvoiceEmailDeliveryRow>(INVOICE_EMAIL_LEDGER.table).where(operation.key);

    const { invoice, finalizationId, recipients } = await withTransaction(knex, async (trx) => {
      const invoice = await this.lockInvoiceForSend(trx, data.invoice_id, context);
      // Pre-migration invoices use their own ID until the canonical finalizer assigns a version.
      const finalizationId = invoice.finalization_id ?? invoice.invoice_id;
      if (!operation.recipients.length) return { invoice, finalizationId, recipients: [] };

      const existing = await deliveryRows(trx);
      if (existing.some((row) => row.request_fingerprint !== operation.fingerprint)) {
        throw new ConflictError('This delivery ID was used with different email options. Use a new delivery ID for a new send.');
      }
      if (existing.some((row) => row.invoice_finalization_id === null)) {
        throw new ConflictError('This delivery predates invoice version tracking. Verify the prior delivery before using a new delivery ID.');
      }
      if (existing.some((row) => row.invoice_finalization_id !== finalizationId)) {
        throw new ConflictError('The invoice was finalized again. Use a new delivery ID to send this version.');
      }
      if (!existing.length || existing.some(({ state }) => state === 'pending' || state === 'failed')) {
        await this.assertInvoiceEmailDeliveryAllowed(trx, invoice, context);
      }
      const recipients = existing.length ? existing : await deliveryRows(trx).insert(
        operation.recipients.map((recipient) => ({
          tenant: context.tenant,
          ...operation.key,
          recipient,
          request_fingerprint: operation.fingerprint,
          invoice_finalized_at: invoice.finalized_at,
          invoice_finalization_id: finalizationId,
        })),
      ).returning('*');
      return { invoice, finalizationId, recipients };
    });

    const outstanding = recipients.filter(({ state }) => state === 'pending' || state === 'failed');
    let interruption: string | undefined;
    if (outstanding.length) {
      const sendEmail = await this.prepareInvoiceEmail(data, invoice, context);
      // Use submission order while checking the attempt number observed at the start
      // of this request. A concurrent retry may have already attempted that recipient.
      for (const recipient of operation.recipients) {
        const candidate = outstanding.find((row) => row.recipient === recipient);
        if (!candidate) continue;
        const key = { ...operation.key, recipient };
        let claimed: boolean;
        try {
          claimed = await withTransaction(knex, async (trx) => {
            const current = await this.lockInvoiceForSend(trx, data.invoice_id, context);
            if ((current.finalization_id ?? current.invoice_id) !== finalizationId ||
                new Date(current.updated_at).getTime() !== new Date(invoice.updated_at).getTime()) {
              throw new ConflictError('The invoice changed during delivery. Review it before retrying.');
            }
            await this.assertInvoiceEmailDeliveryAllowed(trx, current, context);
            const row = await readDelivery<InvoiceEmailDeliveryRow>(trx, INVOICE_EMAIL_LEDGER, context.tenant, key);
            if (!row || row.invoice_finalization_id !== finalizationId || row.attempts !== candidate.attempts) return false;
            return claimDelivery(trx, INVOICE_EMAIL_LEDGER, context.tenant, key, {
              request_fingerprint: operation.fingerprint,
              invoice_finalized_at: current.finalized_at,
              invoice_finalization_id: finalizationId,
              attempts: 1,
            });
          });
        } catch (error) {
          if (!(error instanceof ConflictError || error instanceof NotFoundError)) throw error;
          interruption = error.message;
          break;
        }
        if (!claimed) continue;

        // Commit the claim before calling the provider. If the process or the
        // result write fails, a retained 'sending' row cannot be reclaimed.
        let state: DeliveryFinishState = 'sending';
        try {
          const result = await sendEmail(recipient);
          if (result.success && !result.queued) state = 'sent';
          else if (result.metadata?.definitelyNotSent === true) state = 'failed';
        } catch {
          // A thrown transport error may occur after provider acceptance.
        }
        await finishDelivery(knex, INVOICE_EMAIL_LEDGER, context.tenant, key, state,
          state === 'sending' ? { errorCode: 'unknown_outcome' } : undefined);
      }
    }

    await withTransaction(knex, async (trx) => {
      // Serialize the once-per-operation audit and event with other completions.
      // Actual delivery outcomes remain recorded even if the invoice changed.
      const rows = await deliveryRows(trx).orderBy('recipient').forUpdate();
      if (rows.length !== recipients.length) throw new ConflictError('Invoice delivery records are no longer available.');
      if (rows.some(({ state }) => state !== 'sent')) {
        throw new InvoiceDeliveryIncompleteError(operation.key.operation_key, rows, interruption);
      }
      if (rows.some(({ completed_at }) => completed_at)) return;
      if (rows.length) await deliveryRows(trx).update({ completed_at: new Date() });

      const recurringProvenance = await this.getInvoiceRecurringProvenance(trx, context.tenant, data.invoice_id);

      // Audit log
      await auditLog(trx, {
        tenant: context.tenant,
        userId: context.userId,
        viaPrincipalUserId: context.viaPrincipalUserId ?? null,
        operation: 'UPDATE',
        tableName: 'invoices',
        recordId: data.invoice_id,
        changedData: { sent_at: new Date() },
        details: {
          action: 'invoice.sent',
          recipients: operation.recipients,
          ...(recipients.length ? { delivery_id: operation.key.operation_key } : {}),
          ...(recurringProvenance ? { recurring_provenance: recurringProvenance } : {}),
        }
      });

      // Publish event
      const sentAt = new Date().toISOString();
      deferredEvents.push(() => publishWorkflowEvent({
        eventType: 'INVOICE_SENT',
        payload: buildInvoiceSentPayload({
          invoiceId: data.invoice_id,
          clientId: invoice.client_id,
          sentByUserId: context.userId,
          sentAt,
          deliveryMethod: inferInvoiceDeliveryMethod({
            emailRecipientCount: operation.recipients.length,
            includePdf: data.include_pdf !== false,
          }),
          recurringProvenance,
        }),
        ctx: {
          tenantId: context.tenant,
          occurredAt: sentAt,
          actor: { actorType: 'USER', actorUserId: context.userId },
        },
      }));

    });

    await publishDeferredEvents(deferredEvents);

    // Hydrate the response after commit so the pooled read sees the command result.
    return this.loadInvoice(data.invoice_id, context) as Promise<IInvoice>;
  }

  /**
   * Void (cancel) a finalized invoice or a draft with completed export evidence.
   *
   * Thin service wrapper over the same local-void primitive the user-facing void
   * action uses (invoiceVoidCore.voidInvoiceLocally): hour-block release,
   * credit claw-back / reversal, status flip, replenishment suppression and the
   * invoice_cancelled transaction are NOT re-implemented here.
   *
   * Requires invoice:void and, for a connected QuickBooks realm,
   * accounting_integrations:remote_mutate.
   */
  async voidInvoice(
    invoiceId: string,
    context: ServiceContext,
    options: { reason?: string } = {}
  ): Promise<IInvoice> {
    await this.validatePermissions(context, 'invoice', 'void');

    const reason = options.reason?.trim() || 'Voided via API';
    const { knex } = await this.getKnex();
    const tenant = context.tenant;
    const now = new Date().toISOString();

    const invoice = await tenantDb(knex, tenant).table('invoices')
      .where({ invoice_id: invoiceId })
      .first();
    if (!invoice) {
      throw new NotFoundError('Invoice not found');
    }
    if (invoice.status === 'cancelled') {
      throw new ConflictError('Invoice is already voided.');
    }

    // Remote-mutate gate. The denial depends on the tenant's CONNECTION state,
    // never on whether this invoice is mapped, so a refusal cannot be used to
    // learn whether a remote entity exists. Fast-fail here; re-checked under
    // the lock below.
    const permissionContext = { ...context, user: { ...context.user, tenant } };
    const actorCanRemoteMutate = await hasApiContextPermission(permissionContext, 'accounting_integrations', 'remote_mutate', knex);
    if (!actorCanRemoteMutate && await hasConnectedQboRealm(tenant)) {
      throw new ForbiddenError(VOID_REMOTE_MUTATE_DENIAL);
    }

    if (!invoice.finalized_at) {
      const refusal = await findInvoiceVoidStateRefusal(knex, tenant, invoiceId, invoice);
      if (refusal) throw new ConflictError(refusal);
    }

    // Guards shared with the accounting-sync external-void path (recorded
    // payments, consumed credit-note credit). Unlocked fast-fail; the
    // authoritative payment and consumed-credit checks run under lock in the core.
    const blocker = await findLocalVoidBlocker(knex, tenant, invoice);
    if (blocker) {
      // The message names where the payments came from (manual / QuickBooks
      // payment #… / Xero / Stripe) and what to do about each.
      throw new ConflictError(blocker.message);
    }

    let actorCanRemoteMutateUnderLock = actorCanRemoteMutate;

    await withTransaction(knex, async (trx) => {
      // Lock-order contract with applyCreditToInvoiceInternal (creditActions.ts):
      // invoice row FIRST, credit_tracking rows only after. Identical to
      // voidInvoiceActions: lock, re-read status / credit_applied, and pass the
      // full re-read row to the core, which never trusts the stale snapshot.
      const lockedInvoice = await tenantDb(trx, tenant).table('invoices')
        .where({ invoice_id: invoiceId })
        .forUpdate()
        .first();

      if (!lockedInvoice) {
        throw new NotFoundError('Invoice not found');
      }
      // Authoritative remote-mutate re-check, atomic with the local state change.
      actorCanRemoteMutateUnderLock = await hasApiContextPermission(permissionContext, 'accounting_integrations', 'remote_mutate', trx);
      if (!actorCanRemoteMutateUnderLock && await hasConnectedQboRealm(tenant)) {
        throw new ForbiddenError(VOID_REMOTE_MUTATE_DENIAL);
      }

      const refusal = await findInvoiceVoidStateRefusal(trx, tenant, invoiceId, lockedInvoice);
      if (refusal) throw new ConflictError(refusal);

      const remoteMapping = await tenantDb(trx, tenant).table('tenant_external_entity_mappings')
        .where({
          tenant,
          integration_type: 'quickbooks_online',
          alga_entity_type: 'invoice',
          alga_entity_id: invoiceId,
        })
        .first('id', 'external_entity_id');

      // A refusal (used hour block, consumed credit) commits nothing; throwing
      // rolls the transaction back, and nothing has been written before this.
      const localVoid = await voidInvoiceLocally(trx, tenant, {
        invoice: lockedInvoice,
        reason,
        actorUserId: context.userId,
        now,
        allowExportedDraft: true,
      });
      if (!localVoid.ok) {
        throw new ConflictError(localVoid.error);
      }

      const recurringProvenance = await this.getInvoiceRecurringProvenance(trx, tenant, invoiceId);
      await auditLog(trx, {
        tenant: context.tenant,
        userId: context.userId,
        operation: 'UPDATE',
        tableName: 'invoices',
        recordId: invoiceId,
        changedData: { status: 'cancelled' },
        details: {
          action: 'invoice.voided',
          reason,
          previous_status: lockedInvoice.status,
          ...(recurringProvenance ? { recurring_provenance: recurringProvenance } : {}),
        },
      });

      // The remote-affecting branch is audited in the same transaction as the
      // local state change (outcome is appended by the sync-cycle applier).
      if (remoteMapping && actorCanRemoteMutateUnderLock) {
        await writeAccountingAudit(trx, tenant, 'accounting_remote_void', {
          userId: context.userId,
          provider: 'quickbooks_online',
          recordId: String(remoteMapping.external_entity_id ?? remoteMapping.id),
          details: {
            algaEntityType: 'invoice',
            algaEntityId: invoiceId,
            operation: 'void_invoice',
            outcome: 'enqueued',
            source: 'invoice_void',
          },
        }).catch((error) => {
          console.warn('[InvoiceService.voidInvoice] Failed to write remote-void audit entry', error);
        });
      }
    });

    // Post-commit, best-effort (same as the action): none of these may turn a
    // committed void into an error response.
    try {
      void signalAutopayInvoiceSettled(tenant, invoiceId);
      if (actorCanRemoteMutateUnderLock) {
        void enqueueInvoiceVoid(knex, tenant, invoiceId, {
          actorUserId: context.userId,
          allowRemoteMutate: true,
        });
      }
      await notifyInvoiceTerminalStatus({
        knex,
        tenantId: tenant,
        invoiceId,
        newStatus: 'cancelled',
      });
    } catch (error) {
      console.error('[InvoiceService.voidInvoice] Post-commit steps failed', error);
    }

    return this.loadInvoice(invoiceId, context) as Promise<IInvoice>;
  }

  /**
   * Record a payment for an invoice
   */
  async recordPayment(data: InvoicePayment, context: ServiceContext): Promise<IInvoice> {
    await this.validatePermissions(context, 'invoice', 'payment');

    const { knex } = await this.getKnex();
    const deferredEvents: DeferredEvent[] = [];
    let finalStatus: string | null = null;
    let finalBalanceDue = 0;

    await withTransaction(knex, async (trx) => {
      const occurredAt = new Date().toISOString();

      const invoice = await tenantDb(trx, context.tenant).table('invoices')
        .where({ invoice_id: data.invoice_id })
        .forUpdate()
        .first();

      if (!invoice) {
        throw new NotFoundError('Invoice not found');
      }

      if (invoice.status === 'cancelled') {
        throw new ConflictError('Cannot record payment for cancelled invoice');
      }
      await assertNotLinkedRefundNote(trx, context.tenant, data.invoice_id);

      // Insert payment record
      const paymentData = {
        payment_id: uuidv4(),
        invoice_id: data.invoice_id,
        amount: data.payment_amount,
        payment_method: data.payment_method,
        // The moment, not its UTC date: that is already tomorrow on a US evening.
        payment_date: data.payment_date || new Date(),
        reference_number: data.reference_number,
        notes: data.notes,
        // invoice_payments has no created_by column; attribution goes in metadata
        metadata: { recorded_by: context.userId },
        tenant: context.tenant,
        created_at: new Date()
      };

      await tenantDb(trx, context.tenant).table('invoice_payments').insert(paymentData);

      deferredEvents.push(() => publishWorkflowEvent({
        eventType: 'PAYMENT_RECORDED',
        payload: buildPaymentRecordedPayload({
          paymentId: paymentData.payment_id,
          clientId: invoice.client_id,
          receivedAt: occurredAt,
          amount: data.payment_amount,
          currency: String(invoice.currency_code ?? 'USD'),
          method: String(data.payment_method ?? 'manual'),
          receivedByUserId: context.userId,
          gatewayTransactionId: data.reference_number,
          source: 'manual',
        }),
        ctx: {
          tenantId: context.tenant,
          occurredAt,
          actor: { actorType: 'USER', actorUserId: context.userId },
        },
        idempotencyKey: `payment_recorded:${paymentData.payment_id}`,
      }));

      deferredEvents.push(() => publishWorkflowEvent({
        eventType: 'PAYMENT_APPLIED',
        payload: buildPaymentAppliedPayload({
          paymentId: paymentData.payment_id,
          appliedAt: occurredAt,
          appliedByUserId: context.userId,
          applications: [{ invoiceId: data.invoice_id, amountApplied: data.payment_amount }],
        }),
        ctx: {
          tenantId: context.tenant,
          occurredAt,
          actor: { actorType: 'USER', actorUserId: context.userId },
        },
        idempotencyKey: `payment_applied:${paymentData.payment_id}:${data.invoice_id}`,
      }));

      // Calculate total payments
      const payments = await tenantDb(trx, context.tenant).table('invoice_payments')
        .where({ invoice_id: data.invoice_id })
        .sum('amount as total_paid');

      const totalPayments = Number((payments as Array<{ total_paid: string }>)[0]?.total_paid || 0);

      // Include credits in total paid calculation
      const creditApplied = Number(invoice.credit_applied || 0);
      const totalPaid = totalPayments + creditApplied;

      // Update invoice status
      let newStatus = invoice.status;
      if (totalPaid >= invoice.total_amount) {
        newStatus = 'paid';
      } else if (totalPaid > 0) {
        newStatus = 'partially_applied';
      }

      finalStatus = newStatus;
      finalBalanceDue = Number(invoice.total_amount) - totalPaid;

      await tenantDb(trx, context.tenant).table('invoices')
        .where({ invoice_id: data.invoice_id })
        .update(await this.filterAuditFields(trx, {
          status: newStatus,
          updated_by: context.userId,
          updated_at: new Date()
        }, 'invoices'));

      if (newStatus === 'paid') {
        await settlePrepaidReplenishmentInvoice(trx, context.tenant, data.invoice_id);
      }

      // Real outside settlements are always accepted immediately; coordinate
      // AlgaPay amend/withdraw or flag reconciliation mismatch atomically in `trx`.
      await guardAlgaPayDelegatedInvoiceMutationInTx({
        trx,
        tenant: context.tenant,
        invoiceId: data.invoice_id,
        mutationKind: 'outside_payment',
        totalAmount: Number(invoice.total_amount ?? 0),
        creditApplied,
        totalPaid: totalPayments,
        outsidePayment: {
          paymentId: paymentData.payment_id,
          method: String(data.payment_method ?? 'manual'),
          amountMinor: Number(data.payment_amount),
        },
        actorUserId: context.userId,
      });

        const recurringProvenance = await this.getInvoiceRecurringProvenance(trx, context.tenant, data.invoice_id);

	      // Audit log
	      await auditLog(trx, {
	        tenant: context.tenant,
	        userId: context.userId,
	        viaPrincipalUserId: context.viaPrincipalUserId ?? null,
	        operation: 'UPDATE',
	        tableName: 'invoices',
	        recordId: data.invoice_id,
	        changedData: { status: newStatus, total_paid: totalPaid },
	        details: {
            action: 'invoice.payment_recorded',
            payment_amount: data.payment_amount,
            ...(recurringProvenance ? { recurring_provenance: recurringProvenance } : {}),
          }
	      });

	      if (String(newStatus) !== String(invoice.status)) {
	        deferredEvents.push(() => publishWorkflowEvent({
	          eventType: 'INVOICE_STATUS_CHANGED',
	          payload: buildInvoiceStatusChangedPayload({
	            invoiceId: data.invoice_id,
	            previousStatus: String(invoice.status),
	            newStatus: String(newStatus),
	            changedAt: occurredAt,
              recurringProvenance,
	          }),
	          ctx: {
	            tenantId: context.tenant,
	            occurredAt,
	            actor: { actorType: 'USER', actorUserId: context.userId },
	          },
	        }));
	      }

	      // Publish event
	      // KNOWN DEFECT alga-2026-0002675: event type is not registered; publish is rejected by the transport (see ticket)
	      deferredEvents.push(() => publishUnregisteredEventType({
	        eventType: 'INVOICE_PAYMENT_RECORDED',
	        payload: {
	          tenantId: context.tenant,
	          invoiceId: data.invoice_id,
	          paymentAmount: data.payment_amount,
	          totalPaid,
	          newStatus,
	          userId: context.userId,
	          timestamp: new Date().toISOString()
	        }
	      }));

    });

    await publishDeferredEvents(deferredEvents);

    // Reconcile any still-active Checkout sessions immediately: a manual
    // payment can flip the invoice to paid (retire all) or reduce the balance
    // (retire only the links whose stored amount no longer matches). Failures
    // are isolated inside the registry, so this never affects the response.
    if (finalStatus) {
      await notifyInvoiceTerminalStatus({
        knex,
        tenantId: context.tenant,
        invoiceId: data.invoice_id,
        newStatus: finalStatus,
        balanceDue: finalBalanceDue,
      });
    }

    // Hydrate the response after commit so the pooled read sees the command result.
    return this.loadInvoice(data.invoice_id, context) as Promise<IInvoice>;
  }

  /**
   * Apply credit to an invoice.
   *
   * Delegates to the canonical apply-credit engine
   * (creditActions.applyCreditToInvoiceInternal), which draws down
   * credit_tracking, writes the credit_application transaction and
   * credit_allocations row, and moves the derived credit balance — identical
   * ledger state to the financial REST path and the UI server action.
   * Invoice status derivation (paid / partially_applied) stays here, as it
   * is this endpoint's contract rather than part of the credit ledger.
   */
  async applyCredit(data: ApplyCredit, context: ServiceContext): Promise<IInvoice> {
    await this.validatePermissions(context, 'invoice', 'credit');

    const { knex } = await this.getKnex();
    const deferredEvents: DeferredEvent[] = [];
    let finalStatus: string | null = null;
    let finalBalanceDue = 0;

    const invoice = await tenantDb(knex, context.tenant).table('invoices')
      .where({ invoice_id: data.invoice_id })
      .first();

    if (!invoice) {
      throw new NotFoundError('Invoice not found');
    }

    // Ahead of the amount checks: a note's negative total would fail those first.
    await assertNotLinkedRefundNote(knex, context.tenant, data.invoice_id);

    // Validate credit amount
    if (data.credit_amount <= 0) {
      throw new BadRequestError('Credit amount must be positive');
    }

    if (data.credit_amount > invoice.total_amount - (invoice.credit_applied ?? 0)) {
      throw new BadRequestError('Credit amount cannot exceed invoice balance due');
    }

    let appliedAmount: number;
    try {
      ({ appliedAmount } = await applyCreditToInvoiceInternal(
        context.tenant,
        context.user,
        invoice.client_id,
        data.invoice_id,
        data.credit_amount
      ));
    } catch (error) {
      if (isAlgaPayDelegationBlockedError(error)) {
        throw new ConflictError(error.message);
      }
      // The remote-affecting branch of credit application is gated by
      // accounting_integrations:remote_mutate inside the apply engine; surface
      // that denial as a 403 rather than an unhandled 500.
      if (error instanceof Error && error.message.startsWith('Permission denied')) {
        throw new ForbiddenError('Permission denied: Cannot apply credits to invoices');
      }
      throw error;
    }

    if (appliedAmount > 0) {
      await withTransaction(knex, async (trx) => {
        const updatedInvoice = await tenantDb(trx, context.tenant).table('invoices')
          .where({ invoice_id: data.invoice_id })
          .select('credit_applied', 'total_amount', 'status')
          .forUpdate()
          .first();

        const newCreditApplied = Number(updatedInvoice?.credit_applied || 0);

        // Calculate total payments to determine correct status
        const payments = await tenantDb(trx, context.tenant).table('invoice_payments')
          .where({ invoice_id: data.invoice_id })
          .sum('amount as total_paid');
        const totalPayments = Number((payments as Array<{ total_paid: string }>)[0]?.total_paid || 0);
        // Credit application already writes the gated status under the invoice lock.
        const newStatus = updatedInvoice?.status ?? invoice.status;
        const remainingBalance = computeBalanceDue({
          totalAmount: Number(updatedInvoice?.total_amount ?? invoice.total_amount),
          creditApplied: newCreditApplied,
          totalPaid: totalPayments,
        });

        finalStatus = newStatus;
        finalBalanceDue = remainingBalance;

        await tenantDb(trx, context.tenant).table('invoices')
          .where({ invoice_id: data.invoice_id })
          .update(await this.filterAuditFields(trx, {
            updated_by: context.userId,
            updated_at: new Date(),
          }, 'invoices'));

        if (newStatus === 'paid') {
          await settlePrepaidReplenishmentInvoice(trx, context.tenant, data.invoice_id);
        }

        const recurringProvenance = await this.getInvoiceRecurringProvenance(trx, context.tenant, data.invoice_id);

        // Audit log
        await auditLog(trx, {
          tenant: context.tenant,
          userId: context.userId,
          viaPrincipalUserId: context.viaPrincipalUserId ?? null,
          operation: 'UPDATE',
          tableName: 'invoices',
          recordId: data.invoice_id,
          changedData: {
            credit_applied: newCreditApplied,
            status: newStatus
          },
          details: {
            action: 'invoice.credit_applied',
            credit_amount: appliedAmount,
            ...(recurringProvenance ? { recurring_provenance: recurringProvenance } : {}),
          }
        });

        if (String(newStatus) !== String(invoice.status)) {
          const occurredAt = new Date().toISOString();
          deferredEvents.push(() => publishWorkflowEvent({
            eventType: 'INVOICE_STATUS_CHANGED',
            payload: buildInvoiceStatusChangedPayload({
              invoiceId: data.invoice_id,
              previousStatus: String(invoice.status),
              newStatus: String(newStatus),
              changedAt: occurredAt,
              recurringProvenance,
            }),
            ctx: {
              tenantId: context.tenant,
              occurredAt,
              actor: { actorType: 'USER', actorUserId: context.userId },
            },
          }));
        }

        // Publish event
        // KNOWN DEFECT alga-2026-0002675: event type is not registered; publish is rejected by the transport (see ticket)
        deferredEvents.push(() => publishUnregisteredEventType({
          eventType: 'INVOICE_CREDIT_APPLIED',
          payload: {
            tenantId: context.tenant,
            invoiceId: data.invoice_id,
            creditAmount: appliedAmount,
            newCreditApplied,
            remainingBalance,
            newStatus,
            userId: context.userId,
            timestamp: new Date().toISOString()
          }
        }));
      });
    }

    await publishDeferredEvents(deferredEvents);

    // Reconcile any still-active Checkout sessions immediately: a credit
    // application can flip the invoice to paid (retire all) or reduce the
    // balance (retire only the links whose stored amount no longer matches).
    if (finalStatus) {
      await notifyInvoiceTerminalStatus({
        knex,
        tenantId: context.tenant,
        invoiceId: data.invoice_id,
        newStatus: finalStatus,
        balanceDue: finalBalanceDue,
      });
    }

    return this.loadInvoice(data.invoice_id, context) as Promise<IInvoice>;
  }

  /**
   * Record a refund for an invoice payment
   * This handles non-Stripe refunds (manual refunds, check refunds, etc.)
   */
  async recordRefund(data: InvoiceRefund, context: ServiceContext): Promise<IInvoice> {
    await this.validatePermissions(context, 'invoice', 'payment');

    const { knex } = await this.getKnex();
    const algaPayEnabled = await isAlgaPayFlagEnabled({ tenantId: context.tenant }).catch(() => false);
    const deferredEvents: DeferredEvent[] = [];

    await withTransaction(knex, async (trx) => {
      const occurredAt = new Date().toISOString();

      const invoice = await tenantDb(trx, context.tenant).table('invoices')
        .where({ invoice_id: data.invoice_id })
        .forUpdate()
        .first();

      if (!invoice) {
        throw new NotFoundError('Invoice not found');
      }

      // Ahead of the amount checks, which would word a linked refusal as an amount error.
      // The delegation guard below only flags a settled invoice; it does not refuse it.
      await assertNotLinkedRefundNote(trx, context.tenant, data.invoice_id);
      if ((await findLinkedInvoiceRecords(trx, context.tenant, data.invoice_id)).source) {
        throw new ConflictError(LINKED_REFUND_MESSAGE);
      }

      // Validate refund amount
      if (data.refund_amount <= 0) {
        throw new BadRequestError('Refund amount must be positive');
      }

      // Calculate current payments
      const payments = await tenantDb(trx, context.tenant).table('invoice_payments')
        .where({ invoice_id: data.invoice_id })
        .sum('amount as total_paid');
      const totalPayments = Number((payments as Array<{ total_paid: string }>)[0]?.total_paid || 0);

      if (data.refund_amount > totalPayments) {
        throw new BadRequestError('Refund amount cannot exceed total payments');
      }

      // Single canonical AlgaPay delegation guard before recording the refund.
      const projectedNetPaid = totalPayments - data.refund_amount;
      const refundGuard = await guardAlgaPayDelegatedInvoiceMutationInTx({
        trx,
        tenant: context.tenant,
        invoiceId: data.invoice_id,
        mutationKind: 'refund',
        totalAmount: Number(invoice.total_amount ?? 0),
        creditApplied: Number(invoice.credit_applied ?? 0),
        totalPaid: projectedNetPaid,
        reason: data.reason,
        actorUserId: context.userId,
      });
      if (isAlgaPayDelegationGuardBlocked(refundGuard)) {
        throw new ConflictError(refundGuard.message);
      }

      // Insert refund as negative payment
      const refundData = {
        payment_id: uuidv4(),
        invoice_id: data.invoice_id,
        amount: -data.refund_amount, // Negative amount for refund
        payment_method: 'refund',
        payment_date: new Date(),
        reference_number: data.reference_number,
        notes: data.reason,
        status: 'refunded',
        // invoice_payments has no created_by column; attribution goes in metadata
        metadata: { recorded_by: context.userId },
        tenant: context.tenant,
        created_at: new Date()
      };

      await tenantDb(trx, context.tenant).table('invoice_payments').insert(refundData);

      deferredEvents.push(() => publishWorkflowEvent({
        eventType: 'PAYMENT_REFUNDED',
        payload: buildPaymentRefundedPayload({
          paymentId: refundData.payment_id,
          refundedAt: occurredAt,
          refundedByUserId: context.userId,
          amount: data.refund_amount,
          currency: String(invoice.currency_code ?? 'USD'),
          reason: data.reason,
        }),
        ctx: {
          tenantId: context.tenant,
          occurredAt,
          actor: { actorType: 'USER', actorUserId: context.userId },
        },
        idempotencyKey: `payment_refunded:${refundData.payment_id}`,
      }));

      // Calculate net payments after refund
      const netPayments = await tenantDb(trx, context.tenant).table('invoice_payments')
        .where({ invoice_id: data.invoice_id })
        .sum('amount as total_paid');
      const netPaid = Number((netPayments as Array<{ total_paid: string }>)[0]?.total_paid || 0);

      // Credit applied is its own input to the shared derivation (not added to
      // paid). Cancelled/void/draft keep their status. (alga-2026-0003329)
      const newStatus = deriveInvoiceStatus({
        totalAmount: Number(invoice.total_amount),
        creditApplied: Number(invoice.credit_applied || 0),
        totalPaid: netPaid,
        currentStatus: invoice.status,
        settleFullyCredited: algaPayEnabled && refundGuard.delegated === true &&
          isAlgaPaySettlementEligibleInvoice(invoice),
      });

      await tenantDb(trx, context.tenant).table('invoices')
        .where({ invoice_id: data.invoice_id })
        .update(await this.filterAuditFields(trx, {
          status: newStatus,
          updated_by: context.userId,
          updated_at: new Date()
        }, 'invoices'));

        const recurringProvenance = await this.getInvoiceRecurringProvenance(trx, context.tenant, data.invoice_id);

	      // Audit log
	      await auditLog(trx, {
	        tenant: context.tenant,
	        userId: context.userId,
	        viaPrincipalUserId: context.viaPrincipalUserId ?? null,
	        operation: 'UPDATE',
	        tableName: 'invoices',
	        recordId: data.invoice_id,
	        changedData: { status: newStatus, refund_amount: data.refund_amount },
	        details: {
            action: 'invoice.refund_recorded',
            reason: data.reason,
            ...(recurringProvenance ? { recurring_provenance: recurringProvenance } : {}),
          }
	      });

	      if (String(newStatus) !== String(invoice.status)) {
	        deferredEvents.push(() => publishWorkflowEvent({
	          eventType: 'INVOICE_STATUS_CHANGED',
	          payload: buildInvoiceStatusChangedPayload({
	            invoiceId: data.invoice_id,
	            previousStatus: String(invoice.status),
	            newStatus: String(newStatus),
	            changedAt: occurredAt,
              recurringProvenance,
	          }),
	          ctx: {
	            tenantId: context.tenant,
	            occurredAt,
	            actor: { actorType: 'USER', actorUserId: context.userId },
	          },
	        }));
	      }

	      // Publish event
	      // KNOWN DEFECT alga-2026-0002675: event type is not registered; publish is rejected by the transport (see ticket)
	      deferredEvents.push(() => publishUnregisteredEventType({
	        eventType: 'INVOICE_REFUND_RECORDED',
	        payload: {
	          tenantId: context.tenant,
	          invoiceId: data.invoice_id,
	          refundAmount: data.refund_amount,
	          reason: data.reason,
	          netPaid,
	          newStatus,
	          userId: context.userId,
	          timestamp: new Date().toISOString()
	        }
	      }));

    });

    await publishDeferredEvents(deferredEvents);

    // Hydrate the response after commit so the pooled read sees the command result.
    return this.loadInvoice(data.invoice_id, context) as Promise<IInvoice>;
  }

  // ============================================================================
  // Bulk Operations
  // ============================================================================

  /**
   * Bulk update invoice status
   */
  async bulkUpdateStatus(data: BulkInvoiceStatusUpdate, context: ServiceContext): Promise<{ updated_count: number; errors: string[] }> {
    await this.validatePermissions(context, 'invoice', 'bulk_update');

    const { knex } = await this.getKnex();
    const deferredEvents: DeferredEvent[] = [];
    
    const result = await withTransaction(knex, async (trx) => {
      const results: { updated_count: number; errors: string[] } = { updated_count: 0, errors: [] };

      for (const invoiceId of data.invoice_ids) {
        try {
          const invoice = await tenantDb(trx, context.tenant).table('invoices')
            .where({ invoice_id: invoiceId })
            .forUpdate()
            .first();

          if (!invoice) {
            results.errors.push(`Invoice ${invoiceId} not found`);
            continue;
          }

          // Shared transition policy: command-owned and invalid transitions
          // become per-invoice errors; side effects are never performed inline.
          const blocked = describeStatusChangeBlock(invoice.status, data.status);
          if (blocked) {
            results.errors.push(`${blocked} (invoice ${invoiceId})`);
            continue;
          }

          // Single canonical AlgaPay delegation guard per invoice.
          const bulkStatusGuard = await guardAlgaPayDelegatedInvoiceMutationInTx({
            trx,
            tenant: context.tenant,
            invoiceId,
            mutationKind: 'status_change',
            targetStatus: data.status,
            actorUserId: context.userId,
          });
          if (isAlgaPayDelegationGuardBlocked(bulkStatusGuard)) {
            results.errors.push(`${bulkStatusGuard.message} (invoice ${invoiceId})`);
            continue;
          }

          await tenantDb(trx, context.tenant).table('invoices')
            .where({ invoice_id: invoiceId })
            .update(await this.filterAuditFields(trx, {
              status: data.status,
              updated_by: context.userId,
              updated_at: new Date()
            }, 'invoices'));

          results.updated_count++;
          const recurringProvenance = await this.getInvoiceRecurringProvenance(trx, context.tenant, invoiceId);

	          // Audit log
	          await auditLog(trx, {
	            tenant: context.tenant,
	            userId: context.userId,
	            viaPrincipalUserId: context.viaPrincipalUserId ?? null,
	            operation: 'UPDATE',
	            tableName: 'invoices',
	            recordId: invoiceId,
	            changedData: { status: data.status },
	            details: {
                action: 'invoice.bulk_status_update',
                old_status: invoice.status,
                ...(recurringProvenance ? { recurring_provenance: recurringProvenance } : {}),
              }
	          });

	          const occurredAt = new Date().toISOString();
	          const previousStatus = String(invoice.status);
	          const newStatus = String(data.status);

	          if (newStatus !== previousStatus) {
	            deferredEvents.push(() => publishWorkflowEvent({
	              eventType: 'INVOICE_STATUS_CHANGED',
	              payload: buildInvoiceStatusChangedPayload({
	                invoiceId,
	                previousStatus,
	                newStatus,
	                changedAt: occurredAt,
                  recurringProvenance,
	              }),
	              ctx: {
	                tenantId: context.tenant,
	                occurredAt,
	                actor: { actorType: 'USER', actorUserId: context.userId },
	              },
	            }));
	          }

	          if (newStatus === 'overdue' && previousStatus !== 'overdue') {
	            const amountDue = await this.getInvoiceAmountDue(trx, {
	              invoiceId,
	              totalAmount: Number(invoice.total_amount ?? 0),
	              creditApplied: Number(invoice.credit_applied ?? 0),
	              tenantId: context.tenant,
	            });

	            deferredEvents.push(() => publishWorkflowEvent({
	              eventType: 'INVOICE_OVERDUE',
	              payload: buildInvoiceOverduePayload({
	                invoiceId,
	                clientId: invoice.client_id,
	                overdueAt: occurredAt,
	                dueDate: toIsoDateString(invoice.due_date),
	                amountDue,
	                currency: String(invoice.currency_code ?? 'USD'),
                  recurringProvenance,
	              }),
	              ctx: {
	                tenantId: context.tenant,
	                occurredAt,
	                actor: { actorType: 'USER', actorUserId: context.userId },
	              },
	            }));
	          }

	          if (previousStatus === 'overdue' && newStatus === 'cancelled') {
	            const amountDue = await this.getInvoiceAmountDue(trx, {
	              invoiceId,
	              totalAmount: Number(invoice.total_amount ?? 0),
	              creditApplied: Number(invoice.credit_applied ?? 0),
	              tenantId: context.tenant,
	            });

	            if (amountDue > 0) {
	              deferredEvents.push(() => publishWorkflowEvent({
	                eventType: 'INVOICE_WRITTEN_OFF',
	                payload: buildInvoiceWrittenOffPayload({
	                  invoiceId,
	                  writtenOffAt: occurredAt,
	                  amountWrittenOff: amountDue,
	                  currency: String(invoice.currency_code ?? 'USD'),
                    recurringProvenance,
	                }),
	                ctx: {
	                  tenantId: context.tenant,
	                  occurredAt,
	                  actor: { actorType: 'USER', actorUserId: context.userId },
	                },
	              }));
	            }
	          }

	        } catch {
	          results.errors.push(`Error updating invoice ${invoiceId}: update failed.`);
	        }
      }

      // Publish bulk event
      // KNOWN DEFECT alga-2026-0002675: event type is not registered; publish is rejected by the transport (see ticket)
      deferredEvents.push(() => publishUnregisteredEventType({
        eventType: 'INVOICE_BULK_STATUS_UPDATE',
        payload: {
          tenantId: context.tenant,
          invoiceIds: data.invoice_ids,
          newStatus: data.status,
          updatedCount: results.updated_count,
          errorCount: results.errors.length,
          userId: context.userId,
          timestamp: new Date().toISOString()
        }
      }));

      return results;
    });

    await publishDeferredEvents(deferredEvents);
    return result;
  }

  /**
   * Bulk send invoices
   */
  async bulkSendInvoices(data: BulkInvoiceSend, context: ServiceContext): Promise<{ sent_count: number; errors: string[] }> {
    await this.validatePermissions(context, 'invoice', 'bulk_send');

    const results: { sent_count: number; errors: string[] } = { sent_count: 0, errors: [] };

    for (const invoiceId of data.invoice_ids) {
      try {
        await this.sendInvoice({
          invoice_id: invoiceId,
          email_addresses: [], // Would need to get from client
          include_pdf: data.include_pdf
        }, context);

        results.sent_count++;
      } catch {
        results.errors.push(`Error sending invoice ${invoiceId}: send failed.`);
      }
    }

    return results;
  }

  /**
   * Override bulk delete to match BaseService signature
   */
  async bulkDeleteInvoices(data: BulkInvoiceDelete, context: ServiceContext): Promise<{ deleted_count: number; errors: string[] }> {
    await this.validatePermissions(context, 'invoice', 'bulk_delete');

    const results: { deleted_count: number; errors: string[] } = { deleted_count: 0, errors: [] };

    for (const invoiceId of data.ids) {
      try {
        await this.delete(invoiceId, context);
        results.deleted_count++;
      } catch (err) {
        if (err instanceof ConflictError || err instanceof NotFoundError) {
          results.errors.push(`${invoiceId}: ${err.message}`);
        } else {
          results.errors.push(`Error deleting invoice ${invoiceId}: delete failed.`);
        }
      }
    }

    return results;
  }

  // ============================================================================
  // Tax Operations
  // ============================================================================

  /**
   * Calculate taxes for an invoice
   */
  /**
   * Resolve the tax region for an invoice from the client's configured default tax
   * region (via getClientDefaultTaxRegionCode).
   *
   * Returns null when the client has no configured region. Callers must skip tax
   * calculation in that case rather than fabricate a region — we deliberately do NOT
   * fall back to a hardcoded country (e.g. 'US') or infer a tenant-wide default region.
   */
  private async resolveTaxRegion(
    trx: Knex.Transaction,
    tenant: string,
    clientId: string
  ): Promise<string | null> {
    return getClientDefaultTaxRegionCode(trx, tenant, clientId);
  }

  async calculateTaxes(data: TaxCalculationRequest, context: ServiceContext): Promise<TaxCalculationResponse> {
    await this.validatePermissions(context, 'invoice', 'calculate_tax');

    // Simplified tax calculation - would integrate with actual tax service
    const taxRate = 0.08; // 8% default tax rate
    const taxAmount = Math.round(data.amount * taxRate);

    return {
      tax_amount: taxAmount,
      tax_rate: taxRate,
      tax_region: data.tax_region,
      calculation_date: data.calculation_date || new Date().toISOString().split('T')[0]
    };
  }

  // ============================================================================
  // Statistics and Reporting
  // ============================================================================

  /**
   * Get invoice statistics
   */
  async getStatistics(context: ServiceContext, filters?: InvoiceFilter): Promise<any> {
    await this.validatePermissions(context, 'invoice', 'read');

    const { knex } = await this.getKnex();
    
    return withTransaction(knex, async (trx) => {
      let baseQuery = tenantDb(trx, context.tenant).table('invoices');

      // Apply filters if provided
      if (filters) {
        const cadenceInvoiceIds = await this.resolveCadenceFilterInvoiceIds(trx, context, filters);
        baseQuery = this.applyInvoiceFilters(baseQuery, filters, cadenceInvoiceIds);
      }

      const [statusStats, monthlyStats, topClients] = await Promise.all([
        this.getStatusStatistics(baseQuery.clone(), trx),
        this.getMonthlyStatistics(baseQuery.clone(), trx),
        this.getTopClientsByRevenue(baseQuery.clone(), trx, context.tenant)
      ]);

      return {
        status_breakdown: statusStats,
        monthly_trends: monthlyStats,
        top_clients: topClients,
        generated_at: new Date().toISOString()
      };
    });
  }

  // ============================================================================
  // Missing Methods - Stub Implementations  
  // ============================================================================

  private requireRecurringSelectorInput<T extends { selector_input?: GenerateInvoice['selector_input'] | InvoicePreviewRequest['selector_input'] }>(
    data: T,
    action: 'generate' | 'preview',
  ) {
    if (!data.selector_input) {
      throw new ValidationError(`Recurring invoice ${action} requires selector_input.`);
    }

    return data.selector_input;
  }

  async generateRecurringInvoice(data: GenerateInvoice, context: InvoiceServiceContext): Promise<IInvoice> {
    await this.validatePermissions(context, 'invoice', 'create', 'generate');

    const invoice = await (data.selector_inputs
      ? generateInvoiceForSelectionInputs(data.selector_inputs)
      : generateInvoiceForSelectionInput(this.requireRecurringSelectorInput(data, 'generate'))
    ).catch(throwRecurringInvoiceApiError);
    if (isReturnedActionError(invoice)) {
      throwReturnedActionError(invoice);
    }

    if (!invoice) {
      throw new ConflictError('No invoice was generated for the selected recurring period. Zero-dollar invoices may be suppressed by billing settings.');
    }

    return invoice as unknown as IInvoice;
  }

  async generateManualInvoice(data: ManualInvoiceRequest, context: InvoiceServiceContext): Promise<InvoiceViewModel> {
    await this.validatePermissions(context, 'invoice', 'create');

    const { knex, tenant } = await this.getKnex();
    const invoiceId = uuidv4();
    const numberingService = new NumberingService({ knex, tenant });
    const invoiceNumber = await numberingService.getNextNumber('INVOICE');
    const sessionLike = { user: { id: context.userId } } as { user: { id: string } };

    let createdInvoice: InvoiceViewModel | null = null;
    const taxProviderStamp = await resolveTaxProviderStamp(knex, tenant, data.clientId);

    try {
      await withTransaction(knex, async (trx) => {
        const client = await getClientDetails(trx, tenant, data.clientId);
        const currencyCode = await resolveManualInvoiceCurrency(
          trx,
          tenant,
          client.default_currency_code,
          data.currency_code,
        );

        // A caller-selected profile must belong to this client (and be active);
        // otherwise the client's default profile supplies the terms.
        if (data.billingProfileId) {
          await this.assertBillingProfileBelongsToClient(trx, tenant, data.clientId, data.billingProfileId);
        }
        const {
          invoiceDate: resolvedInvoiceDate,
          dueDate: resolvedDueDate,
          billingTerms,
        } = await resolveInvoiceDates(trx, tenant, {
          invoiceDate: (data as { invoiceDate?: string | null }).invoiceDate,
          dueDate: data.dueDate,
          clientId: data.clientId,
          billingProfileId: data.billingProfileId,
          paymentTermId: data.paymentTermId,
        }).catch((error: unknown) => {
          if (error instanceof InvalidPaymentTermError) throw new ValidationError(error.message);
          throw error;
        });

        await tenantDb(trx, tenant).table('invoices').insert({
          ...taxProviderStamp,
          invoice_id: invoiceId,
          tenant,
          client_id: data.clientId,
          invoice_number: invoiceNumber,
          invoice_date: resolvedInvoiceDate,
          ...invoiceTermSnapshot(billingTerms!, data.dueDate ? resolvedDueDate : undefined),
          payment_method: billingTerms!.paymentMethod,
          billing_profile_id: billingTerms!.billingProfileId,
          status: 'draft',
          currency_code: currencyCode,
          subtotal: 0,
          tax: 0,
          total_amount: 0,
          credit_applied: 0,
          is_manual: true,
          is_prepayment: data.isPrepayment ?? false
        });

        await persistManualInvoiceCharges(
          trx,
          invoiceId,
          // Mirrors the UI manual path (manualInvoiceActions): a charge carries
          // the profile the caller named, else nothing -
          // persistManualInvoiceCharges then attributes it to the client
          // default ('client_default'). The header still uses the resolved
          // profile; only caller-supplied profiles make charges 'explicit'.
          data.items.map((item) => ({
            ...item,
            rate: Math.round(item.rate),
            // LEVERAGE: pattern item-profile-or-caller-profile — see createInvoiceLineItems
            // (the REST manual item schema has no per-item profile, so only the caller's argument applies)
            billing_profile_id: data.billingProfileId ?? undefined
          })),
          client,
          sessionLike as any,
          tenant
        );

        await withTaxConfigurationAs422(() =>
          calculateAndDistributeTax(trx, invoiceId, client, this.taxService, tenant));

        await updateInvoiceTotalsAndRecordTransaction(
          trx,
          invoiceId,
          client,
          tenant,
          invoiceNumber,
          data.expirationDate,
          {
            transactionType: 'invoice_generated',
            description: `Generated manual invoice ${invoiceNumber}`
          }
        );

        createdInvoice = await InvoiceModel.getFullInvoiceById(trx, tenant, invoiceId);
      });
    } catch (error) {
      if (error instanceof InvalidPaymentTermError) throw new ValidationError(error.message);
      if (error instanceof MissingManualInvoiceCurrencyError) {
        throw new ValidationError(error.message);
      }
      const message = error instanceof Error ? error.message : '';
      if (message.startsWith('Client not found')) {
        throw new NotFoundError('Client not found');
      }
      if (message.startsWith('Service not found:')) {
        throw new NotFoundError('Service not found');
      }
      if (message.startsWith('Could not find invoice item for service:')) {
        throw new ValidationError('Discount applies_to_service_id must reference an invoice item');
      }
      if (message === 'Quantity must be greater than 0') {
        throw new ValidationError('Quantity must be greater than 0');
      }
      throw error;
    }

    if (!createdInvoice) {
      throw new Error('Manual invoice creation completed without returning an invoice.');
    }

    const taxAttempt = await calculateTaxAfterCommit(knex, tenant, invoiceId);
    createdInvoice = await rereadAfterTaxAttempt(taxAttempt, createdInvoice as InvoiceViewModel, () =>
      InvoiceModel.getFullInvoiceById(knex, tenant, invoiceId));

    return createdInvoice;
  }

  async approve(id: string, context: InvoiceServiceContext, executionId?: string): Promise<IInvoice> {
    throw new NotImplementedError('approve not yet implemented');
  }

  async reject(id: string, reason: string, context: InvoiceServiceContext, executionId?: string): Promise<IInvoice> {
    throw new NotImplementedError('reject not yet implemented');
  }

  async generatePDF(id: string, context: InvoiceServiceContext): Promise<any> {
    await this.validatePermissions(context, 'invoice', 'read');

    const { knex } = await this.getKnex();
    const invoice = await tenantDb(knex, context.tenant).table('invoices')
      .where({ invoice_id: id })
      .select('invoice_id', 'invoice_number')
      .first();

    if (!invoice) {
      throw new NotFoundError('Invoice not found');
    }

    const buffer = await this.getPdfService(context.tenant).generatePDF({
      invoiceId: id,
      userId: context.userId,
    });

    const safeInvoiceNumber = String(invoice.invoice_number || invoice.invoice_id)
      .replace(/[^a-zA-Z0-9._-]/g, '_');

    return {
      buffer,
      filename: `Invoice_${safeInvoiceNumber}.pdf`,
      contentType: 'application/pdf' as const,
    };
  }

  async search(query: any, context: InvoiceServiceContext, options?: any): Promise<{ data: IInvoice[]; total: number }> {
    throw new NotImplementedError('search not yet implemented');
  }

  async createRecurringTemplate(data: CreateRecurringInvoiceTemplate, context: InvoiceServiceContext): Promise<RecurringInvoiceTemplate> {
    throw new NotImplementedError('createRecurringTemplate not yet implemented');
  }

  // ============================================================================
  // Preview and Templates
  // ============================================================================

  /**
   * Generate invoice preview
   */
  async generatePreview(
    data: InvoicePreviewRequest,
    context: ServiceContext,
  ): Promise<PreviewInvoiceResponse & { billing_profile?: BillablePeriod['billing_profile'] }> {
    await this.validatePermissions(context, 'invoice', 'create', 'generate');

    // REST preview shape is a public contract; keep per-service rows.
    const options = { consolidateFixedBundles: false };
    const result = data.selector_inputs
      ? await this.previewSelection(data.selector_inputs, options)
      : await previewInvoiceForSelectionInput(this.requireRecurringSelectorInput(data, 'preview'), options);
    if (result && result.success === false && typeof result.error === 'string') {
      if (result.error.startsWith('Permission denied:')) throw new ForbiddenError(result.error);
      // The single form returns this refusal in its 200 body; that shape is public.
      if (data.selector_inputs && (result.error.startsWith(MIXED_PROFILE_SELECTION_MESSAGE) || result.code === 'BILLING_PROFILE_MISMATCH')) {
        throw new ValidationError(result.error);
      }
    }
    if (!result?.success || !result.billingProfileId) return result;

    const { knex } = await this.getKnex();
    const profiles = await this.billingProfileRefs(knex, context, [result.billingProfileId]);
    return { ...result, billing_profile: profiles.get(result.billingProfileId) ?? null };
  }

  /** Several obligations on one invoice, answered in the shape of a single-obligation preview. */
  private async previewSelection(
    selectorInputs: NonNullable<InvoicePreviewRequest['selector_inputs']>,
    options: { consolidateFixedBundles: boolean },
  ): Promise<PreviewInvoiceResponse> {
    const grouped = await previewGroupedInvoicesForSelectionInputs([{ previewGroupKey: 'selection', selectorInputs }], options);
    if (!grouped.success) return grouped;
    const { previewGroupKey: _key, selectorInputs: _inputs, ...preview } = grouped.previews[0];
    return { success: true, ...preview };
  }

  private async billingProfileRefs(
    conn: Knex | Knex.Transaction,
    context: ServiceContext,
    billingProfileIds: string[],
  ): Promise<Map<string, NonNullable<BillablePeriod['billing_profile']>>> {
    const rows = await tenantDb(conn, context.tenant).table('client_billing_profiles')
      .whereIn('billing_profile_id', billingProfileIds)
      .select('billing_profile_id', 'name');
    return new Map(rows.map((row: any) => [row.billing_profile_id, { billing_profile_id: row.billing_profile_id, name: row.name }]));
  }

  /**
   * One client's uninvoiced periods, one entry per invoice, each with the
   * selectors that preview and generate it. The same listing the Generate
   * screen reads, split by what can share an invoice.
   */
  async listBillablePeriods(query: BillablePeriodsQuery, context: ServiceContext): Promise<{
    data: BillablePeriod[];
    total: number;
    blockedPeriods: BillablePeriodGap[];
  }> {
    const { knex } = await this.getKnex();
    const clientId = query.client_id;
    const [client, scope] = await Promise.all([
      tenantDb(knex, context.tenant).table('clients').where({ client_id: clientId }).first('client_id'),
      createClientScopeContext(knex, context.tenant, subjectFromServiceContext(context)),
    ]);
    if (!client || !await scope.permits('client', clientId)) {
      throw new NotFoundError('Client not found');
    }

    const listing = await getAvailableRecurringDueWork({
      clientId,
      splitByInvoiceScope: true,
      page: query.page,
      pageSize: query.limit,
      dateRange: { from: query.from, to: query.to ?? (await resolveTenantToday(knex, context.tenant)).toString() },
    });
    if (isReturnedActionError(listing)) throwReturnedActionError(listing);

    const lineIdOf = (row: Pick<IRecurringDueWorkRow, 'contractLineId' | 'scheduleKey'>): string | null =>
      row.contractLineId ?? parseRecurringServicePeriodScheduleKey(row.scheduleKey)?.obligationId ?? null;
    const members = listing.invoiceCandidates.flatMap((candidate) => candidate.members);
    const [profiles, contractLines] = await Promise.all([
      this.billingProfileRefs(knex, context, [
        ...new Set(members.flatMap((member) => member.invoiceBillingProfileId ?? [])),
      ]),
      tenantDb(knex, context.tenant).table('contract_lines')
        .whereIn('contract_line_id', [...new Set(members.flatMap((member) => lineIdOf(member) ?? []))])
        .select('contract_line_id', 'contract_id'),
    ]);
    const contractIdByLine = new Map(contractLines.map((line: any) => [line.contract_line_id, line.contract_id]));

    const data = listing.invoiceCandidates.map((candidate): BillablePeriod => {
      const members: Array<IRecurringDueWorkRow & { amountCents?: number | null; blockedReason?: string | null }> = candidate.members;
      const lines = members.map((member): BillablePeriod['lines'][number] => {
        const lineId = lineIdOf(member);
        return {
          contract_id: member.contractId ?? contractIdByLine.get(lineId) ?? null,
          contract_name: member.contractName ?? null,
          contract_line_id: lineId,
          contract_line_name: member.contractLineName ?? null,
          charge_type: member.chargeType ?? null,
          service_period_start: member.servicePeriodStart,
          service_period_end: member.servicePeriodEnd,
          amount_cents: member.amountCents ?? null,
          can_generate: member.canGenerate,
          blocked_reason: member.blockedReason ?? null,
        };
      });
      const known = lines.flatMap((line) => line.amount_cents ?? []);
      return {
        billing_profile: profiles.get(candidate.members[0]?.invoiceBillingProfileId ?? '') ?? null,
        invoice_window_start: candidate.windowStart,
        invoice_window_end: candidate.windowEnd,
        service_period_start: candidate.servicePeriodStart,
        service_period_end: candidate.servicePeriodEnd,
        currency_code: candidate.currencyCode ?? null,
        can_generate: candidate.canGenerate,
        not_yet_due: candidate.notYetDue ?? false,
        available_on: candidate.availableOnDate ?? null,
        blocked_reason: candidate.blockedReason ?? null,
        warnings: (candidate.warnings ?? []).map((warning) => warning.message),
        known_amount_cents: known.length > 0 ? known.reduce((sum, amount) => sum + amount, 0) : null,
        lines,
        selector_inputs: candidate.members.map((member) => member.selectorInput),
      };
    });

    return {
      data,
      total: listing.total,
      blockedPeriods: listing.materializationGaps.map((gap) => ({
        contract_line_id: lineIdOf(gap),
        invoice_window_start: gap.invoiceWindowStart,
        invoice_window_end: gap.invoiceWindowEnd,
        service_period_start: gap.servicePeriodStart,
        service_period_end: gap.servicePeriodEnd,
        reason: gap.reason,
        detail: gap.detail,
      })),
    };
  }

  // ============================================================================
  // Helper Methods
  // ============================================================================

  /**
   * Joins clients plus their billing address. The address derived table carries
   * `tenant` and is joined on it (tenantJoinSubquery) so Citus keeps the join
   * on one shard. One location per client (DISTINCT ON), billing address first,
   * then default - same precedence as models/invoice.ts and invoiceQueries.ts.
   */
  protected joinClientBillingAddress(trx: Knex.Transaction, context: ServiceContext, query: Knex.QueryBuilder): Knex.QueryBuilder {
    const db = tenantDb(trx, context.tenant);
    // Use a subquery to get the billing address to avoid aggregate issues with Citus
    const billingAddressSubquery = db.table('client_locations as cl')
      .select(
        trx.raw('DISTINCT ON (cl.tenant, cl.client_id) cl.client_id'),
        'cl.tenant',
        'cl.address_line1 as billing_address_line1',
        'cl.address_line2 as billing_address_line2',
        'cl.address_line3 as billing_address_line3',
        'cl.city as billing_city',
        'cl.state_province as billing_state_province',
        'cl.postal_code as billing_postal_code',
        'cl.country_name as billing_country_name'
      )
      .where(function() {
        this.where('cl.is_billing_address', true)
            .orWhere('cl.is_default', true);
      })
      .orderByRaw('cl.tenant, cl.client_id, cl.is_billing_address DESC NULLS LAST, cl.is_default DESC NULLS LAST, cl.created_at ASC, cl.location_id ASC')
      .as('billing_loc');

    db.tenantJoin(query, 'clients', 'invoices.client_id', 'clients.client_id', { type: 'left' });
    db.tenantJoinSubquery(query, billingAddressSubquery, 'clients.client_id', 'billing_loc.client_id', {
      type: 'left',
      rootTenantColumn: 'clients.tenant',
      joinedTenantColumn: 'billing_loc.tenant',
    });
    return query.select(
      'clients.client_name',
      'billing_loc.billing_address_line1',
      'billing_loc.billing_address_line2',
      'billing_loc.billing_address_line3',
      'billing_loc.billing_city',
      'billing_loc.billing_state_province',
      'billing_loc.billing_postal_code',
      'billing_loc.billing_country_name'
    );
  }

  protected buildBaseQuery(trx: Knex.Transaction, context: ServiceContext): Knex.QueryBuilder {
    const db = tenantDb(trx, context.tenant);
    const paymentsSummary = this.buildInvoicePaymentsSummaryQuery(trx, context);

    const query = db.table('invoices');
    // The payments summary joins on tenant as well as invoice_id (Citus colocation).
    // The rsp table must never appear here; see mergeRecurringSummary.
    db.tenantJoinSubquery(query, paymentsSummary, 'invoice_payments_summary.invoice_id', 'invoices.invoice_id', {
      type: 'left',
      rootTenantColumn: 'invoices.tenant',
      joinedTenantColumn: 'invoice_payments_summary.tenant',
    });

    return query
      .select(
        'invoices.*',
        trx.raw('COALESCE(invoices.credit_applied, 0) as credit_applied'),
        // Mirrors computeBalanceDue: total - credit - net payments (no clamp).
        trx.raw('(invoices.total_amount - COALESCE(invoices.credit_applied, 0) - COALESCE(invoice_payments_summary.total_paid, 0)) as balance_due')
      );
  }

  /**
   * `cadenceInvoiceIds` are the pre-resolved ids for the execution_window_kind /
   * cadence_source filters (see resolveCadenceFilterInvoiceIds); this method must
   * stay free of rsp references.
   */
  private applyInvoiceFilters(
    query: Knex.QueryBuilder,
    filters: InvoiceFilter,
    cadenceInvoiceIds: string[] | null = null
  ): Knex.QueryBuilder {
    // Common created_*/updated_* plus invoice/due/finalized windows. Unsupported
    // range keys throw rather than returning unfiltered invoices.
    this.applyRangeFilters(query, filters);

    Object.entries(filters).forEach(([key, value]) => {
      if (value === undefined || value === null) return;
      if (key.endsWith('_from') || key.endsWith('_to')) return;

      switch (key) {
        case 'status':
          if (Array.isArray(value)) {
            query.whereIn('invoices.status', value);
          } else {
            query.where('invoices.status', value);
          }
          break;
        case 'client_id':
          if (Array.isArray(value)) {
            query.whereIn('invoices.client_id', value);
          } else {
            query.where('invoices.client_id', value);
          }
          break;
        case 'invoice_number':
          query.whereILike('invoices.invoice_number', `%${value}%`);
          break;
        case 'min_amount':
          query.where('invoices.total_amount', '>=', value);
          break;
        case 'max_amount':
          query.where('invoices.total_amount', '<=', value);
          break;
        case 'is_manual':
          query.where('invoices.is_manual', value);
          break;
        case 'is_prepayment':
          query.where('invoices.is_prepayment', value);
          break;
        case 'has_billing_cycle':
          if (value) {
            query.whereNotNull('invoices.billing_cycle_id');
          } else {
            query.whereNull('invoices.billing_cycle_id');
          }
          break;
        case 'billing_cycle_id':
          query.where('invoices.billing_cycle_id', value);
          break;
        case 'has_credit_applied':
          if (value) {
            query.where('invoices.credit_applied', '>', 0);
          } else {
            query.where('invoices.credit_applied', '=', 0);
          }
          break;
      }
    });

    if (cadenceInvoiceIds !== null) {
      // Empty list: whereIn([]) compiles to a constant-false predicate, never `IN ()`.
      query.whereIn('invoices.invoice_id', cadenceInvoiceIds);
    }

    return query;
  }

  private generateInvoiceLinks(invoice: any): any {
    return {
      self: `/api/v1/invoices/${invoice.invoice_id}`,
      finalize: `/api/v1/invoices/${invoice.invoice_id}/finalize`,
      send: `/api/v1/invoices/${invoice.invoice_id}/send`,
      payment: `/api/v1/invoices/${invoice.invoice_id}/payments`,
      credit: `/api/v1/invoices/${invoice.invoice_id}/credits`,
      pdf: `/api/v1/invoices/${invoice.invoice_id}/pdf`,
      collection: '/api/v1/invoices'
    };
  }

  private async validatePermissions(context: ServiceContext, resource: string, action: string, alternativeAction?: string): Promise<void> {
    const user = context.user;
    if (!user) {
      throw new ForbiddenError(`Permission denied: ${resource}:${action} requires an authenticated user context`);
    }
    if (!isMspPrincipalUserType(user.user_type) || (user.tenant != null && user.tenant !== context.tenant)) {
      throw new ForbiddenError('Permission denied: Invoice API requires an MSP principal in this tenant');
    }
    const { knex } = await this.getKnex();
    const permissionContext = { ...context, user: { ...user, tenant: context.tenant } };
    if (!await hasApiContextPermission(permissionContext, resource, action, knex)
      && !(alternativeAction && await hasApiContextPermission(permissionContext, resource, alternativeAction, knex))) {
      throw new ForbiddenError(`Permission denied: ${resource}:${action} required`);
    }
  }

  // Additional helper methods...
  async getInvoiceLineItems(invoiceId: string, context: ServiceContext): Promise<IInvoiceCharge[]> {
    await this.validatePermissions(context, 'invoice', 'read');
    const { knex } = await this.getKnex();
    return withTransaction(knex, async (trx) => {
      const exists = await tenantDb(trx, context.tenant).table('invoices')
        .where({ invoice_id: invoiceId })
        .select('invoice_id')
        .first();

      if (!exists) {
        throw new NotFoundError('Invoice not found');
      }

      return InvoiceModel.getInvoiceCharges(trx, context.tenant, invoiceId);
    });
  }

  private async getInvoiceClient(clientId: string, trx: Knex.Transaction, context: ServiceContext): Promise<any> {
    const db = tenantDb(trx, context.tenant);

    const row = await db.tenantJoin(
      db.table('clients as c'),
      'client_locations as cl',
      'c.client_id',
      'cl.client_id',
      {
        type: 'left',
        on(join) {
          join.andOn(function() {
            this.on('cl.is_billing_address', '=', trx.raw('true'))
              .orOn('cl.is_default', '=', trx.raw('true'));
          });
        },
      }
    )
      .where({ 'c.client_id': clientId })
      .select(
        'c.client_id',
        'c.client_name',
        'c.billing_email as email',
        'cl.address_line1 as billing_address_line1',
        'cl.address_line2 as billing_address_line2',
        'cl.address_line3 as billing_address_line3',
        'cl.city as billing_city',
        'cl.state_province as billing_state_province',
        'cl.postal_code as billing_postal_code',
        'cl.country_name as billing_country_name',
        'cl.phone as phone_no'
      )
      .orderByRaw('cl.is_billing_address DESC, cl.is_default DESC')
      .first();

    return row ? this.withFormattedBillingAddress(row) : row;
  }

  /**
   * Collapse the billing_* location columns selected by SQL into the single
   * `billing_address` string API consumers see; formatting lives in TS so empty
   * components are skipped in one place (formatLocationAddress).
   */
  private withFormattedBillingAddress<T extends Record<string, any>>(row: T): Record<string, any> {
    const {
      billing_address_line1,
      billing_address_line2,
      billing_address_line3,
      billing_city,
      billing_state_province,
      billing_postal_code,
      billing_country_name,
      ...rest
    } = row;
    return {
      ...rest,
      billing_address: formatLocationAddress({
        address_line1: billing_address_line1,
        address_line2: billing_address_line2,
        address_line3: billing_address_line3,
        city: billing_city,
        state_province: billing_state_province,
        postal_code: billing_postal_code,
        country_name: billing_country_name,
      }),
    };
  }

  private async getBillingCycle(cycleId: string, trx: Knex.Transaction, context: ServiceContext): Promise<any> {
    return tenantDb(trx, context.tenant).table('client_billing_cycles')
      .where({ billing_cycle_id: cycleId })
      .first();
  }

  private async getTaxDetails(taxRateId: string, trx: Knex.Transaction, context: ServiceContext): Promise<any> {
    return tenantDb(trx, context.tenant).table('tax_rates')
      .where({ tax_rate_id: taxRateId })
      .first();
  }

  /**
   * Lifecycle audit trail (finalize / unfinalize / delete) for one invoice,
   * oldest first. A deleted invoice's rows survive in audit_logs, so history of
   * a deleted invoice is still readable, but a never-existing id has no rows and
   * 404s.
   */
  async getInvoiceHistory(invoiceId: string, context: ServiceContext): Promise<InvoiceHistoryEntry[]> {
    await this.validatePermissions(context, 'invoice', 'read');
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      const history = await listInvoiceAuditHistory(trx, context.tenant, invoiceId);
      if (history.length === 0) {
        const exists = await tenantDb(trx, context.tenant).table('invoices')
          .where({ invoice_id: invoiceId })
          .select('invoice_id')
          .first();
        if (!exists) {
          throw new NotFoundError('Invoice not found');
        }
      }
      return history;
    });
  }

  async getInvoiceTransactions(invoiceId: string, context: ServiceContext): Promise<any[]> {
    await this.validatePermissions(context, 'invoice', 'read');
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      const exists = await tenantDb(trx, context.tenant).table('invoices')
        .where({ invoice_id: invoiceId })
        .select('invoice_id')
        .first();

      if (!exists) {
        throw new NotFoundError('Invoice not found');
      }

      const [payments, credits] = await Promise.all([
        this.getInvoicePayments(invoiceId, trx, context),
        this.getInvoiceCredits(invoiceId, trx, context),
      ]);

      return [...payments, ...credits].sort((a, b) => {
        const aDate = new Date(a.payment_date || a.applied_date || a.created_at || 0).getTime();
        const bDate = new Date(b.payment_date || b.applied_date || b.created_at || 0).getTime();
        return bDate - aDate;
      });
    });
  }

  private async getInvoicePayments(invoiceId: string, trx: Knex.Transaction, context: ServiceContext): Promise<any[]> {
    const hasTable = await trx.schema.hasTable('invoice_payments');
    if (!hasTable) {
      return [];
    }

    return tenantDb(trx, context.tenant).table('invoice_payments')
      .where({ invoice_id: invoiceId })
      .orderBy('payment_date', 'desc');
  }

  private async getInvoiceCredits(invoiceId: string, trx: Knex.Transaction, context: ServiceContext): Promise<any[]> {
    // Credit applications live in credit_allocations (written by the canonical
    // apply-credit engine), not the phantom invoice_credits table.
    return tenantDb(trx, context.tenant).table('credit_allocations')
      .where({ invoice_id: invoiceId })
      .orderBy('created_at', 'desc');
  }

  /**
   * `callerBillingProfileId` is the profile the CALLER chose for the invoice
   * header (not whatever the header row happens to hold). Attribution rule,
   * shared with the UI manual path (manualInvoiceActions: `item ?? caller`):
   *   - item names a profile            -> that profile, source 'explicit'
   *   - else caller chose a header one  -> that profile, source 'explicit'
   *   - else (nothing chosen)           -> client default, 'client_default'
   * A header profile that create() back-filled from the client default is NOT
   * caller intent, so it must not be passed here.
   */
  private async createInvoiceLineItems(
    invoiceId: string,
    lineItems: any[],
    trx: Knex.Transaction,
    context: ServiceContext,
    callerBillingProfileId: string | null = null,
  ): Promise<void> {
    // Line items persist to the canonical `invoice_charges` table (surfaced to
    // the `invoice_items` view). `total_price`/`net_amount` are calculated
    // server-side from `unit_price`/`quantity` when the caller omits them.
    // Fallbacks use nullish checks only: `quantity` (and the derived amounts)
    // may legitimately be zero, and `||` would silently rewrite a valid 0.
    // Every persisted charge carries an attribution. An API-supplied line item
    // can name a profile explicitly; otherwise the chain terminates at the
    // client default (F033).
    const invoice = await tenantDb(trx, context.tenant).table('invoices')
      .where({ invoice_id: invoiceId })
      .select('client_id')
      .first();
    const defaultBillingProfileId = invoice?.client_id
      ? await getClientDefaultBillingProfileId(trx, context.tenant, invoice.client_id)
      : null;

    const serviceIds = Array.from(
      new Set(
        lineItems
          .map((item) => (typeof item?.service_id === 'string' ? item.service_id.trim() : ''))
          .filter((id): id is string => id.length > 0),
      ),
    );
    const serviceUnitsById = new Map<string, { unit_code?: string | null; unit_of_measure?: string | null }>();
    if (serviceIds.length > 0) {
      const services = await tenantDb(trx, context.tenant)
        .table('service_catalog')
        .whereIn('service_id', serviceIds)
        .select('service_id', 'unit_code', 'unit_of_measure');
      for (const service of services) {
        serviceUnitsById.set(String(service.service_id), service);
      }
    }

    const lineItemsData = lineItems.map((item) => {
      const quantity = item.quantity ?? 1;
      const unitPrice = item.unit_price ?? 0;
      const totalPrice = item.total_price ?? Number(unitPrice) * Number(quantity);
      const callerUnit =
        item.unit_code || (typeof item.unit_label === 'string' && item.unit_label.trim())
          ? { code: item.unit_code ?? null, label: item.unit_label ?? null }
          : null;
      const catalogService = typeof item.service_id === 'string'
        ? serviceUnitsById.get(item.service_id.trim())
        : undefined;
      const catalogUnit =
        catalogService && (catalogService.unit_code || catalogService.unit_of_measure?.trim())
          ? { code: catalogService.unit_code ?? null, label: catalogService.unit_of_measure ?? null }
          : null;
      const resolvedUnit = resolveUnitOfMeasure({
        catalog: callerUnit,
        config: catalogUnit,
        fallback: DEFAULT_UNIT_CODE,
      });
      return {
        item_id: uuidv4(),
        invoice_id: invoiceId,
        service_id: item.service_id,
        description: item.description,
        quantity,
        unit_code: resolvedUnit.code,
        unit_label: resolvedUnit.label,
        unit_price: item.unit_price,
        total_price: totalPrice,
        tax_amount: item.tax_amount ?? 0,
        net_amount: item.net_amount ?? totalPrice,
        tax_region: item.tax_region,
        tax_rate: item.tax_rate,
        is_manual: item.is_manual || false,
        is_taxable: item.is_taxable,
        is_discount: item.is_discount || false,
        discount_type: item.discount_type,
        discount_percentage: item.discount_percentage,
        applies_to_item_id: item.applies_to_item_id,
        applies_to_service_id: item.applies_to_service_id,
        client_contract_id: item.client_contract_id,
        location_id: item.location_id,
        // LEVERAGE: pattern item-profile-or-caller-profile — item ?? caller, source explicit/client_default (also manualInvoiceActions, persistManualInvoiceCharges)
        billing_profile_id: item.billing_profile_id ?? callerBillingProfileId ?? defaultBillingProfileId,
        billing_profile_source: (item.billing_profile_id ?? callerBillingProfileId) ? 'explicit' : 'client_default',
        created_by: context.userId,
        tenant: context.tenant,
        created_at: new Date()
      };
    });

    await tenantDb(trx, context.tenant).table('invoice_charges').insert(lineItemsData);

    for (const item of lineItemsData) {
      await publishEvent({
        eventType: 'INVOICE_ITEM_CREATED',
        payload: {
          tenantId: context.tenant,
          invoiceId,
          itemId: item.item_id,
          userId: context.userId,
          timestamp: new Date().toISOString()
        }
      });
    }
  }

  private async lockInvoiceForSend(trx: Knex.Transaction, invoiceId: string, context: ServiceContext) {
    const invoice = await tenantDb(trx, context.tenant).table('invoices')
      .where({ invoice_id: invoiceId })
      .forUpdate()
      .first();
    if (!invoice) throw new NotFoundError('Invoice not found');
    if (!invoice.finalized_at) {
      throw new ConflictError('Only finalized invoices can be sent. Finalize the invoice first.');
    }
    if (invoice.status !== 'sent') {
      throw new ConflictError(
        `Only finalized invoices with status "sent" can be sent. This invoice has status "${invoice.status}".`,
      );
    }
    return invoice;
  }

  private async assertInvoiceEmailDeliveryAllowed(
    trx: Knex.Transaction,
    invoice: Parameters<typeof resolveInvoiceDeliveryPlan>[0]['invoice'],
    context: ServiceContext,
  ) {
    if (await hasAlgaPayPendingPayment(trx, context.tenant, invoice.invoice_id)) {
      throw new ConflictError('A payment is pending settlement on this invoice.');
    }
    const delivery = await resolveInvoiceDeliveryPlan({
      knex: trx, tenant: context.tenant, userId: context.userId, invoice,
    });
    if (delivery.active && !delivery.decision.ok) {
      throw new ConflictError(delivery.decision.message);
    }
    if (delivery.active && delivery.decision.ok && delivery.decision.owner === 'algapay') {
      throw new ConflictError('Send this invoice from the billing dashboard using AlgaPay delivery.');
    }
  }

  private async prepareInvoiceEmail(
    data: SendInvoice,
    invoice: Pick<IInvoice, 'invoice_id' | 'invoice_number'>,
    context: ServiceContext,
  ) {
    const { StaticTemplateProcessor, TenantEmailService } = await import('@alga-psa/email');
    const subject = data.subject ?? `Invoice ${invoice.invoice_number}`;
    const message = data.message ?? `Invoice ${invoice.invoice_number}`;
    const attachments = data.include_pdf !== false ? [{
      filename: `Invoice_${invoice.invoice_number}.pdf`,
      content: await this.getPdfService(context.tenant).generatePDF({
        invoiceId: invoice.invoice_id,
        userId: context.userId,
      }),
      contentType: 'application/pdf',
    }] : [];
    const email = TenantEmailService.getInstance(context.tenant);
    return (recipient: string) => email.sendEmail({
      tenantId: context.tenant,
      mailClass: 'billing',
      // The delivery ledger owns retry. A queued attachment has no confirmed outcome.
      rateLimitBehavior: 'fail',
      entityType: 'invoice',
      entityId: invoice.invoice_id,
      to: recipient,
      templateProcessor: new StaticTemplateProcessor(subject, '', message),
      attachments,
    });
  }

  private async getStatusStatistics(query: Knex.QueryBuilder, trx: Knex.Transaction): Promise<Record<string, any>> {
    const results = await query
      .groupBy('status')
      .select('status', trx.raw('COUNT(*) as count'), trx.raw('SUM(total_amount) as total'));

    return results.reduce((acc: any, item: any) => {
      acc[item.status] = {
        count: parseInt(item.count),
        total: parseFloat(item.total || 0)
      };
      return acc;
    }, {});
  }

  private async getMonthlyStatistics(query: Knex.QueryBuilder, trx: Knex.Transaction): Promise<any[]> {
    return query
      .select(
        trx.raw("DATE_TRUNC('month', invoice_date) as month"),
        trx.raw('COUNT(*) as count'),
        trx.raw('SUM(total_amount) as total')
      )
      .groupBy(trx.raw("DATE_TRUNC('month', invoice_date)"))
      .orderBy('month', 'desc')
      .limit(12);
  }

  private async getTopClientsByRevenue(query: Knex.QueryBuilder, trx: Knex.Transaction, tenant: string): Promise<any[]> {
    return tenantDb(trx, tenant).tenantJoin(query, 'clients', 'invoices.client_id', 'clients.client_id')
      .groupBy('clients.client_id', 'clients.client_name')
      .select(
        'clients.client_id',
        'clients.client_name',
        trx.raw('SUM(invoices.total_amount) as total_revenue'),
        trx.raw('COUNT(*) as invoice_count')
      )
      .orderBy('total_revenue', 'desc')
      .limit(10);
  }

  // ============================================================================
  // Alias Methods for Controller Compatibility
  // ============================================================================

  async calculateTax(request: TaxCalculationRequest, context: InvoiceServiceContext): Promise<TaxCalculationResponse> {
    return this.calculateTaxes(request, context);
  }

  async finalize(data: FinalizeInvoice, context: InvoiceServiceContext): Promise<IInvoice> {
    return this.finalizeInvoice(data, context);
  }

  async send(data: SendInvoice, context: InvoiceServiceContext): Promise<IInvoice> {
    return this.sendInvoice(data, context);
  }

  async bulkSend(data: BulkInvoiceSend, context: InvoiceServiceContext): Promise<any> {
    const result = await this.bulkSendInvoices(data, context);
    return {
      sent_count: Array.isArray(result) ? result.length : (result?.sent_count || 0),
      errors: Array.isArray(result) ? [] : (result?.errors || [])
    };
  }

  async getAnalytics(context: InvoiceServiceContext, dateRange?: any): Promise<InvoiceAnalytics> {
    return this.getStatistics(context, dateRange) as Promise<InvoiceAnalytics>;
  }

  async previewInvoice(request: InvoicePreviewRequest, context: InvoiceServiceContext) {
    return this.generatePreview(request, context);
  }

  // ============================================================================
  // Missing Methods - Stub Implementations
  // ============================================================================

  async bulkDelete(ids: string[], context: ServiceContext): Promise<void> {
    throw new NotImplementedError('bulkDelete not yet implemented');
  }


}
